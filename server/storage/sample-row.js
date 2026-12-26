'use strict';

/**
 * Pemetaan sampel <-> baris database (kontrak V2_DESIGN.md §3, §6, §6a).
 *
 * Tulis:
 *   processedToRow(p)            ProcessedSample V2 -> kolom telemetry_samples
 *                                (kolom lama bersemantik V2 + kolom lebar V2)
 *                                + 6 baris cell_readings.
 *   legacyTelemetryToRow(t, st)  telemetri V1 (API lama recordTelemetry dan
 *                                migrasi v1) -> kolom lama saja.
 * Baca:
 *   buildSampleRowSelect(opts)   SQL SampleRow: nama kolom DB (snake_case).
 *                                Baris V1 (t_ms NULL) diisi dari cell_readings,
 *                                current_ina_raw = pack_current lama, energi
 *                                NULL + flag legacy_energy_not_integrated.
 *   downsampleMinMax(...)        perampingan yang mempertahankan ekstrem & celah.
 *
 * Aturan: nilai tidak tersedia = null (bukan 0), tidak ada Date.now() untuk
 * waktu sampel, tidak ada rata-rata INA/BMS, arus teoritis tidak pernah
 * dipetakan ke arus terpilih.
 */

const { StorageError } = require('./errors');
const {
  num, int, bool01, str, firstDefined, toMs, maskFromBooleans, quoteIdent
} = require('./util');

const ORIGINS = Object.freeze(['live', 'simulated', 'imported']);
const DEVICE_SOURCES = Object.freeze(['mqtt', 'serial', 'simulator']);
const CELL_COUNT = 6;

/** Kolom telemetry_samples skema v2 (baseline, selain sample_id). */
const LEGACY_SAMPLE_COLUMNS = Object.freeze([
  'ts_ms', 'device_id', 'session_id', 'seq', 'uptime_ms',
  'pack_voltage', 'pack_current', 'pack_power', 'current_spread', 'soc_pct', 'ah_session', 'wh_session',
  'cell_v_min', 'cell_v_min_idx', 'cell_v_max', 'cell_v_max_idx', 'cell_v_delta',
  'temp_min', 'temp_min_idx', 'temp_max', 'temp_max_idx', 'temp_avg',
  'status', 'bms_tripped', 'alarm_bits', 'valid'
]);

/** Kolom lebar V2 (★ kontrak §6), urutan sama dengan migrations/003. */
const V2_SAMPLE_COLUMNS = Object.freeze([
  't_ms', 'received_ms', 'time_basis', 'sample_index', 'origin',
  'cell_v1', 'cell_v2', 'cell_v3', 'cell_v4', 'cell_v5', 'cell_v6',
  'temp_c1', 'temp_c2', 'temp_c3', 'temp_c4', 'temp_c5', 'temp_c6',
  'temp_valid_mask', 'temp_suspect_mask',
  'pack_voltage_ina', 'pack_voltage_bms', 'pack_voltage_selected', 'shunt_voltage_mv',
  'current_ina_raw', 'current_ina_cal', 'current_bms_raw', 'current_bms_cal', 'current_reference',
  'current_selected', 'current_source', 'current_theoretical', 'current_difference', 'deviation_theoretical',
  'actual_c_rate', 'power_w', 'power_theoretical_w', 'power_ina_reported_w',
  'ah_discharge', 'ah_charge', 'wh_discharge', 'wh_charge', 'ah_ina', 'ah_bms', 'wh_ina', 'wh_bms',
  'ah_charge_ina', 'ah_charge_bms',
  'soc_bms', 'soc_cc_selected', 'soc_cc_ina', 'soc_cc_bms', 'dod_pct',
  'load_state', 'phase', 'wirewound_count', 'equivalent_resistance_ohm',
  'data_quality', 'error_flags', 'cal_version_ina', 'cal_version_bms',
  'alarm_level', 'bms_trip', 'bms_trip_source', 'mqtt_status', 'can_status', 'ina_valid', 'bms_valid',
  'current_fallback', 'flags_json'
]);

