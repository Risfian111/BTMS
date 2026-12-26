import { state } from "../store.js";
import { $, setText, toast, escapeHtml, configText, renderMetrics } from "../ui.js";
import { num, duration, fullDateTime } from "../format.js";
import { downloadExport } from "../download.js";
import { eventName, eventTarget, eventType, eventNote } from "../events.js";

let rendered = null;
let detailId = null;
let offset = 0;
const limit = 20;

async function read(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
}

export async function refreshSessions() {
  try {
    state.sessions = await read("/api/sessions");
    renderHistory();
  } catch { toast("Tidak dapat membaca indeks sesi"); }
}

export function initHistory() {
  $("refreshSessions").addEventListener("click", refreshSessions);
  $("sessionFilters").addEventListener("change", showRows);
  $("sessionFilters").addEventListener("reset", () => queueMicrotask(showRows));
  $("sessionTable").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const { detail, xlsx } = button.dataset;
    if (detail) openDetail(detail);
    if (xlsx) downloadExport("/api/sessions/" + encodeURIComponent(xlsx) + "/export.xlsx", button,
      { fallbackName: xlsx + ".xlsx", label: "Excel " + xlsx });
  });
  $("closeDetail").addEventListener("click", () => { detailId = null; $("sessionDetail").hidden = true; });
  $("qualityPrev").addEventListener("click", () => showQuality(Math.max(0, offset-limit)));
  $("qualityNext").addEventListener("click", () => showQuality(offset+limit));
}

export function renderHistory() {
  if (state.sessions === rendered) return;
  rendered = state.sessions;
  for (const select of $("sessionFilters").querySelectorAll("select")) {
    const current = select.value;
    const values = new Set(rendered.map(s => s.metadata?.[select.name]).filter(v => v != null).map(String));
    select.replaceChildren(new Option("Semua", ""));
    for (const v of [...values].sort((a,b) => a.localeCompare(b, "id", { numeric:true }))) select.add(new Option(v, v));
    if (values.has(current)) select.value = current;
  }
  showRows();
}

function downloads(s) {
  if (!s.files?.data) return "—";
  const file = (kind, label) => s.files[kind]
    ? `<a class="chip" href="/api/files/${kind}/${encodeURIComponent(s.files[kind])}" download>${label}</a>` : "";
  return `<div class="dl-group"><button class="chip chip-primary" data-xlsx="${escapeHtml(s.id)}">Excel</button>
    ${file("data", "CSV asli")}${file("events", "Kejadian")}${file("validation", "Validasi")}
    <a class="chip" href="/api/files/data/${encodeURIComponent(s.files.data)}?excel=1" download>CSV Excel</a></div>`;
}

function showRows() {
  const { date, ...filters } = Object.fromEntries(new FormData($("sessionFilters")));
  const shows = state.sessions.filter(s => {
    const ms = Date.parse(s.startedAt);
    const day = Number.isFinite(ms) ? new Date(ms + 7 * 3600000).toISOString().slice(0, 10) : null;
    return (!date || day === date) && Object.entries(filters).every(([key, v]) => !v || v === String(s.metadata?.[key]));
  });
  $("sessionTable").innerHTML = shows.reverse().map(s => `<tr>
    <td><button type="button" class="btn sm" data-detail="${escapeHtml(s.id)}">Detail ${escapeHtml(s.id)}</button>
      ${s.simulated ? '<span class="badge neutral">Sim</span>' : ""}
      ${s.stopReason === "ABORTED" || s.storageErrors?.length ? '<span class="badge warn">Periksa</span>' : ""}</td>
    <td>${escapeHtml(configText(s.metadata))}</td><td>${fullDateTime(s.startedAt)}</td>
    <td class="num">${duration(s.durationSec)}</td><td class="num">${num(s.ah, 4)}</td>
    <td class="num">${s.tripCount ?? "--"}</td><td>${downloads(s)}</td>
    </tr>`).join("") || '<tr><td class="empty" colspan="7">Tidak ada sesi yang cocok</td></tr>';
}

/** Tabel sederhana. Kolom berawalan "#" berisi angka, kolom terakhir "~" berisi kalimat panjang. */
function table(header, data, empty = "Tidak ada catatan di SQLite") {
  if (!data.length) return `<p class="inset muted">${empty}</p>`;
  const kinds = header.map(h => h[0] === "#" ? "num" : h[0] === "~" ? "wrap" : "");
  const row = (cells, tag) => "<tr>" + cells.map((v, k) =>
    `<${tag}${kinds[k] ? ` class="${kinds[k]}"` : ""}>${escapeHtml(v ?? "--")}</${tag}>`).join("") + "</tr>";
  return `<table class="table"><thead>${row(header.map(h => h.replace(/^[#~]/, "")), "th")}</thead><tbody>${
    data.map(cells => row(cells, "td")).join("")}</tbody></table>`;
}

const LEGACY = "Direkam versi lama, tidak memiliki ringkasan ini.";
/** Isian operator yang dikosongkan berbeda dengan data yang tidak dikirim perangkat. */
const filled = (v) => (v == null || v === "" || v === "--" || v === "UNKNOWN" ? "tidak diisi" : v);
/** Catatan satu sampel tanpa pengulangan dan tanpa titik ganda. */
const sentences = (list) => [...new Set(list.map((w) => String(w.message || w.code).replace(/\.$/, "")))].join(". ");

