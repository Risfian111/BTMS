'use strict';

/**
 * Deteksi format CSV yang diimpor.
 *
 * Format dikenal:
 *   legacy_v1_mqtt    CSV sesi V1 era MQTT/ESP32 (S03–S05): 25 baris
 *                     '# key : value', header 46 kolom, vnode kosong,
 *                     valid_node/valid_current = 0 (boilerplate).
 *   legacy_v1_serial  CSV sesi V1 era serial 6×INA226 / simulasi (S01–S02):
 *                     header 46 kolom yang sama, vnode1..6 terisi.
 *   processed_v2      Processed CSV V2 (kontrak §9), opsional blok '#'.
 *   matlab_v2         MATLAB CSV V2 (time_s, current_A, …, NaN = hilang).
 *   raw_v2            Raw CSV V2 (payload_json) — dikenali, tetapi jalur
 *                     yang benar adalah reprocess payload melalui adapter MQTT.
 *   generic           CSV lain — pemetaan manual wajib.
 */

const CELL_COUNT = 6;

const range = (prefix, suffix = '') => Array.from({ length: CELL_COUNT }, (_, i) => `${prefix}${i + 1}${suffix}`);

/** Urutan kolom persis seperti server/session/csv.js V1 (_columns()). */
const LEGACY_V1_COLUMNS = Object.freeze([
  'timestamp', 'elapsed_s', 'seq',
  ...range('vnode'), ...range('cell_V'), ...range('temp_C'),
  'pack_V', 'current_A', 'current_spread_A', 'power_W',
  'ah_session', 'wh_session', 'ah_arduino', 'soc_pct',
  'temp_min', 'temp_max', 'temp_avg', 'dv_cell',
  'bms_online', 'bms_soc', 'bms_current_A', 'bms_max_dev_V',
  'ov', 'uv', 'oc', 'ot', 'bms_trip', 'status',
  'valid_node', 'valid_temp', 'valid_current'
]);

/** Kolom wajib processed CSV V2 (kontrak §9), berurutan. */
const PROCESSED_V2_REQUIRED = Object.freeze([
  'timestamp', 'timestamp_ms', 'elapsed_s', 'elapsed_min', 'session_id', 'sequence',
  'wirewound_count', 'resistor_ohm', 'equivalent_resistance_ohm', 'cell_spacing_mm', 'working_fluid', 'repetition',
  ...range('cell_V'), 'cell_sum_V',
  'pack_voltage_ina_V', 'pack_voltage_bms_V', 'pack_voltage_selected_V', 'shunt_voltage_mV',
  'current_ina_raw_A', 'current_ina_calibrated_A', 'current_bms_A', 'current_reference_A',
  'current_selected_A', 'current_theoretical_A', 'current_difference_A', 'current_source',
  'actual_c_rate', 'power_W', 'power_theoretical_W',
  'ah_discharge', 'wh_discharge', 'ah_ina', 'ah_bms', 'wh_ina', 'wh_bms',
  'soc_bms_pct', 'soc_estimated_pct', 'dod_pct',
  'cell_min_V', 'cell_max_V', 'cell_avg_V', 'cell_delta_mV',
  ...range('temp_C'), 'temp_min_C', 'temp_max_C', 'temp_avg_C', 'temp_delta_C',
  'overvoltage', 'undervoltage', 'overcurrent', 'overtemperature', 'bms_trip', 'bms_trip_source',
  'mqtt_status', 'can_status', 'ina_valid', 'bms_valid', 'temperature_valid', 'data_quality', 'error_flags'
]);

/** Kolom tambahan processed CSV V2 (kontrak §9), urutan tetap. */
const PROCESSED_V2_EXTRA = Object.freeze([
  'sample_index', 'timestamp_local', 'received_ms', 'time_basis', 'load_state', 'phase',
  'current_bms_raw_A', 'current_bms_calibrated_A', 'deviation_theoretical_A',
  'deviation_theoretical_pct', 'apparent_resistance_ina_ohm',
  'apparent_resistance_bms_ohm', 'ah_charge', 'wh_charge', 'ah_net', 'wh_net',
  'soc_cc_ina_pct', 'soc_cc_bms_pct', 'soc_initial_pct', 'soc_initial_method',
  'calibration_version_ina', 'calibration_version_bms', 'power_ina_reported_W',
  'temperature_valid_mask', 'temp_suspect_mask', 'origin'
]);

/** MATLAB CSV V2 (kontrak §9). */
const MATLAB_V2_COLUMNS = Object.freeze([
  'time_s', 'current_A', 'pack_voltage_V', ...range('cell', '_V'), 'soc_pct', 'temperature_C'
]);

