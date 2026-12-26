'use strict';

/**
 * Pemetaan kolom CSV -> field NormalizedSample.
 *
 * Bentuk pemetaan (masukan pengguna / keluaran saran):
 *
 *   {
 *     columns: {
 *       '<kolomSumber>': { target, unit, scale, sign, timeFormat, timezone, origin, note }
 *                        | '<target>'          // singkatan { target }
 *                        | null                // abaikan kolom
 *     },
 *     decimal: '.' | ',',        // pemisah desimal (default '.')
 *     timezone: '+07:00',        // zona default untuk waktu lokal tanpa zona
 *     timeOrigin: ISO | epochMs  // titik nol untuk kolom waktu relatif (elapsed)
 *   }
 *
 * Objek tanpa kunci `columns` dianggap langsung sebagai peta kolom.
 * Untuk format dikenal, pemetaan pengguna MENIMPA saran otomatis per kolom.
 * Untuk CSV generik (dan Raw CSV V2) pemetaan pengguna WAJIB.
 *
 * Nilai akhir = angka_sel × faktor_satuan × scale × sign, lalu diperiksa
 * terhadap rentang config.validation (di luar rentang -> null + warning).
 * `sign: -1` adalah pilihan eksplisit pengguna dan dicatat sebagai asumsi.
 */

const { CELL_COUNT, PROCESSED_V2_REQUIRED, PROCESSED_V2_EXTRA } = require('./formats');
const { legacyColumnMapping } = require('./legacy-csv');
const values = require('./values');

class MappingError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.name = 'MappingError';
    this.code = 'mapping_invalid';
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// Target
// ---------------------------------------------------------------------------

const UNITS = Object.freeze({
  voltage: { base: 'V', factors: { V: 1, mV: 0.001 } },
  voltage_mv: { base: 'mV', factors: { mV: 1, V: 1000 } },
  current: { base: 'A', factors: { A: 1, mA: 0.001 } },
  temperature: { base: '°C', factors: { '°C': 1 } },
  power: { base: 'W', factors: { W: 1, mW: 0.001, kW: 1000 } },
  percent: { base: '%', factors: { '%': 1 } },
  duration: { base: 'ms', factors: { ms: 1, s: 1000 } }
});

const TARGETS = (() => {
  const t = {
    time: { kind: 'time', label: 'waktu sampel' },
    receivedMs: { kind: 'number', dimension: 'duration', label: 'waktu terima server (epoch)' },
    seq: { kind: 'integer', label: 'seq perangkat' },
    uptimeMs: { kind: 'number', dimension: 'duration', label: 'uptime perangkat' },
    deviceId: { kind: 'text', label: 'ID perangkat' },
    'pack.voltageIna': { kind: 'number', dimension: 'voltage', range: 'packVoltage', warning: 'ina_voltage_implausible', label: 'tegangan pack INA' },
    'pack.cellSumBms': { kind: 'number', dimension: 'voltage', range: 'packVoltage', warning: 'bms_cell_sum_implausible', label: 'jumlah tegangan sel BMS' },
    'pack.shuntMv': { kind: 'number', dimension: 'voltage_mv', range: 'shuntMv', warning: 'ina_shunt_implausible', label: 'tegangan shunt' },
    'pack.powerInaReportedW': { kind: 'number', dimension: 'power', label: 'daya INA (firmware)' },
    'current.inaRaw': { kind: 'number', dimension: 'current', range: 'current', warning: 'ina_current_implausible', label: 'arus INA226' },
    'current.bmsRaw': { kind: 'number', dimension: 'current', range: 'current', warning: 'bms_current_implausible', label: 'arus JK BMS' },
    'current.reference': { kind: 'number', dimension: 'current', range: 'current', warning: 'reference_current_implausible', label: 'arus acuan' },
    'bms.socPct': { kind: 'number', dimension: 'percent', range: 'socPct', warning: 'bms_soc_implausible', label: 'SoC JK BMS' },
    'bms.alarmBits': { kind: 'integer', label: 'bit alarm JK BMS' },
    'flags.inaPackValid': { kind: 'boolean', label: 'flag INA pack valid' },
    'flags.inaShuntValid': { kind: 'boolean', label: 'flag shunt valid' },
    'flags.cellVoltageValid': { kind: 'boolean', label: 'flag tegangan sel valid' },
    'flags.bmsCurrentValid': { kind: 'boolean', label: 'flag arus BMS valid' },
    'flags.alarmValid': { kind: 'boolean', label: 'flag alarm valid' },
    'flags.ntcMask': { kind: 'integer', label: 'mask NTC valid' },
    canConnected: { kind: 'boolean', label: 'CAN tersambung' }
  };
  for (let i = 1; i <= CELL_COUNT; i++) {
    t[`cells[${i}].voltage`] = { kind: 'number', dimension: 'voltage', range: 'cellVoltage', warning: 'cell_voltage_implausible', label: `sel ${i}`, index: i };
    t[`temperatures[${i}].value`] = { kind: 'number', dimension: 'temperature', range: 'temperature', warning: 'temperature_out_of_range', label: `T${i}`, index: i };
  }
  return Object.freeze(t);
})();

