'use strict';

/**
 * Model beban CONSTANT RESISTANCE (wirewound paralel).
 *
 * Pengujian discharge V2 tidak memakai setpoint arus. Beban berupa N buah
 * resistor wirewound identik yang dirangkai paralel, sehingga arus aktual
 * berubah mengikuti tegangan baterai, resistansi kabel, MOSFET BMS,
 * sambungan, dan pemanasan resistor. Nilai di modul ini adalah PREDIKSI
 * TEORITIS dan TIDAK PERNAH dipakai sebagai pengganti hasil pengukuran.
 *
 *   R_eq      = R_resistor / N                (nominal, resistor identik)
 *   1 / R_eq  = sum(1 / R_i)                  (bila resistansi tiap resistor diukur)
 *   I_theo(t) = V_load(t) / R_eq
 *   P_theo(t) = V_load(t)^2 / R_eq
 *   C_actual  = |I_actual(t)| / Q_effective
 *
 * Tegangan terminal beban tidak diukur oleh hardware saat ini, sehingga
 * V_load didekati dengan tegangan pack (basis 'pack_terminal'). Pendekatan
 * ini mengabaikan jatuh tegangan pada kabel/MOSFET/shunt antara pack dan
 * beban, sehingga I_theo cenderung sedikit lebih besar daripada arus aktual.
 */

const VOLTAGE_BASIS = Object.freeze({
  LOAD_TERMINAL: 'load_terminal',
  PACK_TERMINAL: 'pack_terminal'
});

const VOLTAGE_BASIS_NOTE = Object.freeze({
  load_terminal: 'Tegangan terminal beban terukur.',
  pack_terminal: 'Tegangan terminal beban tidak tersedia; dipakai tegangan pack sebagai ' +
    'pendekatan (jatuh tegangan kabel, MOSFET BMS, shunt, dan sambungan diabaikan).'
});

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function positiveOrNull(x) {
  const n = typeof x === 'string' && x.trim() !== '' ? Number(x) : x;
  return isFiniteNumber(n) && n > 0 ? n : null;
}

/**
 * Hitung resistansi ekuivalen.
 *
 * @param {object} p
 * @param {number} p.count            jumlah resistor paralel (bilangan bulat >= 1)
 * @param {number} p.nominalOhm       resistansi nominal tiap resistor
 * @param {number[]|number|null} [p.measuredOhm]  resistansi terukur: array per resistor
 *        (panjang = count) atau satu angka rata-rata per resistor
 * @param {number|null} [p.measuredEquivalentOhm] resistansi ekuivalen yang diukur langsung
 *        (mis. dengan milliohm-meter pada terminal beban)
 * @returns {{
 *   count:number, nominalOhm:number, nominalEquivalentOhm:number,
 *   measuredPerResistorOhm:(number[]|null), measuredEquivalentOhm:(number|null),
 *   equivalentOhm:number, basis:'measured_equivalent'|'measured_each'|'measured_mean'|'nominal',
 *   deviationFromNominalPct:(number|null)
 * }}
 */
function equivalentResistance({ count, nominalOhm, measuredOhm = null, measuredEquivalentOhm = null }) {
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`jumlah resistor harus bilangan bulat >= 1 (diterima: ${count})`);
  }
  const rNom = positiveOrNull(nominalOhm);
  if (rNom === null) throw new RangeError('resistansi nominal harus > 0');

  const nominalEquivalentOhm = rNom / count;

  let measuredPerResistorOhm = null;
  let basis = 'nominal';
  let equivalentOhm = nominalEquivalentOhm;

  const directEq = positiveOrNull(measuredEquivalentOhm);
  if (Array.isArray(measuredOhm)) {
    const values = measuredOhm.map(positiveOrNull);
    if (values.length === count && values.every((v) => v !== null)) {
      measuredPerResistorOhm = values;
    }
  } else if (positiveOrNull(measuredOhm) !== null) {
    measuredPerResistorOhm = new Array(count).fill(positiveOrNull(measuredOhm));
  }

  if (directEq !== null) {
    equivalentOhm = directEq;
    basis = 'measured_equivalent';
  } else if (measuredPerResistorOhm) {
    const conductance = measuredPerResistorOhm.reduce((g, r) => g + 1 / r, 0);
    equivalentOhm = 1 / conductance;
    basis = Array.isArray(measuredOhm) ? 'measured_each' : 'measured_mean';
  }

  return {
    count,
    nominalOhm: rNom,
    nominalEquivalentOhm,
    measuredPerResistorOhm,
    measuredEquivalentOhm: directEq,
    equivalentOhm,
    basis,
    deviationFromNominalPct: basis === 'nominal'
      ? null
      : ((equivalentOhm - nominalEquivalentOhm) / nominalEquivalentOhm) * 100
  };
}

