'use strict';

/**
 * Pengetahuan khusus CSV sesi V1 (server/session/csv.js lama).
 *
 * Fakta forensik yang dipakai (lihat tests/fixtures/README.md):
 *   - 25 baris '# key : value' + header 46 kolom. Baris shunt,
 *     current_method, voltage_method, calib_offset_*, uncertainty_dv_V,
 *     thresholds, firmware DITULIS TETAP oleh csv.js V1 dan tidak
 *     menggambarkan hardware era MQTT (1×INA226 + JK BMS via CAN). Disimpan
 *     sebagai teks legacy saja.
 *   - c_rate/current_setpoint adalah label rencana V1, bukan pengukuran, dan
 *     TIDAK PERNAH dipetakan ke wirewoundCount.
 *   - ah_session/wh_session = 0 palsu (integrator V1 tidak berjalan) →
 *     diabaikan, tidak dihitung ulang di sini.
 *   - soc_pct (placeholder/indikatif V1), temp_min/max/avg, dv_cell,
 *     bms_online, ov/uv/oc/ot/bms_trip/status (status alarm server V1) →
 *     turunan, diabaikan; pipeline V2 menghitung ulang.
 *   - valid_node = valid_current = 0 di setiap baris era MQTT (hard-coded
 *     telemetry.js V1) → boilerplate, TIDAK menginvalidasi current_A.
 *   - valid_temp = mask NTC valid V1 (konsisten dengan sel suhu kosong).
 *   - bms_current_A kosong bila tidak valid; "0.00" adalah nol terukur
 *     (V1 menulis null untuk arus BMS tidak valid).
 *   - pack_V era MQTT = tegangan bus INA226, KECUALI saat tegangan INA tidak
 *     masuk akal: V1 menggantinya dengan jumlah tegangan sel (dibulatkan
 *     4 desimal) tanpa kolom sumber. Nilai yang sama persis dengan jumlah
 *     sel dipetakan ke pack.cellSumBms (lihat aturan legacy_v1_pack_substitution).
 */

const { CELL_COUNT } = require('./formats');
const { parseNumber, cleanCell } = require('./values');
const { readCsv } = require('./csv-reader');

const BOILERPLATE_KEYS = Object.freeze([
  'shunt', 'current_method', 'voltage_method', 'calib_offset_V', 'calib_offset_A',
  'uncertainty_dv_V', 'thresholds', 'firmware'
]);

const FLUID_CODES = Object.freeze({
  metanol: 'MET', methanol: 'MET', met: 'MET',
  aseton: 'ASE', acetone: 'ASE', ase: 'ASE',
  none: 'NONE', tanpa: 'NONE', 'tanpa fluida': 'NONE', kosong: 'NONE'
});

function emptyToNull(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s === '' || s === '-' ? null : s;
}

function leadingNumber(text) {
  const m = /^\s*([+-]?\d+(?:[.,]\d+)?)/.exec(String(text || ''));
  return m ? Number(m[1].replace(',', '.')) : null;
}

/**
 * Parse blok komentar '#' CSV V1 menjadi legacyMetadata.
 * @param {Array<{line:number,text:string}>} comments
 * @param {object} [opts]
 * @param {'mqtt'|'serial'} [opts.era]
 */
