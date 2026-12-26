'use strict';

/**
 * Pembantu workbook Excel (.xlsx) berbasis exceljs, mode streaming.
 *
 * Baris ditulis langsung ke stream (respons HTTP), tidak ditahan seluruhnya
 * di memori. Nilai selalu ditulis sebagai angka, tanggal, atau teks biasa,
 * dengan formula terbatas pada ekspresi yang dibuat aplikasi. Teks dari
 * pengguna atau perangkat tidak pernah ditulis sebagai formula.
 */

const ExcelJS = require('exceljs');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const EXCEL_MAX_ROWS = 1048576;

// Warna header mengikuti dashboard: biru aksen = angka, hijau tua = waktu,
// abu-abu gelap = teks/status.
const HEADER_COLORS = { num: 'FF257DE0', int: 'FF257DE0', time: 'FF1F7A5A', text: 'FF4B5563' };
const ACCENT = 'FF257DE0';
const TIME_FMT = 'yyyy-mm-dd hh:mm:ss';
const FONT = Object.freeze({ name: 'Arial', size: 10 });
const font = (extra) => ({ ...FONT, ...extra });

// Aturan pertama yang cocok berlaku. Kolom status, sumber, dan metode berisi
// teks walaupun namanya memuat besaran (current_method, temp_status1).
const COLUMN_RULES = [
  [/_lokal$/, 'time', TIME_FMT],
  [/(_source|_method|_direction|_basis|_mode|_quality|_state|_polarity|_warnings|_version|_status\d*|_reasons\d*)$/, 'text', null],
  [/^(sample_id|seq|sequence|bms_online|ov|uv|oc|ot|bms_trip|valid|invalid|count|pairs|step|samples|stable|uncertain|complete|alarm_sensor)$/, 'int', '0'],
  [/^(current_flowing|acknowledged|alarm_bits|alarm_active|sensor_fault|sign_known|can_connected|can_current_out_of_range)$/, 'int', '0'],
  [/^(polarity_mismatch|calibration_verified|duplicates|lost_frames|invalid_frames|rejected_samples|samples_(before|after))$/, 'int', '0'],
  [/(_idx|_index|_count|_gap|_ms|_valid|^valid_\w+|^ntc_adc\d+)$/, 'int', '0'],
  [/(_gain|offset_a)$/, 'num', '0.0000000'],
  [/(_signed_a|_normalized_a)$/, 'num', '0.00000'],
  [/^(mean|median|min|max|stdev|range|mae|rmse|bias|r2|slope|intercept|ci95_\w+)$|_ohm$/, 'num', '0.0000'],
  [/soc|_mohm$|_cell_mv$|_duration_min$/, 'num', '0.0'],
  [/_pct$|_s$|_mv$|c_rate/, 'num', '0.000'],
  [/^ah|_ah$/, 'num', '0.0000'],
  [/^wh|_wh$/, 'num', '0.000'],
  [/temp|_c$|_c\d+$/, 'num', '0.00'],
  [/power|_w$/, 'num', '0.00'],
  [/current|_a$|^i_/, 'num', '0.000'],
  [/vnode|cell_?v|_v$|_v\d+$|^v_|^dv|^pack_v/, 'num', '0.0000'],
  [/^(actual|threshold)$/, 'num', '0.000']
];

/** Nama kolom -> jenis dan format angka. Berlaku untuk header CSV sesi maupun ekspor database. */
function columnKind(name) {
  const n = String(name).toLowerCase();
  const [, kind, numFmt] = COLUMN_RULES.find(([pattern]) => pattern.test(n)) || [null, 'text', null];
  return { kind, numFmt };
}

/** Excel tidak menyimpan zona waktu. Jam lokal selalu Asia/Jakarta (WIB). */
function localDate(ms) {
  return Number.isFinite(ms) ? new Date(ms + 7*3600000) : null;
}

function tzLabel() { return 'UTC+07:00'; }

function createWorkbook(stream) {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  wb.creator = 'BTMS Dashboard';
  wb.created = new Date();
  return wb;
}

/** 1 -> A, 27 -> AA. */
function columnLetter(n) {
  let out = '';
  for (let k = n; k > 0; k = Math.floor((k - 1) / 26)) out = String.fromCharCode(65 + (k - 1) % 26) + out;
  return out;
}

/** Syarat penandaan merah sel baris 2 untuk satu kolom mutu data. */
function highlightTest(key, letter) {
  if (/^valid_\w+_mask$/.test(key)) return `${letter}2<63`;
  if (key.startsWith('valid_')) return `${letter}2=0`;
  if (['sensor_fault', 'alarm_active'].includes(key)) return `${letter}2=1`;
  return `${letter}2<>"${key.startsWith('temp_status') ? 'NORMAL' : 'GOOD'}"`;
}

function displayLength(value, numFmt) {
  if (value == null) return 0;
  if (value instanceof Date) return TIME_FMT.length;
  if (typeof value === 'number') return numFmt ? Math.max(numFmt.length, String(Math.trunc(value)).length + 5) : String(value).length;
  return String(value).split('\n').reduce((m, l) => Math.max(m, l.length), 0);
}