const ALL_SAMPLE_COLUMNS = Object.freeze([...LEGACY_SAMPLE_COLUMNS, ...V2_SAMPLE_COLUMNS]);

// -----------------------------------------------------------------------------
// Helper pemetaan
// -----------------------------------------------------------------------------

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const textOrNull = (v) => (v == null || v === '' ? null : String(v));

/** Level alarm V2 -> kolom status lama (CHECK NORMAL/WARNING/ALARM/BMS_TRIP). */
function legacyStatusOf(level) {
  if (level === 'NORMAL' || level === 'WARNING' || level === 'ALARM') return level;
  if (level === 'TRIP' || level === 'BMS_TRIP') return 'BMS_TRIP';
  return null;
}

/** bms_trip V2 -> kolom bms_tripped lama (0/1), null bila tidak diketahui. */
function legacyTrippedOf(bmsTrip) {
  if (bmsTrip === 'NONE') return 0;
  if (bmsTrip === 'SUSPECTED' || bmsTrip === 'CONFIRMED') return 1;
  return null;
}

function statusFlag(value, okValue, badValue) {
  if (value === okValue) return 1;
  if (value === badValue) return 0;
  return null;
}

/** Nama perangkat (kolom wajib). Label pengganti bila payload tanpa device_id. */
function deviceIdOf(t) {
  if (t.deviceId != null && t.deviceId !== '') return String(t.deviceId);
  if (t.source === 'simulator') return 'simulator';
  return t.source ? `${t.source}-unknown` : 'unknown';
}

function deviceSourceOf(source) {
  return DEVICE_SOURCES.includes(source) ? source : 'unknown';
}

/** origin sampel: eksplisit, atau dari sumber (simulator -> simulated). */
function originOf(p) {
  if (p.origin != null) {
    if (!ORIGINS.includes(p.origin)) {
      throw new StorageError('INVALID_SAMPLE', `origin sampel tidak dikenal: ${String(p.origin)}`);
    }
    return p.origin;
  }
  if (p.source === 'simulator' || p.simulated === true) return 'simulated';
  if (p.source === 'import') return 'imported';
  return 'live';
}

function flagsOf(p) {
  const list = [];
  const quality = p.quality && typeof p.quality === 'object' ? p.quality : null;
  for (const f of Array.isArray(quality?.flags) ? quality.flags : []) {
    if (typeof f === 'string' && f && !list.includes(f)) list.push(f);
  }
  for (const w of Array.isArray(p.warnings) ? p.warnings : []) {
    const code = typeof w === 'string' ? w : w?.code;
    if (typeof code === 'string' && code && !list.includes(code)) list.push(code);
  }
  const known = quality != null || Array.isArray(p.warnings);
  return {
    error_flags: list.length ? list.join(';') : null,
    flags_json: known ? JSON.stringify(list) : null
  };
}

function cellsByIndex(cells) {
  const map = new Map();
  for (const c of Array.isArray(cells) ? cells : []) {
    if (c && Number.isInteger(c.index) && c.index >= 1 && c.index <= 32) map.set(c.index, c);
  }
  return map;
}

function cellReadingsOf(cells) {
  const out = [];
  for (const [index, c] of cellsByIndex(cells)) {
    out.push({
      cell_index: index,
      voltage: num(c.voltage),
      voltage_valid: bool01(c.voltageValid),
      temperature: num(c.temperature),
      temperature_valid: bool01(c.temperatureValid),
      bms_voltage: num(c.bmsVoltage)
    });
  }
  out.sort((a, b) => a.cell_index - b.cell_index);
  return out;
}

// -----------------------------------------------------------------------------
// ProcessedSample V2 -> baris
// -----------------------------------------------------------------------------

/**
 * @param {object} p  ProcessedSample (kontrak §3)
 * @returns {{ row:object, cells:object[], deviceId:string, deviceSource:string, origin:string,
 *             sessionId:(string|null), tMs:number }}
 */
