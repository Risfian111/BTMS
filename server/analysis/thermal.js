'use strict';

/**
 * Kesehatan kanal suhu dan statistik termal untuk analisis.
 *
 * Nilai mentah temp_c1..c6 tidak pernah diubah. Untuk statistik
 * (Tmax, kenaikan, ΔT, laju) hanya dipakai nilai yang "layak":
 *   - di dalam validation.temperature [min,max]           (else tidak valid);
 *   - bit temp_valid_mask tersimpan = 1 (bila kolom ada);
 *   - bukan kanal dikecualikan operator (metadata sesi
 *     excludedTemperatureChannels atau config.temperature.excludedChannels);
 *   - bukan sampel suspect per-sampel: bit temp_suspect_mask tersimpan, atau
 *     loncatan > temperature.plausibility.maxStepCPerSample dari sampel
 *     sebelumnya (hanya sampel itu);
 *   - bukan kanal suspect lengket (sepanjang sesi), salah satu aturan:
 *       rest_outlier    : |T - median kanal lain| >= outlierDeltaC selama
 *                         >= restOutlierSamples sampel diam berturut-turut
 *                         (aturan kontrak §2a, butuh >= minSensorsForOutlier kanal);
 *       initial_outlier : sama, pada jendela awal sesi (initialWindowS) ketika
 *                         pack masih mendekati setimbang termal — dipakai untuk
 *                         data lama yang fase diamnya < restOutlierSamples;
 *       stuck_offset    : kanal hampir tidak berubah (rentang p5–p95 <=
 *                         stuckMaxRangeC) sementara median rentang kanal lain
 *                         >= stuckMinOthersRangeC, dan menyimpang >= outlierDeltaC
 *                         pada >= stuckMinFraction sampel (sensor macet, S05 T1);
 *       erratic         : loncatan > maxStepCPerSample pada >= erraticMinFraction
 *                         sampel valid (S03/S04 T1).
 * Parameter tambahan dibaca dari config.analysis.thermal bila ada; bila tidak,
 * dipakai nilai bawaan yang tercantum di thermalParams().
 */

const statistics = require('../domain/statistics');
const { RESTING } = require('./phases');

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

const CHANNELS = [1, 2, 3, 4, 5, 6];

function thermalParams(config = {}) {
  const pl = (config.temperature && config.temperature.plausibility) || {};
  const extra = (config.analysis && config.analysis.thermal) || {};
  const integ = config.integration || {};
  const levels = (config.alarms && config.alarms.levels && config.alarms.levels.overTemperature) || {};
  const pickNum = (v, d) => (isNum(v) ? v : d);
  const excludedCfg = (config.temperature && Array.isArray(config.temperature.excludedChannels))
    ? config.temperature.excludedChannels : [];
  return {
    outlierDeltaC: pickNum(pl.outlierDeltaC, 15),
    minSensors: Number.isInteger(pl.minSensorsForOutlier) ? pl.minSensorsForOutlier : 3,
    maxStepC: pickNum(pl.maxStepCPerSample, 5),
    restOutlierSamples: Number.isInteger(pl.restOutlierSamples) ? pl.restOutlierSamples : 5,
    initialWindowS: pickNum(extra.initialWindowS, 120),
    stuckMaxRangeC: pickNum(extra.stuckMaxRangeC, 3),
    stuckMinOthersRangeC: pickNum(extra.stuckMinOthersRangeC, 5),
    stuckMinFraction: pickNum(extra.stuckMinFraction, 0.8),
    erraticMinFraction: pickNum(extra.erraticMinFraction, 0.1),
    erraticMinSamples: Number.isInteger(extra.erraticMinSamples) ? extra.erraticMinSamples : 10,
    rateWindowS: pickNum(extra.rateWindowS, 60),
    maxGapMs: pickNum(integ.maxGapMs, 5000),
    warningC: pickNum(levels.warning, null),
    alarmC: pickNum(levels.alarm, null),
    excludedConfig: excludedCfg.map(Number).filter((x) => Number.isInteger(x) && x >= 1 && x <= 6)
  };
}

function bit(mask, idx) {
  return Number.isInteger(mask) ? ((mask >> (idx - 1)) & 1) === 1 : null;
}

