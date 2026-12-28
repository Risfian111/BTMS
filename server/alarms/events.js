'use strict';

/**
 * Model event alarm V2 (kontrak V2_DESIGN.md §4) dan transisi state
 * ISA-18.2:
 *
 *   ACTIVE_UNACK --ack--> ACTIVE_ACK --clear--> CLOSED
 *   ACTIVE_UNACK --clear--> CLEARED_UNACK --ack--> CLOSED   (latched: ALARM/TRIP_* bila latchAlarms)
 *   ACTIVE_UNACK --clear--> CLOSED                          (non-latched: WARNING/FAULT)
 *   INFO dibuat langsung CLOSED (tidak perlu ack).
 *
 * Semua waktu kejadian (raisedMs/clearedMs/durationS) memakai WAKTU SAMPEL.
 * Waktu acknowledge memakai jam server (tindakan operator).
 */

const { legacyTarget } = require('./format');

const TYPES = Object.freeze(['WARNING', 'ALARM', 'TRIP_SUSPECTED', 'TRIP_CONFIRMED', 'FAULT', 'INFO']);
const STATES = Object.freeze(['ACTIVE_UNACK', 'ACTIVE_ACK', 'CLEARED_UNACK', 'CLOSED']);
const PRIORITY_RANK = Object.freeze({ HIGH: 3, MEDIUM: 2, LOW: 1 });

const INFO_PARAMETERS = Object.freeze(['current_source_switch', 'load_marker', 'server_restart', 'device_reboot', 'data_gap']);

/** Alasan penutupan event (clearReason). */
const CLEAR_REASONS = Object.freeze({
  recovered: 'recovered',                         // nilai kembali melewati ambang − histeresis
  sensorSuspect: 'sensor_suspect',                // kanal suhu diragukan (outlier/laju) → bukan OT
  channelExcluded: 'channel_excluded',            // kanal dikecualikan operator
  currentResumed: 'current_resumed',              // arus kembali mengalir setelah dugaan trip
  bmsBitsCleared: 'bms_bits_cleared',             // bit proteksi JK tidak aktif lagi
  supersededByConfirmed: 'superseded_by_confirmed', // dugaan trip dikonfirmasi bit JK
  loadMarkerDisconnected: 'load_marker_disconnected', // operator menandai beban dilepas
  sessionBoundary: 'session_boundary'             // batas sesi (mulai/stop)
});

function isTrip(type) {
  return type === 'TRIP_SUSPECTED' || type === 'TRIP_CONFIRMED';
}

function isOpen(ev) {
  return ev && ev.state !== 'CLOSED';
}

function isConditionActive(ev) {
  return ev && (ev.state === 'ACTIVE_UNACK' || ev.state === 'ACTIVE_ACK');
}

