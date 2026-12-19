// Peringatan aktif saat status naik ke ALARM / BMS TRIP (bunyi, notifikasi
// browser, judul tab berkedip). Penanda data basi ada di freshness.js.

import { $, toast } from "./ui.js";

const RANK = { NORMAL: 0, WARNING: 1, ALARM: 2, BMS_TRIP: 3 };

let enabled = localStorage.getItem("alerts") === "on";
let lastLevel = null;
let audio = null;
let blinkTimer = null;
let baseTitle = document.title;

function renderToggle() {
  const btn = $("alertToggle");
  btn.classList.toggle("on", enabled);
  btn.querySelector(".icon").textContent = enabled ? "notifications_active" : "notifications_off";
  btn.title = enabled ? "Peringatan aktif (klik untuk mematikan)" : "Aktifkan peringatan suara & notifikasi";
}

/** Tiga bunyi pendek; ALARM bernada lebih rendah dari BMS TRIP. */
function beep(level) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const freq = level === "BMS_TRIP" ? 1046 : 784;
    for (let k = 0; k < 3; k++) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      const t0 = audio.currentTime + k * 0.28;
      osc.type = "square";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
      osc.connect(gain).connect(audio.destination);
      osc.start(t0);
      osc.stop(t0 + 0.22);
    }
  } catch { /* audio tidak tersedia */ }
}

function notify(level, d) {
  const label = level === "BMS_TRIP"
    ? (d?.status?.tripSource === "inferred" ? "BMS TRIP (perkiraan)" : "BMS TRIP") : "ALARM";
  const params = Object.entries(d?.status?.parameters || {})
    .filter(([, p]) => p.state === "ALARM").map(([k]) => k.toUpperCase()).join(", ");
  if ("Notification" in window && Notification.permission === "granted") {
    new Notification(`⚠ ${label} — Battery Monitor`, {
      body: params ? `Parameter: ${params}` : "Periksa halaman Proteksi",
      tag: "btms-alarm",
      requireInteraction: true
    });
  }
}

function startBlink(label) {
  stopBlink();
  let on = false;
  blinkTimer = setInterval(() => {
    on = !on;
    document.title = on ? `⚠ ${label}` : baseTitle;
  }, 900);
}

function stopBlink() {
  clearInterval(blinkTimer);
  blinkTimer = null;
  document.title = baseTitle;
}

export function initAlerts() {
  renderToggle();
  $("alertToggle").addEventListener("click", async () => {
    enabled = !enabled;
    localStorage.setItem("alerts", enabled ? "on" : "off");
    renderToggle();
    if (enabled) {
      // Izin notifikasi & audio hanya boleh diminta dari klik pengguna.
      if ("Notification" in window && Notification.permission === "default") await Notification.requestPermission();
      beep("WARNING");
      toast("Peringatan aktif: bunyi + notifikasi saat ALARM / BMS TRIP");
    } else {
      stopBlink();
      toast("Peringatan dimatikan");
    }
  });
  // Kembali ke tab = alarm sudah dilihat.
  document.addEventListener("visibilitychange", () => { if (!document.hidden) stopBlink(); });
}

/** Dipanggil tiap render; bereaksi hanya saat level NAIK ke ALARM / BMS TRIP. */
export function checkAlerts(d) {
  if (!blinkTimer) baseTitle = document.title;
  const level = d?.status?.overall;
  if (!level) return;
  const rose = lastLevel !== null && RANK[level] > RANK[lastLevel] && RANK[level] >= RANK.ALARM;
  lastLevel = level;
  if (RANK[level] < RANK.ALARM) stopBlink();
  if (!rose || !enabled) return;
  beep(level);
  notify(level, d);
  if (document.hidden) startBlink(level === "BMS_TRIP" ? "BMS TRIP" : "ALARM");
}
