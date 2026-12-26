'use strict';

/**
 * Label dan format teks (Bahasa Indonesia) untuk event alarm.
 * Angka di pesan memakai koma desimal; nilai numerik di bidang event
 * (`actual`, `threshold`) tetap angka mentah tanpa pembulatan.
 */

const UNIT_TEXT = Object.freeze({ V: 'V', A: 'A', degC: '°C', bitmask: '' });

/** Parameter ambang → label, satuan, digit tampilan, kunci V1. */
const PARAM_INFO = Object.freeze({
  cell_ov: Object.freeze({ v1: 'ov', label: 'Tegangan sel lebih', unit: 'V', digits: 3 }),
  cell_uv: Object.freeze({ v1: 'uv', label: 'Tegangan sel kurang', unit: 'V', digits: 3 }),
  overcurrent: Object.freeze({ v1: 'oc', label: 'Arus lebih', unit: 'A', digits: 2 }),
  overtemperature: Object.freeze({ v1: 'ot', label: 'Suhu lebih', unit: 'degC', digits: 1 }),
  cell_imbalance: Object.freeze({ v1: null, label: 'Ketidakseimbangan tegangan sel', unit: 'V', digits: 3 })
});

/** Label V1 (status.parameters) dalam Bahasa Indonesia. */
const V1_LABEL = Object.freeze({
  ov: 'Tegangan sel lebih',
  uv: 'Tegangan sel kurang',
  oc: 'Arus lebih',
  ot: 'Suhu lebih'
});

function fmt(value, digits = 2) {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(digits).replace('.', ',');
}

function unitText(unit) {
  return Object.prototype.hasOwnProperty.call(UNIT_TEXT, unit) ? UNIT_TEXT[unit] : (unit || '');
}

function withUnit(value, unit, digits) {
  const u = unitText(unit);
  return u ? `${fmt(value, digits)} ${u}` : fmt(value, digits);
}

function targetLabel(target) {
  if (typeof target !== 'string') return 'tidak diketahui';
  let m = /^cell(\d+)$/.exec(target);
  if (m) return `sel ${m[1]}`;
  m = /^T(\d+)$/.exec(target);
  if (m) return `sensor suhu T${m[1]}`;
  switch (target) {
    case 'ina': return 'kanal INA226';
    case 'bms': return 'kanal JK BMS';
    case 'pack': return 'pack';
    case 'link': return 'tautan data';
    case 'db': return 'database';
    case 'system': return 'sistem';
    default: return target;
  }
}

/** Target V2 → format V1 lama ('sel3', 'sensor2'); lainnya apa adanya. */
function legacyTarget(target) {
  if (typeof target !== 'string') return target ?? null;
  let m = /^cell(\d+)$/.exec(target);
  if (m) return `sel${m[1]}`;
  m = /^T(\d+)$/.exec(target);
  if (m) return `sensor${m[1]}`;
  return target;
}

const SOURCE_LABEL = Object.freeze({ ina: 'INA226', bms: 'JK BMS', reference: 'referensi' });

function sourceLabel(src) {
  return SOURCE_LABEL[src] || (src == null ? 'tidak diketahui' : String(src));
}

module.exports = {
  PARAM_INFO,
  V1_LABEL,
  fmt,
  unitText,
  withUnit,
  targetLabel,
  legacyTarget,
  sourceLabel
};
