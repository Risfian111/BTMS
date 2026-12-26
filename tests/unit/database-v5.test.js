'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { TelemetryDatabase } = require('../../server/storage/database');
const { FIELDS, CELL_FIELDS } = require('../../server/storage/measurement-columns');
const { RejectLog } = require('../../server/ingest/reject-log');
const { SessionManager } = require('../../server/session/session');
const { measurements } = require('../../server/export/measurements');
const { Bench, frame, realFrames, tempDir, T0 } = require('../helpers/frames');

const columns = (db, table) => db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table);
const meta = { wirewoundCount: 2, resistorNominalOhm: 3.3, resistorPowerRatingW: 100, cellSpacingMm: 16, workingFluid: 'Aseton', repetition: 1 };

function openDb(t) {
  let db = null;
  const file = path.join(tempDir(t, () => db?.close()), 'uji.sqlite');
  db = new TelemetryDatabase(file);
  return { db, file };
}

test('setiap kolom pengukuran dipetakan ke nilai yang benar-benar ada pada telemetri', (t) => {
  const { db } = openDb(t);
  const handled = ['sample_id', 'calibration_id', 'warnings'];
  assert.deepEqual([...FIELDS.map((f) => f.column), ...handled].sort(), columns(db.db, 'measurement_samples').sort());
  const cells = columns(db.db, 'cell_readings');
  for (const f of CELL_FIELDS) assert.ok(cells.includes(f.column), f.column);
  // Salah ketik pada jalur objek akan menghasilkan undefined dan tersimpan sebagai NULL tanpa pesan.
  const bench = new Bench({}, { meta });
  bench.adapter.startSession({ metadata: {}, startedMs: T0 });
  const sample = bench.run(3, { amps: 10 });
  Object.assign(sample, { processingVersion: 'x', communication: { state: 'ONLINE', lostPackets: 0, duplicates: 0, invalidFrames: 0 } });
  const missing = FIELDS.filter((f) => f.path.reduce((o, key) => o?.[key], sample) === undefined).map((f) => f.path.join('.'));
  assert.deepEqual(missing, []);
  const lost = CELL_FIELDS.filter((f) => sample.cells[0][f.path[0]] === undefined).map((f) => f.column);
  assert.deepEqual(lost, []);
});

test('baris ekspor dari SQLite sama dengan baris saat direkam', (t) => {
  const { db } = openDb(t);
  const bench = new Bench({ current: { polarity: { ina: 'discharge_negative' } } }, { meta });
  bench.adapter.startSession({ metadata: { initialSocPct: 80 }, startedMs: T0 });
  // Bagian S06 yang memuat awal tanpa JK, pemasangan beban, dan TT01 yang mengambang.
  const rows = realFrames('s06_raw_frames').slice(0, 160);
  const live = [];
  for (const row of rows) {
    const sample = bench.send(row.payload, row.ts_ms);
    sample.communication = { state: 'ONLINE', lostPackets: 1, duplicates: 2, invalidFrames: 3 };
    sample.processingVersion = '2.1.0';
    db.recordTelemetry(row.payload, sample, 'S01', sample.status);
    live.push(JSON.parse(JSON.stringify(measurements(sample, sample.status))));
  }
  const stored = db.listTelemetry(1000, 'S01');
  assert.equal(stored.length, rows.length);
  stored.forEach((row, i) => {
    const again = JSON.parse(JSON.stringify(measurements(row.telemetry, row.telemetry.status)));
    assert.deepEqual(again, live[i], `sampel ${i}`);
  });
  assert.equal(db.db.prepare('SELECT payload FROM raw_frames WHERE sample_id = 1').pluck().get(), rows[0].payload);
  // Model kompensasi tidak diulang pada setiap sampel.
  assert.ok(db.db.prepare('SELECT COUNT(*) FROM calibration_profiles').pluck().get() <= 3);
});