const MEASUREMENT_TARGETS = Object.freeze(Object.keys(TARGETS).filter((k) => TARGETS[k].kind === 'number' && !['receivedMs', 'uptimeMs'].includes(k)));

const UNIT_ALIASES = Object.freeze({
  v: 'V', volt: 'V', volts: 'V',
  mv: 'mV', millivolt: 'mV',
  a: 'A', amp: 'A', ampere: 'A',
  ma: 'mA', milliampere: 'mA',
  '°c': '°C', degc: '°C', 'deg c': '°C', c: '°C', celsius: '°C', '\u2103': '°C', 'oc': '°C',
  w: 'W', watt: 'W', mw: 'mW', kw: 'kW',
  '%': '%', pct: '%', percent: '%', persen: '%',
  ms: 'ms', s: 's', sec: 's', detik: 's'
});

function canonicalUnit(unit) {
  if (unit === null || unit === undefined || unit === '') return null;
  const key = String(unit).trim();
  return UNIT_ALIASES[key.toLowerCase()] || key;
}

function rangesFromConfig(config) {
  const v = config.validation;
  const maxAbsI = Math.max(Math.abs(v.current.min), Math.abs(v.current.max));
  const shuntOhm = config.current && config.current.inaShunt ? config.current.inaShunt.resistanceOhm : null;
  const shuntMax = shuntOhm ? maxAbsI * shuntOhm * 1000 : null;
  return {
    cellVoltage: { min: v.cellVoltage.min, max: v.cellVoltage.max, unit: 'V' },
    packVoltage: { min: v.packVoltage.min, max: v.packVoltage.max, unit: 'V' },
    temperature: { min: v.temperature.min, max: v.temperature.max, unit: '°C' },
    current: { min: v.current.min, max: v.current.max, unit: 'A' },
    shuntMv: shuntMax ? { min: -shuntMax, max: shuntMax, unit: 'mV' } : null,
    socPct: { min: 0, max: 100, unit: '%' }
  };
}

// ---------------------------------------------------------------------------
// Pemetaan otomatis per format
// ---------------------------------------------------------------------------

function processedMapping(header) {
  const columns = {};
  const set = new Set(header);
  const ignore = (name, ignoreReason, note) => { columns[name] = { target: null, ignoreReason, note }; };
  const sessionCols = new Set(['session_id', 'wirewound_count', 'resistor_ohm', 'equivalent_resistance_ohm',
    'cell_spacing_mm', 'working_fluid', 'repetition']);
  const known = new Set([...PROCESSED_V2_REQUIRED, ...PROCESSED_V2_EXTRA]);
  for (const name of header) {
    let m;
    if (name === 'timestamp') {
      columns[name] = { target: 'time', timeFormat: 'iso', note: 'ISO-8601 UTC (kontrak §9).' };
    } else if (name === 'timestamp_ms' || name === 'timestamp_local') {
      ignore(name, 'redundant_time', 'Duplikat informasi waktu; diperiksa konsistensinya terhadap timestamp.');
    } else if (name === 'sequence') {
      columns[name] = { target: 'seq' };
    } else if ((m = /^cell_V([1-6])$/.exec(name))) {
      columns[name] = { target: `cells[${m[1]}].voltage`, unit: 'V' };
    } else if ((m = /^temp_C([1-6])$/.exec(name))) {
      columns[name] = { target: `temperatures[${m[1]}].value`, unit: '°C', note: 'Nilai mentah per kanal (suspect tetap tersimpan).' };
    } else if (name === 'pack_voltage_ina_V') {
      columns[name] = { target: 'pack.voltageIna', unit: 'V' };
    } else if (name === 'pack_voltage_bms_V') {
      columns[name] = { target: 'pack.cellSumBms', unit: 'V' };
    } else if (name === 'shunt_voltage_mV') {
      columns[name] = { target: 'pack.shuntMv', unit: 'mV' };
    } else if (name === 'current_ina_raw_A') {
      columns[name] = { target: 'current.inaRaw', unit: 'A' };
    } else if (name === 'current_bms_raw_A') {
      columns[name] = { target: 'current.bmsRaw', unit: 'A' };
    } else if (name === 'current_bms_A') {
      if (set.has('current_bms_raw_A')) {
        ignore(name, 'derived_v2', 'Arus BMS terkalibrasi; nilai mentah diambil dari current_bms_raw_A.');
      } else {
        columns[name] = {
          target: 'current.bmsRaw', unit: 'A', assumption: 'processed_bms_current_calibrated',
          note: 'current_bms_A adalah arus BMS TERKALIBRASI; dipakai sebagai raw karena current_bms_raw_A tidak ada. ' +
            'Benar hanya bila kalibrasi BMS saat ekspor = identitas.'
        };
      }
    } else if (name === 'current_reference_A') {
      columns[name] = { target: 'current.reference', unit: 'A' };
    } else if (name === 'power_ina_reported_W') {
      columns[name] = { target: 'pack.powerInaReportedW', unit: 'W' };
    } else if (name === 'received_ms') {
      columns[name] = { target: 'receivedMs', unit: 'ms' };
    } else if (sessionCols.has(name)) {
      ignore(name, 'session_metadata', 'Metadata sesi per baris; dikumpulkan sebagai saran metadata, tidak per sampel.');
    } else if (name === 'origin') {
      ignore(name, 'origin_column', 'Menentukan origin file (simulated / experiment).');
    } else if (known.has(name)) {
      ignore(name, 'derived_v2', 'Kolom turunan V2; dihitung ulang oleh pipeline saat commit.');
    } else {
      ignore(name, 'unknown_column', 'Kolom tidak dikenal kontrak §9; tetap tersimpan di raw.');
    }
  }
  return { columns, rules: [] };
}

