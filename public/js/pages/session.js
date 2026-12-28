import { state } from "../store.js";
import { num, duration } from "../format.js";
import { startSession, stopSession, recordValidation, setLoadRequested } from "../socket.js";
import { $, setText, toast, configText, loadLabel, renderMetrics } from "../ui.js";
import { freshness } from "../freshness.js";
import { initHistory, renderHistory, refreshSessions } from "./history.js";

let optionsFilled = false;
let pending = false;
let lastId = null;
let previewId = 0;
let previewReady = false;
let timer;

// Dasar perhitungan ditulis apa adanya agar nilai perkiraan tidak dibaca sebagai pengukuran.
const VOLTAGE_BASIS = { MEASURED: "terukur di beban", ESTIMATED_PACK: "ESTIMATED, tegangan pack", ESTIMATED_NOMINAL: "ESTIMATED, nominal pack" };
const DURATION_BASIS = { MEASURED_CURRENT: "dari arus terukur", THEORETICAL_CURRENT: "dari arus teoritis", SETPOINT_CURRENT: "dari setpoint beban" };

function fillOptions() {
  const plan = state.config?.testPlan;
  if (!plan || optionsFilled) return;
  optionsFilled = true;
  const load = $("f-wirewound");
  for (const n of plan.loadVariantCounts) load.add(new Option(n + " Wirewound", n));
  if (state.config.load.allowCustomCount) load.add(new Option("Jumlah lain", "custom"));
  for (const r of plan.legacyCRates) load.add(new Option("Elektronik · " + r.label, r.label));
  $("f-count").max = state.config.load.maxResistors;
  $("f-rep").max = plan.allowCustomRepetition ? 999 : plan.repetitions;
  for (const n of plan.cellSpacingMm) $("f-spacing").add(new Option(n + " mm", n));
  $("f-spacing").value = state.config.session.defaultCellSpacingMm;
  for (const fluid of plan.workingFluids) $("f-fluid").add(new Option(fluid.label, fluid.code));
  $("f-cooling").placeholder = state.config.load.cooling;
  schedulePreview();
}

function metadata() {
  const value = id => $("f-" + id).value.trim();
  const selection = value("wirewound");
  const electronic = state.config.testPlan.legacyCRates.find(r => r.label === selection);
  return {
    wirewoundCount: electronic ? null : selection === "custom" ? value("count") : Number(selection),
    cRate: electronic?.label, cellSpacingMm: value("spacing"), workingFluid: value("fluid"),
    customFluid: value("custom-fluid"), repetition: value("rep"), operator: value("operator"),
    experimentId: value("experiment"), ambientTemperatureC: value("ambient"), cooling: value("cooling"),
    targetDurationMin: value("duration"), initialSocPct: value("soc"), notes: value("notes")
  };
}

