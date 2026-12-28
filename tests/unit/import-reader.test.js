'use strict';

/**
 * Uji pembaca CSV & parser nilai modul impor (server/import).
 * Jalankan: node --test "tests/unit/import*.test.js"
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { readCsv, decodeContent, detectDelimiter, CsvReadError } = require('../../server/import/csv-reader');
const values = require('../../server/import/values');

const LEGACY = path.join(__dirname, '..', 'fixtures', 'legacy');
const S03 = fs.readFileSync(path.join(LEGACY, 'S03_0.4C_16mm_MET_R1_20261219_1222.csv'));

/** Ekspor "CSV untuk Excel" V1: UTF-16LE + BOM, TAB, CRLF; metadata '#' satu sel. */
function toExcelUtf16(text) {
  const lines = text.replace(/\n$/, '').split('\n').map((line) => (line.startsWith('#') ? line : line.split(',').join('\t')));
  return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf16le')]);
}

test('RFC 4180: kutip, koma & baris baru di dalam kutip, kutip ganda, CRLF', () => {
  const text = 'a,b,c\r\n1,"x, y","line1\r\nline2"\r\n2,"say ""hi""",\r\n';
  const csv = readCsv(text);
  assert.deepEqual(csv.header, ['a', 'b', 'c']);
  assert.equal(csv.rows.length, 2);
  assert.deepEqual(csv.rows[0].fields, ['1', 'x, y', 'line1\r\nline2']);
  assert.equal(csv.rows[0].line, 2);
  assert.deepEqual(csv.rows[1].fields, ['2', 'say "hi"', '']);
  assert.equal(csv.rows[1].line, 4, 'nomor baris memperhitungkan baris baru di dalam kutip');
  assert.equal(csv.rows[1].raw, '2,"say ""hi""",');
  assert.equal(csv.lineEnding, 'CRLF');
});

test('BOM UTF-8 dibuang dan teks non-ASCII utuh', () => {
  const buf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('# judul — °C\nwaktu,suhu\n2026-12-20T00:00:00Z,25.5\n', 'utf8')]);
  const csv = readCsv(buf);
  assert.equal(csv.encoding, 'utf-8');
  assert.equal(csv.bom, true);
  assert.deepEqual(csv.header, ['waktu', 'suhu']);
  assert.equal(csv.comments[0].text, '# judul — °C');
});

test('UTF-16LE + TAB + CRLF (ekspor Excel V1) dibaca identik dengan UTF-8 asli', () => {
  const utf8 = readCsv(S03);
  const excel = readCsv(toExcelUtf16(S03.toString('utf8')));
  assert.equal(excel.encoding, 'utf-16le');
  assert.equal(excel.bom, true);
  assert.equal(excel.delimiter, '\t');
  assert.equal(excel.lineEnding, 'CRLF');
  assert.deepEqual(excel.header, utf8.header);
  assert.equal(excel.comments.length, 25);
  assert.equal(excel.comments[18].text, utf8.comments[18].text, 'baris # calib_offset_V berisi koma tetap satu komentar');
  assert.deepEqual(excel.rows.map((r) => r.fields), utf8.rows.map((r) => r.fields));
});

test('UTF-16LE tanpa BOM dikenali dengan heuristik byte nol', () => {
  const buf = Buffer.from('waktu\tarus\n2026-12-20T00:00:00Z\t-1.5\n', 'utf16le');
  const d = decodeContent(buf);
  assert.equal(d.encoding, 'utf-16le');
  assert.equal(d.warnings[0].code, 'encoding_utf16_no_bom');
  assert.equal(readCsv(buf).rows[0].fields[1], '-1.5');
});

test('UTF-16BE dengan BOM', () => {
  const le = Buffer.from('a,b\n1,2\n', 'utf16le');
  const be = Buffer.concat([Buffer.from([0xFE, 0xFF]), Buffer.from(le).swap16()]);
  const csv = readCsv(be);
  assert.equal(csv.encoding, 'utf-16be');
  assert.deepEqual(csv.rows[0].fields, ['1', '2']);
});

test('bukan UTF-8 valid -> latin1 dengan peringatan', () => {
  const buf = Buffer.from([0x61, 0x2C, 0x62, 0x0A, 0x31, 0x2C, 0xB0, 0x43, 0x0A]); // "a,b\n1,°C" latin1
  const csv = readCsv(buf);
  assert.equal(csv.encoding, 'latin1');
  assert.ok(csv.warnings.some((w) => w.code === 'encoding_fallback_latin1'));
  assert.equal(csv.rows[0].fields[1], '\u00B0C');
});

test('gzip dibuka di memori; batas ukuran hasil dekompresi ditegakkan', () => {
  const gz = zlib.gzipSync(S03);
  const csv = readCsv(gz);
  assert.equal(csv.compressed, 'gzip');
  assert.equal(csv.rows.length, 15);
  assert.throws(() => readCsv(gz, { maxBytes: 1000 }), (err) => err instanceof CsvReadError && err.code === 'gzip_invalid');
});

test('komentar # yang dikutip atau diberi padding pemisah oleh Excel tetap komentar', () => {
  const text = [
    '"# calib_offset_V   : [0,0,0,0,0,0]",,,',
    '# session_id       : S05,,,',
    'timestamp,seq,cell_V1,current_A',
    '2026-12-20T13:05:40.561Z,77,3.3220,0.007'
  ].join('\n');
  const csv = readCsv(text);
  assert.equal(csv.comments.length, 2);
  assert.equal(csv.comments[0].text, '# calib_offset_V   : [0,0,0,0,0,0]');
  assert.equal(csv.comments[1].text, '# session_id       : S05');
  assert.deepEqual(csv.header, ['timestamp', 'seq', 'cell_V1', 'current_A']);
});