function matlabMapping(header) {
  const columns = {};
  for (const name of header) {
    const lower = name.toLowerCase();
    let m;
    if (lower === 'time_s') {
      columns[name] = { target: 'time', timeFormat: 'elapsed_s', note: 'Detik relatif; butuh waktu awal (timeOrigin).' };
    } else if (lower === 'current_a') {
      columns[name] = {
        target: 'current.inaRaw', unit: 'A', assumption: 'matlab_current_source',
        note: 'Sumber arus MATLAB CSV (selected/ina/bms) tidak tercatat di file (lihat sidecar JSON). ' +
          'Default dipetakan ke INA; ubah ke current.bmsRaw bila ekspor memakai source=bms.'
      };
    } else if (lower === 'pack_voltage_v') {
      columns[name] = {
        target: 'pack.voltageIna', unit: 'V', assumption: 'matlab_pack_voltage_selected',
        note: 'Tegangan pack TERPILIH (INA atau jumlah sel BMS); diperlakukan sebagai tegangan INA.'
      };
    } else if ((m = /^cell([1-6])_v$/.exec(lower))) {
      columns[name] = { target: `cells[${m[1]}].voltage`, unit: 'V' };
    } else if (lower === 'soc_pct') {
      columns[name] = { target: null, ignoreReason: 'derived_v2', note: 'SoC estimasi V2 (turunan); dihitung ulang.' };
    } else if (lower === 'temperature_c') {
      columns[name] = {
        target: null, ignoreReason: 'aggregate_temperature',
        note: 'Suhu agregat (rata-rata/maks) — bukan kanal T1..T6; tidak dapat dipetakan per kanal.'
      };
    } else {
      columns[name] = { target: null, ignoreReason: 'unknown_column', note: 'Kolom tidak dikenal MATLAB CSV V2.' };
    }
  }
  return { columns, rules: [] };
}

function unitFromName(name) {
  const m = /(?:[_\s([]|^)(mv|ma|mw|kw|v|a|w|°c|degc|c|ms|s|pct|%)[)\]]?$/i.exec(String(name).trim());
  return m ? canonicalUnit(m[1]) : null;
}

/** Saran heuristik berdasarkan nama kolom (CSV generik). WAJIB dikonfirmasi pengguna. */
function heuristicMapping(header) {
  const columns = {};
  const used = new Set();
  const assign = (name, entry) => {
    if (used.has(entry.target)) return false;
    used.add(entry.target);
    columns[name] = { ...entry, note: 'Saran heuristik dari nama kolom; wajib diperiksa.' };
    return true;
  };
  for (const name of header) {
    const n = String(name).toLowerCase().replace(/[^a-z0-9%°]+/g, '_').replace(/^_+|_+$/g, '');
    const unit = unitFromName(name);
    let m;
    if (/^(timestamp|timestamp_utc|time|time_utc|waktu|waktu_utc|waktu_lokal|datetime|date_time|tanggal_waktu|ts|ts_ms|timestamp_ms|time_s|elapsed_s|elapsed_ms|t_s|t_ms)$/.test(n)) {
      assign(name, { target: 'time', timeFormat: 'auto' });
    } else if (/^(seq|sequence|no_urut|urutan)$/.test(n)) {
      assign(name, { target: 'seq' });
    } else if ((m = /(?:^|_)(?:cell|sel|vcell)_?v?_?([1-6])(?:_|$)/.exec(n)) || (m = /^v_?(?:cell|sel)_?([1-6])(?:_|$)/.exec(n))) {
      assign(name, { target: `cells[${m[1]}].voltage`, unit: unit === 'mV' ? 'mV' : 'V' });
    } else if ((m = /^(?:temp|suhu|ntc|t)_?c?_?([1-6])(?:_c|_degc)?$/.exec(n)) || (m = /(?:^|_)(?:temp|suhu|ntc)_?c?_?([1-6])(?:_|$)/.exec(n))) {
      assign(name, { target: `temperatures[${m[1]}].value`, unit: '°C' });
    } else if (/shunt/.test(n)) {
      assign(name, { target: 'pack.shuntMv', unit: unit === 'V' ? 'V' : 'mV' });
    } else if (/(current|arus)/.test(n) || /^i(_|$)/.test(n)) {
      if (/(theor|teori|select|terpilih|calib|kalib|spread|selisih|diff)/.test(n)) continue;
      const cu = unit === 'mA' ? 'mA' : 'A';
      if (/bms/.test(n)) assign(name, { target: 'current.bmsRaw', unit: cu });
      else if (/(ref|acuan|clamp|dmm)/.test(n)) assign(name, { target: 'current.reference', unit: cu });
      else assign(name, { target: 'current.inaRaw', unit: cu });
    } else if (/(pack|baterai|battery|bus)/.test(n) && /(volt|tegangan|_v$|_mv$|^v_)/.test(n)) {
      const vu = unit === 'mV' ? 'mV' : 'V';
      if (/(bms|sum|total|jumlah)/.test(n)) assign(name, { target: 'pack.cellSumBms', unit: vu });
      else assign(name, { target: 'pack.voltageIna', unit: vu });
    } else if (/^(bms_soc|soc_bms)/.test(n)) {
      assign(name, { target: 'bms.socPct', unit: '%' });
    } else if (/^(device_id|deviceid|perangkat)$/.test(n)) {
      assign(name, { target: 'deviceId' });
    }
  }
  for (const name of header) {
    if (!columns[name]) columns[name] = { target: null, ignoreReason: 'not_mapped', note: 'Belum dipetakan.' };
  }
  return { columns, rules: [] };
}