test('invalid tersimpan sebagai NULL, nol terukur tersimpan sebagai nol', (t) => {
  const { db } = openDb(t);
  const bench = new Bench();
  const zero = bench.send(frame(1, { shunt_voltage_mv: 0, pack_current_a: 0 }));
  const failed = bench.send(frame(2, { ina_pack_valid: false, ina_shunt_valid: false, pack_current_a: 0, bms_current_valid: false, bms_current_a: 0 }));
  for (const s of [zero, failed]) db.recordTelemetry(s.rawPayload, s, null, s.status);
  const rows = db.db.prepare('SELECT ina_raw_signed_a, bms_signed_a, valid_ina_current, valid_bms_current FROM measurement_samples ORDER BY sample_id').all();
  assert.deepEqual(rows[0], { ina_raw_signed_a: 0, bms_signed_a: 0, valid_ina_current: 1, valid_bms_current: 1 });
  assert.deepEqual(rows[1], { ina_raw_signed_a: null, bms_signed_a: null, valid_ina_current: 0, valid_bms_current: 0 });
});

test('migrasi v2: baris lama identik, cadangan utuh, pembukaan kedua tidak mengubah apa pun', (t) => {
  const file = path.join(tempDir(t), 'btms.sqlite');
  const old = new Database(file);
  old.exec(fs.readFileSync(path.join(__dirname, '../../server/storage/schema.sql'), 'utf8'));
  old.pragma('user_version = 2');
  old.pragma('journal_mode = WAL');
  old.exec("INSERT INTO devices VALUES ('BTMS_ESP32S3','mqtt',1,9); INSERT INTO test_sessions (session_id, started_at, c_rate) VALUES ('S06', 1, '0.4C')");
  const sample = old.prepare('INSERT INTO telemetry_samples (sample_id, ts_ms, device_id, session_id, seq, uptime_ms, pack_current, ah_session, valid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)');
  const cell = old.prepare('INSERT INTO cell_readings (sample_id, cell_index, voltage, voltage_valid, temperature, temperature_valid) VALUES (?, ?, ?, 1, ?, 1)');
  const raw = old.prepare('INSERT INTO raw_frames VALUES (?, ?)');
  const source = realFrames('s06_raw_frames').slice(100, 140);
  source.forEach((row, i) => {
    const p = JSON.parse(row.payload);
    sample.run(i + 1, row.ts_ms, 'BTMS_ESP32S3', 'S06', p.seq, p.uptime_ms, p.pack_current_a, 0);
    p.cell_voltages.forEach((v, k) => cell.run(i + 1, k + 1, v, p.temperatures_c[k]));
    raw.run(i + 1, row.payload);
  });
  old.exec("INSERT INTO protection_events (event_id, session_id, type, parameter, started_at) VALUES ('EV_0001','S06','BMS_TRIP','trip',5)");
  const tables = ['devices', 'test_sessions', 'telemetry_samples', 'cell_readings', 'raw_frames', 'protection_events'];
  const before = Object.fromEntries(tables.map((name) => [name, { cols: columns(old, name), rows: old.prepare(`SELECT * FROM ${name}`).all() }]));
  old.close();

  const db = new TelemetryDatabase(file);
  const copy = new Database(db.backupPath, { readonly: true });
  for (const name of tables) {
    const { cols, rows } = before[name];
    assert.deepEqual(db.db.prepare(`SELECT ${cols.join(', ')} FROM ${name}`).all(), rows, name);
    assert.deepEqual(copy.prepare(`SELECT * FROM ${name}`).all(), rows, 'cadangan ' + name);
  }
  copy.close();
  assert.equal(db.db.pragma('user_version', { simple: true }), 5);
  assert.match(path.basename(db.backupPath), /^btms\.v2-backup-\d{8}T\d{6}\.sqlite$/);
  // Baris lama tidak diberi label metode baru dan terbaca apa adanya.
  const [row] = db.listTelemetry(1, 'S06');
  assert.equal(row.telemetry.current, undefined);
  assert.equal(db.db.prepare('SELECT COUNT(*) FROM telemetry_samples WHERE current_method IS NOT NULL').pluck().get(), 0);
  const count = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('backup')).length;
  db.close();
  new TelemetryDatabase(file).close();
  assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('backup')).length, count);
});

