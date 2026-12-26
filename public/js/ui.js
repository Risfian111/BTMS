// Helper DOM kecil yang dipakai semua halaman.

export const $ = (id) => document.getElementById(id);

export function setText(id, value) {
  const el = $(id);
  if (el && el.textContent !== value) el.textContent = value;
}

/** Tombol segmen (.seg): menandai tombol aktif dan memanggil onChange(dataset). */
export function bindSeg(seg, onChange) {
  if (!seg) return;
  seg.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn || !seg.contains(btn)) return;
    seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === btn));
    onChange(btn.dataset);
  });
}

let toastTimer = null;
export function toast(message) {
  const el = $("toast");
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

/** Status proteksi -> kelas visual (good / warn / crit / trip). */
export function levelClass(state) {
  switch (state) {
    case "BMS_TRIP": return "trip";
    case "ALARM": return "crit";
    case "WARNING": return "warn";
    case "NORMAL": return "good";
    default: return "neutral";
  }
}

export function levelLabel(state) {
  switch (state) {
    case "BMS_TRIP": return "BMS Trip";
    case "ALARM": return "Alarm";
    case "WARNING": return "Perhatian";
    case "NORMAL": return "Normal";
    default: return "Menunggu";
  }
}

/**
 * Label status keseluruhan. BMS TRIP hasil inferensi arus selalu diberi
 * keterangan "perkiraan" agar tidak dibaca sebagai laporan langsung BMS.
 */
export function overallLabel(status) {
  const exact = {
    BMS_TRIP_CONFIRMED: "Trip JK terkonfirmasi", BMS_TRIP_INFERRED: "Trip JK (perkiraan)",
    SENSOR_FAULT: "Gangguan sensor", BMS_OFFLINE: "JK BMS offline", CAN_OFFLINE: "CAN offline",
    MQTT_OFFLINE: "MQTT offline", DATA_STALE: "Data basi", UNKNOWN: "UNKNOWN"
  }[status?.state];
  if (exact) return exact;
  if (status?.overall === "BMS_TRIP" && status.tripSource !== "jkbms") return "BMS Trip (perkiraan)";
  return levelLabel(status?.overall);
}

/**
 * Tampilan satu parameter proteksi. Parameter tanpa data valid tidak boleh
 * tampak NORMAL; ALARM yang masih aktif tetap ditampilkan sebagai ALARM.
 */
export function paramView(info) {
  const noData = !info || info.hasData === false || info.actual == null;
  if (noData && info?.state !== "ALARM") return { cls: "neutral", label: "Tanpa data", noData: true };
  return { cls: levelClass(info?.state || "NORMAL"), label: levelLabel(info?.state || "NORMAL"), noData };
}

/**
 * Status sistem untuk badge/hero. NORMAL dengan parameter tanpa data
 * ditampilkan sebagai "Data tidak lengkap", bukan hijau.
 */
export function systemView(status) {
  if (status?.state === "UNKNOWN") return { cls: "neutral", label: "UNKNOWN", title: "Status perangkat belum lengkap" };
  const missing = Object.entries(status?.parameters || {})
    .filter(([, p]) => paramView(p).noData).map(([k]) => PARAMS[k]?.short ?? k);
  if (status?.overall === "NORMAL" && missing.length) {
    return { cls: "neutral", label: "Data tidak lengkap", title: `Tanpa data valid: ${missing.join(", ")}` };
  }
  return { cls: levelClass(status?.overall), label: overallLabel(status), title: "" };
}

export const PARAMS = {
  ov: { name: "Tegangan Tinggi", short: "OV", icon: "arrow_upward", unit: "V", digits: 3 },
  uv: { name: "Tegangan Rendah", short: "UV", icon: "arrow_downward", unit: "V", digits: 3 },
  oc: { name: "Arus Berlebih", short: "OC", icon: "bolt", unit: "A", digits: 2 },
  ot: { name: "Suhu Tinggi", short: "OT", icon: "device_thermostat", unit: "°C", digits: 1 }
};

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Semua nilai (termasuk string firmware dan metadata operator) diperlakukan sebagai teks. */
export function renderMetrics(id, pairs) {
  const html = pairs.map(([k, v]) =>
    `<div><span>${escapeHtml(k)}</span><b>${escapeHtml(v ?? "UNKNOWN")}</b></div>`).join("");
  const el = $(id);
  if (el.innerHTML !== html) el.innerHTML = html;
}

export function loadLabel(m = {}) {
  if (m?.wirewoundCount) return `${m.wirewoundCount} Wirewound`;
  if (!m?.cRate) return "--";
  return `${m.cRate} · ${m.loadType === "ELECTRONIC" ? "elektronik" : "lama"}`;
}

export function configText(m = {}) {
  return `${loadLabel(m)} · ${m.cellSpacingMm ?? "--"} mm · ${m.workingFluid ?? "--"} · R${m.repetition ?? "--"}`;
}
