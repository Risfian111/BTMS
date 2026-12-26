'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionManager } = require('../../server/session/session');
const { RealtimeHub } = require('../../server/realtime/hub');
const { MqttTelemetryAdapter } = require('../../server/mqtt/telemetry');
const { TelemetryDatabase } = require('../../server/storage/database');

const metadata = { cRate: '0.4C', cellSpacingMm: 16, workingFluid: 'Aseton', repetition: 1 };

// Tidak ada socket jaringan atau broker. Hanya peristiwa in-process
// dengan dua klien, CSV dan SQLite khusus pengujian.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btms-session-'));
  const config = structuredClone(require('../../config').get());
  Object.assign(config.logging, {
    sessionIndex: path.join(dir, 'sessions.json'),
    logDir: path.join(dir, 'logs'),
    eventDir: path.join(dir, 'events'),
    validationDir: path.join(dir, 'validation')
  });
  const io = new EventEmitter();
  const sessions = new SessionManager(config);
  const dataSource = new MqttTelemetryAdapter(config);
  const database = new TelemetryDatabase(path.join(dir, 'isolated.sqlite'));
  const link = { state: 'ONLINE', lostPackets: 8, malformed: 2, stale: false };
  const protection = {
    resets: 0,
    resetSession() { this.resets++; },
    setLoadRequested(active) { this.requested = active; },
    getEvents: () => []
  };
  const ctx = {
    config, database, dataSource, sessions, protection, source: 'mqtt',
    getLinkStatus: () => ({ ...link }),
    buffer: { clear() {}, liveSnapshot() { return { series: {} }; } }
  };
  const hub = new RealtimeHub(io, ctx);
  t.after(() => {
    sessions.csv.close();
    database.close();
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('btms-session-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  function connect() {
    const socket = new EventEmitter();
    io.emit('connection', socket);
    return (name, payload) => {
      let response;
      socket.emit(name, payload, (res) => { response = res; });
      assert.ok(response, 'Socket tidak mengembalikan ACK');
      return response;
    };
  }
  const tick = (seq, uptime) => {
    const payload = {
      device_id: 'BTMS_ESP32S3', source: 'esp32_can', seq, uptime_ms: uptime,
      cell_voltages: Array(6).fill(3.2), temperatures_c: Array(6).fill(28),
      cell_voltage_valid: true, temperature_valid: Array(6).fill(true),
      total_cell_voltage: 19.2, pack_voltage_v: 19.2, pack_current_a: 10, pack_power_w: 192,
      shunt_voltage_mv: 7.5, ina_current_raw_a: 10, bms_current_a: -15.8,
      bms_current_valid: true, ina_pack_valid: true, ina_shunt_valid: true, can_connected: true
    };
    const d = dataSource.adapt(payload, sessions.active.startedMs + uptime);
    const status = { parameters: { ov: {}, uv: {}, oc: {}, ot: {} }, overall: 'NORMAL', bmsTripped: false };
    sessions.record(d, status);
    hub.broadcastTelemetry(d);
    return d;
  };
  return { ...ctx, dir, io, hub, link, connect, tick };
}

test('dua klien: start/stop tunggal, integrasi, CSV tanpa throttle, akhir sesi tetap ada', t => {
  const { hub, sessions, database, dataSource, protection, connect, tick, link } = fixture(t);
  const a = connect();
  const b = connect();
  assert.equal(a('session:start', {}).code, 'INVALID_METADATA');
  assert.equal(a('session:start', metadata).session.id, 'S01');
  assert.equal(protection.requested, false);
  assert.equal(tick(0, 0).pack.ahSession, null);
  assert.equal(b('session:start', metadata).code, 'SESSION_ACTIVE');
  assert.equal(protection.resets, 1);
  tick(1, 250);
  const latest = tick(2, 1000);
  assert.equal(sessions.csv.rows, 3);
  link.lostPackets += 1;
  const { summary } = b('session:stop', { id: 'S01' });
  assert.deepEqual(summary.storageErrors, []);
  assert.equal(summary.samples.lost, 1);
  assert.equal(summary.samples.malformed, 0);
  assert.equal(summary.samples.received, 3);
  // Nilai utama memakai INA226 EST; kanal mentah dan JK BMS tetap terpisah.
  const est = (10 + 0.0054175) * 1.57903;
  assert.ok(Math.abs(summary.energy.ah - est / 3600) < 1e-9);
  assert.ok(Math.abs(summary.energy.wh - est * 19.2 / 3600) < 1e-9);
  assert.ok(Math.abs(summary.integration.raw.ahDischarge - 10 / 3600) < 1e-9);
  assert.ok(Math.abs(summary.integration.bms.ahDischarge - 15.8 / 3600) < 1e-9);
  assert.equal(summary.current.inaRaw.avg, 10);
  assert.equal(summary.sensors.length, 6);
  assert.equal(summary.energy.ah, latest.energy.ahDischarge);
  assert.equal(a('session:stop').code, 'NO_SESSION');
  assert.equal(dataSource.snapshot().whDischarge, summary.energy.wh);
  assert.equal(hub.buildSnapshot().session.lastSummary.energy.wh, summary.energy.wh);
  assert.equal(database.getSession('S01').summary.energy.ah, summary.energy.ah);
  assert.equal(sessions.listSessions()[0].wh, summary.energy.wh);
  assert.equal(a('session:start', metadata).session.id, 'S02');
  assert.equal(dataSource.snapshot().ahDischarge, null);
  assert.equal(b('session:stop', { id: 'S01' }).code, 'SESSION_CHANGED');
  assert.equal(hub.stopSession('SHUTDOWN').stopReason, 'SHUTDOWN');
  assert.equal(database.getSession('S02').summary.energy.ah, null);
});

test('permintaan beban harus eksplisit, memiliki waktu perubahan dan direset saat abort', t => {
  const { connect, protection, sessions } = fixture(t);
  const client = connect();
  client('session:start', { ...metadata, loadRequested: true });
  assert.equal(protection.requested, false);
  assert.equal(client('session:load-requested', { active: 1 }).ok, false);
  assert.equal(client('session:load-requested', { active: true }).ok, true);
  assert.equal(client('session:load-requested', { active: true }).ok, true);
  assert.equal(protection.requested, true);
  const { summary } = client('session:abort');
  assert.equal(summary.stopReason, 'ABORTED');
  assert.equal(summary.loadTransitions.length, 1);
  assert.ok(Date.parse(summary.loadTransitions[0].at));
  assert.equal(protection.requested, false);
  assert.equal(sessions.getState().active, false);
  assert.equal(client('session:load-requested', { active: true }).code, 'NO_SESSION');
});

test('kegagalan start CSV, integrator atau SQLite tidak meninggalkan sesi setengah aktif', t => {
  const { sessions, database, hub, dataSource, protection } = fixture(t);
  for (const [component, method] of [[sessions.csv, 'open'], [dataSource, 'startSession'], [database, 'startSession']]) {
    const original = component[method];
    component[method] = () => { throw new Error('start gagal'); };
    assert.throws(() => hub.startSession(metadata), /start gagal/);
    assert.equal(sessions.active, null);
    assert.equal(sessions.csv.fd, null);
    assert.equal(dataSource.channels, null);
    assert.equal(protection.resets, 0);
    assert.deepEqual(sessions.listSessions(), []);
    component[method] = original;
  }
  assert.ok(hub.startSession(metadata).active);
  hub.stopSession();
});

test('indeks rusak tetap utuh, monitoring tersedia dan finalisasi database tetap diupayakan', t => {
  const { hub, sessions, database, connect } = fixture(t);
  const client = connect();
  client('session:start', metadata);
  fs.writeFileSync(sessions.indexPath, '[{"id":"S01"');
  const result = client('session:stop');
  assert.equal(result.code, 'FINALIZATION_FAILED');
  assert.deepEqual(result.summary.storageErrors, ['index']);
  assert.ok(database.getSession('S01').stoppedAt);
  assert.match(hub.buildSnapshot().indexError, /Indeks/);
  assert.equal(client('session:start', metadata).code, 'SESSION_INDEX_ERROR');
  assert.equal(fs.readFileSync(sessions.indexPath, 'utf8'), '[{"id":"S01"');
});

test('pemulihan nomor dari indeks renggang, berkas yatim, dan nomor SQLite', t => {
  const { hub, database, sessions, config } = fixture(t);
  fs.writeFileSync(sessions.indexPath, JSON.stringify([{ id: 'S03' }, { id: 'S11' }]));
  fs.mkdirSync(config.logging.logDir);
  const orphan = path.join(config.logging.logDir, 'S13_terputus.csv');
  fs.writeFileSync(orphan, 'data asli');
  assert.equal(hub.startSession(metadata).id, 'S14');
  hub.stopSession();
  database.nextSessionNumber = () => 20;
  assert.equal(hub.startSession(metadata).id, 'S20');
  hub.stopSession();
  assert.deepEqual(sessions.listSessions().map(s => s.id), ['S03', 'S11', 'S14', 'S20']);
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'data asli');
});

test('validasi memakai sampel asli server, tidak menerima data lama atau nilai sensor dari klien', t => {
  const { connect, tick, link } = fixture(t);
  const client = connect();
  client('session:start', metadata);
  assert.equal(client('validation:record', { vRef: 19 }).code, 'STALE_VALIDATION');
  tick(0, 0);
  const { entry } = client('validation:record', { iRef: 0.01, vRef: 19, iIna: 0, vIna: -10 });
  assert.equal(entry.iIna, 10);
  assert.equal(entry.vIna, 19.2);
  assert.equal(entry.iErrorPct, null);
  link.stale = true;
  assert.equal(client('validation:record', { vRef: 19 }).code, 'STALE_VALIDATION');
  assert.equal(client('session:stop').summary.validations.length, 1);
});
