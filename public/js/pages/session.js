import { state } from "../store.js";
import { num, duration, dateTime } from "../format.js";
import { startSession, stopSession, recordValidation } from "../socket.js";
import { $, setText, toast, escapeHtml } from "../ui.js";
import { downloadExport } from "../download.js";

let optionsFilled = false;
let lastSessionsKey = "";

function fillOptionSelects() {
  const plan = state.config?.testPlan;
  if (!plan || optionsFilled) return;
  optionsFilled = true;
  $("f-crate").innerHTML = plan.cRates.map((r) => `<option value="${r.label}">${r.label} · ${r.current} A · ${r.durationMin} mnt</option>`).join("");
  $("f-spacing").innerHTML = plan.cellSpacingMm.map((v) => `<option value="${v}">${v} mm</option>`).join("");
  $("f-fluid").innerHTML = plan.workingFluids.map((v) => `<option value="${v}">${v}</option>`).join("");
  $("f-rep").innerHTML = Array.from({ length: plan.repetitions }, (_, i) => `<option value="${i + 1}">R${i + 1}</option>`).join("");
}

function setFormError(msg) {
  setText("sessionFormError", msg);
}

export function initSession() {
  // Unduh workbook Excel per sesi (dibuat server dari berkas CSV sesi).
  $("sessionTable").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-xlsx]");
    if (!btn) return;
    const id = btn.dataset.xlsx;
    downloadExport(`/api/sessions/${encodeURIComponent(id)}/export.xlsx`, btn, { fallbackName: `${id}.xlsx`, label: `Excel ${id}` });
  });

  $("startBtn").addEventListener("click", async () => {
    setFormError("");
    const res = await startSession({
      cRate: $("f-crate").value,
      cellSpacingMm: $("f-spacing").value,
      workingFluid: $("f-fluid").value,
      repetition: $("f-rep").value,
      operator: $("f-operator").value || null,
      notes: $("f-notes").value || null
    });
    if (!res.ok) setFormError(res.error || "Gagal memulai sesi");
    else toast("Sesi dimulai");
  });

  $("stopBtn").addEventListener("click", async () => {
    if (!confirm("Hentikan sesi yang sedang berjalan?")) return;
    const res = await stopSession();
    if (!res.ok) setFormError(res.error || "Gagal menghentikan sesi");
    else toast("Sesi selesai & tersimpan");
  });

  $("validateBtn").addEventListener("click", async () => {
    const vRef = parseFloat($("v-vref").value);
    const iRef = parseFloat($("v-iref").value);
    const t = state.telemetry;
    const res = await recordValidation({
      vIna: t ? t.pack.voltage : null,
      iIna: t ? t.pack.current : null,
      vRef: Number.isFinite(vRef) ? vRef : undefined,
      iRef: Number.isFinite(iRef) ? iRef : undefined,
      note: $("v-note").value || null
    });
    if (!res.ok) { setFormError(res.error || "Gagal mencatat validasi"); return; }
    ["v-vref", "v-iref", "v-note"].forEach((id) => { $(id).value = ""; });
    toast("Validasi tersimpan");
  });

  $("refreshSessions").addEventListener("click", async () => {
    try {
      state.sessions = await (await fetch("/api/sessions")).json();
      lastSessionsKey = "";
      renderSessionsTable();
      toast("Riwayat dimuat ulang");
    } catch { toast("Gagal memuat riwayat"); }
  });
}

