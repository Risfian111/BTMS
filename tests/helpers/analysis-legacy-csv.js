'use strict';

/**
 * Konverter kecil CSV V1 (format 46 kolom) -> SampleRow (§6a) untuk uji
 * analisis. BUKAN parser impor resmi (milik area impor). Pemetaan:
 *   timestamp            -> t_ms, ts_ms
 *   current_A            -> current_ina_raw, current_ina_cal, current_selected
 *   bms_current_A        -> current_bms_raw, current_bms_cal
 *   cell_V1..6           -> cell_v1..6
 *   temp_C1..6           -> temp_c1..6
 *   pack_V               -> pack_voltage_ina, pack_voltage_selected
 * Sel kosong -> null (tidak pernah 0). Kolom V2 lain dibiarkan null
 * (phase, mask suhu, energi), seperti baris lama.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const FIXTURE_DIR = path.resolve(__dirname, '..', 'fixtures', 'legacy');

function readText(file) {
  const buf = fs.readFileSync(file);
  return file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
}

function num(s) {
  if (s === undefined || s === null) return null;
  const t = String(s).trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function parseLegacyCsv(text) {
  const lines = text.split(/\r?\n/);
  const meta = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#')) break;
    const m = /^#\s*([a-zA-Z_]+)\s*:\s*(.*)$/.exec(line);
    if (m) meta[m[1].trim()] = m[2].trim();
  }
  const header = lines[i].split(',');
  const rows = [];
  for (i = i + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = line.split(',');
    const rec = {};
    header.forEach((h, j) => { rec[h] = cells[j]; });
    rows.push(rec);
  }
  return { meta, header, rows };
}

function toSampleRows(parsed, sessionId) {
  return parsed.rows.map((r, idx) => {
    const tMs = Date.parse(r.timestamp);
    const ina = num(r.current_A);
    const bms = num(r.bms_current_A);
    const pack = num(r.pack_V);
    const row = {
      sample_id: idx + 1,
      session_id: sessionId,
      device_id: null,
      t_ms: tMs,
      ts_ms: tMs,
      received_ms: tMs,
      time_basis: 'server',
      sample_index: idx,
      origin: 'imported',
      seq: num(r.seq),
      uptime_ms: null,
      pack_voltage_ina: pack,
      pack_voltage_bms: null,
      pack_voltage_selected: pack,
      shunt_voltage_mv: null,
      current_ina_raw: ina,
      current_ina_cal: ina,
      current_bms_raw: bms,
      current_bms_cal: bms,
      current_reference: null,
      current_selected: ina,
      current_source: ina === null ? null : 'ina',
      current_theoretical: null,
      power_w: null,
      power_theoretical_w: null,
      ah_discharge: null,
      wh_discharge: null,
      ah_ina: null,
      ah_bms: null,
      phase: null,
      temp_valid_mask: null,
      temp_suspect_mask: null,
      data_quality: null,
      error_flags: null
    };
    for (let c = 1; c <= 6; c++) {
      row[`cell_v${c}`] = num(r[`cell_V${c}`]);
      row[`temp_c${c}`] = num(r[`temp_C${c}`]);
    }
    return row;
  });
}

/** Baris test_sessions bergaya storage untuk fixture lama. */
function legacySession(parsed, rows, overrides = {}) {
  const m = parsed.meta;
  const rep = /^(\d+)/.exec(m.repetition || '');
  return {
    session_id: m.session_id,
    started_at: Date.parse(m.started_at),
    stopped_at: rows.length ? rows[rows.length - 1].t_ms : null,
    status: 'reprocessed',
    origin: 'imported',
    c_rate: m.c_rate || null,
    current_setpoint_a: num((m.current_setpoint || '').replace(/[^0-9.]/g, '')),
    cell_spacing_mm: num(m.cell_spacing_mm),
    working_fluid: m.working_fluid || null,
    repetition: rep ? Number(rep[1]) : null,
    operator: m.operator || null,
    wirewound_count: null,
    sampling_interval_ms: 1000,
    ...overrides
  };
}

/**
 * Muat fixture CSV lama sebagai { session, rows, meta }.
 * @param {string} fileName  nama file di tests/fixtures/legacy
 */
function loadLegacyFixture(fileName, overrides) {
  const parsed = parseLegacyCsv(readText(path.join(FIXTURE_DIR, fileName)));
  const sessionId = parsed.meta.session_id || path.basename(fileName).slice(0, 3);
  const rows = toSampleRows(parsed, sessionId);
  return { session: legacySession(parsed, rows, overrides), rows, meta: parsed.meta };
}

const S05_FILE = 'S05_0.8C_19mm_ASE_R1_20261220_2005.csv.gz';

module.exports = { parseLegacyCsv, toSampleRows, legacySession, loadLegacyFixture, readText, S05_FILE, FIXTURE_DIR };
