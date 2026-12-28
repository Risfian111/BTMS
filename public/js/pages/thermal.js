// Halaman Termal: distribusi suhu per sel, keseragaman pendinginan (ΔT), dan
// kualitas keenam NTC. Untuk BTMS berbasis Loop Heat Pipe, ΔT antar sel adalah
// indikator utama seberapa merata panas dibuang, sehingga hanya kanal yang
// lolos validasi yang ikut dihitung.

import { state } from "../store.js";
import { num } from "../format.js";
import { makeChart, makeLegend, lineDataset, seriesColor } from "../charts/factory.js";
import { pushPoint, loadSeries, setWindow } from "../charts/streaming.js";
import { $, setText, bindSeg, escapeHtml, TEMP_STATUS } from "../ui.js";

// Pembacaan yang digambar pada tren: lolos validasi, mentah, atau terfilter.
const READINGS = { ct: "temperature", tr: "temperatureRaw", tf: "temperatureFiltered" };

let trendChart = null;
let deltaChart = null;
let reading = "ct";

const statusOf = (c) => TEMP_STATUS[c.temperatureStatus] ??
  (Number.isFinite(c.temperature) ? TEMP_STATUS.NORMAL : { cls: "neutral", label: "Tidak ada data" });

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
    lineDataset(`TT0${i + 1}`, seriesColor(i), { fill: false, colorSlot: i, decimals: 2 })), { yTitle: "°C", unit: "°C" });
  const load = () => loadSeries(trendChart, trendChart.data.datasets.map((_, i) => reading + i), state.chart?.series || {});
  load();

  deltaChart = makeChart($("thDeltaChart"), [lineDataset("ΔT", seriesColor(1), { colorSlot: 1, decimals: 2 })], { yTitle: "°C", unit: "°C" });
  loadSeries(deltaChart, ["dt"], series);

  makeLegend($("thLegend"), trendChart);
  bindSeg($("temperatureMode"), ({ mode }) => { reading = mode; load(); });

  bindSeg($("thWindowSeg"), ({ window }) => {
    setWindow(trendChart, Number(window));
    setWindow(deltaChart, Number(window));
  });
}

const signed = (v, digits) => (Number.isFinite(v) ? `${v > 0 ? "+" : ""}${num(v, digits)}` : "--");

function renderTable(d) {
  const meaning = state.config?.sensorReasons ?? {};
  $("thermalTable").innerHTML = d.cells.map((c) => {
    const status = statusOf(c);
    const reasons = [...c.temperatureReasons ?? [], ...c.temperatureNotes ?? []].map((r) => meaning[r] ?? r).join(", ");
    return `<tr>
      <td><b>TT0${c.index}</b></td>
      <td class="num">${num(c.temperatureRaw, 2)}</td>
      <td class="num">${num(c.temperature, 2)}</td>
      <td class="num">${num(c.temperatureFiltered, 2)}</td>
      <td class="num">${signed(c.riseC, 2)}</td>
      <td class="num">${signed(c.rateCPerSec, 2)}</td>
      <td class="num">${c.validCount ?? "--"} / ${c.invalidCount ?? "--"}</td>
      <td><span class="badge ${status.cls}">${status.label}</span></td>
      <td class="wrap">${escapeHtml(reasons || "—")}${c.spikeCount ? ` <span class="muted">${c.spikeCount} lonjakan</span>` : ""}</td>
    </tr>`;
  }).join("");
  const { alarmMax, alarmSensor, alarmUncertain } = d.temp;
  const chip = $("alarmTemperature");
  setText("alarmTemperature", Number.isFinite(alarmMax)
    ? `Suhu untuk alarm ${num(alarmMax, 1)} °C · TT0${alarmSensor}${alarmUncertain ? " · meragukan" : ""}` : "Suhu untuk alarm tidak tersedia");
  chip.classList.toggle("warn", alarmUncertain === true || !Number.isFinite(alarmMax));
}

export function renderThermal(d) {
  if (!d) return;
  const ot = state.config?.thresholds?.overTemperature;
  const calibration = state.config?.temperature?.calibration;
  const temps = d.cells.map((c) => c.temperature).filter(Number.isFinite);
  const hasData = temps.length > 0;
  const dT = Number.isFinite(d.temp.max) && Number.isFinite(d.temp.min) ? d.temp.max - d.temp.min : null;

  setText("thMax", Number.isFinite(d.temp.max) ? `${num(d.temp.max, 1)} °C` : "--");
  setText("thMaxSensor", d.temp.maxSensor ? `TT0${d.temp.maxSensor}` : "");
  setText("thMin", Number.isFinite(d.temp.min) ? `${num(d.temp.min, 1)} °C` : "--");
  setText("thMinSensor", d.temp.minSensor ? `TT0${d.temp.minSensor}` : "");
  setText("thDelta", dT === null ? "--" : `${num(dT, 2)} °C`);
  setText("thDeltaNote", d.temp.restSpread >= state.config?.temperature?.plausibility?.restSpreadWarnC
    ? "saat istirahat, dipengaruhi offset NTC" : calibration?.verified === false ? "kalibrasi NTC UNVERIFIED" : "keseragaman");
  $("ntcCalibration").hidden = calibration?.verified !== false;
  if (calibration?.verified === false) setText("ntcCalibration",
    `Kalibrasi NTC (${calibration.version}, titik ${calibration.pointsC.join(" dan ")} °C) belum diverifikasi. Selisih suhu antarsel dapat memuat galat kalibrasi beberapa derajat.`);
  setText("thAvg", Number.isFinite(d.temp.avg) ? `${num(d.temp.avg, 1)} °C` : "--");
  setText("thValid", `${temps.length}/${d.cells.length} sensor valid`);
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
      if (!Number.isFinite(c.temperature)) return `<div class="heat null"><span class="heat-name">Sel ${c.index}</span><strong>--</strong><span class="heat-dev">${statusOf(c).label}</span></div>`;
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

  renderTable(d);
  pushPoint(trendChart, d.tServerMs, d.cells.map((c) => c[READINGS[reading]]));
  pushPoint(deltaChart, d.tServerMs, [dT]);
}