test('database v5 yang sempat dibuka program lama dimigrasikan lagi tanpa mengubah baris', (t) => {
  const file = path.join(tempDir(t), 'btms.sqlite');
  const first = new TelemetryDatabase(file);
  const bench = new Bench();
  for (let k = 0; k < 5; k++) {
    const payload = frame(k, { amps: 10 });
    const sample = bench.send(payload);
    first.recordTelemetry(payload, sample, null, sample.status);
  }
  first.close();
  // Program lama tidak menolak skema 5. Nomor versi ditulis ulang menjadi 2, lalu arus mentah direkam tanpa metode.
  const tables = ['telemetry_samples', 'measurement_samples', 'cell_readings', 'raw_frames', 'calibration_profiles'];
  const dump = (db) => tables.map((name) => db.prepare(`SELECT * FROM ${name}`).all());
  const old = new Database(file);
  old.pragma('user_version = 2');
  old.prepare("INSERT INTO telemetry_samples (ts_ms, device_id, seq, uptime_ms, pack_current, valid) VALUES (?, 'BTMS_ESP32S3', 9, 69000, 6.33, 1)")
    .run(T0 + 69000);
  const before = dump(old);
  old.close();

  const db = new TelemetryDatabase(file);
  const after = dump(db.db);
  const version = db.db.pragma('user_version', { simple: true });
  const methods = db.db.prepare('SELECT current_method FROM telemetry_samples ORDER BY sample_id').pluck().all();
  db.close();
  assert.deepEqual(after, before);
  assert.equal(version, 5);
  assert.ok(fs.existsSync(db.backupPath));
  assert.deepEqual(methods, [...Array(5).fill('INA_EST'), null]);
});

test('skema yang lebih baru ditolak tanpa mengubah berkas', (t) => {
  const file = path.join(tempDir(t), 'baru.sqlite');
  const db = new Database(file);
  db.exec('CREATE TABLE telemetry_samples (x)');
  db.pragma('user_version = 99');
  db.close();
  assert.throws(() => new TelemetryDatabase(file), /lebih baru/);
  const again = new Database(file, { readonly: true });
  assert.equal(again.pragma('user_version', { simple: true }), 99);
  again.close();
});

test('sambung ulang tidak menggandakan baris, rollover seq tidak dianggap duplikat', (t) => {
  const { db, file } = openDb(t);
  const store = (target, bench, k) => {
    const s = bench.send(frame(k));
    if (s) target.recordTelemetry(s.rawPayload, s, null, s.status);
  };
  const bench = new Bench();
  for (let k = 0; k < 600; k++) store(db, bench, k);
  store(db, bench, 599);
  assert.equal(db.getStats().telemetrySamples, 600);
  db.close();
  // Server dinyalakan ulang; broker mengirim lagi payload terakhir.
  const again = new TelemetryDatabase(file);
  const fresh = new Bench();
  store(again, fresh, 599);
  store(again, fresh, 600);
  assert.equal(again.getStats().telemetrySamples, 601);
  again.close();
});

test('payload ditolak dicatat dengan alasan dan dibatasi per menit', (t) => {
  const { db } = openDb(t);
  const log = new RejectLog(db, { enabled: true, maxPerMinute: 3 });
  const bench = new Bench();
  for (const k of [0, 1, 3, 4]) bench.send(frame(k));
  bench.send(frame(2), T0 + 65000);
  assert.throws(() => bench.adapter.adapt('{"seq": 1,', T0));
  assert.deepEqual(bench.rejected.map((r) => r.code), ['OUT_OF_ORDER', 'INVALID_JSON']);
  for (const entry of [...bench.rejected, ...bench.rejected, ...bench.rejected]) log.record(entry, T0);
  log.record(bench.rejected[1], T0 + 60000);
  const { counts, rows } = db.listRejects();
  assert.equal(rows.length, 5);
  assert.equal(rows.at(-1).code, 'OUT_OF_ORDER');
  assert.equal(JSON.parse(rows.at(-1).payload).seq, 2);
  assert.match(rows.find((r) => r.code === 'LOG_LIMITED').detail, /^3 payload/);
  assert.ok(counts.every((c) => c.description));
});