function showLoad(load) {
  const content = $("loadWarnings");
  const warnings = load?.warnings || [];
  content.replaceChildren(...warnings.map(code => {
    const item = document.createElement("li");
    item.textContent = state.config?.loadWarnings?.[code] ?? code;
    return item;
  }));
  const status = $("loadState");
  status.className = warnings.length ? "tag warn" : "tag";
  setText("loadState", !load ? "UNKNOWN" : warnings.length ? `${warnings.length} peringatan` : "Tidak ada peringatan");
  if (!load) { renderMetrics("loadPreview", []); return; }
  const limit = state.config.thresholds.overCurrent;
  const over = (active) => (active ? "warn" : undefined);
  const items = [];
  if (load.wirewoundCount) items.push(
    ["Resistor aktif", `${load.wirewoundCount} paralel`, `${num(load.resistorNominalOhm, 1)} Ω, ${num(load.resistorPowerRatingW, 0)} W tiap unit`],
    ["Resistansi total", num(load.equivalentOhm, 3, " Ω"), "R tiap unit ÷ jumlah"],
    ["Tegangan beban", num(load.voltageV, 3, " V"), VOLTAGE_BASIS[load.voltageBasis] ?? load.voltageBasis],
    ["Arus teoritis", num(load.theoreticalCurrentA, 3, " A"), `batas sistem ${num(limit, 0)} A`, over(load.theoreticalCurrentA > limit)],
    ["C-rate teoritis", num(load.theoreticalCRate, 3, " C"), "bukan hasil ukur"],
    ["Daya total teoritis", num(load.theoreticalPowerW, 1, " W"), "V² ÷ R total"],
    ["Daya tiap resistor", num(load.powerPerResistorW, 1, " W"), `${num(load.ratingPct, 1)}% dari rating`, over(load.ratingPct > 100)]
  );
  else items.push(["Beban elektronik", num(state.session?.metadata?.currentSetpoint ?? setpoint(), 1, " A"), "setpoint, bukan hasil ukur"]);
  items.push(
    ["Arus aktual", num(load.actualCurrentA, 3, " A"), load.active == null ? "UNKNOWN" : load.active ? "discharge terdeteksi" : "belum ada discharge"],
    ["C-rate aktual", num(load.actualCRate, 3, " C"), "dari arus terukur"],
    ["Daya aktual", num(load.actualPowerW, 1, " W"), "tegangan × arus terukur"],
    ["Estimasi durasi", num(load.durationMin, 1, " menit"), [DURATION_BASIS[load.durationBasis],
      load.chargeBasis === "INITIAL_SOC" ? "sesuai SoC awal" : "anggapan baterai penuh"].filter(Boolean).join(", ")]
  );
  renderMetrics("loadPreview", items);
}

/** Setpoint beban elektronik yang sedang dipilih pada formulir. */
function setpoint() {
  return state.config.testPlan.legacyCRates.find((r) => r.label === $("f-wirewound").value)?.current ?? null;
}

async function preflight() {
  if (!optionsFilled || state.session?.active) return;
  const id = ++previewId;
  try {
    const res = await fetch("/api/preflight", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(metadata()), signal: AbortSignal.timeout(6000)
    });
    const load = await res.json();
    if (id !== previewId || state.session?.active) return;
    if (!res.ok) throw new Error(load.error || "Periksa konfigurasi");
    previewReady = true;
    showLoad(load);
  } catch (err) {
    if (id !== previewId || state.session?.active) return;
    previewReady = false;
    showLoad(null);
    setText("loadWarnings", "Pemeriksaan gagal. " + err.message);
  }
  renderActions();
}

function schedulePreview() {
  if (!optionsFilled || state.session?.active) return;
  clearTimeout(timer);
  previewId++;
  previewReady = false;
  for (const [id, show] of [["f-count", $("f-wirewound").value === "custom"],
    ["f-custom-fluid", $("f-fluid").value === "CUSTOM"]]) {
    $(id).parentElement.hidden = !show;
    $(id).required = show;
    $(id).disabled = !show;
  }
  renderActions();
  timer = setTimeout(preflight, 150);
}

function renderActions() {
  const active = Boolean(state.session?.active);
  const blocked = pending || !state.socketConnected;
  $("startBtn").hidden = active;
  $("startBtn").disabled = active || blocked || !previewReady;
  $("stopBtn").disabled = blocked || !active;
  $("abortBtn").disabled = blocked;
  $("abortBtn").hidden = !active;
  $("loadRequested").disabled = blocked || !active;
  $("loadRequested").checked = active && state.session.loadRequested;
  $("validateBtn").disabled = blocked || !active || freshness().kind !== "live";
}

async function perform(fn, label) {
  if (pending) return;
  pending = true;
  setText("sessionFormError", "");
  renderActions();
  try {
    const response = await fn();
    if (!response.ok) {
      setText("sessionFormError", response.error);
      toast(response.error);
    } else toast(label);
    return response;
  } finally {
    pending = false;
    renderActions();
  }
}

