'use strict';

/**
 * Ekstraksi observasi alarm dari ProcessedSample (kontrak §3).
 *
 * Modul ini TIDAK mengubah nilai sensor; ia hanya memilih nilai yang sah
 * untuk dievaluasi dan mencatat alasan bila sebuah kanal tidak dapat
 * dievaluasi. Nilai yang tidak tersedia = null (bukan 0).
 *
 * Gerbang outlier saat diam (kontrak §4 "Temperatur"): sebuah kanal suhu
 * yang saat beban TIDAK aktif menyimpang ≥ temperature.plausibility.outlierDeltaC
 * dari median kanal lain (dengan ≥ minSensorsForOutlier kanal lain yang sah)
 * tidak dievaluasi untuk overtemperature dan dilaporkan sebagai temp_suspect.
 * Gerbang ini tidak lengket (keputusan lengket sepanjang sesi milik
 * processor, lihat §2a); fungsinya menahan OT palsu selama processor belum
 * menandai kanal tersebut `suspect` (processor butuh restOutlierSamples).
 */

const stats = require('../domain/statistics');
const jkBits = require('./jk-bits');

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function pick(obj, key) {
  return obj && typeof obj === 'object' ? obj[key] : undefined;
}

/** Waktu sampel (ms epoch) dari ProcessedSample; null bila tidak ada. */
function sampleTimeMs(processed) {
  const t = pick(pick(processed, 'time'), 'tMs');
  if (isNum(t)) return t;
  const legacy = pick(processed, 'tServerMs');
  return isNum(legacy) ? legacy : null;
}

function readCells(processed, cellCount) {
  const out = [];
  for (let i = 1; i <= cellCount; i++) out.push({ index: i, target: `cell${i}`, value: null });
  const cells = Array.isArray(pick(processed, 'cells')) ? processed.cells : [];
  cells.forEach((c, k) => {
    if (!c || typeof c !== 'object') return;
    const idx = Number.isInteger(c.index) ? c.index : k + 1;
    if (idx < 1 || idx > cellCount) return;
    const validFlag = c.voltageValid !== undefined ? c.voltageValid : c.valid;
    out[idx - 1].value = validFlag === true && isNum(c.voltage) ? c.voltage : null;
  });
  return out;
}

function readCurrents(processed) {
  const cur = pick(processed, 'current') || {};
  const ina = cur.inaCalibrated !== undefined ? cur.inaCalibrated : cur.inaRaw;
  let bms = cur.bmsCalibrated !== undefined ? cur.bmsCalibrated : cur.bmsRaw;
  if (bms === undefined) bms = pick(pick(processed, 'bms'), 'current');
  return { ina: isNum(ina) ? ina : null, bms: isNum(bms) ? bms : null };
}

function loadState(processed) {
  const s = pick(pick(processed, 'load'), 'state');
  return s === 'ACTIVE' || s === 'INACTIVE' ? s : 'UNKNOWN';
}

function configExcludedSet(cfg) {
  const list = pick(pick(cfg, 'temperature'), 'excludedChannels');
  const set = new Set();
  if (!Array.isArray(list)) return set;
  for (const item of list) {
    const m = /^T?(\d+)$/i.exec(String(item).trim());
    if (m) set.add(Number(m[1]));
  }
  return set;
}

/**
 * Kanal suhu: nilai, flag, dan kelayakan untuk OT.
 * @returns {{channels:Array, atRest:boolean, validCount:number, usableCount:number, channelCount:number}}
 */
