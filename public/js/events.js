// Penyebutan kejadian proteksi, dipakai halaman Proteksi dan rincian sesi.

import { PARAMS } from "./ui.js";
import { num } from "./format.js";

const NAMES = {
  trip: "Pemutusan oleh JK BMS", bms_alarm: "Alarm JK BMS", bms_offline: "JK BMS tidak terbaca",
  can_offline: "CAN terputus", ina_pack: "INA226 tidak valid", cell_voltage: "Tegangan sel tidak valid",
  polarity_mismatch: "Arah arus bertentangan", cell_imbalance: "Selisih tegangan sel",
  MQTT_OFFLINE: "MQTT terputus", DATA_STALE: "Data tidak diperbarui"
};
/** Sasaran yang sudah tersirat dari nama kejadiannya. */
const IMPLIED = /^(link|can|bms|ina226|pack|TT0\d)$/i;

export function eventName(e) {
  const ntc = /^ntc(\d)$/.exec(e.parameter ?? "");
  return PARAMS[e.parameter]?.name ?? NAMES[e.parameter] ?? (ntc ? `Sensor suhu TT0${ntc[1]}` : e.parameter ?? "--");
}

/** "sel1" menjadi "VT01", "sensor4" menjadi "TT04". */
export function eventTarget(e) {
  const target = String(e.target ?? "");
  const m = /^(sel|sensor)(\d+)$/i.exec(target);
  if (m) return `${m[1].toLowerCase() === "sel" ? "VT" : "TT"}0${m[2]}`;
  return IMPLIED.test(target) ? "" : target;
}

export function eventValue(e) {
  if (!Number.isFinite(e.actual)) return "--";
  if (e.unit === "bit") return `0x${(e.actual >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
  return `${num(e.actual, 3)} ${e.unit === "degC" ? "°C" : e.unit ?? ""}`.trim();
}

/** Jenis beserta kelas lencananya. Trip hasil dugaan selalu disebut perkiraan. */
export function eventType(e) {
  if (e.type === "BMS_TRIP") return e.source === "jkbms" ? ["Trip terkonfirmasi", "crit"] : ["Trip, perkiraan", "crit"];
  if (e.type === "FAULT") return ["Gangguan", e.severity === "ALARM" ? "crit" : "warn"];
  return [e.source === "jkbms" ? "Alarm BMS" : "Alarm", "crit"];
}

export const eventNote = (e) => [e.uncertain && "Pembacaan diragukan.", e.note, e.endNote].filter(Boolean).join(" ");