/** Lebar kolom dari header + contoh isi, dibatasi agar tetap nyaman dipakai. */
function columnWidths(headers, kinds, sampleRows, textWidth) {
  return headers.map((h, c) => {
    let w = String(h).length + 2;
    // Huruf besar Arial lebih lebar dari lebar rata-rata yang dipakai Excel.
    for (const r of sampleRows) {
      const extra = typeof r[c] === 'string' ? (r[c].match(/[A-Z_]/g)?.length ?? 0) * 0.35 : 0;
      w = Math.max(w, Math.ceil(displayLength(r[c], kinds[c].numFmt) + extra) + 2);
    }
    return Math.max(8, Math.min(kinds[c].kind === 'text' ? textWidth : 22, w));
  });
}

/**
 * Menulis satu tabel: header tebal berwarna (baris 1), freeze header, filter,
 * format angka per kolom. `rows` boleh iterable atau async iterable berisi
 * array nilai. Bila melebihi batas baris Excel, dilanjutkan ke sheet
 * "<nama> (2)", dst., masing-masing dengan header sendiri.
 * Bila textWidth lebih dari 48, teks panjang dibungkus dalam selnya.
 * Mengembalikan jumlah baris data yang ditulis.
 */
async function writeTable(wb, name, headers, rows, { sampleRows = [], yieldEvery = 2000, highlight = [], textWidth = 48 } = {}) {
  const kinds = headers.map(columnKind);
  const widths = columnWidths(headers, kinds, sampleRows, textWidth);
  const wrap = textWidth > 48 ? { alignment: { vertical: 'top', wrapText: true } } : {};
  let sheetNo = 0;
  let ws = null;
  let rowInSheet = 0;
  let total = 0;

  const finishSheet = () => {
    if (!ws) return;
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, rowInSheet + 1), column: headers.length } };
    for (const key of highlight) {
      const col = headers.indexOf(key) + 1;
      if (!col || !rowInSheet) continue;
      const letter = columnLetter(col);
      ws.addConditionalFormatting({ ref:letter+'2:'+letter+(rowInSheet+1),
        rules:[{type:'expression',formulae:['AND('+letter+'2<>"",'+highlightTest(key,letter)+')'],
          style:{ fill:{type:'pattern', pattern:'solid', bgColor:{argb:'FFFFC7CE'}} }}] });
    }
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
      cell.font = font({ bold: true, color: { argb: 'FFFFFFFF' } });
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_COLORS[kinds[c].kind] } };
      cell.alignment = { vertical: 'middle', horizontal: kinds[c].kind === 'text' ? 'left' : 'center' };
    });
    head.commit();
    rowInSheet = 0;
  };

  // Satu objek gaya per kolom dipakai bersama, sehingga ExcelJS tidak
  // memproses gaya yang sama untuk setiap sel. Sel kosong tidak ditulis.
  const styles = kinds.map(({ numFmt }) => (numFmt ? { font: FONT, numFmt } : { font: FONT, ...wrap }));
  const setStyle = (cell, c) => { if (c <= styles.length) cell.style = styles[c - 1]; };
  openSheet();
  for await (const values of rows) {
    if (rowInSheet >= EXCEL_MAX_ROWS - 1) openSheet();
    const row = ws.addRow(values.map((v) => v ?? undefined));
    row.eachCell(setStyle);
    row.commit();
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
  const ws = wb.addWorksheet(name, {views:[{state:'frozen',ySplit:1}]});
  const labelWidth = Math.min(58, Math.max(22, ...sections.flatMap((s) => s.rows.map((r) => String(r[0]).length + 2))));
  const valueWidth = Math.min(90, Math.max(30, ...sections.flatMap((s) => s.rows.map((r) => displayLength(r[1]) + 2))));
  ws.columns = [{ key: 'k', width: labelWidth }, { key: 'v', width: valueWidth }];

  const add = (values, style) => {
    const row = ws.addRow(values);
    if (style) style(row);
    row.commit();
  };
  add([title], (r) => { r.getCell(1).font = font({ bold: true, size: 15, color: { argb: ACCENT } }); r.height = 22; });
  if (subtitle) add([subtitle], (r) => { r.getCell(1).font = font({ italic: true, color: { argb: 'FF6B7280' } }); });

  for (const section of sections) {
    add([]);
    add([section.heading], (r) => {
      for (const c of [1, 2]) {
        r.getCell(c).font = font({ bold: true, color: { argb: 'FFFFFFFF' } });
        r.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ACCENT } };
      }
    });
    for (const [label, value, numFmt] of section.rows) {
      add([label, value ?? '-'], (r) => {
        r.getCell(1).font = font({ bold: true, color: { argb: 'FF374151' } });
        r.getCell(1).alignment = { vertical: 'top' };
        const v = r.getCell(2);
        v.font = FONT;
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
  const d = localDate(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

module.exports = {
  XLSX_MIME, EXCEL_MAX_ROWS, TIME_FMT, font, columnKind, columnLetter, localDate, tzLabel, createWorkbook,
  writeTable, writeSummarySheet, safeFileName, setDownloadHeaders, stamp
};
