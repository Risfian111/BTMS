// Halaman Database: ringkasan isi SQLite, grafik riwayat teragregasi,
// dan tabel sampel berhalaman dengan panel detail per baris.

import { num, count, shortDate, fullDateTime, dayMonth } from "../format.js";
import { makeChart, lineDataset, seriesColor, hourTick, timeTick } from "../charts/factory.js";
import { $, setText, bindSeg, toast, escapeHtml, METHODS, DIRECTIONS, TEMP_STATUS } from "../ui.js";
import { downloadExport } from "../download.js";

const METRICS = {
  v: { label: "Tegangan", unit: "V", slot: 0, digits: 3, scale: 1 },
  i: { label: "Arus", unit: "A", slot: 2, digits: 3, scale: 1 },
  p: { label: "Daya", unit: "W", slot: 1, digits: 1, scale: 1 },
  dv: { label: "ΔV", unit: "mV", slot: 3, digits: 0, scale: 1000 }
};

const view = { device: "", session: "", from: "", to: "", metric: "v", range: 3600, offset: 0, limit: 25, total: 0 };
let chart = null;
let history = [];
let rows = [];
let loaded = false;

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

function fmtBytes(b) {
  if (!Number.isFinite(b)) return "--";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function fmtSpan(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "--";
  const h = ms / 3600000;
  if (ms < 60000) return `${Math.round(ms / 1000)} dtk`;
  return h >= 48 ? `${(h / 24).toFixed(1)} hari` : h >= 1 ? `${h.toFixed(1)} jam` : `${Math.round(ms / 60000)} mnt`;
}

const fullTime = fullDateTime;

export function initDatabase() {
  bindSeg($("dbMetricSeg"), ({ metric }) => { view.metric = metric; drawHistory(); });
  bindSeg($("dbRangeSeg"), ({ range }) => { view.range = Number(range); loadHistory(); });
  $("dbDevice").addEventListener("change", (e) => { view.device = e.target.value; view.offset = 0; loadHistory(); loadRows(); });
  // Filter tabel: sesi dan rentang tanggal (tidak memengaruhi grafik riwayat).
  const onFilter = () => {
    view.session = $("dbSession").value;
    view.from = $("dbFrom").value;
    view.to = $("dbTo").value;
    view.offset = 0;
    $("dbClearFilter").hidden = !(view.session || view.from || view.to);
    loadRows();
  };
  ["dbSession", "dbFrom", "dbTo"].forEach((id) => $(id).addEventListener("change", onFilter));
  $("dbClearFilter").addEventListener("click", () => {
    $("dbSession").value = ""; $("dbFrom").value = ""; $("dbTo").value = "";
    onFilter();
  });
  $("dbPageSize").addEventListener("change", (e) => { view.limit = Number(e.target.value); view.offset = 0; loadRows(); });
  $("dbPrev").addEventListener("click", () => { view.offset = Math.max(0, view.offset - view.limit); loadRows(); });
  $("dbNext").addEventListener("click", () => { view.offset += view.limit; loadRows(); });
  $("dbRefresh").addEventListener("click", () => { refreshDatabase(); toast("Database dimuat ulang"); });
  $("dbExport").addEventListener("click", (e) => exportData("csv", e.currentTarget));
  $("dbExportXlsx").addEventListener("click", (e) => exportData("xlsx", e.currentTarget));
  $("dbTable").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-i]");
    if (tr) openDrawer(rows[Number(tr.dataset.i)]);
  });
  $("drawerClose").addEventListener("click", closeDrawer);
  $("drawer").addEventListener("click", (e) => { if (e.target.id === "drawer") closeDrawer(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
}

/** Dipanggil saat halaman Database dibuka. Muat sekali, lalu hanya lewat tombol refresh. */
export function showDatabase() {
  if (!loaded) { loaded = true; refreshDatabase(); }
  else chart?.resize();
}

async function refreshDatabase() {
  await loadOverview();
  await Promise.all([loadHistory(), loadRows(), loadRejects()]);
}

/** Payload yang diterima broker tetapi tidak dipakai, dikelompokkan menurut alasannya. */
async function loadRejects() {
  let counts = null;
  try { counts = (await getJson("/api/database/rejects?limit=1")).counts; } catch { /* ditulis di bawah */ }
  const total = counts?.reduce((sum, r) => sum + r.count, 0);
  setText("dbRejectNote", counts ? `${count(total)} tercatat` : "tidak dapat dibaca");
  $("dbRejects").innerHTML = (counts ?? []).map((r) => `<tr><td><b>${escapeHtml(r.code)}</b></td>
    <td class="wrap">${escapeHtml(r.description ?? "—")}</td><td class="num">${count(r.count)}</td></tr>`).join("") ||
    '<tr><td colspan="3" class="empty">Tidak ada payload yang ditolak</td></tr>';
}

async function loadOverview() {
  try {
    const o = await getJson("/api/database/overview");
    setText("dbCount", count(Number(o.count || 0)));
    setText("dbDevices", String(o.devices.length));
    const span = Date.parse(o.last) - Date.parse(o.first);
    setText("dbSpan", fmtSpan(span));
    setText("dbSpanDates", o.first ? `${shortDate(o.first)} – ${shortDate(o.last)}` : "");
    setText("dbSize", fmtBytes(o.sizeBytes));
    const low = Number.isFinite(o.freeBytes) && o.freeBytes < 5 * 1024 ** 3;
    setText("dbFree", Number.isFinite(o.freeBytes) ? `sisa disk ${fmtBytes(o.freeBytes)}${low ? ", hampir penuh" : ""}` : "");
    $("dbFree").classList.toggle("invalid", low);
    const select = $("dbDevice");
    const current = view.device;
    select.innerHTML = `<option value="">Semua perangkat</option>` + o.devices.map((d) =>
      `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.deviceId)} (${count(d.count)})</option>`).join("");
    // Default ke perangkat dengan data terbaru agar grafik langsung bermakna.
    view.device = current || o.devices[0]?.deviceId || "";
    select.value = view.device;

    // Sesi yang punya sampel di database, plus sesi tercatat di test_sessions.
    const ids = new Map();
    (o.telemetrySessions || []).forEach((t) => ids.set(t.sessionId, t.count));
    (o.sessions || []).forEach((t) => { if (!ids.has(t.sessionId)) ids.set(t.sessionId, 0); });
    const sessionSelect = $("dbSession");
    sessionSelect.innerHTML = `<option value="">Semua sesi</option>` + [...ids].map(([id, n]) =>
      `<option value="${escapeHtml(id)}">${escapeHtml(id)}${n ? ` (${count(n)})` : ""}</option>`).join("");
    sessionSelect.value = view.session;
    sessionSelect.disabled = ids.size === 0;
    sessionSelect.title = ids.size ? "Filter sesi" : "Belum ada sampel yang terikat sesi";
  } catch (err) {
    toast(`Gagal memuat database (${err.message})`);
  }
}

async function loadHistory() {
  const q = new URLSearchParams({ range: view.range });
  if (view.device) q.set("device", view.device);
  let legacy = 0;
  try {
    const result = await getJson(`/api/database/history?${q}`);
    history = result.points;
    legacy = result.legacySamples ?? 0;
  } catch { history = []; }
  setText("dbLegacyNote", legacy ? `${count(legacy)} sampel pada rentang ini direkam versi lama. Arus dan dayanya memakai tanda asli INA226 tanpa kompensasi.` : "");
  drawHistory();
}

function drawHistory() {
  const m = METRICS[view.metric];
  // Format label sumbu waktu mengikuti lebar data yang benar-benar ada,
  // bukan tombol rentang: 2 menit data dalam rentang "1j" tetap berlabel detik.
  const first = history[0]?.x;
  const last = history.at(-1)?.x;
  const spanMs = Number.isFinite(first) ? last - first : 0;
  const tick = spanMs <= 10 * 60000 ? timeTick : spanMs <= 2 * 86400000 ? hourTick : dayMonth;
  setText("dbHistSpan", spanMs > 0 ? `${fmtSpan(spanMs)} data · ${history.length} titik` : "");

  chart?.destroy();
  chart = makeChart($("dbChart"), [lineDataset(m.label, seriesColor(m.slot), { colorSlot: m.slot, decimals: m.digits })], {
    yTitle: m.unit,
    unit: m.unit,
    options: {
      scales: {
        x: {
          min: first,
          max: last,
          ticks: { callback: tick, maxTicksLimit: 7 }
        }
      },
      plugins: { tooltip: { callbacks: { title: (items) => fullTime(items[0].parsed.x) } } }
    }
  });
  // Celah waktu (data tidak kontinu) dibiarkan putus, bukan ditarik garis.
  const pts = [];
  history.forEach((p, idx) => {
    const prev = history[idx - 1];
    if (prev && p.x - prev.x > (history[1]?.x - history[0]?.x || 0) * 5) pts.push({ x: (p.x + prev.x) / 2, y: null });
    pts.push({ x: p.x, y: Number.isFinite(p[view.metric]) ? p[view.metric] * m.scale : null });
  });
  chart.data.datasets[0].data = pts;
  chart.data.datasets[0].spanGaps = false;
  chart.update("none");
  $("dbChartEmpty").hidden = pts.some((p) => p.y !== null);
}

async function loadRows() {
  const tbody = $("dbTable");
  tbody.style.opacity = ".5";
  try {
    const res = await getJson(rowsUrl(view.offset, view.limit));
    rows = res.rows;
    view.total = res.total;
  } catch { rows = []; view.total = 0; }
  tbody.style.opacity = "";
  renderRows();
}

function rowsUrl(offset, limit) {
  const q = new URLSearchParams({ limit, offset });
  if (view.device) q.set("device", view.device);
  if (view.session) q.set("session", view.session);
  // datetime-local tanpa zona -> diubah ke ISO berdasarkan zona waktu browser.
  if (view.from) q.set("from", new Date(view.from).toISOString());
  if (view.to) q.set("to", new Date(view.to).toISOString());
  return `/api/database/rows?${q}`;
}

function renderRows() {
  const tbody = $("dbTable");
  setText("dbTotal", `· ${count(view.total)}`);
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty">Tidak ada sampel</td></tr>`;
  } else {
    tbody.innerHTML = rows.map((r, i) => {
      const t = r.telemetry;
      return `<tr data-i="${i}">
        <td class="muted">${r.id}</td>
        <td>${fullTime(r.receivedAt)}</td>
        <td><span class="badge neutral">${escapeHtml(r.deviceId ?? "-")}</span></td>
        <td class="num">${num(t.pack?.voltage, 3)}</td>
        <td class="num">${num(t.pack?.current, 3)}</td>
        <td>${METHODS[t.current?.method] ?? '<span class="muted">versi lama</span>'}</td>
        <td class="num">${num(t.pack?.power, 1)}</td>
        <td class="num">${num(Number.isFinite(t.voltage?.delta) ? t.voltage.delta * 1000 : null, 0)}</td>
        <td><div class="cells-inline">${(t.cells || []).map((c) => `<span>${num(c.voltage, 3)}</span>`).join("")}</div></td>
      </tr>`;
    }).join("");
  }
  const from = view.total ? view.offset + 1 : 0;
  const to = Math.min(view.offset + view.limit, view.total);
  setText("dbPageInfo", `${count(from)}–${count(to)} dari ${count(view.total)}`);
  $("dbPrev").disabled = view.offset === 0;
  $("dbNext").disabled = to >= view.total;
}

const list = (pairs) => `<div class="kv">${pairs.map(([k, v]) => `<span>${escapeHtml(k)}</span><b>${escapeHtml(v ?? "--")}</b>`).join("")}</div>`;

/** Rincian satu sampel. Baris versi lama tidak memiliki kanal arus terpisah. */
function openDrawer(r) {
  if (!r) return;
  const t = r.telemetry;
  const { pack: p = {}, current: i, energy: e, status = {} } = t;
  setText("drawerTitle", `Sampel #${r.id}`);
  const cal = i?.calibration;
  const sections = [
    ["", [["Waktu", fullTime(r.receivedAt)], ["Perangkat", r.deviceId], ["Nomor urut", r.sequence], ["Sesi", r.sessionId],
      ["Firmware", t.firmwareVersion ?? "UNKNOWN"], ["Kualitas", t.quality ?? "UNKNOWN"]]],
    ["Pack", [["Tegangan INA226", num(p.voltageIna ?? (p.voltageSource === "cell_sum" ? null : p.voltage), 3, " V")],
      ["Tegangan JK BMS", num(p.cellSumBms, 3, " V")], ["Daya", num(p.power, 2, " W")],
      ["ΔV antar sel", num(Number.isFinite(t.voltage?.delta) ? t.voltage.delta * 1000 : null, 0, " mV")],
      ["SoC", num(p.socIndicative, 0, " %")]]],
    ["Arus", i?.method ? [["Kanal utama", METHODS[i.method] ?? i.method], ["Arah", DIRECTIONS[i.direction] ?? "UNKNOWN"],
      ["INA226 mentah, tanda asli", num(i.raw, 4, " A")], ["INA226 EST, tanda asli", num(i.compensated, 4, " A")],
      ["JK BMS, tanda asli", num(i.signedBms, 3, " A")], ["Tegangan shunt", num(p.shuntVoltageMv, 3, " mV")],
      ["Deviasi EST terhadap JK", Number.isFinite(i.deviationPct) ? num(i.deviationPct, 2, "%") : "N/A"],
      ["Kalibrasi", cal ? `${cal.version} · ${cal.status}` : "UNKNOWN"]]
      : [["Arus mentah, tanda asli", num(p.current, 3, " A")], ["Kanal lain", "tidak direkam versi lama"]]],
    ["Muatan dan energi sesi", e?.quality ? [["Muatan", num(p.ahSession, 4, " Ah")], ["Energi", num(p.whSession, 3, " Wh")],
      ["Cakupan", num(e.quality.coveragePct, 1, "%")]] : null],
    ["Sel", (t.cells || []).map((c) => [`Sel ${c.index}`, `${num(c.voltage, 3)} V · ${Number.isFinite(c.temperature) ? num(c.temperature, 2, " °C")
      : `suhu ${(TEMP_STATUS[c.temperatureStatus]?.label ?? "tidak valid").toLowerCase()}`}`])],
    ["Status", [["Proteksi", status.state ?? status.overall ?? "UNKNOWN"],
      ["Alarm JK BMS", Number.isInteger(t.alarmBits) ? `0x${(t.alarmBits >>> 0).toString(16).toUpperCase().padStart(8, "0")}` : "tidak tersedia"]]]
  ];
  const notes = (t.warnings || []).map((w) => `<li>${escapeHtml(w.message ?? w.code)}</li>`).join("");
  $("drawerBody").innerHTML = sections.filter(([, pairs]) => pairs)
    .map(([title, pairs]) => (title ? `<h4>${title}</h4>` : "") + list(pairs)).join("") +
    (notes ? `<h4>Catatan mutu</h4><ul class="note-list">${notes}</ul>` : "");
  $("drawer").hidden = false;
}

function closeDrawer() {
  $("drawer").hidden = true;
}

/** URL ekspor server dengan filter tabel yang sama persis (tanpa paginasi). */
function exportUrl(format) {
  const q = new URL(rowsUrl(0, 1), location.origin).searchParams;
  q.delete("limit");
  q.delete("offset");
  q.set("format", format);
  return `/api/database/export?${q}`;
}

// Jumlah & keberadaan data diputuskan server (bukan view.total, yang bisa 0
// karena tabel gagal dimuat); filter kosong dijawab 404 "Tidak ada sampel".
async function exportData(format, button) {
  await downloadExport(exportUrl(format), button, {
    fallbackName: `btms_database.${format}`,
    label: format === "xlsx" ? "Excel" : "CSV"
  });
}
