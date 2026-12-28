import { state } from "../store.js";
import { num, duration } from "../format.js";
import { makeChart, makeSpark, lineDataset, seriesColor } from "../charts/factory.js";
import { pushPoint, loadSeries, setWindow } from "../charts/streaming.js";
import { $, setText, bindSeg, paramView, renderMetrics, loadLabel, PARAMS, METHODS, DIRECTIONS, TEMP_STATUS } from "../ui.js";
import { freshness } from "../freshness.js";
import { cellLevel, cellFill } from "./cells.js";

// Metrik yang bisa ditampilkan di chart "Tren Live".
const METRICS = {
  pv: { label: "Tegangan", unit: "V", digits: 2, slot: 0, pick: (d) => d.pack.voltage },
  pi: { label: "Arus", unit: "A", digits: 2, slot: 2, pick: (d) => d.pack.current },
  pw: { label: "Daya", unit: "W", digits: 1, slot: 1, pick: (d) => d.pack.power },
  tmax: { label: "Suhu maks", unit: "°C", digits: 1, slot: 4, pick: (d) => d.temp.max }
};
const SPARKS = { pv: "sparkPv", pi: "sparkPi", pw: "sparkPw", tmax: "sparkT" };

let mainChart = null;
let metric = "pv";
const sparks = {};

function buildMainChart() {
  const m = METRICS[metric];
  const windowMs = mainChart?.$windowMs;
  mainChart?.destroy();
  const ds = lineDataset(m.label, seriesColor(m.slot), { colorSlot: m.slot, decimals: m.digits });
  mainChart = makeChart($("ovChart"), [ds], { yTitle: m.unit, unit: m.unit });
  if (windowMs) mainChart.$windowMs = windowMs;
  loadSeries(mainChart, [metric], state.chart?.series || {});
  document.querySelectorAll("#page-overview .kpi-card[data-metric]").forEach((card) => {
    card.classList.toggle("selected", card.dataset.metric === metric);
  });
  document.querySelectorAll("#ovMetricSeg button").forEach((b) => b.classList.toggle("on", b.dataset.metric === metric));
}

function selectMetric(key) {
  if (!METRICS[key] || key === metric) return;
  metric = key;
  buildMainChart();
}

export function initOverview() {
  for (const [key, id] of Object.entries(SPARKS)) {
    const chart = makeSpark($(id), seriesColor(METRICS[key].slot));
    chart.data.datasets[0].colorSlot = METRICS[key].slot;
    chart.$windowMs = 120000;
    chart.$fit = true;
    loadSeries(chart, [key], state.chart?.series || {});
    sparks[key] = chart;
  }
  buildMainChart();

  bindSeg($("ovMetricSeg"), ({ metric: key }) => selectMetric(key));
  bindSeg($("ovWindowSeg"), ({ window }) => setWindow(mainChart, Number(window)));
  document.querySelectorAll("#page-overview .kpi-card[data-metric]").forEach((card) => {
    card.addEventListener("click", () => selectMetric(card.dataset.metric));
  });
}

/** Teks, kelas, dan penjelasan arah arus untuk kartu utama. */
function directionTag(current = {}) {
  if (current.polarityMismatch) return ["Arah bertentangan", "crit", "INA226 dan JK BMS menunjukkan arah berlawanan. Besarnya ditampilkan, tetapi tidak diintegrasikan."];
  if (!Number.isFinite(current.magnitude)) return ["Tidak valid", "crit", "Kanal arus utama tidak valid atau CAN terputus."];
  return [DIRECTIONS[current.direction] ?? DIRECTIONS.UNKNOWN, current.direction === "UNKNOWN" ? "warn" : "", ""];
}

/** Tag kecil di kepala kartu KPI: teks, kelas warna, dan tooltip. */
function setTag(id, text, cls = "", title = "") {
  const el = $(id);
  if (!el) return;
  el.hidden = !text;
  el.className = `tag${cls ? ` ${cls}` : ""}`;
  setText(id, text || "");
  el.title = title;
}

