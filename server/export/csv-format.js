'use strict';

/**
 * Format CSV untuk diunduh dan dibuka di Microsoft Excel.
 *
 * Berkas CSV kanonis di data/ TIDAK diubah; fungsi di sini hanya dipakai saat
 * mengunduh. Alasan formatnya (diuji di Excel 16, locale en-ID: pemisah daftar
 * ';', desimal ','):
 *   - UTF-8 + "sep=,"  -> kolom terpisah, tetapi Excel mengabaikan BOM sehingga
 *                         karakter non-ASCII rusak (— menjadi â€”), dan "=1+1"
 *                         dievaluasi sebagai formula.
 *   - UTF-8 BOM, koma  -> semua kolom masuk ke kolom A pada locale ber-';'.
 *   - UTF-16LE BOM, tab -> kolom terpisah dan Unicode benar di locale mana pun.
 * Karena itu ekspor "CSV untuk Excel" memakai UTF-16LE + tab.
 */

const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * Parser CSV RFC 4180: tanda kutip ganda, koma dan baris baru di dalam kutip.
 * Baris yang diawali '#' di awal rekaman dibaca utuh sebagai satu field
 * (metadata sesi), sehingga koma di dalamnya tidak memecah kolom.
 */
function parseCsv(text, delimiter = ',') {
  const src = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let i = 0;
  let quoted = false;
  let atRecordStart = true;

  while (i < src.length) {
    const ch = src[i];
    if (atRecordStart && !quoted && ch === '#') {
      let end = src.indexOf('\n', i);
      if (end === -1) end = src.length;
      rows.push([src.slice(i, end).replace(/\r$/, '')]);
      i = end + 1;
      continue;
    }
    atRecordStart = false;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === '') { quoted = true; i++; continue; }
    if (ch === delimiter) { row.push(field); field = ''; i++; continue; }
    if (ch === '\r' || ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
      if (ch === '\r' && src[i + 1] === '\n') i++;
      i++; atRecordStart = true; continue;
    }
    field += ch; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function isNumericText(value) {
  return typeof value === 'string' && NUMERIC.test(value.trim());
}

/**
 * Cegah teks dibaca sebagai formula spreadsheet (=, +, -, @, tab, CR di awal).
 * Angka, termasuk angka negatif seperti "-8.8", tidak diubah.
 */
function neutralizeFormula(value) {
  if (value == null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const text = String(value);
  if (isNumericText(text)) return text;
  return FORMULA_START.test(text) ? `'${text}` : text;
}

function quoteField(text, delimiter) {
  return /["\r\n]/.test(text) || text.includes(delimiter) || /^\s|\s$/.test(text)
    ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Satu baris CSV: setiap field dinetralkan dari formula lalu di-quote bila perlu. */
function canonicalRow(fields) {
  // Payload mentah tidak boleh diberi awalan atau dikonversi menjadi angka.
  return fields.map(v => quoteField(v == null || (typeof v === 'number' && !Number.isFinite(v))
    ? '' : String(v), ',')).join(',');
}

function formatRow(fields, delimiter = '\t') {
  return fields.map((f) => quoteField(neutralizeFormula(f), delimiter)).join(delimiter);
}

/** Baris-baris -> Buffer UTF-16LE dengan BOM, dipisah tab, akhir baris CRLF. */
function encodeExcelCsv(lines) {
  return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf16le')]);
}

/** Isi CSV kanonis (koma, UTF-8) -> CSV untuk Excel. Metadata '#' tetap satu sel. */
function toExcelCsv(content) {
  const rows = parseCsv(content);
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
  return encodeExcelCsv(rows.map((r) => formatRow(r)));
}

module.exports = { canonicalRow, parseCsv, isNumericText, neutralizeFormula, formatRow, encodeExcelCsv, toExcelCsv };
