'use strict';

/**
 * Entry point.
 *
 * File ini hanya MERAKIT modul, tidak memuat logika pengukuran apa pun.
 *
 *   MQTT    link -> ingest/mqtt-adapter -> mqtt/telemetry (measurement, sensors, session-energy)
 *   Serial  link -> parse -> validate -> derive
 *   keduanya -> protect -> SQLite + buffer + CSV sesi -> hub -> browser
 */

const path = require('path');

// Variabel dari .env (BTMS_AUTH_USER, BTMS_AUTH_PASS, MQTT_*, dll.).
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* .env opsional */ }

const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const configLoader = require('../config');
const log = require('./util/logger');
const { createAuth } = require('./util/auth');
const { createOriginPolicy } = require('./util/origin');

const { SerialLink } = require('./serial/port');
const { SerialSimulator } = require('./serial/simulator');
const { MqttLink } = require('./mqtt/link');
const { MqttTelemetryAdapter, MqttTelemetryError } = require('./mqtt/telemetry');
const { RejectLog } = require('./ingest/reject-log');
const { parseFrame, ParseError } = require('./pipeline/parse');
const { Validator } = require('./pipeline/validate');
const { Deriver } = require('./pipeline/derive');
const { ProtectionEngine } = require('./pipeline/protect');
const { SensorMonitor } = require('./pipeline/sensors');
const { loadSnapshot } = require('./domain/discharge');
const { SessionEnergy } = require('./domain/session-energy');
const { SampleBuffer } = require('./realtime/buffer');
const { RealtimeHub } = require('./realtime/hub');
const { SessionManager } = require('./session/session');
const { TelemetryDatabase } = require('./storage/database');
const { createApiRouter } = require('./routes/api');
const { createFilesRouter } = require('./routes/files');
const { createReprocessRouter } = require('./routes/reprocess');
const { runtime } = require('./runtime');

let { config, source, dbPath, mqtt } = runtime(configLoader.get());
const useSimulator = source === 'sim';
let storageError = null;

// -- Pipeline -----------------------------------------------------------------
const buffer = new SampleBuffer(config);
const sessions = new SessionManager(config);
const database = new TelemetryDatabase(dbPath);
const rejects = new RejectLog(database, config.ingest.rejectLog);
const serverPort = Number(process.env.PORT) || config.server.port;

let serialMonitor;
let validator;
let deriver;
let protection;
let mqttAdapter;
let energy;

/** Semua modul yang menyimpan konfigurasi dibuat ulang bersama, tidak pernah sebagian. */
function build() {
  serialMonitor = new SensorMonitor(config);
  validator = new Validator(config);
  deriver = new Deriver(config);
  protection = new ProtectionEngine(config);
  mqttAdapter = source === 'mqtt' ? new MqttTelemetryAdapter(config, { onReject: recordReject }) : null;
  energy = mqttAdapter || new SessionEnergy(config);
}
build();

function recordReject(entry) {
  try { rejects.record({ ...entry, sessionId: sessions.active?.id ?? null }); }
  catch (err) { log.error('database', `gagal mencatat payload yang ditolak (${err.code || 'IO'})`); }
}

// -- Sumber data --------------------------------------------------------------
const link = source === 'sim'
  ? new SerialSimulator(config, { current: Number(process.env.SIM_CURRENT) || 8.8,
                                  startDod: Number(process.env.SIM_START_DOD) || 0 })
  : source === 'mqtt' ? new MqttLink({ mqtt }) : new SerialLink(config);

// -- Konteks bersama ----------------------------------------------------------
const ctx = {
  get config() { return config; },
  buffer,
  sessions,
  database,
  get protection() { return protection; },
  get dataSource() { return energy; },
  source,
  get validator() { return validator; },
  persistEvents,
  getLinkStatus() {
    const info = link.getStatus();
    const input = mqttAdapter?.getStats();
    const communicationState = source === 'mqtt' && !info.connected ? 'MQTT_OFFLINE'
      : info.stale ? 'DATA_STALE' : info.state;
    return {
      ...info, communicationState, database: storageError ? 'ERROR' : 'ONLINE', storageError,
      ...(input && {
        lostPackets: input.lostPackets, duplicates: input.duplicates, malformed: input.rejected,
        invalidFrames: input.rejected + input.dropped, dropped: input.dropped,
        outOfOrder: input.outOfOrder, reboots: input.reboots, deviceId: input.deviceId
      })
    };
  },
  applyConfig(fresh) {
    persistEvents(protection.closeAll('Ditutup karena konfigurasi dimuat ulang.'), null);
    config = runtime(fresh).config;
    sessions.cfg = sessions.csv.cfg = sessions.summary.cfg = config;
    build();
  }
};