function readThermal(processed, cfg, state) {
  const th = pick(processed, 'thermal');
  const cells = Array.isArray(pick(processed, 'cells')) ? processed.cells : [];
  const channelCount = Array.isArray(pick(th, 'values')) ? th.values.length : (cfg.battery?.cellCount || 6);
  const excludedCfg = configExcludedSet(cfg);
  const plaus = pick(pick(cfg, 'temperature'), 'plausibility') || {};
  const outlierDeltaC = isNum(plaus.outlierDeltaC) ? plaus.outlierDeltaC : null;
  const minOthers = Number.isInteger(plaus.minSensorsForOutlier) ? plaus.minSensorsForOutlier : 3;

  const channels = [];
  for (let i = 0; i < channelCount; i++) {
    const cell = cells.find((c) => c && c.index === i + 1) || cells[i] || null;
    let value;
    let valid;
    let suspect = false;
    let excluded = false;
    if (th && Array.isArray(th.values)) {
      value = isNum(th.values[i]) ? th.values[i] : null;
      valid = Array.isArray(th.valid) ? th.valid[i] === true && value !== null : value !== null;
      suspect = Array.isArray(th.suspect) ? th.suspect[i] === true : false;
      excluded = Array.isArray(th.excluded) ? th.excluded[i] === true : false;
    } else {
      value = cell && cell.temperatureValid === true && isNum(cell.temperature) ? cell.temperature : null;
      valid = value !== null;
    }
    if (excludedCfg.has(i + 1)) excluded = true;
    // Nilai mentah untuk pesan (kanal suspect/excluded tetap tersimpan mentah di cells[].temperature).
    const rawValue = value !== null ? value : (cell && isNum(cell.temperature) ? cell.temperature : null);
    channels.push({
      index: i + 1,
      target: `T${i + 1}`,
      value,
      rawValue,
      valid,
      suspect,
      excluded,
      outlier: null,      // diisi gerbang outlier saat diam
      eligible: false,
      reason: null        // alasan tidak layak OT: 'invalid'|'excluded'|'suspect'|'rest_outlier'
    });
  }

  const atRest = state === 'INACTIVE';
  const candidates = channels.filter((c) => c.valid && !c.suspect && !c.excluded);
  if (atRest && outlierDeltaC !== null) {
    for (const c of candidates) {
      const others = candidates.filter((o) => o !== c).map((o) => o.value);
      if (others.length < minOthers) continue;
      const med = stats.median(others);
      if (med !== null && Math.abs(c.value - med) >= outlierDeltaC) {
        c.outlier = { medianOthersC: med, deviationC: c.value - med, othersCount: others.length };
      }
    }
  }

  for (const c of channels) {
    if (c.excluded) c.reason = 'excluded';
    else if (!c.valid) c.reason = 'invalid';
    else if (c.suspect) c.reason = 'suspect';
    else if (c.outlier) c.reason = 'rest_outlier';
    else c.eligible = true;
  }

  return {
    channels,
    atRest,
    channelCount,
    validCount: channels.filter((c) => c.valid).length,
    usableCount: channels.filter((c) => c.valid && !c.excluded).length
  };
}

function readImbalance(processed, cellsRead) {
  const mv = pick(pick(processed, 'voltages'), 'cellDeltaMv');
  let value = null;
  if (isNum(mv)) value = mv / 1000;
  else {
    const legacy = pick(pick(processed, 'voltage'), 'delta');
    if (isNum(legacy)) value = legacy;
  }
  const validCells = cellsRead.filter((c) => c.value !== null).length;
  return { value, validCells, allCellsValid: validCells === cellsRead.length };
}

function readBmsAlarm(processed) {
  const bms = pick(processed, 'bms') || {};
  const valid = bms.alarmValid === true && jkBits.isAlarmWord(bms.alarmBits);
  return { valid, bits: valid ? bms.alarmBits >>> 0 : null, decoded: valid ? jkBits.decode(bms.alarmBits) : null };
}

function readComms(processed) {
  const comms = pick(processed, 'comms') || {};
  let can = comms.can;
  if (can !== 'OK' && can !== 'DISCONNECTED') {
    const flag = pick(processed, 'canConnected');
    can = flag === true ? 'OK' : flag === false ? 'DISCONNECTED' : 'UNKNOWN';
  }
  return {
    can,
    bms: comms.bms === 'OK' || comms.bms === 'NO_DATA' ? comms.bms : null,
    ina: comms.ina === 'OK' || comms.ina === 'INVALID' ? comms.ina : null
  };
}

/** Observasi lengkap untuk satu sampel. */
function observe(processed, cfg) {
  const cellCount = cfg.battery?.cellCount || 6;
  const cells = readCells(processed, cellCount);
  const state = loadState(processed);
  const valid = cells.filter((c) => c.value !== null);
  let cellMin = null;
  let cellMinTarget = null;
  for (const c of valid) {
    if (cellMin === null || c.value < cellMin) { cellMin = c.value; cellMinTarget = c.target; }
  }
  return {
    tMs: sampleTimeMs(processed),
    cells,
    cellMin,
    cellMinTarget,
    currents: readCurrents(processed),
    loadState: state,
    thermal: readThermal(processed, cfg, state),
    imbalance: readImbalance(processed, cells),
    bmsAlarm: readBmsAlarm(processed),
    comms: readComms(processed)
  };
}

module.exports = { observe, sampleTimeMs, isNum };
