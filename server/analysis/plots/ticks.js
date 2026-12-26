'use strict';

/**
 * Tick sumbu "bagus" (1, 2, 2,5, 5 x 10^k) dan format angka Indonesia
 * (koma desimal, titik ribuan dihindari agar tidak rancu di grafik).
 */

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function niceNum(range, round) {
  if (!(range > 0)) return 1;
  const exp = Math.floor(Math.log10(range));
  const f = range / 10 ** exp;
  let nf;
  if (round) {
    if (f < 1.5) nf = 1;
    else if (f < 2.25) nf = 2;
    else if (f < 3.5) nf = 2.5;
    else if (f < 7.5) nf = 5;
    else nf = 10;
  } else if (f <= 1) nf = 1;
  else if (f <= 2) nf = 2;
  else if (f <= 2.5) nf = 2.5;
  else if (f <= 5) nf = 5;
  else nf = 10;
  return nf * 10 ** exp;
}

/**
 * @param {number} min
 * @param {number} max
 * @param {number} [target=6]  jumlah tick yang diinginkan
 * @returns {{min:number, max:number, step:number, ticks:number[], decimals:number}}
 */
function niceScale(min, max, target = 6) {
  let lo = min;
  let hi = max;
  if (!isNum(lo) || !isNum(hi)) { lo = 0; hi = 1; }
  if (hi < lo) [lo, hi] = [hi, lo];
  if (hi === lo) {
    const pad = Math.abs(lo) > 0 ? Math.abs(lo) * 0.05 : 1;
    lo -= pad;
    hi += pad;
  }
  const range = niceNum(hi - lo, false);
  const step = niceNum(range / Math.max(1, target - 1), true);
  const nmin = Math.floor(lo / step) * step;
  const nmax = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = nmin; v <= nmax + step * 0.5; v += step) ticks.push(Number(v.toPrecision(12)));
  const decimals = Math.max(0, -Math.floor(Math.log10(step) + 1e-9) + (step / 10 ** Math.floor(Math.log10(step)) === 2.5 ? 1 : 0));
  return { min: nmin, max: nmax, step, ticks, decimals };
}

/** Format angka gaya Indonesia: koma desimal, tanda minus tipografis. */
function formatNumber(v, decimals = 2, locale = 'id') {
  if (!isNum(v)) return '–';
  const fixed = Math.abs(v) < 0.5 * 10 ** -decimals ? (0).toFixed(decimals) : v.toFixed(decimals);
  let s = fixed;
  if (locale === 'id') s = s.replace('.', ',');
  return s.startsWith('-') ? `\u2212${s.slice(1)}` : s;
}

/** Desimal yang wajar untuk menampilkan nilai tunggal. */
function autoDecimals(v) {
  if (!isNum(v) || v === 0) return 2;
  const a = Math.abs(v);
  if (a >= 1000) return 0;
  if (a >= 100) return 1;
  if (a >= 10) return 2;
  if (a >= 1) return 3;
  return Math.min(6, 2 - Math.floor(Math.log10(a)) + 1);
}

module.exports = { niceNum, niceScale, formatNumber, autoDecimals };
