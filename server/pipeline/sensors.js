'use strict';

/**
 * Penilaian kualitas enam NTC dan perubahan tegangan sel akibat beban.
 *
 * Nilai mentah tidak pernah diubah. Tiap kanal menghasilkan:
 *   temperatureRaw       angka asli dari perangkat, termasuk yang ditolak
 *   temperature          nilai yang lolos validasi, selain itu null
 *   temperatureFiltered  median lalu EMA, hanya untuk tampilan
 *
 * Status kanal:
 *   NORMAL, WARNING, OVER_TEMPERATURE   pembacaan dapat dipakai
 *   TEMPERATURE_UNCERTAIN               lonjakan, outlier, atau baru pulih
 *   SENSOR_FAULT                        hilang, rail ADC, atau terkunci karena berulang kali tidak wajar
 *   SENSOR_STALE                        CAN terputus, tidak ada pembacaan baru
 *
 * NTC yang kabelnya lepas menghasilkan angka mengambang yang sesekali masuk
 * akal. Karena itu kanal yang sering tidak wajar dikunci dan baru pulih
 * setelah serangkaian pembacaan wajar berturut-turut.
 *
 * Alarm memakai temp.alarmMax yang tidak difilter: pembacaan panas pertama
 * langsung diteruskan, juga bila dinilai tidak wajar. Hanya kanal yang sudah
 * terkunci yang memerlukan pembacaan panas berturut-turut, kecuali panasnya
 * sudah berlangsung sejak sebelum terkunci. Kanal itu sendiri tetap
 * dilaporkan sebagai gangguan sensor.
 */

const { WARNING_CODES } = require('../ingest/errors');

/** Arti kode alasan, dipakai event proteksi dan dashboard. */
const SENSOR_REASONS = Object.freeze({
  NTC_MISSING_OR_DISCONNECTED: 'tidak ada pembacaan',
  NTC_INVALID: 'di luar rentang sah',
  NTC_SPIKE: 'lonjakan tidak wajar',
  NTC_OUTLIER: 'jauh dari sensor lain',
  NTC_FAULT_LATCHED: 'berulang kali tidak wajar',
  NTC_RECOVERING: 'baru pulih, menunggu pembacaan berikutnya',
  NTC_STUCK_SUSPECT: 'nilai tidak berubah saat sensor lain berubah',
  NTC_REST_OFFSET: 'berbeda dari sensor lain saat baterai istirahat, periksa kalibrasi',
  ADC_LOW_CHECK_SHORT: 'ADC di batas bawah, periksa hubung singkat',
  ADC_HIGH_CHECK_OPEN: 'ADC di batas atas, periksa kabel putus',
  ADC_RANGE: 'ADC di luar rentang',
  CAN_OFFLINE: 'CAN terputus',
  EXCLUDED_BY_CONFIG: 'dikecualikan operator'
});

const explain = (codes) => codes.map((code) => SENSOR_REASONS[code] ?? code).join(', ');

