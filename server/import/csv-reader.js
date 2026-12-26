'use strict';

/**
 * Pembaca CSV untuk impor historis BTMS.
 *
 * Menangani:
 *   - gzip (.csv.gz) — dibuka di memori dengan batas ukuran hasil;
 *   - BOM UTF-8, UTF-16LE (ekspor "CSV untuk Excel" V1: BOM FF FE + TAB +
 *     CRLF), UTF-16BE, UTF-16 tanpa BOM (heuristik byte nol), fallback
 *     latin1 bila bukan UTF-8 valid (dengan peringatan);
 *   - baris petunjuk Excel "sep=;";
 *   - pemisah koma, TAB, titik koma, atau pipa (deteksi otomatis);
 *   - RFC 4180: field berkutip, kutip ganda di-escape (""), koma/baris baru
 *     di dalam kutip, akhir baris CRLF/LF/CR;
 *   - baris komentar '#' (metadata header CSV lama / blok meta V2). Baris
 *     '#' yang dikutip atau diberi padding pemisah oleh Excel ("# x",,,)
 *     tetap dikenali sebagai komentar.
 *
 * Setiap baris data menyimpan teks aslinya (raw) dan nomor barisnya agar
 * dapat diaudit (disimpan sebagai raw pada NormalizedSample).
 */

const zlib = require('zlib');

const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DELIMITER_CANDIDATES = [',', '\t', ';', '|'];

class CsvReadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CsvReadError';
    this.code = code;
  }
}

function warn(list, code, message, level = 'warning') {
  list.push({ code, level, message });
}

function toBuffer(content) {
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (content instanceof ArrayBuffer) return Buffer.from(content);
  return null;
}

function looksUtf16(buf) {
  const n = Math.min(buf.length - (buf.length % 2), 4096);
  if (n < 4) return null;
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < n; i += 2) {
    if (buf[i] === 0) evenZero++;
    if (buf[i + 1] === 0) oddZero++;
  }
  const pairs = n / 2;
  if (oddZero / pairs > 0.3 && evenZero / pairs < 0.05) return 'utf-16le';
  if (evenZero / pairs > 0.3 && oddZero / pairs < 0.05) return 'utf-16be';
  return null;
}

/**
 * Dekode isi file menjadi teks.
 * @param {string|Buffer|Uint8Array|ArrayBuffer} content
 * @param {object} [opts]
 * @param {number} [opts.maxBytes]  batas ukuran (setelah dekompresi)
 * @returns {{text:string, encoding:string, bom:boolean, compressed:(string|null), byteLength:number, warnings:object[]}}
 */
function decodeContent(content, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const warnings = [];
  if (typeof content === 'string') {
    const bom = content.charCodeAt(0) === 0xFEFF;
    return {
      text: bom ? content.slice(1) : content,
      encoding: 'string',
      bom,
      compressed: null,
      byteLength: Buffer.byteLength(content, 'utf8'),
      warnings
    };
  }
  let buf = toBuffer(content);
  if (!buf) throw new CsvReadError('invalid_content', 'Isi file harus berupa teks atau Buffer.');

  let compressed = null;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = zlib.gunzipSync(buf, { maxOutputLength: maxBytes });
    } catch (err) {
      throw new CsvReadError('gzip_invalid',
        `File gzip tidak dapat dibuka atau melebihi batas ${maxBytes} byte: ${err.message}`);
    }
    compressed = 'gzip';
  }
  if (buf.length > maxBytes) {
    throw new CsvReadError('too_large', `Ukuran file ${buf.length} byte melebihi batas ${maxBytes} byte.`);
  }

  let encoding;
  let bom = false;
  let text;
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    encoding = 'utf-16le';
    bom = true;
    text = buf.subarray(2).toString('utf16le');
  } else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    encoding = 'utf-16be';
    bom = true;
    const body = Buffer.from(buf.subarray(2, buf.length - (buf.length % 2)));
    text = body.swap16().toString('utf16le');
  } else if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    encoding = 'utf-8';
    bom = true;
    text = buf.subarray(3).toString('utf8');
  } else {
    const guess = looksUtf16(buf);
    if (guess === 'utf-16le') {
      encoding = 'utf-16le';
      text = buf.subarray(0, buf.length - (buf.length % 2)).toString('utf16le');
      warn(warnings, 'encoding_utf16_no_bom', 'File terdeteksi UTF-16LE tanpa BOM (heuristik byte nol).', 'info');
    } else if (guess === 'utf-16be') {
      encoding = 'utf-16be';
      text = Buffer.from(buf.subarray(0, buf.length - (buf.length % 2))).swap16().toString('utf16le');
      warn(warnings, 'encoding_utf16_no_bom', 'File terdeteksi UTF-16BE tanpa BOM (heuristik byte nol).', 'info');
    } else {
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
        encoding = 'utf-8';
      } catch (err) {
        text = buf.toString('latin1');
        encoding = 'latin1';
        warn(warnings, 'encoding_fallback_latin1',
          'File bukan UTF-8 yang valid; dibaca sebagai latin1. Periksa karakter non-ASCII (mis. "°", "—").');
      }
    }
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return { text, encoding, bom, compressed, byteLength: buf.length, warnings };
}

