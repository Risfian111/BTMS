// Kesegaran data: satu sumber kebenaran untuk badge koneksi, teks
// "Diperbarui", dan banner data basi. Nilai di layar hanya boleh tampak
// "live" bila socket tersambung DAN sampel terakhir masih baru.

import { state } from "./store.js";
import { $, setText } from "./ui.js";
import { clock } from "./format.js";

export const STALE_MS = 5000;

/**
 * kind:
 *   offline  socket ke server terputus
 *   waiting  tersambung, tetapi belum pernah ada sampel
 *   stale    sampel terakhir lebih tua dari STALE_MS (atau server menandai basi)
 *   live     data mengalir normal
 */
export function freshness() {
  const age = state.lastRxAt ? Math.max(0, Date.now() - state.lastRxAt) : null;
  if (!state.socketConnected) return { kind: "offline", age };
  if (age === null) return { kind: "waiting", age };
  if (state.link?.stale || (state.link?.state && state.link.state !== "ONLINE") ||
      age > (state.config?.alarms?.staleAfterMs ?? STALE_MS)) return { kind: "stale", age };
  return { kind: "live", age };
}

export function ago(ms) {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} dtk`;
  if (sec < 3600) return `${Math.round(sec / 60)} mnt`;
  return `${Math.round(sec / 3600)} jam`;
}

function sourceName(link) {
  if (link?.simulated) return "Simulasi";
  return link?.transport === "mqtt" ? "MQTT" : "Serial";
}

const brokerDown = (link) => link?.transport === "mqtt" && link.connected === false;

function waitingLabel(link) {
  if (link?.state === "SEARCHING") return "Mencari perangkat";
  if (link?.state === "CONNECTING") return link.transport === "mqtt" ? "Menghubungkan broker" : "Menghubungkan";
  if (brokerDown(link)) return "Broker MQTT terputus";
  if (link?.transport === "mqtt") return "Menunggu data MQTT";
  return "Menunggu data";
}

function linkTooltip(link) {
  if (!link) return "";
  if (link.transport !== "mqtt") return `Sumber: ${sourceName(link)}`;
  return `Broker ${link.broker} · topic ${link.topic} · ${link.tls ? "TLS" : "tanpa TLS (tidak terenkripsi)"}`;
}

export function renderFreshness() {
  const f = freshness();
  const link = state.link;
  const t = state.telemetry?.tServerMs;
  const hasData = Boolean(state.telemetry);

  // Badge koneksi di topbar.
  const cb = $("connectionBadge");
  if (cb) {
    const view = {
      offline: ["crit", "Server terputus"],
      waiting: ["neutral", waitingLabel(link)],
      stale: ["warn", `Data basi · ${ago(f.age ?? 0)}`],
      live: ["good", `Live · ${sourceName(link)}`]
    }[f.kind];
    cb.className = `pill ${view[0]}`;
    setText2(cb.querySelector("span"), view[1]);
    cb.title = linkTooltip(link);
  }

  // Waktu pembaruan terakhir.
  const el = $("lastUpdate");
  if (el) {
    let text;
    if (!hasData) text = f.kind === "offline" ? "Server terputus · belum ada data" : "Menunggu data…";
    else if (f.kind === "live") text = `Diperbarui ${clock(t)}`;
    else if (f.kind === "offline") text = `Server terputus · data terakhir ${clock(t)}`;
    else text = `Data terakhir ${clock(t)}${f.age !== null ? ` (${ago(f.age)} lalu)` : ""}`;
    setText("lastUpdate", text);
    el.classList.toggle("stale", hasData && f.kind !== "live");
  }

  // Banner tegas: angka di layar bukan kondisi terkini.
  const notLive = hasData && (f.kind === "stale" || f.kind === "offline");
  document.body.classList.toggle("stale", notLive);
  const banner = $("staleBanner");
  if (banner) {
    banner.hidden = !notLive;
    banner.classList.toggle("offline", f.kind === "offline");
    if (notLive) {
      banner.querySelector(".icon").textContent = f.kind === "offline" ? "cloud_off" : "history";
      setText2(banner.querySelector("span:last-child"), f.kind === "offline"
        ? `Koneksi ke server terputus. Nilai di layar adalah data terakhir (${clock(t)}), bukan kondisi terkini.`
        : `${brokerDown(link) ? "Broker MQTT terputus. " : ""}Tidak ada data baru sejak ${clock(t)}. Nilai di layar bukan kondisi terkini.`);
    }
  }
  return f;
}

function setText2(el, value) {
  if (el && el.textContent !== value) el.textContent = value;
}
