'use strict';

/**
 * Entry point.
 *
 * File ini hanya MERAKIT modul, tidak memuat logika pengukuran apa pun.
 * Aliran datanya bisa ditunjuk baris per baris saat sidang:
 *
 *   serial -> frame -> parse -> validate -> derive -> protect
 *          -> buffer + session/csv -> hub -> browser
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

const { SerialLink } = require('./serial/port');
const { SerialSimulator } = require('./serial/simulator');
const { MqttLink } = require('./mqtt/link');
const { MqttTelemetryAdapter, MqttTelemetryError } = require('./mqtt/telemetry');
const { parseFrame, ParseError } = require('./pipeline/parse');
const { Validator } = require('./pipeline/validate');
const { Deriver } = require('./pipeline/derive');
const { ProtectionEngine } = require('./pipeline/protect');
const { SampleBuffer } = require('./realtime/buffer');
const { RealtimeHub } = require('./realtime/hub');
const { SessionManager } = require('./session/session');
const { TelemetryDatabase } = require('./storage/database');
const { createApiRouter } = require('./routes/api');
const { createFilesRouter } = require('./routes/files');

const { runtime } = require('./runtime');
const { SensorMonitor } = require('./pipeline/sensors');
const { loadSnapshot } = require('./domain/discharge');
const { SessionEnergy } = require('./domain/session-energy');
let { config, source, dbPath, mqtt } = runtime(configLoader.get());
const useSimulator = source === 'sim';
let storageError = null;

// -- Pipeline -----------------------------------------------------------------
let serialMonitor = new SensorMonitor(config);
let validator = new Validator(config);
let deriver = new Deriver(config);
let protection = new ProtectionEngine(config);
const buffer = new SampleBuffer(config);
const sessions = new SessionManager(config);
const database = new TelemetryDatabase(dbPath);
const serverPort = Number(process.env.PORT) || config.server.port;

// -- Sumber data --------------------------------------------------------------
let mqttAdapter = source === 'mqtt' ? new MqttTelemetryAdapter(config) : null;
let energy = mqttAdapter || new SessionEnergy(config);
const link = source === 'sim'
  ? new SerialSimulator(config, { current: Number(process.env.SIM_CURRENT) || 8.8,
                                  startDod: Number(process.env.SIM_START_DOD) || 0 })
  : source === 'mqtt' ? new MqttLink({mqtt}) : new SerialLink(config);

// -- Konteks bersama ----------------------------------------------------------
const ctx = {
  get config() { return config; },
  buffer,
  sessions,
  database,
  protection,
  get dataSource() { return energy; },
  source,
  get validator() { return validator; },
  getLinkStatus() {
    const info = link.getStatus();
    const input = mqttAdapter?.getStats();
    const communicationState = info.stale ? 'DATA_STALE' :
      source === 'mqtt' && !info.connected ? 'MQTT_OFFLINE' : info.state;
    return { ...info, communicationState, database: storageError ? 'ERROR' : 'ONLINE', ...(input && {
      lostPackets:input.lostPackets, duplicates:input.duplicates, malformed:input.rejected, invalidFrames:input.rejected + input.dropped,
      dropped:input.dropped, outOfOrder:input.outOfOrder, reboots:input.reboots
    }) };
  },
  applyConfig(fresh) {
    config = runtime(fresh).config;
    sessions.cfg = sessions.csv.cfg = sessions.summary.cfg = config;
    mqttAdapter = source === 'mqtt' ? new MqttTelemetryAdapter(config) : null;
    energy = mqttAdapter || new SessionEnergy(config);
    serialMonitor = new SensorMonitor(config);
    validator = new Validator(fresh);
    deriver = new Deriver(fresh);
    protection = new ProtectionEngine(fresh);
    ctx.protection = protection;
  }
};

// -- HTTP ---------------------------------------------------------------------
const auth = createAuth();
const app = express();
app.use(auth.middleware);
app.use(express.json());
app.get('/vendor/chart.umd.js', (req, res) => res.sendFile(path.join(__dirname, '../node_modules/chart.js/dist/chart.umd.js')));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/api', createApiRouter(ctx));
app.use('/api/files', createFilesRouter(config));

app.use((err, req, res, next) => {
  log.error('http', err.message);
  res.status(500).json({ error: 'kesalahan internal server' });
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, allowRequest: auth.allowRequest });
const hub = new RealtimeHub(io, ctx);
ctx.latest = () => hub.lastTelemetry;

// -- Pemrosesan frame ---------------------------------------------------------
let processed = 0;

/** Event proteksi langsung ditulis ke database saat dibuka/ditutup. */
function persistEvents(status, telemetry) {
  const state = sessions.getState();
  const ctxEvent = { sessionId: state.active ? state.id : null, deviceId: telemetry.deviceId ?? null };
  for (const e of [...status.newEvents, ...status.closedEvents]) {
    try {
      database.saveEvent(e, ctxEvent);
    } catch (err) {
      log.error('database', `gagal menyimpan event ${e.id}: ${err.message}`);
    }
  }
}

