// Halaman Termal: distribusi suhu per sel dan keseragaman pendinginan (ΔT).
// Untuk BTMS berbasis Loop Heat Pipe, ΔT antar sel adalah indikator utama
// seberapa merata panas dibuang.

import { state } from "../store.js";
import { num } from "../format.js";
import { makeChart, lineDataset, seriesColor } from "../charts/factory.js";
import { pushPoint, loadSeries, setWindow } from "../charts/streaming.js";
import { $, setText, bindSeg } from "../ui.js";

let trendChart = null;
let deltaChart = null;

// Ramp sekuensial oranye, satu hue terang -> gelap (dingin -> panas).
const RAMP = ["#fde3d3", "#f9a46f", "#f47230", "#c2490f", "#7c2a06"].map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));

function heatColor(f) {
  const x = Math.max(0, Math.min(1, f)) * (RAMP.length - 1);
  const i = Math.min(Math.floor(x), RAMP.length - 2);
  const t = x - i;
  const rgb = RAMP[i].map((c, k) => Math.round(c + (RAMP[i + 1][k] - c) * t));
  const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  return { bg: `rgb(${rgb.join(",")})`, light: lum < 0.58 };
}

export function initThermal() {
  if (!state.config || trendChart) return;
  const count = state.config.cellCount || 6;
  const series = state.chart?.series || {};

  trendChart = makeChart($("thTrendChart"), Array.from({ length: count }, (_, i) =>
    lineDataset(`Sel ${i + 1}`, seriesColor(i), { fill: false, colorSlot: i, decimals: 1 })), { yTitle: "°C", unit: "°C" });
  loadSeries(trendChart, Array.from({ length: count }, (_, i) => `ct${i}`), series);

  deltaChart = makeChart($("thDeltaChart"), [lineDataset("ΔT", seriesColor(1), { colorSlot: 1, decimals: 2 })], { yTitle: "°C", unit: "°C" });
  loadSeries(deltaChart, ["dt"], series);

  const legend = $("thLegend");
  legend.innerHTML = trendChart.data.datasets.map((ds, i) =>
    `<button data-i="${i}"><i style="background:${ds.borderColor}"></i>${ds.label}</button>`).join("");
  legend.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const i = Number(btn.dataset.i);
    const visible = trendChart.isDatasetVisible(i);
    trendChart.setDatasetVisibility(i, !visible);
    btn.classList.toggle("off", visible);
    trendChart.update("none");
  });

  bindSeg($("thWindowSeg"), ({ window }) => {
    setWindow(trendChart, Number(window));
    setWindow(deltaChart, Number(window));
  });
}

export function renderThermal(d) {
  if (!d) return;
  const ot = state.config?.thresholds?.overTemperature;
  const temps = d.cells.map((c) => c.temperature).filter(Number.isFinite);
  const hasData = temps.length > 0;
  const dT = Number.isFinite(d.temp.max) && Number.isFinite(d.temp.min) ? d.temp.max - d.temp.min : null;

  setText("thMax", Number.isFinite(d.temp.max) ? `${num(d.temp.max, 1)} °C` : "--");
  setText("thMaxSensor", d.temp.maxSensor ? `Sel ${d.temp.maxSensor}` : "");
  setText("thMin", Number.isFinite(d.temp.min) ? `${num(d.temp.min, 1)} °C` : "--");
  setText("thMinSensor", d.temp.minSensor ? `Sel ${d.temp.minSensor}` : "");
  setText("thDelta", dT === null ? "--" : `${num(dT, 2)} °C`);
  setText("thAvg", Number.isFinite(d.temp.avg) ? `${num(d.temp.avg, 1)} °C` : "--");
  setText("thLimit", Number.isFinite(ot) ? `${num(ot, 0)} °C` : "--");
  setText("thMargin", Number.isFinite(ot) && Number.isFinite(d.temp.max) ? `sisa ${num(ot - d.temp.max, 1)} °C` : "");

  $("thermalEmpty").hidden = hasData;
  const row = $("heatRow");
  row.hidden = !hasData;
  if (hasData) {
    // Skala warna dari 20 °C (atau lebih rendah bila perlu) sampai batas OT.
    const lo = Math.min(20, Math.floor(Math.min(...temps)));
    const hi = Number.isFinite(ot) ? ot : Math.ceil(Math.max(...temps)) + 5;
    setText("heatLo", `${lo} °C`);
    setText("heatHi", `${hi} °C`);
    const avg = temps.reduce((a, b) => a + b, 0) / temps.length;
    row.innerHTML = d.cells.map((c) => {
      if (!Number.isFinite(c.temperature)) return `<div class="heat null"><span class="heat-name">Sel ${c.index}</span><strong>--</strong><span class="heat-dev">${c.temperatureValid === false ? "NTC tidak valid" : "tidak ada data"}</span></div>`;
      const { bg, light } = heatColor((c.temperature - lo) / (hi - lo));
      const dev = c.temperature - avg;
      const tag = c.index === d.temp.maxSensor ? `<span class="heat-tag">Terpanas</span>` : "";
      return `<div class="heat${light ? " ink-light" : ""}" style="background:${bg}" title="Sel ${c.index}: ${num(c.temperature, 2)} °C">
        ${tag}<span class="heat-name">Sel ${c.index}</span>
        <strong>${num(c.temperature, 1)}<small> °C</small></strong>
        <span class="heat-dev">${dev >= 0 ? "+" : ""}${num(dev, 2)} dari rata-rata</span>
      </div>`;
    }).join("");
  }

  pushPoint(trendChart, d.tServerMs, d.cells.map((c) => c.temperature));
  pushPoint(deltaChart, d.tServerMs, [dT]);
}
