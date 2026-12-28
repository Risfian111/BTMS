'use strict';

/**
 * Fase pengujian discharge per sampel (hanya saat ada sesi; tanpa sesi = null).
 *
 * Fase:
 *   REST_BEFORE        sesi berjalan, beban belum pernah aktif
 *   LOAD_CONNECTED     transisi: beban baru tersambung (T sampel pertama)
 *   ACTIVE_DISCHARGE   beban aktif terkonfirmasi dan sudah melewati transisi
 *   LOAD_DISCONNECTED  transisi: beban baru dilepas (T sampel pertama)
 *   RECOVERY           diam setelah discharge (relaksasi tegangan)
 *   INVALID            arus terpilih null (status beban UNKNOWN) atau
 *                      sampel out-of-order; fase dasar tidak berubah
 *
 * T = transitionSamples (default config.analysis.steadyWindow.excludeAroundStepSamples,
 * yaitu jumlah sampel di sekitar perubahan beban yang dikecualikan dari
 * analisis kondisi tunak).
 *
 * Masukan per sampel: hasil LoadStateDetector { state (ter-debounce),
 * instant (seketika) } dan marker operator (markLoad) yang tertunda.
 *
 * Aturan transisi (dievaluasi pada setiap sampel valid, berurutan):
 *   Sampel valid pertama sesi:
 *     instant/state ACTIVE            -> ACTIVE_DISCHARGE (sesi dimulai saat beban sudah aktif)
 *     marker 'connected'              -> LOAD_CONNECTED
 *     selain itu                      -> REST_BEFORE
 *   REST_BEFORE / RECOVERY:
 *     instant ACTIVE atau marker 'connected'            -> LOAD_CONNECTED
 *   LOAD_CONNECTED (n = urutan sampel dalam fase, sampel masuk = 1):
 *     marker 'disconnected'                             -> LOAD_DISCONNECTED
 *     n > T dan state ACTIVE                            -> ACTIVE_DISCHARGE
 *     n > T, instant INACTIVE, state bukan ACTIVE       -> RECOVERY (bila beban pernah aktif) / REST_BEFORE
 *   ACTIVE_DISCHARGE:
 *     instant INACTIVE atau marker 'disconnected'       -> LOAD_DISCONNECTED
 *     (perubahan jumlah resistor/arus selama beban tetap aktif tidak mengubah fase)
 *   LOAD_DISCONNECTED:
 *     marker 'connected', atau instant ACTIVE setelah sempat INACTIVE -> LOAD_CONNECTED
 *     n > T, state INACTIVE, instant bukan ACTIVE       -> RECOVERY
 *     n > T, state ACTIVE dan arus tidak pernah turun   -> ACTIVE_DISCHARGE (marker terlalu dini)
 *
 * Durasi per fase: selang antara dua sampel berurutan diatribusikan ke fase
 * sampel sebelumnya; selang > maxGapMs masuk ember MISSING (bukan fase).
 */

const PHASES = Object.freeze({
  REST_BEFORE: 'REST_BEFORE',
  LOAD_CONNECTED: 'LOAD_CONNECTED',
  ACTIVE_DISCHARGE: 'ACTIVE_DISCHARGE',
  LOAD_DISCONNECTED: 'LOAD_DISCONNECTED',
  RECOVERY: 'RECOVERY',
  INVALID: 'INVALID'
});

const PHASE_LIST = Object.freeze(Object.values(PHASES));

const PHASE_LABEL = Object.freeze({
  REST_BEFORE: 'Diam sebelum beban',
  LOAD_CONNECTED: 'Beban tersambung (transisi)',
  ACTIVE_DISCHARGE: 'Discharge aktif',
  LOAD_DISCONNECTED: 'Beban dilepas (transisi)',
  RECOVERY: 'Pemulihan (relaksasi)',
  INVALID: 'Tidak valid (arus tidak tersedia)'
});

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

class PhaseTracker {
  /**
   * @param {object} [opts]
   * @param {number} [opts.transitionSamples=3]
   * @param {number} [opts.maxGapMs=5000]
   */
  constructor({ transitionSamples = 3, maxGapMs = 5000 } = {}) {
    this.configure({ transitionSamples, maxGapMs });
    this.reset();
  }

  /** Ubah parameter tanpa mereset state. */
  configure({ transitionSamples = 3, maxGapMs = 5000 } = {}) {
    this.transitionSamples = Math.max(1, Math.floor(transitionSamples) || 1);
    this.maxGapMs = maxGapMs > 0 ? maxGapMs : 5000;
  }

  reset() {
    this.phase = null;          // fase dasar (tanpa INVALID)
    this.count = 0;             // urutan sampel dalam fase transisi
    this.everActive = false;
    this.sawInactive = false;
    this.pendingMarker = null;  // 'connected' | 'disconnected'
    this.durationsMs = {};
    this.lastT = null;
    this.lastOutput = null;
  }

  /** Catat marker operator; dipakai pada sampel valid berikutnya. */
  mark(kind) {
    if (kind !== 'connected' && kind !== 'disconnected') {
      throw new RangeError(`marker beban tidak dikenal: ${kind} (connected|disconnected)`);
    }
    this.pendingMarker = kind;
  }

  _enter(phase, load) {
    this.phase = phase;
    this.count = 1;
    this.sawInactive = phase === PHASES.LOAD_DISCONNECTED && load.instant === 'INACTIVE';
    if (phase === PHASES.ACTIVE_DISCHARGE) this.everActive = true;
  }

