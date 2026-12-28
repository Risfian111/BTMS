// Pembuat chart Chart.js seragam untuk seluruh dashboard.
// Sumbu x numerik (epoch ms) supaya titik historis dan titik live bisa
// digabung tanpa konversi. Satu chart = satu sumbu y (tidak ada dual-axis).

import { num } from "../format.js";

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export function seriesColor(i) {
  return css(`--s${(i % 6) + 1}`) || "#257de0";
}

const pad = (n) => String(n).padStart(2, "0");
// Chart kosong punya sumbu x di sekitar epoch 0 ("07:00:00"); label disembunyikan sampai ada data.
const NO_DATA = 1e11;
export const timeTick = (v) => { if (v < NO_DATA) return ""; const d = new Date(v); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
export const hourTick = (v) => { if (v < NO_DATA) return ""; const d = new Date(v); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function theme() {
  return {
    text: css("--text"),
    text2: css("--text-2"),
    text3: css("--text-3"),
    grid: css("--grid"),
    surface: css("--surface"),
    border: css("--border-strong")
  };
}

/** Gradien isi area di bawah garis — dihitung ulang tiap kali area chart berubah. */
export function areaFill(color) {
  return (ctx) => {
    const { chart } = ctx;
    const area = chart.chartArea;
    if (!area) return "transparent";
    const g = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
    g.addColorStop(0, `${color}38`);
    g.addColorStop(1, `${color}00`);
    return g;
  };
}

export function lineDataset(label, color, opts = {}) {
  return {
    label,
    data: [],
    borderColor: color,
    backgroundColor: opts.fill === false ? color : areaFill(color),
    fill: opts.fill === false ? false : "start",
    borderWidth: 2,
    pointRadius: 0,
    pointHoverRadius: 5,
    pointHoverBorderWidth: 2,
    pointHoverBackgroundColor: color,
    pointHoverBorderColor: "#fff",
    tension: 0,
    spanGaps: false,
    ...opts
  };
}

const crosshair = {
  id: "crosshair",
  afterDatasetsDraw(chart) {
    const active = chart.tooltip?.getActiveElements?.();
    if (!active?.length || chart.config.type !== "line") return;
    const x = active[0].element.x;
    const { top, bottom } = chart.chartArea;
    const c = chart.ctx;
    c.save();
    c.strokeStyle = theme().border;
    c.lineWidth = 1;
    c.setLineDash([4, 4]);
    c.beginPath(); c.moveTo(x, top); c.lineTo(x, bottom); c.stroke();
    c.restore();
  }
};

function baseOptions(yTitle, unit) {
  const t = theme();
  return {
    animation: { duration: 0 },
    responsive: true,
    maintainAspectRatio: false,
    parsing: false,
    normalized: true,
    interaction: { mode: "index", intersect: false },
    layout: { padding: { top: 6 } },
    scales: {
      x: {
        type: "linear",
        border: { display: false },
        ticks: { color: t.text3, maxTicksLimit: 6, maxRotation: 0, autoSkip: true, callback: timeTick, font: { size: 11.5 } },
        grid: { display: false }
      },
      y: {
        border: { display: false },
        title: { display: false },
        ticks: { color: t.text3, maxTicksLimit: 5, font: { size: 11.5 }, padding: 8, callback: (v) => `${String(+v.toFixed(4)).replace("-", "−")}${yTitle ? ` ${yTitle}` : ""}` },
        grid: { color: t.grid, drawTicks: false },
        grace: "8%"
      }
    },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: t.surface,
        titleColor: t.text,
        bodyColor: t.text2,
        borderColor: t.border,
        borderWidth: 1,
        padding: 12,
        cornerRadius: 10,
        boxPadding: 4,
        usePointStyle: true,
        titleFont: { weight: 600 },
        callbacks: {
          title: (items) => Number.isFinite(items[0]?.parsed?.x) && items[0].chart.options.scales.x.type === "linear"
            ? timeTick(items[0].parsed.x) : items[0]?.label,
          label: (item) => {
            const v = item.parsed.y;
            return ` ${item.dataset.label}: ${num(v, item.dataset.decimals ?? 2)}${unit ? ` ${unit}` : ""}`;
          }
        }
      }
    }
  };
}

function merge(target, src) {
  for (const [k, v] of Object.entries(src || {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && typeof v !== "function" && target[k] && typeof target[k] === "object") merge(target[k], v);
    else target[k] = v;
  }
  return target;
}

export function makeChart(canvas, datasets, { type = "line", yTitle = "", unit = "", options = {} } = {}) {
  if (!canvas) return null;
  return new Chart(canvas, {
    type,
    data: { datasets },
    options: merge(baseOptions(yTitle, unit), options),
    plugins: [crosshair]
  });
}

/** Sparkline tanpa sumbu untuk kartu KPI. */
export function makeSpark(canvas, color) {
  if (!canvas) return null;
  return new Chart(canvas, {
    type: "line",
    data: { datasets: [lineDataset("", color, { borderWidth: 2, pointHoverRadius: 0 })] },
    options: {
      animation: false, responsive: true, maintainAspectRatio: false, parsing: false, normalized: true,
      events: [],
      layout: { padding: { top: 4, bottom: 0 } },
      scales: { x: { type: "linear", display: false }, y: { display: false, grace: "15%" } },
      plugins: { legend: { display: false }, tooltip: { enabled: false } }
    }
  });
}

/** Legenda yang dapat diklik untuk menyembunyikan atau menampilkan seri. */
export function makeLegend(el, chart) {
  if (!el || !chart) return;
  el.innerHTML = chart.data.datasets.map((ds, i) =>
    `<button type="button" data-i="${i}" aria-pressed="true"><i style="background:var(--s${ds.colorSlot + 1})"></i>${ds.label}</button>`).join("");
  el.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const i = Number(btn.dataset.i);
    const show = !chart.isDatasetVisible(i);
    chart.setDatasetVisibility(i, show);
    btn.classList.toggle("off", !show);
    btn.setAttribute("aria-pressed", String(show));
    chart.update("none");
  });
}

/** Dipanggil saat tema berganti: warnai ulang sumbu, tooltip, dan seri. */
export function restyleCharts() {
  const t = theme();
  for (const chart of Object.values(Chart.instances)) {
    const o = chart.options;
    for (const axis of Object.values(o.scales || {})) {
      if (axis.ticks) axis.ticks.color = t.text3;
      if (axis.title) axis.title.color = t.text3;
      if (axis.grid && axis.grid.display !== false) axis.grid.color = t.grid;
    }
    const tip = o.plugins?.tooltip;
    if (tip) Object.assign(tip, { backgroundColor: t.surface, titleColor: t.text, bodyColor: t.text2, borderColor: t.border });
    chart.data.datasets.forEach((ds) => {
      if (ds.colorSlot == null) return;
      const c = seriesColor(ds.colorSlot);
      ds.borderColor = c;
      ds.pointHoverBackgroundColor = c;
      if (ds.fill) ds.backgroundColor = areaFill(c);
    });
    chart.update("none");
  }
}