export function renderSession() {
  fillOptionSelects();
  const s = state.session;
  const active = Boolean(s?.active);
  const link = state.link;
  const t = state.telemetry;

  $("startBtn").disabled = active;
  $("stopBtn").disabled = !active;
  $("sessionForm")?.querySelectorAll("select,input").forEach((el) => { el.disabled = active; });
  $("recDot")?.classList.toggle("on", active);

  setText("sessionRunToken", active ? s.id : "Tidak ada");
  setText("sessionProfile", active
    ? `${s.metadata.cRate} · ${s.metadata.cellSpacingMm} mm · ${s.metadata.workingFluid} · R${s.metadata.repetition}${s.simulated ? " · simulasi" : ""}`
    : "");
  setText("sessionElapsedMetric", active ? `${duration(s.elapsedSec)} / ${duration(s.targetSec)}` : "--");
  setText("sessionPointMetric", String(active ? (s.points ?? 0) : 0));
  setText("sessionRateMetric", Number.isFinite(link?.rateHz) ? `${num(link.rateHz, 1)} Hz` : "--");
  setText("sessionSimulationState", link?.simulated == null ? "--" : (link.simulated ? "Simulasi" : "Hardware"));
  const pct = active && s.targetSec ? Math.min(100, (s.elapsedSec / s.targetSec) * 100) : 0;
  const bar = $("sessionProgress");
  if (bar) bar.style.width = `${pct}%`;
  setText("validationLive", `${num(t?.pack?.voltage, 3)} V · ${num(t?.pack?.current, 3)} A`);

  renderSummary();
  renderSessionsTable();
}

function renderSummary() {
  const sum = state.lastSummary;
  const card = $("summaryCard");
  if (!card) return;
  card.hidden = !sum;
  if (!sum) return;
  setText("summaryId", `${sum.sessionId}${sum.simulated ? " · simulasi" : ""}`);
  const items = [
    ["Durasi", duration(sum.durationSec)],
    ["Selesai", num(sum.completionPct, 1, "%")],
    ["Energi", `${num(sum.energy.ah, 3)} Ah · ${num(sum.energy.wh, 1)} Wh`],
    ["Arus rata-rata", `${num(sum.current.avg, 2)} A`],
    ["Tegangan", `${num(sum.voltage.packStart, 2)} → ${num(sum.voltage.packEnd, 2)} V`],
    ["ΔV maks", `${num(sum.voltage.deltaMax * 1000, 0)} mV`],
    ["Suhu maks", `${num(sum.temperature.max, 1)} °C`],
    ["Event · Trip", `${sum.eventCount} · ${sum.bms.tripCount}`]
  ];
  $("sessionSummary").innerHTML = items.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("");
}

function fileLink(kind, name, label) {
  return name ? `<a class="chip" href="/api/files/${kind}/${encodeURIComponent(name)}?excel=1" download title="CSV ${label.toLowerCase()} untuk Excel (UTF-16, dipisah tab). Berkas asli: tanpa ?excel=1">${label}</a>` : "";
}

/** Tombol Excel hanya bila berkas data sesi tercatat; CSV per berkas yang ada. */
function downloadCell(s) {
  if (!s.files?.data) return '<span class="muted">Tidak ada berkas</span>';
  return `<div class="dl-group">
    <button type="button" class="chip chip-primary" data-xlsx="${escapeHtml(s.id)}" title="Workbook: Ringkasan, Data, Event, Validasi"><span class="icon sm">table_view</span>Excel (.xlsx)</button>
    <span class="dl-label">CSV</span>${fileLink("data", s.files.data, "Data")}${fileLink("events", s.files.events, "Event")}${fileLink("validation", s.files.validation, "Validasi")}
  </div>`;
}

function renderSessionsTable() {
  const tbody = $("sessionTable");
  if (!tbody) return;
  const key = state.sessions.map((s) => s.id).join();
  if (key === lastSessionsKey && tbody.children.length) return; // hindari render ulang tiap sampel
  lastSessionsKey = key;
  if (!state.sessions.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">Belum ada sesi</td></tr>`;
    return;
  }
  tbody.innerHTML = state.sessions.slice().reverse().map((s) => `
    <tr>
      <td><b>${escapeHtml(s.id)}</b>${s.simulated ? ' <span class="badge neutral">Sim</span>' : ""}</td>
      <td>${escapeHtml(`${s.metadata.cRate} · ${s.metadata.cellSpacingMm} mm · ${s.metadata.workingFluid} · R${s.metadata.repetition}`)}</td>
      <td>${dateTime(s.startedAt)}</td>
      <td class="num">${duration(s.durationSec)}</td>
      <td class="num">${num(s.ah, 3)}</td>
      <td>${downloadCell(s)}</td>
    </tr>`).join("");
}
