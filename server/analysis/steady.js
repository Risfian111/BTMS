'use strict';

/**
 * Jendela stabil (steady window) untuk perbandingan INA226 vs JK BMS.
 *
 * Arus JK BMS tertinggal 1–3 sampel dari INA dan terkuantisasi ±75 mA
 * (forensik S04/S05). Perbandingan sampel-per-sampel di sekitar perubahan
 * beban menghasilkan rasio palsu 0,82–2,00. Karena itu statistik rasio,
 * selisih, dan resistansi semu hanya memakai sampel yang:
 *   - berada pada fase ACTIVE_DISCHARGE;
 *   - tidak berada dalam ±excludeAroundStepSamples sampel dari titik ubah
 *     (|ΔI| >= maxStepA pada kanal INA atau BMS, pergantian fase, atau celah
 *     waktu > integration.maxGapMs);
 *   - termasuk run bersambung sepanjang >= minSamples sampel.
 * Parameter: config.analysis.steadyWindow.
 */

const { PHASES } = require('./phases');

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function steadyParams(config = {}) {
  const sw = (config.analysis && config.analysis.steadyWindow) || {};
  const integ = config.integration || {};
  return {
    minSamples: Number.isInteger(sw.minSamples) && sw.minSamples > 0 ? sw.minSamples : 5,
    maxStepA: isNum(sw.maxStepA) && sw.maxStepA > 0 ? sw.maxStepA : 0.2,
    excludeAround: Number.isInteger(sw.excludeAroundStepSamples) && sw.excludeAroundStepSamples >= 0
      ? sw.excludeAroundStepSamples : 3,
    maxGapMs: isNum(integ.maxGapMs) ? integ.maxGapMs : 5000
  };
}

/**
 * @param {object} ds      dataset (cols.iInaCal/iInaRaw/iBmsCal/iBmsRaw, t)
 * @param {object} phases  hasil computePhases
 * @param {object} config
 * @returns {{ mask:boolean[], changePoints:number[], runs:{startIdx:number,endIdx:number,n:number}[], params:object, count:number }}
 */
function computeSteady(ds, phases, config) {
  const p = steadyParams(config);
  const n = ds.n;
  const c = ds.cols;
  const ina = new Array(n);
  const bms = new Array(n);
  for (let k = 0; k < n; k++) {
    ina[k] = isNum(c.iInaCal[k]) ? c.iInaCal[k] : (isNum(c.iInaRaw[k]) ? c.iInaRaw[k] : null);
    bms[k] = isNum(c.iBmsCal[k]) ? c.iBmsCal[k] : (isNum(c.iBmsRaw[k]) ? c.iBmsRaw[k] : null);
  }

  const change = new Array(n).fill(false);
  let lastIna = null;
  let lastBms = null;
  for (let k = 1; k < n; k++) {
    if (phases.phase[k] !== phases.phase[k - 1]) change[k] = true;
    if (ds.t[k] - ds.t[k - 1] > p.maxGapMs) change[k] = true;
    if (isNum(ina[k])) {
      if (lastIna !== null && Math.abs(ina[k] - ina[lastIna]) >= p.maxStepA) change[k] = true;
      lastIna = k;
    }
    if (isNum(bms[k])) {
      if (lastBms !== null && Math.abs(bms[k] - bms[lastBms]) >= p.maxStepA) change[k] = true;
      lastBms = k;
    }
  }
  const changePoints = [];
  for (let k = 0; k < n; k++) if (change[k]) changePoints.push(k);

  const excluded = new Array(n).fill(false);
  for (const cp of changePoints) {
    const lo = Math.max(0, cp - p.excludeAround);
    const hi = Math.min(n - 1, cp + p.excludeAround);
    for (let k = lo; k <= hi; k++) excluded[k] = true;
  }

  const mask = new Array(n).fill(false);
  const runs = [];
  let start = null;
  const flush = (end) => {
    if (start === null) return;
    const len = end - start + 1;
    if (len >= p.minSamples) {
      for (let k = start; k <= end; k++) mask[k] = true;
      runs.push({ startIdx: start, endIdx: end, n: len });
    }
    start = null;
  };
  for (let k = 0; k < n; k++) {
    const candidate = phases.phase[k] === PHASES.ACTIVE_DISCHARGE && !excluded[k] && isNum(ina[k]);
    if (candidate) {
      if (start === null) start = k;
    } else {
      flush(k - 1);
    }
  }
  flush(n - 1);

  return { mask, changePoints, runs, params: p, count: mask.filter(Boolean).length, ina, bms };
}

module.exports = { steadyParams, computeSteady };
