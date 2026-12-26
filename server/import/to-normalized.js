'use strict';

/**
 * Rekaman terpetakan -> NormalizedSample (kontrak V2_DESIGN.md §2).
 *
 *   origin        'imported' (atau 'simulated' bila file simulasi)
 *   source        'import'
 *   timeBasis     'file' (tMs dari kolom waktu file)
 *   receivedMs    kolom received_ms bila dipetakan, selain itu = tMs
 *                 (CSV V1: timestamp memang waktu terima server)
 *   raw           teks baris CSV asli (untuk audit)
 *   flags.*       flag validitas yang DINYATAKAN file; null bila file tidak
 *                 memuatnya (sama dengan adapter MQTT: boolOrNull)
 *   cellSumBms    kolom eksplisit, atau jumlah sel bila keenam sel valid
 *                 (sama dengan adapter MQTT)
 *
 * signCorrection ('none'|'invert_ina'|'invert_bms'|'invert_both') hanya
 * diterapkan bila diminta EKSPLISIT; setiap sampel yang terkena mencatat
 * warning 'sign_correction_applied'. invert_ina membalik seluruh besaran
 * berarah dari INA226 (arus, tegangan shunt, daya firmware).
 */

const { CELL_COUNT } = require('./formats');

const SIGN_CORRECTIONS = Object.freeze(['none', 'invert_ina', 'invert_bms', 'invert_both']);

class ImportError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
    this.details = details;
  }
}

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const orNull = (x) => (x === undefined ? null : x);
const negate = (x) => (isNum(x) ? (x === 0 ? 0 : -x) : x);
const round6 = (x) => Math.round(x * 1e6) / 1e6;

function validateSignCorrection(mode) {
  const m = mode === undefined || mode === null || mode === '' ? 'none' : mode;
  if (!SIGN_CORRECTIONS.includes(m)) {
    throw new ImportError('invalid_sign_correction',
      `signCorrection "${mode}" tidak dikenal; pilihan: ${SIGN_CORRECTIONS.join(', ')}.`);
  }
  return m;
}

function signCorrectionMessage(mode) {
  switch (mode) {
    case 'invert_ina': return 'Tanda arus INA226 (beserta tegangan shunt dan daya firmware) dibalik atas permintaan eksplisit (signCorrection=invert_ina).';
    case 'invert_bms': return 'Tanda arus JK BMS dibalik atas permintaan eksplisit (signCorrection=invert_bms).';
    case 'invert_both': return 'Tanda arus INA226 (beserta shunt dan daya firmware) dan JK BMS dibalik atas permintaan eksplisit (signCorrection=invert_both).';
    default: return null;
  }
}

/**
 * Bangun satu NormalizedSample dari rekaman terpetakan.
 * @param {object} rec   rekaman dari mapping.mapRecords (tMs wajib angka)
 * @param {object} ctx   { formatId, origin, cellVoltageSource, deviceId, signCorrection,
 *                         mappedTargets:Set, seqInfo:{ gap, outOfOrder, warnings } }
 */