function median(values) {
  const a = [...values].sort((x, y) => x - y);
  return a.length ? (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2 : null;
}

function newChannel() {
  return {
    window: [], badCount: 0, faulted: false, missing: false, good: Infinity, last: null, lastMs: null,
    history: [], filtered: null, hot: 0, hotTrusted: false, previousRaw: null,
    same: 0, sameValue: null, sameOthers: null,
    initialV: null, restV: null, loadedV: null, beforeV: null, releasedV: null,
    valid: 0, invalid: 0, spikes: 0, baseline: [], riseFrom: null
  };
}

/** Temuan yang hanya informatif tidak menurunkan mutu sampel. */
const degrades = (w) => WARNING_CODES[w.code]?.severity !== 'info';

class SensorMonitor {
  constructor(config) {
    this.config = config;
    this.reset();
  }

  /** Perangkat baru atau reboot: seluruh riwayat kanal tidak berlaku lagi. */
  reset() {
    this.channels = Array.from({ length: this.config.derived.cellCount }, newChannel);
    this.active = null;
    this.everLoaded = false;
    this.previousMs = null;
  }

  /** Sesi baru: hitungan dan acuan dimulai ulang, status gangguan sensor dipertahankan. */
  startSession() {
    for (const s of this.channels) {
      Object.assign(s, { valid: 0, invalid: 0, spikes: 0, baseline: [], riseFrom: null, initialV: null, beforeV: null, releasedV: null });
    }
    this.everLoaded = false;
  }

  _voltage(state, cell, active, gap) {
    const v = cell.voltage;
    if (gap || active === null || v === null) state.restV = state.loadedV = state.beforeV = state.releasedV = null;
    if (v !== null) state.initialV ??= v;
    if (active && this.active === false) state.beforeV = state.restV;
    if (active === false && this.active) state.releasedV = state.loadedV;
    if (active && v !== null) state.loadedV = v;
    if (active === false && v !== null) state.restV = v;
    cell.changeV = v === null ? null : v - state.initialV;
    cell.sagV = active && state.beforeV !== null && v !== null ? state.beforeV - v : null;
    cell.recoveryV = active === false && state.releasedV !== null && v !== null ? v - state.releasedV : null;
  }

  /** Alasan pembacaan tidak ada atau rusak secara listrik. */
  _electrical(cell, index, payload) {
    const bit = 1 << index;
    const adc = payload.ntc_adc_raw?.[index];
    cell.adcRaw = Number.isInteger(adc) ? adc : null;
    const reasons = [];
    if (cell.adcRaw === 0 || payload.ntc_adc_rail_low_mask & bit) reasons.push('ADC_LOW_CHECK_SHORT');
    if (cell.adcRaw === 1023 || payload.ntc_adc_rail_high_mask & bit) reasons.push('ADC_HIGH_CHECK_OPEN');
    if (cell.adcRaw !== null && (cell.adcRaw < 0 || cell.adcRaw > 1023)) reasons.push('ADC_RANGE');
    if (cell.temperature === null && !reasons.length) {
      reasons.push(cell.temperatureRaw === null ? 'NTC_MISSING_OR_DISCONNECTED' : 'NTC_INVALID');
    }
    return reasons;
  }

  _implausible(state, x, others, now) {
    const { maxStepCPerSample, outlierDeltaC, coldOutlierDeltaC, minSensorsForOutlier } = this.config.temperature.plausibility;
    const reasons = [];
    if (state.last !== null) {
      const seconds = Math.max(1, (now - state.lastMs) / 1000);
      const step = Math.abs(x - state.last);
      if (step > maxStepCPerSample * seconds || step / seconds > this.config.validation.temperature.maxRateCPerSec) reasons.push('NTC_SPIKE');
    }
    if (others.length >= minSensorsForOutlier - 1) {
      const delta = x - median(others);
      if (delta > outlierDeltaC || delta < -coldOutlierDeltaC) reasons.push('NTC_OUTLIER');
    }
    return reasons;
  }

  /** Nilai sama persis terus-menerus hanya mencurigakan bila sensor lain berubah. */
  _stuck(state, value, others) {
    const reference = median(others);
    if (value === null || value !== state.sameValue) {
      Object.assign(state, { same: 0, sameValue: value, sameOthers: reference });
      return false;
    }
    state.same++;
    state.sameOthers ??= reference;
    return state.same >= this.config.temperature.stuckSamples && reference !== null && state.sameOthers !== null &&
      Math.abs(reference - state.sameOthers) >= this.config.temperature.fault.stuckOtherDeltaC;
  }

  /**
   * Mengunci kanal yang berulang kali tidak wajar. Data yang hilang terus-menerus
   * dihitung sebagai satu kejadian, sehingga konektor yang sempat lepas lalu
   * terpasang lagi tidak dikunci seperti kabel yang mengambang.
   */
  _record(state, bad, missing) {
    const { windowSamples, badSamples, recoverySamples } = this.config.temperature.fault;
    const counted = bad && !(missing && state.missing);
    state.missing = missing;
    state.window.push(counted);
    if (counted) state.badCount++;
    if (state.window.length > windowSamples && state.window.shift()) state.badCount--;
    state.good = bad ? 0 : state.good + 1;
    if (!state.faulted && state.badCount >= badSamples) state.faulted = true;
    else if (state.faulted && state.good >= recoverySamples) {
      state.faulted = false;
      state.window = [];
      state.badCount = 0;
      return true;
    }
    return false;
  }

  update(t, payload = {}) {
    const cfg = this.config;
    const { medianWindow, emaAlpha, excludedChannels } = cfg.temperature;
    const { singleRecoverySamples, hotConfirmSamples, riseBaselineSamples } = cfg.temperature.fault;
    const { maxStepCPerSample, restSpreadWarnC, minSensorsForOutlier } = cfg.temperature.plausibility;
    const limit = cfg.thresholds.overTemperature;
    const now = t.integrationMs ?? t.measurementMs ?? t.tServerMs;
    const dt = this.previousMs === null ? null : (now - this.previousMs) / 1000;
    const gap = dt === null || dt <= 0 || dt * 1000 > cfg.integration.maxGapMs;
    this.previousMs = now;
    const active = t.pack.current === null ? null : t.pack.current > cfg.load.activeCurrentThresholdA;
    if (active) this.everLoaded = true;
    const canOffline = t.canConnected === false;

    // Pembanding antarkanal memakai kanal yang tidak terkunci.
    const trusted = t.cells.map((c, i) => (Number.isFinite(c.temperature) && !this.channels[i].faulted &&
      !excludedChannels.includes(i + 1) ? c.temperature : null));
    const hot = { value: null, sensor: null, uncertain: false };

    for (const [i, c] of t.cells.entries()) {
      const s = this.channels[i];
      this._voltage(s, c, active, gap);
      if (gap) { s.history = []; s.filtered = null; s.last = null; s.same = 0; }
      c.temperatureRaw ??= c.temperature;
      const others = trusted.filter((x, k) => k !== i && x !== null);
      const excluded = excludedChannels.includes(i + 1);

      const reasons = canOffline ? ['CAN_OFFLINE'] : this._electrical(c, i, payload);
      const x = reasons.length ? null : c.temperature;
      const missing = x === null;
      if (!missing) reasons.push(...this._implausible(s, x, others, now));
      const bad = reasons.length > 0;
      c.rateCPerSec = x !== null && s.last !== null && now > s.lastMs ? (x - s.last) / ((now - s.lastMs) / 1000) : null;
      if (reasons.includes('NTC_SPIKE')) s.spikes++;
      // CAN terputus bukan kesalahan sensor, sehingga tidak ikut mengunci kanal.
      c.recovered = canOffline ? false : this._record(s, bad, missing);
      if (!bad) { s.last = x; s.lastMs = now; }

      // -- Alarm memakai nilai asli yang ditandai sah oleh perangkat ----------
      const flagged = payload.temperature_valid?.[i] ?? ((payload.ntc_valid_mask & (1 << i)) !== 0);
      const candidate = canOffline || excluded ? null : x ?? (flagged && Number.isFinite(c.temperatureRaw) &&
        !reasons.some((r) => r.startsWith('ADC_')) ? c.temperatureRaw : null);
      const steady = candidate !== null && s.previousRaw !== null && Math.abs(candidate - s.previousRaw) <= maxStepCPerSample;
      s.hot = candidate !== null && candidate >= limit ? (steady ? s.hot + 1 : 1) : 0;
      // Panas yang sudah berlangsung sebelum kanal terkunci tetap dilaporkan tanpa jeda.
      if (s.hot <= 1) s.hotTrusted = s.hot === 1 && !s.faulted;
      s.previousRaw = candidate;
      if (candidate !== null && (!s.faulted || s.hotTrusted || s.hot >= hotConfirmSamples) && (hot.value === null || candidate > hot.value)) {
        Object.assign(hot, { value: candidate, sensor: i + 1, uncertain: bad || s.faulted });
      }

      // -- Penetapan status ----------------------------------------------------
      const recovering = !bad && !s.faulted && s.good < singleRecoverySamples;
      if (s.faulted && !canOffline) reasons.push('NTC_FAULT_LATCHED');
      if (recovering) reasons.push('NTC_RECOVERING');
      if (excluded) reasons.push('EXCLUDED_BY_CONFIG');
      const usable = x !== null && !bad && !s.faulted && !recovering && !excluded;
      const notes = [];
      if (usable && this._stuck(s, c.adcRaw ?? x, others)) notes.push('NTC_STUCK_SUSPECT');
      if (usable && active === false && !this.everLoaded && others.length >= minSensorsForOutlier - 1 &&
          Math.abs(x - median(others)) > restSpreadWarnC) notes.push('NTC_REST_OFFSET');

      if (usable) {
        s.valid++;
        if (s.baseline.length < riseBaselineSamples) { s.baseline.push(x); s.riseFrom = median(s.baseline); }
        s.history.push(x);
        if (s.history.length > medianWindow) s.history.shift();
        const m = median(s.history);
        s.filtered = s.filtered === null ? m : emaAlpha * m + (1 - emaAlpha) * s.filtered;
      } else {
        s.invalid++;
        s.history = [];
        s.filtered = null;
      }
      Object.assign(c, {
        temperature: usable ? x : null, temperatureValid: usable, uncertain: !usable,
        temperatureFiltered: s.filtered, riseC: usable ? x - s.riseFrom : null,
        temperatureStatus: canOffline ? 'SENSOR_STALE' : missing || s.faulted || excluded ? 'SENSOR_FAULT'
          : !usable ? 'TEMPERATURE_UNCERTAIN' : x >= limit ? 'OVER_TEMPERATURE'
            : x >= cfg.derived.warning.ot ? 'WARNING' : 'NORMAL',
        temperatureReasons: reasons, temperatureNotes: notes, faultLatched: s.faulted,
        validCount: s.valid, invalidCount: s.invalid, spikeCount: s.spikes
      });
      const label = `TT0${i + 1}`;
      if (!usable && !canOffline) t.warnings.push({ code: 'sensor_fault', message: `${label}: ${explain(reasons)}.` });
      for (const note of notes) t.warnings.push({ code: note.toLowerCase(), message: `${label}: ${explain([note])}.` });
    }
    this.active = active;

    // -- Statistik antarsensor memakai kanal yang lolos validasi --------------
    const good = t.cells.filter((c) => c.temperatureValid);
    const values = good.map((c) => c.temperature);
    const min = values.length ? Math.min(...values) : null;
    const max = values.length ? Math.max(...values) : null;
    const find = (v) => good.find((c) => c.temperature === v)?.index ?? null;
    const spread = values.length > 1 ? max - min : null;
    t.temp = {
      min, max, minSensor: find(min), maxSensor: find(max),
      avg: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null, delta: spread,
      restSpread: active === false && !this.everLoaded ? spread : null,
      alarmMax: hot.value, alarmSensor: hot.sensor, alarmUncertain: hot.uncertain,
      validCount: values.length, faulted: t.cells.filter((c) => c.temperatureStatus === 'SENSOR_FAULT').map((c) => c.index)
    };
    t.validMask.temp = good.reduce((mask, c) => mask | 1 << (c.index - 1), 0);
    if (t.validity) t.validity.valid_temperature_mask = t.validMask.temp;

    const full = (1 << t.cells.length) - 1;
    t.quality = !t.pack.valid || !values.length || canOffline ? 'BAD'
      : t.warnings.some(degrades) || values.length !== t.cells.length || !t.bms.online || !t.alarmValid ||
        (t.validMask.cell !== undefined && t.validMask.cell !== full) || t.canConnected == null ? 'DEGRADED' : 'GOOD';
    return t;
  }
}

module.exports = { SensorMonitor, SENSOR_REASONS, median };
