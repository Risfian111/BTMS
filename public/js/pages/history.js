import { state } from "../store.js";
import { $, setText, toast, escapeHtml, configText, renderMetrics } from "../ui.js";
import { num, duration, fullDateTime } from "../format.js";
import { downloadExport } from "../download.js";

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
    <td class="num">${duration(s.durationSec)}</td><td class="num">${num(s.ah, 4)}</td><td>${downloads(s)}</td>
    </tr>`).join("") || '<tr><td class="empty" colspan="6">Tidak ada sesi yang cocok</td></tr>';
}

function table(header, data) {
  const row = (cells, tag) => "<tr>" + cells.map(v => "<" + tag + ">" + escapeHtml(v ?? "--") + "</" + tag + ">").join("") + "</tr>";
  return data.length ? '<table class="table"><thead>' + row(header, "th") + "</thead><tbody>" +
    data.map(cells => row(cells, "td")).join("") + "</tbody></table>" : '<p class="inset">Tidak ada catatan di SQLite</p>';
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
    ["ID eksperimen", m.experimentId], ["Operator", m.operator], ["Mulai WIB", fullDateTime(s.startedAt)],
    ["Selesai WIB", fullDateTime(s.stoppedAt)], ["Penghentian", s.stopReason], ["Versi pemrosesan", m.processingVersion],
    ["Firmware", m.firmwareVersion], ["Kalibrasi", m.calibrationVersion],
    ["Status konfigurasi", m.calibrationVerified == null ? null : m.calibrationVerified ? "VERIFIED" : "UNVERIFIED"],
    ["Kapasitas efektif", num(m.effectiveCapacityAh, 2, " Ah")], ["Resistansi total", num(m.equivalentOhm, 3, " Ω")],
    ["Lingkungan", num(m.ambientTemperatureC, 1, " °C")], ["Pendinginan", m.cooling],
    ["Muatan", num(s.ah, 4, " Ah")], ["Energi", num(s.wh, 3, " Wh")], ["Catatan", m.notes || "—"]
  ]);
  setText("detailEvents", "Memuat…");
  showQuality(0);
  card.scrollIntoView({ block: "start" });
  try {
    const data = await read("/api/database/sessions/" + encodeURIComponent(id));
    if (detailId !== id) return;
    $("detailEvents").innerHTML = table(["Jenis", "Parameter", "Sumber", "Mulai", "Selesai", "Diakui", "Catatan"],
      data.events.map(e => [e.type, e.parameter, e.source, fullDateTime(e.tStart), fullDateTime(e.tEnd), e.acknowledged ? "Ya" : "Tidak", e.note]));
  } catch {
    if (detailId === id) setText("detailEvents", "Riwayat kejadian tidak tersedia. Periksa CSV kejadian.");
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
    $("detailQuality").innerHTML = table(["Waktu", "Urutan", "Kualitas", "Status", "Mask TT", "Mask VT", "Peringatan"],
      result.rows.map(r => [fullDateTime(r.receivedAt), r.seq, r.quality, r.status, r.validity?.valid_temperature_mask,
        r.validity?.valid_cell_voltage_mask, r.warnings.map(w => w.message || w.code).join(" · ")]));
    setText("qualityRange", result.total ? `${start+1}–${start+result.rows.length} dari ${result.total}` : "0 sampel");
    $("qualityPrev").disabled = !start;
    $("qualityNext").disabled = start + limit >= result.total;
  } catch {
    if (detailId === id) setText("detailQuality", "Riwayat kualitas tidak dapat dibaca.");
  }
}
