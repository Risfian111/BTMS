'use strict';

/**
 * Statistik deskriptif, regresi linier, dan metrik galat untuk kalibrasi,
 * validasi sensor, dan analisis antar pengujian.
 *
 * Seluruh fungsi mengabaikan nilai non-numerik (null/NaN) dan TIDAK
 * mengganti nilai hilang dengan nol. Bila data tidak mencukupi, hasilnya
 * null, bukan angka karangan.
 */

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function clean(values) {
  return values.filter(isFiniteNumber);
}

function sum(values) {
  // Penjumlahan Kahan untuk deret panjang (puluhan ribu sampel).
  let s = 0;
  let c = 0;
  for (const v of values) {
    const y = v - c;
    const t = s + y;
    c = (t - s) - y;
    s = t;
  }
  return s;
}

function mean(values) {
  const v = clean(values);
  return v.length ? sum(v) / v.length : null;
}

function median(values) {
  const v = clean(values).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** Persentil dengan interpolasi linier (metode Excel PERCENTILE.INC). */
function percentile(values, p) {
  const v = clean(values).sort((a, b) => a - b);
  if (!v.length || !(p >= 0 && p <= 100)) return null;
  if (v.length === 1) return v[0];
  const rank = (p / 100) * (v.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return v[lo] + (v[hi] - v[lo]) * (rank - lo);
}

function min(values) {
  const v = clean(values);
  return v.length ? v.reduce((a, b) => (b < a ? b : a)) : null;
}

function max(values) {
  const v = clean(values);
  return v.length ? v.reduce((a, b) => (b > a ? b : a)) : null;
}

/** Simpangan baku sampel (pembagi n-1). */
function stdev(values) {
  const v = clean(values);
  if (v.length < 2) return null;
  const m = sum(v) / v.length;
  return Math.sqrt(sum(v.map((x) => (x - m) ** 2)) / (v.length - 1));
}

/** Koefisien variasi dalam persen (std / |mean|). */
function coefficientOfVariation(values) {
  const m = mean(values);
  const s = stdev(values);
  if (m === null || s === null || m === 0) return null;
  return (s / Math.abs(m)) * 100;
}

// Nilai kritis t dua sisi untuk selang kepercayaan 95 % (df = 1..30).
const T95 = [
  null, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
  2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042
];

function tCritical95(df) {
  if (!Number.isInteger(df) || df < 1) return null;
  if (df <= 30) return T95[df];
  if (df <= 40) return 2.021;
  if (df <= 60) return 2.000;
  if (df <= 120) return 1.980;
  return 1.960;
}

/**
 * Selang kepercayaan 95 % untuk rata-rata (distribusi t).
 * Mengembalikan null bila n < minN (default 3), karena CI dari dua titik
 * tidak bermakna untuk laporan.
 */
function confidenceInterval95(values, minN = 3) {
  const v = clean(values);
  if (v.length < minN) return null;
  const m = sum(v) / v.length;
  const s = stdev(v);
  const t = tCritical95(v.length - 1);
  const half = t * s / Math.sqrt(v.length);
  return { mean: m, lower: m - half, upper: m + half, halfWidth: half, n: v.length, t };
}

/** Ringkasan deskriptif lengkap. */
function describe(values) {
  const v = clean(values);
  return {
    n: v.length,
    mean: mean(v),
    median: median(v),
    min: min(v),
    max: max(v),
    stdev: stdev(v),
    cvPct: coefficientOfVariation(v),
    ci95: confidenceInterval95(v)
  };
}

/**
 * Regresi linier kuadrat terkecil y = slope * x + intercept.
 * Pasangan yang salah satu nilainya tidak valid dibuang.
 */
function linearRegression(xs, ys) {
  const pairs = [];
  const n0 = Math.min(xs.length, ys.length);
  for (let k = 0; k < n0; k++) {
    if (isFiniteNumber(xs[k]) && isFiniteNumber(ys[k])) pairs.push([xs[k], ys[k]]);
  }
  const n = pairs.length;
  if (n < 2) return null;
  const mx = sum(pairs.map((p) => p[0])) / n;
  const my = sum(pairs.map((p) => p[1])) / n;
  const sxx = sum(pairs.map((p) => (p[0] - mx) ** 2));
  const sxy = sum(pairs.map((p) => (p[0] - mx) * (p[1] - my)));
  const syy = sum(pairs.map((p) => (p[1] - my) ** 2));
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const residuals = pairs.map(([x, y]) => y - (slope * x + intercept));
  const sse = sum(residuals.map((r) => r * r));
  const r2 = syy > 0 ? 1 - sse / syy : null;
  const dof = n - 2;
  const residualStd = dof > 0 ? Math.sqrt(sse / dof) : null;
  const slopeStdErr = dof > 0 ? Math.sqrt((sse / dof) / sxx) : null;
  const interceptStdErr = dof > 0
    ? Math.sqrt((sse / dof) * (1 / n + (mx * mx) / sxx)) : null;
  return {
    n, slope, intercept, r2, residuals, residualStd, slopeStdErr, interceptStdErr,
    xMean: mx, yMean: my, x: pairs.map((p) => p[0]), y: pairs.map((p) => p[1])
  };
}

/**
 * Metrik galat pengukuran terhadap acuan.
 *
 * error = measured - reference
 * MAPE hanya dihitung pada titik dengan |reference| >= minRefForPct agar
 * pembagian dengan nilai mendekati nol tidak menghasilkan persentase yang
 * menyesatkan. Titik yang dikecualikan dilaporkan jumlahnya.
 *
 * @param {number[]} reference
 * @param {number[]} measured
 * @param {object} [opts]
 * @param {number} [opts.minRefForPct=0.5]
 */
function errorMetrics(reference, measured, { minRefForPct = 0.5 } = {}) {
  const pairs = [];
  const n0 = Math.min(reference.length, measured.length);
  for (let k = 0; k < n0; k++) {
    if (isFiniteNumber(reference[k]) && isFiniteNumber(measured[k])) {
      pairs.push({ ref: reference[k], meas: measured[k], err: measured[k] - reference[k] });
    }
  }
  const n = pairs.length;
  if (n === 0) {
    return {
      n: 0, mae: null, rmse: null, maxAbsError: null, bias: null, stdError: null,
      mape: null, mapeN: 0, mapeExcluded: 0, minRefForPct, r2: null,
      meanRelativeErrorPct: null, errors: []
    };
  }
  const errs = pairs.map((p) => p.err);
  const absErrs = errs.map(Math.abs);
  const pctPairs = pairs.filter((p) => Math.abs(p.ref) >= minRefForPct);
  const pct = pctPairs.map((p) => (Math.abs(p.err) / Math.abs(p.ref)) * 100);
  const rel = pctPairs.map((p) => (p.err / Math.abs(p.ref)) * 100);
  const refMean = sum(pairs.map((p) => p.ref)) / n;
  const ssTot = sum(pairs.map((p) => (p.ref - refMean) ** 2));
  const ssRes = sum(errs.map((e) => e * e));
  return {
    n,
    mae: sum(absErrs) / n,
    rmse: Math.sqrt(ssRes / n),
    maxAbsError: max(absErrs),
    bias: sum(errs) / n,
    stdError: stdev(errs),
    mape: pct.length ? sum(pct) / pct.length : null,
    mapeN: pct.length,
    mapeExcluded: n - pct.length,
    minRefForPct,
    // R^2 pengukuran terhadap acuan (1 - SSres/SStot), hanya bermakna bila
    // acuan bervariasi (multi-titik).
    r2: n >= 3 && ssTot > 0 ? 1 - ssRes / ssTot : null,
    meanRelativeErrorPct: rel.length ? sum(rel) / rel.length : null,
    errors: errs
  };
}

/**
 * Repeatability: simpangan baku pembacaan berulang pada kondisi yang sama.
 * groups: Map/obyek kunci -> array nilai. Mengembalikan per grup dan
 * gabungan (pooled standard deviation).
 */
function repeatability(groups) {
  const entries = groups instanceof Map ? [...groups.entries()] : Object.entries(groups);
  const perGroup = [];
  let num = 0;
  let den = 0;
  for (const [key, values] of entries) {
    const v = clean(values);
    const s = stdev(v);
    perGroup.push({ key, n: v.length, mean: mean(v), stdev: s });
    if (s !== null) {
      num += (v.length - 1) * s * s;
      den += v.length - 1;
    }
  }
  return { groups: perGroup, pooledStdev: den > 0 ? Math.sqrt(num / den) : null };
}

module.exports = {
  isFiniteNumber,
  sum,
  mean,
  median,
  percentile,
  min,
  max,
  stdev,
  coefficientOfVariation,
  tCritical95,
  confidenceInterval95,
  describe,
  linearRegression,
  errorMetrics,
  repeatability
};
