// Util pemformatan angka, durasi, dan status untuk seluruh halaman.

/** Angka dengan titik desimal. Nol negatif hasil pembulatan ditulis nol. */
export function num(v, digits = 2, unit = "") {
  if (!Number.isFinite(v)) return "--";
  const text = v.toFixed(digits);
  return text.replace("-", Number(text) === 0 ? "" : "−") + unit;
}

/** Bilangan bulat dengan spasi tipis sebagai pemisah ribuan, agar tidak rancu dengan titik desimal. */
export function count(n, empty = "--") {
  return Number.isFinite(n) ? String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, "\u202f") : empty;
}

export function pct(v, digits = 1) {
  return num(v, digits, "%");
}

// ---------- Waktu: semua jam memakai titik dua (01:45:30) di seluruh dashboard ----------
const pad = (n) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

function toDate(v) {
  if (v == null || v === "") return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Detik -> "01:23:04". */
export function duration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "--";
  return `${pad(Math.floor(sec / 3600))}:${pad(Math.floor((sec % 3600) / 60))}:${pad(Math.floor(sec % 60))}`;
}

/** "01:45:30" */
export function clock(v) {
  const d = toDate(v);
  return d ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : "--";
}

/** "27 Nov, 01:45" */
export function shortDate(v) {
  const d = toDate(v);
  return d ? `${d.getDate()} ${MONTHS[d.getMonth()]}, ${pad(d.getHours())}:${pad(d.getMinutes())}` : "--";
}

/** "27 Nov 2026, 01:45" */
export function dateTime(v) {
  const d = toDate(v);
  return d ? `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}` : "--";
}

/** "27 Nov 2026, 01:45:30" */
export function fullDateTime(v) {
  const d = toDate(v);
  return d ? `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${clock(d)}` : "--";
}

/** "27 Nov" */
export function dayMonth(v) {
  const d = toDate(v);
  return d ? `${d.getDate()} ${MONTHS[d.getMonth()]}` : "--";
}

/**
 * Empat tingkat status protection (harus selalu match dengan protect.js):
 * NORMAL < WARNING < ALARM < BMS_TRIP. BMS_TRIP dan ALARM TIDAK PERNAH
 * ditampilkan dengan warna atau label yang sama -- itu perbedaan yang
 * paling penting di seluruh dashboard ini.
 */
export function statusClass(state) {
  switch (state) {
    case "BMS_TRIP": return "status-trip";
    case "ALARM": return "status-danger";
    case "WARNING": return "status-warning";
    case "NORMAL": return "status-normal";
    default: return "";
  }
}

export function badgeClass(state) {
  switch (state) {
    case "BMS_TRIP": return "badge trip";
    case "ALARM": return "badge danger";
    case "WARNING": return "badge warn";
    case "NORMAL": return "badge safe";
    default: return "badge neutral";
  }
}

export function linkBadgeClass(link) {
  if (!link) return "badge neutral";
  if (link.state === "ONLINE") return link.stale ? "badge warn" : "badge safe";
  return "badge neutral";
}

export function linkLabel(link) {
  if (!link) return "MENGHUBUNGKAN...";
  if (link.state === "ONLINE") return link.stale ? "ONLINE (BASI)" : "ONLINE";
  return link.state;
}
