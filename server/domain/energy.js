'use strict';

/**
 * Integrasi kapasitas (Ah) dan energi (Wh) — COULOMB COUNTING.
 *
 * Metode: aturan trapesium berbasis timestamp aktual tiap sampel.
 *
 *   Q_discharge = integral( max(-I(t), 0) dt ) / 3600          [Ah]
 *   Q_charge    = integral( max( I(t), 0) dt ) / 3600          [Ah]
 *   E_discharge = integral( V(t) * max(-I(t), 0) dt ) / 3600   [Wh]
 *   E_charge    = integral( V(t) * max( I(t), 0) dt ) / 3600   [Wh]
 *
 * Konvensi internal V2 (dikonversi di session-energy.js): DISCHARGE NEGATIF, CHARGE POSITIF.
 *
 * Aturan integritas data (sengaja ketat):
 *   - Nilai null/NaN TIDAK PERNAH dianggap nol. Interval yang salah satu
 *     ujungnya tidak valid tidak diintegrasikan dan dicatat sebagai
 *     durasi hilang (missing).
 *   - Interval lebih panjang dari maxGapMs (komunikasi terputus) tidak
 *     dijembatani. Durasinya masuk 'missing' dan dicatat sebagai gap.
 *     Perkiraan Ah yang hilang dihitung TERPISAH (label ESTIMASI) dan tidak
 *     pernah ditambahkan ke total terukur.
 *   - Timestamp yang tidak maju (duplikat / out-of-order) diabaikan.
 *   - Arus dengan |I| < deadband dianggap 0 A (bukan null) untuk menekan
 *     akumulasi derau offset saat idle.
 *   - Periode jeda yang disengaja (pause, sesi di-resume) dicatat sebagai
 *     'excluded', bukan 'missing'.
 *
 * Kelas ini tidak bergantung pada konfigurasi global sehingga mudah diuji
 * secara deterministik dan dapat dijalankan paralel untuk beberapa sumber
 * arus (INA226, JK BMS, arus terpilih) tanpa saling memengaruhi.
 */

const MS_PER_HOUR = 3600000;

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

const MISSING_STATUS = Object.freeze({
  NONE: 'NONE',             // tidak ada durasi hilang
  MINOR: 'MINOR',           // cakupan >= 98 %
  MODERATE: 'MODERATE',     // cakupan >= 90 %
  SIGNIFICANT: 'SIGNIFICANT', // cakupan < 90 %
  NO_DATA: 'NO_DATA'
});

class EnergyIntegrator {
  /**
   * @param {object} [opts]
   * @param {number} [opts.maxGapMs=5000]   interval maksimum yang masih diintegrasikan
   * @param {number} [opts.deadbandA=0.10]  |I| di bawah nilai ini dianggap 0 A
   * @param {string} [opts.label]           nama kanal (ina | bms | selected)
   */
  constructor({ maxGapMs = 5000, deadbandA = 0.10, label = 'selected' } = {}) {
    if (!(maxGapMs > 0)) throw new RangeError('maxGapMs harus > 0');
    if (!(deadbandA >= 0)) throw new RangeError('deadbandA harus >= 0');
    this.maxGapMs = maxGapMs;
    this.deadbandA = deadbandA;
    this.label = label;
    this.reset();
  }

  reset() {
    // Akumulator dalam ampere-milidetik dan watt-milidetik agar pembulatan
    // tidak menumpuk; dikonversi ke Ah/Wh hanya saat snapshot.
    this.qDisAms = 0;
    this.qChgAms = 0;
    this.eDisWms = 0;
    this.eChgWms = 0;
    this.estMissingDisAms = 0;
    this.estMissingChgAms = 0;

    this.integratedMs = 0;     // durasi yang terintegrasi (Ah)
    this.missingMs = 0;        // durasi hilang (gap, data tidak valid)
    this.excludedMs = 0;       // durasi jeda yang disengaja
    this.whMissingMs = 0;      // interval Ah terintegrasi tetapi tegangan tidak valid
    this.gapCount = 0;
    this.nonMonotonicCount = 0;
    this.totalSamples = 0;
    this.validSamples = 0;     // arus valid
    this.validPowerSamples = 0;

    this.maxDischargePowerW = null;
    this.maxChargePowerW = null;
    this.maxDischargeCurrentA = null; // besaran

    this.firstMs = null;
    this.lastMs = null;
    this.prev = null;          // { t, i, v } sampel valid terakhir yang bersambung
    this.pendingBreak = null;  // 'missing' | 'excluded'
  }

  _deadband(i) {
    return Math.abs(i) < this.deadbandA ? 0 : i;
  }

  /**
   * Putus kesinambungan integrasi. Interval dari sampel terakhir hingga
   * sampel berikutnya tidak diintegrasikan dan dicatat sesuai 'kind'.
   * @param {'missing'|'excluded'} kind
   */
  markBreak(kind = 'missing') {
    this.prev = null;
    // 'excluded' menang atas 'missing' bila keduanya ditandai.
    if (this.pendingBreak !== 'excluded') this.pendingBreak = kind;
  }