const REASON_LABEL = {
  excluded_operator: 'dikecualikan operator',
  excluded_config: 'dikecualikan konfigurasi',
  rest_outlier: 'outlier saat diam (|T − median kanal lain| ≥ ambang)',
  initial_outlier: 'outlier pada awal sesi (pack mendekati setimbang termal)',
  stuck_offset: 'sensor macet: tidak merespons beban dan menyimpang dari kanal lain',
  erratic: 'loncatan nilai berulang (sensor tidak stabil)',
  no_data: 'tidak ada data valid'
};

/**
 * Kemiringan regresi linier bergeser (jendela waktu) dalam °C/menit.
 * @returns {{maxRate:number|null, tMs:number|null, n:number}}
 */
function maxWindowedRate(t, y, windowS, maxGapMs) {
  const pts = [];
  for (let k = 0; k < t.length; k++) if (isNum(y[k])) pts.push([t[k], y[k]]);
  if (pts.length < 3) return { maxRate: null, tMs: null, n: pts.length };
  const t0 = pts[0][0];
  let best = null;
  let bestT = null;
  let j = 0;
  let sx = 0; let sy = 0; let sxx = 0; let sxy = 0; let m = 0;
  const add = (p, s) => {
    const x = (p[0] - t0) / 1000;
    sx += s * x; sy += s * p[1]; sxx += s * x * x; sxy += s * x * p[1]; m += s;
  };
  const minPts = 5;
  for (let k = 0; k < pts.length; k++) {
    if (k > 0 && pts[k][0] - pts[k - 1][0] > maxGapMs) {
      // Jangan menghitung laju melintasi celah data.
      sx = sy = sxx = sxy = 0; m = 0; j = k;
    }
    add(pts[k], 1);
    while (pts[k][0] - pts[j][0] > windowS * 1000) {
      add(pts[j], -1);
      j++;
    }
    const span = (pts[k][0] - pts[j][0]) / 1000;
    if (m >= minPts && span >= windowS * 0.5) {
      const den = m * sxx - sx * sx;
      if (den > 0) {
        const slope = (m * sxy - sx * sy) / den; // °C/s
        const perMin = slope * 60;
        if (best === null || perMin > best) { best = perMin; bestT = pts[k][0]; }
      }
    }
  }
  return { maxRate: best, tMs: bestT, n: pts.length };
}

/**
 * @param {object} ds       dataset (cols.temps[0..5], cols.tempValidMask, cols.tempSuspectMask, t, elapsedS)
 * @param {object} phases   hasil computePhases
 * @param {object} config
 * @param {object} session  sesi ternormalisasi
 */