function autoMapping(format, csv) {
  switch (format.id) {
    case 'legacy_v1_mqtt': return legacyColumnMapping('mqtt');
    case 'legacy_v1_serial': return legacyColumnMapping('serial');
    case 'processed_v2': return processedMapping(csv.header);
    case 'matlab_v2': return matlabMapping(csv.header);
    default: return heuristicMapping(csv.header);
  }
}

// ---------------------------------------------------------------------------
// Resolusi & validasi
// ---------------------------------------------------------------------------

function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

/** Kunci opsi tingkat atas pemetaan (bukan nama kolom). */
const MAPPING_OPTION_KEYS = Object.freeze(['decimal', 'timezone', 'timeOrigin', 'confirm']);

/**
 * Ubah masukan pengguna menjadi { columns, options }. Tanpa kunci `columns`,
 * seluruh objek selain MAPPING_OPTION_KEYS dianggap peta kolom.
 */
function splitUserMapping(userMapping) {
  if (userMapping === null || userMapping === undefined) return null;
  if (!isPlainObject(userMapping)) {
    throw new MappingError('Pemetaan harus berupa objek { kolomSumber: { target, unit, scale, sign } }.');
  }
  if (isPlainObject(userMapping.columns)) {
    const { columns, ...options } = userMapping;
    return { columns, options };
  }
  const columns = {};
  const options = {};
  for (const [k, val] of Object.entries(userMapping)) {
    if (MAPPING_OPTION_KEYS.includes(k)) options[k] = val;
    else columns[k] = val;
  }
  return { columns, options };
}

function parseOrigin(origin, offsetMinutes) {
  if (origin === null || origin === undefined || origin === '') return null;
  if (typeof origin === 'number') return Number.isFinite(origin) ? origin : NaN;
  const kind = values.classifyTimeText(origin);
  if (kind === 'epoch_ms') return Number(origin);
  const parsed = values.parseTime(origin, { format: 'iso', offsetMinutes });
  return parsed.status === 'ok' ? parsed.ms : NaN;
}

/**
 * Validasi satu entri pemetaan kolom. Mengembalikan entri terselesaikan atau
 * null (issue sudah ditambahkan ke daftar).
 */
function resolveEntry(name, entry, targets, issues, assumptions, options) {
  const info = TARGETS[entry.target];
  if (!info) {
    issues.push({ code: 'unknown_target', message: `Target "${entry.target}" untuk kolom "${name}" tidak dikenal.` });
    return null;
  }
  if (targets[entry.target]) {
    issues.push({
      code: 'duplicate_target',
      message: `Target "${entry.target}" dipetakan dari dua kolom ("${targets[entry.target]}" dan "${name}").`
    });
    return null;
  }

  const resolved = { target: entry.target, source: entry.source, note: entry.note || null };
  if (entry.assumption) resolved.assumption = entry.assumption;
  if (info.kind === 'number') {
    const dim = UNITS[info.dimension];
    const unit = canonicalUnit(entry.unit) || dim.base;
    if (!(unit in dim.factors)) {
      issues.push({
        code: 'invalid_unit',
        message: `Satuan "${entry.unit}" tidak cocok untuk ${entry.target} (pilihan: ${Object.keys(dim.factors).join(', ')}).`
      });
      return null;
    }
    const scale = entry.scale === undefined || entry.scale === null ? 1 : Number(entry.scale);
    if (!Number.isFinite(scale) || scale === 0) {
      issues.push({ code: 'invalid_scale', message: `scale kolom "${name}" harus angka bukan nol.` });
      return null;
    }
    const sign = entry.sign === undefined || entry.sign === null ? 1 : Number(entry.sign);
    if (sign !== 1 && sign !== -1) {
      issues.push({ code: 'invalid_sign', message: `sign kolom "${name}" harus 1 atau -1.` });
      return null;
    }
    Object.assign(resolved, { unit, factor: dim.factors[unit], scale, sign });
    if (sign === -1) {
      assumptions.push({
        code: 'column_sign_inverted',
        message: `Tanda kolom "${name}" (${entry.target}) dibalik (sign = −1) atas pilihan eksplisit pengguna.`
      });
    }
    if (scale !== 1) {
      assumptions.push({ code: 'column_scaled', message: `Kolom "${name}" (${entry.target}) dikalikan scale ${scale}.` });
    }
  } else if (info.kind === 'time') {
    resolved.timeFormat = entry.timeFormat || 'auto';
    resolved.timezone = entry.timezone !== undefined ? entry.timezone : (options.timezone !== undefined ? options.timezone : null);
    resolved.origin = entry.origin !== undefined ? entry.origin : (options.timeOrigin !== undefined ? options.timeOrigin : null);
  }
  return resolved;
}