export function initSession() {
  initHistory();
  $("sessionForm").addEventListener("input", schedulePreview);
  setInterval(() => { if (location.hash === "#session" && !pending) preflight(); }, 3000);
  $("startBtn").addEventListener("click", () => {
    if (previewReady && $("sessionForm").reportValidity()) {
      const input = metadata();
      perform(() => startSession(input), "Perekaman dimulai");
    }
  });
  for (const abort of [true, false]) {
    $(abort ? "abortBtn" : "stopBtn").addEventListener("click", () => {
      if (confirm(abort ? "Akhiri sesi dan tandai ABORTED? Data tetap disimpan." : "Selesaikan perekaman sesi?")) {
        perform(() => stopSession(abort), abort ? "Sesi diakhiri lebih awal" : "Sesi selesai dan tersimpan");
      }
    });
  }
  $("loadRequested").addEventListener("change", e => {
    const requested = e.target.checked;
    perform(() => setLoadRequested(requested), "Penanda permintaan beban diperbarui");
  });
  $("validateBtn").addEventListener("click", async () => {
    const read = (id) => ($(id).value === "" ? null : $(id).valueAsNumber);
    const response = await perform(() => recordValidation({
      vRef: read("v-vref"), iRef: read("v-iref"), note: $("v-note").value
    }), "Titik validasi tersimpan");
    if (!response?.ok) return;
    // Nama alat dibiarkan, biasanya sama untuk titik berikutnya.
    for (const id of ["v-vref", "v-iref"]) $(id).value = "";
    setText("validationResult", describeValidation(response.entry));
  });
}

/** Selisih tiap kanal terhadap alat acuan pada titik yang baru disimpan. */
function describeValidation(e) {
  const part = (label, pct) => (Number.isFinite(pct) ? `${label} ${pct > 0 ? "+" : ""}${num(pct, 2)}%` : null);
  const list = [part("INA226 mentah", e.iErrorPct), part("INA226 EST", e.iEstErrorPct), part("JK BMS", e.iBmsErrorPct),
    part("tegangan INA226", e.vErrorPct), part("tegangan JK BMS", e.vBmsErrorPct)].filter(Boolean);
  return `Tersimpan dari ${e.samples} sampel${e.stable ? "" : ", arus belum stabil"}. ${
    list.length ? `Selisih terhadap acuan: ${list.join(", ")}.` : "Acuan terlalu kecil untuk dinyatakan dalam persen."}`;
}

/** Isian sesi yang sedang berjalan. Yang dikosongkan operator disebut apa adanya. */
function renderSetup(m = {}) {
  const text = (v) => (v == null || v === "" || v === "UNKNOWN" ? "tidak diisi" : String(v));
  renderMetrics("sessionSetup", [
    ["Beban", loadLabel(m), m.equivalentOhm ? `total ${num(m.equivalentOhm, 3)} Ω` : ""],
    ["Jarak sel", num(m.cellSpacingMm, 0, " mm")],
    ["Fluida", text(m.workingFluid)],
    ["Ulangan", text(m.repetition)],
    ["Operator", text(m.operator)],
    ["ID eksperimen", text(m.experimentId)],
    ["SoC awal", Number.isFinite(m.initialSocPct) ? num(m.initialSocPct, 0, "%") : "tidak diisi"],
    ["Suhu lingkungan", Number.isFinite(m.ambientTemperatureC) ? num(m.ambientTemperatureC, 1, " °C") : "tidak diisi"],
    ["Pendinginan", text(m.cooling)],
    ["Catatan", text(m.notes)]
  ]);
}

