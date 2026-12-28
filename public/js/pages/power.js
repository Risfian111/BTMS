// Halaman Daya: dua sensor arus berdampingan, diagnostik kompensasi R100,
// integrasi sesi, dan tren. Warna mengikuti sensor: biru INA226 langsung,
// oranye JK BMS, hijau INA226 EST.

import { state } from "../store.js";
import { num, duration } from "../format.js";
import { makeChart, makeLegend, lineDataset, seriesColor } from "../charts/factory.js";
import { pushPoint, loadSeries, setWindow } from "../charts/streaming.js";
import { $, setText, bindSeg, renderMetrics, loadLabel, directionOf, METHODS } from "../ui.js";
import { packVoltageSource } from "./overview.js";

/** Sumbu mulai dari nol; meluas ke bawah hanya bila ada nilai charge. */
const FROM_ZERO = { scales: { y: { beginAtZero: true, grace: 0 } } };
const INA = 0;
const JK = 1;
const EST = 2;

const SPECS = [
  { id: "powerVChart", unit: "V", legend: "powerVLegend", series: [
    { key: "vi", label: "INA226", slot: INA, digits: 3, pick: (d) => d.pack.voltageIna ?? (d.source === "mqtt" ? null : d.pack.voltage) },
    { key: "vb", label: "JK BMS, jumlah sel", slot: JK, digits: 3, pick: (d) => d.pack.cellSumBms }] },
  { id: "powerIChart", unit: "A", fromZero: true, legend: "powerILegend", series: [
    { key: "ia", label: "INA226 mentah", slot: INA, digits: 3, pick: (d) => d.current?.rawNormalized },
    { key: "ie", label: "INA226 EST", slot: EST, digits: 3, pick: (d) => d.current?.compensatedNormalized },
    { key: "ib", label: "JK BMS", slot: JK, digits: 3, pick: (d) => d.current?.bms }] },
  { id: "powerPChart", unit: "W", fromZero: true, series: [{ key: "pw", label: "Daya", digits: 2, pick: (d) => d.pack.power }] }
];
const ENERGY = {
  wh: { key: "wh", label: "Energi discharge", unit: "Wh", digits: 3, pick: (d) => d.pack.whSession },
  ah: { key: "ah", label: "Muatan discharge", unit: "Ah", digits: 4, pick: (d) => d.pack.ahSession }
};

let charts = [];
let energyChart = null;
let energyMetric = "wh";

/** Warna kanal utama mengikuti sensor yang dipilih pada konfigurasi. */
function headlineSlot() {
  const c = state.config?.current;
  if (c?.primarySource === "bms") return JK;
  return c?.inaHeadline === "raw" || c?.r100?.mode === "RAW" ? INA : EST;
}

function buildEnergyChart() {
  const m = ENERGY[energyMetric];
  const windowMs = energyChart?.$windowMs;
  const slot = headlineSlot();
  energyChart?.destroy();
  energyChart = makeChart($("powerEChart"), [lineDataset(m.label, seriesColor(slot), { colorSlot: slot, decimals: m.digits })],
    { yTitle: m.unit, unit: m.unit, options: FROM_ZERO });
  if (windowMs) energyChart.$windowMs = windowMs;
  loadSeries(energyChart, [m.key], state.chart?.series || {});
}

export function initPower() {
  charts = SPECS.map((spec) => {
    const chart = makeChart($(spec.id), spec.series.map((s) => {
      const slot = s.slot ?? headlineSlot();
      return lineDataset(s.label, seriesColor(slot), { colorSlot: slot, decimals: s.digits, fill: spec.series.length === 1 ? undefined : false });
    }), { yTitle: spec.unit, unit: spec.unit, options: spec.fromZero ? FROM_ZERO : {} });
    loadSeries(chart, spec.series.map((s) => s.key), state.chart?.series || {});
    if (spec.legend) makeLegend($(spec.legend), chart);
    return chart;
  });
  buildEnergyChart();
  bindSeg(document.querySelector('[data-window-group="power"]'), ({ window }) => {
    for (const chart of [...charts, energyChart]) setWindow(chart, Number(window));
  });
  bindSeg($("energyMetricSeg"), ({ metric }) => { energyMetric = metric; buildEnergyChart(); });
}

const signed = (v, digits, unit) => (Number.isFinite(v) ? `${v > 0 ? "+" : ""}${num(v, digits, unit)}` : "--");
const SOURCE = {
  FIRMWARE: "nilai dari firmware", SHUNT_MV: "tegangan shunt", RAW_A: "arus mentah",
  DISABLED: "kompensasi nonaktif", UNKNOWN: "UNKNOWN"
};
const STATUS_CLASS = { VERIFIED: "good", UNVERIFIED: "warn", OUT_OF_CALIBRATION_RANGE: "warn", INVALID: "crit", STALE: "warn" };

