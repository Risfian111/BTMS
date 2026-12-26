'use strict';

/**
 * Parser nilai sel CSV untuk impor historis: angka, boolean, bilangan bulat,
 * dan waktu.
 *
 * Prinsip:
 *   - Sel kosong dan token "tidak tersedia" (NaN, NA, null, -, …) = null.
 *     Nilai seperti itu TIDAK PERNAH dianggap 0.
 *   - Teks yang bukan angka = null dengan status 'invalid' (dilaporkan),
 *     bukan ditebak.
 *   - Apostrof di depan sel (netralisasi formula dari ekspor Excel V1/V2)
 *     dibuang sebelum parsing.
 *   - Waktu lokal tanpa zona waktu memerlukan asumsi zona (default WIB,
 *     +07:00) yang dicatat oleh pemanggil sebagai asumsi impor.
 */

const MISSING_TOKENS = new Set(['nan', 'na', 'n/a', '#n/a', 'null', 'none', 'nil', '-', '--', '\u2013', '\u2014']);

const NUMBER_DOT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const NUMBER_COMMA = /^[+-]?(?:\d+,?\d*|,\d+)(?:[eE][+-]?\d+)?$/;

/** Buang apostrof netralisasi formula dan spasi tepi. */
function cleanCell(text) {
  if (text === null || text === undefined) return '';
  let s = String(text).trim();
  if (s.startsWith("'")) s = s.slice(1).trim();
  return s;
}

/**
 * @param {string} text
 * @param {'.'|','} [decimal='.']
 * @returns {{value:(number|null), status:'ok'|'empty'|'missing_token'|'invalid'}}
 */
function parseNumber(text, decimal = '.') {
  const s = cleanCell(text);
  if (s === '') return { value: null, status: 'empty' };
  if (MISSING_TOKENS.has(s.toLowerCase())) return { value: null, status: 'missing_token' };
  let candidate = s;
  if (decimal === ',') {
    if (!NUMBER_COMMA.test(s)) return { value: null, status: 'invalid' };
    candidate = s.replace(',', '.');
  } else if (!NUMBER_DOT.test(s)) {
    return { value: null, status: 'invalid' };
  }
  const value = Number(candidate);
  if (!Number.isFinite(value)) return { value: null, status: 'invalid' };
  return { value, status: 'ok' };
}

const TRUE_TOKENS = new Set(['1', 'true', 'yes', 'ya', 'y', 'valid', 'ok']);
const FALSE_TOKENS = new Set(['0', 'false', 'no', 'tidak', 'n', 'invalid']);

/** @returns {{value:(boolean|null), status:'ok'|'empty'|'missing_token'|'invalid'}} */
function parseBoolean(text) {
  const s = cleanCell(text).toLowerCase();
  if (s === '') return { value: null, status: 'empty' };
  if (TRUE_TOKENS.has(s)) return { value: true, status: 'ok' };
  if (FALSE_TOKENS.has(s)) return { value: false, status: 'ok' };
  if (MISSING_TOKENS.has(s)) return { value: null, status: 'missing_token' };
  const n = parseNumber(s);
  if (n.status === 'ok') return { value: n.value !== 0, status: 'ok' };
  return { value: null, status: 'invalid' };
}

/** Bilangan bulat (mis. seq, mask). '12.0' diterima; '12.5' tidak. */
function parseInteger(text, decimal = '.') {
  const n = parseNumber(text, decimal);
  if (n.status !== 'ok') return n;
  if (!Number.isInteger(n.value)) return { value: null, status: 'invalid' };
  return n;
}

// ---------------------------------------------------------------------------
// Zona waktu
// ---------------------------------------------------------------------------

const ZONE_ALIASES = Object.freeze({
  utc: 0, z: 0, gmt: 0,
  wib: 420, 'asia/jakarta': 420, 'asia/pontianak': 420,
  wita: 480, 'asia/makassar': 480,
  wit: 540, 'asia/jayapura': 540
});

/**
 * Ubah spesifikasi zona waktu menjadi offset menit terhadap UTC.
 * Mendukung 'UTC', 'Z', 'WIB', 'WITA', 'WIT', 'Asia/Jakarta' (dan zona
 * Indonesia lain yang tanpa DST), serta offset '+07:00' / '+0700' / '+07'.
 * @returns {number|null} null bila tidak dikenali
 */
