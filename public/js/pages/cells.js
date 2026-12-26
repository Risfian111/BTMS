import { state } from "../store.js";
import { num } from "../format.js";
import { makeChart, lineDataset, seriesColor } from "../charts/factory.js";
import { pushPoint, loadSeries, setWindow } from "../charts/streaming.js";
import { $, setText, bindSeg, overallLabel } from "../ui.js";
import { renderCellCards, packVoltageSource } from "./overview.js";

let deviationChart = null;
let trendChart = null;
let imbalance = null;
let focusCell = null;

/** Status satu sel terhadap ambang OV/UV, dipakai di kartu dan tabel. */
export function cellLevel(c, th) {
  // Kanal tidak valid ditandai eksplisit; jangan tampil seperti nilai normal.
  if (c.voltageValid === false || !Number.isFinite(c.voltage)) return { text: "Tidak valid", cls: "warn" };
  if (!th) return { text: "--", cls: "neutral" };
  if (c.voltage >= th.cellOverVoltage) return { text: "Tinggi", cls: "crit" };
  if (c.voltage <= th.cellUnderVoltage) return { text: "Rendah", cls: "crit" };
  const band = (th.cellOverVoltage - th.cellUnderVoltage) * (1 - th.warningRatio);
  if (c.voltage >= th.cellOverVoltage - band || c.voltage <= th.cellUnderVoltage + band) return { text: "Perhatian", cls: "warn" };
  return { text: "Normal", cls: "good" };
}

/** Posisi tegangan antara UV (0%) dan OV (100%). */
export function cellFill(v, th) {
  if (!th || !Number.isFinite(v)) return 0;
  return Math.max(2, Math.min(100, ((v - th.cellUnderVoltage) / (th.cellOverVoltage - th.cellUnderVoltage)) * 100));
}

export function initCells() {
  if (!state.config || trendChart) return;
  const count = state.config.cellCount || 6;

  deviationChart = makeChart($("cellDeviationChart"), [{
    label: "Deviasi", data: [], backgroundColor: [], borderRadius: 6, borderSkipped: false, maxBarThickness: 44, decimals: 1
  }], {
    type: "bar",
    unit: "mV",
    options: {
      parsing: true,
      normalized: false,
      interaction: { mode: "nearest", intersect: true },
      scales: { x: { type: "category", ticks: { callback(v) { return this.getLabelForValue(v); } } } }
    }
  });

  trendChart = makeChart($("cellTrendChart"), Array.from({ length: count }, (_, i) =>
    lineDataset(`VT0${i + 1}`, seriesColor(i), { fill: false, colorSlot: i, decimals: 3, borderWidth: 2 })), { yTitle: "V", unit: "V" });
  imbalance = makeChart($("imbalanceChart"), [
    lineDataset("ΔV", seriesColor(1), { colorSlot: 1, decimals: 4 })
  ], { yTitle: "V", unit: "V" });
  loadSeries(imbalance, ["dv"], state.chart.series);
  loadSeries(trendChart, Array.from({ length: count }, (_, i) => `cv${i}`), state.chart?.series || {});

  // Legenda interaktif: klik untuk sembunyikan/tampilkan seri.
  const legend = $("cellLegend");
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

  bindSeg($("cellWindowSeg"), ({ window }) => {
    setWindow(trendChart, Number(window));
    setWindow(imbalance, Number(window));
  });

  $("cellPageCards").addEventListener("click", (e) => {
    const card = e.target.closest("[data-cell]");
    if (card) focusOnCell(Number(card.dataset.cell));
  });
}

/** Menyorot satu sel di grafik tren; klik sel yang sama untuk membatalkan. */
export function focusOnCell(index) {
  focusCell = focusCell === index ? null : index;
  if (trendChart) {
    trendChart.data.datasets.forEach((ds, i) => {
      const c = seriesColor(i);
      const dim = focusCell !== null && i + 1 !== focusCell;
      ds.borderColor = dim ? `${c}33` : c;
      ds.borderWidth = focusCell !== null && i + 1 === focusCell ? 3 : 2;
    });
    trendChart.update("none");
  }
  document.querySelectorAll("#cellPageCards .cell").forEach((el) => el.classList.toggle("focus", Number(el.dataset.cell) === focusCell));
}

export function renderCells(d) {
  if (!d) return;
  const th = state.config?.thresholds;
  const valid = d.cells.map((c) => c.voltage).filter(Number.isFinite);
  const mean = valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;

  setText("cellPagePack", `${num(d.pack.voltage, 2)} V${d.pack.voltageSource === "cell_sum" ? " (Σ sel)" : ""}`);
  $("cellPagePack")?.setAttribute("title", packVoltageSource(d.pack).title);
  setText("cellPageDelta", Number.isFinite(d.voltage.delta) ? `${num(d.voltage.delta * 1000, 0)} mV` : "--");
  setText("cellDeviationSummary", mean === null ? "--" : `${num(mean, 3)} V`);
  setText("cellPageState", overallLabel(d.status));
  const mv = v => Number.isFinite(v) ? num(v * 1000, 1, " mV") : "--";
  setText("cellStats", `σ ${mv(d.voltage.std)} · Δ pack INA/JK ${mv(d.pack.deltaV)} · ${valid.length}/${d.cells.length} sel valid`);
  pushPoint(imbalance, d.tServerMs, [d.voltage.delta]);

  const cards = $("cellPageCards");
  renderCellCards(cards, d);
  if (focusCell !== null) cards.querySelector(`[data-cell="${focusCell}"]`)?.classList.add("focus");

  const tbody = $("cellTable");
  if (tbody) tbody.innerHTML = d.cells.map((c) => {
    const st = cellLevel(c, th);
    const dev = Number.isFinite(c.voltage) && mean !== null ? (c.voltage - mean) * 1000 : null;
    return `<tr>
      <td><b>VT0${c.index}</b></td>
      <td class="num">${num(c.voltage, 3)} V</td>
      <td class="num">${dev === null ? "--" : `${dev >= 0 ? "+" : ""}${dev.toFixed(1)} mV`}</td>
      <td class="num">${mv(c.changeV)}</td><td class="num">${mv(c.sagV)}</td><td class="num">${mv(c.recoveryV)}</td>
      <td class="num">${Number.isFinite(c.temperature) ? `${num(c.temperature, 1)} °C` : `<span class="badge warn">Tidak valid</span>`}</td>
      <td><span class="badge ${st.cls}">${st.text}</span></td>
    </tr>`;
  }).join("");

  if (deviationChart) {
    const accent = seriesColor(0);
    deviationChart.data.labels = d.cells.map((c) => `Sel ${c.index}`);
    deviationChart.data.datasets[0].data = d.cells.map((c) => Number.isFinite(c.voltage) && mean != null ? (c.voltage - mean) * 1000 : null);
    deviationChart.data.datasets[0].backgroundColor = d.cells.map((c) => c.index === d.voltage.maxCell ? seriesColor(1) : accent);
    deviationChart.update("none");
  }
  if (trendChart) pushPoint(trendChart, d.tServerMs, d.cells.map((c) => c.voltage));
}
