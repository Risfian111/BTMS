'use strict';

/**
 * Pemeriksaan kualitas file impor -> laporan terstruktur.
 *
 * Seluruh pemeriksaan bersifat MELAPORKAN: tidak ada nilai sensor yang
 * diubah agar "cocok". Keputusan (koreksi tanda, kanal suhu dikecualikan,
 * jumlah wirewound) hanya diberikan sebagai SARAN yang wajib dikonfirmasi
 * operator.
 */

const stats = require('../domain/statistics');
const { integrateSeries } = require('../domain/energy');
const { CELL_COUNT } = require('./formats');
const { TARGETS, MEASUREMENT_TARGETS } = require('./mapping');
const { parseNumber, fmtNum } = require('./values');

/** Heuristik sensor macet (bukan bagian config; lihat docs/import.md). */
const STUCK_DEFAULTS = Object.freeze({ maxRangeC: 3, minOthersRangeC: 5, minSamples: 10 });

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const iso = (ms) => (isNum(ms) ? new Date(ms).toISOString() : null);

function issue(list, code, level, message, extra = {}) {
  list.push({ code, level, message, ...extra });
}

// ---------------------------------------------------------------------------
// Waktu
// ---------------------------------------------------------------------------

function checkTime(records, { config, resolved }) {
  const expectedIntervalMs = config.integration.expectedIntervalMs;
  const maxGapMs = config.integration.maxGapMs;
  const invalidByStatus = {};
  const invalidLines = [];
  let firstMs = null;
  let lastMs = null;
  let minMs = null;
  let maxMs = null;
  let prev = null;
  let backwards = 0;
  let equal = 0;
  const intervals = [];
  const gaps = [];
  let over2x = 0;
  let gapCount = 0;
  let maxGapFoundMs = 0;
  const backwardsLines = [];
  for (const r of records) {
    if (!isNum(r.tMs)) {
      invalidByStatus[r.timeStatus] = (invalidByStatus[r.timeStatus] || 0) + 1;
      if (invalidLines.length < 20) invalidLines.push({ line: r.line, text: r.timeText, status: r.timeStatus });
      continue;
    }
    if (firstMs === null) firstMs = r.tMs;
    lastMs = r.tMs;
    if (minMs === null || r.tMs < minMs) minMs = r.tMs;
    if (maxMs === null || r.tMs > maxMs) maxMs = r.tMs;
    if (prev) {
      const d = r.tMs - prev.tMs;
      if (d < 0) {
        backwards++;
        if (backwardsLines.length < 20) backwardsLines.push(r.line);
      } else if (d === 0) {
        equal++;
      } else {
        intervals.push(d);
        if (d > 2 * expectedIntervalMs) over2x++;
        if (d > maxGapMs) {
          gapCount++;
          if (d > maxGapFoundMs) maxGapFoundMs = d;
          if (gaps.length < 200) {
            gaps.push({
              afterLine: prev.line, beforeLine: r.line, fromIso: iso(prev.tMs), toIso: iso(r.tMs), durationS: d / 1000
            });
          }
        }
      }
    }
    if (!prev || r.tMs > prev.tMs) prev = r;
  }
  const invalidCount = Object.values(invalidByStatus).reduce((a, b) => a + b, 0);
  return {
    column: resolved.timeColumn,
    format: resolved.time ? resolved.time.format : null,
    timezone: resolved.time ? resolved.time.timezone : null,
    zoneSource: resolved.time ? resolved.time.zoneSource : null,
    originIso: resolved.time && isNum(resolved.time.originMs) ? iso(resolved.time.originMs) : null,
    validCount: records.length - invalidCount,
    invalidCount,
    invalidByStatus,
    invalidLines,
    firstMs,
    lastMs,
    firstIso: iso(firstMs),
    lastIso: iso(lastMs),
    minIso: iso(minMs),
    maxIso: iso(maxMs),
    durationS: isNum(firstMs) && isNum(maxMs) ? (maxMs - firstMs) / 1000 : null,
    monotonic: backwards === 0 && equal === 0,
    backwardsCount: backwards,
    backwardsLines,
    equalCount: equal,
    expectedIntervalMs,
    maxGapMs,
    intervals: {
      count: intervals.length,
      minMs: stats.min(intervals),
      maxMs: stats.max(intervals),
      medianMs: stats.median(intervals),
      meanMs: stats.mean(intervals),
      p10Ms: stats.percentile(intervals, 10),
      p90Ms: stats.percentile(intervals, 90),
      over2xExpected: over2x,
      overMaxGap: gapCount
    },
    gapCount,
    longestGapS: gapCount ? maxGapFoundMs / 1000 : null,
    gaps,
    gapsTruncated: gapCount > gaps.length
  };
}

// ---------------------------------------------------------------------------
// seq
// ---------------------------------------------------------------------------

function checkSeq(records, { resolved, config, seqUint8 }) {
  if (!resolved.targets.seq) return { column: null, mode: null, note: 'Kolom seq tidak dipetakan.' };
  const window = config.ingest && config.ingest.outOfOrderSeqWindow ? config.ingest.outOfOrderSeqWindow : 128;
  const expected = config.integration.expectedIntervalMs;
  const list = records.filter((r) => isNum(r.values.seq));
  const invalid = records.filter((r) => r.status.seq && r.status.seq !== 'ok').length;
  if (!list.length) {
    return { column: resolved.targets.seq, mode: null, count: 0, invalidCount: invalid, note: 'Tidak ada nilai seq valid.' };
  }
  const uint8 = seqUint8 || list.every((r) => r.values.seq <= 255);
  let wraps = 0;
  let missing = 0;
  let repeated = 0;
  let outOfOrder = 0;
  let ambiguous = 0;
  let gapEvents = 0;
  const gaps = [];
  for (let k = 1; k < list.length; k++) {
    const a = list[k - 1];
    const b = list[k];
    let d;
    if (uint8) {
      d = (b.values.seq - a.values.seq + 256) % 256;
      if (d === 0) { repeated++; continue; }
      if (d >= window) { outOfOrder++; continue; }
      if (b.values.seq < a.values.seq) wraps++;
    } else {
      d = b.values.seq - a.values.seq;
      if (d === 0) { repeated++; continue; }
      if (d < 0) { outOfOrder++; continue; }
    }
    if (d > 1) {
      missing += d - 1;
      gapEvents++;
      if (gaps.length < 50) gaps.push({ afterLine: a.line, beforeLine: b.line, fromSeq: a.values.seq, toSeq: b.values.seq, missing: d - 1 });
    }
    if (uint8 && isNum(a.tMs) && isNum(b.tMs) && b.tMs - a.tMs > window * expected) ambiguous++;
  }
  const first = list[0].values.seq;
  const last = list[list.length - 1].values.seq;
  return {
    column: resolved.targets.seq,
    mode: uint8 ? 'uint8' : 'linear',
    count: list.length,
    invalidCount: invalid,
    first,
    last,
    wraps,
    missing,
    repeated,
    outOfOrder,
    ambiguousGaps: ambiguous,
    gapCount: gapEvents,
    gaps,
    gapsTruncated: gapEvents > gaps.length,
    expectedTotal: uint8 ? list.length + missing : null
  };
}