function parseZoneOffset(zone) {
  if (zone === null || zone === undefined) return null;
  if (typeof zone === 'number' && Number.isFinite(zone)) return zone;
  const s = String(zone).trim();
  const alias = ZONE_ALIASES[s.toLowerCase()];
  if (alias !== undefined) return alias;
  const m = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(s);
  if (!m) return null;
  const hours = Number(m[2]);
  const minutes = m[3] ? Number(m[3]) : 0;
  if (hours > 14 || minutes > 59) return null;
  return (m[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
}

function formatZoneOffset(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Waktu
// ---------------------------------------------------------------------------

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const SLASH_RE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?$/;

function fractionToMs(frac) {
  if (!frac) return 0;
  return Math.round(Number(`0.${frac}`) * 1000);
}

/** Bangun epoch ms dari komponen kalender; null bila tanggal tidak ada (mis. 30 Feb). */
function calendarToMs(year, month, day, hour, minute, second, ms, offsetMinutes) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  const base = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const check = new Date(base);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return base + ms - offsetMinutes * 60000;
}

/**
 * Klasifikasi bentuk teks waktu (tanpa memparse penuh).
 * @returns {'iso_zoned'|'iso_local'|'slash'|'epoch_ms'|'epoch_s'|'number'|'empty'|'unknown'}
 */
function classifyTimeText(text) {
  const s = cleanCell(text);
  if (s === '') return 'empty';
  const iso = ISO_RE.exec(s);
  if (iso) return iso[8] ? 'iso_zoned' : 'iso_local';
  if (SLASH_RE.test(s)) return 'slash';
  if (/^\d{12,14}(?:\.\d+)?$/.test(s)) return 'epoch_ms';
  if (/^\d{9,10}(?:\.\d+)?$/.test(s)) return 'epoch_s';
  if (parseNumber(s).status === 'ok' || parseNumber(s, ',').status === 'ok') return 'number';
  return 'unknown';
}

/**
 * Parse satu sel waktu.
 *
 * @param {string} text
 * @param {object} spec
 * @param {'iso'|'local'|'dmy'|'mdy'|'epoch_ms'|'epoch_s'|'elapsed_s'|'elapsed_ms'} spec.format
 * @param {number} [spec.offsetMinutes=420]  zona untuk waktu lokal tanpa zona
 * @param {number|null} [spec.originMs]      titik nol untuk format elapsed_*
 * @param {'.'|','} [spec.decimal='.']
 * @returns {{ms:(number|null), relMs:(number|null), status:'ok'|'empty'|'invalid'|'origin_missing'}}
 */
function parseTime(text, spec) {
  const s = cleanCell(text);
  if (s === '') return { ms: null, relMs: null, status: 'empty' };
  const offset = Number.isFinite(spec.offsetMinutes) ? spec.offsetMinutes : 420;
  switch (spec.format) {
    case 'iso':
    case 'local': {
      const m = ISO_RE.exec(s);
      if (!m) return { ms: null, relMs: null, status: 'invalid' };
      const zoneOffset = m[8] ? parseZoneOffset(m[8]) : offset;
      if (zoneOffset === null) return { ms: null, relMs: null, status: 'invalid' };
      const ms = calendarToMs(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]),
        m[6] ? Number(m[6]) : 0, fractionToMs(m[7]), zoneOffset);
      return ms === null ? { ms: null, relMs: null, status: 'invalid' } : { ms, relMs: null, status: 'ok' };
    }
    case 'dmy':
    case 'mdy': {
      const m = SLASH_RE.exec(s);
      if (!m) return { ms: null, relMs: null, status: 'invalid' };
      const a = Number(m[1]);
      const b = Number(m[2]);
      const day = spec.format === 'dmy' ? a : b;
      const month = spec.format === 'dmy' ? b : a;
      const ms = calendarToMs(Number(m[3]), month, day, Number(m[4]), Number(m[5]),
        m[6] ? Number(m[6]) : 0, fractionToMs(m[7]), offset);
      return ms === null ? { ms: null, relMs: null, status: 'invalid' } : { ms, relMs: null, status: 'ok' };
    }
    case 'epoch_ms':
    case 'epoch_s': {
      const n = parseNumber(s);
      if (n.status !== 'ok') return { ms: null, relMs: null, status: n.status === 'missing_token' ? 'empty' : 'invalid' };
      const ms = spec.format === 'epoch_s' ? Math.round(n.value * 1000) : Math.round(n.value);
      return { ms, relMs: null, status: 'ok' };
    }
    case 'elapsed_s':
    case 'elapsed_ms': {
      const n = parseNumber(s, spec.decimal || '.');
      if (n.status !== 'ok') return { ms: null, relMs: null, status: n.status === 'missing_token' ? 'empty' : 'invalid' };
      const relMs = spec.format === 'elapsed_s' ? Math.round(n.value * 1000) : Math.round(n.value);
      if (!Number.isFinite(spec.originMs)) return { ms: null, relMs, status: 'origin_missing' };
      return { ms: spec.originMs + relMs, relMs, status: 'ok' };
    }
    default:
      return { ms: null, relMs: null, status: 'invalid' };
  }
}