function detectLineEnding(text) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) { crlf++; i++; } else cr++;
    } else if (ch === 10) {
      lf++;
    }
  }
  const kinds = [crlf && 'CRLF', lf && 'LF', cr && 'CR'].filter(Boolean);
  if (kinds.length === 0) return 'none';
  return kinds.length === 1 ? kinds[0] : 'mixed';
}

/** Hitung kemunculan pemisah di luar kutip pada satu baris. */
function countOutsideQuotes(line, delimiter) {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { i++; continue; }
      quoted = !quoted;
    } else if (!quoted && ch === delimiter) {
      count++;
    }
  }
  return count;
}

/**
 * Deteksi pemisah dari baris non-komentar pertama. Kandidat dengan jumlah
 * kemunculan paling konsisten (modus terbanyak) dan > 0 dipilih.
 */
function detectDelimiter(text) {
  const lines = [];
  let start = 0;
  while (start < text.length && lines.length < 40) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end).replace(/\r$/, '');
    start = end + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('"#')) continue;
    lines.push(line);
  }
  if (!lines.length) return ',';
  let best = null;
  for (const delimiter of DELIMITER_CANDIDATES) {
    const counts = lines.map((line) => countOutsideQuotes(line, delimiter));
    const freq = new Map();
    for (const c of counts) if (c > 0) freq.set(c, (freq.get(c) || 0) + 1);
    if (!freq.size) continue;
    const [modeCount, modeFreq] = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
    const score = modeFreq * 1000 + modeCount;
    if (!best || score > best.score) best = { delimiter, score };
  }
  return best ? best.delimiter : ',';
}

/**
 * Pecah teks menjadi rekaman RFC 4180.
 * @returns {Array<{kind:'data'|'comment'|'empty', line:number, endLine:number, fields?:string[], raw:string, unterminatedQuote?:boolean}>}
 */