  /**
   * Masukkan satu sampel.
   * @param {number} tMs          waktu sampel (ms epoch atau monotonic)
   * @param {number|null} currentA  arus (discharge negatif)
   * @param {number|null} voltageV  tegangan untuk energi
   * @returns {{status:'first'|'integrated'|'gap'|'invalid_current'|'non_monotonic'|'after_break', dtMs:number}}
   */
  update(tMs, currentA, voltageV) {
    if (!isFiniteNumber(tMs)) return { status: 'non_monotonic', dtMs: 0 };

    if (this.lastMs !== null && tMs <= this.lastMs) {
      this.nonMonotonicCount++;
      return { status: 'non_monotonic', dtMs: 0 };
    }

    this.totalSamples++;
    const sinceLast = this.lastMs === null ? 0 : tMs - this.lastMs;
    if (this.firstMs === null) this.firstMs = tMs;
    this.lastMs = tMs;
    // Celah dihitung dari jarak antarsampel, juga bila pemanggil sudah memutus
    // kesinambungan. Jeda yang disengaja bukan celah.
    if (sinceLast > this.maxGapMs && this.pendingBreak !== 'excluded') this.gapCount++;

    const currentValid = isFiniteNumber(currentA);
    const voltageValid = isFiniteNumber(voltageV) && voltageV > 0;

    if (!currentValid) {
      // Interval sejak sampel sebelumnya tidak dapat diintegrasikan.
      this._accountUnintegrated(sinceLast);
      this.prev = null;
      this.pendingBreak = null;
      return { status: 'invalid_current', dtMs: sinceLast };
    }

    this.validSamples++;
    const i = this._deadband(currentA);
    const v = voltageValid ? voltageV : null;

    if (v !== null) {
      this.validPowerSamples++;
      const pDis = v * Math.max(-i, 0);
      const pChg = v * Math.max(i, 0);
      if (pDis > 0 && (this.maxDischargePowerW === null || pDis > this.maxDischargePowerW)) this.maxDischargePowerW = pDis;
      if (pChg > 0 && (this.maxChargePowerW === null || pChg > this.maxChargePowerW)) this.maxChargePowerW = pChg;
    }
    const iDis = Math.max(-i, 0);
    if (iDis > 0 && (this.maxDischargeCurrentA === null || iDis > this.maxDischargeCurrentA)) {
      this.maxDischargeCurrentA = iDis;
    }

    let status;
    if (this.prev === null) {
      status = this.totalSamples === 1 ? 'first' : 'after_break';
      this._accountUnintegrated(sinceLast);
    } else {
      const dt = tMs - this.prev.t;
      const dis0 = Math.max(-this.prev.i, 0);
      const dis1 = Math.max(-i, 0);
      const chg0 = Math.max(this.prev.i, 0);
      const chg1 = Math.max(i, 0);
      if (dt > this.maxGapMs) {
        this.missingMs += dt;
        // Estimasi (bukan pengukuran): rata-rata arus kedua ujung gap.
        this.estMissingDisAms += ((dis0 + dis1) / 2) * dt;
        this.estMissingChgAms += ((chg0 + chg1) / 2) * dt;
        status = 'gap';
      } else {
        this.qDisAms += ((dis0 + dis1) / 2) * dt;
        this.qChgAms += ((chg0 + chg1) / 2) * dt;
        this.integratedMs += dt;
        if (v !== null && this.prev.v !== null) {
          this.eDisWms += ((this.prev.v * dis0 + v * dis1) / 2) * dt;
          this.eChgWms += ((this.prev.v * chg0 + v * chg1) / 2) * dt;
        } else {
          this.whMissingMs += dt;
        }
        status = 'integrated';
      }
    }

    this.prev = { t: tMs, i, v };
    this.pendingBreak = null;
    return { status, dtMs: sinceLast };
  }

  _accountUnintegrated(dtMs) {
    if (!(dtMs > 0)) return;
    if (this.pendingBreak === 'excluded') this.excludedMs += dtMs;
    else this.missingMs += dtMs;
  }

