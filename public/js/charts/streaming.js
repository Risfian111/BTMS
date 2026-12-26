// Chart live: tiap chart punya jendela waktu sendiri (chart.$windowMs)
// yang bisa diganti pengguna lewat tombol 1m / 5m / 15m.

import { state } from "../store.js";
export const DEFAULT_WINDOW_MS = 60000;
const MAX_POINTS = 1200;

function windowOf(chart) {
  return chart.$windowMs || DEFAULT_WINDOW_MS;
}

export function pushPoint(chart, x, values) {
  if (!chart || !Number.isFinite(x)) return;
  if (chart.$series !== state.chart.series && chart.$keys) {
    loadSeries(chart, chart.$keys, state.chart.series);
  }
  if (state.session?.active && x < Date.parse(state.session.startedAt)) return;
  chart.data.datasets.forEach((ds, i) => {
    const y = Number.isFinite(values[i]) ? values[i] : null;
    const last = ds.data[ds.data.length - 1];
    if (last && last.x === x) last.y = y;
    else if (!last || last.x < x) append(ds.data, { x, y });
  });
  applyWindow(chart, x);
}

function append(data, point) {
  const prev = data.at(-1);
  const gap = state.config?.integration?.maxGapMs;
  if (prev && point.x - prev.x > gap) data.push({ x: prev.x + 1, y: null });
  data.push(point);
  if (data.length > MAX_POINTS) data.splice(0, data.length - MAX_POINTS);
}

function applyWindow(chart, latestX) {
  const x = latestX ?? Math.max(...chart.data.datasets.map((ds) => ds.data.at(-1)?.x ?? -Infinity));
  if (!Number.isFinite(x)) { chart.update("none"); return; }
  let min = x - windowOf(chart);
  // Sparkline: rentangkan data yang ada ke seluruh lebar selagi data masih sedikit.
  if (chart.$fit) min = Math.max(min, Math.min(...chart.data.datasets.map((ds) => ds.data[0]?.x ?? x)));
  chart.options.scales.x.min = min;
  chart.options.scales.x.max = x;
  chart.update("none");
}

/** Isi ulang dataset dari deret snapshot ({key: [{x,y}]}). */
export function loadSeries(chart, keys, seriesMap) {
  if (!chart) return;
  chart.$series = seriesMap;
  chart.$keys = keys;
  chart.data.datasets.forEach((ds, i) => {
    ds.data = [];
    for (const p of (seriesMap[keys[i]] || []).slice(-MAX_POINTS)) append(ds.data, { x: p.x, y: p.y });
  });
  applyWindow(chart);
}

export function setWindow(chart, ms) {
  if (!chart) return;
  chart.$windowMs = ms;
  applyWindow(chart);
}