function processedToRow(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    throw new StorageError('INVALID_SAMPLE', 'Sampel kosong atau bukan objek');
  }
  const time = obj(p.time);
  const receivedMs = toMs(firstDefined(time.receivedMs, p.receivedMs));
  let tMs = toMs(firstDefined(time.tMs, p.tServerMs));
  let basis = str(time.basis);
  if (receivedMs == null && tMs == null) {
    throw new StorageError('INVALID_SAMPLE',
      'Sampel tanpa waktu (time.receivedMs/time.tMs) ditolak; storage tidak mengarang waktu');
  }
  if (tMs == null) {
    tMs = receivedMs;
    basis = 'server';
  }
  const origin = originOf(p);

  const pack = obj(p.pack);
  const voltage = obj(p.voltage);
  const temp = obj(p.temp);
  const voltages = obj(p.voltages);
  const current = p.current && typeof p.current === 'object' ? p.current : {};
  const load = obj(p.load);
  const power = obj(p.power);
  const energy = obj(p.energy);
  const eSel = obj(energy.selected);
  const eIna = obj(energy.ina);
  const eBms = obj(energy.bms);
  const soc = obj(p.soc);
  const thermal = obj(p.thermal);
  const alarms = obj(p.alarms);
  const comms = obj(p.comms);
  const quality = obj(p.quality);
  const bms = obj(p.bms);
  const calVer = obj(current.calibrationVersion);
  const status = obj(p.status);

  const cells = cellsByIndex(p.cells);
  const cellCol = (i, key) => num(cells.get(i)?.[key]);
  const flags = flagsOf(p);
  const level = firstDefined(alarms.level, status.level, status.overall);
  const bmsTrip = firstDefined(alarms.bmsTrip, status.bmsTrip);
  const cellDeltaMv = num(voltages.cellDeltaMv);
  const deltaV = voltage.delta !== undefined ? num(voltage.delta) : (cellDeltaMv == null ? null : cellDeltaMv / 1000);
  const tempValidMask = Array.isArray(thermal.valid)
    ? maskFromBooleans(thermal.valid)
    : maskFromBooleans(Array.from({ length: CELL_COUNT }, (_, k) => cells.get(k + 1)?.temperatureValid));

  const row = {
    // --- kolom lama (semantik V2, kontrak §6) ---
    ts_ms: receivedMs ?? tMs,
    device_id: deviceIdOf(p),
    session_id: p.sessionId == null || p.sessionId === '' ? null : String(p.sessionId),
    seq: int(p.seq),
    uptime_ms: int(firstDefined(p.tArduino, p.uptimeMs)),
    pack_voltage: num(firstDefined(voltages.packSelected, pack.voltage)),
    pack_current: num(firstDefined(current.selected, pack.current)),
    pack_power: num(firstDefined(power.selectedW, pack.power)),
    current_spread: num(pack.currentSpread),
    soc_pct: num(firstDefined(soc.estimatedPct, pack.socIndicative)),
    ah_session: num(firstDefined(eSel.ahDischarge, pack.ahSession)),
    wh_session: num(firstDefined(eSel.whDischarge, pack.whSession)),
    cell_v_min: num(firstDefined(voltage.min, voltages.cellMin)),
    cell_v_min_idx: int(firstDefined(voltage.minCell, voltages.minCell)),
    cell_v_max: num(firstDefined(voltage.max, voltages.cellMax)),
    cell_v_max_idx: int(firstDefined(voltage.maxCell, voltages.maxCell)),
    cell_v_delta: deltaV,
    temp_min: num(firstDefined(temp.min, thermal.min)),
    temp_min_idx: int(firstDefined(temp.minSensor, thermal.minSensor)),
    temp_max: num(firstDefined(temp.max, thermal.max)),
    temp_max_idx: int(firstDefined(temp.maxSensor, thermal.maxSensor)),
    temp_avg: num(firstDefined(temp.avg, thermal.avg)),
    status: legacyStatusOf(level),
    bms_tripped: bmsTrip !== undefined ? legacyTrippedOf(bmsTrip) : bool01(status.bmsTripped),
    alarm_bits: int(firstDefined(bms.alarmBits, p.alarmBits)),
    valid: quality.level != null ? (quality.level === 'BAD' ? 0 : 1) : bool01(pack.valid),

    // --- kolom lebar V2 ---
    t_ms: tMs,
    received_ms: receivedMs,
    time_basis: basis,
    sample_index: int(p.sampleIndex),
    origin,
    cell_v1: cellCol(1, 'voltage'), cell_v2: cellCol(2, 'voltage'), cell_v3: cellCol(3, 'voltage'),
    cell_v4: cellCol(4, 'voltage'), cell_v5: cellCol(5, 'voltage'), cell_v6: cellCol(6, 'voltage'),
    temp_c1: cellCol(1, 'temperature'), temp_c2: cellCol(2, 'temperature'), temp_c3: cellCol(3, 'temperature'),
    temp_c4: cellCol(4, 'temperature'), temp_c5: cellCol(5, 'temperature'), temp_c6: cellCol(6, 'temperature'),
    temp_valid_mask: tempValidMask,
    temp_suspect_mask: maskFromBooleans(thermal.suspect),
    pack_voltage_ina: num(voltages.packIna),
    pack_voltage_bms: num(voltages.packBms),
    pack_voltage_selected: num(voltages.packSelected),
    shunt_voltage_mv: num(firstDefined(current.shuntMv, pack.shuntVoltageMv)),
    current_ina_raw: num(current.inaRaw),
    current_ina_cal: num(current.inaCalibrated),
    current_bms_raw: num(current.bmsRaw),
    current_bms_cal: num(current.bmsCalibrated),
    current_reference: num(current.reference),
    current_selected: num(current.selected),
    current_source: str(current.source),
    current_theoretical: num(current.theoretical),
    current_difference: num(current.differenceInaBms),
    deviation_theoretical: num(current.deviationTheoreticalA),
    actual_c_rate: num(load.cRateActual),
    power_w: num(power.selectedW),
    power_theoretical_w: num(firstDefined(power.theoreticalW, load.theoreticalPowerW)),
    power_ina_reported_w: num(power.inaReportedW),
    ah_discharge: num(eSel.ahDischarge),
    ah_charge: num(eSel.ahCharge),
    wh_discharge: num(eSel.whDischarge),
    wh_charge: num(eSel.whCharge),
    ah_ina: num(eIna.ahDischarge),
    ah_bms: num(eBms.ahDischarge),
    wh_ina: num(eIna.whDischarge),
    wh_bms: num(eBms.whDischarge),
    ah_charge_ina: num(eIna.ahCharge),
    ah_charge_bms: num(eBms.ahCharge),
    soc_bms: num(soc.bmsPct),
    soc_cc_selected: num(soc.ccSelectedPct),
    soc_cc_ina: num(soc.ccInaPct),
    soc_cc_bms: num(soc.ccBmsPct),
    dod_pct: num(soc.dodPct),
    load_state: str(load.state),
    phase: str(p.phase),
    wirewound_count: int(load.wirewoundCount),
    equivalent_resistance_ohm: num(load.equivalentOhm),
    data_quality: str(quality.level),
    error_flags: flags.error_flags,
    cal_version_ina: textOrNull(calVer.ina),
    cal_version_bms: textOrNull(calVer.bms),
    alarm_level: str(alarms.level),
    bms_trip: str(bmsTrip),
    bms_trip_source: str(alarms.bmsTripSource),
    mqtt_status: str(comms.mqtt),
    can_status: str(comms.can),
    ina_valid: typeof pack.inaPackValid === 'boolean' ? bool01(pack.inaPackValid) : statusFlag(comms.ina, 'OK', 'INVALID'),
    bms_valid: comms.bms !== undefined ? statusFlag(comms.bms, 'OK', 'NO_DATA') : bool01(bms.online),
    current_fallback: bool01(current.fallbackActive),
    flags_json: flags.flags_json
  };

  return {
    row,
    cells: cellReadingsOf(p.cells),
    deviceId: row.device_id,
    deviceSource: deviceSourceOf(p.source),
    origin,
    sessionId: row.session_id,
    tMs
  };
}