// -- HTTP ---------------------------------------------------------------------
const auth = createAuth();
const origins = createOriginPolicy();
const app = express();
app.disable('x-powered-by');
app.use(origins.middleware);
app.use(auth.middleware);
app.use(express.json({ limit: '64kb' }));
app.get('/vendor/chart.umd.js', (req, res) => res.sendFile(path.join(__dirname, '../node_modules/chart.js/dist/chart.umd.js')));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/api', createApiRouter(ctx));
app.use('/api/files', createFilesRouter(config));
app.use('/api/reprocess', createReprocessRouter(ctx));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
    return res.status(err.status || 400).json({ ok: false, error: 'Isi permintaan tidak dapat dibaca' });
  }
  log.error('http', err.message);
  res.status(500).json({ ok: false, error: 'kesalahan internal server' });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: origins.extra.length ? origins.extra : false },
  allowRequest: (req, done) => (origins.allowed(req) ? auth.allowRequest(req, done) : done(null, false))
});
const hub = new RealtimeHub(io, ctx);
ctx.latest = () => hub.lastTelemetry;

// -- Penyimpanan event ----------------------------------------------------------

/** Event langsung ditulis saat dibuka dan ditutup, bukan menunggu sesi berakhir. */
function persistEvents(events, sessionId = sessions.active?.id ?? null) {
  const deviceId = hub?.lastTelemetry?.deviceId ?? null;
  for (const e of events || []) {
    try { database.saveEvent(e, { sessionId, deviceId }); }
    catch (err) { log.error('database', `gagal menyimpan event ${e.id}: ${err.message}`); }
  }
}

function publishEvents({ newEvents, closedEvents }) {
  if (!newEvents.length && !closedEvents.length) return;
  persistEvents(newEvents);
  persistEvents(closedEvents);
  hub.broadcastEvents(newEvents, closedEvents);
}

// -- Pemrosesan frame ---------------------------------------------------------

/** Jalur serial lama: arus discharge negatif, belum memiliki kanal kompensasi. */
function onFrame(payload, receivedAt) {
  let parsed;
  try {
    parsed = parseFrame(payload, config.derived.cellCount);
  } catch (err) {
    if (err instanceof ParseError) {
      log.warn('pipeline', `frame ditolak: ${err.reason}`);
      return;
    }
    throw err;
  }

  link.noteSequence(parsed.seq);
  const derived = deriver.derive(validator.validate(parsed, receivedAt));
  const telemetry = {
    ...derived, source: useSimulator ? 'simulator' : 'serial',
    deviceId: useSimulator ? 'simulator' : null
  };
  const { pack } = derived;
  const flip = (x) => (x == null ? null : x === 0 ? 0 : -x);
  const selected = flip(pack.current);
  const bms = flip(derived.bms.current);
  const power = selected !== null && pack.voltage !== null ? selected * pack.voltage : null;
  telemetry.current = {
    raw: pack.current, rawSource: 'SERIAL', compensated: null, signedBms: derived.bms.current,
    rawNormalized: selected, compensatedNormalized: null, ina: selected, bms, selected,
    method: 'SERIAL_LEGACY', magnitude: selected === null ? null : Math.abs(selected),
    signKnown: true, polarityMismatch: false, overflow: false,
    polarity: { ina: -1, bms: -1, source: 'CONFIG' }, differenceA: null, deviationPct: null,
    rawPowerW: power, compensatedPowerW: null, bmsPowerW: null,
    direction: selected === null ? 'UNKNOWN' : Math.abs(selected) <= config.integration.deadbandA ? 'IDLE'
      : selected > 0 ? 'DISCHARGING' : 'CHARGING',
    cRate: selected === null ? null : Math.abs(selected) / config.battery.effectiveCapacityAh
  };
  telemetry.energy = energy.update(receivedAt, { raw: selected, selected, bms }, pack.voltage, null, 'SERIAL_LEGACY');
  Object.assign(telemetry.pack, {
    current: selected, power,
    ahSession: telemetry.energy?.ahDischarge ?? null, whSession: telemetry.energy?.whDischarge ?? null,
    socIndicative: derived.bms.soc ?? null
  });
  serialMonitor.update(telemetry);
  accept(payload, telemetry);
}

/** Satu jalur untuk semua sumber: proteksi, SQLite, CSV, lalu browser. */
function accept(payload, telemetry) {
  telemetry.processingVersion = config.meta.processingVersion;
  telemetry.communication = ctx.getLinkStatus();
  telemetry.load = loadSnapshot(config, sessions.active?.metadata, telemetry);
  const status = protection.evaluate(telemetry);
  const failed = [];
  try {
    database.recordTelemetry(payload, telemetry, sessions.active?.id ?? null, status);
  } catch (err) {
    failed.push('SQLite');
    log.error('database', `gagal menyimpan telemetri (${err.code || 'IO'})`);
  }
  buffer.push(telemetry);
  try {
    sessions.record(telemetry, status);
  } catch (err) {
    failed.push('CSV');
    log.error('csv', `gagal menyimpan sampel (${err.code || 'IO'})`);
  }
  const previous = storageError;
  storageError = failed.length ? failed.join(', ') : null;
  // Pemberitahuan sekali saat gangguan mulai atau pulih, bukan setiap detik.
  if (storageError !== previous) {
    hub.broadcastNotice(storageError ? `Sampel gagal disimpan ke ${storageError}. Periksa ruang dan izin penyimpanan.`
      : 'Penyimpanan kembali normal.');
  }
  publishEvents(status);
  hub.broadcastTelemetry({ ...telemetry, status, link: ctx.getLinkStatus(), session: sessions.getState() });
}