/**
 * Gabungkan saran otomatis dengan pemetaan pengguna lalu validasi.
 *
 * @param {object} p
 * @param {object} p.csv       hasil readCsv
 * @param {object} p.format    hasil detectFormat
 * @param {object|null} p.userMapping
 * @returns {object} pemetaan terselesaikan (lihat dokumentasi docs/import.md)
 */
function resolveMapping({ csv, format, userMapping = null }) {
  const issues = [];
  const assumptions = [];
  const warnings = [];
  const auto = autoMapping(format, csv);
  const user = splitUserMapping(userMapping);
  const header = csv.header;

  const columns = {};
  for (const name of header) {
    const a = auto.columns[name] || { target: null, ignoreReason: 'not_mapped', note: 'Belum dipetakan.' };
    columns[name] = { ...a, source: format.known ? 'auto' : (a.target ? 'heuristic' : 'none') };
  }

  const userProvided = Boolean(user && (Object.keys(user.columns).length || user.options.confirm === true));
  if (user) {
    for (const [name, rawEntry] of Object.entries(user.columns)) {
      if (!header.includes(name)) {
        issues.push({ code: 'unknown_column', message: `Kolom "${name}" pada pemetaan tidak ada di header file.` });
        continue;
      }
      let entry;
      if (rawEntry === null || rawEntry === false || rawEntry === '') {
        entry = { target: null, ignoreReason: 'user_ignored', note: 'Diabaikan oleh pengguna.' };
      } else if (typeof rawEntry === 'string') {
        entry = { target: rawEntry };
      } else if (isPlainObject(rawEntry)) {
        entry = { ...rawEntry };
        if (entry.target === undefined || entry.target === '') entry.target = null;
        if (entry.target === null && !entry.ignoreReason) {
          entry.ignoreReason = 'user_ignored';
          entry.note = entry.note || 'Diabaikan oleh pengguna.';
        }
      } else {
        issues.push({ code: 'invalid_entry', message: `Entri pemetaan kolom "${name}" tidak valid.` });
        continue;
      }
      columns[name] = { ...entry, source: 'user' };
    }
  }

  const options = user ? user.options : {};
  const decimal = options.decimal === ',' ? ',' : '.';
  if (options.decimal !== undefined && options.decimal !== '.' && options.decimal !== ',') {
    issues.push({ code: 'invalid_decimal', message: 'decimal harus "." atau ",".' });
  }
  const defaultZone = options.timezone !== undefined ? values.parseZoneOffset(options.timezone) : null;
  if (options.timezone !== undefined && defaultZone === null) {
    issues.push({ code: 'invalid_timezone', message: `Zona waktu "${options.timezone}" tidak dikenali (contoh: "+07:00", "WIB", "UTC").` });
  }

  // Validasi per kolom. Entri yang tidak valid dicatat sebagai issue dan
  // kolomnya diabaikan sehingga tidak pernah diterapkan setengah jadi.
  const targets = {};
  for (const name of header) {
    const entry = columns[name];
    if (!entry.target) {
      columns[name] = { target: null, ignoreReason: entry.ignoreReason || 'not_mapped', note: entry.note || null, source: entry.source };
      continue;
    }
    const issueCount = issues.length;
    const resolvedEntry = resolveEntry(name, entry, targets, issues, assumptions, options);
    if (issues.length > issueCount || !resolvedEntry) {
      columns[name] = {
        target: null, ignoreReason: 'invalid_mapping', source: entry.source,
        note: issues.slice(issueCount).map((i) => i.message).join(' ') || 'Entri pemetaan tidak valid.'
      };
      continue;
    }
    targets[resolvedEntry.target] = name;
    columns[name] = resolvedEntry;
  }

  // Kolom waktu.
  const timeColumn = targets.time || null;
  let timeSpec = null;
  if (!timeColumn) {
    issues.push({ code: 'time_required', message: 'Kolom waktu wajib dipetakan (target "time").' });
  } else {
    const entry = columns[timeColumn];
    const idx = header.indexOf(timeColumn);
    const samples = [];
    for (const row of csv.rows) {
      const v = row.fields[idx];
      if (String(v).trim() !== '') samples.push(v);
      if (samples.length >= 50) break;
    }
    const detected = values.detectTimeFormat(samples, timeColumn);
    const validFormats = ['auto', 'iso', 'local', 'dmy', 'mdy', 'epoch_ms', 'epoch_s', 'elapsed_s', 'elapsed_ms'];
    if (!validFormats.includes(entry.timeFormat)) {
      issues.push({ code: 'invalid_time_format', message: `timeFormat "${entry.timeFormat}" tidak dikenal (${validFormats.join(', ')}).` });
    }
    let format = entry.timeFormat === 'auto' ? detected.format : entry.timeFormat;
    // ISO tanpa zona yang dipilih eksplisit sebagai 'iso' tetap diparse sebagai lokal.
    if (format === 'iso' && detected.format === 'local') format = 'local';
    if (!format) {
      issues.push({ code: 'time_format_unknown', message: `Format waktu kolom "${timeColumn}" tidak dikenali (${detected.reason}).` });
    }
    let offsetMinutes = 420;
    let zoneSource = 'default_wib';
    if (entry.timezone !== null && entry.timezone !== undefined) {
      const z = values.parseZoneOffset(entry.timezone);
      if (z === null) {
        issues.push({ code: 'invalid_timezone', message: `Zona waktu "${entry.timezone}" tidak dikenali.` });
      } else {
        offsetMinutes = z;
        zoneSource = 'mapping';
      }
    } else if (defaultZone !== null) {
      offsetMinutes = defaultZone;
      zoneSource = 'mapping';
    }
    const needsZone = ['local', 'dmy', 'mdy'].includes(format);
    if (needsZone) {
      assumptions.push({
        code: zoneSource === 'mapping' ? 'timezone_declared' : 'timezone_assumed',
        message: zoneSource === 'mapping'
          ? `Waktu lokal kolom "${timeColumn}" diinterpretasikan pada zona ${values.formatZoneOffset(offsetMinutes)} (dari pemetaan).`
          : `Waktu lokal kolom "${timeColumn}" tanpa zona; diasumsikan WIB (+07:00). Ubah "timezone" bila berbeda.`
      });
    }
    if (format === 'dmy' && detected.ambiguousDayMonth && entry.timeFormat === 'auto') {
      assumptions.push({
        code: 'date_order_assumed',
        message: `Urutan tanggal kolom "${timeColumn}" ambigu; diasumsikan hari/bulan/tahun (lokal Indonesia).`
      });
    }
    let originMs = null;
    const elapsed = format === 'elapsed_s' || format === 'elapsed_ms';
    if (elapsed) {
      originMs = parseOrigin(entry.origin, offsetMinutes);
      if (Number.isNaN(originMs)) {
        issues.push({ code: 'invalid_time_origin', message: `timeOrigin "${entry.origin}" tidak valid (ISO-8601 dengan zona atau epoch ms).` });
        originMs = null;
      }
    }
    timeSpec = {
      column: timeColumn,
      format,
      detected: detected.format,
      detectedReason: detected.reason,
      offsetMinutes,
      timezone: values.formatZoneOffset(offsetMinutes),
      zoneSource: needsZone ? zoneSource : (format === 'iso' ? 'file' : null),
      originMs,
      requiresOrigin: elapsed,
      decimal
    };
    if (elapsed && originMs !== null) {
      assumptions.push({
        code: 'time_origin_declared',
        message: `Waktu relatif kolom "${timeColumn}" dihitung dari titik nol ${new Date(originMs).toISOString()} (dari pemetaan).`
      });
    }
  }

  for (const [name, entry] of Object.entries(columns)) {
    if (entry.assumption === 'processed_bms_current_calibrated' || entry.assumption === 'matlab_current_source' ||
        entry.assumption === 'matlab_pack_voltage_selected') {
      assumptions.push({ code: entry.assumption, message: `Kolom "${name}": ${entry.note}` });
    }
  }

  const requiresConfirmation = Boolean(format.requiresConfirmation);
  const confirmed = !requiresConfirmation || userProvided;
  if (requiresConfirmation && !userProvided) {
    warnings.push({
      code: 'mapping_confirmation_required',
      level: 'warning',
      message: format.id === 'generic' || format.id === 'raw_v2'
        ? 'Pemetaan manual wajib untuk format ini; saran yang ditampilkan hanya heuristik nama kolom.'
        : 'Pemetaan format ini memuat asumsi (sumber arus/tegangan); konfirmasi pemetaan sebelum commit.'
    });
  }

  return {
    format: format.id,
    columns,
    targets,
    timeColumn,
    time: timeSpec,
    rules: auto.rules || [],
    decimal,
    userProvided,
    requiresConfirmation,
    confirmed,
    issues,
    assumptions,
    warnings
  };
}

