'use strict';

/**
 * Uji ekspor XLSX/CSV lewat HTTP pada data sementara (direktori & SQLite temp).
 * Data proyek di data/ tidak disentuh. Jalankan: npm run test:export
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { SHEETS } = require('../server/export/session-export');

const config = require('../config').get();
const { CsvWriter, VALIDATION_COLUMNS } = require('../server/session/csv');
const { TelemetryDatabase } = require('../server/storage/database');
const { MqttTelemetryAdapter } = require('../server/mqtt/telemetry');
const { createApiRouter } = require('../server/routes/api');
const { createFilesRouter } = require('../server/routes/files');
const { parseCsv, formatRow, neutralizeFormula, toExcelCsv } = require('../server/export/csv-format');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'btms-export-test-'));
const originalCwd = process.cwd();
process.chdir(tmp); // CsvWriter & router memakai path relatif terhadap cwd

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

function decodeExcelCsv(buf) {
  assert.deepEqual([...buf.subarray(0, 2)], [0xFF, 0xFE], 'BOM UTF-16LE');
  return parseCsv(buf.subarray(2).toString('utf16le'), '\t');
}

// -- Data sesi sementara --------------------------------------------------------
const writer = new CsvWriter(config);
function makeSession(id, { withValidation, operator, notes, rows = 30 }) {
  const session = {
    id,
    startedAt: '2026-12-19T05:00:00.000Z',
    simulated: false,
    fileName: `${id}_0.4C_18mm_MET_R1_20261219_1200.csv`,
    metadata: { cRate: '0.4C', currentSetpoint: 8.8, cellSpacingMm: 18, workingFluid: 'Metanol',
      repetition: 1, targetDurationMin: 150, operator, notes }
  };
  writer.open(session);
  writer.close();
  const flushed = writer.whenFlushed();
  // Baris sampel mengikuti kolom CsvWriter (47 kolom), ditambah langsung.
  const cols = writer._columns();
  const lines = [];
  for (let i = 0; i < rows; i++) {
    const v = cols.map((c) => {
      if (c === 'timestamp') return new Date(Date.parse(session.startedAt) + i * 1000).toISOString();
      if (c === 'elapsed_s') return (i * 1.0).toFixed(1);
      if (c === 'seq') return String(i % 256);
      if (c === 'status') return 'NORMAL';
      if (c === 'sign_known' || c.startsWith('valid_')) return '1';
      if (c === 'current_A') return '-8.800';
      if (c === 'bms_soc') return '';
      return '3.3000';
    });
    lines.push(v.join(','));
  }
  const events = [{ id: 'EV_0001', tStart: '2026-12-19T05:00:05.000Z', tEnd: null, type: 'ALARM', source: 'arduino',
    parameter: 'ot', target: 'sensor3', actual: 46.2, unit: 'degC', threshold: 45, currentFlowing: true,
    acknowledged: false, note: '=HYPERLINK("x"), dengan koma\nbaris kedua' }];
  return { session, cols, lines, events, flushed };
}
const A = makeSession('S90', { withValidation: false, operator: '=cmd|calc', notes: 'uji, "kutip" — Σ°', rows: 30 });
const B = makeSession('S91', { withValidation: true, operator: 'Budi', notes: null, rows: 5 });
const sessionList = [];

async function finishSessions() {
  await Promise.all([A.flushed, B.flushed]);
  for (const s of [A, B]) {
    fs.appendFileSync(path.join(tmp, config.logging.logDir, s.session.fileName), `${s.lines.join('\n')}\n`);
    writer.writeEvents(s.session, s.events);
    const files = { data: s.session.fileName, events: s.session.fileName.replace('.csv', '_events.csv'), validation: null };
    if (s === B) {
      writer.writeValidations(s.session, [{ timestamp: '2026-12-19T05:01:00.000Z', vIna: 19.8, vRef: 19.79,
        vErrorPct: 0.05, iIna: 8.8, iRef: 8.79, iErrorPct: 0.11, note: '@ref, multimeter' }]);
      files.validation = s.session.fileName.replace('.csv', '_validation.csv');
    }
    sessionList.push({ id: s.session.id, startedAt: s.session.startedAt, stoppedAt: '2026-12-19T05:02:30.000Z',
      durationSec: 150, simulated: false, metadata: s.session.metadata, files, ah: 0.3667, eventCount: 1 });
  }
  // CSV versi lama: tanpa kolom current_method dan tanda validitas.
  const old = 'S93_0.4C_16mm_ASE_R1_20261219_1300.csv';
  fs.writeFileSync(path.join(tmp, config.logging.logDir, old), '# versi lama\ntimestamp,elapsed_s,seq,cell_V1,pack_V,current_A,status\n' +
    '2026-12-19T06:00:00.000Z,0,1,3.31,19.8,-6.36,NORMAL\n2026-12-19T06:00:01.000Z,1,2,3.31,19.8,-6.35,NORMAL\n');
  sessionList.push({ id: 'S93', startedAt: '2026-12-19T06:00:00.000Z', metadata: { cRate: '0.4C' }, files: { data: old }, ah: 0, eventCount: 0 });
  // Sesi tercatat tetapi berkas datanya hilang.
  sessionList.push({ id: 'S92', startedAt: '2026-12-19T06:00:00.000Z', metadata: {}, files: { data: 'S92_hilang.csv' } });
}

// -- Database sementara -----------------------------------------------------------
const database = new TelemetryDatabase(path.join(tmp, 'export.sqlite'), { storeRawFrames: false });
const adapter = new MqttTelemetryAdapter(config);
const T0 = Date.parse('2026-12-19T05:00:00.000Z');
function insert(device, i, sessionId = null) {
  const t = adapter.adapt({
    device_id: device, uptime_ms: i * 1000, seq: i % 256,
    cell_voltages: [3.30, 3.31, 3.30, 3.29, 3.30, 3.31], pack_voltage_v: 19.81, pack_current_a: -8.8,
    pack_power_w: -174.3, ina_pack_valid: true, cell_voltage_valid: true,
    temperatures_c: [25, 25.5, 26, 25.2, 25.1, 25.3], temperature_valid: [true, true, false, true, true, true],
    can_connected: true, alarm_bits: 5, alarm_valid: true
  }, T0 + i * 1000);
  t.deviceId = device;
  return database.recordTelemetry(null, t, sessionId, { overall: 'NORMAL', bmsTripped: false });
}
for (let i = 0; i < 2500; i++) insert('ESP_A', i, i >= 1000 && i < 2200 ? 'S90' : null);
for (let i = 0; i < 700; i++) insert('=ESP_B', i);

// -- Server HTTP ------------------------------------------------------------------
function startServer(ctxOverrides = {}) {
  const ctx = {
    config, database, source: 'mqtt',
    sessions: { listSessions: () => sessionList, getState: () => ({ active: false }) },
    getLinkStatus: () => ({}), validator: { getStats: () => ({}) }, buffer: { size: () => 0 },
    ...ctxOverrides
  };
  const app = express();
  app.use('/api', createApiRouter(ctx));
  app.use('/api/files', createFilesRouter(config));
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}
async function get(server, url) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, buf, json: () => JSON.parse(buf.toString('utf8')) };
}
async function workbook(buf) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  return wb;
}
const columnIndex = (ws, header) => ws.getRow(1).values.indexOf(header);
function columnValues(ws, header) {
  const col = ws.getRow(1).values.indexOf(header);
  assert.ok(col > 0, `kolom ${header} ada`);
  const out = [];
  for (let r = 2; r <= ws.rowCount; r++) out.push(ws.getRow(r).getCell(col).value);
  return out;
}

(async () => {
  await finishSessions();
  const server = await startServer();
  try {
    await test('CSV: kutip, koma, baris baru, Unicode, kosong, formula vs angka negatif', () => {
      const fields = ['a,b', 'kata "kutip"', 'baris1\nbaris2', 'Σ sel °C — é', '', null, '=SUM(A1)', '+cmd', '@user',
        '-cmd', '-8.8', '-0.5e3', '+1.5', 'tab\there'];
      const line = formatRow(fields);
      const back = parseCsv(`${line}\r\n`, '\t')[0];
      assert.deepEqual(back, ['a,b', 'kata "kutip"', 'baris1\nbaris2', 'Σ sel °C — é', '', '', "'=SUM(A1)", "'+cmd",
        "'@user", "'-cmd", '-8.8', '-0.5e3', '+1.5', 'tab\there']);
      assert.equal(neutralizeFormula(-8.8), '-8.8');
    });

    await test('CSV kanonis -> CSV Excel: metadata satu sel, catatan event ber-koma/baris baru utuh', () => {
      const eventsCsv = fs.readFileSync(path.join(tmp, config.logging.eventDir, sessionList[0].files.events), 'utf8');
      const rows = decodeExcelCsv(toExcelCsv(eventsCsv));
      assert.equal(rows[0][0], 'id');
      // Catatan kanonis tetap utuh, formula dinetralkan hanya di unduhan Excel.
      assert.equal(rows[1][rows[0].indexOf('note')], "'=HYPERLINK(\"x\"), dengan koma\nbaris kedua");
    });

    await test('unduh CSV sesi (?excel=1): content type, nama, metadata, jumlah baris; berkas asli tak berubah', async () => {
      const name = sessionList[0].files.data;
      const file = path.join(tmp, config.logging.logDir, name);
      const before = fs.readFileSync(file);
      const { res, buf } = await get(server, `/api/files/data/${name}?excel=1`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-16le');
      assert.match(res.headers.get('content-disposition'), new RegExp(`filename="${name}"`));
      const rows = decodeExcelCsv(buf);
      const meta = rows.filter((r) => r.length === 1 && r[0].startsWith('#'));
      assert.ok(meta.some((r) => r[0].includes('operator') && r[0].includes('=cmd|calc')), 'metadata operator utuh');
      assert.ok(meta.some((r) => r[0].includes('— BUKAN') || r[0].includes('simulated')), 'baris simulated ada');
      const header = rows.find((r) => r[0] === 'timestamp');
      assert.equal(header.length, A.cols.length);
      assert.equal(rows.filter((r) => /^2026-/.test(r[0])).length, 30);
      assert.ok(before.equals(fs.readFileSync(file)), 'berkas kanonis tidak diubah');
      const raw = await get(server, `/api/files/data/${name}`);
      assert.ok(raw.buf.equals(before), 'unduhan tanpa ?excel=1 tetap berkas asli');
    });

    await test('workbook sesi: 15 lembar, data lengkap, formula terkontrol, 13 grafik XY', async () => {
      const { res, buf } = await get(server, '/api/sessions/S90/export.xlsx');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), XLSX_MIME);
      assert.match(res.headers.get('content-disposition'), /filename="S90_0\.4C_18mm_MET_R1_20261219_1200\.xlsx"/);
      assert.equal(res.headers.get('x-export-rows'), '30');
      assert.equal(buf.subarray(0, 2).toString(), 'PK', 'berkas zip (xlsx), bukan CSV');
      const wb = await workbook(buf);
      assert.deepEqual(wb.worksheets.map((w) => w.name), SHEETS);

      const data = wb.getWorksheet('03_Raw_Data');
      const header = data.getRow(1).values.slice(1);
      assert.deepEqual(header.filter((h) => h !== 'timestamp_lokal'), A.cols, 'header asli lengkap & berurutan');
      assert.equal(data.rowCount, 31, 'header + 30 baris, tanpa downsampling');
      assert.equal(data.views[0].state, 'frozen');
      assert.ok(data.autoFilter, 'filter aktif');
      const row2 = data.getRow(2);
      assert.ok(row2.getCell(1).value instanceof Date, 'timestamp_lokal bertipe tanggal');
      assert.equal(row2.getCell(2).value, '2026-12-19T05:00:00.000Z', 'timestamp asli dipertahankan');
      assert.equal(columnValues(data, 'current_A')[0], -8.8, 'angka bertipe numerik');
      assert.equal(columnValues(data, 'bms_soc')[0], null, 'nilai kosong tetap kosong');
      assert.equal(data.getRow(2).getCell(header.indexOf('pack_V') + 1).numFmt, '0.0000');

      const summary = wb.getWorksheet('01_Ringkasan');
      const pairs = new Map();
      summary.eachRow((r) => pairs.set(r.getCell(1).value, r.getCell(2)));
      assert.equal(pairs.get('ID sesi').value, 'S90');
      assert.equal(pairs.get('Jarak sel (mm)').value, 18);
      assert.equal(pairs.get('Fluida kerja').value, 'Metanol');
      assert.equal(pairs.get('Jumlah sampel (baris Data)').value, 30);
      const op = pairs.get('Operator');
      assert.equal(op.value, '=cmd|calc');
      assert.equal(op.type, ExcelJS.ValueType.String, 'teks berawalan = bukan formula');
      assert.equal(pairs.get('Catatan').value, 'uji, "kutip" — Σ°');
      assert.match(String(pairs.get('Validasi').value), /Tidak ada berkas validasi/);
      // Angka utama memakai kanal yang tertulis di labelnya.
      assert.equal(pairs.get('Muatan discharge JK BMS (Ah)').value, 3.3);
      assert.equal(pairs.get('Alarm batas operasi (kejadian)').value, 1);
      assert.equal(pairs.get('Trip BMS (kejadian)').value, 0);
      const metadata = columnValues(wb.getWorksheet('02_Metadata'), 'Parameter');
      assert.ok(metadata.includes('csv_asli.c_rate'), 'metadata CSV ikut');
      assert.ok(metadata.includes('csv_asli.compensation') && metadata.includes('csv_asli.firmware'), 'identitas kalibrasi dan firmware ikut');

      const ev = wb.getWorksheet('11_Alarm_Proteksi');
      assert.equal(ev.rowCount, 2);
      const note = columnValues(ev, 'note')[0];
      assert.equal(note, "=HYPERLINK(\"x\"), dengan koma\nbaris kedua");
      const formulas = {};
      wb.eachSheet((ws) => ws.eachRow((r) => r.eachCell((c) => {
        if (c.type === ExcelJS.ValueType.Formula) formulas[ws.name] = (formulas[ws.name] || 0) + 1;
      })));
      // Formula hanya pada lembar olahan. Teks operator dan data mentah tidak pernah menjadi formula.
      assert.deepEqual(Object.keys(formulas), ['07_Arus_INA226_BMS', '08_Daya_Energi', '09_Analisis_Discharge']);
      assert.equal(formulas['07_Arus_INA226_BMS'] + formulas['08_Daya_Energi'], 90);
      const statistics = wb.getWorksheet('09_Analisis_Discharge');
      const mean = statistics.getRow(2).getCell(columnIndex(statistics, 'mean'));
      assert.equal(mean.formula, "AVERAGE('04_Processed_Data'!$P$2:$P$31)");
      assert.ok(Math.abs(mean.result + 8.8) < 1e-12);
      assert.deepEqual(wb.getWorksheet('10_Validasi_Sensor').getRow(1).values.slice(1), VALIDATION_COLUMNS, 'header sama dengan CSV validasi');
      assert.equal(wb.getWorksheet('10_Validasi_Sensor').rowCount, 1);
      assert.equal(wb.getWorksheet('15_Resistansi_DC').rowCount, 1, 'arus tetap: tidak ada langkah beban');
      assert.match(wb.getWorksheet('07_Arus_INA226_BMS').getCell('E2').formula, /ABS/);
      assert.ok(wb.getWorksheet('12_Kualitas_Data').conditionalFormattings.length);
      const zip = await JSZip.loadAsync(buf);
      const charts = zip.file(/^xl\/charts\/chart\d+\.xml$/);
      assert.equal(charts.length,13);
      for (const file of charts) {
        const xml = await file.async('string');
        assert.match(xml, /<c:scatterChart>/);
        assert.match(xml, /\$A\$2:\$A\$31/);
        assert.match(xml, /<c:dispBlanksAs val="gap"/);
      }
      assert.match(await zip.file('xl/worksheets/sheet13.xml').async('string'),/<drawing /);
      // Tipe konten yang keliru membuat Excel menolak seluruh workbook,
      // sedangkan pembaca lain (ExcelJS) tetap membukanya.
      const types = await zip.file('[Content_Types].xml').async('string');
      for (const file of charts) {
        assert.ok(types.includes(`<Override PartName="/${file.name}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`), file.name);
      }
      assert.ok(types.includes('<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>'));
    });

    await test('server tetap menjawab selama workbook dan deret waktu dibuat', async () => {
      let done = false;
      let answered = 0;
      let slowest = 0;
      const jobs = Promise.all(['/api/sessions/S90/export.xlsx', '/api/sessions/S91/export.xlsx', '/api/sessions/S90/series']
        .map((url) => get(server, url))).then((all) => { done = true; return all; });
      while (!done) {
        const started = performance.now();
        await get(server, '/api/sessions/current');
        slowest = Math.max(slowest, performance.now() - started);
        if (!done) answered++;
      }
      assert.ok((await jobs).every((r) => r.res.status === 200));
      // Di thread utama tidak satu pun permintaan terjawab sebelum ekspor selesai.
      assert.ok(answered >= 5, `hanya ${answered} permintaan terjawab selama ekspor, terlama ${Math.round(slowest)} ms`);
    });

    await test('CSV versi lama: data asli disalin, hasil tidak dihitung, alasannya dijelaskan', async () => {
      const { res, buf } = await get(server, '/api/sessions/S93/export.xlsx');
      assert.equal(res.status, 200);
      const wb = await workbook(buf);
      assert.equal(columnValues(wb.getWorksheet('03_Raw_Data'), 'current_A')[0], -6.36);
      const text = [];
      for (const name of ['01_Ringkasan', '14_Keterangan']) wb.getWorksheet(name).eachRow((r) => text.push(String(r.getCell(2).value)));
      assert.ok(text.some((v) => /hasil tidak dihitung/.test(v)));
      assert.ok(text.some((v) => /^LEGACY_UNVERIFIED\. /.test(v)));
      assert.ok(text.some((v) => /^Kalibrasi NTC tidak tercatat pada sesi ini\. Selisih temperatur antarsel/.test(v)));
      const zip = await JSZip.loadAsync(buf);
      assert.equal(zip.file(/^xl\/charts\//).length, 0, 'tidak ada grafik dari data yang tidak terverifikasi');
    });

    await test('workbook sesi dengan berkas validasi -> sheet Validasi', async () => {
      const { res, buf } = await get(server, '/api/sessions/S91/export.xlsx');
      assert.equal(res.status, 200);
      const wb = await workbook(buf);
      assert.deepEqual(wb.worksheets.map((w) => w.name), SHEETS);
      assert.equal(wb.getWorksheet('03_Raw_Data').rowCount, 6);
      assert.equal(columnValues(wb.getWorksheet('10_Validasi_Sensor'), 'note')[0], '@ref, multimeter');
      const statistics = wb.getWorksheet('09_Analisis_Discharge');
      const manual = [];
      statistics.eachRow((r) => { if (r.getCell(1).value === 'MANUAL') manual.push([r.getCell(2).value, r.getCell(3).value]); });
      assert.deepEqual(manual, [['i_ina226', 'i_reference'], ['i_ina226_est', 'i_reference'], ['i_bms', 'i_reference'],
        ['v_ina226', 'v_reference'], ['v_bms', 'v_reference']]);
    });

    await test('ekspor sesi gagal: sesi tidak ada / berkas data hilang -> JSON error', async () => {
      const a = await get(server, '/api/sessions/S99/export.xlsx');
      assert.equal(a.res.status, 404);
      assert.match(a.json().error, /tidak ditemukan/);
      const b = await get(server, '/api/sessions/S92/export.xlsx');
      assert.equal(b.res.status, 404);
      assert.match(b.json().error, /Berkas data/);
      assert.match(b.res.headers.get('content-type'), /application\/json/);
    });

    await test('database XLSX: seluruh baris filter perangkat (>1 batch), urut, tanpa duplikat', async () => {
      const { res, buf } = await get(server, '/api/database/export?format=xlsx&device=ESP_A');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), XLSX_MIME);
      assert.equal(res.headers.get('x-export-rows'), '2500');
      assert.match(res.headers.get('content-disposition'),
        /filename="btms_database_ESP_A_\d{8}-\d{6}_sd_\d{8}-\d{6}\.xlsx"/);
      const wb = await workbook(buf);
      assert.deepEqual(wb.worksheets.map((w) => w.name), ['Ringkasan', 'Data']);
      const data = wb.getWorksheet('Data');
      assert.equal(data.rowCount, 2501);
      const ids = columnValues(data, 'sample_id');
      assert.equal(new Set(ids).size, 2500, 'tanpa duplikat');
      assert.ok(ids.every((v, i) => i === 0 || v > ids[i - 1]), 'urut naik');
      assert.ok(columnValues(data, 'perangkat').every((d) => d === 'ESP_A'));
      const header = data.getRow(1).values.slice(1);
      for (const h of ['waktu_lokal', 'timestamp_utc', 'sesi', 'pack_V', 'current_A', 'power_W', 'soc_estimasi_pct',
        'temp_max_C', 'status', 'alarm_bits', 'cell6_V', 'temp3_valid', 'bms1_V']) assert.ok(header.includes(h), h);
      assert.equal(columnValues(data, 'temp3_valid')[0], 0, 'validitas NTC ikut');
      assert.equal(columnValues(data, 'alarm_bits')[0], 5);
    });

    await test('database: filter sesi + rentang waktu, CSV dan XLSX berjumlah sama', async () => {
      const from = new Date(T0 + 1500 * 1000).toISOString();
      const to = new Date(T0 + 2099 * 1000).toISOString();
      const q = `device=ESP_A&session=S90&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
      const x = await get(server, `/api/database/export?format=xlsx&${q}`);
      const c = await get(server, `/api/database/export?format=csv&${q}`);
      assert.equal(x.res.headers.get('x-export-rows'), '600');
      assert.equal(c.res.headers.get('content-type'), 'text/csv; charset=utf-16le');
      assert.match(c.res.headers.get('content-disposition'), /btms_database_ESP_A_S90_.*\.csv"/);
      const rows = decodeExcelCsv(c.buf);
      assert.equal(rows.length, 601);
      assert.equal(rows[0][0], 'sample_id');
      const wb = await workbook(x.buf);
      assert.deepEqual(columnValues(wb.getWorksheet('Data'), 'sample_id'), rows.slice(1).map((r) => Number(r[0])));
      const table = database.queryTelemetry({ limit: 1000, deviceId: 'ESP_A', sessionId: 'S90', from, to });
      assert.equal(table.total, 600, 'sama dengan total tabel Database');
    });

    await test('database CSV: teks perangkat berawalan "=" dinetralkan, angka negatif tetap', async () => {
      const c = await get(server, '/api/database/export?format=csv&device=%3DESP_B');
      assert.equal(c.res.status, 200);
      const rows = decodeExcelCsv(c.buf);
      assert.equal(rows.length, 701);
      const col = (h) => rows[0].indexOf(h);
      assert.equal(rows[1][col('perangkat')], "'=ESP_B");
      // Tanda asli dipertahankan di kolom mentah; current_A = kanal utama (INA226 EST).
      assert.equal(rows[1][col('ina_current_raw_signed_a')], '-8.8');
      assert.ok(Math.abs(Number(rows[1][col('current_A')]) - (-8.8 + 0.0054175) * 1.57903) < 1e-9);
      assert.equal(rows[1][col('current_method')], 'INA_EST');
      assert.match(rows[1][col('waktu_lokal')], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    });

    await test('database: ekspor kosong / filter tidak valid -> pesan jelas, bukan berkas', async () => {
      const empty = await get(server, '/api/database/export?format=xlsx&device=TIDAK_ADA');
      assert.equal(empty.res.status, 404);
      assert.equal(empty.json().code, 'EMPTY');
      assert.match(empty.json().error, /Tidak ada sampel/);
      const bad = await get(server, '/api/database/export?format=xlsx&from=bukan-tanggal');
      assert.equal(bad.res.status, 400);
      const fmt = await get(server, '/api/database/export?format=pdf');
      assert.equal(fmt.res.status, 400);
    });

    await test('database: kegagalan baca -> HTTP 500 JSON, tanpa header unduhan', async () => {
      const broken = await startServer({ database: { exportInfo: () => { throw new Error('disk I/O error'); } } });
      try {
        const r = await get(broken, '/api/database/export?format=xlsx');
        assert.equal(r.res.status, 500);
        assert.match(r.json().error, /disk I\/O error/);
        assert.equal(r.res.headers.get('content-disposition'), null);
      } finally {
        broken.close();
      }
    });

    await test('paginasi keyset: data baru yang masuk selama ekspor tidak membuat duplikat/terlewat', () => {
      const filter = { deviceId: 'ESP_A' };
      const info = database.exportInfo(filter);
      const seen = [];
      let after = 0;
      for (;;) {
        const batch = database.exportBatch(filter, after, info.maxId, 700);
        if (!batch.length) break;
        seen.push(...batch.map((r) => r.id));
        after = batch[batch.length - 1].id;
        insert('ESP_A', 9000 + seen.length); // sampel live di tengah ekspor
      }
      assert.equal(seen.length, info.count);
      assert.equal(new Set(seen).size, info.count);
    });
  } finally {
    server.close();
  }
  console.log(`Export XLSX/CSV: OK (${passed} uji)`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  database.close();
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});