test('deteksi pemisah: titik koma (lokal Indonesia) dan petunjuk "sep="', () => {
  assert.equal(detectDelimiter('waktu;arus;tegangan\n1;-8,7;19,1\n2;-8,8;19,0\n'), ';');
  assert.equal(detectDelimiter('a\tb\tc\n1\t2\t3\n'), '\t');
  const csv = readCsv('sep=|\na|b\n1|2\n');
  assert.equal(csv.delimiter, '|');
  assert.equal(csv.delimiterSource, 'sep_hint');
  assert.equal(csv.headerLine, 2);
  assert.deepEqual(csv.rows[0].fields, ['1', '2']);
});

test('baris tidak rata dilaporkan; kolom kurang = kosong; padding kosong Excel diabaikan', () => {
  const csv = readCsv('a,b,c,,\n1,2\n3,4,5,6\n7,8,9,,\n');
  assert.deepEqual(csv.header, ['a', 'b', 'c']);
  assert.deepEqual(csv.rows[0].fields, ['1', '2', '']);
  assert.deepEqual(csv.rows[1].fields, ['3', '4', '5']);
  assert.deepEqual(csv.rows[2].fields, ['7', '8', '9']);
  assert.deepEqual(csv.ragged.map((r) => r.line), [2, 3]);
  assert.ok(csv.warnings.some((w) => w.code === 'ragged_rows'));
});

test('file tanpa header (baris pertama angka) diberi nama kolom_N', () => {
  const csv = readCsv('1,2\n3,4\n');
  assert.equal(csv.headerSynthetic, true);
  assert.deepEqual(csv.header, ['kolom_1', 'kolom_2']);
  assert.equal(csv.rows.length, 2);
});

test('parseNumber: kosong/NaN/token hilang = null (bukan 0), netralisasi apostrof, desimal koma', () => {
  assert.deepEqual(values.parseNumber(''), { value: null, status: 'empty' });
  assert.deepEqual(values.parseNumber('NaN'), { value: null, status: 'missing_token' });
  assert.deepEqual(values.parseNumber('-'), { value: null, status: 'missing_token' });
  assert.deepEqual(values.parseNumber('abc'), { value: null, status: 'invalid' });
  assert.deepEqual(values.parseNumber('1,5'), { value: null, status: 'invalid' });
  assert.deepEqual(values.parseNumber('0.00'), { value: 0, status: 'ok' });
  assert.deepEqual(values.parseNumber("'-8.8"), { value: -8.8, status: 'ok' });
  assert.deepEqual(values.parseNumber('-8,75', ','), { value: -8.75, status: 'ok' });
  assert.deepEqual(values.parseNumber('1e3'), { value: 1000, status: 'ok' });
  assert.equal(values.parseInteger('12.5').status, 'invalid');
  assert.equal(values.parseBoolean('true').value, true);
  assert.equal(values.parseBoolean('0').value, false);
});

test('parseTime: ISO UTC, ISO offset, lokal WIB, d/m/y, epoch, elapsed, tanggal mustahil', () => {
  const ref = Date.parse('2026-12-20T13:05:40.561Z');
  assert.equal(values.parseTime('2026-12-20T13:05:40.561Z', { format: 'iso' }).ms, ref);
  assert.equal(values.parseTime('2026-12-20T20:05:40.561+07:00', { format: 'iso' }).ms, ref);
  assert.equal(values.parseTime('2026-12-20 20:05:40.561', { format: 'local', offsetMinutes: 420 }).ms, ref);
  assert.equal(values.parseTime('20/12/2026 20:05:40,561', { format: 'dmy', offsetMinutes: 420 }).ms, ref);
  assert.equal(values.parseTime('12/20/2026 20:05:40.561', { format: 'mdy', offsetMinutes: 420 }).ms, ref);
  assert.equal(values.parseTime(String(ref), { format: 'epoch_ms' }).ms, ref);
  assert.equal(values.parseTime('1797771940.561', { format: 'epoch_s' }).ms, ref);
  assert.deepEqual(values.parseTime('2.5', { format: 'elapsed_s', originMs: ref }), { ms: ref + 2500, relMs: 2500, status: 'ok' });
  assert.equal(values.parseTime('2.5', { format: 'elapsed_s' }).status, 'origin_missing');
  assert.equal(values.parseTime('2026-02-30T00:00:00Z', { format: 'iso' }).status, 'invalid');
  assert.equal(values.parseTime('', { format: 'iso' }).status, 'empty');
  assert.equal(values.parseZoneOffset('WIB'), 420);
  assert.equal(values.parseZoneOffset('+0530'), 330);
  assert.equal(values.parseZoneOffset('Mars/Base'), null);
});

test('detectTimeFormat: pilihan format dari contoh nilai', () => {
  assert.equal(values.detectTimeFormat(['2026-12-20T13:05:40.561Z']).format, 'iso');
  assert.equal(values.detectTimeFormat(['2026-12-20 20:05:40']).format, 'local');
  const dmy = values.detectTimeFormat(['20/12/2026 20:05:40']);
  assert.equal(dmy.format, 'dmy');
  assert.equal(dmy.ambiguousDayMonth, false);
  assert.equal(values.detectTimeFormat(['05/12/2026 20:05:40']).ambiguousDayMonth, true);
  assert.equal(values.detectTimeFormat(['12/20/2026 20:05:40']).format, 'mdy');
  assert.equal(values.detectTimeFormat(['1797771940561']).format, 'epoch_ms');
  assert.equal(values.detectTimeFormat(['0.0', '1.0'], 'time_s').format, 'elapsed_s');
});
