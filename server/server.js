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

let config = configLoader.get();

// -- Pipeline -----------------------------------------------------------------
let validator = new Validator(config);
let deriver = new Deriver(config);
let protection = new ProtectionEngine(config);
const buffer = new SampleBuffer(config);
const sessions = new SessionManager(config);
const database = new TelemetryDatabase(process.env.BTMS_DB_PATH || config.database.path);
const serverPort = Number(process.env.PORT) || config.server.port;

// -- Sumber data --------------------------------------------------------------
const useSimulator = process.env.SIM === '1';
const source = useSimulator ? 'sim' : (process.env.BTMS_SOURCE || 'mqtt').toLowerCase();
const mqttConfig = {
  ...config,
  mqtt: {
    ...config.mqtt,
    url: process.env.MQTT_URL || config.mqtt.url,
    topic: process.env.MQTT_TOPIC || config.mqtt.topic,
    username: process.env.MQTT_USERNAME || '',
    password: process.env.MQTT_PASSWORD || ''
  }
};
const mqttAdapter = source === 'mqtt' ? new MqttTelemetryAdapter(config) : null;
const link = source === 'sim'
  ? new SerialSimulator(config, { current: Number(process.env.SIM_CURRENT) || 8.8,
                                  startDod: Number(process.env.SIM_START_DOD) || 0 })
  : source === 'mqtt' ? new MqttLink(mqttConfig) : new SerialLink(config);

// -- Konteks bersama ----------------------------------------------------------
const ctx = {
  get config() { return config; },
  buffer,
  sessions,
  database,
  protection,
  dataSource: mqttAdapter,
  source,
  get validator() { return validator; },
  getLinkStatus: () => link.getStatus(),
  applyConfig(fresh) {
    config = fresh;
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
} catch (err) {
  log.error('database', `gagal menyinkronkan riwayat sesi: ${err.message}`);
}

function onFrame(payload, receivedAt) {
  let raw;
  try {
    raw = parseFrame(payload, config.derived.cellCount);
  } catch (err) {
    if (err instanceof ParseError) {
      log.warn('pipeline', `frame ditolak: ${err.reason}`);
      return;
    }
    throw err;
  }

  link.noteSequence(raw.seq);

  const validated = validator.validate(raw, receivedAt);
  const derived = deriver.derive(validated);
  const status = protection.evaluate(derived);
  const telemetry = {
    ...derived,
    source: source === 'sim' ? 'simulator' : 'serial',
    deviceId: source === 'sim' ? 'simulator' : null
  };
  const sessionState = sessions.getState();
  try {
    database.recordTelemetry(
      payload,
      telemetry,
      sessionState.active ? sessionState.id : null,
      status
    );
  } catch (err) {
    log.error('database', `gagal menyimpan telemetry ${telemetry.source}: ${err.message}`);
  }

  buffer.push(telemetry);
  sessions.record(telemetry, status);

  if (status.newEvents.length || status.closedEvents.length) {
    persistEvents(status, telemetry);
    hub.broadcastEvents(status.newEvents, status.closedEvents);
    for (const e of status.newEvents) {
      log.warn('protect', `${e.type} ${e.parameter} @ ${e.target} = ` +
                          `${e.actual}${e.unit} (batas ${e.threshold})`);
    }
  }

  hub.broadcastTelemetry({
    ...telemetry,
    status,
    link: link.getStatus(),
    session: sessions.getState()
  });

  processed++;
}

link.on('frame', onFrame);
link.on('state', (status) => hub.broadcastLink(status));
link.on('stale', () => hub.broadcastLink(link.getStatus()));
link.on('notice', (msg) => hub.broadcastNotice(msg));
link.on('frameError', (e) => log.debug('serial', `frame rusak: ${e.reason}`));

if (source === 'mqtt') {
  link.on('message', (payload, receivedAt) => {
    let telemetry;
    try {
      telemetry = mqttAdapter.adapt(payload, receivedAt);
    } catch (err) {
      if (err instanceof MqttTelemetryError) {
        log.warn('mqtt', `telemetry ditolak: ${err.message}`);
        return;
      }
      throw err;
    }

    link.noteSequence(telemetry.seq);
    const status = protection.evaluate(telemetry);
    const sessionId = sessions.getState().active ? sessions.getState().id : null;
    try {
      database.recordTelemetry(payload, telemetry, sessionId, status);
    } catch (err) {
      log.error('database', `gagal menyimpan telemetry: ${err.message}`);
    }
    buffer.push(telemetry);
    sessions.record(telemetry, status);
    if (status.newEvents.length || status.closedEvents.length) {
      persistEvents(status, telemetry);
      hub.broadcastEvents(status.newEvents, status.closedEvents);
      for (const event of status.newEvents) {
        log.warn('protect', `${event.type} ${event.parameter} @ ${event.target} = ` +
                            `${event.actual}${event.unit} (batas ${event.threshold})`);
      }
    }
    hub.broadcastTelemetry({
      ...telemetry,
      status,
      link: link.getStatus(),
      session: sessions.getState()
    });
  });
}

// Status link disiarkan berkala agar indikator rate tetap hidup
// walau tidak ada perubahan state.
setInterval(() => hub.broadcastLink(link.getStatus()), 2000);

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
      const summary = sessions.stop(protection.getEvents(), link.getStatus());
      if (mqttAdapter) mqttAdapter.stopSession();
      try {
        database.stopSession(summary, summary.events);
      } catch (err) {
        log.error('database', `gagal menutup sesi database: ${err.message}`);
      }
      // Menunggu flush, kalau tidak baris terakhir CSV bisa hilang.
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
