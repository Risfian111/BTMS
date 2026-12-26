'use strict';

/**
 * Filter tampilan untuk grafik/perbandingan. Data mentah TIDAK diubah;
 * filter hanya dipakai saat menggambar/menyampel ulang dan selalu ditandai
 * "difilter" pada judul/legenda.
 *
 *   none    : data mentah
 *   median5 : median bergerak terpusat 5 titik
 *   movavg5 : rata-rata bergerak terpusat 5 titik
 *
 * Jendela tidak melintasi nilai null maupun celah waktu > maxGapMs, dan
 * menyempit di tepi segmen. Nilai null tetap null (tidak diisi).
 */

const FILTERS = Object.freeze({
  none: { id: 'none', label: 'mentah (tanpa filter)', short: 'mentah' },
  median5: { id: 'median5', label: 'median bergerak 5 titik', short: 'median 5' },
  movavg5: { id: 'movavg5', label: 'rata-rata bergerak 5 titik', short: 'rata-rata 5' }
});

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function isValidFilter(kind) {
  return Object.prototype.hasOwnProperty.call(FILTERS, kind);
}

function medianOf(arr) {
  const v = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/**
 * @param {Array<number|null>} values
 * @param {number[]|null} t        waktu (ms) per titik; null = tanpa cek celah
 * @param {'none'|'median5'|'movavg5'} kind
 * @param {object} [opts]          { maxGapMs, window }
 * @returns {Array<number|null>}
 */
function applyFilter(values, t, kind = 'none', opts = {}) {
  if (!kind || kind === 'none') return values.slice();
  if (!isValidFilter(kind)) throw new RangeError(`filter tidak dikenal: ${kind}`);
  const half = Math.floor((opts.window || 5) / 2);
  const maxGap = isNum(opts.maxGapMs) ? opts.maxGapMs : Infinity;
  const n = values.length;
  const out = new Array(n).fill(null);
  // Segmen bersambung tanpa null dan tanpa celah waktu besar.
  let segStart = null;
  const flush = (end) => {
    if (segStart === null) return;
    for (let k = segStart; k <= end; k++) {
      const lo = Math.max(segStart, k - half);
      const hi = Math.min(end, k + half);
      const win = values.slice(lo, hi + 1);
      out[k] = kind === 'median5' ? medianOf(win) : win.reduce((a, b) => a + b, 0) / win.length;
    }
    segStart = null;
  };
  for (let k = 0; k < n; k++) {
    const v = values[k];
    if (!isNum(v)) { flush(k - 1); continue; }
    if (segStart !== null && t && isNum(t[k]) && isNum(t[k - 1]) && t[k] - t[k - 1] > maxGap) flush(k - 1);
    if (segStart === null) segStart = k;
  }
  flush(n - 1);
  return out;
}

module.exports = { FILTERS, isValidFilter, applyFilter };
