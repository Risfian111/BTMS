'use strict';

/**
 * Pembantu workbook Excel (.xlsx) berbasis exceljs, mode streaming.
 *
 * Baris ditulis langsung ke stream (respons HTTP), tidak ditahan seluruhnya
 * di memori. Nilai selalu ditulis sebagai angka, tanggal, atau teks biasa,
 * tidak pernah sebagai formula, sehingga teks berawalan '=' tetap teks.
 */

const ExcelJS = require('exceljs');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const EXCEL_MAX_ROWS = 1048576;

// Warna header mengikuti dashboard: biru aksen = angka, hijau tua = waktu,
// abu-abu gelap = teks/status.
const HEADER_COLORS = { num: 'FF257DE0', int: 'FF257DE0', time: 'FF1F7A5A', text: 'FF4B5563' };
const ACCENT = 'FF257DE0';
const TIME_FMT = 'yyyy-mm-dd hh:mm:ss';

/** Nama kolom -> jenis dan format angka. Berlaku untuk header CSV sesi maupun ekspor database. */
function columnKind(name) {
  const n = String(name).toLowerCase();
  if (/_lokal$/.test(n)) return { kind: 'time', numFmt: TIME_FMT };
  if (/^(sample_id|seq|sequence|uptime_ms|bms_online|ov|uv|oc|ot|bms_trip|valid|current_flowing|acknowledged|alarm_bits)$/.test(n) ||
      /(_idx|_valid|^valid_\w+)$/.test(n)) return { kind: 'int', numFmt: '0' };
  if (n === 'elapsed_s') return { kind: 'num', numFmt: '0.0' };
  if (/soc/.test(n)) return { kind: 'num', numFmt: '0.0' };
  if (/_pct$/.test(n)) return { kind: 'num', numFmt: '0.000' };
  if (/^ah|_ah$/.test(n)) return { kind: 'num', numFmt: '0.0000' };
  if (/^wh|_wh$/.test(n)) return { kind: 'num', numFmt: '0.000' };
  if (/temp|_c$|_c\d+$/.test(n)) return { kind: 'num', numFmt: '0.00' };
  if (/power|_w$/.test(n)) return { kind: 'num', numFmt: '0.00' };
  if (/current|_a$|^i_/.test(n)) return { kind: 'num', numFmt: '0.000' };
  if (/vnode|cell_?v|_v$|_v\d+$|^v_|^dv|^pack_v/.test(n)) return { kind: 'num', numFmt: '0.0000' };
  if (/^(actual|threshold)$/.test(n)) return { kind: 'num', numFmt: '0.000' };
  return { kind: 'text', numFmt: null };
}

/** Epoch ms -> Date yang, ditulis exceljs, tampil sebagai jam lokal server. */
function localDate(ms) {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
}

