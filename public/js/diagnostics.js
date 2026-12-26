// Penanda mutu data yang terlihat di semua halaman, dan kartu Diagnostik
// Komunikasi. Keadaan yang tidak dilaporkan perangkat ditulis UNKNOWN,
// tidak pernah dianggap baik.

import { state } from "./store.js";
import { $, setText, renderMetrics, escapeHtml } from "./ui.js";
import { num, count, duration, fullDateTime } from "./format.js";
import { freshness, ago } from "./freshness.js";

const MAX_NOTES = 8;
const channels = (cells) => cells.map((c) => `TT0${c.index}`).join(", ");

/** Gangguan pengukuran yang masih berlangsung, dari yang paling penting. */
function issues(d) {
  if (d.canConnected === false) return [{ crit: true, text: "CAN antara Mega dan ESP32-S3 terputus. Seluruh kanal tidak tersedia." }];
  const { temp, current = {}, pack, cells } = d;
  const list = [];
  const add = (active, text, crit = false) => { if (active) list.push({ text, crit }); };
  const fault = cells.filter((c) => c.temperatureStatus === "SENSOR_FAULT");
  const doubt = cells.filter((c) => c.temperatureStatus === "TEMPERATURE_UNCERTAIN");
  const noVoltage = cells.filter((c) => c.voltageValid === false);

  add(temp.alarmUncertain && temp.alarmMax >= state.config?.thresholds?.overTemperature,
    `TT0${temp.alarmSensor} membaca ${num(temp.alarmMax, 1)} °C, tetapi pembacaannya tidak wajar. Periksa suhu sel secara langsung.`, true);
  add(current.polarityMismatch, "Arah arus INA226 dan JK BMS berlawanan. Kanal INA226 tidak diintegrasikan. Periksa kabel sense shunt.", true);
  add(current.overflow, "Arus melampaui rentang CAN 0x103.", true);
  add(pack.inaPackValid === false, "Tegangan atau arus INA226 tidak valid.");
  add(noVoltage.length, `Tegangan ${noVoltage.map((c) => `VT0${c.index}`).join(", ")} tidak valid.`);
  add(fault.length, `${channels(fault)} terganggu. Suhu sel ${fault.map((c) => c.index).join(", ")} tidak terpantau.`);
  add(doubt.length, `${channels(doubt)} meragukan.`);
  return list;
}

export function renderSensorBanner(d) {
  const el = $("sensorBanner");
  const found = d && freshness().kind === "live" ? issues(d) : [];
  el.hidden = !found.length;
  if (!found.length) return;
  el.classList.toggle("crit", found.some((i) => i.crit));
  const text = found.map((i) => i.text).join(" ");
  const span = el.querySelector("span:last-child");
  if (span.textContent !== text) span.textContent = text;
}

/** Keadaan ya/tidak. Data lama atau yang tidak dikirim tidak dapat dinilai. */
function condition(live, value, yes, no, note = "") {
  if (!live) return ["UNKNOWN", "menunggu data terkini", "neutral"];
  if (value == null) return ["UNKNOWN", "tidak dikirim perangkat", "neutral"];
  return value ? [yes, note, "good"] : [no, note, "crit"];
}

export function renderDiagnostics(d) {
  const f = freshness();
  const link = state.link ?? {};
  const live = f.kind === "live" && Boolean(d);
  const mqtt = link.transport === "mqtt";
  const server = state.socketConnected;
  const store = !server || !link.database ? ["UNKNOWN", "", "neutral"]
    : link.database === "ONLINE" ? ["Menyimpan", "SQLite", "good"] : ["Gagal menyimpan", link.storageError ?? "", "crit"];
  const can = d?.canBusOff ? false : d?.canConnected;

  setText("dataAge", f.age === null ? "Belum ada data" : `Umur data ${ago(f.age)}`);
  renderMetrics("diagnostics", [
    ["MQTT", ...(!mqtt ? ["Tidak dipakai", "sumber lain aktif", "neutral"]
      : !server ? ["UNKNOWN", "server terputus", "neutral"]
        : [link.connected ? "Tersambung" : "Terputus", link.tls ? "TLS" : "tanpa TLS", link.connected ? "good" : "crit"])],
    ["CAN Mega ke ESP32", ...condition(live, can, "Tersambung", d?.canBusOff ? "Bus-off" : "Terputus")],
    ["JK BMS", ...condition(live && d.canConnected !== false, d?.bms?.online, "Terbaca", "Tidak terbaca")],
    ["INA226", ...condition(live && d.canConnected !== false, d?.pack?.inaPackValid, "Valid", "Tidak valid",
      d?.pack?.shuntValid ? "shunt valid" : "shunt tidak valid")],
    ["Penyimpanan", ...store],
    ["Laju data", num(live ? link.rateHz : null, 2, " Hz"), !live ? "tidak ada data baru" : Number.isFinite(d.latencyMs) ? `latensi ${num(d.latencyMs, 0)} ms` : ""],
    ["Uptime perangkat", Number.isFinite(d?.tArduino) ? duration(d.tArduino / 1000) : "UNKNOWN", `reboot terdeteksi ${count(link.reboots, "UNKNOWN")}`],
    ["Nomor urut", Number.isFinite(d?.seq) ? String(d.seq) : "UNKNOWN", "0 sampai 255 lalu berulang"],
    ["Frame hilang", count(link.lostPackets, "UNKNOWN"), "sejak server menyala"],
    ["Duplikat", count(link.duplicates, "UNKNOWN"), "dibuang"],
    ["Payload ditolak", count(link.invalidFrames, "UNKNOWN"), "tercatat dengan alasannya"],
    ["Sampel terakhir", d ? fullDateTime(d.tServerMs) : "--", `${d?.deviceId ?? "perangkat UNKNOWN"} · firmware ${d?.firmwareVersion ?? "UNKNOWN"}`]
  ]);

  const notes = [...new Set((live ? d.warnings ?? [] : []).map((w) => w.message ?? w.code))];
  const html = notes.slice(0, MAX_NOTES).map((n) => `<li>${escapeHtml(n)}</li>`).join("") +
    (notes.length > MAX_NOTES ? `<li>${notes.length - MAX_NOTES} catatan lain ada di halaman Database.</li>` : "");
  const list = $("qualityNotes");
  if (list.innerHTML !== html) list.innerHTML = html;
}
