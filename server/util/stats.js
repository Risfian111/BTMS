'use strict';

/**
 * Statistik dasar yang mengabaikan nilai null.
 *
 * Semua fungsi di sini mengembalikan null bila tidak ada data sah,
 * dan tidak pernah mengembalikan 0 sebagai pengganti "tidak ada data".
 * Membedakan keduanya adalah inti dari validasi di pipeline ini.
 */

function finiteOnly(arr) {
  return arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
}

function median(arr) {
  const v = finiteOnly(arr);
  if (v.length === 0) return null;
  const s = [...v].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mean(arr) {
  const v = finiteOnly(arr);
  if (v.length === 0) return null;
  return v.reduce((a, b) => a + b, 0) / v.length;
}

function min(arr) {
  const v = finiteOnly(arr);
  return v.length ? Math.min(...v) : null;
}

function max(arr) {
  const v = finiteOnly(arr);
  return v.length ? Math.max(...v) : null;
}

/** Mengembalikan { value, index } dengan index mengacu ke array ASLI. */
function minWithIndex(arr) {
  let best = null;
  let idx = -1;
  arr.forEach((v, i) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    if (best === null || v < best) { best = v; idx = i; }
  });
  return best === null ? null : { value: best, index: idx };
}

function maxWithIndex(arr) {
  let best = null;
  let idx = -1;
  arr.forEach((v, i) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    if (best === null || v > best) { best = v; idx = i; }
  });
  return best === null ? null : { value: best, index: idx };
}

/** Selisih maksimum-minimum. Dipakai sebagai indikator kesehatan sensor. */
function spread(arr) {
  const hi = max(arr);
  const lo = min(arr);
  return hi === null || lo === null ? null : hi - lo;
}

/** Pembulatan dengan presisi tetap, mengembalikan number bukan string. */
function round(value, decimals) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const f = Math.pow(10, decimals);
  return Math.round(value * f) / f;
}

/**
 * Largest Triangle Three Buckets.
 * Mempertahankan bentuk visual kurva jauh lebih baik daripada pengambilan
 * tiap-n-titik, sehingga puncak dan lembah tidak hilang saat 9000 titik
 * sesi penuh diringkas menjadi ~1000 titik untuk chart.
 */
function downsampleLTTB(data, threshold) {
  const n = data.length;
  if (threshold >= n || threshold < 3) return data.slice();

  const sampled = [data[0]];
  const every = (n - 2) / (threshold - 2);
  let a = 0;

  for (let i = 0; i < threshold - 2; i++) {
    const rangeStart = Math.floor((i + 1) * every) + 1;
    const rangeEnd = Math.min(Math.floor((i + 2) * every) + 1, n);

    let avgX = 0;
    let avgY = 0;
    let count = 0;
    for (let j = rangeStart; j < rangeEnd; j++) {
      if (data[j].y === null) continue;
      avgX += data[j].x;
      avgY += data[j].y;
      count++;
    }
    if (count === 0) { a = rangeStart; sampled.push(data[rangeStart] || data[a]); continue; }
    avgX /= count;
    avgY /= count;

    const bucketStart = Math.floor(i * every) + 1;
    const bucketEnd = Math.floor((i + 1) * every) + 1;

    const pointA = data[a];
    let maxArea = -1;
    let chosen = bucketStart;

    for (let j = bucketStart; j < bucketEnd && j < n; j++) {
      if (data[j].y === null || pointA.y === null) continue;
      const area = Math.abs(
        (pointA.x - avgX) * (data[j].y - pointA.y) -
        (pointA.x - data[j].x) * (avgY - pointA.y)
      ) / 2;
      if (area > maxArea) { maxArea = area; chosen = j; }
    }

    sampled.push(data[chosen]);
    a = chosen;
  }

  sampled.push(data[n - 1]);
  return sampled;
}

module.exports = {
  median, mean, min, max,
  minWithIndex, maxWithIndex,
  spread, round, downsampleLTTB
};
