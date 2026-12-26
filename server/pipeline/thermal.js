'use strict';

/**
 * Kesehatan sensor suhu NTC dan statistik termal (kontrak V2_DESIGN.md §2a, §3).
 *
 * Per kanal per sampel:
 *   valid     nilai ada, flag firmware valid, dan di dalam validation.temperature
 *             (adapter sudah membuat nilai di luar rentang = null; dicek ulang di sini)
 *   excluded  dikecualikan operator: config.temperature.excludedChannels atau
 *             metadata sesi excludedTemperatureChannels (1..6, '1', 'T1')
 *   suspect   salah satu:
 *               'rate'            |T - T_sebelumnya| > plausibility.maxStepCPerSample
 *                                 (hanya sampel itu; dibandingkan dengan sampel
 *                                 tepat sebelumnya bila selang <= maxGapMs)
 *               'outlier_pending' |T - median(kanal lain)| >= outlierDeltaC; hitungan
 *                                 HANYA dapat dimulai saat diam (beban tidak aktif),
 *                                 lalu berlanjut selama deviasi bertahan
 *               'outlier_rest'    outlier bertahan >= restOutlierSamples sampel ->
 *                                 suspect LENGKET sepanjang sesi (dapat dicabut
 *                                 operator dengan clearSuspect; reset tiap sesi baru)
 *             Cek outlier butuh >= minSensorsForOutlier kanal (kanal ini + kanal
 *             pembanding yang valid, tidak dikecualikan, tidak lengket suspect, dan
 *             tidak suspect laju pada sampel itu).
 *
 * Alasan outlier hanya dimulai saat diam: di bawah beban sel dapat berbeda suhu
 * secara sah (sel dekat resistor lebih panas); outlier dimulai saat beban aktif
 * dapat menyembunyikan overtemperature nyata. Saat diam pack mendekati isotermal
 * sehingga selisih >= 15 °C dari median kanal lain menunjukkan sensor rusak
 * (contoh S05: T1 macet ±55 °C saat T2–T6 11,6–17,6 °C).
 *
 * Kanal suspect/excluded tetap dilaporkan mentah (values memuat nilai suspect;
 * excluded = null), tetapi TIDAK ikut min/max/avg/delta/rise/laju dan tidak boleh
 * memicu overtemperature (mesin alarm memakai statistik ini).
 *
 * rise          = max_i (T_i - T_i,awal) pada kanal yang memenuhi syarat;
 *                 T_i,awal = nilai pertama kanal i yang memenuhi syarat dalam
 *                 60 s pertama sesi (kanal yang baru tersedia belakangan tidak punya
 *                 nilai awal -> tidak ikut rise)
 * maxRateCPerMin= max_i laju kanal i terhadap sampel tertua yang berumur >= 60 s
 *                 (dan <= 120 s) di riwayat kanal itu, °C/menit
 */

const stats = require('../domain/statistics');

const SUSPECT_REASONS = Object.freeze(['rate', 'outlier_pending', 'outlier_rest']);

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

/** Ubah penanda kanal (1, '1', 'T1', 't1') menjadi indeks 0-based; null bila tidak sah. */
function channelIndex(c, n) {
  let k = null;
  if (typeof c === 'number' && Number.isInteger(c)) k = c;
  else if (typeof c === 'string') {
    const m = /^\s*[tT]?\s*(\d+)\s*$/.exec(c);
    if (m) k = Number(m[1]);
  }
  return k !== null && k >= 1 && k <= n ? k - 1 : null;
}

function channelSet(list, n) {
  const out = new Set();
  if (Array.isArray(list)) {
    for (const c of list) {
      const i = channelIndex(c, n);
      if (i !== null) out.add(i);
    }
  }
  return out;
}

class ThermalTracker {
  /**
   * @param {object} opts  lihat thermalOptions(config)
   */
  constructor(opts = {}) {
    this.configure(opts);
    this.reset();
  }

  configure({
    cellCount = 6,
    range = { min: -20, max: 100 },
    maxStepCPerSample = 5,
    outlierDeltaC = 15,
    minSensorsForOutlier = 3,
    restOutlierSamples = 5,
    excludedChannels = [],
    rateWindowMs = 60000,
    maxGapMs = 5000
  } = {}) {
    this.n = cellCount;
    this.range = range;
    this.maxStepCPerSample = maxStepCPerSample;
    this.outlierDeltaC = outlierDeltaC;
    this.minSensorsForOutlier = Math.max(2, minSensorsForOutlier | 0);
    this.restOutlierSamples = Math.max(1, restOutlierSamples | 0);
    this.configExcluded = channelSet(excludedChannels, cellCount);
    this.rateWindowMs = rateWindowMs;
    this.maxGapMs = maxGapMs;
  }

