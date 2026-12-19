'use strict';

// CSV untuk Excel: UTF-16LE + BOM, dipisah tab (diverifikasi di Excel 16 dengan
// locale en-ID; format lama UTF-8 + "sep=," merusak karakter non-ASCII dan
// membuat "=1+1" dievaluasi sebagai formula).

const assert = require('node:assert/strict');
const { toExcelCsv } = require('../server/util/excel-csv');
const { parseCsv } = require('../server/export/csv-format');

const input = [
  '# BTMS-LHP Battery Monitoring — Teknik Instrumentasi',
  '# calib_offset_V : [0.1,0.2,0.3]',
  'timestamp,elapsed_s,pack_V',
  '2026-12-19T05:22:04.093Z,0,20.1',
  ''
].join('\n');

const output = toExcelCsv(input);
assert.ok(Buffer.isBuffer(output));
assert.deepEqual([...output.subarray(0, 2)], [0xFF, 0xFE], 'UTF-16LE BOM');
const text = output.subarray(2).toString('utf16le');
assert.ok(!text.includes('sep='), 'tanpa baris sep= (membuat Excel mengabaikan BOM)');
const rows = parseCsv(text, '\t');
assert.deepEqual(rows[0], ['# BTMS-LHP Battery Monitoring — Teknik Instrumentasi'], 'metadata Unicode utuh di satu kolom');
assert.deepEqual(rows[1], ['# calib_offset_V : [0.1,0.2,0.3]'], 'koma metadata tidak memecah kolom');
assert.deepEqual(rows[2], ['timestamp', 'elapsed_s', 'pack_V'], 'header dipisah tab');
assert.deepEqual(rows[3], ['2026-12-19T05:22:04.093Z', '0', '20.1'], 'baris sampel utuh');
assert.equal(rows.length, 4, 'tanpa baris kosong tambahan');

console.log('Excel-compatible CSV formatting: OK');