/**
 * Jalur MQTT menghitung celah dari uptime perangkat, sehingga putusnya broker
 * tidak perlu memutus integrasi secara terpisah. Jalur serial tidak punya
 * waktu perangkat yang sebanding.
 */
function onInterrupted() {
  if (!mqttAdapter) energy.markBreak();
  protection.interrupt();
}

link.on('frame', onFrame);
link.on('state', (status) => {
  if (status.state !== 'ONLINE') onInterrupted();
  hub.broadcastLink(ctx.getLinkStatus());
});
link.on('stale', () => { onInterrupted(); hub.broadcastLink(ctx.getLinkStatus()); });
link.on('notice', (msg) => hub.broadcastNotice(msg));
link.on('frameError', () => energy.markBreak());
if (mqttAdapter) {
  link.on('message', (payload, receivedAt) => {
    try {
      const telemetry = mqttAdapter.adapt(payload, receivedAt);
      if (!telemetry) return;
      link.noteSequence(telemetry.seq);
      accept(payload, telemetry);
    } catch (err) {
      if (!(err instanceof MqttTelemetryError)) throw err;
      log.warn('mqtt', err.code);
    }
  });
}

// Status link disiarkan berkala agar indikator rate dan kesegaran tetap hidup
// walau tidak ada perubahan state.
let wasStale = false;
setInterval(() => {
  const status = ctx.getLinkStatus();
  if (status.stale && !wasStale) onInterrupted();
  wasStale = status.stale === true;
  publishEvents(protection.communication(status));
  hub.broadcastLink(status);
}, 1000);

// -- Boot ---------------------------------------------------------------------

/**
 * Dijalankan setelah port diperoleh. Server kedua yang tidak sengaja
 * dinyalakan berhenti di EADDRINUSE sebelum menyentuh sesi yang sedang aktif.
 */
function recover() {
  try {
    database.syncSessions(sessions.listSessions());
    const orphans = database.closeInterruptedEvents();
    if (orphans) log.warn('database', `${orphans} event dari proses sebelumnya ditutup pada sampel terakhir`);
    for (const summary of database.recoverInterrupted((session, samples) => sessions.recover(session, samples))) {
      sessions._appendIndex(summary);
      sessions.lastSummary = summary;
      log.warn('session', `${summary.sessionId} terputus. Data terakhir dipertahankan tanpa melanjutkan integrasi.`);
    }
  } catch (err) {
    log.error('database', `gagal menyinkronkan riwayat sesi: ${err.message}`);
  }
}

server.on('error', (err) => {
  log.error('server', err.code === 'EADDRINUSE'
    ? `port ${serverPort} sudah dipakai. Tutup server BTMS yang masih berjalan atau atur PORT di .env.` : err.message);
  database.close();
  process.exit(1);
});

server.listen(serverPort, config.server.host, async () => {
  recover();
  const { thresholds: th } = config;
  log.info('server', `${config.meta.projectName} v${config.meta.serverVersion}`);
  log.info('server', `http://localhost:${serverPort}`);
  log.info('server', `sel: ${config.derived.cellCount}  OV=${th.cellOverVoltage} UV=${th.cellUnderVoltage} ` +
                     `OC=${th.overCurrent} OT=${th.overTemperature}`);
  if (source === 'mqtt') {
    log.info('server', `arus: ${config.current.inaHeadline === 'raw' ? 'INA226 mentah' : 'INA226 EST'}, ` +
      `kompensasi ${config.current.r100.version} ${config.current.r100.mode} ` +
      `${config.current.r100.verified ? 'VERIFIED' : 'UNVERIFIED'}, polaritas INA226 ${config.current.polarity.ina}`);
  }

  const { freeBytes: free } = database.getStats();
  if (free !== null && free < 1073741824) {
    log.warn('server', `ruang disk tersisa ${Math.round(free / 1048576)} MB. Kosongkan disk sebelum pengujian panjang.`);
  }

  if (useSimulator) {
    log.warn('server', '=============================================');
    log.warn('server', ' MODE SIMULASI AKTIF — DATA BUKAN PENGUKURAN ');
    log.warn('server', '=============================================');
  }
  if (source === 'serial') await link.start();
  else link.start();
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.info('server', `${signal} diterima, menutup`);
  try {
    if (sessions.getState().active) {
      hub.stopSession('SHUTDOWN');
      await sessions.whenFlushed();
      log.info('server', 'sesi aktif ditutup dan CSV disimpan');
    }
    persistEvents(protection.closeAll('Server dihentikan. Kejadian mungkin masih berlangsung.'), null);
    rejects.flush();
  } catch (err) {
    log.error('server', `gagal menutup sesi: ${err.message}`);
  }
  link.stop();
  io.close();
  database.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = { app, server };