  /** Reset penuh (termasuk riwayat laju). */
  reset() {
    const n = this.n;
    this.prev = new Array(n).fill(null);
    this.prevT = null;
    this.history = Array.from({ length: n }, () => []);
    this.resetSession({ excludedChannels: [] }, false);
  }

  /**
   * Mulai sesi baru: suspect lengket, hitungan outlier, pencabutan operator,
   * kanal dikecualikan sesi, dan nilai awal direset.
   * @param {object} [p]
   * @param {Array} [p.excludedChannels]  metadata.excludedTemperatureChannels
   */
  resetSession({ excludedChannels = [] } = {}, sessionActive = true) {
    const n = this.n;
    this.sticky = new Array(n).fill(false);
    this.stickySinceMs = new Array(n).fill(null);
    this.outlierRun = new Array(n).fill(0);
    this.operatorCleared = new Array(n).fill(false);
    this.sessionExcluded = channelSet(excludedChannels, n);
    this.initial = new Array(n).fill(null);
    this.sessionActive = sessionActive;
    this.sessionStartT = null;
    this.peakRateCPerMin = null;
    this.peakTemperature = null;
    this.peakSensor = null;
    this.suspectSampleCounts = new Array(n).fill(0);
  }

  /** Akhiri sesi: nilai awal tidak lagi ditangkap; suspect lengket dipertahankan sampai sesi baru. */
  endSession() {
    this.sessionActive = false;
  }

  /**
   * Cabut status suspect kanal (keputusan operator). Deteksi outlier untuk
   * kanal itu dimatikan sampai sesi baru; cek laju tetap berlaku.
   * @returns {boolean} true bila kanal sebelumnya suspect lengket/tertunda
   */
  clearSuspect(channel) {
    const i = channelIndex(channel, this.n);
    if (i === null) throw new RangeError(`kanal suhu tidak dikenal: ${channel}`);
    const was = this.sticky[i] || this.outlierRun[i] > 0;
    this.sticky[i] = false;
    this.stickySinceMs[i] = null;
    this.outlierRun[i] = 0;
    this.operatorCleared[i] = true;
    return was;
  }

  isExcluded(i) {
    return this.configExcluded.has(i) || this.sessionExcluded.has(i);
  }

  /**
   * @param {object} p
   * @param {Array<{index:number, value:(number|null), valid:boolean}>} p.temperatures
   * @param {number} p.tMs
   * @param {boolean} p.isRest      beban tidak aktif (boleh memulai hitungan outlier)
   * @param {boolean} [p.readOnly]  sampel out-of-order: tidak mengubah state
   */
  update({ temperatures, tMs, isRest, readOnly = false }) {
    const n = this.n;
    const v = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      const t = Array.isArray(temperatures) ? temperatures[i] : null;
      const x = t && t.valid !== false ? t.value : null;
      v[i] = isFiniteNumber(x) && x >= this.range.min && x <= this.range.max ? x : null;
    }
    const valid = v.map((x) => x !== null);
    const excluded = v.map((_, i) => this.isExcluded(i));

    // Laju per sampel.
    const rateSuspect = new Array(n).fill(false);
    const contiguous = !readOnly && this.prevT !== null && isFiniteNumber(tMs) &&
      tMs > this.prevT && tMs - this.prevT <= this.maxGapMs;
    if (contiguous) {
      for (let i = 0; i < n; i++) {
        if (v[i] !== null && this.prev[i] !== null && Math.abs(v[i] - this.prev[i]) > this.maxStepCPerSample) {
          rateSuspect[i] = true;
        }
      }
    }

    // Outlier terhadap median kanal pembanding.
    for (let i = 0; i < n; i++) {
      if (readOnly) break;
      if (!valid[i] || excluded[i]) {
        if (!this.sticky[i]) this.outlierRun[i] = 0;
        continue;
      }
      if (this.sticky[i] || this.operatorCleared[i]) continue;
      const peers = [];
      for (let j = 0; j < n; j++) {
        if (j !== i && valid[j] && !excluded[j] && !this.sticky[j] && !rateSuspect[j]) peers.push(v[j]);
      }
      const judgeable = peers.length + 1 >= this.minSensorsForOutlier;
      const isOutlier = judgeable && Math.abs(v[i] - stats.median(peers)) >= this.outlierDeltaC;
      if (isOutlier && (this.outlierRun[i] > 0 || isRest)) {
        this.outlierRun[i]++;
        if (this.outlierRun[i] >= this.restOutlierSamples) {
          this.sticky[i] = true;
          this.stickySinceMs[i] = tMs;
          this.outlierRun[i] = 0;
        }
      } else {
        this.outlierRun[i] = 0;
      }
    }