/**
 * Arus dan daya teoritis pada satu titik waktu.
 * Mengembalikan BESARAN (selalu >= 0). Tanda konvensi sistem (discharge
 * negatif) diterapkan oleh pemanggil, karena model beban resistif hanya
 * dapat menyerap energi dari baterai.
 *
 * @param {number|null} loadVoltageV
 * @param {number} equivalentOhm
 * @returns {{currentA:(number|null), powerW:(number|null)}}
 */
function theoreticalAt(loadVoltageV, equivalentOhm) {
  if (!isFiniteNumber(loadVoltageV) || loadVoltageV <= 0 ||
      !isFiniteNumber(equivalentOhm) || equivalentOhm <= 0) {
    return { currentA: null, powerW: null };
  }
  return {
    currentA: loadVoltageV / equivalentOhm,
    powerW: (loadVoltageV * loadVoltageV) / equivalentOhm
  };
}

/**
 * C-rate dari arus (nilai mutlak) terhadap kapasitas acuan.
 * @param {number|null} currentA
 * @param {number} capacityAh  kapasitas efektif (default sistem: 22 Ah)
 */
function cRate(currentA, capacityAh) {
  if (!isFiniteNumber(currentA) || !isFiniteNumber(capacityAh) || capacityAh <= 0) return null;
  return Math.abs(currentA) / capacityAh;
}

/**
 * Deviasi nilai aktual terhadap teoritis, dihitung pada BESARAN.
 * @returns {{absolute:(number|null), percent:(number|null)}}
 *   absolute = |aktual| - |teoritis|; percent relatif terhadap |teoritis|.
 */
function deviation(actual, theoretical) {
  if (!isFiniteNumber(actual) || !isFiniteNumber(theoretical)) {
    return { absolute: null, percent: null };
  }
  const a = Math.abs(actual);
  const t = Math.abs(theoretical);
  return {
    absolute: a - t,
    percent: t > 0 ? ((a - t) / t) * 100 : null
  };
}

/**
 * Resistansi beban semu dari pengukuran: R_app = V / |I|.
 * Dipakai sebagai cek konsistensi model beban, BUKAN sebagai penentu
 * sensor mana yang benar.
 */
function apparentResistance(voltageV, currentA, minCurrentA = 0.5) {
  if (!isFiniteNumber(voltageV) || !isFiniteNumber(currentA)) return null;
  const i = Math.abs(currentA);
  if (i < minCurrentA || voltageV <= 0) return null;
  return voltageV / i;
}

/**
 * Tabel prediksi untuk varian standar pada tegangan acuan (default:
 * tegangan nominal pack). Dipakai halaman sesi, dokumentasi, dan uji.
 *
 * @param {object} p
 * @param {number[]} p.counts             mis. [2, 4, 6]
 * @param {number} p.nominalOhm           6.8
 * @param {number} p.referenceVoltageV    19.2 (6 x 3.2 V)
 * @param {number} p.capacityAh           22
 * @param {number} [p.resistorPowerRatingW] 100
 */
function predictionTable({ counts, nominalOhm, referenceVoltageV, capacityAh, resistorPowerRatingW = null }) {
  return counts.map((count) => {
    const eq = equivalentResistance({ count, nominalOhm });
    const th = theoreticalAt(referenceVoltageV, eq.equivalentOhm);
    const perResistorW = th.powerW === null ? null : th.powerW / count;
    return {
      count,
      equivalentOhm: eq.equivalentOhm,
      referenceVoltageV,
      currentA: th.currentA,
      powerW: th.powerW,
      powerPerResistorW: perResistorW,
      resistorLoadingPct: resistorPowerRatingW && perResistorW !== null
        ? (perResistorW / resistorPowerRatingW) * 100 : null,
      cRate: cRate(th.currentA, capacityAh)
    };
  });
}

module.exports = {
  VOLTAGE_BASIS,
  VOLTAGE_BASIS_NOTE,
  equivalentResistance,
  theoreticalAt,
  cRate,
  deviation,
  apparentResistance,
  predictionTable
};
