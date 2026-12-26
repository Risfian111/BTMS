'use strict';

/**
 * JK BMS tiruan: proteksi (MOSFET discharge + bit alarm) dan pembacaan
 * yang diteruskan Mega lewat CAN 0x100/0x101 (sel), 0x105 (arus), 0x106 (alarm).
 *
 * Perilaku nyata yang ditiru (forensik data S04/S05 + audit firmware):
 * - Arus JK terkuantisasi ~75,4 mA per langkah. Nilai lapangan 4,903 / 4,979 /
 *   5,205 / 5,280 / 13,805 / 13,880 A cocok dengan n x 75,437 mA (offset ~0).
 * - Arus JK tertinggal 1–3 sampel terhadap INA pada setiap perubahan beban
 *   (polling Modbus round-robin, register 0x1298 diperbarui tiap ~1–1,5 s).
 *   Ditiru dengan nilai "terakhir diperbarui": umur nilai bertambah 1 per
 *   siklus dan disegarkan secara acak, dibatasi [lagMin, lagMax] sampel.
 * - Tegangan sel resolusi 1 mV (register 0x1200..0x1205), juga diperbarui
 *   asinkron (lag 0–2 sampel).
 * - Bila komunikasi RS485 gagal, Mega tetap mengirim nilai cache terakhir
 *   dengan flag valid=1 hingga BMS_STALE_MS = 5 s, lalu flag 0 dan nilai 0.
 * - Bit alarm (register 0x12A0) yang dinamai firmware: 4 Cell OVP,
 *   5 Battery OVP, 6 Charge OCP, 11 Cell UVP, 12 Battery UVP, 13 Discharge OCP.
 *
 * Ambang dan tunda proteksi pada simulator bersifat ILUSTRATIF/PROVISIONAL
 * (default dari config.thresholds); konfigurasi JK BMS sebenarnya belum
 * diverifikasi (config.alarms.note). Simulator tidak memodelkan proteksi suhu
 * JK karena bitnya tidak di-decode firmware.
 */

const { floatToI32, voltageToMv } = require('./sensors');

const JK_ALARM_BITS = Object.freeze({
  CELL_OVP: 4,
  BATTERY_OVP: 5,
  CHARGE_OCP: 6,
  CELL_UVP: 11,
  BATTERY_UVP: 12,
  DISCHARGE_OCP: 13
});

const DEFAULT_CURRENT_STEP_A = 0.075437;

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

function bit(n) {
  return (1 << n) >>> 0;
}

/** Nilai "terakhir diperbarui" dengan umur dalam sampel (lag). */
class LaggedValue {
  constructor({ min, max, refreshProbability }) {
    this.min = min;
    this.max = max;
    this.refreshProbability = refreshProbability;
    this.history = [];
    this.age = null;
    this.value = null;
  }

  record(v) {
    this.history.push(v);
    const keep = this.max + 2;
    if (this.history.length > keep) this.history.splice(0, this.history.length - keep);
  }

  /** Dipanggil SEKALI per siklus setelah record(). */
  read(rng) {
    if (this.history.length === 0) return null;
    let refresh = false;
    if (this.age === null) {
      refresh = true;
    } else {
      this.age += 1;
      if (this.age > this.max || rng.chance(this.refreshProbability)) refresh = true;
    }
    if (refresh) {
      const idx = Math.max(0, this.history.length - 1 - this.min);
      this.value = this.history[idx];
      this.age = Math.min(this.min, this.history.length - 1);
    }
    return this.value;
  }

  reset() {
    this.history = [];
    this.age = null;
    this.value = null;
  }

  toState() {
    return { min: this.min, max: this.max, refreshProbability: this.refreshProbability, history: this.history, age: this.age, value: this.value };
  }

  static fromState(s) {
    const v = new LaggedValue(s);
    v.history = Array.isArray(s.history) ? s.history.slice() : [];
    v.age = Number.isInteger(s.age) ? s.age : null;
    v.value = s.value === undefined ? null : s.value;
    return v;
  }
}

function defaultProtection(config) {
  const n = config.battery.cellCount;
  const uvp = config.thresholds.cellUnderVoltage;
  return {
    enabled: true,
    cellUvpV: uvp,
    uvpDelayS: 2,
    cellUvprV: 2.7,
    packUvpV: n * uvp,
    ocpA: config.thresholds.overCurrent,
    ocpDelayS: 5,
    ocpRecoveryS: 30,
    releaseMode: 'load_removed'
  };
}

