'use strict';

/**
 * Dataset analisis: SampleRow (§6a) -> kolom numerik terurut waktu + turunan
 * (fase, jendela stabil, kesehatan termal, arus/daya teoritis, R semu,
 * integrasi ulang Ah/Wh per kanal). Dipakai bersama oleh summary, compare,
 * dan grafik agar seluruh keluaran konsisten.
 *
 * Prinsip:
 * - null tetap null (tidak pernah 0); nilai di luar config.validation
 *   (sel, pack, suhu) dianggap tidak valid untuk analisis dan dihitung.
 * - Tidak ada rata-rata INA226 dan JK BMS. Arus teoritis hanya model.
 * - Integrasi ulang memakai domain/energy.integrateSeries (trapesium,
 *   config.integration.maxGapMs & deadbandA).
 */

const { integrateSeries } = require('../domain/energy');
const loadModel = require('../domain/load-model');
const { normalizeSession, parseJson, toMs } = require('./session-meta');
const { computePhases, detectLoadSteps, LOADED } = require('./phases');
const { computeSteady } = require('./steady');
const { analyzeThermal } = require('./thermal');

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function num(v) {
  if (isNum(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function intOrNull(v) {
  const n = num(v);
  return n !== null && Number.isInteger(n) ? n : null;
}

function inRange(v, range) {
  if (!isNum(v)) return null;
  if (!range) return v;
  if (isNum(range.min) && v < range.min) return undefined;
  if (isNum(range.max) && v > range.max) return undefined;
  return v;
}

/** Kanal arus untuk statistik & integrasi (label Bahasa Indonesia). */
const CURRENT_CHANNELS = Object.freeze([
  { id: 'ina_raw', col: 'iInaRaw', label: 'INA226 mentah', kind: 'measured' },
  { id: 'ina_cal', col: 'iInaCal', label: 'INA226 terkalibrasi', kind: 'measured' },
  { id: 'bms_raw', col: 'iBmsRaw', label: 'JK BMS mentah', kind: 'measured' },
  { id: 'bms_cal', col: 'iBmsCal', label: 'JK BMS terkalibrasi', kind: 'measured' },
  { id: 'selected', col: 'iSelected', label: 'Arus terpilih', kind: 'measured' },
  { id: 'reference', col: 'iRef', label: 'Alat ukur acuan', kind: 'reference' },
  { id: 'theoretical', col: 'iTheo', label: 'Teoritis (model, bukan pengukuran)', kind: 'model' }
]);

function lastNonNull(arr) {
  for (let k = arr.length - 1; k >= 0; k--) if (isNum(arr[k])) return arr[k];
  return null;
}

function parseFlags(row) {
  const out = [];
  if (typeof row.error_flags === 'string' && row.error_flags.trim()) {
    for (const f of row.error_flags.split(/[;,]/)) {
      const s = f.trim();
      if (s) out.push(s);
    }
  }
  const fj = parseJson(row.flags_json);
  if (Array.isArray(fj)) for (const f of fj) if (typeof f === 'string' && f && !out.includes(f)) out.push(f);
  return out;
}

/**
 * Interval jeda (pause..resume) dari session_events.
 * Jenis event belum seragam lintas modul, sehingga dikenali dari kata kunci.
 */
function pauseIntervals(sessionEvents) {
  const list = (sessionEvents || [])
    .map((e) => ({
      t: toMs(e.t_ms ?? e.tMs ?? e.ts_ms ?? e.time),
      kind: String(e.kind || e.type || '').toLowerCase(),
      data: parseJson(e.data_json) || parseJson(e.data) || {}
    }))
    .filter((e) => isNum(e.t))
    .sort((a, b) => a.t - b.t);
  const intervals = [];
  let open = null;
  for (const e of list) {
    const status = String(e.data.status || e.data.to || '').toLowerCase();
    const isPause = /pause/.test(e.kind) && !/resume/.test(e.kind) || (e.kind === 'status' && status === 'paused');
    const isResume = /resume/.test(e.kind) || (e.kind === 'status' && status === 'running' && open !== null);
    if (isPause && open === null) open = e.t;
    else if (isResume && open !== null) { intervals.push([open, e.t]); open = null; }
  }
  if (open !== null) intervals.push([open, Infinity]);
  return intervals;
}

/**
 * Bangun dataset dari baris sampel.
 * @param {object[]} rows          SampleRow[] (urutan bebas)
 * @param {object} rawSession      baris/objek sesi
 * @param {object} config          konfigurasi efektif
 * @param {object} [opts]          { sessionEvents: [] }
 */
function buildDataset(rows, rawSession, config, opts = {}) {
  const session = normalizeSession(rawSession) || { id: null, excludedTemperatureChannels: [], legacy: {} };
  const val = config.validation || {};
  const quality = {
    rowsIn: Array.isArray(rows) ? rows.length : 0,
    rowsWithoutTime: 0,
    duplicateTimestamps: 0,
    cellImplausible: 0,
    packInaImplausible: 0,
    packSelectedImplausible: 0,
    tempOutOfRange: [0, 0, 0, 0, 0, 0],
    flagCounts: {},
    dataQualityCounts: {},
    currentSourceCounts: {},
    calVersionIna: {},
    calVersionBms: {},
    originCounts: {},
    fallbackSamples: 0
  };

  const recs = [];
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const t = num(row.t_ms) ?? num(row.ts_ms) ?? toMs(row.timestamp);
    if (!isNum(t)) { quality.rowsWithoutTime++; continue; }
    recs.push({ t, row });
  }
  recs.sort((a, b) => a.t - b.t);
  const n = recs.length;

  const cols = {
    seq: new Array(n), uptimeMs: new Array(n), receivedMs: new Array(n), sampleIndex: new Array(n),
    packIna: new Array(n), packBms: new Array(n), packSelected: new Array(n), shuntMv: new Array(n),
    cells: [0, 1, 2, 3, 4, 5].map(() => new Array(n)),
    temps: [0, 1, 2, 3, 4, 5].map(() => new Array(n)),
    tempValidMask: new Array(n), tempSuspectMask: new Array(n),
    iInaRaw: new Array(n), iInaCal: new Array(n), iBmsRaw: new Array(n), iBmsCal: new Array(n),
    iRef: new Array(n), iSelected: new Array(n), iTheoStored: new Array(n), iTheo: new Array(n),
    powerStored: new Array(n), powerTheoStored: new Array(n), powerInaReported: new Array(n),
    socBms: new Array(n), socCcSelected: new Array(n), socCcIna: new Array(n), socCcBms: new Array(n), dodPct: new Array(n),
    ahDischarge: new Array(n), ahCharge: new Array(n), whDischarge: new Array(n), whCharge: new Array(n),
    ahIna: new Array(n), ahBms: new Array(n), whIna: new Array(n), whBms: new Array(n),
    ahChargeIna: new Array(n), ahChargeBms: new Array(n),
    phaseStored: new Array(n), loadState: new Array(n), currentSource: new Array(n),
    calVersionIna: new Array(n), calVersionBms: new Array(n), dataQuality: new Array(n), flags: new Array(n),
    origin: new Array(n), deviceId: new Array(n), alarmLevel: new Array(n)
  };
  const t = new Array(n);

  for (let k = 0; k < n; k++) {
    const { row } = recs[k];
    t[k] = recs[k].t;
    if (k > 0 && t[k] === t[k - 1]) quality.duplicateTimestamps++;
    cols.seq[k] = intOrNull(row.seq);
    cols.uptimeMs[k] = num(row.uptime_ms);
    cols.receivedMs[k] = num(row.received_ms) ?? num(row.ts_ms);
    cols.sampleIndex[k] = intOrNull(row.sample_index);

    const pIna = inRange(num(row.pack_voltage_ina), val.packVoltage);
    if (pIna === undefined) quality.packInaImplausible++;
    cols.packIna[k] = pIna === undefined ? null : pIna;
    const pSelRaw = num(row.pack_voltage_selected) ?? num(row.pack_voltage);
    const pSel = inRange(pSelRaw, val.packVoltage);
    if (pSel === undefined) quality.packSelectedImplausible++;
    cols.packSelected[k] = pSel === undefined ? null : pSel;
    const pBms = inRange(num(row.pack_voltage_bms), val.packVoltage);
    cols.packBms[k] = pBms === undefined ? null : pBms;
    cols.shuntMv[k] = num(row.shunt_voltage_mv);

    for (let c = 0; c < 6; c++) {
      const cv = inRange(num(row[`cell_v${c + 1}`]), val.cellVoltage);
      if (cv === undefined) quality.cellImplausible++;
      cols.cells[c][k] = cv === undefined ? null : cv;
      const tv = inRange(num(row[`temp_c${c + 1}`]), val.temperature);
      if (tv === undefined) quality.tempOutOfRange[c]++;
      cols.temps[c][k] = tv === undefined ? null : tv;
    }
    cols.tempValidMask[k] = intOrNull(row.temp_valid_mask);
    cols.tempSuspectMask[k] = intOrNull(row.temp_suspect_mask);

    cols.iInaRaw[k] = num(row.current_ina_raw);
    cols.iInaCal[k] = num(row.current_ina_cal);
    cols.iBmsRaw[k] = num(row.current_bms_raw);
    cols.iBmsCal[k] = num(row.current_bms_cal);
    cols.iRef[k] = num(row.current_reference);
    cols.iSelected[k] = num(row.current_selected);
    cols.iTheoStored[k] = num(row.current_theoretical);
    cols.powerStored[k] = num(row.power_w);
    cols.powerTheoStored[k] = num(row.power_theoretical_w);
    cols.powerInaReported[k] = num(row.power_ina_reported_w);
    cols.socBms[k] = num(row.soc_bms);
    cols.socCcSelected[k] = num(row.soc_cc_selected);
    cols.socCcIna[k] = num(row.soc_cc_ina);
    cols.socCcBms[k] = num(row.soc_cc_bms);
    cols.dodPct[k] = num(row.dod_pct);
    cols.ahDischarge[k] = num(row.ah_discharge);
    cols.ahCharge[k] = num(row.ah_charge);
    cols.whDischarge[k] = num(row.wh_discharge);
    cols.whCharge[k] = num(row.wh_charge);
    cols.ahIna[k] = num(row.ah_ina);
    cols.ahBms[k] = num(row.ah_bms);
    cols.whIna[k] = num(row.wh_ina);
    cols.whBms[k] = num(row.wh_bms);
    cols.ahChargeIna[k] = num(row.ah_charge_ina);
    cols.ahChargeBms[k] = num(row.ah_charge_bms);
    cols.phaseStored[k] = typeof row.phase === 'string' && row.phase ? row.phase : null;
    cols.loadState[k] = row.load_state || null;
    cols.currentSource[k] = row.current_source || null;
    cols.calVersionIna[k] = row.cal_version_ina ?? null;
    cols.calVersionBms[k] = row.cal_version_bms ?? null;
    cols.dataQuality[k] = row.data_quality || null;
    cols.origin[k] = row.origin || null;
    cols.deviceId[k] = row.device_id || null;
    cols.alarmLevel[k] = row.alarm_level || null;
    const flags = parseFlags(row);
    cols.flags[k] = flags;
    for (const f of flags) quality.flagCounts[f] = (quality.flagCounts[f] || 0) + 1;
    const bump = (obj, key) => { if (key !== null && key !== undefined) obj[key] = (obj[key] || 0) + 1; };
    bump(quality.dataQualityCounts, cols.dataQuality[k]);
    bump(quality.currentSourceCounts, cols.currentSource[k]);
    bump(quality.calVersionIna, cols.calVersionIna[k]);
    bump(quality.calVersionBms, cols.calVersionBms[k]);
    bump(quality.originCounts, cols.origin[k]);
    if (row.current_fallback === 1 || row.current_fallback === true) quality.fallbackSamples++;
  }

  // Waktu relatif.
  let t0 = n ? t[0] : null;
  let elapsedBasis = 'first_sample';
  if (n && isNum(session.startedMs) && session.startedMs <= t[0] + 1000 && t[0] - session.startedMs < 24 * 3600 * 1000) {
    t0 = session.startedMs;
    elapsedBasis = 'session_start';
  }
  const elapsedS = t.map((x) => (x - t0) / 1000);

  // Turunan tegangan.
  const cellSum = new Array(n);
  const cellSumSource = new Array(n);
  const cellMin = new Array(n); const cellMax = new Array(n); const cellMinIdx = new Array(n); const cellMaxIdx = new Array(n);
  const cellDeltaMv = new Array(n);
  const loadVoltage = new Array(n);
  const energyVoltage = new Array(n);
  for (let k = 0; k < n; k++) {
    let all = true; let s = 0; let mn = null; let mx = null; let mni = null; let mxi = null;
    for (let c = 0; c < 6; c++) {
      const v = cols.cells[c][k];
      if (!isNum(v)) { all = false; continue; }
      s += v;
      if (mn === null || v < mn) { mn = v; mni = c + 1; }
      if (mx === null || v > mx) { mx = v; mxi = c + 1; }
    }
    if (isNum(cols.packBms[k])) { cellSum[k] = cols.packBms[k]; cellSumSource[k] = 'bms_total'; }
    else if (all) { cellSum[k] = s; cellSumSource[k] = 'sum_cells'; }
    else { cellSum[k] = null; cellSumSource[k] = null; }
    cellMin[k] = all ? mn : null; cellMinIdx[k] = all ? mni : null;
    cellMax[k] = all ? mx : null; cellMaxIdx[k] = all ? mxi : null;
    cellDeltaMv[k] = all ? (mx - mn) * 1000 : null;
    loadVoltage[k] = isNum(cols.packIna[k]) ? cols.packIna[k] : cols.packSelected[k];
    energyVoltage[k] = isNum(cols.packSelected[k]) ? cols.packSelected[k]
      : (isNum(cols.packIna[k]) ? cols.packIna[k] : cellSum[k]);
  }

  const ds = {
    session,
    n,
    t,
    t0,
    elapsedS,
    elapsedBasis,
    cols,
    quality,
    derived: { cellSum, cellSumSource, cellMin, cellMax, cellMinIdx, cellMaxIdx, cellDeltaMv, loadVoltage, energyVoltage }
  };

  // Fase, jendela stabil, termal.
  const phases = computePhases(ds, config);
  ds.phases = phases;
  const steady = computeSteady(ds, phases, config);
  ds.steady = steady;
  ds.thermal = analyzeThermal(ds, phases, config, session);

  // Model beban.
  const rNominal = isNum(session.resistorNominalOhm) ? session.resistorNominalOhm
    : (config.load && isNum(config.load.resistorNominalOhm) ? config.load.resistorNominalOhm : null);
  const rNominalSource = isNum(session.resistorNominalOhm) ? 'session' : (rNominal !== null ? 'config_default' : null);
  let equivalent = null;
  let equivalentError = null;
  if (session.wirewoundCount && rNominal !== null) {
    try {
      equivalent = loadModel.equivalentResistance({
        count: session.wirewoundCount,
        nominalOhm: rNominal,
        measuredOhm: session.resistorMeasuredOhm,
        measuredEquivalentOhm: session.measuredEquivalentOhm
      });
    } catch (err) {
      equivalentError = err.message;
    }
  }
  const capacityAh = isNum(session.effectiveCapacityAh) ? session.effectiveCapacityAh
    : (config.battery && isNum(config.battery.effectiveCapacityAh) ? config.battery.effectiveCapacityAh : null);
  ds.load = {
    wirewoundCount: session.wirewoundCount,
    resistorNominalOhm: rNominal,
    resistorNominalSource: rNominalSource,
    equivalent,
    equivalentError,
    capacityAh,
    capacitySource: isNum(session.effectiveCapacityAh) ? 'session' : 'config_default',
    voltageBasis: loadModel.VOLTAGE_BASIS.PACK_TERMINAL,
    voltageBasisNote: loadModel.VOLTAGE_BASIS_NOTE.pack_terminal
  };

  // Arus & daya teoritis: tersimpan bila ada; bila tidak, dihitung dari model
  // hanya bila jumlah wirewound sesi diketahui (tidak pernah ditebak).
  const storedTheoAny = cols.iTheoStored.some(isNum);
  let theoSource = 'none';
  const powerTheo = new Array(n).fill(null);
  if (storedTheoAny) {
    theoSource = 'stored';
    for (let k = 0; k < n; k++) {
      cols.iTheo[k] = cols.iTheoStored[k];
      powerTheo[k] = isNum(cols.powerTheoStored[k]) ? cols.powerTheoStored[k]
        : (isNum(cols.iTheoStored[k]) && isNum(loadVoltage[k]) ? cols.iTheoStored[k] * loadVoltage[k] : null);
    }
  } else if (equivalent) {
    theoSource = 'computed';
    for (let k = 0; k < n; k++) {
      if (LOADED.has(phases.phase[k])) {
        const th = loadModel.theoreticalAt(loadVoltage[k], equivalent.equivalentOhm);
        cols.iTheo[k] = th.currentA === null ? null : -th.currentA;
        powerTheo[k] = th.powerW === null ? null : -th.powerW;
      } else {
        cols.iTheo[k] = null;
      }
    }
  } else {
    for (let k = 0; k < n; k++) cols.iTheo[k] = null;
  }
  ds.load.theoreticalSource = theoSource;

  // Daya terpilih: tersimpan, atau V_terpilih x I_terpilih.
  const power = new Array(n);
  let powerSource = 'none';
  const storedPowerAny = cols.powerStored.some(isNum);
  for (let k = 0; k < n; k++) {
    if (storedPowerAny) power[k] = cols.powerStored[k];
    else power[k] = isNum(cols.iSelected[k]) && isNum(energyVoltage[k]) ? cols.iSelected[k] * energyVoltage[k] : null;
  }
  if (storedPowerAny) powerSource = 'stored';
  else if (power.some(isNum)) powerSource = 'computed_v_x_i';

  // Resistansi semu & deviasi teoritis per sampel (hanya fase berbeban).
  const minI = config.current && isNum(config.current.comparisonMinCurrentA) ? config.current.comparisonMinCurrentA : 1;
  const inaBest = new Array(n); const bmsBest = new Array(n);
  const rIna = new Array(n); const rBms = new Array(n);
  const devPctIna = new Array(n); const devPctBms = new Array(n); const devPctSel = new Array(n);
  const devAIna = new Array(n); const devABms = new Array(n); const devASel = new Array(n);
  for (let k = 0; k < n; k++) {
    inaBest[k] = isNum(cols.iInaCal[k]) ? cols.iInaCal[k] : cols.iInaRaw[k];
    bmsBest[k] = isNum(cols.iBmsCal[k]) ? cols.iBmsCal[k] : cols.iBmsRaw[k];
    const loaded = LOADED.has(phases.phase[k]);
    rIna[k] = loaded ? loadModel.apparentResistance(loadVoltage[k], inaBest[k], minI) : null;
    rBms[k] = loaded ? loadModel.apparentResistance(loadVoltage[k], bmsBest[k], minI) : null;
    const th = cols.iTheo[k];
    const di = loaded ? loadModel.deviation(inaBest[k], th) : { absolute: null, percent: null };
    const db = loaded ? loadModel.deviation(bmsBest[k], th) : { absolute: null, percent: null };
    const dsel = loaded ? loadModel.deviation(cols.iSelected[k], th) : { absolute: null, percent: null };
    devPctIna[k] = di.percent; devAIna[k] = di.absolute;
    devPctBms[k] = db.percent; devABms[k] = db.absolute;
    devPctSel[k] = dsel.percent; devASel[k] = dsel.absolute;
  }
  Object.assign(ds.derived, {
    power, powerSource, powerTheo, inaBest, bmsBest, rIna, rBms,
    devPctIna, devPctBms, devPctSel, devAIna, devABms, devASel, minComparisonCurrentA: minI
  });

  // Langkah beban (R semu konstan per langkah).
  ds.loadSteps = detectLoadSteps(ds, phases, { steadyMask: steady.mask, resistorNominalOhm: rNominal });

  // Integrasi ulang Ah/Wh per kanal.
  const integ = config.integration || {};
  const maxGapMs = isNum(integ.maxGapMs) ? integ.maxGapMs : 5000;
  const deadbandA = isNum(integ.deadbandA) ? integ.deadbandA : 0.1;
  const pauses = pauseIntervals(opts.sessionEvents);
  const breaks = new Array(n).fill(null);
  if (pauses.length) {
    for (let k = 1; k < n; k++) {
      for (const [p0, p1] of pauses) {
        if (p0 >= t[k - 1] && p0 < t[k]) breaks[k] = 'excluded';
        else if (p0 < t[k - 1] && t[k] > p0 && t[k - 1] < p1) breaks[k] = 'excluded';
      }
    }
  }
  const energy = {};
  for (const ch of CURRENT_CHANNELS) {
    const cur = cols[ch.col];
    const any = cur.some(isNum);
    if (!any) {
      energy[ch.id] = { id: ch.id, label: ch.label, kind: ch.kind, available: false };
      continue;
    }
    const samples = new Array(n);
    for (let k = 0; k < n; k++) samples[k] = { t: t[k], i: cur[k], v: energyVoltage[k], break: breaks[k] || undefined };
    const { result, cumulative } = integrateSeries(samples, { maxGapMs, deadbandA, label: ch.id });
    energy[ch.id] = {
      id: ch.id,
      label: ch.label,
      kind: ch.kind,
      available: true,
      result,
      cumAh: cumulative.map((c) => c.ahDischarge),
      cumWh: cumulative.map((c) => c.whDischarge),
      cumAhCharge: cumulative.map((c) => c.ahCharge)
    };
  }
  ds.energy = energy;
  ds.energyParams = { maxGapMs, deadbandA, pauseIntervals: pauses.length, voltage: 'pack_voltage_selected ?? pack_voltage_ina ?? jumlah sel' };

  ds.stored = {
    ahDischarge: lastNonNull(cols.ahDischarge), whDischarge: lastNonNull(cols.whDischarge),
    ahCharge: lastNonNull(cols.ahCharge), whCharge: lastNonNull(cols.whCharge),
    ahIna: lastNonNull(cols.ahIna), ahBms: lastNonNull(cols.ahBms),
    whIna: lastNonNull(cols.whIna), whBms: lastNonNull(cols.whBms),
    ahChargeIna: lastNonNull(cols.ahChargeIna), ahChargeBms: lastNonNull(cols.ahChargeBms)
  };
  return ds;
}

module.exports = { buildDataset, CURRENT_CHANNELS, pauseIntervals, lastNonNull };