// ---------------------------------------------------------------------------
// Duplikat
// ---------------------------------------------------------------------------

function checkDuplicates(records) {
  const rawSeen = new Map();
  const timeSeen = new Map();
  const identical = [];
  const sameTime = [];
  let sameSeqAndTime = 0;
  for (const r of records) {
    const key = r.raw;
    if (rawSeen.has(key)) identical.push({ line: r.line, firstLine: rawSeen.get(key) });
    else rawSeen.set(key, r.line);
    if (isNum(r.tMs)) {
      if (timeSeen.has(r.tMs)) {
        const prev = timeSeen.get(r.tMs);
        sameTime.push({ line: r.line, firstLine: prev.line });
        if (isNum(r.values.seq) && r.values.seq === prev.seq) sameSeqAndTime++;
      } else {
        timeSeen.set(r.tMs, { line: r.line, seq: r.values.seq });
      }
    }
  }
  return {
    identicalRows: identical.length,
    identicalExamples: identical.slice(0, 20),
    duplicateTimestamps: sameTime.length,
    duplicateTimestampExamples: sameTime.slice(0, 20),
    duplicateSeqAndTime: sameSeqAndTime,
    hasDuplicates: identical.length > 0 || sameTime.length > 0
  };
}

// ---------------------------------------------------------------------------
// Kolom kosong / tidak valid / di luar rentang
// ---------------------------------------------------------------------------

function checkColumns(csv, resolved, records) {
  const out = {};
  const allEmpty = [];
  const partiallyEmpty = [];
  csv.header.forEach((name, idx) => {
    const entry = resolved.columns[name];
    const c = { target: entry && entry.target ? entry.target : null, total: csv.rows.length, nonEmpty: 0, empty: 0, missingToken: 0, invalid: 0, outOfRange: 0, flagInvalid: 0, substituted: 0 };
    if (c.target && c.target !== 'time') {
      for (const r of records) {
        const s = r.status[c.target];
        if (s === 'ok') c.nonEmpty++;
        else if (s === 'empty') c.empty++;
        else if (s === 'missing_token') c.missingToken++;
        else if (s === 'invalid') c.invalid++;
        else if (s === 'out_of_range') { c.outOfRange++; c.nonEmpty++; }
        else if (s === 'flag_invalid') { c.flagInvalid++; c.nonEmpty++; }
        else if (s === 'substituted') { c.substituted++; c.nonEmpty++; }
      }
    } else {
      for (const row of csv.rows) {
        const p = parseNumber(row.fields[idx]);
        if (p.status === 'empty') c.empty++;
        else if (p.status === 'missing_token') c.missingToken++;
        else c.nonEmpty++;
      }
    }
    const missing = c.empty + c.missingToken;
    if (c.total > 0 && missing === c.total) allEmpty.push(name);
    else if (missing > 0) partiallyEmpty.push(name);
    out[name] = c;
  });
  return { columns: out, allEmpty, partiallyEmpty };
}

function checkRanges(records, resolved, ranges) {
  const perTarget = {};
  for (const target of Object.keys(resolved.targets)) {
    const info = TARGETS[target];
    if (!info || !info.range) continue;
    const range = ranges[info.range];
    if (!range) continue;
    let outOfRange = 0;
    const rejected = [];
    for (const r of records) {
      if (r.status[target] === 'out_of_range') {
        outOfRange++;
        rejected.push(r.rejected[target]);
      }
    }
    perTarget[target] = {
      column: resolved.targets[target],
      range: { min: range.min, max: range.max, unit: range.unit },
      outOfRange,
      rejectedMin: stats.min(rejected),
      rejectedMax: stats.max(rejected)
    };
  }
  const total = Object.values(perTarget).reduce((a, b) => a + b.outOfRange, 0);
  return { totalOutOfRange: total, perTarget };
}

// ---------------------------------------------------------------------------
// Satuan mencurigakan
// ---------------------------------------------------------------------------

function parsedValues(records, target) {
  const out = [];
  for (const r of records) {
    const v = r.values[target];
    if (isNum(v)) out.push(v);
    else if (isNum(r.rejected[target])) out.push(r.rejected[target]);
  }
  return out;
}