class JkBmsSim {
  /**
   * @param {object} p
   * @param {object} p.config                 konfigurasi V2 (untuk default proteksi)
   * @param {object} [p.protection]           timpa sebagian parameter proteksi
   * @param {object} [p.measurement]          { gain, offsetA, currentStepA, lagMinSamples, lagMaxSamples,
   *                                            refreshProbability, cellLagMaxSamples, cellNoiseV }
   */
  constructor({ config, protection = {}, measurement = {} }) {
    this.cellCount = config.battery.cellCount;
    this.protection = { ...defaultProtection(config), ...protection };
    this.dischargeOn = true;
    this.trip = null;
    this.timers = { uvS: 0, packUvS: 0, ocS: 0 };
    this.lastEvent = null;
    this.setMeasurement(measurement);
    this.current = new LaggedValue({ min: this.meas.lagMinSamples, max: this.meas.lagMaxSamples, refreshProbability: this.meas.refreshProbability });
    this.cells = new LaggedValue({ min: 0, max: this.meas.cellLagMaxSamples, refreshProbability: this.meas.refreshProbability });
    this.comm = { lastGoodSimMs: null, cache: null };
  }

  setMeasurement(m = {}) {
    const prev = this.meas || {
      gain: 1, offsetA: 0, currentStepA: DEFAULT_CURRENT_STEP_A, lagMinSamples: 1, lagMaxSamples: 3,
      refreshProbability: 0.6, cellLagMaxSamples: 2, cellNoiseV: 0.0005
    };
    this.meas = { ...prev, ...Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) };
    if (this.current) {
      this.current.min = this.meas.lagMinSamples;
      this.current.max = this.meas.lagMaxSamples;
      this.current.refreshProbability = this.meas.refreshProbability;
    }
    if (this.cells) {
      this.cells.max = this.meas.cellLagMaxSamples;
      this.cells.refreshProbability = this.meas.refreshProbability;
    }
  }

  setProtection(p = {}) {
    this.protection = { ...this.protection, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) };
  }

  alarmBits() {
    return this.trip ? this.trip.bits >>> 0 : 0;
  }

  /**
   * Evaluasi proteksi pada nilai SEBENARNYA (JK mengukur sel langsung).
   * @returns {null|{type:'trip'|'release', reason:string, bits:number, message:string}}
   */
  evaluateProtection({ cellV, currentA, loadConnected, dtS, simMs }) {
    const p = this.protection;
    if (!p.enabled) return null;
    const minCell = Math.min(...cellV);
    const cellSum = cellV.reduce((x, y) => x + y, 0);
    if (!this.trip) {
      this.timers.uvS = minCell < p.cellUvpV ? this.timers.uvS + dtS : 0;
      this.timers.packUvS = cellSum < p.packUvpV ? this.timers.packUvS + dtS : 0;
      this.timers.ocS = currentA > p.ocpA ? this.timers.ocS + dtS : 0;
      let bits = 0;
      let reason = null;
      if (this.timers.uvS > 0 && this.timers.uvS >= p.uvpDelayS) { bits |= bit(JK_ALARM_BITS.CELL_UVP); reason = 'cell_uv'; }
      if (this.timers.packUvS > 0 && this.timers.packUvS >= p.uvpDelayS) { bits |= bit(JK_ALARM_BITS.BATTERY_UVP); reason = reason || 'pack_uv'; }
      if (this.timers.ocS > 0 && this.timers.ocS >= p.ocpDelayS) { bits |= bit(JK_ALARM_BITS.DISCHARGE_OCP); reason = reason || 'discharge_oc'; }
      if (!bits) return null;
      const lowCells = cellV.map((v, i) => (v < p.cellUvpV ? i + 1 : null)).filter((x) => x !== null);
      this.trip = { reason, bits: bits >>> 0, atSimMs: simMs, minCellV: minCell, currentA, lowCells, recoveryS: 0 };
      this.dischargeOn = false;
      this.timers = { uvS: 0, packUvS: 0, ocS: 0 };
      const msg = reason === 'discharge_oc'
        ? `JK BMS memutus discharge: arus ${currentA.toFixed(2)} A > ${p.ocpA} A selama >= ${p.ocpDelayS} s (bit 13)`
        : `JK BMS memutus discharge: undervoltage (sel min ${minCell.toFixed(3)} V < ${p.cellUvpV} V, sel ${lowCells.join(',') || '-'})`;
      this.lastEvent = { type: 'trip', reason, bits: this.trip.bits, simMs, message: msg };
      return this.lastEvent;
    }
    this.trip.recoveryS += dtS;
    const loadOk = p.releaseMode === 'auto' || !loadConnected;
    let canRelease = loadOk;
    const uvBits = bit(JK_ALARM_BITS.CELL_UVP) | bit(JK_ALARM_BITS.BATTERY_UVP);
    if (this.trip.bits & uvBits) {
      canRelease = canRelease && minCell >= p.cellUvprV && cellSum >= this.cellCount * p.cellUvprV - 1e-9;
    }
    if (this.trip.bits & bit(JK_ALARM_BITS.DISCHARGE_OCP)) {
      canRelease = canRelease && this.trip.recoveryS >= p.ocpRecoveryS;
    }
    if (!canRelease) return null;
    const ev = { type: 'release', reason: this.trip.reason, bits: this.trip.bits, simMs, message: 'JK BMS mengaktifkan kembali MOSFET discharge (proteksi pulih)' };
    this.trip = null;
    this.dischargeOn = true;
    this.lastEvent = ev;
    return ev;
  }

  /** Catat nilai sebenarnya siklus ini (untuk model lag). */
  record({ currentSignedA, cellV }) {
    this.current.record(currentSignedA);
    this.cells.record(cellV.slice());
  }

  /**
   * Nilai yang dikirim Mega pada siklus ini.
   * @param {object} p
   * @param {boolean} p.commOk          RS485 JK<->Mega berfungsi
   * @param {number} p.simMs
   * @param {number} [p.staleHoldS=5]   BMS_STALE_MS firmware
   * @param {import('./random').SeededRandom} p.rng
   * @returns {{cellsMv:number[], cellValid:boolean, currentMa:number, currentValid:boolean,
   *            alarmBits:number, alarmValid:boolean, stale:boolean}}
   */
  read({ commOk, simMs, staleHoldS = 5, rng }) {
    // Model lag tetap berjalan (umur nilai bertambah) apa pun status komunikasi.
    const lagged = this.current.read(rng);
    const laggedCells = this.cells.read(rng);
    const noise = Array.from({ length: this.cellCount }, () => rng.normal(this.meas.cellNoiseV));
    if (commOk) {
      const step = this.meas.currentStepA > 0 ? this.meas.currentStepA : DEFAULT_CURRENT_STEP_A;
      const seen = this.meas.gain * (lagged === null ? 0 : lagged) + this.meas.offsetA;
      const quantA = Math.round(seen / step) * step;
      const cellsMv = (laggedCells || new Array(this.cellCount).fill(0)).map((v, i) => voltageToMv(v + noise[i]));
      const fresh = {
        cellsMv,
        currentMa: floatToI32(quantA * 1000),
        alarmBits: this.alarmBits()
      };
      this.comm = { lastGoodSimMs: simMs, cache: fresh };
      return { ...fresh, cellsMv: fresh.cellsMv.slice(), cellValid: true, currentValid: true, alarmValid: true, stale: false };
    }
    const cache = this.comm.cache;
    const age = this.comm.lastGoodSimMs === null ? Infinity : simMs - this.comm.lastGoodSimMs;
    if (cache && age <= staleHoldS * 1000) {
      return { ...cache, cellsMv: cache.cellsMv.slice(), cellValid: true, currentValid: true, alarmValid: true, stale: true };
    }
    return {
      cellsMv: new Array(this.cellCount).fill(0),
      cellValid: false,
      currentMa: 0,
      currentValid: false,
      alarmBits: 0,
      alarmValid: false,
      stale: false
    };
  }

  /** Reset Mega: cache komunikasi dan model lag hilang. Proteksi JK tidak terpengaruh. */
  resetLink() {
    this.current.reset();
    this.cells.reset();
    this.comm = { lastGoodSimMs: null, cache: null };
  }

  toState() {
    return {
      protection: this.protection,
      meas: this.meas,
      dischargeOn: this.dischargeOn,
      trip: this.trip,
      timers: this.timers,
      lastEvent: this.lastEvent,
      current: this.current.toState(),
      cells: this.cells.toState(),
      comm: this.comm
    };
  }

  static fromState(s, config) {
    const b = new JkBmsSim({ config, protection: s.protection, measurement: s.meas });
    b.dischargeOn = s.dischargeOn !== false;
    b.trip = s.trip || null;
    b.timers = { uvS: 0, packUvS: 0, ocS: 0, ...(s.timers || {}) };
    b.lastEvent = s.lastEvent || null;
    b.current = LaggedValue.fromState(s.current);
    b.cells = LaggedValue.fromState(s.cells);
    b.comm = s.comm && typeof s.comm === 'object' ? { lastGoodSimMs: isNum(s.comm.lastGoodSimMs) ? s.comm.lastGoodSimMs : null, cache: s.comm.cache || null } : { lastGoodSimMs: null, cache: null };
    return b;
  }
}

module.exports = { JK_ALARM_BITS, DEFAULT_CURRENT_STEP_A, LaggedValue, JkBmsSim, defaultProtection, bit };