  _account(output, tMs) {
    if (!isFiniteNumber(tMs)) return;
    if (this.lastT !== null && this.lastOutput !== null && tMs > this.lastT) {
      const dt = tMs - this.lastT;
      const bucket = dt > this.maxGapMs ? 'MISSING' : this.lastOutput;
      this.durationsMs[bucket] = (this.durationsMs[bucket] || 0) + dt;
    }
    if (this.lastT === null || tMs > this.lastT) {
      this.lastT = tMs;
      this.lastOutput = output;
    }
  }

  /**
   * @param {object} p
   * @param {{state:string, instant:string}} p.load  hasil LoadStateDetector
   * @param {number} p.tMs
   * @param {boolean} [p.readOnly=false]  sampel out-of-order: tidak mengubah state
   * @returns {string} fase untuk sampel ini
   */
  update({ load, tMs, readOnly = false }) {
    if (readOnly) return PHASES.INVALID;
    if (!load || load.instant === 'UNKNOWN') {
      this._account(PHASES.INVALID, tMs);
      return PHASES.INVALID;
    }
    const marker = this.pendingMarker;
    this.pendingMarker = null;
    const T = this.transitionSamples;

    if (this.phase === null) {
      if (load.instant === 'ACTIVE' || load.state === 'ACTIVE') this._enter(PHASES.ACTIVE_DISCHARGE, load);
      else if (marker === 'connected') this._enter(PHASES.LOAD_CONNECTED, load);
      else this._enter(PHASES.REST_BEFORE, load);
      this._account(this.phase, tMs);
      return this.phase;
    }

    switch (this.phase) {
      case PHASES.REST_BEFORE:
      case PHASES.RECOVERY:
        if (load.instant === 'ACTIVE' || marker === 'connected') this._enter(PHASES.LOAD_CONNECTED, load);
        break;
      case PHASES.LOAD_CONNECTED:
        this.count++;
        if (marker === 'disconnected') this._enter(PHASES.LOAD_DISCONNECTED, load);
        else if (this.count > T && load.state === 'ACTIVE') this._enter(PHASES.ACTIVE_DISCHARGE, load);
        else if (this.count > T && load.instant === 'INACTIVE' && load.state !== 'ACTIVE') {
          this._enter(this.everActive ? PHASES.RECOVERY : PHASES.REST_BEFORE, load);
        }
        break;
      case PHASES.ACTIVE_DISCHARGE:
        this.everActive = true;
        if (load.instant === 'INACTIVE' || marker === 'disconnected') this._enter(PHASES.LOAD_DISCONNECTED, load);
        break;
      case PHASES.LOAD_DISCONNECTED:
        this.count++;
        if (load.instant === 'INACTIVE') this.sawInactive = true;
        if (marker === 'connected' || (load.instant === 'ACTIVE' && this.sawInactive)) {
          this._enter(PHASES.LOAD_CONNECTED, load);
        } else if (this.count > T) {
          if (load.state === 'INACTIVE' && load.instant !== 'ACTIVE') this._enter(PHASES.RECOVERY, load);
          else if (load.state === 'ACTIVE' && !this.sawInactive) this._enter(PHASES.ACTIVE_DISCHARGE, load);
        }
        break;
      default:
        this._enter(PHASES.REST_BEFORE, load);
    }
    this._account(this.phase, tMs);
    return this.phase;
  }

  /** Durasi per fase dalam detik (termasuk ember MISSING bila ada). */
  durationsS() {
    const out = {};
    for (const [k, v] of Object.entries(this.durationsMs)) out[k] = v / 1000;
    return out;
  }

  toState() {
    return {
      transitionSamples: this.transitionSamples,
      phase: this.phase,
      count: this.count,
      everActive: this.everActive,
      sawInactive: this.sawInactive,
      pendingMarker: this.pendingMarker,
      durationsMs: { ...this.durationsMs },
      lastT: this.lastT,
      lastOutput: this.lastOutput
    };
  }

  static fromState(state, opts = {}) {
    const p = new PhaseTracker(opts);
    if (state && typeof state === 'object') {
      p.phase = PHASE_LIST.includes(state.phase) && state.phase !== PHASES.INVALID ? state.phase : null;
      p.count = Number.isInteger(state.count) ? state.count : 0;
      p.everActive = Boolean(state.everActive);
      p.sawInactive = Boolean(state.sawInactive);
      p.pendingMarker = state.pendingMarker === 'connected' || state.pendingMarker === 'disconnected'
        ? state.pendingMarker : null;
      p.durationsMs = state.durationsMs && typeof state.durationsMs === 'object' ? { ...state.durationsMs } : {};
      // Selang selama server mati tidak diatribusikan ke fase mana pun.
      p.lastT = null;
      p.lastOutput = null;
    }
    return p;
  }
}

/** Opsi pelacak fase dari konfigurasi efektif. */
function phaseOptions(config) {
  const sw = config.analysis && config.analysis.steadyWindow;
  return {
    transitionSamples: sw && sw.excludeAroundStepSamples > 0 ? sw.excludeAroundStepSamples : 3,
    maxGapMs: config.integration && config.integration.maxGapMs > 0 ? config.integration.maxGapMs : 5000
  };
}

module.exports = { PhaseTracker, PHASES, PHASE_LIST, PHASE_LABEL, phaseOptions };