function parseRecords(text, delimiter, lineOffset = 0) {
  const records = [];
  const n = text.length;
  let i = 0;
  let line = 1 + lineOffset;

  const consumeTerminator = () => {
    if (text[i] === '\r') {
      i++;
      if (text[i] === '\n') i++;
      line++;
    } else if (text[i] === '\n') {
      i++;
      line++;
    }
  };

  while (i < n) {
    const startIndex = i;
    const startLine = line;

    if (text[i] === '#') {
      let end = i;
      while (end < n && text[end] !== '\n' && text[end] !== '\r') end++;
      const raw = text.slice(i, end);
      // Padding pemisah dari Excel ("# key : value,,,,") dibuang dari teks komentar.
      let stop = raw.length;
      while (stop > 0 && (raw[stop - 1] === delimiter || raw[stop - 1] === ' ' || raw[stop - 1] === '\t')) stop--;
      records.push({ kind: 'comment', line: startLine, endLine: startLine, text: raw.slice(0, stop), raw });
      i = end;
      consumeTerminator();
      continue;
    }

    const fields = [];
    let field = '';
    let quoted = false;
    let fieldWasQuoted = false;
    let anyQuoted = false;
    let endIndex = n;
    let terminated = false;

    while (i < n) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
          quoted = false;
          i++;
          continue;
        }
        if (ch === '\n' || (ch === '\r' && text[i + 1] !== '\n')) line++;
        field += ch;
        i++;
        continue;
      }
      if (ch === '"' && field === '' && !fieldWasQuoted) {
        quoted = true;
        fieldWasQuoted = true;
        anyQuoted = true;
        i++;
        continue;
      }
      if (ch === delimiter) {
        fields.push(field);
        field = '';
        fieldWasQuoted = false;
        i++;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        endIndex = i;
        terminated = true;
        break;
      }
      field += ch;
      i++;
    }
    if (!terminated) endIndex = i;
    fields.push(field);
    const raw = text.slice(startIndex, endIndex);
    const endLine = line;
    if (terminated) consumeTerminator();

    const allEmpty = fields.every((f) => f.trim() === '');
    if (allEmpty && !anyQuoted) {
      records.push({ kind: 'empty', line: startLine, endLine, raw, blankRow: fields.length > 1 });
      continue;
    }
    // Baris '#' yang dikutip (ekspor Excel) atau diberi padding pemisah.
    if (fields[0].trimStart().startsWith('#') && fields.slice(1).every((f) => f.trim() === '')) {
      records.push({ kind: 'comment', line: startLine, endLine, text: fields[0].trim(), raw });
      continue;
    }
    const record = { kind: 'data', line: startLine, endLine, fields, raw };
    if (quoted) record.unterminatedQuote = true;
    records.push(record);
  }
  return records;
}

