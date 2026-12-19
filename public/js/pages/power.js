import { state } from "../store.js";
import { num } from "../format.js";
import { makeChart, lineDataset, seriesColor } from "../charts/factory.js";
import { pushPoint, loadSeries, setWindow } from "../charts/streaming.js";
import { setText, bindSeg } from "../ui.js";
import { packVoltageSource } from "./overview.js";

// Satu chart per besaran (tanpa dual-axis), jendela waktu disinkronkan.
const SPECS = [
  { id: "powerVChart", key: "pv", label: "Tegangan", unit: "V", slot: 0, digits: 3, pick: (d) => d.pack.voltage },
  { id: "powerIChart", key: "pi", label: "Arus", unit: "A", slot: 2, digits: 3, pick: (d) => d.pack.current },
  { id: "powerPChart", key: "pw", label: "Daya", unit: "W", slot: 1, digits: 2, pick: (d) => d.pack.power },
  { id: "powerEChart", key: "wh", label: "Energi", unit: "Wh", slot: 3, digits: 3, pick: (d) => d.pack.whSession }
];

let charts = [];

export function initPower() {
  const series = state.chart?.series || {};
  charts = SPECS.map((s) => {
    const chart = makeChart(document.getElementById(s.id), [
      lineDataset(s.label, seriesColor(s.slot), { colorSlot: s.slot, decimals: s.digits })
    ], { yTitle: s.unit, unit: s.unit });
    loadSeries(chart, [s.key], series);
    return chart;
  });
  bindSeg(document.querySelector('[data-window-group="power"]'), ({ window }) => {
    charts.forEach((c) => setWindow(c, Number(window)));
  });
}

export function renderPower(d) {
  if (!d) return;
  setText("pVoltage", num(d.pack.voltage, 3));
  setText("pVoltageLabel", d.pack.voltageSource === "cell_sum"
    ? "Tegangan · Σ sel (estimasi)" : "Tegangan");
  document.getElementById("pVoltage")?.setAttribute("title", packVoltageSource(d.pack).title);
  setText("pCurrent", num(d.pack.current, 3));
  setText("pPower", num(d.pack.power, 2));
  const s = state.session;
  const inSession = Boolean(s?.active);
  setText("pAh", inSession ? num(d.pack.ahSession, 3) : "--");
  setText("pWh", inSession ? num(d.pack.whSession, 2) : "--");
  const empty = document.getElementById("powerEEmpty");
  if (empty) empty.hidden = inSession;
  setText("pSoc", inSession ? num(d.pack.socIndicative, 0) : "--");
  setText("powerSessionBadge", s?.active ? `${s.id} · ${s.metadata?.cRate ?? ""}` : "Tidak ada sesi");

  charts.forEach((chart, i) => pushPoint(chart, d.tServerMs, [SPECS[i].pick(d)]));
}
