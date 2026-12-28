// Pengolahan ulang data historis dari rincian sesi. Server hanya membaca data
// asli dan selalu membuat paket hasil baru berstatus REPROCESSED.

import { $, setText, escapeHtml, toast } from "../ui.js";
import { num, count, fullDateTime } from "../format.js";

const POLARITY = { discharge_positive: "Positif", discharge_negative: "Negatif" };
let shownId = null;
let busy = false;

const field = (name) => $("reprocessForm").elements[name];
/** Sesi dari versi 1.x tidak mencatat versi pemrosesan. */
export const isLegacy = (session) => !session?.metadata?.processingVersion;

function syncForm() {
  const mode = field("compensation").value;
  for (const label of $("reprocessForm").querySelectorAll("[data-for]")) label.hidden = !label.dataset.for.split(" ").includes(mode);
  $("reprocessBtn").disabled = busy;
}

export function initReprocess() {
  $("reprocessForm").addEventListener("change", syncForm);
  $("reprocessBtn").addEventListener("click", submit);
  $("legacyJump").addEventListener("click", () => $("reprocessPanel").scrollIntoView({ block: "start" }));
}

export async function showReprocess(session) {
  shownId = session.id;
  $("reprocessForm").reset();
  setText("reprocessError", "");
  $("legacyNotice").hidden = !isLegacy(session) || session.simulated === true;
  syncForm();
  await load();
}

async function load() {
  const id = shownId;
  $("reprocessResults").innerHTML = "";
  try {
    const res = await fetch("/api/reprocess?session=" + encodeURIComponent(id));
    const { results } = await res.json();
    if (shownId === id) render(results);
  } catch {
    if (shownId === id) setText("reprocessResults", "Daftar hasil tidak dapat dibaca.");
  }
}

async function submit() {
  const form = $("reprocessForm");
  const input = Object.fromEntries([...new FormData(form)].filter(([, v]) => v !== ""));
  for (const label of form.querySelectorAll("[data-for][hidden]")) delete input[label.querySelector("input").name];
  setText("reprocessError", "");
  if (!input.inaPolarity) {
    setText("reprocessError", "Pilih polaritas INA226 saat pengujian itu.");
    return field("inaPolarity").focus();
  }
  const id = shownId;
  busy = true;
  syncForm();
  setText("reprocessState", "Mengolah. Sesi panjang memerlukan beberapa detik.");
  try {
    const res = await fetch("/api/reprocess", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...input, sessionId: id })
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    toast(`Sesi ${id} selesai diolah ulang`);
    if (shownId === id) await load();
  } catch (err) {
    if (shownId === id) setText("reprocessError", err.message);
  } finally {
    busy = false;
    setText("reprocessState", "");
    syncForm();
  }
}

/** Hasil lama hanya ditampilkan sebagai pembanding, tidak pernah diperbarui. */
function previousText(p) {
  if (!p) return "";
  const parts = [`${num(p.ah, 4)} Ah`];
  if (p.eventCount != null) parts.push(`${p.eventCount} kejadian`);
  if (p.tripCount != null) parts.push(`${p.tripCount} trip`);
  return `<p class="hint">Hasil versi lama: ${escapeHtml(parts.join(", "))}. Catatan itu tidak diubah.</p>`;
}

function render(results) {
  if (!results.length) {
    $("reprocessResults").innerHTML = '<p class="muted">Belum ada hasil pengolahan ulang untuk sesi ini.</p>';
    return;
  }
  const link = (r, name, label, primary) => `<a class="chip${primary ? " chip-primary" : ""}" download
    href="/api/reprocess/${encodeURIComponent(r.id)}/${encodeURIComponent(name)}">${label}</a>`;
  const rows = results.map((r) => {
    const { ina226Raw: raw, ina226Est: est, jkBms: jk, samples, polarityMismatchSamples: wrong } = r.results;
    const p = r.parameters;
    return `<tr>
      <td>${fullDateTime(r.createdAt)}<small class="muted">${escapeHtml(r.source.description)}</small></td>
      <td>${POLARITY[p.inaPolarity]}${wrong ? ` <span class="badge warn">berlawanan ${count(wrong)}/${count(samples)}</span>` : ""}</td>
      <td>${escapeHtml(p.compensation === "none" ? "Tidak diterapkan" : p.calibrationVersion + " · UNVERIFIED")}</td>
      <td class="num">${num(raw?.ahDischarge, 4)}</td><td class="num">${num(est?.ahDischarge, 4)}</td><td class="num">${num(jk?.ahDischarge, 4)}</td>
      <td class="num">${num((est ?? raw)?.whDischarge, 3)}</td><td class="num">${num((est ?? raw)?.coveragePct, 1)}</td>
      <td class="num">${r.results.events}</td>
      <td><div class="dl-group">${link(r, r.files.workbook, "Excel", true)}${link(r, r.files.csv, "CSV")}${link(r, r.files.events, "Kejadian")}${link(r, "manifest.json", "Manifest")}</div></td></tr>`;
  }).join("");
  const notes = results[0].uncertainties.map((text) => `<li>${escapeHtml(text)}</li>`).join("");
  $("reprocessResults").innerHTML = `<div class="table-scroll"><table class="table"><thead><tr><th>Diolah WIB</th><th>INA226 saat discharge</th>
    <th>Kompensasi</th><th class="num">INA226 mentah (Ah)</th><th class="num">INA226 EST (Ah)</th><th class="num">JK BMS (Ah)</th>
    <th class="num">Energi INA226 (Wh)</th><th class="num">Cakupan (%)</th><th class="num">Kejadian</th><th>Unduh</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${previousText(results[0].previous)}
    <details class="notes"><summary>Ketidakpastian hasil terbaru (${results[0].uncertainties.length})</summary><ul>${notes}</ul></details>`;
}