/** AC01 dan AC02 menampilkan besaran, sama seperti kedua kolom pada HMI. */
function renderPair(i) {
  const cal = i.calibration ?? {};
  const deadband = state.config?.integration?.deadbandA;
  const direction = (id, value) => {
    const text = i.polarityMismatch ? "Arah bertentangan" : directionOf(value, deadband);
    setText(id, text);
    $(id).className = `tag${i.polarityMismatch || text === "Tidak valid" ? " crit" : ""}`;
  };
  setText("ac01", num(Number.isFinite(i.compensated) ? Math.abs(i.compensated) : null, 2));
  direction("ac01Mode", i.compensatedNormalized);
  setText("ac01Note", cal.source === "DISABLED" ? "Kompensasi R100 dinonaktifkan. Arus mentah ada pada diagnostik."
    : cal.version ? `Estimasi ${cal.version} dari ${SOURCE[cal.source] ?? cal.source}. Belum menggantikan alat ukur acuan.`
      : "Sumber ini tidak memiliki kanal terkompensasi.");
  setText("calStatus", cal.status ?? "UNKNOWN");
  $("calStatus").className = `tag ${STATUS_CLASS[cal.status] ?? "warn"}`;
  setText("ac02", num(Number.isFinite(i.bms) ? Math.abs(i.bms) : null, 2));
  direction("ac02Mode", i.bms);
  setText("ac02Note", "Dibaca dari JK BMS lewat RS485. Pembanding, bukan alat ukur acuan.");
}

function renderDiagnostics(d) {
  const i = d.current ?? {};
  const cal = i.calibration ?? {};
  const min = state.config?.current?.comparisonMinCurrentA;
  const polarity = (v) => (v === 1 ? "discharge positif" : v === -1 ? "discharge negatif" : "polaritas UNKNOWN");
  setText("currentBasis", `Kanal utama: ${METHODS[i.method] ?? "UNKNOWN"}`);
  renderMetrics("currentDiagnostics", [
    ["INA226 mentah", signed(i.raw, 4, " A"), `tanda asli, ${polarity(i.polarity?.ina)}`],
    ["INA226 EST", signed(i.compensated, 4, " A"), "tanda asli sensor"],
    ["JK BMS", signed(i.signedBms, 3, " A"), `tanda asli, ${polarity(i.polarity?.bms)}`],
    ["Tegangan shunt", num(d.pack.shuntVoltageMv, 3, " mV"), d.pack.shuntValid ? "CAN 0x104" : "tidak valid"],
    ["Selisih EST dan JK", num(i.differenceA, 3, " A"), "beda besaran"],
    ["Deviasi EST terhadap JK", Number.isFinite(i.deviationPct) ? num(i.deviationPct, 2, "%") : "N/A",
      Number.isFinite(i.deviationPct) ? "" : `arus JK di bawah ${min} A atau tidak valid`],
    ["Gain", num(cal.gain, 6), cal.version ?? "UNKNOWN"],
    ["Offset", num(cal.offsetA, 7, " A"), `mode ${cal.mode ?? "UNKNOWN"}`],
    ["Verifikasi", cal.status ?? "UNKNOWN", cal.verified ? "" : "perlu alat ukur independen",
      cal.verified ? "good" : cal.status === "INVALID" ? "crit" : "warn"],
    ["Rentang CAN 0x103", i.overflow ? "Terlampaui" : i.overflow === false ? "Di dalam rentang" : "UNKNOWN", "−32.768 sampai +32.767 A",
      i.overflow ? "crit" : i.overflow === false ? "good" : "neutral"],
    ["Daya INA226 EST", num(i.compensatedPowerW, 2, " W"), `mentah ${num(i.rawPowerW, 2)} W`],
    ["Daya JK BMS", num(i.bmsPowerW, 2, " W"), "jumlah sel × arus JK"]
  ]);
  setText("deviationNote", `Deviasi = |(|INA226 EST| − |JK BMS|)| / |JK BMS| × 100%, dihitung bila arus JK mencapai ${min} A. ` +
    "Angka ini selisih antarsensor, bukan galat terhadap alat ukur acuan.");
}

const BASIS = { MEASURED_CURRENT: "arus terukur", THEORETICAL_CURRENT: "arus teoritis", SETPOINT_CURRENT: "setpoint beban" };