function needsAck(ev) {
  return ev && (ev.state === 'ACTIVE_UNACK' || ev.state === 'CLEARED_UNACK');
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function priorityFor(type, parameter) {
  if (type === 'ALARM' || isTrip(type)) return 'HIGH';
  if (type === 'FAULT') return 'MEDIUM';
  if (type === 'WARNING') return parameter === 'cell_imbalance' ? 'LOW' : 'MEDIUM';
  return 'LOW';
}

function categoryFor(type, parameter) {
  if (type === 'WARNING' || type === 'ALARM' || isTrip(type)) return 'protection';
  switch (parameter) {
    case 'sensor_fault':
    case 'temp_suspect':
      return 'sensor';
    case 'bms_comm':
    case 'can':
    case 'mqtt':
    case 'device_reboot':
    case 'data_gap':
      return 'communication';
    case 'database':
      return 'database';
    case 'current_source_switch':
      return 'current_source';
    default:
      return 'system';
  }
}

/** Saran tindakan operator (bidang `recovery`). */
function recoveryFor(type, parameter, target) {
  if (type === 'TRIP_CONFIRMED') {
    return 'JK BMS melaporkan bit proteksi aktif: periksa penyebab sebelum menyambung ulang beban. ' +
      'Dashboard hanya memantau; pemutusan fisik dilakukan JK BMS.';
  }
  if (type === 'TRIP_SUSPECTED') {
    return 'Periksa status MOSFET discharge JK BMS dan sambungan beban. Bila beban dilepas operator, ' +
      'tandai "beban dilepas" agar dugaan trip ditutup.';
  }
  switch (parameter) {
    case 'cell_ov': return 'Hentikan pengisian dan periksa setelan proteksi OVP JK BMS.';
    case 'cell_uv': return 'Lepas beban; jangan lanjutkan discharge di bawah batas tegangan sel.';
    case 'overcurrent': return 'Kurangi beban (lepas resistor) dan bandingkan kanal arus INA226 dan JK BMS.';
    case 'overtemperature': return 'Hentikan beban, periksa pendinginan dan posisi sensor suhu.';
    case 'cell_imbalance': return 'Periksa sambungan sel dan balancing saat diam (bukan saat berbeban).';
    case 'temp_suspect': return `Periksa NTC ${target || 'kanal suhu'} (konektor/posisi) dan sel di dekatnya; ` +
      'kecualikan kanal bila sensornya rusak.';
    case 'sensor_fault':
      if (target === 'ina') return 'Periksa INA226, shunt 100 A/75 mV, dan koneksi I2C pada Mega.';
      if (target === 'bms') return 'Periksa pembacaan arus JK BMS (RS-485 Mega ↔ JK BMS).';
      return 'Periksa semua konektor NTC dan pembacaan suhu pada Mega.';
    case 'bms_comm': return 'Periksa komunikasi RS-485 antara Mega dan JK BMS.';
    case 'can': return 'Periksa kabel CAN Mega ↔ ESP32 dan terminasinya.';
    case 'mqtt': return 'Periksa WiFi ESP32 dan broker MQTT; sampel selama terputus tidak tercatat.';
    case 'database': return 'Periksa ruang disk dan izin file database; sampel mungkin tidak tersimpan.';
    default: return null;
  }
}

/**
 * Buat event baru dengan bidang persis kontrak §4 (+ clearReason, data).
 */
function createEvent({ id, sessionId, type, parameter, target, actual, threshold, unit, message, source, tMs, latched, data, recovery }) {
  if (!TYPES.includes(type)) throw new Error(`Tipe event tidak dikenal: ${type}`);
  return {
    id,
    sessionId: sessionId ?? null,
    type,
    priority: priorityFor(type, parameter),
    category: categoryFor(type, parameter),
    parameter,
    target: target ?? null,
    actual: Number.isFinite(actual) ? actual : null,
    threshold: Number.isFinite(threshold) ? threshold : null,
    unit: unit ?? null,
    message,
    raisedAt: iso(tMs),
    raisedMs: Number.isFinite(tMs) ? tMs : null,
    clearedAt: null,
    clearedMs: null,
    durationS: null,
    state: 'ACTIVE_UNACK',
    latched: latched === true,
    acknowledged: false,
    ackAt: null,
    ackBy: null,
    source,
    recovery: recovery === undefined ? recoveryFor(type, parameter, target) : recovery,
    clearReason: null,
    data: data && typeof data === 'object' ? data : null
  };
}

function mergeData(ev, extra) {
  if (!extra || typeof extra !== 'object') return;
  ev.data = { ...(ev.data || {}), ...extra };
}

/**
 * Kondisi event pulih/berakhir. Mengubah ev; true bila state berubah.
 * ACTIVE_UNACK → CLEARED_UNACK (latched) atau CLOSED; ACTIVE_ACK → CLOSED.
 */
function stampClear(ev, tMs, reason, data) {
  ev.clearedMs = Number.isFinite(tMs) ? tMs : null;
  ev.clearedAt = iso(ev.clearedMs);
  const diff = ev.clearedMs !== null && ev.raisedMs !== null ? ev.clearedMs - ev.raisedMs : NaN;
  ev.durationS = Number.isFinite(diff) && diff >= 0 ? diff / 1000 : null;
  ev.clearReason = reason || CLEAR_REASONS.recovered;
  mergeData(ev, data);
}

function clearEvent(ev, { tMs, reason, data } = {}) {
  if (ev.state === 'ACTIVE_UNACK') ev.state = ev.latched ? 'CLEARED_UNACK' : 'CLOSED';
  else if (ev.state === 'ACTIVE_ACK') ev.state = 'CLOSED';
  else return false;
  stampClear(ev, tMs, reason, data);
  return true;
}

/**
 * Acknowledge. ACTIVE_UNACK → ACTIVE_ACK; CLEARED_UNACK → CLOSED.
 * true bila state berubah.
 */
function ackEvent(ev, { by, atMs }) {
  if (ev.state === 'ACTIVE_UNACK') ev.state = 'ACTIVE_ACK';
  else if (ev.state === 'CLEARED_UNACK') ev.state = 'CLOSED';
  else return false;
  ev.acknowledged = true;
  ev.ackAt = iso(atMs);
  ev.ackBy = typeof by === 'string' && by.trim() ? by.trim() : 'operator';
  return true;
}

/**
 * Tutup paksa di batas sesi (tidak dibuang diam-diam).
 * Event yang kondisinya masih aktif mendapat clearReason 'session_boundary';
 * event CLEARED_UNACK mempertahankan clearReason aslinya dan ditandai
 * data.closedBy = 'session_boundary' (tetap acknowledged = false).
 */
function closeAtBoundary(ev, tMs) {
  if (ev.state === 'CLOSED') return false;
  if (ev.state === 'CLEARED_UNACK') {
    ev.state = 'CLOSED';
    mergeData(ev, { closedBy: CLEAR_REASONS.sessionBoundary, closedAtMs: Number.isFinite(tMs) ? tMs : null });
    return true;
  }
  ev.state = 'CLOSED';
  stampClear(ev, tMs, CLEAR_REASONS.sessionBoundary, null);
  return true;
}

const V1_PARAMETER = Object.freeze({
  cell_ov: 'ov',
  cell_uv: 'uv',
  overcurrent: 'oc',
  overtemperature: 'ot',
  bms_trip: 'trip'
});

const V1_SOURCE = Object.freeze({ bms: 'jkbms', inferred: 'inferred', dashboard: 'dashboard', system: 'system' });

/**
 * Bentuk event kompatibel V1 (UI web/Flutter lama):
 * { id, type 'ALARM'|'BMS_TRIP', parameter 'ov'|'uv'|'oc'|'ot'|'trip'|<param V2>, target ('sel3'/'sensor2'/…),
 *   actual, threshold, unit, tStart, tEnd, acknowledged, source ('jkbms'|'inferred'|…), note, currentFlowing,
 *   ...semua bidang V2 }. Nilai V2 yang tertimpa disimpan di typeV2/parameterV2/targetV2/sourceV2.
 */
function toLegacyEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
  return {
    ...ev,
    typeV2: ev.type,
    parameterV2: ev.parameter,
    targetV2: ev.target,
    sourceV2: ev.source,
    id: ev.id,
    type: isTrip(ev.type) ? 'BMS_TRIP' : 'ALARM',
    parameter: V1_PARAMETER[ev.parameter] || ev.parameter,
    target: legacyTarget(ev.target),
    actual: ev.actual,
    threshold: ev.threshold,
    unit: ev.unit,
    tStart: ev.raisedAt,
    tEnd: ev.clearedAt,
    acknowledged: ev.acknowledged === true,
    source: V1_SOURCE[ev.source] || ev.source,
    note: ev.message,
    currentFlowing: typeof data.currentFlowing === 'boolean' ? data.currentFlowing : null
  };
}

/** Urutan tampilan: prioritas tinggi dulu, lalu terbaru dulu. */
function compareForDisplay(a, b) {
  const pr = (PRIORITY_RANK[b.priority] || 0) - (PRIORITY_RANK[a.priority] || 0);
  if (pr !== 0) return pr;
  return (b.raisedMs || 0) - (a.raisedMs || 0);
}

module.exports = {
  TYPES,
  STATES,
  PRIORITY_RANK,
  INFO_PARAMETERS,
  CLEAR_REASONS,
  isTrip,
  isOpen,
  isConditionActive,
  needsAck,
  iso,
  priorityFor,
  categoryFor,
  recoveryFor,
  createEvent,
  mergeData,
  clearEvent,
  ackEvent,
  closeAtBoundary,
  toLegacyEvent,
  compareForDisplay
};
