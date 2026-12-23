'use strict';

/**
 * State of Charge (SoC), Depth of Discharge (DoD), dan indikator kapasitas.
 *
 *   SoC(t) = SoC_initial + (Net_Ah / Q_effective) * 100 %
 *   Net_Ah = Ah_charge - Ah_discharge      (discharge menurunkan SoC)
 *
 * SoC awal TIDAK diasumsikan 100 %. Prioritas sumber SoC awal:
 *   1. 'manual'  : diisi operator pada form sesi
 *   2. 'bms'     : SoC JK BMS pada awal sesi (bila payload menyediakannya)
 *   3. 'unknown' : SoC absolut tidak dihitung; yang tersedia hanya
 *                  perubahan SoC relatif dan DoD sesi relatif terhadap Q_eff.
 *
 * Tidak ada estimasi SoC dari tegangan (OCV-SoC) karena kurva OCV-SoC
 * baterai ini belum diidentifikasi; mengarang kurva akan menghasilkan angka
 * yang tampak presisi tetapi tidak dapat dipertanggungjawabkan.
 */

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

const INITIAL_SOC_METHODS = Object.freeze(['manual', 'bms', 'unknown']);

/**
 * Tentukan SoC awal berdasarkan data yang benar-benar tersedia.
 * @param {object} p
 * @param {number|null} p.manualPct   input operator (0..100)
 * @param {number|null} p.bmsPct      SoC BMS pada awal sesi
 * @returns {{pct:(number|null), method:string, note:string}}
 */
function resolveInitialSoc({ manualPct = null, bmsPct = null } = {}) {
  if (isFiniteNumber(manualPct) && manualPct >= 0 && manualPct <= 100) {
    return { pct: manualPct, method: 'manual', note: 'SoC awal diisi operator.' };
  }
  if (isFiniteNumber(bmsPct) && bmsPct >= 0 && bmsPct <= 100) {
    return { pct: bmsPct, method: 'bms', note: 'SoC awal dari JK BMS pada awal sesi.' };
  }
  return {
    pct: null,
    method: 'unknown',
    note: 'SoC awal tidak diketahui: SoC absolut tidak dihitung, hanya perubahan relatif.'
  };
}

/**
 * Hitung SoC Coulomb Counting dan turunannya.
 *
 * @param {object} p
 * @param {number|null} p.initialSocPct
 * @param {number} p.capacityAh        kapasitas efektif (Q_eff)
 * @param {number} p.ahDischarge
 * @param {number} p.ahCharge
 */
function coulombCountingSoc({ initialSocPct, capacityAh, ahDischarge, ahCharge }) {
  if (!isFiniteNumber(capacityAh) || capacityAh <= 0) {
    throw new RangeError('kapasitas efektif harus > 0');
  }
  const dis = isFiniteNumber(ahDischarge) ? ahDischarge : 0;
  const chg = isFiniteNumber(ahCharge) ? ahCharge : 0;
  const netAh = chg - dis;
  const deltaSocPct = (netAh / capacityAh) * 100;
  const sessionDodPct = (dis / capacityAh) * 100;

  if (!isFiniteNumber(initialSocPct)) {
    return {
      socPct: null,
      socDisplayPct: null,
      deltaSocPct,
      dodPct: null,
      sessionDodPct,
      remainingAh: null,
      dischargedAh: dis,
      netAh,
      outOfRange: false,
      basis: 'relative'
    };
  }
  const socPct = initialSocPct + deltaSocPct;
  return {
    socPct,
    // Untuk tampilan saja; nilai mentah tetap disimpan agar SoC awal yang
    // keliru dapat terdeteksi (SoC < 0 % atau > 100 %).
    socDisplayPct: Math.min(100, Math.max(0, socPct)),
    deltaSocPct,
    dodPct: 100 - socPct,
    sessionDodPct,
    remainingAh: (socPct / 100) * capacityAh,
    dischargedAh: dis,
    netAh,
    outOfRange: socPct < 0 || socPct > 100,
    basis: 'absolute'
  };
}

/**
 * Indikator kapasitas pack. 'retentionEstimatePct' = Q_eff / Q_nominal
 * adalah ESTIMASI dari asumsi kapasitas efektif, BUKAN SoH tervalidasi.
 *
 * @param {object} p
 * @param {number} p.nominalAh     30
 * @param {number} p.effectiveAh   22
 * @param {object|null} [p.capacityTest]  hasil uji kapasitas yang memenuhi prosedur
 *        { measuredAh, eligible:boolean, reasons:string[] }
 */
function capacityIndicators({ nominalAh, effectiveAh, capacityTest = null }) {
  const retentionEstimatePct = nominalAh > 0 ? (effectiveAh / nominalAh) * 100 : null;
  const validated = Boolean(capacityTest && capacityTest.eligible &&
    isFiniteNumber(capacityTest.measuredAh));
  return {
    nominalCapacityAh: nominalAh,
    effectiveCapacityAh: effectiveAh,
    retentionEstimatePct,
    retentionEstimateNote: 'Estimasi dari asumsi kapasitas efektif; bukan SoH tervalidasi.',
    sohStatus: validated ? 'VALIDATED' : 'NOT_VALIDATED',
    sohStatusLabel: validated ? 'Tervalidasi (uji kapasitas)' : 'Belum tervalidasi',
    sohPct: validated ? (capacityTest.measuredAh / nominalAh) * 100 : null,
    measuredCapacityAh: validated ? capacityTest.measuredAh : null
  };
}

module.exports = { INITIAL_SOC_METHODS, resolveInitialSoc, coulombCountingSoc, capacityIndicators };
