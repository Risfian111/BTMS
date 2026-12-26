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
  if (noData && info?.state !== "ALARM") return { cls: "neutral", level: "neutral", label: "Tanpa data", short: "Tanpa data", noData: true };
  const level = levelClass(info?.state || "NORMAL");
  // Normal pada sebagian kanal tidak berarti seluruh pack normal.
  const partial = level === "good" && info.validCount < info.channelCount;
  return {
    level, noData, partial, cls: partial ? "warn" : level,
    label: levelLabel(info?.state || "NORMAL") + (partial ? ` pada ${info.validCount}/${info.channelCount} sensor` : ""),
    short: partial ? `${info.validCount}/${info.channelCount} sensor` : levelLabel(info?.state || "NORMAL")
  };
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

/** Status kanal NTC dari server (pipeline/sensors.js). */
export const TEMP_STATUS = {
  NORMAL: { cls: "good", label: "Normal" },
  WARNING: { cls: "warn", label: "Perhatian" },
  OVER_TEMPERATURE: { cls: "crit", label: "Suhu berlebih" },
  TEMPERATURE_UNCERTAIN: { cls: "warn", label: "Meragukan" },
  SENSOR_FAULT: { cls: "crit", label: "Gangguan sensor" },
  SENSOR_STALE: { cls: "neutral", label: "Tidak ada data baru" }
};

/** Kanal arus yang dipakai kartu utama, daya, C-rate, Ah, dan Wh. */
export const METHODS = {
  INA_EST: "INA226 EST", INA_COMPENSATED: "INA226 terkalibrasi", INA_RAW: "INA226 mentah",
  JK_BMS: "JK BMS", REFERENCE_UNAVAILABLE: "Acuan tidak tersedia", SERIAL_LEGACY: "Serial"
};

export const DIRECTIONS = { DISCHARGING: "Discharge", CHARGING: "Charge", IDLE: "Diam", UNKNOWN: "Arah tidak diketahui" };

/** Arah satu kanal arus yang sudah dinormalisasi (discharge positif). */
export function directionOf(amps, deadband = 0.1) {
  if (!Number.isFinite(amps)) return "Tidak valid";
  return DIRECTIONS[Math.abs(amps) <= deadband ? "IDLE" : amps > 0 ? "DISCHARGING" : "CHARGING"];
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

const TONE_ICON = { good: "check_circle", warn: "warning", crit: "error", neutral: "help" };
const shownMetrics = new Map();

/**
 * Isi kisi angka. Tiap item: [label, nilai, catatan?, nada?]. Nada memberi
 * ikon di depan nilai agar status tidak hanya dibedakan oleh warna. Semua
 * nilai, termasuk teks dari perangkat dan operator, ditulis sebagai teks.
 */
export function renderMetrics(id, items) {
  const html = items.map(([label, value, note, tone]) => {
    const icon = tone ? `<i class="icon tone ${tone}">${TONE_ICON[tone]}</i>` : "";
    return `<div><span>${escapeHtml(label)}</span><b>${icon}${escapeHtml(value ?? "UNKNOWN")}</b>${
      note ? `<small>${escapeHtml(note)}</small>` : ""}</div>`;
  }).join("");
  if (shownMetrics.get(id) === html) return;
  shownMetrics.set(id, html);
  $(id).innerHTML = html;
}

export function loadLabel(m = {}) {
  if (m?.wirewoundCount) return `${m.wirewoundCount} Wirewound`;
  if (!m?.cRate) return "--";
  return `${m.cRate} · ${m.loadType === "ELECTRONIC" ? "elektronik" : "lama"}`;
}

export function configText(m = {}) {
  return `${loadLabel(m)} · ${m.cellSpacingMm ?? "--"} mm · ${m.workingFluid ?? "--"} · R${m.repetition ?? "--"}`;
}