// Riwayat sesi lama (data/sessions.json) disalin ke database bila belum ada.
try {
  database.syncSessions(sessions.listSessions());
  for (const summary of database.recoverInterrupted()) {
    sessions._appendIndex(summary);
    sessions.lastSummary = summary;
    log.warn('session', summary.sessionId + ' terputus. Data terakhir dipertahankan tanpa melanjutkan integrasi.');
  }
} catch (err) {
  log.error('database', `gagal menyinkronkan riwayat sesi: ${err.message}`);
}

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

  const validated = validator.validate(parsed, receivedAt);
  const derived = deriver.derive(validated);
  const telemetry = {
    ...derived, source: useSimulator ? 'simulator' : 'serial',
    deviceId: useSimulator ? 'simulator' : null
  };
  // Jalur serial lama mengukur discharge negatif.
  const raw = derived.pack.current;
  const selected = raw == null ? null : -raw;
  const bms = derived.bms.current == null ? null : -derived.bms.current;
  telemetry.current = {raw, selected, bms, signedBms:derived.bms.current, compensated:null, method:'SERIAL_LEGACY',
    direction:selected == null ? 'UNKNOWN' : selected > 0 ? 'DISCHARGING' : selected < 0 ? 'CHARGING' : 'IDLE',
    cRate:selected == null ? null : Math.abs(selected)/config.battery.effectiveCapacityAh};
  telemetry.energy = energy.update(receivedAt, {raw:selected,selected,bms}, derived.pack.voltage, null, 'SERIAL_LEGACY');
  Object.assign(telemetry.pack, {current:selected, power:selected !== null && derived.pack.voltage !== null ? selected * derived.pack.voltage : null,
    ahSession:telemetry.energy?.ahDischarge ?? null, whSession:telemetry.energy?.whDischarge ?? null,
    socIndicative:derived.bms.soc ?? null});
  serialMonitor.update(telemetry);
  accept(payload, telemetry);
}

function accept(payload, telemetry) {
  telemetry.processingVersion = config.meta.processingVersion;
  telemetry.communication = ctx.getLinkStatus();
  telemetry.load = loadSnapshot(config, sessions.active?.metadata, telemetry);
  const status = protection.evaluate(telemetry);
  const sessionId = sessions.active?.id ?? null;
  try {
    database.recordTelemetry(payload, telemetry, sessionId, status);
    storageError = null;
  } catch (err) {
    storageError = err.code || 'STORAGE';
    log.error('database', 'gagal menyimpan telemetri', storageError);
    hub.broadcastNotice('Gagal menyimpan sampel SQLite. Periksa media penyimpanan.');
  }
  buffer.push(telemetry);
  try { sessions.record(telemetry, status); }
  catch (err) {
    storageError = 'CSV';
    log.error('csv', 'gagal menyimpan sampel', err.code);
    hub.broadcastNotice('Gagal menyimpan sampel CSV.');
  }
  if (status.newEvents.length || status.closedEvents.length) {
    persistEvents(status, telemetry);
    hub.broadcastEvents(status.newEvents, status.closedEvents);
  }
  hub.broadcastTelemetry({ ...telemetry, status, link:ctx.getLinkStatus(), session:sessions.getState() });
  processed++;
}

link.on('frame', onFrame);
link.on('state', status => {
  if (status.state !== 'ONLINE') {
    energy.markBreak();
    protection.interrupt?.();
  }
  hub.broadcastLink(ctx.getLinkStatus());
});
link.on('stale', () => { energy.markBreak(); hub.broadcastLink(ctx.getLinkStatus()); });
link.on('notice', msg => hub.broadcastNotice(msg));
link.on('frameError', () => energy.markBreak());
if (source === 'mqtt') {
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

// Status link disiarkan berkala agar indikator rate tetap hidup
// walau tidak ada perubahan state.
setInterval(() => {
  const status = ctx.getLinkStatus();
  if (status.stale) { energy.markBreak(); protection.interrupt?.(); }
  const events = protection.communication(status);
  if (events.newEvents.length || events.closedEvents.length) {
    persistEvents(events,hub.lastTelemetry ?? {});
    hub.broadcastEvents(events.newEvents,events.closedEvents);
  }
  hub.broadcastLink(status);
}, 1000);

// -- Boot ---------------------------------------------------------------------
server.listen(serverPort, config.server.host, async () => {
  log.info('server', `${config.meta.projectName} v${config.meta.serverVersion}`);
  log.info('server', `http://localhost:${serverPort}`);
  log.info('server', `sel: ${config.derived.cellCount}  ` +
                     `OV=${config.thresholds.cellOverVoltage} ` +
                     `UV=${config.thresholds.cellUnderVoltage} ` +
                     `OC=${config.thresholds.overCurrent} ` +
                     `OT=${config.thresholds.overTemperature}`);

  if (useSimulator) {
    log.warn('server', '=============================================');
    log.warn('server', ' MODE SIMULASI AKTIF — DATA BUKAN PENGUKURAN ');
    log.warn('server', '=============================================');
    link.start();
  } else {
    if (source === 'mqtt') link.start();
    else await link.start();
  }
});

async function shutdown(signal) {
  log.info('server', `${signal} diterima, menutup`);
  try {
    if (sessions.getState().active) {
      hub.stopSession('SHUTDOWN');
      await sessions.whenFlushed();
      log.info('server', 'sesi aktif ditutup dan CSV disimpan');
    }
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
