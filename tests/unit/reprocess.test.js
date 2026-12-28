'use strict';

/**
 * Pengolahan ulang data historis.
 *
 * Nilai acuan S04, S05, dan S06 berasal dari raw_frames (lihat
 * tests/fixtures/README.md), dihitung terpisah dari kode yang diuji.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');
const express = require('express');
const ExcelJS = require('exceljs');
const config = require('../../config').get();
const { parseCsv } = require('../../server/export/csv-format');
const { SHEETS } = require('../../server/export/session-export');
const { readParameters, reprocess, listResults, resultFile } = require('../../server/processing/reprocess');
const { findSession } = require('../../server/processing/sessions');
const { createReprocessRouter } = require('../../server/routes/reprocess');
const { frame, realFrames, tempDir, T0 } = require('../helpers/frames');

const LEGACY = path.join(__dirname, '../fixtures/legacy');
const near = (a, b, tolerance) => assert.ok(Number.isFinite(a) && Math.abs(a - b) <= tolerance, `${a} != ${b}`);
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Database skema 2 seperti buatan versi lama, berisi payload asli satu sesi. */
function oldDatabase(dir, sessionId, rows, session = {}) {
  const file = path.join(dir, 'lama.sqlite');
  const db = new Database(file);
  db.exec(fs.readFileSync(path.join(__dirname, '../../server/storage/schema.sql'), 'utf8'));
  db.pragma('user_version = 2');
  db.prepare("INSERT INTO devices VALUES ('BTMS_ESP32S3', 'mqtt', 1, 2)").run();
  db.prepare('INSERT INTO test_sessions (session_id, started_at, stopped_at, c_rate, cell_spacing_mm, working_fluid, repetition, ah, wh, event_count, summary_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(sessionId, rows[0].ts_ms, session.stoppedMs ?? rows.at(-1).ts_ms, '0.4C', 16, 'Aseton', 1, 0, 0, 4, JSON.stringify({ bms: { tripCount: 136 } }));
  const sample = db.prepare('INSERT INTO telemetry_samples (sample_id, ts_ms, device_id, session_id, seq, uptime_ms, valid) VALUES (?,?,?,?,?,?,1)');
  const raw = db.prepare('INSERT INTO raw_frames VALUES (?,?)');
  db.transaction(() => rows.forEach((r, i) => {
    const p = JSON.parse(r.payload);
    sample.run(i + 1, r.ts_ms, 'BTMS_ESP32S3', sessionId, p.seq, p.uptime_ms);
    raw.run(i + 1, r.payload);
  }))();
  db.close();
  return file;
}

async function run(dir, input, { dbPath = null, csvFile = null, now } = {}) {
  const db = dbPath ? new Database(dbPath, { readonly: true }) : null;
  try {
    const parameters = readParameters(input, config);
    const session = findSession({ db, csvFile, sessionId: input.sessionId });
    if (csvFile) session.files.data = path.basename(csvFile);
    return await reprocess({ config, session, parameters, db, dbPath, csvFile, outputDir: path.join(dir, 'hasil'), ...(now && { now }) });
  } finally { db?.close(); }
}

function readCsv(file) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8')).filter((r) => r.length > 1 || r[0]);
  const head = rows.findIndex((r) => !r[0].startsWith('#'));
  const [header, ...data] = rows.slice(head);
  return { comments: rows.slice(0, head).map((r) => r[0]), records: data.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]]))) };
}