  /** Hasil kumulatif saat ini (satuan SI yang lazim di laporan). */
  snapshot() {
    const ahDischarge = this.qDisAms / MS_PER_HOUR;
    const ahCharge = this.qChgAms / MS_PER_HOUR;
    const whDischarge = this.eDisWms / MS_PER_HOUR;
    const whCharge = this.eChgWms / MS_PER_HOUR;
    const observedMs = this.integratedMs + this.missingMs;
    const coveragePct = observedMs > 0 ? (this.integratedMs / observedMs) * 100 : null;
    const integratedWhMs = this.integratedMs - this.whMissingMs;

    let missingStatus;
    if (this.totalSamples === 0) missingStatus = MISSING_STATUS.NO_DATA;
    else if (this.missingMs === 0) missingStatus = MISSING_STATUS.NONE;
    else if (coveragePct >= 98) missingStatus = MISSING_STATUS.MINOR;
    else if (coveragePct >= 90) missingStatus = MISSING_STATUS.MODERATE;
    else missingStatus = MISSING_STATUS.SIGNIFICANT;

    return {
      label: this.label,
      ahDischarge,
      ahCharge,
      ahNet: ahCharge - ahDischarge,
      whDischarge,
      whCharge,
      whNet: whCharge - whDischarge,
      // Daya rata-rata pada durasi yang energinya terintegrasi.
      avgDischargePowerW: integratedWhMs > 0 ? whDischarge / (integratedWhMs / MS_PER_HOUR) : null,
      avgNetPowerW: integratedWhMs > 0 ? (whCharge - whDischarge) / (integratedWhMs / MS_PER_HOUR) : null,
      maxDischargePowerW: this.maxDischargePowerW,
      maxChargePowerW: this.maxChargePowerW,
      maxDischargeCurrentA: this.maxDischargeCurrentA,
      quality: {
        integratedDurationS: this.integratedMs / 1000,
        missingDurationS: this.missingMs / 1000,
        excludedDurationS: this.excludedMs / 1000,
        energyMissingDurationS: this.whMissingMs / 1000,
        coveragePct,
        validSamplePct: this.totalSamples > 0 ? (this.validSamples / this.totalSamples) * 100 : null,
        totalSamples: this.totalSamples,
        validSamples: this.validSamples,
        gapCount: this.gapCount,
        nonMonotonicCount: this.nonMonotonicCount,
        missingStatus,
        // ESTIMASI terpisah, tidak termasuk total terukur.
        estimatedMissingAhDischarge: this.estMissingDisAms / MS_PER_HOUR,
        estimatedMissingAhCharge: this.estMissingChgAms / MS_PER_HOUR,
        maxGapMs: this.maxGapMs,
        deadbandA: this.deadbandA
      },
      firstMs: this.firstMs,
      lastMs: this.lastMs
    };
  }

  /** State lengkap untuk persistensi (pemulihan sesi setelah restart). */
  toState() {
    return {
      v: 1,
      label: this.label,
      maxGapMs: this.maxGapMs,
      deadbandA: this.deadbandA,
      qDisAms: this.qDisAms,
      qChgAms: this.qChgAms,
      eDisWms: this.eDisWms,
      eChgWms: this.eChgWms,
      estMissingDisAms: this.estMissingDisAms,
      estMissingChgAms: this.estMissingChgAms,
      integratedMs: this.integratedMs,
      missingMs: this.missingMs,
      excludedMs: this.excludedMs,
      whMissingMs: this.whMissingMs,
      gapCount: this.gapCount,
      nonMonotonicCount: this.nonMonotonicCount,
      totalSamples: this.totalSamples,
      validSamples: this.validSamples,
      validPowerSamples: this.validPowerSamples,
      maxDischargePowerW: this.maxDischargePowerW,
      maxChargePowerW: this.maxChargePowerW,
      maxDischargeCurrentA: this.maxDischargeCurrentA,
      firstMs: this.firstMs,
      lastMs: this.lastMs,
      prev: this.prev,
      pendingBreak: this.pendingBreak
    };
  }

  /**
   * Pulihkan dari state tersimpan. Interval antara sampel terakhir sebelum
   * restart dan sampel pertama sesudahnya SELALU dicatat sebagai missing.
   */
  static fromState(state, overrides = {}) {
    const integ = new EnergyIntegrator({
      maxGapMs: overrides.maxGapMs ?? state.maxGapMs,
      deadbandA: overrides.deadbandA ?? state.deadbandA,
      label: state.label
    });
    for (const key of Object.keys(integ)) {
      if (key in state && !['maxGapMs', 'deadbandA', 'label'].includes(key)) integ[key] = state[key];
    }
    integ.markBreak('missing');
    return integ;
  }
}

/**
 * Integrasi offline atas deret sampel (dipakai untuk ringkasan, impor CSV
 * lama, dan uji regresi). Sampel diurutkan berdasarkan waktu terlebih dahulu.
 *
 * @param {Array<{t:number, i:(number|null), v:(number|null), break?:('missing'|'excluded')}>} samples
 * @param {object} opts  sama dengan konstruktor EnergyIntegrator
 */
function integrateSeries(samples, opts = {}) {
  const integ = new EnergyIntegrator(opts);
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const cumulative = [];
  for (const s of sorted) {
    if (s.break) integ.markBreak(s.break);
    integ.update(s.t, s.i, s.v);
    cumulative.push({
      t: s.t,
      ahDischarge: integ.qDisAms / MS_PER_HOUR,
      ahCharge: integ.qChgAms / MS_PER_HOUR,
      whDischarge: integ.eDisWms / MS_PER_HOUR,
      whCharge: integ.eChgWms / MS_PER_HOUR
    });
  }
  return { result: integ.snapshot(), cumulative };
}

module.exports = { EnergyIntegrator, integrateSeries, MISSING_STATUS, MS_PER_HOUR };