// -----------------------------------------------------------------------------
// Telemetri V1 -> kolom lama (API recordTelemetry & migrasi v1)
// -----------------------------------------------------------------------------

/**
 * Pemetaan V1 lama dengan perbaikan: tanpa Date.now() palsu (sampel tanpa
 * waktu ditolak), bms_tripped/valid NULL bila tidak diketahui.
 */
function legacyTelemetryToRow(t, status = null) {
  if (!t || typeof t !== 'object') throw new StorageError('INVALID_SAMPLE', 'Telemetri V1 kosong');
  const tsMs = toMs(t.tServerMs);
  if (tsMs == null) {
    throw new StorageError('INVALID_SAMPLE', 'Telemetri V1 tanpa tServerMs ditolak; storage tidak mengarang waktu');
  }
  const pack = obj(t.pack);
  const v = obj(t.voltage);
  const temp = obj(t.temp);
  const st = status && typeof status === 'object' ? status : obj(t.status);
  const tripped = firstDefined(status?.bmsTripped, t.status?.bmsTripped);
  return {
    row: {
      ts_ms: tsMs,
      device_id: deviceIdOf(t),
      session_id: null,
      seq: int(t.seq),
      uptime_ms: int(t.tArduino),
      pack_voltage: num(pack.voltage),
      pack_current: num(pack.current),
      pack_power: num(pack.power),
      current_spread: num(pack.currentSpread),
      soc_pct: num(pack.socIndicative),
      ah_session: num(pack.ahSession),
      wh_session: num(pack.whSession),
      cell_v_min: num(v.min),
      cell_v_min_idx: int(v.minCell),
      cell_v_max: num(v.max),
      cell_v_max_idx: int(v.maxCell),
      cell_v_delta: num(v.delta),
      temp_min: num(temp.min),
      temp_min_idx: int(temp.minSensor),
      temp_max: num(temp.max),
      temp_max_idx: int(temp.maxSensor),
      temp_avg: num(temp.avg),
      status: legacyStatusOf(firstDefined(st.overall, status?.overall, t.status?.overall)),
      bms_tripped: bool01(tripped),
      alarm_bits: int(t.alarmBits),
      valid: bool01(pack.valid)
    },
    cells: cellReadingsOf(t.cells),
    deviceId: deviceIdOf(t),
    deviceSource: deviceSourceOf(t.source),
    origin: t.source === 'simulator' ? 'simulated' : 'live'
  };
}