/** Awal header Raw CSV V2 (kontrak §9). */
const RAW_V2_PREFIX = Object.freeze(['timestamp', 'timestamp_ms', 'received_ms', 'session_id', 'device_id', 'sequence', 'uptime_ms']);

const FORMATS = Object.freeze({
  legacy_v1_mqtt: {
    id: 'legacy_v1_mqtt',
    label: 'CSV lama V1 — era MQTT/ESP32 (S03–S05)',
    known: true,
    requiresConfirmation: false
  },
  legacy_v1_serial: {
    id: 'legacy_v1_serial',
    label: 'CSV lama V1 — era serial 6×INA226 / simulasi (S01–S02)',
    known: true,
    requiresConfirmation: false
  },
  processed_v2: {
    id: 'processed_v2',
    label: 'Processed CSV V2',
    known: true,
    requiresConfirmation: false
  },
  matlab_v2: {
    id: 'matlab_v2',
    label: 'MATLAB CSV V2',
    known: true,
    requiresConfirmation: true
  },
  raw_v2: {
    id: 'raw_v2',
    label: 'Raw CSV V2 (payload_json) — gunakan reprocess payload',
    known: false,
    requiresConfirmation: true
  },
  generic: {
    id: 'generic',
    label: 'CSV generik — pemetaan manual wajib',
    known: false,
    requiresConfirmation: true
  }
});

function headerIndex(header) {
  const exact = new Map();
  const lower = new Map();
  header.forEach((name, idx) => {
    if (!exact.has(name)) exact.set(name, idx);
    const key = name.toLowerCase();
    if (!lower.has(key)) lower.set(key, idx);
  });
  return {
    has: (name) => exact.has(name) || lower.has(name.toLowerCase()),
    indexOf: (name) => (exact.has(name) ? exact.get(name) : (lower.has(name.toLowerCase()) ? lower.get(name.toLowerCase()) : -1))
  };
}

/** Bandingkan header dengan daftar kolom acuan. */
function compareHeader(header, expected) {
  const idx = headerIndex(header);
  const missing = expected.filter((name) => !idx.has(name));
  const expectedLower = new Set(expected.map((n) => n.toLowerCase()));
  const extra = header.filter((name) => !expectedLower.has(name.toLowerCase()));
  const present = expected.length - missing.length;
  const positions = expected.map((name) => idx.indexOf(name)).filter((i) => i >= 0);
  const orderMatches = positions.every((p, k) => k === 0 || p > positions[k - 1]);
  const exactPrefix = expected.every((name, k) => header[k] === name);
  return { missing, extra, present, ratio: present / expected.length, orderMatches, exactPrefix };
}

function columnHasNumbers(csv, column, limit = Infinity) {
  const idx = csv.header.indexOf(column);
  if (idx < 0) return 0;
  let count = 0;
  for (const row of csv.rows) {
    const v = String(row.fields[idx] ?? '').trim();
    if (v !== '' && Number.isFinite(Number(v))) {
      count++;
      if (count >= limit) break;
    }
  }
  return count;
}

/**
 * Tentukan era CSV lama V1: 'serial' bila tegangan simpul vnode1..6 terisi
 * atau valid_node > 0; selain itu 'mqtt' (vnode kosong, valid_* = 0).
 */
function detectLegacyEra(csv) {
  const evidence = [];
  let vnodeRows = 0;
  for (const name of range('vnode')) vnodeRows = Math.max(vnodeRows, columnHasNumbers(csv, name));
  const validNodeIdx = csv.header.indexOf('valid_node');
  let validNodePositive = 0;
  if (validNodeIdx >= 0) {
    for (const row of csv.rows) {
      const v = Number(String(row.fields[validNodeIdx] ?? '').trim());
      if (Number.isFinite(v) && v > 0) validNodePositive++;
    }
  }
  if (vnodeRows > 0) {
    evidence.push(`vnode1..6 terisi pada ${vnodeRows} baris (tegangan simpul 6×INA226, jalur serial V1)`);
  }
  if (validNodePositive > 0) evidence.push(`valid_node > 0 pada ${validNodePositive} baris`);
  if (vnodeRows > 0 || validNodePositive > 0) return { era: 'serial', evidence };
  if (csv.rows.length) {
    evidence.push('vnode1..6 kosong di semua baris dan valid_node = 0 (pola penulis CSV V1 jalur MQTT)');
  } else {
    evidence.push('tidak ada baris data; era dianggap MQTT');
  }
  return { era: 'mqtt', evidence };
}

/**
 * @param {object} csv  hasil readCsv()
 * @returns {{id:string, label:string, known:boolean, requiresConfirmation:boolean,
 *            confidence:'exact'|'high'|'partial'|'none', evidence:string[],
 *            headerCheck:(object|null), era:(string|null), warnings:object[]}}
 */
