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
  socket.on("notice", (n) => { applyNotice(n); render(); });
  socket.on("summary", (summary) => { applySummary(summary); render(); });
}

function ackPromise(event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res) => resolve(res || { ok: false, error: "tidak ada respon" }));
  });
}

export function startSession(metadata) {
  return ackPromise("session:start", metadata);
}

export function stopSession() {
  return new Promise((resolve) => {
    socket.emit("session:stop", null, (res) => resolve(res || { ok: false, error: "tidak ada respon" }));
  });
}

export function recordValidation(payload) {
  return ackPromise("validation:record", payload);
}

export function acknowledgeEvent(id) {
  return new Promise((resolve) => {
    socket.emit("event:acknowledge", id, (res) => resolve(res || { ok: false }));
  });
}

export function requestFullChart() {
  return new Promise((resolve) => {
    socket.emit("chart:full", null, (res) => resolve(res || { ok: false }));
  });
}