function tzLabel(ms = Date.now()) {
  const off = -new Date(ms).getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function createWorkbook(stream) {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  wb.creator = 'BTMS Dashboard';
  wb.created = new Date();
  return wb;
}

function displayLength(value, numFmt) {
  if (value == null) return 0;
  if (value instanceof Date) return TIME_FMT.length;
  if (typeof value === 'number') return numFmt ? Math.max(numFmt.length, String(Math.trunc(value)).length + 5) : String(value).length;
  return String(value).split('\n').reduce((m, l) => Math.max(m, l.length), 0);
}

/** Lebar kolom dari header + contoh isi, dibatasi agar tetap nyaman dipakai. */
function columnWidths(headers, kinds, sampleRows) {
  return headers.map((h, c) => {
    let w = String(h).length + 2;
    for (const r of sampleRows) w = Math.max(w, displayLength(r[c], kinds[c].numFmt) + 2);
    return Math.max(8, Math.min(kinds[c].kind === 'text' ? 48 : 22, w));
  });
}

/**
 * Menulis satu tabel: header tebal berwarna (baris 1), freeze header, filter,
 * format angka per kolom. `rows` boleh iterable atau async iterable berisi
 * array nilai. Bila melebihi batas baris Excel, dilanjutkan ke sheet
 * "<nama> (2)", dst., masing-masing dengan header sendiri.
 * Mengembalikan jumlah baris data yang ditulis.
 */
async function writeTable(wb, name, headers, rows, { sampleRows = [], yieldEvery = 2000 } = {}) {
  const kinds = headers.map(columnKind);
  const widths = columnWidths(headers, kinds, sampleRows);
  let sheetNo = 0;
  let ws = null;
  let rowInSheet = 0;
  let total = 0;

  const finishSheet = () => {
    if (!ws) return;
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, rowInSheet + 1), column: headers.length } };
    ws.commit();
  };
  const openSheet = () => {
    finishSheet();
    sheetNo++;
    ws = wb.addWorksheet(sheetNo === 1 ? name : `${name} (${sheetNo})`, {
      views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }]
    });
    ws.columns = headers.map((h, c) => ({
      key: `c${c}`,
      width: widths[c],
      style: kinds[c].numFmt ? { numFmt: kinds[c].numFmt } : {}
    }));
    const head = ws.getRow(1);
    headers.forEach((h, c) => {
      const cell = head.getCell(c + 1);
      cell.value = String(h);
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_COLORS[kinds[c].kind] } };
      cell.alignment = { vertical: 'middle', horizontal: kinds[c].kind === 'text' ? 'left' : 'center' };
    });
    head.commit();
    rowInSheet = 0;
  };

  openSheet();
  for await (const values of rows) {
    if (rowInSheet >= EXCEL_MAX_ROWS - 1) openSheet();
    ws.addRow(values.map((v) => (v === undefined ? null : v))).commit();
    rowInSheet++;
    total++;
    if (yieldEvery && total % yieldEvery === 0) await new Promise((r) => setImmediate(r));
  }
  finishSheet();
  return total;
}

/**
 * Sheet ringkasan dua kolom (Keterangan | Nilai) dengan judul dan bagian.
 * items: { title, subtitle?, sections: [{ heading, rows: [[label, value, numFmt?]] }] }
 */
function writeSummarySheet(wb, name, { title, subtitle, sections }) {
  const ws = wb.addWorksheet(name);
  const labelWidth = Math.min(40, Math.max(22, ...sections.flatMap((s) => s.rows.map((r) => String(r[0]).length + 2))));
  const valueWidth = Math.min(90, Math.max(30, ...sections.flatMap((s) => s.rows.map((r) => displayLength(r[1]) + 2))));
  ws.columns = [{ key: 'k', width: labelWidth }, { key: 'v', width: valueWidth }];

  const add = (values, style) => {
    const row = ws.addRow(values);
    if (style) style(row);
    row.commit();
  };
  add([title], (r) => { r.getCell(1).font = { bold: true, size: 15, color: { argb: ACCENT } }; r.height = 22; });
  if (subtitle) add([subtitle], (r) => { r.getCell(1).font = { italic: true, color: { argb: 'FF6B7280' } }; });

  for (const section of sections) {
    add([]);
    add([section.heading], (r) => {
      for (const c of [1, 2]) {
        r.getCell(c).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        r.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ACCENT } };
      }
    });
    for (const [label, value, numFmt] of section.rows) {
      add([label, value ?? '-'], (r) => {
        r.getCell(1).font = { bold: true, color: { argb: 'FF374151' } };
        const v = r.getCell(2);
        v.alignment = { horizontal: 'left', vertical: 'top', wrapText: typeof value === 'string' && value.length > 60 };
        if (value instanceof Date) v.numFmt = TIME_FMT;
        else if (numFmt) v.numFmt = numFmt;
      });
    }
  }
  ws.commit();
}

/** Nama berkas aman untuk header Content-Disposition. */
function safeFileName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/_+/g, '_').slice(0, 150);
}

function setDownloadHeaders(res, fileName, contentType, rows) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.setHeader('Cache-Control', 'no-store');
  if (Number.isFinite(rows)) res.setHeader('X-Export-Rows', String(rows));
}

/** yyyymmdd-HHMMSS dalam jam lokal server, untuk nama berkas. */
function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

module.exports = {
  XLSX_MIME, EXCEL_MAX_ROWS, TIME_FMT, columnKind, localDate, tzLabel, createWorkbook,
  writeTable, writeSummarySheet, safeFileName, setDownloadHeaders, stamp
};