/**
 * Tentukan format waktu sebuah kolom dari contoh nilainya.
 * @param {string[]} samples  nilai sel (beberapa puluh pertama)
 * @param {string} [columnName]
 * @returns {{format:string|null, zoned:boolean, ambiguousDayMonth:boolean, reason:string}}
 */
function detectTimeFormat(samples, columnName = '') {
  const kinds = new Map();
  let dayFirstEvidence = 0;
  let monthFirstEvidence = 0;
  for (const text of samples) {
    const kind = classifyTimeText(text);
    if (kind === 'empty') continue;
    kinds.set(kind, (kinds.get(kind) || 0) + 1);
    if (kind === 'slash') {
      const m = SLASH_RE.exec(cleanCell(text));
      if (Number(m[1]) > 12) dayFirstEvidence++;
      if (Number(m[2]) > 12) monthFirstEvidence++;
    }
  }
  if (!kinds.size) return { format: null, zoned: false, ambiguousDayMonth: false, reason: 'kolom waktu kosong' };
  const [dominant] = [...kinds.entries()].sort((a, b) => b[1] - a[1])[0];
  const name = String(columnName).toLowerCase();
  switch (dominant) {
    case 'iso_zoned': return { format: 'iso', zoned: true, ambiguousDayMonth: false, reason: 'ISO-8601 dengan zona waktu' };
    case 'iso_local': return { format: 'local', zoned: false, ambiguousDayMonth: false, reason: 'ISO-8601 tanpa zona waktu (waktu lokal)' };
    case 'slash': {
      if (monthFirstEvidence > 0 && dayFirstEvidence === 0) {
        return { format: 'mdy', zoned: false, ambiguousDayMonth: false, reason: 'tanggal bulan/hari/tahun' };
      }
      return { format: 'dmy', zoned: false, ambiguousDayMonth: dayFirstEvidence === 0, reason: 'tanggal hari/bulan/tahun' };
    }
    case 'epoch_ms': return { format: 'epoch_ms', zoned: true, ambiguousDayMonth: false, reason: 'epoch milidetik' };
    case 'epoch_s': return { format: 'epoch_s', zoned: true, ambiguousDayMonth: false, reason: 'epoch detik' };
    case 'number':
      return {
        format: /ms$/.test(name) ? 'elapsed_ms' : 'elapsed_s',
        zoned: false,
        ambiguousDayMonth: false,
        reason: 'angka relatif (butuh waktu awal)'
      };
    default: return { format: null, zoned: false, ambiguousDayMonth: false, reason: 'format waktu tidak dikenali' };
  }
}

/** Format angka untuk pesan berbahasa Indonesia (desimal koma). */
function fmtNum(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-';
  return value.toFixed(digits).replace('-', '\u2212').replace('.', ',');
}

module.exports = {
  MISSING_TOKENS,
  cleanCell,
  parseNumber,
  parseBoolean,
  parseInteger,
  parseZoneOffset,
  formatZoneOffset,
  parseTime,
  classifyTimeText,
  detectTimeFormat,
  fmtNum
};