function parseLegacyHeader(comments, { era = 'mqtt' } = {}) {
  const fields = {};
  const titleLines = [];
  const headerLines = comments.map((c) => c.text);
  for (const c of comments) {
    const m = /^#\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s?(.*)$/.exec(c.text);
    if (m) {
      if (!(m[1] in fields)) fields[m[1]] = m[2].trim();
    } else {
      const t = c.text.replace(/^#\s?/, '').trim();
      if (t) titleLines.push(t);
    }
  }

  const has = (key) => Object.prototype.hasOwnProperty.call(fields, key);
  const startedAt = emptyToNull(fields.started_at);
  const startedAtMs = startedAt && !Number.isNaN(Date.parse(startedAt)) ? Date.parse(startedAt) : null;
  const cRate = emptyToNull(fields.c_rate);
  const cRateValue = cRate ? leadingNumber(cRate) : null;
  const fluidRaw = emptyToNull(fields.working_fluid);
  const fluidCode = fluidRaw ? (FLUID_CODES[fluidRaw.toLowerCase()] || null) : null;
  const repetitionRaw = emptyToNull(fields.repetition);
  const rep = repetitionRaw ? /^\s*(\d+)(?:\s*(?:of|dari|\/)\s*(\d+))?/i.exec(repetitionRaw) : null;
  const simulatedRaw = has('simulated') ? fields.simulated : null;
  let simulated = null;
  if (simulatedRaw !== null) {
    if (/^\s*(yes|ya|true|1)\b/i.test(simulatedRaw)) simulated = true;
    else if (/^\s*(no|tidak|false|0)\b/i.test(simulatedRaw)) simulated = false;
  }

  const boilerplate = {};
  for (const key of BOILERPLATE_KEYS) if (has(key)) boilerplate[key] = fields[key];
  const known = new Set(['session_id', 'started_at', 'c_rate', 'current_setpoint', 'cell_spacing_mm',
    'working_fluid', 'repetition', 'target_duration', 'operator', 'notes', 'battery', 'simulated', 'columns',
    ...BOILERPLATE_KEYS]);
  const other = {};
  for (const [k, v] of Object.entries(fields)) if (!known.has(k)) other[k] = v;

  const notesList = [
    'c_rate dan current_setpoint adalah label rencana V1 (setpoint arus), bukan pengukuran. ' +
      'Nilai ini TIDAK dipetakan ke jumlah wirewound.'
  ];
  if (Object.keys(boilerplate).length) {
    notesList.push(era === 'mqtt'
      ? 'Baris shunt/current_method/voltage_method/calib_offset/firmware ditulis tetap oleh csv.js V1 dan ' +
        'tidak sesuai hardware era MQTT (1×INA226 + JK BMS via CAN); disimpan sebagai teks saja.'
      : 'Baris shunt/current_method/voltage_method/calib_offset/firmware adalah deskripsi tetap desain serial V1 ' +
        '(6×INA226); disimpan sebagai teks saja.');
  }
  if (has('battery')) {
    notesList.push('Kapasitas pada baris "battery" adalah nominal V1; perhitungan V2 memakai kapasitas efektif dari konfigurasi.');
  }

  return {
    source: 'csv_header_v1',
    present: comments.length > 0,
    sessionId: emptyToNull(fields.session_id),
    startedAt,
    startedAtMs,
    cRate,
    cRateValue,
    currentSetpointA: has('current_setpoint') ? leadingNumber(fields.current_setpoint) : null,
    cellSpacingMm: has('cell_spacing_mm') ? leadingNumber(fields.cell_spacing_mm) : null,
    workingFluid: fluidRaw,
    workingFluidCode: fluidCode,
    repetition: rep ? Number(rep[1]) : null,
    repetitionOf: rep && rep[2] ? Number(rep[2]) : null,
    repetitionText: repetitionRaw,
    targetDurationMin: has('target_duration') ? leadingNumber(fields.target_duration) : null,
    operator: emptyToNull(fields.operator),
    notes: emptyToNull(fields.notes),
    simulated,
    simulatedText: simulatedRaw,
    battery: emptyToNull(fields.battery),
    columnsDeclared: has('columns') ? leadingNumber(fields.columns) : null,
    boilerplate,
    other,
    titleLines,
    headerLines,
    notesList
  };
}

/**
 * Nama file V1: S05_0.8C_19mm_ASE_R1_20261220_2005.csv (waktu lokal).
 * @returns {object|null}
 */
function parseLegacyFileName(fileName) {
  if (!fileName) return null;
  const base = String(fileName).split(/[\\/]/).pop().replace(/\.gz$/i, '').replace(/\.csv$/i, '');
  const m = /^(S\d+)_([0-9.]+C)_(\d+(?:\.\d+)?)mm_([A-Za-z]+)_R(\d+)_(\d{8})_(\d{4})$/.exec(base);
  if (!m) return null;
  return {
    sessionId: m[1],
    cRate: m[2],
    cellSpacingMm: Number(m[3]),
    fluidCode: m[4].toUpperCase(),
    repetition: Number(m[5]),
    dateLocal: `${m[6].slice(0, 4)}-${m[6].slice(4, 6)}-${m[6].slice(6, 8)}`,
    timeLocal: `${m[7].slice(0, 2)}:${m[7].slice(2, 4)}`
  };
}

/** Bandingkan metadata header dengan nama file; kembalikan daftar ketidakcocokan. */
function crossCheckFileName(meta, parsedName) {
  if (!parsedName || !meta || !meta.present) return [];
  const mismatches = [];
  const check = (field, a, b) => {
    if (a !== null && a !== undefined && b !== null && b !== undefined && String(a) !== String(b)) {
      mismatches.push({ field, header: a, fileName: b });
    }
  };
  check('sessionId', meta.sessionId, parsedName.sessionId);
  check('cRate', meta.cRate, parsedName.cRate);
  check('cellSpacingMm', meta.cellSpacingMm, parsedName.cellSpacingMm);
  check('workingFluidCode', meta.workingFluidCode, parsedName.fluidCode);
  check('repetition', meta.repetition, parsedName.repetition);
  return mismatches;
}

/**
 * Pemetaan kolom otomatis CSV V1 per era.
 * Setiap entri: { target, unit } atau { target:null, ignoreReason, note }.
 */
function legacyColumnMapping(era) {
  const serial = era === 'serial';
  const columns = {};
  const ignore = (name, ignoreReason, note) => { columns[name] = { target: null, ignoreReason, note }; };

  columns.timestamp = {
    target: 'time', timeFormat: 'iso',
    note: 'Waktu terima server V1 (ISO-8601 UTC).'
  };
  ignore('elapsed_s', 'legacy_elapsed', 'Detik sejak mulai sesi V1; hanya dipakai untuk cek konsistensi terhadap started_at.');
  columns.seq = { target: 'seq', note: 'Nomor urut perangkat (uint8).' };
  for (let i = 1; i <= CELL_COUNT; i++) {
    if (serial) {
      ignore(`vnode${i}`, 'legacy_node_voltage',
        'Tegangan simpul mentah 6×INA226 (jalur serial V1); tidak ada padanan NormalizedSample, tetap tersimpan di raw.');
    } else {
      ignore(`vnode${i}`, 'legacy_empty', 'Selalu kosong di era MQTT.');
    }
  }
  for (let i = 1; i <= CELL_COUNT; i++) {
    columns[`cell_V${i}`] = { target: `cells[${i}].voltage`, unit: 'V' };
  }
  for (let i = 1; i <= CELL_COUNT; i++) {
    columns[`temp_C${i}`] = { target: `temperatures[${i}].value`, unit: '°C' };
  }
  columns.pack_V = serial
    ? { target: 'pack.voltageIna', unit: 'V', note: 'Era serial: pack_V = vnode6 (simpul teratas INA226).' }
    : {
      target: 'pack.voltageIna', unit: 'V',
      note: 'Tegangan bus INA226; nilai yang sama persis dengan jumlah sel (substitusi V1) dipindah ke pack.cellSumBms.'
    };
  columns.current_A = serial
    ? { target: 'current.inaRaw', unit: 'A', note: 'Era serial: median 6 kanal INA226.' }
    : { target: 'current.inaRaw', unit: 'A', note: 'Arus INA226 pack (V1 MQTT, 3 desimal).' };
  ignore('current_spread_A', serial ? 'legacy_derived' : 'legacy_empty',
    serial ? 'Sebaran 6 kanal INA226 (turunan V1).' : 'Selalu kosong di era MQTT.');
  if (serial) {
    ignore('power_W', 'legacy_derived', 'Daya V×I dihitung V1; V2 menghitung ulang dari V dan I.');
  } else {
    columns.power_W = {
      target: 'pack.powerInaReportedW', unit: 'W',
      note: 'pack_power_w firmware (resolusi 1 W); bukan dasar perhitungan energi V2.'
    };
  }
  ignore('ah_session', 'legacy_energy_not_integrated', 'Ah V1 = 0 palsu (integrator V1 tidak berjalan); tidak dipakai.');
  ignore('wh_session', 'legacy_energy_not_integrated', 'Wh V1 = 0 palsu (integrator V1 tidak berjalan); tidak dipakai.');
  ignore('ah_arduino', serial ? 'legacy_derived' : 'legacy_empty', 'Ah versi perangkat V1; tidak dipakai.');
  ignore('soc_pct', 'legacy_soc_placeholder', 'SoC indikatif/placeholder V1 (100 %); tidak dipakai.');
  for (const name of ['temp_min', 'temp_max', 'temp_avg', 'dv_cell']) {
    ignore(name, 'legacy_derived', 'Statistik turunan V1; dihitung ulang pipeline V2.');
  }
  ignore('bms_online', 'legacy_derived', 'Status turunan V1.');
  columns.bms_soc = { target: 'bms.socPct', unit: '%', note: 'SoC JK BMS (kosong di semua CSV V1 yang diketahui).' };
  columns.bms_current_A = {
    target: 'current.bmsRaw', unit: 'A',
    note: 'Arus JK BMS (V1 menulis kosong bila tidak valid; 0.00 = nol terukur).'
  };
  ignore('bms_max_dev_V', 'legacy_derived', 'Selalu kosong / turunan V1.');
  for (const name of ['ov', 'uv', 'oc', 'ot', 'bms_trip', 'status']) {
    ignore(name, 'legacy_alarm_state',
      'Status alarm server V1 (termasuk trip inferensi palsu); dievaluasi ulang mesin alarm V2.');
  }
  ignore('valid_node', 'legacy_boilerplate_valid', serial
    ? 'Mask simpul V1 serial; validitas dibaca dari sel kosong.'
    : 'Selalu 0 di era MQTT (hard-coded V1); TIDAK menginvalidasi tegangan.');
  ignore('valid_current', 'legacy_boilerplate_valid', serial
    ? 'Mask arus V1 serial; validitas dibaca dari sel kosong.'
    : 'Selalu 0 di era MQTT (hard-coded V1); TIDAK menginvalidasi current_A.');
  columns.valid_temp = { target: 'flags.ntcMask', note: 'Mask NTC valid V1 (bit0 = T1).' };

  return { columns, rules: serial ? [] : ['legacy_v1_pack_substitution'] };
}

/**
 * Ringkasan kolom V1 yang diabaikan (untuk laporan audit, tidak dipetakan).
 * @param {object} csv  hasil readCsv
 */
function summarizeLegacyColumns(csv) {
  const idx = (name) => csv.header.indexOf(name);
  const statusIdx = idx('status');
  const statusCounts = {};
  const flagCounts = { ov: 0, uv: 0, oc: 0, ot: 0, bms_trip: 0 };
  let ahNonZero = 0;
  let ahZero = 0;
  let socPlaceholder = 0;
  const socIdx = idx('soc_pct');
  const ahIdx = idx('ah_session');
  const whIdx = idx('wh_session');
  let whZero = 0;
  for (const row of csv.rows) {
    if (statusIdx >= 0) {
      const s = cleanCell(row.fields[statusIdx]) || '(kosong)';
      statusCounts[s] = (statusCounts[s] || 0) + 1;
    }
    for (const key of Object.keys(flagCounts)) {
      const k = idx(key);
      if (k >= 0 && parseNumber(row.fields[k]).value === 1) flagCounts[key]++;
    }
    if (ahIdx >= 0) {
      const v = parseNumber(row.fields[ahIdx]).value;
      if (v === 0) ahZero++;
      else if (v !== null) ahNonZero++;
    }
    if (whIdx >= 0 && parseNumber(row.fields[whIdx]).value === 0) whZero++;
    if (socIdx >= 0 && parseNumber(row.fields[socIdx]).value === 100) socPlaceholder++;
  }
  return {
    statusCounts,
    alarmFlagCounts: flagCounts,
    ahSessionZeroRows: ahZero,
    ahSessionNonZeroRows: ahNonZero,
    whSessionZeroRows: whZero,
    socPct100Rows: socPlaceholder,
    note: 'Kolom status/ov/uv/oc/ot/bms_trip adalah keputusan alarm server V1 (trip inferensi tidak dibaca dari BMS); ' +
      'ah_session/wh_session tidak dihitung V1. Semuanya hanya dicatat, tidak diimpor sebagai data.'
  };
}

/**
 * Parse *_events.csv V1 (opsional) sebagai catatan historis — bukan event V2.
 * @param {string|Buffer} content
 */
function parseLegacyEvents(content) {
  const csv = readCsv(content);
  const col = (row, name) => {
    const k = csv.header.indexOf(name);
    return k >= 0 ? cleanCell(row.fields[k]) : '';
  };
  const rows = csv.rows.map((row) => {
    const actual = parseNumber(col(row, 'actual')).value;
    const threshold = parseNumber(col(row, 'threshold')).value;
    return {
      line: row.line,
      id: col(row, 'id') || null,
      tStart: col(row, 't_start') || null,
      tEnd: col(row, 't_end') || null,
      type: col(row, 'type') || null,
      source: col(row, 'source') || null,
      parameter: col(row, 'parameter') || null,
      target: col(row, 'target') || null,
      actual,
      unit: col(row, 'unit') || null,
      threshold,
      currentFlowing: parseNumber(col(row, 'current_flowing')).value === 1,
      acknowledged: parseNumber(col(row, 'acknowledged')).value === 1,
      note: col(row, 'note') || null
    };
  });
  const byType = {};
  for (const r of rows) byType[r.type || '(kosong)'] = (byType[r.type || '(kosong)'] || 0) + 1;
  const open = rows.filter((r) => !r.tEnd).length;
  const inferredTrips = rows.filter((r) => r.type === 'BMS_TRIP' && r.source === 'inferred').length;
  const notes = [];
  if (inferredTrips) {
    notes.push(`${inferredTrips} event BMS_TRIP bersumber 'inferred' (disimpulkan V1 dari arus ≈ 0, bukan dibaca dari BMS); ` +
      'hasil forensik: semuanya positif palsu (bit alarm JK valid = 0).');
  }
  if (open) notes.push(`${open} event tidak pernah ditutup (t_end kosong) — pembukuan event V1 tidak andal.`);
  return { count: rows.length, byType, open, inferredTrips, rows, notes, header: csv.header };
}

module.exports = {
  BOILERPLATE_KEYS,
  FLUID_CODES,
  parseLegacyHeader,
  parseLegacyFileName,
  crossCheckFileName,
  legacyColumnMapping,
  summarizeLegacyColumns,
  parseLegacyEvents
};
