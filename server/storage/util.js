'use strict';

/**
 * Utilitas kecil storage: konversi nilai tanpa mengarang data.
 *
 * Aturan: nilai yang tidak valid/tidak tersedia menjadi null, tidak pernah 0.
 * Tidak ada fallback ke Date.now() untuk waktu sampel.
 */

const { StorageError } = require('./errors');

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v) => (Number.isInteger(v) ? v : null);
/** true -> 1, false -> 0, selain itu null (tidak diketahui). */
const bool01 = (v) => (v === true ? 1 : v === false ? 0 : null);
/** 1 -> true, 0 -> false, null -> null. */
const fromBool01 = (v) => (v == null ? null : Boolean(v));
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

/** Nilai pertama yang tidak undefined (null dihormati sebagai "tidak tersedia"). */
function firstDefined(...values) {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

/** Waktu (epoch ms, string ISO, Date) -> epoch ms bulat atau null. */
function toMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^-?\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/**
 * Waktu masukan kueri (from/to). Kosong -> null; tidak bisa diurai ->
 * StorageError INVALID_TIME (bukan diam-diam diabaikan).
 */
function parseTimeStrict(v, name) {
  if (v === undefined || v === null || v === '') return null;
  const ms = toMs(v);
  if (ms == null) {
    throw new StorageError('INVALID_TIME', `Nilai '${name}' bukan waktu yang valid: ${String(v).slice(0, 64)}`);
  }
  return ms;
}

const toIso = (ms) => (ms == null ? null : new Date(ms).toISOString());

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Cap waktu lokal YYYYMMDD-HHMMSS untuk nama berkas. */
function fileStamp(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

const jsonOrNull = (v) => (v === undefined || v === null ? null : JSON.stringify(v));

function parseJson(text) {
  if (text == null || text === '') return null;
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Larik boolean[6] -> bitmask (bit i = kanal i+1). null bila tidak ada informasi. */
function maskFromBooleans(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  let known = false;
  let mask = 0;
  values.forEach((v, i) => {
    if (v === true) { mask |= (1 << i); known = true; } else if (v === false) known = true;
  });
  return known ? mask : null;
}

/** Teks frame mentah: Buffer -> utf8; objek -> JSON; string apa adanya. */
function rawText(raw) {
  if (raw == null) return null;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (typeof raw === 'string') return raw;
  return JSON.stringify(raw);
}

/** Kutip identifier SQL (nama tabel/kolom dari daftar putih). */
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

module.exports = {
  num, int, bool01, fromBool01, str, firstDefined, toMs, parseTimeStrict, toIso, pad, fileStamp,
  jsonOrNull, parseJson, maskFromBooleans, rawText, quoteIdent
};