function checkUnits(records, resolved, config) {
  const suspicious = [];
  const add = (target, observed, suggestion, message) => suspicious.push({
    column: resolved.targets[target], target, unit: resolved.columns[resolved.targets[target]].unit,
    observedMedian: observed, suggestion, message
  });
  for (const target of Object.keys(resolved.targets)) {
    const info = TARGETS[target];
    if (!info || info.kind !== 'number') continue;
    const vals = parsedValues(records, target);
    if (vals.length < 3) continue;
    const absMed = stats.median(vals.map(Math.abs));
    const absMax = stats.max(vals.map(Math.abs));
    const col = resolved.targets[target];
    if (/^cells\[/.test(target)) {
      if (absMed >= 1000 && absMed <= 5000) add(target, absMed, 'mV', `Kolom "${col}": median ${fmtNum(absMed, 1)} V — kemungkinan satuan sebenarnya mV.`);
      else if (absMed > 0 && absMed >= 0.001 && absMed <= 0.005) add(target, absMed, 'V', `Kolom "${col}": median ${fmtNum(absMed, 4)} V — kemungkinan nilai sudah dalam V tetapi dipetakan sebagai mV.`);
    } else if (target === 'pack.voltageIna' || target === 'pack.cellSumBms') {
      if (absMed >= 6000 && absMed <= 30000) add(target, absMed, 'mV', `Kolom "${col}": median ${fmtNum(absMed, 1)} V — kemungkinan satuan sebenarnya mV.`);
      else if (absMed >= 0.006 && absMed <= 0.03) add(target, absMed, 'V', `Kolom "${col}": median ${fmtNum(absMed, 4)} V — kemungkinan nilai sudah dalam V tetapi dipetakan sebagai mV.`);
    } else if (info.dimension === 'current') {
      if (absMax >= 1000) add(target, absMed, 'mA', `Kolom "${col}": |I| maks ${fmtNum(absMax, 0)} A — kemungkinan satuan sebenarnya mA.`);
      else if (resolved.columns[col].unit === 'mA' && absMax > 0 && absMax < 0.1 && vals.filter((x) => x !== 0).length >= 10) {
        add(target, absMed, 'A', `Kolom "${col}" dipetakan mA tetapi |I| maks hanya ${fmtNum(absMax, 4)} A — periksa apakah satuan sebenarnya A.`);
      }
    } else if (info.dimension === 'temperature') {
      if (absMed >= 250 && absMed <= 400) add(target, absMed, 'K?', `Kolom "${col}": median ${fmtNum(absMed, 1)} °C — kemungkinan Kelvin (konversi K tidak didukung otomatis).`);
      else if (absMed >= 1000) add(target, absMed, '×0,01?', `Kolom "${col}": median ${fmtNum(absMed, 0)} °C — kemungkinan skala ×100; gunakan scale 0.01.`);
    }
  }

  // Konsistensi shunt vs arus INA (I ≈ V_shunt / R_shunt).
  let shuntConsistency = null;
  const rShunt = config.current && config.current.inaShunt ? config.current.inaShunt.resistanceOhm : null;
  if (resolved.targets['pack.shuntMv'] && resolved.targets['current.inaRaw'] && rShunt) {
    const ratios = [];
    const residuals = [];
    for (const r of records) {
      const mv = r.values['pack.shuntMv'];
      const i = r.values['current.inaRaw'];
      if (isNum(mv) && isNum(i) && Math.abs(i) >= 1) {
        const fromShunt = mv / 1000 / rShunt;
        ratios.push(fromShunt / i);
        residuals.push(fromShunt - i);
      }
    }
    if (ratios.length) {
      const med = stats.median(ratios);
      shuntConsistency = { samples: ratios.length, medianRatio: med, medianResidualA: stats.median(residuals) };
      if (med > 100 || med < 0.01) {
        add('pack.shuntMv', med, med > 100 ? 'µV?' : 'V?',
          `Rasio arus dari shunt terhadap arus INA = ${fmtNum(med, 3)} (seharusnya ≈ 1); periksa satuan tegangan shunt.`);
      } else if (med < 0) {
        add('pack.shuntMv', med, 'sign?', 'Tegangan shunt berlawanan tanda dengan arus INA; periksa tanda kolom.');
      }
    }
  }
  return { suspicious, shuntConsistency };
}

// ---------------------------------------------------------------------------
// Tanda arus
// ---------------------------------------------------------------------------

function signOf(values, threshold) {
  const loaded = values.filter((x) => Math.abs(x) > threshold);
  if (!loaded.length) return { loadedSamples: 0, median: null, sign: 'unknown', positive: 0, negative: 0 };
  const median = stats.median(loaded);
  return {
    loadedSamples: loaded.length,
    median,
    sign: median > 0 ? 'positive' : 'negative',
    positive: loaded.filter((x) => x > 0).length,
    negative: loaded.filter((x) => x < 0).length
  };
}

function checkSign(records, resolved, config, signCorrection) {
  const threshold = config.load.activeCurrentThresholdA;
  const channel = (target) => (resolved.targets[target]
    ? signOf(records.map((r) => r.values[target]).filter(isNum), threshold) : null);
  const ina = channel('current.inaRaw');
  const bms = channel('current.bmsRaw');
  const reference = channel('current.reference');
  const inaPos = ina && ina.sign === 'positive';
  const bmsPos = bms && bms.sign === 'positive';
  let suggestion = 'none';
  if (inaPos && bmsPos) suggestion = 'invert_both';
  else if (inaPos) suggestion = 'invert_ina';
  else if (bmsPos) suggestion = 'invert_bms';
  const anyLoaded = [ina, bms].some((c) => c && c.loadedSamples > 0);
  let status;
  let message;
  if (!anyLoaded) {
    status = 'no_load';
    message = `Tidak ada sampel dengan |I| > ${fmtNum(threshold, 1)} A; tanda arus tidak dapat dinilai.`;
  } else if (suggestion === 'none') {
    status = 'discharge_negative';
    const parts = [];
    if (ina && ina.loadedSamples) parts.push(`INA ${fmtNum(ina.median, 3)} A`);
    if (bms && bms.loadedSamples) parts.push(`BMS ${fmtNum(bms.median, 3)} A`);
    message = `Median arus saat |I| > ${fmtNum(threshold, 1)} A negatif (${parts.join(', ')}): sesuai konvensi V2 (discharge negatif).`;
  } else {
    status = 'positive_detected';
    const parts = [];
    if (inaPos) parts.push(`INA ${fmtNum(ina.median, 3)} A`);
    if (bmsPos) parts.push(`BMS ${fmtNum(bms.median, 3)} A`);
    message = `Median arus saat |I| > ${fmtNum(threshold, 1)} A POSITIF (${parts.join(', ')}). Bila sesi ini discharge, ` +
      `kemungkinan data era tanda lama (firmware 2026-11-01, discharge positif). Pilih signCorrection '${suggestion}' ` +
      'secara eksplisit saat commit; koreksi tidak pernah diterapkan otomatis.';
  }
  const mismatch = ina && bms && ina.loadedSamples && bms.loadedSamples && ina.sign !== bms.sign;
  return {
    thresholdA: threshold,
    ina,
    bms,
    reference,
    status,
    suggestion,
    message,
    inaBmsSignMismatch: Boolean(mismatch),
    signCorrectionApplied: signCorrection || 'none'
  };
}

// ---------------------------------------------------------------------------
// Kanal suhu
// ---------------------------------------------------------------------------

function checkTemperatures(records, resolved, config, opts = {}) {
  const plaus = config.temperature.plausibility;
  const stuck = { ...STUCK_DEFAULTS, ...(opts.stuck || {}) };
  const mapped = [];
  for (let i = 1; i <= CELL_COUNT; i++) if (resolved.targets[`temperatures[${i}].value`]) mapped.push(i);
  if (!mapped.length) return { channels: [], suggestedExcluded: [], unavailable: [], note: 'Tidak ada kolom suhu yang dipetakan.' };

  const series = {};
  for (const i of mapped) series[i] = records.map((r) => r.values[`temperatures[${i}].value`]);
  const ranges = {};
  for (const i of mapped) {
    const v = series[i].filter(isNum);
    ranges[i] = v.length ? stats.max(v) - stats.min(v) : null;
  }

  const channels = mapped.map((i) => {
    const target = `temperatures[${i}].value`;
    const vals = series[i];
    const valid = vals.filter(isNum);
    const missing = records.filter((r) => r.values[target] === null || r.values[target] === undefined).length;
    const outOfRange = records.filter((r) => r.status[target] === 'out_of_range').length;
    const flagInvalid = records.filter((r) => r.status[target] === 'flag_invalid').length;
    const steps = [];
    for (let k = 1; k < vals.length; k++) {
      if (isNum(vals[k]) && isNum(vals[k - 1])) steps.push(Math.abs(vals[k] - vals[k - 1]));
    }
    const largeSteps = steps.filter((s) => s > plaus.maxStepCPerSample).length;

    let eligible = 0;
    let outlierRows = 0;
    for (let k = 0; k < records.length; k++) {
      if (!isNum(vals[k])) continue;
      const others = mapped.filter((j) => j !== i).map((j) => series[j][k]).filter(isNum);
      if (others.length < plaus.minSensorsForOutlier) continue;
      eligible++;
      if (Math.abs(vals[k] - stats.median(others)) >= plaus.outlierDeltaC) outlierRows++;
    }
    const othersRanges = mapped.filter((j) => j !== i).map((j) => ranges[j]).filter(isNum);
    const othersMedianRange = stats.median(othersRanges);

    const issues = [];
    if (!valid.length) issues.push('unavailable');
    else if (missing > 0) issues.push('partial_missing');
    if (outOfRange > 0) issues.push('out_of_range');
    if (flagInvalid > 0) issues.push('flagged_invalid');
    const isStuck = valid.length >= stuck.minSamples && ranges[i] !== null && ranges[i] <= stuck.maxRangeC &&
      isNum(othersMedianRange) && othersMedianRange >= stuck.minOthersRangeC;
    if (isStuck) issues.push('stuck');
    const isErratic = steps.length > 0 && largeSteps >= 3 && largeSteps / steps.length >= 0.1;
    if (isErratic) issues.push('erratic');
    const outlierFraction = eligible ? outlierRows / eligible : null;
    const isOutlier = eligible >= plaus.restOutlierSamples && outlierFraction >= 0.5;
    if (isOutlier) issues.push('persistent_outlier');

    let status = 'ok';
    if (!valid.length) status = 'unavailable';
    else if (isStuck || isErratic || isOutlier) status = 'suspect';
    else if (issues.length) status = 'partial';

    const descr = [];
    if (!valid.length) descr.push('tidak ada nilai valid di seluruh file');
    else if (missing) descr.push(`${missing} baris kosong/tidak valid`);
    if (isStuck) descr.push(`macet: rentang ${fmtNum(ranges[i], 2)} °C sementara kanal lain berubah median ${fmtNum(othersMedianRange, 2)} °C`);
    if (isErratic) descr.push(`melompat: ${largeSteps}/${steps.length} langkah > ${plaus.maxStepCPerSample} °C per sampel`);
    if (isOutlier) descr.push(`outlier: ${outlierRows}/${eligible} sampel berselisih ≥ ${plaus.outlierDeltaC} °C dari median kanal lain`);
    if (outOfRange) descr.push(`${outOfRange} nilai di luar rentang validasi`);

    return {
      index: i,
      column: resolved.targets[target],
      validCount: valid.length,
      missingCount: missing,
      outOfRangeCount: outOfRange,
      flagInvalidCount: flagInvalid,
      min: stats.min(valid),
      max: stats.max(valid),
      rangeC: ranges[i],
      othersMedianRangeC: othersMedianRange,
      steps: steps.length,
      largeSteps,
      medianAbsStepC: stats.median(steps),
      outlierEligible: eligible,
      outlierRows,
      outlierFraction,
      issues,
      status,
      message: descr.length ? `T${i}: ${descr.join('; ')}.` : `T${i}: tidak ada masalah terdeteksi.`
    };
  });
  return {
    channels,
    suggestedExcluded: channels.filter((c) => c.status === 'suspect').map((c) => c.index),
    unavailable: channels.filter((c) => c.status === 'unavailable').map((c) => c.index),
    thresholds: {
      maxStepCPerSample: plaus.maxStepCPerSample,
      outlierDeltaC: plaus.outlierDeltaC,
      minSensorsForOutlier: plaus.minSensorsForOutlier,
      restOutlierSamples: plaus.restOutlierSamples,
      stuckMaxRangeC: stuck.maxRangeC,
      stuckMinOthersRangeC: stuck.minOthersRangeC
    }
  };
}

// ---------------------------------------------------------------------------
// Tingkat beban (untuk catatan wirewound — TIDAK menetapkan jumlah)
// ---------------------------------------------------------------------------

function packVoltage(rec) {
  const v = rec.values;
  if (isNum(v['pack.voltageIna'])) return v['pack.voltageIna'];
  if (isNum(v['pack.cellSumBms'])) return v['pack.cellSumBms'];
  let sum = 0;
  for (let i = 1; i <= CELL_COUNT; i++) {
    const c = v[`cells[${i}].voltage`];
    if (!isNum(c)) return null;
    sum += c;
  }
  return sum;
}

function detectLoadLevels(records, config) {
  const sw = config.analysis.steadyWindow;
  const active = config.load.activeCurrentThresholdA;
  const inactive = config.load.inactiveCurrentThresholdA;
  let channel = 'ina';
  let target = 'current.inaRaw';
  let series = records.filter((r) => isNum(r.tMs) && isNum(r.values[target]));
  if (!series.length) {
    channel = 'bms';
    target = 'current.bmsRaw';
    series = records.filter((r) => isNum(r.tMs) && isNum(r.values[target]));
  }
  if (!series.length) {
    return { channel: null, levels: [], loadLevels: 0, loadDetected: false, stepped: false, note: 'Tidak ada data arus.' };
  }
  const runs = [];
  let cur = null;
  for (const r of series) {
    const a = Math.abs(r.values[target]);
    if (cur && Math.abs(a - cur.last) < sw.maxStepA) {
      cur.items.push(r);
      cur.last = a;
    } else {
      cur = { items: [r], last: a };
      runs.push(cur);
    }
  }
  const summarize = (items) => {
    const abs = items.map((r) => Math.abs(r.values[target]));
    const ohms = items.map((r) => {
      const v = packVoltage(r);
      const i = Math.abs(r.values[target]);
      return isNum(v) && i >= active ? v / i : null;
    });
    return {
      items,
      startMs: items[0].tMs,
      endMs: items[items.length - 1].tMs,
      startLine: items[0].line,
      endLine: items[items.length - 1].line,
      samples: items.length,
      medianA: stats.median(items.map((r) => r.values[target])),
      medianAbsA: stats.median(abs),
      apparentOhm: stats.median(ohms)
    };
  };
  const steady = runs.filter((r) => r.items.length >= sw.minSamples).map((r) => summarize(r.items));
  const merged = [];
  for (const s of steady) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.medianAbsA - s.medianAbsA) < Math.max(0.5, 0.1 * Math.max(last.medianAbsA, s.medianAbsA))) {
      merged[merged.length - 1] = summarize([...last.items, ...s.items]);
    } else {
      merged.push(s);
    }
  }
  const startMs = series[0].tMs;
  const levels = merged.map((l, k) => ({
    index: k + 1,
    kind: l.medianAbsA >= active ? 'load' : (l.medianAbsA < inactive ? 'rest' : 'transition'),
    startIso: iso(l.startMs),
    endIso: iso(l.endMs),
    startOffsetS: (l.startMs - startMs) / 1000,
    durationS: (l.endMs - l.startMs) / 1000,
    startLine: l.startLine,
    endLine: l.endLine,
    samples: l.samples,
    medianA: l.medianA,
    medianAbsA: l.medianAbsA,
    apparentOhm: l.apparentOhm
  }));
  const loads = levels.filter((l) => l.kind === 'load');
  // Tingkat beban singkat (2..minSamples-1 sampel) yang tidak sama dengan tingkat stabil mana pun.
  const tol = (a, b) => Math.max(0.5, 0.1 * Math.max(a, b));
  const shortLevels = runs
    .filter((r) => r.items.length >= 2 && r.items.length < sw.minSamples)
    .map((r) => summarize(r.items))
    .filter((s) => s.medianAbsA >= active && !loads.some((l) => Math.abs(l.medianAbsA - s.medianAbsA) < tol(l.medianAbsA, s.medianAbsA)))
    .map((s) => ({
      startIso: iso(s.startMs), startOffsetS: (s.startMs - series[0].tMs) / 1000, durationS: (s.endMs - s.startMs) / 1000,
      startLine: s.startLine, samples: s.samples, medianA: s.medianA, medianAbsA: s.medianAbsA, apparentOhm: s.apparentOhm
    }));
  const maxAbs = stats.max(series.map((r) => Math.abs(r.values[target])));
  const loadDetected = loads.length > 0 || (isNum(maxAbs) && maxAbs >= active &&
    series.filter((r) => Math.abs(r.values[target]) >= active).length >= sw.minSamples);
  let note;
  if (!loadDetected) {
    note = `Tidak ada beban terdeteksi (|I| ${channel.toUpperCase()} maks ${fmtNum(maxAbs, 3)} A < ${fmtNum(active, 1)} A). ` +
      'Jumlah wirewound tidak dapat dan tidak ditetapkan.';
  } else if (loads.length >= 2) {
    note = `Data menunjukkan ${loads.length} tingkat beban stabil berurutan (|I| ${channel.toUpperCase()} ≈ ` +
      `${loads.map((l) => `${fmtNum(l.medianAbsA, 2)} A`).join(' → ')}; resistansi semu V/I ≈ ` +
      `${loads.map((l) => (isNum(l.apparentOhm) ? `${fmtNum(l.apparentOhm, 2)} Ω` : '-')).join(' / ')}). ` +
      'Kemungkinan jumlah resistor diubah selama sesi. Jumlah wirewound TIDAK ditetapkan otomatis; ' +
      'isi manual dari catatan pengujian (label C-rate lama tidak dipakai).';
  } else if (loads.length === 1) {
    note = `Satu tingkat beban stabil (|I| ${channel.toUpperCase()} ≈ ${fmtNum(loads[0].medianAbsA, 2)} A, V/I ≈ ` +
      `${isNum(loads[0].apparentOhm) ? `${fmtNum(loads[0].apparentOhm, 2)} Ω` : '-'}). Jumlah wirewound TIDAK ditetapkan otomatis.`;
  } else {
    note = 'Arus beban ada tetapi tidak ada tingkat stabil yang cukup panjang. Jumlah wirewound TIDAK ditetapkan otomatis.';
  }
  if (loadDetected && shortLevels.length) {
    note += ` Tingkat singkat (< ${sw.minSamples} sampel): ${shortLevels.map((l) => `≈ ${fmtNum(l.medianAbsA, 2)} A ` +
      `(${l.samples} sampel, +${fmtNum(l.startOffsetS, 1)} s)`).join(', ')}.`;
  }
  return {
    channel,
    thresholds: { activeA: active, inactiveA: inactive, minSamples: sw.minSamples, maxStepA: sw.maxStepA },
    levels,
    shortLevels,
    loadLevels: loads.length,
    loadDetected,
    stepped: loads.length >= 2,
    maxAbsA: maxAbs,
    note
  };
}