/** Bentuk saran pemetaan yang dikirim ke UI (tanpa faktor internal). */
function describeMapping(resolved) {
  const columns = {};
  for (const [name, e] of Object.entries(resolved.columns)) {
    if (!e.target) {
      columns[name] = { target: null, ignoreReason: e.ignoreReason || 'not_mapped', note: e.note || null };
      continue;
    }
    const info = TARGETS[e.target];
    const out = { target: e.target, source: e.source };
    if (info.kind === 'number') Object.assign(out, { unit: e.unit, scale: e.scale, sign: e.sign });
    if (info.kind === 'time') {
      Object.assign(out, { timeFormat: resolved.time ? resolved.time.format : e.timeFormat, timezone: resolved.time ? resolved.time.timezone : null });
      if (resolved.time && resolved.time.originMs !== null) out.origin = new Date(resolved.time.originMs).toISOString();
    }
    if (e.note) out.note = e.note;
    if (e.assumption) out.assumption = e.assumption;
    columns[name] = out;
  }
  return columns;
}

// ---------------------------------------------------------------------------
// Penerapan pemetaan ke baris
// ---------------------------------------------------------------------------

function fmtValue(x, digits = 3) {
  return values.fmtNum(x, digits);
}

function groupWarnings(list) {
  const map = new Map();
  for (const w of list) {
    if (!map.has(w.code)) map.set(w.code, []);
    map.get(w.code).push(w.detail);
  }
  return [...map.entries()].map(([code, details]) => ({ code, message: buildMessage(code, details) }));
}

