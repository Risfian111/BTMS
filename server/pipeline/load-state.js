'use strict';

/**
 * Status beban dari arus TERPILIH (bukan arus teoritis).
 *
 * Klasifikasi seketika per sampel (|I| = besaran arus terpilih):
 *   UNKNOWN   arus terpilih null (sensor tidak valid / tidak ada data)
 *   ACTIVE    |I| >= load.activeCurrentThresholdA
 *   INACTIVE  |I| <  load.inactiveCurrentThresholdA
 *   BAND      di antara kedua ambang (histeresis): tidak memberi bukti baru
 *
 * Status ter-debounce (state):
 *   - Berubah ke ACTIVE/INACTIVE hanya setelah klasifikasi seketika yang sama
 *     muncul load.activeDebounceSamples sampel berturut-turut.
 *   - Selama debounce berjalan, state tetap status terkonfirmasi terakhir.
 *   - state = UNKNOWN untuk sampel yang arusnya null (status terkonfirmasi
 *     tetap disimpan; begitu arus kembali valid, state kembali ke status
 *     terkonfirmasi tanpa debounce ulang bila klasifikasinya sama).
 *   - Sebelum ada status terkonfirmasi pertama, state = UNKNOWN.
 *
 * Transisi (status terkonfirmasi berubah) dilaporkan ke pemanggil sebagai
 * loadTransition { from, to }; from = 'UNKNOWN' untuk penentuan pertama.
 */

const STATES = Object.freeze(['ACTIVE', 'INACTIVE', 'UNKNOWN']);

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

class LoadStateDetector {
  /**
   * @param {object} [opts]
   * @param {number} [opts.activeThresholdA=0.5]
   * @param {number} [opts.inactiveThresholdA=0.3]
   * @param {number} [opts.debounceSamples=2]
   */
  constructor({ activeThresholdA = 0.5, inactiveThresholdA = 0.3, debounceSamples = 2 } = {}) {
    this.configure({ activeThresholdA, inactiveThresholdA, debounceSamples });
    this.reset();
  }

  configure({ activeThresholdA, inactiveThresholdA, debounceSamples }) {
    if (!(activeThresholdA > inactiveThresholdA) || !(inactiveThresholdA >= 0)) {
      throw new RangeError('ambang beban: activeThresholdA harus > inactiveThresholdA >= 0');
    }
    this.activeThresholdA = activeThresholdA;
    this.inactiveThresholdA = inactiveThresholdA;
    this.debounceSamples = Math.max(1, Math.floor(debounceSamples) || 1);
  }

  reset() {
    this.confirmed = null;   // 'ACTIVE' | 'INACTIVE' | null
    this.candidate = null;
    this.candidateRun = 0;
  }

  classify(currentA) {
    if (!isFiniteNumber(currentA)) return 'UNKNOWN';
    const i = Math.abs(currentA);
    if (i >= this.activeThresholdA) return 'ACTIVE';
    if (i < this.inactiveThresholdA) return 'INACTIVE';
    return 'BAND';
  }

  /** Status untuk sampel tanpa mengubah state (dipakai sampel out-of-order). */
  peek(currentA) {
    const instant = this.classify(currentA);
    return {
      state: instant === 'UNKNOWN' ? 'UNKNOWN' : (this.confirmed || 'UNKNOWN'),
      instant,
      confirmed: this.confirmed,
      transition: null
    };
  }

  /**
   * @param {number|null} currentA  arus terpilih (A)
   * @returns {{state:string, instant:string, confirmed:(string|null), transition:(null|{from:string,to:string})}}
   */
  update(currentA) {
    const instant = this.classify(currentA);
    let transition = null;
    if (instant === 'UNKNOWN' || instant === 'BAND') {
      this.candidate = null;
      this.candidateRun = 0;
    } else if (instant === this.confirmed) {
      this.candidate = null;
      this.candidateRun = 0;
    } else {
      if (this.candidate === instant) this.candidateRun++;
      else {
        this.candidate = instant;
        this.candidateRun = 1;
      }
      if (this.candidateRun >= this.debounceSamples) {
        transition = { from: this.confirmed || 'UNKNOWN', to: instant };
        this.confirmed = instant;
        this.candidate = null;
        this.candidateRun = 0;
      }
    }
    return {
      state: instant === 'UNKNOWN' ? 'UNKNOWN' : (this.confirmed || 'UNKNOWN'),
      instant,
      confirmed: this.confirmed,
      transition
    };
  }

  toState() {
    return {
      confirmed: this.confirmed,
      candidate: this.candidate,
      candidateRun: this.candidateRun
    };
  }

  static fromState(state, opts = {}) {
    const d = new LoadStateDetector(opts);
    if (state && typeof state === 'object') {
      d.confirmed = state.confirmed === 'ACTIVE' || state.confirmed === 'INACTIVE' ? state.confirmed : null;
      d.candidate = state.candidate === 'ACTIVE' || state.candidate === 'INACTIVE' ? state.candidate : null;
      d.candidateRun = Number.isInteger(state.candidateRun) && state.candidateRun >= 0 ? state.candidateRun : 0;
    }
    return d;
  }
}

/** Opsi detektor dari konfigurasi efektif. */
function loadStateOptions(config) {
  const load = config.load || {};
  return {
    activeThresholdA: load.activeCurrentThresholdA ?? 0.5,
    inactiveThresholdA: load.inactiveCurrentThresholdA ?? 0.3,
    debounceSamples: load.activeDebounceSamples ?? 2
  };
}

module.exports = { LoadStateDetector, loadStateOptions, STATES };