/** Sumber tegangan pack sesuai backend: INA langsung atau Σ sel (estimasi). */
export function packVoltageSource(pack) {
  if (pack.voltageSource === "cell_sum") return {
    text: "Jumlah sel", cls: "warn",
    title: "Estimasi dari jumlah tegangan enam sel karena pembacaan INA pack tidak valid. Bukan pengukuran langsung."
  };
  if (pack.voltageSource === "ina_pack") return { text: "INA226", cls: "", title: "Pengukuran langsung INA226 pada terminal pack." };
  if (!Number.isFinite(pack.voltage)) return {
    text: "Tidak valid", cls: "crit",
    title: "INA pack tidak valid dan tidak semua tegangan sel valid, sehingga tegangan pack tidak dapat ditentukan."
  };
  // Sumber serial/simulator: tegangan pack = simpul teratas, terukur langsung.
  return { text: "Terukur", cls: "", title: "Tegangan simpul teratas (pengukuran langsung)." };
}

export function renderOverview(d) {
  if (!d) return;
  setText("packVoltage", num(d.pack.voltage, 2));
  setText("packVoltageLabel", "Tegangan Pack");
  const src = packVoltageSource(d.pack);
  setTag("packVoltageSrc", src.text, src.cls, src.title);
  $("packVoltage")?.setAttribute("title", src.title);

  const i = d.current ?? {};
  setText("packCurrentLabel", i.method && i.method !== "SERIAL_LEGACY" ? `Arus ${METHODS[i.method]}` : "Arus");
  setText("packCurrent", num(i.magnitude, 2));
  setTag("currentMode", ...directionTag(i));

  // Besaran ditampilkan tanpa tanda. Arahnya ada pada kartu arus.
  const power = i.powerMagnitudeW ?? (Number.isFinite(d.pack.power) ? Math.abs(d.pack.power) : null);
  setText("packPower", num(power, 1));
  setTag("packPowerNote", power === null ? "Tidak valid" : "", "crit",
    power === null ? "Daya memerlukan tegangan INA226 dan arus utama yang valid." : "");

  setText("maxTemp", num(d.temp.max, 1));
  const tempOk = d.cells.filter((c) => c.temperatureValid ?? Number.isFinite(c.temperature)).length;
  setTag("tempValidCount", `${tempOk}/${d.cells.length} NTC`, tempOk === d.cells.length ? "" : tempOk === 0 ? "crit" : "warn",
    tempOk === d.cells.length ? "Semua sensor suhu valid."
      : `${d.cells.length - tempOk} sensor suhu tidak valid/tidak mengirim data; suhu maks hanya dari sensor yang valid.`);

  const inSession = Boolean(state.session?.active);
  const soc = d.pack.socIndicative;
  setText("soc", num(soc, 0));
  const [socState, socClass, socText] = socView(d, inSession);
  setTag("socNote", socState, socClass);
  setText("socHint", socText);
  const ring = $("socRing");
  if (ring) {
    ring.style.setProperty("--p", Number.isFinite(soc) ? soc : 0);
    ring.style.setProperty("--c", soc < 20 ? "var(--crit)" : soc < 40 ? "var(--warn)" : "var(--accent)");
  }
  // Ah/Wh hanya bermakna saat sesi berjalan; di luar sesi tampilkan petunjuk.
  setText("ovAh", inSession ? `${num(d.pack.ahSession, 3)} Ah` : "Belum ada sesi");
  setText("ovWh", inSession ? `${num(d.pack.whSession, 2)} Wh` : "Belum ada sesi");
  $("ovAh")?.classList.toggle("muted", !inSession);
  $("ovWh")?.classList.toggle("muted", !inSession);
  const dvMv = Number.isFinite(d.voltage.delta) ? d.voltage.delta * 1000 : null;
  setText("deltaV", `${num(dvMv, 0)} mV`);
  setText("cellRange", `${num(d.voltage.min, 3)} – ${num(d.voltage.max, 3)} V`);
  setText("cellSpreadDelta", `ΔV ${num(dvMv, 0)} mV`);

  renderMeasures(d, inSession);
  renderCellCards($("cellCards"), d);
  renderBarKey();
  renderProtRow(d);

  const t = d.tServerMs;
  if (mainChart) pushPoint(mainChart, t, [METRICS[metric].pick(d)]);
  for (const [key, chart] of Object.entries(sparks)) pushPoint(chart, t, [METRICS[key].pick(d)]);
}