function toNormalizedSample(rec, ctx) {
  const v = rec.values;
  const mapped = ctx.mappedTargets;
  const warnings = [...rec.warnings, ...(ctx.seqInfo ? ctx.seqInfo.warnings : [])];

  const cells = [];
  const temperatures = [];
  for (let i = 1; i <= CELL_COUNT; i++) {
    const cv = orNull(v[`cells[${i}].voltage`]);
    cells.push({ index: i, voltage: cv, valid: cv !== null });
    const tv = orNull(v[`temperatures[${i}].value`]);
    temperatures.push({ index: i, value: tv, valid: tv !== null });
  }

  let voltageIna = orNull(v['pack.voltageIna']);
  let cellSumBms = orNull(v['pack.cellSumBms']);
  if (cellSumBms === null && cells.every((c) => c.valid)) {
    cellSumBms = round6(cells.reduce((s, c) => s + c.voltage, 0));
  }
  let shuntMv = orNull(v['pack.shuntMv']);
  let powerInaReportedW = orNull(v['pack.powerInaReportedW']);
  // Daya firmware = round(V_bus × I): tidak bermakna bila V/I INA yang dipetakan tidak sah.
  if (powerInaReportedW !== null &&
      ((mapped.has('pack.voltageIna') && voltageIna === null) || (mapped.has('current.inaRaw') && v['current.inaRaw'] == null))) {
    powerInaReportedW = null;
  }
  let inaRaw = orNull(v['current.inaRaw']);
  let bmsRaw = orNull(v['current.bmsRaw']);
  const reference = orNull(v['current.reference']);

  const mode = ctx.signCorrection || 'none';
  if (mode !== 'none') {
    const before = [inaRaw, shuntMv, powerInaReportedW, bmsRaw];
    if (mode === 'invert_ina' || mode === 'invert_both') {
      inaRaw = negate(inaRaw);
      shuntMv = negate(shuntMv);
      powerInaReportedW = negate(powerInaReportedW);
    }
    if (mode === 'invert_bms' || mode === 'invert_both') bmsRaw = negate(bmsRaw);
    const changed = [inaRaw, shuntMv, powerInaReportedW, bmsRaw].some((x, k) => isNum(x) && x !== 0 && x !== before[k]);
    if (changed) warnings.push({ code: 'sign_correction_applied', message: signCorrectionMessage(mode) });
  }

  const alarmBits = orNull(v['bms.alarmBits']);
  const alarmFlag = orNull(v['flags.alarmValid']);
  const ntcMask = isNum(v['flags.ntcMask']) ? v['flags.ntcMask'] : null;

  const sample = {
    v: 2,
    origin: ctx.origin,
    source: 'import',
    deviceId: orNull(v.deviceId) !== null ? v.deviceId : (ctx.deviceId || null),
    sourceProtocol: `csv:${ctx.formatId}`,
    seq: orNull(v.seq),
    uptimeMs: orNull(v.uptimeMs),
    receivedMs: isNum(v.receivedMs) ? v.receivedMs : rec.tMs,
    tMs: rec.tMs,
    timeBasis: 'file',
    deviceRebooted: false,
    bootId: null,
    canConnected: orNull(v.canConnected),
    cells,
    cellVoltageSource: ctx.cellVoltageSource,
    temperatures,
    pack: { voltageIna, cellSumBms, shuntMv, powerInaReportedW },
    current: { inaRaw, bmsRaw, reference },
    bms: {
      alarmBits: alarmFlag === true && alarmBits !== null ? alarmBits : null,
      alarmValid: alarmFlag === true && alarmBits !== null,
      socPct: orNull(v['bms.socPct']),
      currentValid: bmsRaw !== null
    },
    flags: {
      inaPackValid: orNull(v['flags.inaPackValid']),
      inaShuntValid: orNull(v['flags.inaShuntValid']),
      cellVoltageValid: orNull(v['flags.cellVoltageValid']),
      bmsCurrentValid: orNull(v['flags.bmsCurrentValid']),
      alarmValid: alarmFlag,
      ntcMask,
      outOfOrder: ctx.seqInfo ? ctx.seqInfo.outOfOrder : false,
      seqGap: ctx.seqInfo ? ctx.seqInfo.gap : null
    },
    raw: rec.raw,
    warnings
  };
  return sample;
}

/**
 * Konversi seluruh rekaman (urutan file dipertahankan).
 * Baris tanpa waktu valid tidak menjadi sampel dan dicatat di `skipped`.
 *
 * @param {Array<object>} records
 * @param {object} ctx  { formatId, origin, cellVoltageSource, deviceId, signCorrection,
 *                        mappedTargets:Set, seqUint8:boolean, legacy:boolean }
 * @returns {{ samples:object[], lines:number[], skipped:Array<{line:number, reason:string, text:(string|null)}> }}
 */
function buildSamples(records, ctx) {
  const samples = [];
  const lines = [];
  const skipped = [];
  let prev = null;
  for (const rec of records) {
    if (!isNum(rec.tMs)) {
      skipped.push({ line: rec.line, reason: `time_${rec.timeStatus}`, text: rec.timeText === undefined ? null : rec.timeText });
      continue;
    }
    const seq = isNum(rec.values.seq) ? rec.values.seq : null;
    const info = { gap: null, outOfOrder: false, warnings: [] };
    if (prev) {
      if (rec.tMs <= prev.tMs) {
        info.outOfOrder = true;
        info.warnings.push({
          code: 'out_of_order',
          message: rec.tMs === prev.tMs
            ? `Waktu sama dengan baris ${prev.line}; tidak diintegrasikan.`
            : `Waktu mundur terhadap baris ${prev.line}; tidak diintegrasikan.`
        });
      }
      if (!info.outOfOrder && seq !== null && prev.seq !== null) {
        if (ctx.seqUint8) {
          const d = (seq - prev.seq + 256) % 256;
          if (d >= 128) {
            info.outOfOrder = true;
            info.warnings.push({ code: 'out_of_order', message: `seq mundur ${prev.seq} -> ${seq}; tidak diintegrasikan.` });
          } else if (d >= 1) {
            info.gap = d - 1;
          } else {
            info.gap = 0;
          }
        } else {
          const d = seq - prev.seq;
          info.gap = d >= 1 ? d - 1 : null;
        }
        if (info.gap) {
          info.warnings.push({
            code: 'seq_gap',
            message: ctx.legacy
              ? `${info.gap} nomor seq tidak ada di file sebelum seq ${seq} (CSV V1: baris dibuang throttle penulis atau paket hilang).`
              : `${info.gap} paket hilang sebelum seq ${seq}.`
          });
        }
      }
    }
    samples.push(toNormalizedSample(rec, { ...ctx, seqInfo: info }));
    lines.push(rec.line);
    if (!info.outOfOrder) prev = { tMs: rec.tMs, seq, line: rec.line };
  }
  return { samples, lines, skipped };
}

module.exports = {
  SIGN_CORRECTIONS,
  ImportError,
  validateSignCorrection,
  signCorrectionMessage,
  toNormalizedSample,
  buildSamples
};