function detectFormat(csv) {
  const header = csv.header || [];
  const warnings = [];
  const result = (id, confidence, evidence, headerCheck, era = null) => ({
    ...FORMATS[id], confidence, evidence, headerCheck, era, warnings
  });

  if (!header.length) {
    return result('generic', 'none', ['file tidak memiliki header/baris data'], null);
  }

  const legacy = compareHeader(header, LEGACY_V1_COLUMNS);
  if (legacy.ratio === 1 || (legacy.ratio >= 0.85 && ['timestamp', 'seq', 'cell_V1', 'current_A', 'valid_temp'].every((c) => header.includes(c)))) {
    const confidence = legacy.ratio === 1 && legacy.exactPrefix && legacy.extra.length === 0 ? 'exact' : 'partial';
    if (confidence !== 'exact') {
      warnings.push({
        code: 'legacy_header_partial',
        level: 'warning',
        message: `Header mirip CSV lama V1 tetapi tidak identik (hilang: ${legacy.missing.join(', ') || '-'}; ` +
          `tambahan: ${legacy.extra.join(', ') || '-'}). Periksa pemetaan kolom.`
      });
    }
    const era = detectLegacyEra(csv);
    const evidence = [`header ${header.length} kolom cocok dengan CSV sesi V1 (${legacy.present}/${LEGACY_V1_COLUMNS.length})`, ...era.evidence];
    const hasMeta = csv.comments.some((c) => /session_id\s*:/.test(c.text));
    evidence.push(hasMeta ? 'blok metadata "# key : value" ditemukan' : 'blok metadata "#" tidak ditemukan');
    return result(era.era === 'serial' ? 'legacy_v1_serial' : 'legacy_v1_mqtt', confidence, evidence, legacy, era.era);
  }

  const processed = compareHeader(header, PROCESSED_V2_REQUIRED);
  if (processed.ratio >= 0.85 && header.some((h) => h === 'timestamp' || h === 'timestamp_ms')) {
    let confidence = 'partial';
    if (processed.ratio === 1) confidence = processed.exactPrefix ? 'exact' : 'high';
    if (processed.missing.length) {
      warnings.push({
        code: 'processed_header_missing_columns',
        level: 'warning',
        message: `Processed CSV V2 tidak memuat kolom wajib: ${processed.missing.join(', ')}.`
      });
    }
    if (processed.ratio === 1 && !processed.exactPrefix) {
      warnings.push({
        code: 'processed_header_order',
        level: 'info',
        message: 'Kolom wajib Processed CSV V2 lengkap tetapi urutannya berbeda dari kontrak §9 (dipetakan berdasarkan nama).'
      });
    }
    const extraKnown = header.filter((h) => PROCESSED_V2_EXTRA.includes(h));
    const unknown = processed.extra.filter((h) => !PROCESSED_V2_EXTRA.includes(h));
    const evidence = [`${processed.present}/${PROCESSED_V2_REQUIRED.length} kolom wajib §9 ditemukan`,
      `${extraKnown.length} kolom tambahan §9`];
    if (unknown.length) evidence.push(`kolom tidak dikenal: ${unknown.join(', ')}`);
    return result('processed_v2', confidence, evidence, { ...processed, extraKnown, unknown });
  }

  const matlab = compareHeader(header, MATLAB_V2_COLUMNS);
  if (matlab.ratio >= 0.8 && header.some((h) => h.toLowerCase() === 'time_s')) {
    const confidence = matlab.ratio === 1 && matlab.exactPrefix && !matlab.extra.length ? 'exact' : 'partial';
    return result('matlab_v2', confidence,
      [`${matlab.present}/${MATLAB_V2_COLUMNS.length} kolom MATLAB CSV V2 ditemukan`], matlab);
  }

  const raw = compareHeader(header, RAW_V2_PREFIX);
  if (raw.ratio === 1 && header.includes('payload_json')) {
    warnings.push({
      code: 'raw_v2_use_reprocess',
      level: 'warning',
      message: 'File ini Raw CSV V2 (berisi payload_json). Jalur yang benar adalah reprocess payload melalui ' +
        'adapter MQTT agar aturan validitas identik dengan data live; impor kolom datar memerlukan pemetaan manual.'
    });
    return result('raw_v2', 'exact', ['header Raw CSV V2 dengan kolom payload_json'], raw);
  }

  return result('generic', 'none', ['header tidak cocok dengan format BTMS yang dikenal'], null);
}

module.exports = {
  CELL_COUNT,
  LEGACY_V1_COLUMNS,
  PROCESSED_V2_REQUIRED,
  PROCESSED_V2_EXTRA,
  MATLAB_V2_COLUMNS,
  RAW_V2_PREFIX,
  FORMATS,
  compareHeader,
  detectLegacyEra,
  detectFormat
};