// -----------------------------------------------------------------------------
// SampleRow (baca)
// -----------------------------------------------------------------------------

const LEGACY = 's.t_ms IS NULL';
const TIME_EXPR = 'COALESCE(s.t_ms, s.ts_ms)';
const ORIGIN_EXPR = "COALESCE(s.origin, CASE d.source WHEN 'simulator' THEN 'simulated' " +
  "WHEN 'mqtt' THEN 'live' WHEN 'serial' THEN 'live' END)";
const LEGACY_FLAG = 'legacy_energy_not_integrated';

function legacyMaskExpr() {
  const allNull = [1, 2, 3, 4, 5, 6].map((i) => `c${i}.temperature_valid IS NULL`).join(' AND ');
  const sum = [1, 2, 3, 4, 5, 6].map((i) => `COALESCE(c${i}.temperature_valid, 0) * ${1 << (i - 1)}`).join(' + ');
  return `CASE WHEN ${allNull} THEN NULL ELSE (${sum}) END`;
}

/** [nama, ekspresi SQL, butuh join sel?, butuh join devices?] */
const FIELD_DEFS = (() => {
  const defs = [
    ['sample_id', 's.sample_id'],
    ['ts_ms', 's.ts_ms'],
    ['t_ms', `CASE WHEN ${LEGACY} THEN s.ts_ms ELSE s.t_ms END`],
    ['received_ms', `CASE WHEN ${LEGACY} THEN s.ts_ms ELSE s.received_ms END`],
    ['time_basis', `CASE WHEN ${LEGACY} THEN 'server' ELSE s.time_basis END`],
    ['device_id', 's.device_id'],
    ['session_id', 's.session_id'],
    ['seq', 's.seq'],
    ['uptime_ms', 's.uptime_ms'],
    ['sample_index', 's.sample_index'],
    ['origin', ORIGIN_EXPR, false, true]
  ];
  for (let i = 1; i <= CELL_COUNT; i++) defs.push([`cell_v${i}`, `CASE WHEN ${LEGACY} THEN c${i}.voltage ELSE s.cell_v${i} END`, true]);
  for (let i = 1; i <= CELL_COUNT; i++) defs.push([`temp_c${i}`, `CASE WHEN ${LEGACY} THEN c${i}.temperature ELSE s.temp_c${i} END`, true]);
  defs.push(['temp_valid_mask', `CASE WHEN ${LEGACY} THEN ${legacyMaskExpr()} ELSE s.temp_valid_mask END`, true]);
  const direct = V2_SAMPLE_COLUMNS.filter((c) => !['t_ms', 'received_ms', 'time_basis', 'sample_index', 'origin',
    'temp_valid_mask', 'error_flags', 'flags_json', 'current_ina_raw'].includes(c) && !/^cell_v\d$|^temp_c\d$/.test(c));
  defs.push(['current_ina_raw', `CASE WHEN ${LEGACY} THEN s.pack_current ELSE s.current_ina_raw END`]);
  for (const c of direct) defs.push([c, `s.${c}`]);
  defs.push(['error_flags', `CASE WHEN ${LEGACY} THEN '${LEGACY_FLAG}' ELSE s.error_flags END`]);
  defs.push(['flags_json', `CASE WHEN ${LEGACY} THEN '["${LEGACY_FLAG}"]' ELSE s.flags_json END`]);
  for (const c of LEGACY_SAMPLE_COLUMNS) {
    if (['ts_ms', 'device_id', 'session_id', 'seq', 'uptime_ms'].includes(c)) continue;
    defs.push([c, `s.${c}`]);
  }
  return defs.map(([name, expr, cells = false, device = false]) => ({ name, expr, cells, device }));
})();

