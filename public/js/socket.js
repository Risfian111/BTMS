// Jembatan Socket.IO <-> store. Nama event di sini harus persis sama
// dengan yang dipancarkan RealtimeHub (server/realtime/hub.js).

import {
  state, applySnapshot, applyTelemetry, applyLink,
  applySession, applyEvent, applyNotice, applySummary
} from "./store.js";

let socket = null;

export function initSocket(render) {
  socket = io({ reconnection: true, reconnectionAttempts: Infinity });

  socket.on("connect", () => { state.socketConnected = true; render(); });
  socket.on("disconnect", () => { state.socketConnected = false; render(); });

  socket.on("snapshot", (s) => { applySnapshot(s); render(); });
  socket.on("telemetry", (d) => { applyTelemetry(d); render(d); });
  socket.on("link", (link) => { applyLink(link); render(); });
  socket.on("session", (session) => { applySession(session); render(); });
  socket.on("event", (payload) => { applyEvent(payload); render(); });
  socket.on("events", (events) => { state.events = events.slice().reverse(); render(); });
  socket.on("notice", (n) => { applyNotice(n); render(); });
  socket.on("summary", (summary) => { applySummary(summary); render(); });
}

function ackPromise(event, payload) {
  if (!socket?.connected) return Promise.resolve({ ok: false, error: "Koneksi ke server terputus." });
  return new Promise((resolve) => {
    socket.timeout(10000).emit(event, payload, (err, res) => resolve(err || !res
      ? { ok: false, error: "Server tidak merespons. Periksa status sesi sebelum mengulang." } : res));
  });
}

export function startSession(metadata) {
  return ackPromise("session:start", metadata);
}

export function stopSession(abort = false) {
  return ackPromise(abort ? "session:abort" : "session:stop", { id: state.session.id });
}

export function setLoadRequested(active) {
  return ackPromise("session:load-requested", { id: state.session.id, active });
}

export function recordValidation(payload) {
  return ackPromise("validation:record", { ...payload, id: state.session.id });
}

export function acknowledgeEvent(id) {
  return ackPromise("event:acknowledge", id);
}

export function requestFullChart() {
  return new Promise((resolve) => {
    socket.emit("chart:full", null, (res) => resolve(res || { ok: false }));
  });
}