function renderEnergy(d, inSession) {
  const { energy: e, load: l = {}, current: i = {} } = d;
  const q = e?.quality ?? {};
  const capacity = state.config?.battery?.effectiveCapacityAh;
  const items = [
    ["Beban", inSession ? loadLabel(state.session.metadata) : "--", l?.equivalentOhm ? `total ${num(l.equivalentOhm, 3)} Ω` : "tidak ada konfigurasi aktif"],
    ["Arus aktual", num(l?.actualCurrentA, 3, " A"), l?.theoreticalCurrentA ? `teoritis ${num(l.theoreticalCurrentA, 3)} A` : ""],
    ["C-rate aktual", num(i.cRate, 3, " C"), l?.theoreticalCRate ? `teoritis ${num(l.theoreticalCRate, 3)} C` : `kapasitas ${capacity} Ah`],
    ["Daya tiap resistor", num(l?.wirewoundCount ? l.powerPerResistorW : null, 1, " W"),
      l?.wirewoundCount ? `teoritis, ${num(l.ratingPct, 0)}% dari ${num(l.resistorPowerRatingW, 0)} W` : "", l?.ratingPct > 100 ? "warn" : undefined]
  ];
  if (inSession && e) items.push(
    ["Muatan INA226 EST", num(e.compensated?.ahDischarge, 4, " Ah"), `mentah ${num(e.raw?.ahDischarge, 4)} Ah`],
    ["Muatan JK BMS", num(e.bms?.ahDischarge, 4, " Ah"), "integrasi terpisah"],
    ["Energi INA226 EST", num(e.compensated?.whDischarge, 3, " Wh"), `mentah ${num(e.raw?.whDischarge, 3)} Wh`],
    ["Energi JK BMS", num(e.bms?.whDischarge, 3, " Wh"), "jumlah sel × arus JK"],
    ["Muatan bersih", num(e.ahNet, 4, " Ah"), `charge ${num(e.ahCharge, 4)} Ah`],
    ["Kapasitas terpakai", num(e.ahDischarge === null ? null : 100 * e.ahDischarge / capacity, 1, "%"), `dari ${capacity} Ah efektif`],
    ["Sisa durasi", num(l?.durationMin, 1, " menit"), l?.durationBasis
      ? `${BASIS[l.durationBasis]}, ${l.chargeBasis === "INITIAL_SOC" ? "dari SoC awal" : "anggapan awal penuh"}` : "menunggu arus beban"],
    ["Cakupan integrasi", num(q.coveragePct, 1, "%"), `${duration(q.integratedDurationS)} valid, ${num(q.missingDurationS, 1)} s hilang`,
      q.coveragePct >= 99 ? "good" : "warn"]
  );
  renderMetrics("energyDiagnostics", items);
  setText("dischargeNote", !inSession ? "Mulai sesi untuk menghitung muatan dan energi."
    : `Integrasi trapesium memakai waktu perangkat. Celah di atas ${num(state.config.integration.maxGapMs / 1000, 0)} s dicatat hilang dan tidak diisi. ` +
      `Sampel tidak dipakai: ${q.rejectedSamples ?? 0}. Kapasitas ${capacity} Ah masih menunggu uji kapasitas.`);
}

export function renderPower(d) {
  if (!d) return;
  const i = d.current ?? {};
  setText("pVoltage", num(d.pack.voltage, 3));
  setText("pVoltageLabel", d.pack.voltageSource === "cell_sum" ? "Tegangan · jumlah sel" : "Tegangan INA226");
  $("pVoltage").setAttribute("title", packVoltageSource(d.pack).title);
  setText("pCurrentLabel", METHODS[i.method] ?? "Arus");
  setText("pCurrent", num(d.pack.current, 3));
  setText("pPower", num(d.pack.power, 2));
  const inSession = Boolean(state.session?.active);
  setText("pAh", inSession ? num(d.pack.ahSession, 3) : "--");
  setText("pWh", inSession ? num(d.pack.whSession, 2) : "--");
  setText("pSoc", num(d.pack.socIndicative, 0));
  $("powerEEmpty").hidden = inSession;
  setText("powerSessionBadge", inSession ? `${state.session.id} · ${loadLabel(state.session.metadata)}` : "Tidak ada sesi");

  renderPair(i);
  renderDiagnostics(d);
  renderEnergy(d, inSession);

  charts.forEach((chart, k) => pushPoint(chart, d.tServerMs, SPECS[k].series.map((s) => s.pick(d))));
  pushPoint(energyChart, d.tServerMs, [ENERGY[energyMetric].pick(d)]);
}
