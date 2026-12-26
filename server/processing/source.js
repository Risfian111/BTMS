'use strict';

/**
 * Sumber data untuk pengolahan ulang. Semua pembacaan bersifat hanya-baca.
 *
 * Urutan pilihan (source = auto):
 *   DATABASE_RAW_FRAMES  payload asli di raw_frames, paling lengkap
 *   CSV_RAW_PAYLOAD      kolom raw_mqtt_json pada CSV BTMS-4
 *   CSV_LEGACY_V1        CSV versi lama, hanya kolom hasil olahan
 *
 * CSV lama tidak memuat tegangan shunt, uptime, maupun alarm JK BMS. Kolom
 * yang tidak ada tidak pernah diisi, dan keterbatasannya ikut dicatat.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseCsv, isNumericText } = require('../export/csv-format');

const KINDS = Object.freeze({
  DATABASE_RAW_FRAMES: 'Payload MQTT asli dari tabel raw_frames',
  CSV_RAW_PAYLOAD: 'Payload MQTT asli dari kolom raw_mqtt_json',
  CSV_LEGACY_V1: 'Kolom CSV versi lama (tanpa payload asli)'
});

class ProcessingError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ProcessingError';
    this.code = code;
    this.status = status;
  }
}

const hash = () => createHash('sha256');

// -- SQLite --------------------------------------------------------------------

/** @param {import('better-sqlite3').Database} db  skema versi berapa pun yang memiliki raw_frames */
function fromDatabase(db, sessionId, file) {
  const rows = db.prepare(`
    SELECT s.sample_id, s.ts_ms, s.seq, s.uptime_ms, r.payload
    FROM telemetry_samples s LEFT JOIN raw_frames r ON r.sample_id = s.sample_id
    WHERE s.session_id = ? ORDER BY s.sample_id
  `).all(sessionId);
  const usable = rows.filter((r) => r.payload);
  if (!usable.length) return null;
  const digest = hash();
  for (const r of usable) digest.update(`${r.sample_id}\t${r.ts_ms}\t${r.payload}\n`);
  const uncertainties = [
    'Flag validitas berasal dari payload asli dan dinilai ulang dengan aturan versi ini.'
  ];
  if (usable.length < rows.length) {
    uncertainties.push(`${rows.length - usable.length} sampel tidak memiliki payload mentah dan tidak diolah.`);
  }
  return {
    kind: 'DATABASE_RAW_FRAMES', name: path.basename(file || 'database'), rowCount: rows.length,
    sha256: digest.digest('hex'), sha256Of: 'sample_id, ts_ms, payload tiap baris menurut urutan sample_id',
    uncertainties, comments: [],
    rows: usable.map((r) => ({ ref: `sample_id ${r.sample_id}`, receivedAt: r.ts_ms, input: r.payload, payload: r.payload })),
    original: {
      headers: ['sample_id', 'timestamp', 'seq', 'uptime_ms', 'raw_mqtt_json'],
      records: usable.map((r) => [r.sample_id, new Date(r.ts_ms).toISOString(), r.seq, r.uptime_ms, r.payload])
    }
  };
}

// -- CSV -----------------------------------------------------------------------

const number = (text) => (isNumericText(text) ? Number(text) : null);

/**
 * Baris CSV lama menjadi objek yang dapat dibaca adapter. Aturan validitasnya
 * mengikuti cara versi lama menulis berkas:
 *   valid_node dan valid_current selalu 0 pada jalur MQTT, jadi diabaikan;
 *   nilai kosong = tidak valid, sedangkan 0.00 = terukur nol;
 *   pack_V yang sama persis dengan jumlah enam sel adalah pengganti, bukan INA226.
 */
function legacyPayload(at) {
  const six = (prefix) => Array.from({ length: 6 }, (_, k) => number(at(prefix + (k + 1))));
  const cells = six('cell_V');
  const temperatures = six('temp_C');
  const mask = number(at('valid_temp'));
  const current = number(at('current_A'));
  const bms = number(at('bms_current_A'));
  const complete = cells.every((v) => v !== null);
  const sum = complete ? cells.reduce((a, b) => a + b, 0) : null;
  const pack = number(at('pack_V'));
  const substituted = pack !== null && sum !== null && Math.abs(pack - sum) < 5e-5;
  return {
    substituted,
    payload: {
      source: 'csv_v1', seq: number(at('seq')),
      cell_voltages: cells, cell_voltage_valid: cells.some((v) => v !== null),
      temperatures_c: temperatures, temperature_valid: temperatures.map((v) => v !== null),
      ntc_valid_mask: mask ?? temperatures.reduce((m, v, k) => (v === null ? m : m | (1 << k)), 0),
      pack_voltage_v: substituted ? null : pack, pack_current_a: current, ina_pack_valid: current !== null,
      bms_current_a: bms, bms_current_valid: bms !== null
    }
  };
}