    const suspect = new Array(n).fill(false);
    const suspectReasons = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      let reason = null;
      if (this.sticky[i]) reason = 'outlier_rest';
      else if (rateSuspect[i]) reason = 'rate';
      else if (this.outlierRun[i] > 0) reason = 'outlier_pending';
      // Kanal tidak valid/dikecualikan sudah tidak dipakai; suspect hanya untuk nilai yang ada.
      suspect[i] = reason !== null && valid[i] && !excluded[i];
      suspectReasons[i] = suspect[i] ? reason : null;
    }
    const eligible = v.map((x, i) => valid[i] && !excluded[i] && !suspect[i]);

    // Statistik kanal yang memenuhi syarat.
    let min = null; let minSensor = null; let max = null; let maxSensor = null;
    const used = [];
    for (let i = 0; i < n; i++) {
      if (!eligible[i]) continue;
      used.push(v[i]);
      if (min === null || v[i] < min) { min = v[i]; minSensor = i + 1; }
      if (max === null || v[i] > max) { max = v[i]; maxSensor = i + 1; }
    }
    const avg = used.length ? stats.mean(used) : null;
    const delta = min !== null && max !== null ? max - min : null;

    // Nilai awal sesi & kenaikan.
    if (!readOnly && this.sessionActive && isFiniteNumber(tMs)) {
      if (this.sessionStartT === null) this.sessionStartT = tMs;
      if (tMs - this.sessionStartT <= this.rateWindowMs) {
        for (let i = 0; i < n; i++) if (eligible[i] && this.initial[i] === null) this.initial[i] = v[i];
      }
    }
    const risePerChannel = v.map((x, i) => (this.sessionActive && eligible[i] && this.initial[i] !== null
      ? x - this.initial[i] : null));
    const rises = risePerChannel.filter(isFiniteNumber);
    const rise = rises.length ? Math.max(...rises) : null;

    // Laju maksimum (jendela >= 60 s).
    let maxRate = null;
    for (let i = 0; i < n; i++) {
      if (!eligible[i] || !isFiniteNumber(tMs)) continue;
      const hist = this.history[i];
      let ref = null;
      for (let k = hist.length - 1; k >= 0; k--) {
        if (hist[k].t <= tMs - this.rateWindowMs) { ref = hist[k]; break; }
      }
      if (ref && tMs - ref.t <= 2 * this.rateWindowMs) {
        const rate = (v[i] - ref.v) / ((tMs - ref.t) / 60000);
        if (maxRate === null || rate > maxRate) maxRate = rate;
      }
    }

    if (!readOnly) {
      for (let i = 0; i < n; i++) {
        if (eligible[i] && isFiniteNumber(tMs)) {
          const hist = this.history[i];
          if (!hist.length || tMs > hist[hist.length - 1].t) hist.push({ t: tMs, v: v[i] });
          const limit = tMs - 2 * this.rateWindowMs;
          let drop = 0;
          while (drop < hist.length - 1 && hist[drop].t < limit) drop++;
          if (drop) hist.splice(0, drop);
        }
        if (suspect[i]) this.suspectSampleCounts[i]++;
      }
      if (isFiniteNumber(tMs) && (this.prevT === null || tMs > this.prevT)) {
        this.prev = v.slice();
        this.prevT = tMs;
      }
      if (this.sessionActive) {
        if (maxRate !== null && (this.peakRateCPerMin === null || maxRate > this.peakRateCPerMin)) {
          this.peakRateCPerMin = maxRate;
        }
        if (max !== null && (this.peakTemperature === null || max > this.peakTemperature)) {
          this.peakTemperature = max;
          this.peakSensor = maxSensor;
        }
      }
    }

    const availableCount = eligible.filter(Boolean).length;
    return {
      values: v.map((x, i) => (valid[i] && !excluded[i] ? x : null)),
      valid,
      suspect,
      excluded,
      suspectReasons,
      min,
      minSensor,
      max,
      maxSensor,
      avg,
      delta,
      rise,
      risePerChannel,
      maxRateCPerMin: maxRate,
      availableCount,
      status: availableCount === n ? 'OK' : availableCount > 0 ? 'PARTIAL' : 'UNAVAILABLE'
    };
  }

  /** Ringkasan sesi termal (untuk ringkasan sesi / alat replay). */
  summary() {
    return {
      stickySuspect: this.sticky.map((s, i) => (s ? i + 1 : null)).filter((x) => x !== null),
      stickySinceMs: this.stickySinceMs.slice(),
      operatorCleared: this.operatorCleared.map((s, i) => (s ? i + 1 : null)).filter((x) => x !== null),
      excluded: [...new Set([...this.configExcluded, ...this.sessionExcluded])].sort((a, b) => a - b).map((i) => i + 1),
      suspectSampleCounts: this.suspectSampleCounts.slice(),
      initial: this.initial.slice(),
      peakTemperatureC: this.peakTemperature,
      peakSensor: this.peakSensor,
      peakRateCPerMin: this.peakRateCPerMin
    };
  }

  toState() {
    return {
      sticky: this.sticky.slice(),
      stickySinceMs: this.stickySinceMs.slice(),
      outlierRun: this.outlierRun.slice(),
      operatorCleared: this.operatorCleared.slice(),
      sessionExcluded: [...this.sessionExcluded].map((i) => i + 1),
      initial: this.initial.slice(),
      sessionActive: this.sessionActive,
      sessionStartT: this.sessionStartT,
      peakRateCPerMin: this.peakRateCPerMin,
      peakTemperature: this.peakTemperature,
      peakSensor: this.peakSensor,
      suspectSampleCounts: this.suspectSampleCounts.slice(),
      prev: this.prev.slice(),
      prevT: this.prevT,
      history: this.history.map((h) => h.slice())
    };
  }

  static fromState(state, opts = {}) {
    const t = new ThermalTracker(opts);
    if (!state || typeof state !== 'object') return t;
    const n = t.n;
    const arr = (x, fill) => (Array.isArray(x) && x.length === n ? x.slice() : new Array(n).fill(fill));
    t.sticky = arr(state.sticky, false).map(Boolean);
    t.stickySinceMs = arr(state.stickySinceMs, null);
    t.outlierRun = arr(state.outlierRun, 0).map((x) => (Number.isInteger(x) && x >= 0 ? x : 0));
    t.operatorCleared = arr(state.operatorCleared, false).map(Boolean);
    t.sessionExcluded = channelSet(state.sessionExcluded, n);
    t.initial = arr(state.initial, null);
    t.sessionActive = Boolean(state.sessionActive);
    t.sessionStartT = isFiniteNumber(state.sessionStartT) ? state.sessionStartT : null;
    t.peakRateCPerMin = isFiniteNumber(state.peakRateCPerMin) ? state.peakRateCPerMin : null;
    t.peakTemperature = isFiniteNumber(state.peakTemperature) ? state.peakTemperature : null;
    t.peakSensor = Number.isInteger(state.peakSensor) ? state.peakSensor : null;
    t.suspectSampleCounts = arr(state.suspectSampleCounts, 0);
    // Setelah restart, cek laju tidak membandingkan lintas downtime (prevT tetap,
    // selang > maxGapMs otomatis tidak dibandingkan).
    t.prev = arr(state.prev, null);
    t.prevT = isFiniteNumber(state.prevT) ? state.prevT : null;
    t.history = Array.isArray(state.history) && state.history.length === n
      ? state.history.map((h) => (Array.isArray(h) ? h.filter((e) => e && isFiniteNumber(e.t) && isFiniteNumber(e.v)) : []))
      : Array.from({ length: n }, () => []);
    return t;
  }
}

/** Opsi pelacak termal dari konfigurasi efektif. */
function thermalOptions(config) {
  const p = (config.temperature && config.temperature.plausibility) || {};
  return {
    cellCount: (config.battery && config.battery.cellCount) || 6,
    range: config.validation.temperature,
    maxStepCPerSample: p.maxStepCPerSample ?? 5,
    outlierDeltaC: p.outlierDeltaC ?? 15,
    minSensorsForOutlier: p.minSensorsForOutlier ?? 3,
    restOutlierSamples: p.restOutlierSamples ?? 5,
    excludedChannels: (config.temperature && config.temperature.excludedChannels) || [],
    rateWindowMs: 60000,
    maxGapMs: config.integration && config.integration.maxGapMs > 0 ? config.integration.maxGapMs : 5000
  };
}

module.exports = { ThermalTracker, thermalOptions, channelIndex, SUSPECT_REASONS };
