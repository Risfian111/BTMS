'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { TelemetryDatabase, SCHEMA_VERSION } = require('../server/storage/database');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btms-db-test-'));
const sample = (seq, extra = {}) => ({
  deviceId: 'battery_6s',
  source: 'mqtt',
  seq,
  tArduino: seq * 1000,
  tServerMs: 1_000_000 + seq * 1000,
  pack: { voltage: 20.1, current: -8.8, power: -176.9, socIndicative: 95, ahSession: 0.01 * seq, whSession: 0.2 * seq, valid: true },
  voltage: { min: 3.34, minCell: 3, max: 3.36, maxCell: 1, delta: 0.02 },
  temp: { min: 29, minSensor: 1, max: 31, maxSensor: 4, avg: 30 },
  cells: Array.from({ length: 6 }, (_, i) => ({ index: i + 1, voltage: 3.35, voltageValid: true, temperature: 30 + i, temperatureValid: true })),
  ...extra
});

// ---------- Skema v2: tulis & baca ----------
{
  const file = path.join(dir, 'v2.sqlite');
  const db = new TelemetryDatabase(file);
  db.startSession({ id: 'S01', startedAt: new Date(1000).toISOString(), simulated: false,
    metadata: { cRate: '0.4C', cellSpacingMm: '18', workingFluid: 'Metanol', repetition: '1', currentSetpoint: 8.8 } });
  db.recordTelemetry(Buffer.from('{"sequence":1}'), sample(1), 'S01', { overall: 'WARNING', bmsTripped: false });
  db.recordTelemetry('{"sequence":2}', sample(2), 'S01', { overall: 'NORMAL' });
  db.saveEvent({ id: 'EV_0001', type: 'ALARM', parameter: 'ot', target: 'sensor4', actual: 46, threshold: 45,
    unit: 'degC', tStart: new Date(2000).toISOString(), tEnd: null }, { sessionId: 'S01' });
  // Event yang sama ditutup -> baris diperbarui, bukan dobel.
  db.saveEvent({ id: 'EV_0001', type: 'ALARM', parameter: 'ot', tStart: new Date(2000).toISOString(),
    tEnd: new Date(5000).toISOString() }, { sessionId: 'S01' });
  db.acknowledgeEvent('EV_0001');
  db.stopSession({ sessionId: 'S01', startedAt: new Date(1000).toISOString(), stoppedAt: new Date(9000).toISOString(),
    durationSec: 8, samples: { received: 2, lossPct: 0 }, energy: { ah: 0.02, wh: 0.4 },
    temperature: { max: 31, riseTotal: 1 }, voltage: { deltaMax: 0.02 }, eventCount: 1,
    metadata: { cRate: '0.4C' } }, []);

  const { freeBytes, ...stats } = db.getStats();
  assert.deepEqual(stats, { file, telemetrySamples: 2, sessions: 1 });
  assert.ok(freeBytes > 0);
  const [first] = db.listTelemetry(10, 'S01');
  assert.equal(first.telemetry.seq, 1);
  assert.equal(first.telemetry.pack.voltage, 20.1);
  assert.equal(first.telemetry.cells.length, 6);
  assert.equal(first.telemetry.status.overall, 'WARNING');
  assert.equal(first.telemetry.source, 'mqtt');

  const s = db.getSession('S01');
  assert.equal(s.metadata.workingFluid, 'Metanol');
  assert.equal(s.metadata.cellSpacingMm, 18);
  assert.equal(s.events.length, 1);
  assert.equal(s.events[0].tEnd, new Date(5000).toISOString());
  assert.equal(s.events[0].acknowledged, true);
  assert.equal(s.summary.energy.wh, 0.4);

  const page = db.queryTelemetry({ limit: 1, deviceId: 'battery_6s' });
  assert.equal(page.total, 2);
  assert.equal(page.rows[0].sequence, 2);
  assert.ok(db.telemetryHistory({ rangeSec: 0 }).points.length > 0);
  assert.equal(db.getOverview().devices[0].count, 2);

  // View siap baca bisa di-query.
  const raw = new Database(file, { readonly: true });
  assert.equal(raw.pragma('user_version', { simple: true }), SCHEMA_VERSION);
  assert.equal(raw.prepare('SELECT jumlah_sampel FROM v_sessions WHERE sesi = ?').pluck().get('S01'), 2);
  assert.equal(raw.prepare('SELECT sel6_c FROM v_cells_wide LIMIT 1').pluck().get(), 35);
  assert.equal(raw.prepare('SELECT payload FROM raw_frames WHERE sample_id = 1').pluck().get(), '{"sequence":1}');
  raw.close();
  db.close();
}

// ---------- Migrasi dari skema v1 (JSON per baris) ----------
{
  const file = path.join(dir, 'v1.sqlite');
  const v1 = new Database(file);
  v1.exec(`
    CREATE TABLE telemetry_samples (id INTEGER PRIMARY KEY, received_at TEXT NOT NULL, device_id TEXT,
      sequence INTEGER NOT NULL, uptime_ms INTEGER, session_id TEXT, raw_json TEXT NOT NULL, telemetry_json TEXT NOT NULL);
    CREATE TABLE test_sessions (session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, stopped_at TEXT,
      simulated INTEGER NOT NULL, metadata_json TEXT NOT NULL, summary_json TEXT);
    CREATE TABLE protection_events (session_id TEXT NOT NULL, event_id TEXT NOT NULL, event_json TEXT NOT NULL,
      PRIMARY KEY (session_id, event_id));
  `);
  const ins = v1.prepare('INSERT INTO telemetry_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run(7, new Date(1_001_000).toISOString(), 'simulator', 1, 1000, 'S09',
    JSON.stringify('{"s":1}'), JSON.stringify({ ...sample(1), deviceId: 'simulator', source: 'simulator' }));
  ins.run(8, new Date(1_002_000).toISOString(), null, 2, 2000, null, '{"s":2}', JSON.stringify({ ...sample(2), deviceId: null }));
  v1.close();

  const db = new TelemetryDatabase(file);
  assert.ok(db.backupPath && fs.existsSync(db.backupPath), 'cadangan v1 dibuat');
  assert.equal(db.getStats().telemetrySamples, 2);
  const rows = db.queryTelemetry({ limit: 10 }).rows;
  assert.deepEqual(rows.map((r) => r.id), [8, 7], 'sample_id lama dipertahankan');
  assert.equal(rows[1].telemetry.cells.length, 6);
  assert.equal(rows[1].sessionId, 'S09');
  const raw = new Database(file, { readonly: true });
  assert.equal(raw.prepare('SELECT payload FROM raw_frames WHERE sample_id = 7').pluck().get(), '{"s":1}');
  assert.equal(raw.prepare("SELECT simulated FROM test_sessions WHERE session_id = 'S09'").pluck().get(), 1);
  raw.close();
  db.close();

  // Dibuka lagi -> tidak migrasi ulang.
  const again = new TelemetryDatabase(file);
  assert.equal(again.backupPath, undefined);
  again.close();
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`SQLite telemetry storage (skema v${SCHEMA_VERSION} + migrasi v1): OK`);