function fromCsv(file) {
  const text = fs.readFileSync(file, 'utf8');
  const records = parseCsv(text).filter((r) => !(r.length === 1 && r[0].trim() === ''));
  const isComment = (r) => r.length === 1 && r[0].startsWith('#');
  const headerAt = records.findIndex((r) => !isComment(r));
  if (headerAt < 0) throw new ProcessingError('SOURCE_EMPTY', `Berkas ${path.basename(file)} tidak memiliki header kolom.`, 422);
  const comments = records.slice(0, headerAt).map((r) => r[0]);
  const header = records[headerAt];
  const data = records.slice(headerAt + 1).filter((r) => !isComment(r));
  const index = new Map(header.map((name, k) => [name, k]));
  for (const name of ['timestamp', 'seq', 'cell_V1', 'pack_V', 'current_A', 'bms_current_A']) {
    if (!index.has(name)) throw new ProcessingError('SOURCE_FORMAT', `Kolom ${name} tidak ada pada ${path.basename(file)}.`, 422);
  }

  const raw = index.get('raw_mqtt_json');
  const withPayload = raw !== undefined && data.some((r) => r[raw]);
  // CSV era serial memakai tegangan simpul enam INA226, bukan satu INA226 pack.
  if (!withPayload && data.some((r) => r[index.get('vnode1')])) {
    throw new ProcessingError('SOURCE_FORMAT', 'CSV jalur serial (6 INA226) belum didukung pengolahan ulang.', 422);
  }
  let substituted = 0;
  let skipped = 0;
  const rows = [];
  data.forEach((r, k) => {
    const receivedAt = Date.parse(r[index.get('timestamp')]);
    const at = (name) => r[index.get(name)] ?? '';
    const ref = `baris data ${k + 1}`;
    if (!Number.isFinite(receivedAt) || (withPayload && !r[raw])) { skipped++; return; }
    if (withPayload) {
      rows.push({ ref, receivedAt, input: r[raw], payload: r[raw] });
      return;
    }
    const legacy = legacyPayload(at);
    if (legacy.substituted) substituted++;
    rows.push({ ref, receivedAt, input: legacy.payload, payload: null });
  });
  const uncertainties = withPayload ? ['Flag validitas berasal dari payload asli dan dinilai ulang dengan aturan versi ini.'] : [
    'Validitas disimpulkan dari ada atau tidaknya nilai. Kolom valid_node dan valid_current versi lama selalu 0 sehingga tidak dapat dipakai.',
    'Waktu memakai jam server. Uptime perangkat tidak dicatat, sehingga keterlambatan jaringan ikut terbawa ke dt.',
    'Tegangan shunt, status CAN, dan alarm JK BMS tidak dicatat. Kanal itu tetap kosong.',
    'Versi lama membatasi laju tulis CSV sehingga sebagian sampel tidak ada di berkas. Gunakan database bila tersedia.'
  ];
  if (substituted) uncertainties.push(`${substituted} baris memakai jumlah enam sel sebagai pack_V. Tegangan INA226 pada baris itu dikosongkan.`);
  if (skipped) uncertainties.push(`${skipped} baris tanpa waktu atau payload yang dapat dibaca tidak diolah.`);
  return {
    kind: withPayload ? 'CSV_RAW_PAYLOAD' : 'CSV_LEGACY_V1', name: path.basename(file), rowCount: data.length,
    sha256: hash().update(text).digest('hex'), sha256Of: 'seluruh isi berkas CSV',
    uncertainties, comments, rows, original: { headers: header, records: data }
  };
}

/** SHA-256 berkas saat ini, untuk membuktikan sumber tidak berubah. */
function fileSha256(file) {
  return hash().update(fs.readFileSync(file, 'utf8')).digest('hex');
}

/**
 * @param {{prefer?:'auto'|'database'|'csv', db?:object, dbPath?:string, csvFile?:string, sessionId:string}} options
 */
function loadSource({ prefer = 'auto', db = null, dbPath = null, csvFile = null, sessionId }) {
  if (prefer !== 'csv' && db) {
    const found = fromDatabase(db, sessionId, dbPath);
    if (found) return found;
    if (prefer === 'database') {
      throw new ProcessingError('SOURCE_NOT_FOUND', `Database tidak memuat payload mentah sesi ${sessionId}.`, 404);
    }
  }
  if (prefer !== 'database' && csvFile && fs.existsSync(csvFile)) return fromCsv(csvFile);
  throw new ProcessingError('SOURCE_NOT_FOUND', `Data mentah sesi ${sessionId} tidak ditemukan di database maupun CSV.`, 404);
}

module.exports = { KINDS, ProcessingError, loadSource, fileSha256 };