test('kejadian menyimpan jenis, kategori, tingkat, dan ditutup pada baris yang sama', (t) => {
  const { db } = openDb(t);
  const bench = new Bench();
  bench.run(5, { can_connected: false });
  const [event] = bench.events('can_offline');
  db.saveEvent(event, { deviceId: 'BTMS_ESP32S3' });
  bench.run(5);
  db.saveEvent(event, { deviceId: 'BTMS_ESP32S3' });
  const rows = db.db.prepare("SELECT * FROM protection_events WHERE parameter = 'can_offline'").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_type, 'FAULT');
  assert.equal(rows[0].category, 'COMMUNICATION');
  assert.equal(rows[0].severity, 'WARNING');
  assert.ok(rows[0].ended_at > rows[0].started_at);
});

test('sesi terputus dihitung ulang dari sampel tersimpan dan CSV kejadiannya dibuat', (t) => {
  const { db } = openDb(t);
  const dir = tempDir(t);
  const bench = new Bench({}, { meta });
  Object.assign(bench.config.logging, { sessionIndex: path.join(dir, 'sessions.json'), logDir: dir, eventDir: dir, validationDir: dir });
  const manager = new SessionManager(bench.config);
  manager.start(meta);
  bench.adapter.startSession({ metadata: {}, startedMs: manager.active.startedMs });
  db.startSession(manager.getState());
  const started = manager.active.startedMs;
  let last = null;
  for (let k = 0; k <= 60; k++) {
    last = bench.send(frame(k, { amps: 10, bms_current_a: k > 30 ? -21 : -10 }), started + k * 1000);
    last.communication = { lostPackets: 40 + (k > 50 ? 2 : 0), duplicates: 0, invalidFrames: 0 };
    db.recordTelemetry(last.rawPayload, last, 'S01', last.status);
    manager.record(last, last.status);
  }
  for (const e of bench.opened) db.saveEvent(e, { sessionId: 'S01' });
  manager.csv.close();
  const { fileName } = manager.active;

  // Proses baru: sesi lama tidak pernah dihentikan.
  db.db.exec('UPDATE research_sessions SET owner_pid = NULL');
  assert.equal(db.closeInterruptedEvents(), bench.opened.length);
  const next = new SessionManager(bench.config);
  const [summary] = db.recoverInterrupted((session, samples) => next.recover(session, samples));
  assert.equal(summary.stopReason, 'INTERRUPTED');
  assert.equal(summary.samples.received, 61);
  assert.equal(summary.samples.lost, 2, 'hanya kehilangan selama sesi');
  assert.equal(summary.energy.ah, last.energy.ahDischarge);
  assert.ok(Math.abs(summary.energy.ah - 10 * 60 / 3600) < 1e-3);
  assert.equal(summary.current.bms.max, 21);
  assert.equal(summary.alarms.total, 1);
  assert.equal(summary.files.data, fileName);
  assert.match(fs.readFileSync(path.join(dir, summary.files.events), 'utf8'), /Server berhenti sebelum kejadian ditutup/);
  assert.equal(db.getSession('S01').summary.stopReason, 'INTERRUPTED');
  assert.equal(db.recoverInterrupted().length, 0);
});

test('view analisis memakai WIB dan kolom yang dinormalisasi', (t) => {
  const { db } = openDb(t);
  const s = new Bench().run(1, { amps: 10 });
  db.recordTelemetry(s.rawPayload, s, null, s.status);
  const view = db.db.prepare('SELECT * FROM v_measurements').get();
  assert.equal(view.received_utc, '2026-12-26T03:01:00.000Z');
  assert.equal(view.received_wib, '2026-12-26T10:01:00.000+07:00');
  assert.equal(view.bms_signed_a, -10);
  assert.equal(view.bms_norm_a, 10);
  for (const name of ['v_samples', 'v_cells_wide', 'v_sessions', 'v_events']) db.db.prepare(`SELECT * FROM ${name}`).all();
});