const WARNING_PREFIX = Object.freeze({
  value_unparseable: 'Nilai bukan angka diabaikan (null)',
  cell_voltage_implausible: 'Tegangan sel di luar validation.cellVoltage diabaikan (null)',
  ina_voltage_implausible: 'Tegangan pack INA226 di luar validation.packVoltage diabaikan (null)',
  bms_cell_sum_implausible: 'Jumlah tegangan sel BMS di luar validation.packVoltage diabaikan (null)',
  ina_shunt_implausible: 'Tegangan shunt di luar rentang arus × R_shunt diabaikan (null)',
  ina_current_implausible: 'Arus INA226 di luar validation.current diabaikan (null)',
  bms_current_implausible: 'Arus JK BMS di luar validation.current diabaikan (null)',
  reference_current_implausible: 'Arus acuan di luar validation.current diabaikan (null)',
  bms_soc_implausible: 'SoC BMS di luar 0..100 % diabaikan (null)',
  temperature_out_of_range: 'Suhu di luar validation.temperature diabaikan (null)',
  seq_invalid: 'seq tidak valid (bukan bilangan bulat 0..255) diabaikan (null)',
  ntc_invalid: 'Kanal suhu ditandai tidak valid oleh mask NTC; nilainya null',
  flag_invalid: 'Nilai ditandai tidak valid oleh kolom flag; disimpan null',
  can_disconnected: 'CAN tidak tersambung menurut file; semua kanal null'
});

function buildMessage(code, details) {
  const prefix = WARNING_PREFIX[code] || code;
  const list = details.filter(Boolean);
  return list.length ? `${prefix}: ${list.join(', ')}.` : `${prefix}.`;
}

/**
 * Terapkan pemetaan ke seluruh baris.
 *
 * @param {object} csv
 * @param {object} resolved   hasil resolveMapping
 * @param {object} ctx        { config, seqUint8:boolean }
 * @returns {Array<object>}   rekaman terpetakan:
 *   { line, raw, tMs, relMs, timeStatus, timeText, values:{target:value}, status:{target:status},
 *     rejected:{target:number}, warnings:[{code,message}], substituted:boolean }
 */