/** SoC hanya dihitung bila titik awalnya diketahui. Kapasitas efektif belum diuji. */
function socView(d, inSession) {
  if (d.source !== "mqtt") return Number.isFinite(d.pack.socIndicative)
    ? ["Dari BMS", "", "SoC dikirim oleh BMS."] : ["Tidak tersedia", "warn", "BMS tidak mengirim SoC."];
  if (!inSession) return ["Tidak ada sesi", "", "Mulai sesi dan isi SoC awal agar SoC dapat diperkirakan dari muatan."];
  const initial = state.session.metadata?.initialSocPct;
  if (!Number.isFinite(initial)) return ["SoC awal kosong", "warn", "SoC awal tidak diisi saat sesi dimulai, sehingga SoC tidak dihitung."];
  return ["Estimasi", "warn", `SoC awal ${num(initial, 0)}% dikurangi muatan bersih sesi terhadap kapasitas efektif ${
    state.config?.battery?.effectiveCapacityAh} Ah. Bukan SoC dari JK BMS.`];
}

const QUALITY = { GOOD: ["Baik", "good"], DEGRADED: ["Menurun", "warn"], BAD: ["Buruk", "crit"] };

function renderMeasures(d, inSession) {
  const { pack: p, current: i = {}, load } = d;
  const s = state.session;
  const link = state.link ?? {};
  const live = freshness().kind === "live";
  const [quality, tone] = QUALITY[d.quality] ?? ["UNKNOWN", "neutral"];
  const notes = d.warnings?.length ?? 0;
  renderMetrics("ovMeasures", [
    ["Tegangan JK BMS", num(p.cellSumBms, 2, " V"), Number.isFinite(p.deltaV) ? `selisih INA226 ${num(p.deltaV * 1000, 0)} mV` : "jumlah enam sel"],
    ["INA226 mentah", num(i.rawNormalized, 3, " A"), "sebelum kompensasi R100"],
    ["INA226 EST", num(i.compensatedNormalized, 3, " A"), i.calibration?.status ?? "tidak tersedia"],
    ["JK BMS", num(i.bms, 3, " A"), Number.isFinite(i.deviationPct) ? `deviasi ${num(i.deviationPct, 2)}%` : "deviasi N/A"],
    ["C-rate aktual", num(i.cRate, 3, " C"), `terhadap ${state.config?.battery?.effectiveCapacityAh ?? "--"} Ah efektif`],
    ["Suhu rata-rata", num(d.temp.avg, 1, " °C"), `ΔT ${num(d.temp.delta, 1)} °C`],
    ["Beban", inSession ? loadLabel(s.metadata) : "--", !inSession ? "diatur saat memulai sesi"
      : load?.equivalentOhm ? `${num(load.equivalentOhm, 3)} Ω · teoritis ${num(load.theoreticalCurrentA, 2)} A` : ""],
    ["Durasi sesi", inSession ? duration(s.elapsedSec) : "--", inSession ? s.id : "tidak ada sesi aktif"],
    ["Kualitas data", quality, notes ? `${notes} catatan pada sampel ini` : "tanpa catatan", tone],
    ["Komunikasi", ...(live ? ["Lancar", `${num(link.rateHz, 1)} Hz · hilang ${link.lostPackets ?? "--"}`, "good"]
      : ["Tidak terkini", "nilai di layar adalah data terakhir", "warn"])]
  ]);
}