export function renderSession() {
  fillOptions();
  const s = state.session;
  const active = Boolean(s?.active);
  const link = state.link;
  const t = state.telemetry;
  if ((s?.id ?? null) !== lastId) {
    lastId = s?.id ?? null;
    $("sessionForm").hidden = active;
    $("loadDeclaration").hidden = !active;
    setText("loadHeading", active ? "Beban Sesi" : "Pemeriksaan Awal");
    setText("validationResult", "");
    if (active) renderSetup(s.metadata);
    else {
      refreshSessions();
      schedulePreview();
    }
  }
  if (active) {
    const valid = t?.session?.id === s.id && freshness().kind === "live";
    showLoad(valid ? t.load : null);
    if (!valid) setText("loadWarnings", "Tidak ada data terkini. Periksa perangkat dan komunikasi.");
  }
  renderActions();
  $("recDot").classList.toggle("on", active);
  setText("sessionRunToken", active ? s.id : "Tidak ada");
  setText("sessionProfile", active ? configText(s.metadata) : "");
  setText("sessionElapsedMetric", active ? duration(s.elapsedSec) + (s.targetSec ? " / " + duration(s.targetSec) : "") : "--");
  setText("sessionPointMetric", active ? String(s.points ?? 0) : "--");
  setText("sessionRateMetric", num(link?.rateHz, 1, " Hz"));
  setText("sessionSimulationState", link?.simulated == null ? "UNKNOWN" : (link.simulated ? "Simulasi" : "Hardware"));
  const pct = active && s.targetSec ? Math.min(100, (s.elapsedSec / s.targetSec) * 100) : null;
  $("sessionProgress").parentElement.hidden = pct === null;
  $("sessionProgress").style.width = (pct ?? 0) + "%";
  const i = t?.current ?? {};
  renderMetrics("validationLive", [
    ["Tegangan INA226", num(t?.pack?.voltageIna, 3, " V"), `JK BMS ${num(t?.pack?.cellSumBms, 3)} V`],
    ["INA226 mentah", num(i.rawNormalized, 3, " A"), "sebelum kompensasi"],
    ["INA226 EST", num(i.compensatedNormalized, 3, " A"), i.calibration?.status ?? "UNKNOWN"],
    ["JK BMS", num(i.bms, 3, " A"), "pembanding"]
  ]);
  const sum = state.lastSummary;
  $("summaryCard").hidden = !sum || active;
  if (sum && !active) {
    setText("summaryId", [sum.sessionId, sum.stopReason, sum.simulated && "Simulasi"].filter(Boolean).join(" · "));
    const e = sum.integration;
    const counted = (group) => `${group?.acknowledged ?? 0} diketahui, ${group?.active ?? 0} masih aktif`;
    renderMetrics("sessionSummary", [
      ["Durasi", duration(sum.durationSec), sum.completionPct == null ? "tanpa target" : `${num(sum.completionPct, 1)}% dari target`],
      ["Muatan", num(sum.energy.ah, 4, " Ah"), `JK BMS ${num(e?.bms?.ahDischarge, 4)} Ah`],
      ["Energi", num(sum.energy.wh, 3, " Wh"), `JK BMS ${num(e?.bms?.whDischarge, 3)} Wh`],
      ["Arus rata-rata", num(sum.current.avg, 3, " A"), `JK BMS ${num(sum.current.bms?.avg, 3)} A`],
      ["Tegangan", num(sum.voltage.packStart, 2) + " → " + num(sum.voltage.packEnd, 2, " V"), `sel terendah ${num(sum.voltage.cellMin, 3)} V`],
      ["ΔV maks", Number.isFinite(sum.voltage.deltaMax) ? num(sum.voltage.deltaMax * 1000, 0, " mV") : "--", "antar sel"],
      ["Suhu maks", num(sum.temperature.max, 1, " °C"), `kenaikan rata-rata ${num(sum.temperature.riseTotal, 1)} °C`],
      ["Cakupan integrasi", num(e?.quality?.coveragePct, 1, "%"), `${num(e?.quality?.missingDurationS, 1)} s hilang`],
      ["Kejadian trip", String(sum.bms.tripCount), `${sum.bms.tripSamples} sampel, ${num(sum.bms.tripDurationS, 1)} s`],
      ["Alarm", String(sum.alarms?.total ?? "--"), counted(sum.alarms)],
      ["Gangguan", String(sum.faults?.total ?? "--"), counted(sum.faults)],
      ["Penyimpanan", sum.storageErrors?.length ? `Gagal: ${sum.storageErrors.join(", ")}` : "Lengkap", "CSV, SQLite, indeks",
        sum.storageErrors?.length ? "crit" : "good"]
    ]);
  }
  renderHistory();
}