function mapRecords(csv, resolved, ctx) {
  const ranges = rangesFromConfig(ctx.config);
  const header = csv.header;
  const entries = [];
  for (const [name, e] of Object.entries(resolved.columns)) {
    if (!e.target || e.target === 'time') continue;
    entries.push({ name, idx: header.indexOf(name), entry: e, info: TARGETS[e.target] });
  }
  const timeIdx = resolved.timeColumn ? header.indexOf(resolved.timeColumn) : -1;
  const spec = resolved.time;
  const decimal = resolved.decimal;
  const substitutionRule = resolved.rules.includes('legacy_v1_pack_substitution');

  return csv.rows.map((row) => {
    const rec = {
      line: row.line,
      raw: row.raw,
      tMs: null,
      relMs: null,
      timeStatus: 'missing_column',
      timeText: null,
      values: {},
      status: {},
      rejected: {},
      warnings: [],
      substituted: false
    };
    const pending = [];
    if (timeIdx >= 0 && spec && spec.format) {
      rec.timeText = row.fields[timeIdx];
      const t = values.parseTime(row.fields[timeIdx], spec);
      rec.tMs = t.ms;
      rec.relMs = t.relMs;
      rec.timeStatus = t.status;
    } else if (timeIdx >= 0) {
      rec.timeText = row.fields[timeIdx];
      rec.timeStatus = 'invalid';
    }

    for (const { name, idx, entry, info } of entries) {
      const text = row.fields[idx];
      const target = entry.target;
      let parsed;
      if (info.kind === 'number') {
        parsed = values.parseNumber(text, decimal);
        if (parsed.status === 'ok') {
          let v = parsed.value * entry.factor * entry.scale * entry.sign;
          if (v === 0) v = 0; // hindari -0
          const range = info.range ? ranges[info.range] : null;
          if (range && (v < range.min || v > range.max)) {
            rec.values[target] = null;
            rec.status[target] = 'out_of_range';
            rec.rejected[target] = v;
            pending.push({ code: info.warning, detail: `${info.label} = ${fmtValue(v, 3)} ${range.unit}` });
          } else {
            rec.values[target] = v;
            rec.status[target] = 'ok';
          }
          continue;
        }
      } else if (info.kind === 'integer') {
        parsed = values.parseInteger(text, decimal);
        if (parsed.status === 'ok') {
          let v = parsed.value;
          let bad = false;
          if (target === 'seq') bad = v < 0 || (ctx.seqUint8 && v > 255);
          else if (target === 'flags.ntcMask') bad = v < 0 || v >= (1 << CELL_COUNT);
          else if (target === 'bms.alarmBits') bad = v < 0 || v > 0xFFFFFFFF;
          if (bad) {
            rec.values[target] = null;
            rec.status[target] = 'out_of_range';
            rec.rejected[target] = v;
            pending.push({ code: target === 'seq' ? 'seq_invalid' : 'value_unparseable', detail: `${name} = '${String(text).trim()}'` });
          } else {
            if (target === 'bms.alarmBits') v >>>= 0;
            rec.values[target] = v;
            rec.status[target] = 'ok';
          }
          continue;
        }
      } else if (info.kind === 'boolean') {
        parsed = values.parseBoolean(text);
        if (parsed.status === 'ok') {
          rec.values[target] = parsed.value;
          rec.status[target] = 'ok';
          continue;
        }
      } else if (info.kind === 'text') {
        const s = values.cleanCell(text);
        rec.values[target] = s === '' ? null : s;
        rec.status[target] = s === '' ? 'empty' : 'ok';
        continue;
      }
      rec.values[target] = null;
      rec.status[target] = parsed.status;
      if (parsed.status === 'invalid') {
        pending.push({ code: 'value_unparseable', detail: `${name} = '${String(text).trim().slice(0, 40)}'` });
      }
    }

    // Flag validitas dari file (bila dipetakan): flag false -> nilai null.
    const v = rec.values;
    const invalidate = (target, flagName) => {
      if (v[target] !== null && v[target] !== undefined) {
        if (v[target] !== 0) pending.push({ code: 'flag_invalid', detail: `${TARGETS[target].label} (${flagName} = 0)` });
        v[target] = null;
        rec.status[target] = 'flag_invalid';
      }
    };
    if (v.canConnected === false) {
      for (const target of MEASUREMENT_TARGETS) {
        if (v[target] !== null && v[target] !== undefined) {
          v[target] = null;
          rec.status[target] = 'flag_invalid';
        }
      }
      pending.push({ code: 'can_disconnected', detail: null });
    }
    if (v['flags.inaPackValid'] === false) {
      invalidate('pack.voltageIna', 'flag INA pack');
      invalidate('current.inaRaw', 'flag INA pack');
      invalidate('pack.powerInaReportedW', 'flag INA pack');
    }
    if (v['flags.inaShuntValid'] === false) invalidate('pack.shuntMv', 'flag shunt');
    if (v['flags.bmsCurrentValid'] === false) invalidate('current.bmsRaw', 'flag arus BMS');
    if (v['flags.cellVoltageValid'] === false) {
      for (let i = 1; i <= CELL_COUNT; i++) invalidate(`cells[${i}].voltage`, 'flag tegangan sel');
    }
    const mask = v['flags.ntcMask'];
    if (Number.isInteger(mask)) {
      const flagged = [];
      for (let i = 1; i <= CELL_COUNT; i++) {
        const t = `temperatures[${i}].value`;
        if ((mask & (1 << (i - 1))) === 0 && v[t] !== null && v[t] !== undefined) {
          flagged.push(`T${i} = ${fmtValue(v[t], 2)} °C`);
          v[t] = null;
          rec.status[t] = 'flag_invalid';
        }
      }
      if (flagged.length) pending.push({ code: 'ntc_invalid', detail: flagged.join(', ') });
    }

    // Aturan CSV V1 era MQTT: pack_V = jumlah sel (4 desimal) -> substitusi V1.
    if (substitutionRule && v['pack.voltageIna'] !== null && v['pack.voltageIna'] !== undefined) {
      let sum = 0;
      let complete = true;
      for (let i = 1; i <= CELL_COUNT; i++) {
        const c = v[`cells[${i}].voltage`];
        if (c === null || c === undefined) { complete = false; break; }
        sum += Math.round(c * 1e4);
      }
      if (complete && Math.round(v['pack.voltageIna'] * 1e4) === sum) {
        rec.substituted = true;
        rec.rejected['pack.voltageIna'] = v['pack.voltageIna'];
        v['pack.voltageIna'] = null;
        rec.status['pack.voltageIna'] = 'substituted';
        if (v['pack.powerInaReportedW'] !== null && v['pack.powerInaReportedW'] !== undefined) {
          v['pack.powerInaReportedW'] = null;
          rec.status['pack.powerInaReportedW'] = 'substituted';
        }
        rec.warnings.push({
          code: 'legacy_pack_voltage_substituted',
          message: 'pack_V sama persis dengan jumlah tegangan sel (4 desimal): kemungkinan substitusi V1 saat ' +
            'tegangan INA226 tidak valid. Tegangan INA dan daya firmware disimpan null; nilai tersebut adalah jumlah sel BMS.'
        });
      }
    }

    rec.warnings.push(...groupWarnings(pending));
    return rec;
  });
}

module.exports = {
  MappingError,
  MAPPING_OPTION_KEYS,
  TARGETS,
  UNITS,
  MEASUREMENT_TARGETS,
  canonicalUnit,
  rangesFromConfig,
  processedMapping,
  matlabMapping,
  heuristicMapping,
  autoMapping,
  resolveMapping,
  describeMapping,
  mapRecords
};