/** Ringkasan per kanal arus dan per sensor dari summary yang tersimpan di SQLite. */
function showSummary(sum) {
  const { current: c = {}, integration: e, sensors = [] } = sum ?? {};
  $("detailCurrent").innerHTML = table(
    ["Kanal", "#Rata-rata (A)", "#Simpangan baku", "#Min", "#Maks", "#Valid", "#Tidak valid", "#Muatan (Ah)", "#Energi (Wh)"],
    [["INA226 mentah", c.inaRaw, e?.raw], ["INA226 EST", c.inaEst, e?.compensated], ["JK BMS", c.bms, e?.bms]]
      .filter(([, stat]) => stat && typeof stat === "object")
      .map(([name, s, q]) => [name, num(s.avg, 3), num(s.std, 3), num(s.min, 3), num(s.max, 3), s.valid, s.invalid,
        num(q?.ahDischarge, 4), num(q?.whDischarge, 3)]), LEGACY);
  $("detailSensors").innerHTML = table(
    ["Sel", "#Suhu rata-rata (°C)", "#Min", "#Maks", "#Kenaikan", "#Suhu valid", "#Tidak valid", "#Lonjakan", "#Tegangan min (V)", "#Tegangan maks (V)"],
    sensors.map(({ index, temperature: t, voltage: v }) => [String(index), num(t.avg, 2), num(t.min, 2), num(t.max, 2), num(t.rise, 2),
      t.valid, t.invalid, t.spikes, num(v.min, 3), num(v.max, 3)]), LEGACY);
}

async function openDetail(id) {
  detailId = id;
  const s = state.sessions.find(item => item.id === id);
  if (!s) return;
  const m = s.metadata || {};
  const card = $("sessionDetail");
  card.hidden = false;
  setText("detailHeading", "Sesi " + id + " · " + configText(m));
  renderMetrics("detailMeta", [
    ["ID eksperimen", filled(m.experimentId)], ["Operator", filled(m.operator)], ["Mulai WIB", fullDateTime(s.startedAt)],
    ["Selesai WIB", fullDateTime(s.stoppedAt)], ["Penghentian", s.stopReason], ["Versi pemrosesan", m.processingVersion],
    ["Firmware", m.firmwareVersion], ["Kalibrasi", m.calibrationVersion,
      m.calibrationVerified == null ? "" : m.calibrationVerified ? "VERIFIED" : "UNVERIFIED"],
    ["Kapasitas efektif", num(m.effectiveCapacityAh, 2, " Ah")], ["Resistansi total", num(m.equivalentOhm, 3, " Ω")],
    ["Suhu lingkungan", filled(num(m.ambientTemperatureC, 1, " °C"))], ["Pendinginan", filled(m.cooling)],
    ["Muatan", num(s.ah, 4, " Ah")], ["Energi", num(s.wh, 3, " Wh")], ["Catatan", filled(m.notes)]
  ]);
  const parts = ["detailCurrent", "detailSensors", "detailEvents", "detailRejects"];
  for (const part of parts) $(part).innerHTML = '<p class="inset muted">Memuat…</p>';
  showQuality(0);
  card.scrollIntoView({ block: "start" });
  try {
    const [data, rejects] = await Promise.all([read("/api/database/sessions/" + encodeURIComponent(id)),
      read("/api/database/rejects?limit=1&session=" + encodeURIComponent(id))]);
    if (detailId !== id) return;
    showSummary(data.summary);
    $("detailEvents").innerHTML = table(["Jenis", "Kejadian", "Mulai", "Selesai", "Diketahui", "~Keterangan"],
      data.events.map(e => [eventType(e)[0], [eventName(e), eventTarget(e)].filter(Boolean).join(" · "), fullDateTime(e.tStart),
        e.tEnd ? fullDateTime(e.tEnd) : "belum ditutup", e.acknowledged ? "Ya" : "Tidak", eventNote(e) || "—"]), "Tidak ada kejadian");
    $("detailRejects").innerHTML = table(["Kode", "~Arti", "#Jumlah"],
      rejects.counts.map(r => [r.code, r.description ?? "—", r.count]), "Tidak ada payload yang ditolak");
  } catch {
    if (detailId !== id) return;
    for (const part of parts) $(part).innerHTML = '<p class="inset muted">Sesi ini tidak ada di SQLite. Gunakan berkas CSV.</p>';
  }
}

async function showQuality(start) {
  const id = detailId;
  offset = start;
  $("qualityPrev").disabled = $("qualityNext").disabled = true;
  setText("qualityRange", "");
  setText("detailQuality", "Memuat…");
  try {
    const result = await read(`/api/sessions/${encodeURIComponent(id)}/quality?offset=${start}&limit=${limit}`);
    if (detailId !== id || offset !== start) return;
    const valid = mask => mask == null ? "--" : [1, 2, 3, 4, 5, 6].filter(k => mask >> (k - 1) & 1).join(" ") || "tidak ada";
    $("detailQuality").innerHTML = table(["Waktu", "#Urutan", "Kualitas", "Status", "Suhu valid", "Tegangan valid", "~Catatan"],
      result.rows.map(r => [fullDateTime(r.receivedAt), r.seq, r.quality, r.status, valid(r.validity?.valid_temperature_mask),
        valid(r.validity?.valid_cell_voltage_mask), sentences(r.warnings) || "—"]), "Tidak ada sampel di SQLite");
    setText("qualityRange", result.total ? `${start+1}–${start+result.rows.length} dari ${result.total}` : "0 sampel");
    $("qualityPrev").disabled = !start;
    $("qualityNext").disabled = start + limit >= result.total;
  } catch {
    if (detailId === id) setText("detailQuality", "Riwayat kualitas tidak dapat dibaca.");
  }
}