/** Kartu sel ringkas (dipakai juga di halaman Sel dengan varian besar). */
export function renderCellCards(container, d) {
  if (!container) return;
  const th = state.config?.thresholds;
  container.innerHTML = d.cells.map((c) => {
    const lvl = cellLevel(c, th, state.config?.warning);
    const extra = c.index === d.voltage.maxCell ? " is-max" : c.index === d.voltage.minCell ? " is-min" : "";
    const tag = c.index === d.voltage.maxCell ? "Maks" : c.index === d.voltage.minCell ? "Min" : null;
    const badge = lvl.cls === "good" ? (tag ? `<span class="badge neutral">${tag}</span>` : "") : `<span class="badge ${lvl.cls}">${lvl.text}</span>`;
    return `<div class="cell ${lvl.cls === "good" ? "" : lvl.cls}${extra}" data-cell="${c.index}" title="Klik untuk sorot di tren sel">
      <div class="cell-top"><span>Sel ${c.index}</span>${badge}</div>
      <div class="cell-v"><strong>${num(c.voltage, 3)}</strong><small>V</small></div>
      <div class="cell-bar"><i style="width:${cellFill(c.voltage, th)}%"></i></div>
      <div class="cell-meta">${cellTempMeta(c)}${bmsMeta(c)}</div>
    </div>`;
  }).join("");
}

/** Pembanding dari BMS. Pada sumber MQTT tegangan sel sudah berasal dari BMS, jadi tidak diulang. */
function bmsMeta(c) {
  const differs = Number.isFinite(c.bmsVoltage) && !(Math.abs(c.bmsVoltage - c.voltage) < 0.0005);
  return differs ? `<span>BMS ${num(c.bmsVoltage, 3)}</span>` : "";
}

/** Suhu di kartu sel; NTC yang tidak valid ditulis eksplisit, bukan dikosongkan. */
function cellTempMeta(c) {
  if (Number.isFinite(c.temperature)) return `<span>${num(c.temperature, 1)} °C</span>`;
  return `<span class="invalid" title="Suhu sel ini tidak dapat dipakai. Lihat halaman Termal.">TT0${c.index} ${(TEMP_STATUS[c.temperatureStatus]?.label ?? "tidak valid").toLowerCase()}</span>`;
}

/** Keterangan bar sel; diisi sekali setelah ambang dari config tersedia. */
let barKeyDone = false;
function renderBarKey() {
  const th = state.config?.thresholds;
  if (barKeyDone || !th) return;
  barKeyDone = true;
  const html = `<span class="scale">Bar = posisi tegangan: UV ${num(th.cellUnderVoltage, 2)} V <em></em> OV ${num(th.cellOverVoltage, 2)} V</span>
    <span><i style="background:var(--s2)"></i>Sel tertinggi</span>
    <span><i style="background:var(--s7)"></i>Sel terendah</span>
    <span><i style="background:var(--warn)"></i>Dekat batas</span>
    <span><i style="background:var(--crit)"></i>Lewat batas</span>`;
  document.querySelectorAll("[data-bar-key]").forEach((el) => { el.innerHTML = html; });
}

function renderProtRow(d) {
  const row = $("ovProtRow");
  if (!row) return;
  const params = d.status?.parameters || {};
  row.innerHTML = Object.entries(PARAMS).map(([key, p]) => {
    const info = params[key];
    const view = paramView(info);
    const cls = view.cls === "trip" ? "crit" : view.cls;
    const icon = cls === "good" ? "check_circle" : cls === "neutral" ? "help" : cls === "warn" ? "error" : "cancel";
    const value = info?.actual == null ? "--" : `${num(info.actual, p.digits)} ${p.unit}`;
    const title = view.noData ? ' title="Tidak ada data valid untuk parameter ini; status tidak dapat dinilai"' : "";
    return `<div class="prot-mini ${cls}"${title}><span class="icon">${icon}</span><div><b>${p.name}</b><small>${value} · ${view.label}</small></div></div>`;
  }).join("");
}