test('S06 dari database lama: Ah sesuai acuan, sumber tidak berubah, payload tersalin persis', async (t) => {
  const dir = tempDir(t);
  const rows = realFrames('s06_raw_frames');
  const dbPath = oldDatabase(dir, 'S06', rows);
  const before = sha(dbPath);
  const input = { sessionId: 'S06', inaPolarity: 'discharge_negative', compensation: 'r100', reason: 'Uji regresi' };
  const m = await run(dir, input, { dbPath });
  assert.equal(sha(dbPath), before);
  assert.equal(m.status, 'REPROCESSED');
  assert.equal(m.source.kind, 'DATABASE_RAW_FRAMES');
  assert.equal(m.results.samples, 1242);
  near(m.results.ina226Raw.ahDischarge, 1.9436, 2e-4);
  near(m.results.ina226Est.ahDischarge, 3.0671, 2e-4);
  near(m.results.jkBms.ahDischarge, 3.0717, 2e-4);
  near(m.results.ina226Raw.whDischarge, 36.474, 2e-3);
  // Versi lama mencatat 0 Ah dan 136 trip. Keduanya tetap tersimpan sebagai hasil lama.
  assert.deepEqual([m.previous.ah, m.previous.tripCount, m.results.trips], [0, 136, 0]);
  assert.deepEqual(m.results.temperature.map((s) => s.valid), [0, 1242, 1242, 0, 1242, 1242]);

  const folder = path.join(dir, 'hasil', m.id);
  assert.deepEqual(fs.readdirSync(path.dirname(folder)), [m.id], 'tidak ada folder kerja yang tertinggal');
  for (const f of Object.values(m.files)) assert.equal(sha(path.join(folder, f.name)), f.sha256);
  const { comments, records } = readCsv(path.join(folder, m.files.csv.name));
  assert.ok(comments.some((c) => /processing_status : REPROCESSED/.test(c)));
  assert.ok(comments.some((c) => c.includes(m.source.sha256)));
  assert.deepEqual(records.map((r) => r.raw_mqtt_json), rows.map((r) => r.payload));
  assert.ok(records.every((r) => r.calibration_status === 'UNVERIFIED' && r.calibration_verified === '0'));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path.join(folder, m.files.workbook.name));
  assert.deepEqual(wb.worksheets.map((w) => w.name), SHEETS);
  assert.match(wb.getWorksheet(SHEETS[0]).getCell('A1').value, /S06 · REPROCESSED/);
  const raw = wb.getWorksheet('03_Raw_Data');
  assert.equal(raw.rowCount, rows.length + 1);
  const column = raw.getRow(1).values.indexOf('raw_mqtt_json');
  assert.equal(raw.getRow(700).getCell(column).value, rows[698].payload);
  const metadata = new Map();
  wb.getWorksheet('02_Metadata').eachRow((r) => metadata.set(r.getCell(1).value, r.getCell(2).value));
  assert.equal(metadata.get('pengolahan.versi_kalibrasi'), 'R100-REV4');
  assert.equal(metadata.get('pengolahan.alasan'), 'Uji regresi');
  assert.match(metadata.get('pengolahan.ketidakpastian.1'), /validitas/);
  const stable = [];
  wb.getWorksheet('09_Analisis_Discharge').eachRow((r) => { if (r.getCell(1).value === 'STABLE_DISCHARGE') stable.push(r.getCell(2).value); });
  assert.ok(stable.includes('ina_est_normalized_a'));

  // Pengolahan kedua membuat paket baru dan tidak menyentuh hasil pertama.
  const first = Object.values(m.files).map((f) => sha(path.join(folder, f.name)));
  const again = await run(dir, input, { dbPath, now: Date.parse(m.createdAt) });
  assert.notEqual(again.id, m.id);
  assert.deepEqual(Object.values(m.files).map((f) => sha(path.join(folder, f.name))), first);
  assert.equal(again.source.sha256, m.source.sha256);
  assert.deepEqual(again.results, m.results, 'hasilnya dapat diulang');
  assert.equal(listResults(path.join(dir, 'hasil'), 'S06').length, 2);
});

test('S05 dari CSV versi lama: Ah sesuai acuan, kanal yang tidak dicatat tetap kosong', async (t) => {
  const dir = tempDir(t);
  const csvFile = path.join(dir, 'S05_0.8C_19mm_ASE_R1_20261220_2005.csv');
  fs.writeFileSync(csvFile, zlib.gunzipSync(fs.readFileSync(path.join(LEGACY, 'S05_0.8C_19mm_ASE_R1_20261220_2005.csv.gz'))));
  const before = sha(csvFile);
  // Acuan memakai celah maksimum 10 detik karena CSV lama kehilangan sebagian sampel.
  const m = await run(dir, { sessionId: 'S05', inaPolarity: 'discharge_negative', maxGapMs: 10000 }, { csvFile });
  assert.equal(sha(csvFile), before);
  assert.equal(m.source.kind, 'CSV_LEGACY_V1');
  assert.equal(m.source.unchangedAfterProcessing, true);
  assert.equal(m.results.samples, 2430);
  near(m.results.ina226Raw.ahDischarge, 7.4917, 2e-4);
  near(m.results.ina226Raw.whDischarge, 126.595, 5e-3);
  near(m.results.jkBms.ahDischarge, 11.8026, 2e-4);
  assert.equal(m.results.ina226Est, null, 'kompensasi tidak diterapkan tanpa permintaan');
  assert.equal(m.session.metadata.cellSpacingMm, 19);
  assert.ok(m.uncertainties.some((x) => /valid_node dan valid_current/.test(x)));
  assert.ok(m.uncertainties.some((x) => /R100/.test(x)));
  const { records } = readCsv(path.join(dir, 'hasil', m.id, m.files.csv.name));
  for (const key of ['raw_mqtt_json', 'shunt_voltage_mv', 'can_connected', 'device_uptime_ms', 'ina_current_compensated_signed_a', 'alarm_bits']) {
    assert.ok(records.every((r) => r[key] === ''), key);
  }
  assert.equal(records[0].calibration_version, 'NONE');
  assert.equal(records[0].source, 'csv_v1');
});

test('polaritas yang salah dilaporkan dan tidak menghasilkan Ah INA226', async (t) => {
  const dir = tempDir(t);
  const dbPath = oldDatabase(dir, 'S04', realFrames('s04_raw_frames'));
  const m = await run(dir, { sessionId: 'S04', inaPolarity: 'discharge_positive' }, { dbPath });
  assert.ok(m.results.polarityMismatchSamples > 60);
  assert.ok(m.results.ina226Raw.ahDischarge < 1e-3);
  near(m.results.jkBms.ahDischarge, 0.2508, 2e-4);
  assert.match(m.uncertainties[0], /berlawanan/);
});

