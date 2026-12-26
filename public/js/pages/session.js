import { state } from "../store.js";
import { num, duration } from "../format.js";
import { startSession, stopSession, recordValidation, setLoadRequested } from "../socket.js";
import { $, setText, toast, configText, renderMetrics } from "../ui.js";
import { freshness } from "../freshness.js";
import { initHistory, renderHistory, refreshSessions } from "./history.js";

let optionsFilled = false;
let pending = false;
let lastId = null;
let previewId = 0;
let previewReady = false;
let timer;
const messages = {
  RESISTOR_OVER_RATING: "Daya teoritis per resistor melebihi rating. Heatsink dan kipas tidak menjamin keamanan.",
  OVER_SYSTEM_CURRENT: "Arus teoritis melampaui ambang pemantauan sistem.",
  CAN_103_RANGE: "Di luar rentang CAN 0x103 (−32,768 hingga +32,767 A). Periksa ketersediaan 0x108.",
  TEMPERATURE_UNAVAILABLE: "Satu atau lebih sensor temperatur tidak tersedia atau meragukan.",
  OVER_TEMPERATURE: "Suhu melampaui ambang pemantauan.",
  BMS_INVALID: "Data JK BMS tidak lengkap atau tidak valid.",
  BMS_ALARM: "Bit alarm JK BMS aktif. Periksa penyebab di BMS.",
  PACK_INVALID: "Pengukuran pack belum valid.",
  SAFETY_UNVERIFIED: "Konfigurasi keselamatan belum diverifikasi."
};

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
    item.textContent = messages[code] || code;
    return item;
  }));
  const status = $("loadState");
  status.className = warnings.length ? "tag warn" : "tag";
  setText("loadState", load?.status || "UNKNOWN");
  if (!load) { $("loadPreview").replaceChildren(); return; }
  const items = [];
  if (load.wirewoundCount) items.push(
    ["Jumlah paralel", load.wirewoundCount],
    ["Resistansi tiap unit", num(load.resistorNominalOhm, 3, " Ω")],
    ["Resistansi total", num(load.equivalentOhm, 3, " Ω")],
    ["Tegangan beban · " + load.voltageBasis, num(load.voltageV, 3, " V")],
    ["Arus teoritis", num(load.theoreticalCurrentA, 3, " A")],
    ["C-rate teoritis", num(load.theoreticalCRate, 3, " C")],
    ["Daya total teoritis", num(load.theoreticalPowerW, 2, " W")],
    ["Daya tiap resistor", num(load.powerPerResistorW, 2, " W")],
    ["Rating tiap resistor", num(load.resistorPowerRatingW, 0, " W")],
    ["Penggunaan rating", num(load.ratingPct, 1, "%")]
  );
  items.push(
    ["Arus aktual", num(load.actualCurrentA, 3, " A")], ["C-rate aktual", num(load.actualCRate, 3, " C")],
    ["Daya aktual", num(load.actualPowerW, 2, " W")], ["Estimasi durasi · Q/I", num(load.durationMin, 1, " mnt")],
    ["Discharge terdeteksi", load.active == null ? "UNKNOWN" : load.active ? "Ya" : "Tidak"],
    ["Batas arus", num(state.config.thresholds.overCurrent, 1, " A")]
  );
  renderMetrics("loadPreview", items);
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
    return response.ok;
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
    const ok = await perform(() => recordValidation({
      vRef: $("v-vref").valueAsNumber, iRef: $("v-iref").valueAsNumber, note: $("v-note").value
    }), "Validasi tersimpan");
    if (ok) for (const id of ["v-vref", "v-iref", "v-note"]) $(id).value = "";
  });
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
    setText("loadHeading", active ? "Beban sesi" : "Pemeriksaan awal");
    if (!active) {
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
  setText("validationLive", num(t?.pack?.voltageIna, 3, " V") + " · " + num(t?.current?.raw, 3, " A"));
  const sum = state.lastSummary;
  $("summaryCard").hidden = !sum || active;
  if (sum && !active) {
    setText("summaryId", [sum.sessionId, sum.stopReason, sum.simulated && "Simulasi"].filter(Boolean).join(" · "));
    renderMetrics("sessionSummary", [
      ["Durasi", duration(sum.durationSec)], ["Target waktu tercapai", num(sum.completionPct, 1, "%")],
      ["Muatan", num(sum.energy.ah, 4, " Ah")], ["Energi", num(sum.energy.wh, 3, " Wh")],
      ["Arus rata-rata", num(sum.current.avg, 2, " A")],
      ["Tegangan", num(sum.voltage.packStart, 2) + " → " + num(sum.voltage.packEnd, 2, " V")],
      ["ΔV maks", Number.isFinite(sum.voltage.deltaMax) ? num(sum.voltage.deltaMax * 1000, 0, " mV") : "--"],
      ["Suhu maks", num(sum.temperature.max, 1, " °C")],
      ["Cakupan integrasi", num(sum.integration?.quality?.coveragePct, 1, "%")],
      ["Trip · sampel · durasi", [sum.bms.tripCount, sum.bms.tripSamples, num(sum.bms.tripDurationS, 1, " s")].join(" · ")],
      ["Alarm · diakui · aktif", [sum.alarms?.total, sum.alarms?.acknowledged, sum.alarms?.active].join(" · ")],
      ["Gagal disimpan", sum.storageErrors?.join(", ") || "—"]
    ]);
  }
  renderHistory();
}