function isNumericCell(text) {
  const s = String(text).trim().replace(/^'/, '');
  return s !== '' && /^[+-]?(?:\d+[.,]?\d*|[.,]\d+)(?:[eE][+-]?\d+)?$/.test(s);
}

function normalizeHeader(fields, warnings) {
  const names = fields.map((f) => String(f).replace(/^\uFEFF/, '').trim());
  // Kolom kosong di ujung (padding Excel) dibuang.
  while (names.length > 1 && names[names.length - 1] === '') names.pop();
  const seen = new Map();
  return names.map((name, index) => {
    let finalName = name || `kolom_${index + 1}`;
    if (!name) {
      warn(warnings, 'header_empty_name', `Nama kolom ke-${index + 1} kosong; dinamai "${finalName}".`);
    }
    if (seen.has(finalName)) {
      const count = seen.get(finalName) + 1;
      seen.set(finalName, count);
      const renamed = `${finalName}_${count}`;
      warn(warnings, 'header_duplicate_name',
        `Nama kolom "${finalName}" muncul lebih dari sekali; kemunculan ke-${count} dinamai "${renamed}".`);
      finalName = renamed;
    } else {
      seen.set(finalName, 1);
    }
    return finalName;
  });
}

/**
 * Baca CSV lengkap.
 *
 * @param {string|Buffer|Uint8Array} content
 * @param {object} [opts]
 * @param {string} [opts.delimiter]     paksa pemisah
 * @param {boolean} [opts.hasHeader]    paksa ada/tidaknya baris header
 * @param {number} [opts.maxBytes]
 * @returns {{
 *   encoding:string, bom:boolean, compressed:(string|null), byteLength:number,
 *   delimiter:string, delimiterSource:'option'|'sep_hint'|'detected', lineEnding:string,
 *   comments:Array<{line:number, text:string, position:'preamble'|'body'}>,
 *   header:string[], headerLine:(number|null), headerSynthetic:boolean,
 *   rows:Array<{line:number, fields:string[], raw:string}>,
 *   emptyLines:number, blankRows:number, ragged:Array<{line:number, expected:number, actual:number}>,
 *   warnings:object[], decodedText:string
 * }}
 */
function readCsv(content, opts = {}) {
  const decoded = decodeContent(content, opts);
  const warnings = [...decoded.warnings];
  let text = decoded.text;
  let lineOffset = 0;
  let delimiterSource = 'detected';
  let delimiter = null;

  const sep = /^sep=(.)[ \t]*(\r\n|\n|\r)/i.exec(text);
  if (sep) {
    delimiter = sep[1];
    delimiterSource = 'sep_hint';
    text = text.slice(sep[0].length);
    lineOffset = 1;
  }
  if (opts.delimiter) {
    delimiter = opts.delimiter;
    delimiterSource = 'option';
  }
  if (!delimiter) delimiter = detectDelimiter(text);

  const records = parseRecords(text, delimiter, lineOffset);
  const comments = [];
  const dataRecords = [];
  let emptyLines = 0;
  let blankRows = 0;
  let seenData = false;
  for (const r of records) {
    if (r.kind === 'comment') {
      comments.push({ line: r.line, text: r.text, position: seenData ? 'body' : 'preamble' });
    } else if (r.kind === 'empty') {
      if (r.blankRow) blankRows++; else emptyLines++;
    } else {
      seenData = true;
      dataRecords.push(r);
      if (r.unterminatedQuote) {
        warn(warnings, 'unterminated_quote',
          `Tanda kutip pada baris ${r.line} tidak ditutup sampai akhir file; isi sisa file masuk ke satu field.`, 'error');
      }
    }
  }

  let header = [];
  let headerLine = null;
  let headerSynthetic = false;
  let bodyRecords = dataRecords;
  if (dataRecords.length) {
    const first = dataRecords[0];
    const numericCount = first.fields.filter(isNumericCell).length;
    const looksNumeric = numericCount === first.fields.length && first.fields.length > 0;
    const hasHeader = opts.hasHeader !== undefined ? Boolean(opts.hasHeader) : !looksNumeric;
    if (hasHeader) {
      header = normalizeHeader(first.fields, warnings);
      headerLine = first.line;
      bodyRecords = dataRecords.slice(1);
    } else {
      header = first.fields.map((_, idx) => `kolom_${idx + 1}`);
      headerSynthetic = true;
      warn(warnings, 'header_missing',
        'Baris pertama berisi angka seluruhnya; file dianggap tanpa header dan kolom dinamai kolom_1, kolom_2, …');
    }
  }

  const ragged = [];
  const rows = bodyRecords.map((r) => {
    let fields = r.fields;
    if (fields.length > header.length) {
      const extra = fields.slice(header.length);
      if (extra.some((f) => f.trim() !== '')) {
        ragged.push({ line: r.line, expected: header.length, actual: fields.length });
      }
      fields = fields.slice(0, header.length);
    } else if (fields.length < header.length) {
      ragged.push({ line: r.line, expected: header.length, actual: fields.length });
      fields = fields.concat(new Array(header.length - fields.length).fill(''));
    }
    return { line: r.line, fields, raw: r.raw };
  });
  if (ragged.length) {
    warn(warnings, 'ragged_rows',
      `${ragged.length} baris memiliki jumlah kolom berbeda dari header (${header.length}); ` +
      `kolom kurang dianggap kosong, kelebihan diabaikan. Contoh baris: ${ragged.slice(0, 5).map((r) => r.line).join(', ')}.`);
  }

  return {
    encoding: decoded.encoding,
    bom: decoded.bom,
    compressed: decoded.compressed,
    byteLength: decoded.byteLength,
    delimiter,
    delimiterSource,
    lineEnding: detectLineEnding(decoded.text),
    comments,
    header,
    headerLine,
    headerSynthetic,
    rows,
    emptyLines,
    blankRows,
    ragged,
    warnings,
    decodedText: decoded.text
  };
}

module.exports = {
  DEFAULT_MAX_BYTES,
  CsvReadError,
  decodeContent,
  detectDelimiter,
  detectLineEnding,
  parseRecords,
  readCsv
};