const SAMPLE_ROW_COLUMNS = Object.freeze(FIELD_DEFS.map((f) => f.name));
const FIELD_BY_NAME = new Map(FIELD_DEFS.map((f) => [f.name, f]));
const REQUIRED_FIELDS = ['sample_id', 't_ms'];

/**
 * SELECT ... FROM ... untuk SampleRow. WHERE/ORDER ditambahkan pemanggil.
 * @param {{ columns?:string[], includeRaw?:boolean }} opts
 */
function buildSampleRowSelect({ columns = null, includeRaw = false } = {}) {
  let fields;
  if (columns == null) {
    fields = FIELD_DEFS;
  } else {
    if (!Array.isArray(columns)) throw new StorageError('INVALID_COLUMN', 'columns harus berupa array nama kolom');
    const names = [...REQUIRED_FIELDS];
    for (const c of columns) {
      if (c === 'raw_payload') { includeRaw = true; continue; }
      if (!FIELD_BY_NAME.has(c)) throw new StorageError('INVALID_COLUMN', `Kolom SampleRow tidak dikenal: ${String(c)}`);
      if (!names.includes(c)) names.push(c);
    }
    fields = names.map((n) => FIELD_BY_NAME.get(n));
  }
  const needCells = fields.some((f) => f.cells);
  const needDevice = fields.some((f) => f.device);
  const select = fields.map((f) => `${f.expr} AS ${quoteIdent(f.name)}`);
  if (includeRaw) select.push('r.payload AS raw_payload');
  const joins = [];
  if (needDevice) joins.push('LEFT JOIN devices d ON d.device_id = s.device_id');
  if (needCells) {
    for (let i = 1; i <= CELL_COUNT; i++) {
      joins.push(`LEFT JOIN cell_readings c${i} ON c${i}.sample_id = s.sample_id AND c${i}.cell_index = ${i}`);
    }
  }
  if (includeRaw) joins.push('LEFT JOIN raw_frames r ON r.sample_id = s.sample_id');
  return {
    sql: `SELECT ${select.join(', ')} FROM telemetry_samples s ${joins.join(' ')}`,
    needDevice,
    fields: fields.map((f) => f.name).concat(includeRaw ? ['raw_payload'] : [])
  };
}