// ---------------------------------------------------------------------------
// Simulasi, jendela sesi, elapsed
// ---------------------------------------------------------------------------

function checkSimulation({ format, legacyMetadata, csv, records, sessionEntry, declaredSimulated }) {
  const evidence = [];
  let simulated = false;
  let mixed = false;
  if (legacyMetadata && legacyMetadata.simulated === true) {
    simulated = true;
    evidence.push(`header CSV V1: "simulated : ${legacyMetadata.simulatedText}"`);
  }
  if (sessionEntry && sessionEntry.simulated === true) {
    simulated = true;
    evidence.push(`indeks sesi V1 (sessions.json): ${sessionEntry.id} simulated = true`);
  }
  if (format.id === 'processed_v2') {
    const idx = csv.header.indexOf('origin');
    if (idx >= 0) {
      const counts = {};
      for (const row of csv.rows) {
        const o = String(row.fields[idx] || '').trim().replace(/^'/, '') || '(kosong)';
        counts[o] = (counts[o] || 0) + 1;
      }
      const kinds = Object.keys(counts).filter((k) => k !== '(kosong)');
      if (kinds.includes('simulated')) {
        if (kinds.length > 1) mixed = true;
        simulated = true;
        evidence.push(`kolom origin: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}`);
      }
    }
  }
  if (declaredSimulated === true) {
    simulated = true;
    evidence.push('dinyatakan simulasi oleh pengguna');
  }
  // Indikasi (bukan penentu): jam sintetis tepat 1,000 s.
  let suspected = false;
  const times = records.map((r) => r.tMs).filter(isNum);
  if (!simulated && times.length >= 10) {
    const d = [];
    for (let k = 1; k < times.length; k++) d.push(times[k] - times[k - 1]);
    if (d.every((x) => x === d[0]) && d[0] > 0) {
      suspected = true;
      evidence.push(`semua interval tepat ${d[0]} ms (jam sintetis?) — konfirmasi bukan data simulasi`);
    }
  }
  return {
    simulated,
    suspected,
    mixedOrigin: mixed,
    evidence,
    origin: simulated ? 'simulated' : 'imported',
    targetDatabase: simulated ? 'simulation' : 'experiment',
    message: simulated
      ? 'File berisi data SIMULASI: hanya boleh di-commit ke database simulasi (config.database.simulationPath), ' +
        'tidak pernah ke database eksperimen.'
      : 'Tidak ada penanda simulasi; file diperlakukan sebagai data eksperimen hasil impor.'
  };
}

function checkSessionWindow({ timeCheck, legacyMetadata, sessionEntry, config }) {
  const startedAtMs = legacyMetadata && isNum(legacyMetadata.startedAtMs) ? legacyMetadata.startedAtMs
    : (sessionEntry && sessionEntry.startedAt ? Date.parse(sessionEntry.startedAt) : null);
  const stoppedAtMs = sessionEntry && sessionEntry.stoppedAt ? Date.parse(sessionEntry.stoppedAt) : null;
  const out = {
    source: sessionEntry ? 'session_index' : (startedAtMs !== null ? 'csv_header' : null),
    sessionId: (legacyMetadata && legacyMetadata.sessionId) || (sessionEntry && sessionEntry.id) || null,
    startedAtIso: iso(startedAtMs),
    stoppedAtIso: iso(stoppedAtMs),
    headS: null,
    tailS: null,
    silentTail: false,
    message: null
  };
  if (isNum(startedAtMs) && isNum(timeCheck.firstMs)) out.headS = (timeCheck.firstMs - startedAtMs) / 1000;
  if (isNum(stoppedAtMs) && isNum(timeCheck.lastMs)) {
    out.tailS = (stoppedAtMs - timeCheck.lastMs) / 1000;
    out.sessionDurationS = isNum(startedAtMs) ? (stoppedAtMs - startedAtMs) / 1000 : null;
    if (out.tailS * 1000 > config.integration.maxGapMs) {
      out.silentTail = true;
      out.message = `Ekor senyap: data berakhir ${fmtNum(out.tailS, 1)} s sebelum sesi dihentikan ` +
        `(${out.stoppedAtIso}). Durasi tersebut tidak ada datanya dan tidak boleh diekstrapolasi.`;
    }
    if (out.tailS < -1) {
      out.message = `Data melewati waktu stop sesi sebanyak ${fmtNum(-out.tailS, 1)} s.`;
    }
  }
  return out;
}

function checkElapsed(csv, records, legacyMetadata) {
  const idx = csv.header.indexOf('elapsed_s');
  if (idx < 0 || !legacyMetadata || !isNum(legacyMetadata.startedAtMs)) return null;
  const byLine = new Map(csv.rows.map((r) => [r.line, r]));
  let maxDev = 0;
  let violations = 0;
  let compared = 0;
  for (const r of records) {
    if (!isNum(r.tMs)) continue;
    const e = parseNumber(byLine.get(r.line).fields[idx]).value;
    if (!isNum(e)) continue;
    compared++;
    const dev = Math.abs((r.tMs - legacyMetadata.startedAtMs) / 1000 - e);
    if (dev > maxDev) maxDev = dev;
    if (dev > 0.051) violations++;
  }
  return {
    compared,
    maxDeviationS: compared ? maxDev : null,
    violations,
    consistent: violations === 0,
    note: 'elapsed_s V1 = (timestamp − started_at) dibulatkan 0,1 s.'
  };
}

// ---------------------------------------------------------------------------
// Statistik kanal & pratinjau energi
// ---------------------------------------------------------------------------

function channelStats(records, resolved) {
  const out = {};
  for (const target of MEASUREMENT_TARGETS) {
    if (!resolved.targets[target]) continue;
    const vals = records.map((r) => r.values[target]).filter(isNum);
    out[target] = {
      column: resolved.targets[target],
      count: vals.length,
      nullCount: records.length - vals.length,
      min: stats.min(vals),
      max: stats.max(vals),
      mean: stats.mean(vals),
      median: stats.median(vals)
    };
  }
  return out;
}

function energyPreview(records, config, opts = {}) {
  const maxGapMs = opts.maxGapMs || config.integration.maxGapMs;
  const deadbandA = opts.deadbandA !== undefined ? opts.deadbandA : config.integration.deadbandA;
  const run = (target) => {
    const series = records.filter((r) => isNum(r.tMs)).map((r) => ({
      t: r.tMs, i: isNum(r.values[target]) ? r.values[target] : null, v: packVoltage(r)
    }));
    if (!series.some((s) => s.i !== null)) return null;
    const { result } = integrateSeries(series, { maxGapMs, deadbandA, label: target });
    return {
      ahDischarge: result.ahDischarge,
      ahCharge: result.ahCharge,
      ahNet: result.ahNet,
      whDischarge: result.whDischarge,
      whCharge: result.whCharge,
      whNet: result.whNet,
      coveragePct: result.quality.coveragePct,
      missingDurationS: result.quality.missingDurationS,
      gapCount: result.quality.gapCount,
      missingStatus: result.quality.missingStatus
    };
  };
  return {
    label: 'PRATINJAU — integrasi trapesium mentah sebelum pipeline (tanpa kalibrasi, tanpa model beban). ' +
      'Nilai resmi dihitung ulang oleh pipeline saat commit.',
    method: 'trapezoid',
    maxGapMs,
    deadbandA,
    voltageBasis: 'pack INA; bila null: jumlah sel BMS',
    ina: resolvedHas(records, 'current.inaRaw') ? run('current.inaRaw') : null,
    bms: resolvedHas(records, 'current.bmsRaw') ? run('current.bmsRaw') : null
  };
}

function resolvedHas(records, target) {
  return records.some((r) => isNum(r.values[target]));
}

// ---------------------------------------------------------------------------
// Rakit laporan
// ---------------------------------------------------------------------------

/**
 * @param {object} p
 * @returns {{ checks:object, warnings:object[], stats:object }}
 */
function runChecks(p) {
  const { csv, format, resolved, records, config, legacyMetadata, sessionEntry, signCorrection, ranges, options = {} } = p;
  const seqUint8 = ['legacy_v1_mqtt', 'legacy_v1_serial', 'processed_v2', 'raw_v2'].includes(format.id);
  const warnings = [];
  const blocking = [];

  const time = checkTime(records, { config, resolved });
  const seq = checkSeq(records, { resolved, config, seqUint8 });
  const duplicates = checkDuplicates(records);
  const columns = checkColumns(csv, resolved, records);
  const rangesCheck = checkRanges(records, resolved, ranges);
  const units = checkUnits(records, resolved, config);
  const sign = checkSign(records, resolved, config, signCorrection);
  const temperature = checkTemperatures(records, resolved, config, options);
  const load = detectLoadLevels(records, config);
  const simulation = checkSimulation({
    format, legacyMetadata, csv, records, sessionEntry, declaredSimulated: options.simulated
  });
  const session = checkSessionWindow({ timeCheck: time, legacyMetadata, sessionEntry, config });
  const elapsed = format.id.startsWith('legacy_') ? checkElapsed(csv, records, legacyMetadata) : null;
  const substitutedRows = records.filter((r) => r.substituted).length;

  // ---- blocking ------------------------------------------------------------
  for (const i of resolved.issues) issue(blocking, i.code, 'error', i.message);
  if (!resolved.confirmed) {
    issue(blocking, 'mapping_confirmation_required', 'error',
      'Pemetaan kolom wajib dikonfirmasi/diisi pengguna sebelum commit untuk format ini.');
  }
  if (resolved.time && resolved.time.requiresOrigin && resolved.time.originMs === null) {
    issue(blocking, 'time_origin_required', 'error',
      `Kolom waktu "${resolved.timeColumn}" relatif (detik sejak awal); isi timeOrigin (ISO-8601 dengan zona) pada pemetaan.`);
  } else if (time.validCount === 0 && records.length) {
    issue(blocking, 'no_valid_time', 'error', 'Tidak ada baris dengan waktu valid.');
  }
  if (!records.length) issue(blocking, 'no_rows', 'error', 'File tidak memiliki baris data.');
  const measured = Object.keys(resolved.targets).filter((t) => MEASUREMENT_TARGETS.includes(t));
  if (!measured.length) issue(blocking, 'no_measurement_mapped', 'error', 'Tidak ada kolom pengukuran yang dipetakan.');
  if (simulation.mixedOrigin) {
    issue(blocking, 'mixed_origin', 'error',
      'File mencampur baris simulasi dan non-simulasi; pisahkan sebelum impor (data simulasi tidak boleh bercampur eksperimen).');
  }
  if (format.id === 'raw_v2' && !resolved.userProvided) {
    issue(blocking, 'use_reprocess', 'error',
      'Raw CSV V2: gunakan reprocess payload_json melalui adapter MQTT, atau isi pemetaan manual secara eksplisit.');
  }

  // ---- warnings ------------------------------------------------------------
  if (time.invalidCount) {
    issue(warnings, 'time_invalid_rows', 'warning',
      `${time.invalidCount} baris tanpa waktu valid dilewati (contoh baris: ${time.invalidLines.slice(0, 5).map((x) => x.line).join(', ')}).`);
  }
  if (time.backwardsCount) {
    issue(warnings, 'time_not_monotonic', 'warning',
      `${time.backwardsCount} baris waktunya mundur (contoh baris ${time.backwardsLines.slice(0, 5).join(', ')}); ` +
      'baris tersebut tidak diintegrasikan.');
  }
  if (time.equalCount) issue(warnings, 'time_repeated', 'warning', `${time.equalCount} baris memiliki waktu sama dengan baris sebelumnya.`);
  if (time.gapCount) {
    issue(warnings, 'time_gaps', 'warning',
      `${time.gapCount} celah > ${fmtNum(time.maxGapMs / 1000, 1)} s (terpanjang ${fmtNum(time.longestGapS, 1)} s); ` +
      'durasi celah dicatat missing dan tidak dijembatani.');
  }
  if (seq.mode && seq.missing) {
    const legacy = format.id.startsWith('legacy_');
    issue(warnings, 'seq_missing', legacy ? 'info' : 'warning',
      `${seq.missing} nomor seq tidak ada di file (${seq.wraps} kali wrap uint8)` +
      (legacy ? '; pada CSV V1 sebagian besar karena throttle penulis CSV (baris < 950 ms dibuang), bukan paket hilang.' : '.'));
  }
  if (seq.outOfOrder) issue(warnings, 'seq_out_of_order', 'warning', `${seq.outOfOrder} lompatan seq mundur (out-of-order).`);
  if (seq.ambiguousGaps) {
    issue(warnings, 'seq_ambiguous_gap', 'warning',
      `${seq.ambiguousGaps} celah waktu > ${seq.mode === 'uint8' ? 128 : '-'} interval: jumlah seq hilang ambigu (wrap uint8 tak teramati).`);
  }
  if (duplicates.identicalRows) issue(warnings, 'duplicate_rows', 'warning', `${duplicates.identicalRows} baris identik (duplikat).`);
  if (duplicates.duplicateTimestamps) issue(warnings, 'duplicate_timestamps', 'warning', `${duplicates.duplicateTimestamps} baris memakai timestamp yang sudah ada.`);
  if (rangesCheck.totalOutOfRange) {
    const parts = Object.entries(rangesCheck.perTarget).filter(([, v]) => v.outOfRange)
      .map(([t, v]) => `${v.column} ${v.outOfRange}`);
    issue(warnings, 'values_out_of_range', 'warning', `Nilai di luar rentang validasi disimpan null: ${parts.join(', ')}.`);
  }
  for (const s of units.suspicious) issue(warnings, 'unit_suspicious', 'warning', s.message, { column: s.column });
  if (sign.status === 'positive_detected') issue(warnings, 'sign_positive_discharge', 'warning', sign.message);
  if (sign.inaBmsSignMismatch) issue(warnings, 'sign_ina_bms_mismatch', 'warning', 'Median arus INA dan BMS berlawanan tanda; periksa tanda masing-masing kanal.');
  for (const c of temperature.channels) {
    if (c.status === 'suspect') issue(warnings, 'temperature_channel_suspect', 'warning', c.message, { channel: c.index });
    else if (c.status === 'unavailable') issue(warnings, 'temperature_channel_unavailable', 'info', c.message, { channel: c.index });
    else if (c.status === 'partial') issue(warnings, 'temperature_channel_partial', 'info', c.message, { channel: c.index });
  }
  if (substitutedRows) {
    issue(warnings, 'legacy_pack_voltage_substituted', 'warning',
      `${substitutedRows} baris pack_V sama persis dengan jumlah sel (substitusi V1); tegangan INA baris tersebut disimpan null.`);
  }
  if (session.silentTail) issue(warnings, 'silent_tail', 'warning', session.message);
  if (elapsed && !elapsed.consistent) {
    issue(warnings, 'elapsed_inconsistent', 'warning',
      `${elapsed.violations} baris elapsed_s tidak konsisten dengan timestamp − started_at (maks ${fmtNum(elapsed.maxDeviationS, 2)} s).`);
  }
  if (simulation.simulated) issue(warnings, 'simulated_data', 'warning', simulation.message);
  else if (simulation.suspected) issue(warnings, 'simulated_suspected', 'warning', simulation.evidence[simulation.evidence.length - 1]);
  if (!load.loadDetected) issue(warnings, 'no_load_detected', 'info', load.note);
  if (columns.allEmpty.length) {
    issue(warnings, 'columns_all_empty', 'info', `Kolom kosong di seluruh file: ${columns.allEmpty.join(', ')}.`);
  }

  const checks = {
    rows: {
      dataRows: csv.rows.length,
      withValidTime: time.validCount,
      skipped: time.invalidCount,
      emptyLines: csv.emptyLines,
      blankRows: csv.blankRows,
      ragged: csv.ragged.length
    },
    time,
    seq,
    duplicates,
    columns,
    ranges: rangesCheck,
    units,
    sign,
    temperature,
    load,
    simulation,
    session,
    elapsed,
    legacyPackSubstitution: resolved.rules.includes('legacy_v1_pack_substitution') ? { rows: substitutedRows } : null,
    blocking,
    canCommit: blocking.length === 0
  };

  const statsOut = {
    rows: checks.rows.dataRows,
    samples: time.validCount,
    firstIso: time.firstIso,
    lastIso: time.lastIso,
    durationS: time.durationS,
    channels: channelStats(records, resolved),
    energyPreview: energyPreview(records, config, options.energy || {})
  };
  return { checks, warnings, stats: statsOut };
}

module.exports = {
  STUCK_DEFAULTS,
  checkTime,
  checkSeq,
  checkDuplicates,
  checkColumns,
  checkRanges,
  checkUnits,
  checkSign,
  checkTemperatures,
  detectLoadLevels,
  checkSimulation,
  checkSessionWindow,
  checkElapsed,
  channelStats,
  energyPreview,
  runChecks
};
