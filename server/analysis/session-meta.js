'use strict';

/**
 * Normalisasi metadata sesi untuk analisis.
 *
 * getSession() dari storage mengembalikan baris test_sessions (snake_case,
 * kolom JSON berupa teks) dan/atau objek camelCase. Modul ini menerima
 * keduanya, mengurai kolom *_json, dan TIDAK mengarang nilai: field yang
 * tidak diketahui tetap null. Setpoint arus lama (c_rate/current_setpoint_a)
 * hanya disimpan sebagai informasi warisan, tidak pernah dipakai sebagai
 * parameter beban (0,4C tidak sama dengan 2 wirewound).
 */

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function parseJson(v) {
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    try {
      return JSON.parse(s);
    } catch (_) {
      return null;
    }
  }
  return v !== null && typeof v === 'object' ? v : null;
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  }
  return null;
}

function toNumber(v) {
  if (isNum(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function toMs(v) {
  if (isNum(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    const p = Date.parse(v);
    return Number.isFinite(p) ? p : null;
  }
  if (v instanceof Date && Number.isFinite(v.getTime())) return v.getTime();
  return null;
}

const FLUID_ALIASES = {
  NONE: 'NONE', TANPA: 'NONE', 'TANPA FLUIDA': 'NONE', '-': 'NONE', KOSONG: 'NONE',
  MET: 'MET', METANOL: 'MET', METHANOL: 'MET',
  ASE: 'ASE', ASETON: 'ASE', ACETONE: 'ASE'
};

const FLUID_LABEL = { NONE: 'Tanpa fluida', MET: 'Metanol', ASE: 'Aseton' };

function normalizeFluid(v) {
  if (v === null || v === undefined) return null;
  const key = String(v).trim().toUpperCase();
  if (!key) return null;
  return FLUID_ALIASES[key] || key;
}

function normalizeRepetition(v) {
  if (v === null || v === undefined || v === '') return { value: null, label: null };
  if (isNum(v)) return { value: v, label: `R${v}` };
  const s = String(v).trim();
  const m = /^R?\s*(\d+)$/i.exec(s);
  if (m) return { value: Number(m[1]), label: `R${Number(m[1])}` };
  return { value: null, label: s };
}

/** Kanal suhu dikecualikan operator: terima [1,4], ['T1','T4'], '1,4'. */
function normalizeChannelList(v) {
  let list = v;
  if (typeof list === 'string') {
    const parsed = parseJson(list);
    list = Array.isArray(parsed) ? parsed : list.split(/[,;\s]+/);
  }
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const item of list) {
    const m = /^T?\s*(\d)$/i.exec(String(item).trim());
    if (m) {
      const idx = Number(m[1]);
      if (idx >= 1 && idx <= 6) out.add(idx);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function normalizeOrigin(raw, meta) {
  const o = pick(raw, ['origin']) || pick(meta, ['origin']);
  if (o) return String(o);
  const sim = pick(raw, ['simulated']);
  if (sim === 1 || sim === true || sim === '1') return 'simulated';
  if (sim === 0 || sim === false || sim === '0') return 'live';
  return null;
}

/**
 * @param {object|null} raw  baris/objek sesi dari storage
 * @returns {object|null}
 */
function normalizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const meta = parseJson(raw.metadata_json) || parseJson(raw.metadata) || {};
  const legacy = parseJson(raw.legacy_metadata_json) || parseJson(raw.legacyMetadata) || null;
  const get = (snake, camel) => {
    const v = pick(raw, [snake, camel]);
    return v !== null ? v : pick(meta, [camel, snake]);
  };

  const wirewoundRaw = toNumber(get('wirewound_count', 'wirewoundCount'));
  const wirewoundCount = Number.isInteger(wirewoundRaw) && wirewoundRaw >= 1 ? wirewoundRaw : null;
  const rep = normalizeRepetition(get('repetition', 'repetition'));
  const measured = parseJson(raw.resistor_measured_json);
  const resistorMeasuredOhm = measured !== null ? measured : pick(meta, ['resistorMeasuredOhm']);
  const fluid = normalizeFluid(get('working_fluid', 'workingFluid'));
  const startedMs = toMs(pick(raw, ['started_at', 'startedAt', 'started_ms', 'startedMs']));
  const stoppedMs = toMs(pick(raw, ['stopped_at', 'stoppedAt', 'stopped_ms', 'stoppedMs']));
  const id = pick(raw, ['session_id', 'id', 'sessionId']);

  const excluded = normalizeChannelList(
    pick(meta, ['excludedTemperatureChannels']) ?? pick(raw, ['excluded_temperature_channels', 'excludedTemperatureChannels']) ?? []
  );

  return {
    id: id !== null ? String(id) : null,
    startedMs,
    stoppedMs,
    status: pick(raw, ['status']) || null,
    origin: normalizeOrigin(raw, meta),
    testType: get('test_type', 'testType'),
    operator: get('operator', 'operator'),
    notes: get('notes', 'notes'),
    wirewoundCount,
    resistorNominalOhm: toNumber(get('resistor_nominal_ohm', 'resistorNominalOhm')),
    resistorMeasuredOhm: resistorMeasuredOhm ?? null,
    measuredEquivalentOhm: toNumber(pick(meta, ['measuredEquivalentOhm']) ?? pick(raw, ['measured_equivalent_ohm', 'measuredEquivalentOhm'])),
    equivalentOhmStored: toNumber(get('equivalent_resistance_ohm', 'equivalentOhm')),
    equivalentBasisStored: get('equivalent_basis', 'equivalentBasis'),
    loadProfile: get('load_profile', 'loadProfile'),
    effectiveCapacityAh: toNumber(get('effective_capacity_ah', 'effectiveCapacityAh')),
    nominalCapacityAh: toNumber(get('nominal_capacity_ah', 'nominalCapacityAh')),
    initialVoltageV: toNumber(get('initial_voltage_v', 'initialVoltageV')),
    initialSocPct: toNumber(get('initial_soc_pct', 'initialSocPct')),
    initialSocMethod: get('initial_soc_method', 'initialSocMethod'),
    currentSourcePrimary: get('current_source_primary', 'currentSourcePrimary'),
    samplingIntervalMs: toNumber(get('sampling_interval_ms', 'samplingIntervalMs')),
    cellSpacingMm: toNumber(get('cell_spacing_mm', 'cellSpacingMm')),
    workingFluid: fluid,
    workingFluidLabel: fluid ? (FLUID_LABEL[fluid] || fluid) : null,
    repetition: rep.value,
    repetitionLabel: rep.label,
    excludedTemperatureChannels: excluded,
    processingVersion: pick(raw, ['processing_version', 'processingVersion']),
    fileName: pick(raw, ['file_name', 'fileName']),
    importId: pick(raw, ['import_id', 'importId']),
    qualityStatus: pick(raw, ['quality_status', 'qualityStatus']),
    calibration: parseJson(raw.calibration_json) || pick(raw, ['calibration']) || null,
    legacy: {
      cRate: pick(raw, ['c_rate']) ?? (legacy && pick(legacy, ['c_rate', 'cRate'])),
      currentSetpointA: toNumber(pick(raw, ['current_setpoint_a']) ?? (legacy && pick(legacy, ['current_setpoint_a', 'currentSetpointA']))),
      targetDurationMin: toNumber(pick(raw, ['target_duration_min']) ?? (legacy && pick(legacy, ['target_duration_min', 'targetDurationMin']))),
      metadata: legacy
    }
  };
}

/** Label pendek sesi untuk legenda: "S05 · 2WW · ASE · 19 mm · R1". */
function sessionLabel(s) {
  if (!s) return '';
  const parts = [s.id || '?'];
  parts.push(s.wirewoundCount ? `${s.wirewoundCount}WW` : 'WW?');
  if (s.workingFluid) parts.push(s.workingFluid);
  if (isNum(s.cellSpacingMm)) parts.push(`${s.cellSpacingMm} mm`);
  if (s.repetitionLabel) parts.push(s.repetitionLabel);
  if (s.origin === 'simulated') parts.push('SIMULASI');
  if (s.status === 'reprocessed') parts.push('REPROCESSED');
  return parts.join(' · ');
}

module.exports = {
  parseJson,
  toNumber,
  toMs,
  normalizeFluid,
  normalizeRepetition,
  normalizeChannelList,
  normalizeSession,
  sessionLabel,
  FLUID_LABEL
};