test('nilai kompensasi dari perangkat tidak dikompensasi dua kali', async (t) => {
  const dir = tempDir(t);
  const rows = Array.from({ length: 30 }, (_, k) => {
    const p = frame(k, { amps: 10, ina_current_compensated_a: 10, ina_compensated_valid: true, calibration_version: 'R100-REV4', calibration_gain: 1.57903, calibration_offset_a: -0.0054175 });
    return { ts_ms: T0 + p.uptime_ms, payload: JSON.stringify(p) };
  });
  const dbPath = oldDatabase(dir, 'S07', rows);
  const m = await run(dir, { sessionId: 'S07', inaPolarity: 'discharge_positive', compensation: 'custom', gain: 1.5, offsetA: 0, calibrationVersion: 'CAL-UJI', reason: 'uji' }, { dbPath });
  const { records } = readCsv(path.join(dir, 'hasil', m.id, m.files.csv.name));
  for (const r of records) {
    near(Number(r.ina_current_compensated_signed_a), 1.5 * Number(r.shunt_voltage_mv) / 0.75, 1e-9);
    assert.equal(r.calibration_source, 'SHUNT_MV');
    assert.equal(r.calibration_version, 'CAL-UJI');
  }
});

test('parameter yang tidak boleh ditebak ditolak', () => {
  const read = (extra) => () => readParameters({ sessionId: 'S06', inaPolarity: 'discharge_negative', ...extra }, config);
  assert.throws(read({ inaPolarity: undefined }), /Polaritas INA226/);
  assert.throws(read({ inaPolarity: 'auto' }), /Polaritas INA226/);
  assert.throws(read({ compensation: 'r100' }), /Alasan/);
  assert.throws(read({ compensation: 'custom', reason: 'x' }), /gain, offsetA/);
  assert.throws(read({ compensation: 'custom', reason: 'x', gain: 9, offsetA: 0, calibrationVersion: 'v' }), /gain harus/);
  assert.throws(read({ gain: 1.5 }), /hanya berlaku/);
  assert.throws(read({ compensation: 'terbaik' }), /compensation harus/);
  assert.throws(read({ sessionId: '../S06' }), /sessionId/);
  assert.throws(read({ wirewoundCount: 7 }), /wirewoundCount/);
  assert.throws(read({ wirewoundCount: 2.5 }), /bilangan bulat/);
  assert.throws(read({ maxGapMs: true }), /maxGapMs/);
  const p = read({})();
  assert.deepEqual([p.compensation, p.gain, p.calibrationVersion], ['none', null, null]);
});

test('API: menolak saat sesi berjalan, mengolah di thread terpisah, dan membatasi berkas unduhan', async (t) => {
  const dir = tempDir(t);
  const dbPath = oldDatabase(dir, 'S04', realFrames('s04_raw_frames'));
  const root = path.join(dir, 'hasil');
  let active = true;
  const db = new Database(dbPath, { readonly: true });
  const app = express();
  app.use(express.json());
  app.use('/api/reprocess', createReprocessRouter({
    config: { ...config, logging: { ...config.logging, reprocessedDir: root, logDir: dir } },
    sessions: { getState: () => ({ active }), listSessions: () => [] }, database: { db, filePath: dbPath }
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/reprocess`;
  const post = async (body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const input = { sessionId: 'S04', inaPolarity: 'discharge_negative' };
    assert.deepEqual([(await post(input)).status, fs.existsSync(root)], [409, false]);
    active = false;
    assert.equal((await post({ sessionId: 'S04' })).status, 400);
    assert.equal((await post({ ...input, sessionId: 'S99' })).status, 404);
    const [one, two] = await Promise.all([post(input), post(input)]);
    assert.deepEqual([one.status, two.status].sort(), [200, 409], 'satu proses pada satu waktu');
    const { result } = one.status === 200 ? one.body : two.body;
    near(result.results.ina226Raw.ahDischarge, 0.1605, 2e-4);
    const list = await (await fetch(`${url}?session=S04`)).json();
    assert.equal(list.results.length, 1);
    assert.equal(list.running, null);
    const file = await fetch(`${url}/${result.id}/${result.files.workbook}`);
    assert.match(file.headers.get('content-type'), /spreadsheetml/);
    assert.equal(Buffer.from(await file.arrayBuffer()).length, fs.statSync(resultFile(root, result.id, result.files.workbook)).size);
    assert.equal((await fetch(`${url}/${result.id}/manifest.json`)).status, 200);
    for (const name of ['lain.csv', encodeURIComponent('../../lama.sqlite')]) {
      assert.equal((await fetch(`${url}/${result.id}/${name}`)).status, 404, name);
    }
    assert.equal(resultFile(root, '..', 'lama.sqlite'), null);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