/** Klausa origin untuk filter (bekerja untuk baris V1 lewat devices.source). */
function originWhere(origin) {
  if (!ORIGINS.includes(origin)) throw new StorageError('INVALID_ARGUMENT', `origin tidak dikenal: ${String(origin)}`);
  const sources = origin === 'simulated' ? ["'simulator'"] : origin === 'live' ? ["'mqtt'", "'serial'"] : [];
  const legacy = sources.length
    ? ` OR (s.origin IS NULL AND s.device_id IN (SELECT device_id FROM devices WHERE source IN (${sources.join(', ')})))`
    : '';
  return { sql: `(s.origin = ?${legacy})`, args: [origin] };
}

// -----------------------------------------------------------------------------
// Downsampling min-max per bucket waktu
// -----------------------------------------------------------------------------

const DEFAULT_RANK = Object.freeze([
  ['current_selected', 'current_ina_raw'],
  ['pack_voltage_selected', 'pack_voltage']
]);

function rankValue(row, group) {
  for (const c of group) {
    const v = row[c];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

/**
 * Pemilih baris berbasis bucket waktu. Setiap bucket menyimpan baris ASLI
 * (tanpa rata-rata/interpolasi): min & max tiap grup kolom peringkat, dan
 * baris pertama yang seluruh nilai peringkatnya null (penanda celah).
 * Bucket kosong (tidak ada sampel) tetap kosong -> celah waktu terjaga.
 * Baris pertama & terakhir deret selalu disertakan.
 */
class MinMaxDownsampler {
  constructor({ maxPoints, tFirst, tLast, rank = DEFAULT_RANK }) {
    this.groups = rank.map((g) => (Array.isArray(g) ? g : [g]));
    const perBucket = this.groups.length * 2 + 1;
    this.bucketCount = Math.max(1, Math.floor((maxPoints - 2) / perBucket));
    this.tFirst = tFirst;
    this.span = Math.max(1, tLast - tFirst + 1);
    this.buckets = new Map();
    this.first = null;
    this.last = null;
  }

  push(row) {
    if (!this.first) this.first = row;
    this.last = row;
    const t = row.t_ms;
    const k = Math.min(this.bucketCount - 1, Math.max(0, Math.floor(((t - this.tFirst) / this.span) * this.bucketCount)));
    let b = this.buckets.get(k);
    if (!b) {
      b = { min: this.groups.map(() => null), max: this.groups.map(() => null), gap: null };
      this.buckets.set(k, b);
    }
    let anyValue = false;
    this.groups.forEach((g, gi) => {
      const v = rankValue(row, g);
      if (v == null) return;
      anyValue = true;
      if (!b.min[gi] || v < b.min[gi].v) b.min[gi] = { v, row };
      if (!b.max[gi] || v > b.max[gi].v) b.max[gi] = { v, row };
    });
    if (!anyValue && !b.gap) b.gap = row;
  }

  result() {
    const picked = new Map();
    const add = (row) => { if (row) picked.set(row.sample_id, row); };
    add(this.first);
    for (const b of this.buckets.values()) {
      b.min.forEach((m) => add(m?.row));
      b.max.forEach((m) => add(m?.row));
      add(b.gap);
    }
    add(this.last);
    return [...picked.values()].sort((a, b) => (a.t_ms - b.t_ms) || (a.sample_id - b.sample_id));
  }
}

function rankColumnsOf(rank) {
  const out = new Set();
  for (const g of rank) for (const c of Array.isArray(g) ? g : [g]) out.add(c);
  return [...out];
}

module.exports = {
  ORIGINS,
  CELL_COUNT,
  LEGACY_SAMPLE_COLUMNS,
  V2_SAMPLE_COLUMNS,
  ALL_SAMPLE_COLUMNS,
  SAMPLE_ROW_COLUMNS,
  LEGACY_FLAG,
  TIME_EXPR,
  ORIGIN_EXPR,
  DEFAULT_RANK,
  processedToRow,
  legacyTelemetryToRow,
  legacyStatusOf,
  legacyTrippedOf,
  deviceIdOf,
  deviceSourceOf,
  buildSampleRowSelect,
  originWhere,
  MinMaxDownsampler,
  rankColumnsOf
};