function analyzeThermal(ds, phases, config, session) {
  const p = thermalParams(config);
  const n = ds.n;
  const raw = CHANNELS.map((ch) => {
    const arr = ds.cols.temps[ch - 1];
    const out = new Array(n);
    for (let k = 0; k < n; k++) {
      const vm = bit(ds.cols.tempValidMask[k], ch);
      out[k] = isNum(arr[k]) && vm !== false ? arr[k] : null;
    }
    return out;
  });
  const storedSuspect = CHANNELS.map((ch) => {
    const out = new Array(n);
    for (let k = 0; k < n; k++) out[k] = bit(ds.cols.tempSuspectMask[k], ch) === true;
    return out;
  });

  const operatorExcluded = new Set((session && session.excludedTemperatureChannels) || []);
  const configExcluded = new Set(p.excludedConfig);

  // Laju per sampel (hanya sampel itu).
  const rateSuspect = CHANNELS.map(() => new Array(n).fill(false));
  const rateViolations = new Array(6).fill(0);
  const validCount = new Array(6).fill(0);
  for (let c = 0; c < 6; c++) {
    let prev = null;
    for (let k = 0; k < n; k++) {
      const v = raw[c][k];
      if (!isNum(v)) continue;
      validCount[c]++;
      if (prev !== null && ds.t[k] - ds.t[prev] <= p.maxGapMs && Math.abs(v - raw[c][prev]) > p.maxStepC) {
        rateSuspect[c][k] = true;
        rateViolations[c]++;
      }
      prev = k;
    }
  }

  // Deviasi terhadap median kanal lain.
  const dev = CHANNELS.map(() => new Array(n).fill(null));
  for (let k = 0; k < n; k++) {
    for (let c = 0; c < 6; c++) {
      const v = raw[c][k];
      if (!isNum(v) || operatorExcluded.has(c + 1) || configExcluded.has(c + 1)) continue;
      const others = [];
      for (let o = 0; o < 6; o++) {
        if (o === c || operatorExcluded.has(o + 1) || configExcluded.has(o + 1)) continue;
        const ov = raw[o][k];
        if (isNum(ov) && !rateSuspect[o][k] && !storedSuspect[o][k]) others.push(ov);
      }
      if (others.length + 1 >= p.minSensors && others.length >= 1) {
        dev[c][k] = v - statistics.median(others);
      }
    }
  }

  const tFirst = n ? ds.t[0] : null;
  const channelInfo = [];
  const sticky = new Array(6).fill(false);
  const ranges = raw.map((arr) => {
    const v = arr.filter(isNum);
    return v.length >= 10 ? statistics.percentile(v, 95) - statistics.percentile(v, 5) : null;
  });

  for (let c = 0; c < 6; c++) {
    const ch = c + 1;
    const reasons = [];
    const evidence = {};
    if (operatorExcluded.has(ch)) reasons.push('excluded_operator');
    if (configExcluded.has(ch)) reasons.push('excluded_config');
    if (validCount[c] === 0) reasons.push('no_data');

    // rest_outlier & initial_outlier
    let runRest = 0; let maxRunRest = 0;
    let runInit = 0; let maxRunInit = 0;
    let devN = 0; let devBig = 0;
    for (let k = 0; k < n; k++) {
      const d = dev[c][k];
      const isRest = RESTING.has(phases.phase[k]) && phases.atRest[k];
      const inInit = tFirst !== null && (ds.t[k] - tFirst) <= p.initialWindowS * 1000;
      if (isNum(d)) {
        devN++;
        const big = Math.abs(d) >= p.outlierDeltaC;
        if (big) devBig++;
        if (isRest) { runRest = big ? runRest + 1 : 0; maxRunRest = Math.max(maxRunRest, runRest); } else runRest = 0;
        if (inInit) { runInit = big ? runInit + 1 : 0; maxRunInit = Math.max(maxRunInit, runInit); }
      } else if (!isRest) {
        runRest = 0;
      }
    }
    evidence.maxConsecutiveRestOutlier = maxRunRest;
    evidence.maxConsecutiveInitialOutlier = maxRunInit;
    evidence.deviationFraction = devN ? devBig / devN : null;
    evidence.deviationSamples = devN;
    evidence.rangeP5P95C = ranges[c];
    const otherRanges = ranges.filter((r, o) => o !== c && isNum(r) && !operatorExcluded.has(o + 1) && !configExcluded.has(o + 1));
    evidence.othersMedianRangeC = otherRanges.length ? statistics.median(otherRanges) : null;
    evidence.rateViolations = rateViolations[c];
    evidence.validSamples = validCount[c];
    const devVals = dev[c].filter(isNum);
    evidence.medianDeviationC = devVals.length ? statistics.median(devVals) : null;

    if (maxRunRest >= p.restOutlierSamples) reasons.push('rest_outlier');
    if (maxRunInit >= p.restOutlierSamples && !reasons.includes('rest_outlier')) reasons.push('initial_outlier');
    if (devN >= p.erraticMinSamples && evidence.deviationFraction >= p.stuckMinFraction &&
        isNum(ranges[c]) && ranges[c] <= p.stuckMaxRangeC &&
        isNum(evidence.othersMedianRangeC) && evidence.othersMedianRangeC >= p.stuckMinOthersRangeC) {
      reasons.push('stuck_offset');
    }
    if (validCount[c] >= p.erraticMinSamples && rateViolations[c] / validCount[c] >= p.erraticMinFraction) {
      reasons.push('erratic');
    }

    let status = 'ok';
    if (reasons.includes('no_data')) status = 'no_data';
    else if (reasons.includes('excluded_operator') || reasons.includes('excluded_config')) status = 'excluded';
    else if (reasons.length) status = 'suspect';
    sticky[c] = status !== 'ok';
    channelInfo.push({
      channel: ch,
      label: `T${ch}`,
      status,
      reasons,
      reasonLabels: reasons.map((r) => REASON_LABEL[r] || r),
      evidence,
      perSampleSuspect: rateSuspect[c].filter(Boolean).length + storedSuspect[c].filter(Boolean).length
    });
  }

  // Nilai layak per sampel.
  const usable = CHANNELS.map((ch) => {
    const c = ch - 1;
    const out = new Array(n);
    for (let k = 0; k < n; k++) {
      out[k] = !sticky[c] && isNum(raw[c][k]) && !rateSuspect[c][k] && !storedSuspect[c][k] ? raw[c][k] : null;
    }
    return out;
  });

  const perSample = { max: new Array(n), maxChannel: new Array(n), min: new Array(n), minChannel: new Array(n),
    avg: new Array(n), delta: new Array(n), count: new Array(n) };
  for (let k = 0; k < n; k++) {
    let mx = null; let mxc = null; let mn = null; let mnc = null; let s = 0; let cnt = 0;
    for (let c = 0; c < 6; c++) {
      const v = usable[c][k];
      if (!isNum(v)) continue;
      cnt++; s += v;
      if (mx === null || v > mx) { mx = v; mxc = c + 1; }
      if (mn === null || v < mn) { mn = v; mnc = c + 1; }
    }
    perSample.max[k] = mx; perSample.maxChannel[k] = mxc;
    perSample.min[k] = mn; perSample.minChannel[k] = mnc;
    perSample.avg[k] = cnt ? s / cnt : null;
    perSample.delta[k] = cnt >= 2 ? mx - mn : null;
    perSample.count[k] = cnt;
  }

  // Statistik per kanal (nilai layak) dan laju.
  const perChannel = CHANNELS.map((ch) => {
    const c = ch - 1;
    const vals = usable[c];
    let first = null; let last = null; let mxi = null; let mni = null; let cnt = 0;
    for (let k = 0; k < n; k++) {
      if (!isNum(vals[k])) continue;
      cnt++;
      if (first === null) first = k;
      last = k;
      if (mxi === null || vals[k] > vals[mxi]) mxi = k;
      if (mni === null || vals[k] < vals[mni]) mni = k;
    }
    const rate = maxWindowedRate(ds.t, vals, p.rateWindowS, p.maxGapMs);
    // Statistik mentah kanal suspect (informasi, tidak dipakai di Tmax).
    let rawInfo = null;
    if (sticky[c] && validCount[c]) {
      const rv = raw[c].filter(isNum);
      rawInfo = { first: raw[c].find(isNum), last: [...raw[c]].reverse().find(isNum),
        min: statistics.min(rv), max: statistics.max(rv), n: rv.length };
    }
    return {
      channel: ch,
      n: cnt,
      startIdx: first, endIdx: last, maxIdx: mxi, minIdx: mni,
      start: first !== null ? vals[first] : null,
      end: last !== null ? vals[last] : null,
      max: mxi !== null ? vals[mxi] : null,
      min: mni !== null ? vals[mni] : null,
      riseToMax: first !== null ? vals[mxi] - vals[first] : null,
      riseToEnd: first !== null ? vals[last] - vals[first] : null,
      maxRateCPerMin: rate.maxRate,
      maxRateTMs: rate.tMs,
      raw: rawInfo
    };
  });

  // Ambang suhu (hanya kanal layak).
  const reach = (thr) => {
    if (!isNum(thr)) return null;
    for (let k = 0; k < n; k++) if (isNum(perSample.max[k]) && perSample.max[k] >= thr) return k;
    return -1;
  };

  return {
    params: p,
    channels: channelInfo,
    perChannel,
    raw,
    usable,
    rateSuspect,
    perSample,
    warningIdx: reach(p.warningC),
    alarmIdx: reach(p.alarmC),
    suspectChannels: channelInfo.filter((c) => c.status === 'suspect').map((c) => c.channel),
    excludedChannels: channelInfo.filter((c) => c.status === 'excluded').map((c) => c.channel)
  };
}

module.exports = { thermalParams, analyzeThermal, maxWindowedRate, REASON_LABEL };
