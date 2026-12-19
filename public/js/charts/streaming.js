// Chart live: tiap chart punya jendela waktu sendiri (chart.$windowMs)
// yang bisa diganti pengguna lewat tombol 1m / 5m / 15m.

export const DEFAULT_WINDOW_MS = 60000;
const MAX_POINTS = 1200;

function windowOf(chart) {
  return chart.$windowMs || DEFAULT_WINDOW_MS;
}

export function pushPoint(chart, x, values) {
  if (!chart || !Number.isFinite(x)) return;
  chart.data.datasets.forEach((ds, i) => {
    const y = Number.isFinite(values[i]) ? values[i] : null;
    const last = ds.data[ds.data.length - 1];
    if (last && last.x === x) last.y = y;
    else if (!last || last.x < x) ds.data.push({ x, y });
    if (ds.data.length > MAX_POINTS) ds.data.shift();
  });
  applyWindow(chart, x);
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
  chart.data.datasets.forEach((ds, i) => {
    ds.data = (seriesMap[keys[i]] || []).slice(-MAX_POINTS).map((p) => ({ x: p.x, y: p.y }));
  });
  applyWindow(chart);
}

export function setWindow(chart, ms) {
  if (!chart) return;
  chart.$windowMs = ms;
  applyWindow(chart);
}
