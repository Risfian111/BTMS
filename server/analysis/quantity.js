'use strict';

/**
 * Besaran berlabel untuk ringkasan analisis (Bab IV).
 *
 * Setiap angka di ringkasan berbentuk:
 *   { value: number|null, unit: string, method: string, n: number }
 * - value null  = tidak dapat dihitung (data tidak ada / tidak valid). Tidak
 *   pernah diganti 0.
 * - n           = jumlah titik data yang benar-benar dipakai.
 * - method      = cara perhitungan (Bahasa Indonesia), cukup untuk ditulis
 *   ulang di metodologi laporan.
 * Field tambahan opsional: note, t (epoch ms), elapsedS, channel, index.
 */

const stats = require('../domain/statistics');

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

/** Buang derau floating point (mis. 460.99999999999983 -> 461) tanpa kehilangan presisi ilmiah. */
function clean(value) {
  return Number(value.toPrecision(12));
}

function quantity(value, unit, method, n, extra) {
  const ok = isNum(value);
  const out = {
    value: ok ? clean(value) : null,
    unit: unit || '',
    method: method || '',
    n: Number.isInteger(n) && n >= 0 ? n : (ok ? 1 : 0)
  };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

/** Besaran yang tidak dapat dihitung, dengan alasan. */
function unavailable(unit, method, note) {
  return quantity(null, unit, method, 0, note ? { note } : undefined);
}

const CI_NOTE = 'asumsi sampel independen; deret waktu berautokorelasi sehingga CI terlalu sempit ' +
  '(inferensi antarperlakuan memakai repetisi antarsesi)';

/**
 * Statistik deskriptif lengkap sebagai kumpulan besaran.
 * @param {Array<number|null>} values
 * @param {string} unit
 * @param {string} method  deskripsi data yang dirangkum
 * @param {object} [opts]  { percentiles: boolean }
 */
function describeQuantity(values, unit, method, opts = {}) {
  const v = values.filter(isNum);
  const n = v.length;
  const d = stats.describe(v);
  const ci = d.ci95;
  const out = {
    n,
    mean: quantity(d.mean, unit, `${method}; rata-rata aritmetika`, n),
    median: quantity(d.median, unit, `${method}; median`, n),
    std: quantity(d.stdev, unit, `${method}; simpangan baku sampel (pembagi n-1)`, n),
    min: quantity(d.min, unit, `${method}; minimum`, n),
    max: quantity(d.max, unit, `${method}; maksimum`, n),
    cvPct: quantity(d.cvPct, '%', `${method}; koefisien variasi = std/|rata-rata| x 100`, n),
    ci95Lower: quantity(ci ? ci.lower : null, unit, `${method}; batas bawah CI 95 % rata-rata`, n, { note: CI_NOTE }),
    ci95Upper: quantity(ci ? ci.upper : null, unit, `${method}; batas atas CI 95 % rata-rata`, n, { note: CI_NOTE })
  };
  if (opts.percentiles) {
    out.p10 = quantity(n ? stats.percentile(v, 10) : null, unit, `${method}; persentil 10 (interpolasi linier)`, n);
    out.p90 = quantity(n ? stats.percentile(v, 90) : null, unit, `${method}; persentil 90 (interpolasi linier)`, n);
  }
  return out;
}

function isQuantity(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x) &&
    'value' in x && 'unit' in x && 'method' in x && 'n' in x;
}

/**
 * Ratakan ringkasan menjadi baris { key, value, unit, method, n, note }.
 * Dipakai ekspor summary.csv, sheet statistik, dan halaman ringkasan PDF.
 */
function flattenQuantities(obj, prefix = '', out = []) {
  if (isQuantity(obj)) {
    out.push({
      key: prefix,
      value: obj.value,
      unit: obj.unit,
      method: obj.method,
      n: obj.n,
      note: obj.note || null
    });
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => flattenQuantities(item, `${prefix}[${i}]`, out));
    return out;
  }
  if (obj !== null && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      flattenQuantities(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

module.exports = { isNum, clean, quantity, unavailable, describeQuantity, isQuantity, flattenQuantities, CI_NOTE };
