'use strict';

/**
 * Ringkasan statistik sesi untuk Bab IV.
 *
 * Masukan: dataset (dataset.js) + event proteksi + event sesi.
 * Keluaran: objek bertingkat; setiap angka = { value, unit, method, n }
 * (lihat quantity.js). Nilai yang tidak dapat dihitung = value null beserta
 * catatan, tidak pernah 0 karangan.
 */

const statistics = require('../domain/statistics');
const socDomain = require('../domain/soc');
const loadModel = require('../domain/load-model');
const { quantity: Q, unavailable, describeQuantity, flattenQuantities } = require('./quantity');
const { PHASES, PHASE_LIST, PHASE_LABEL, LOADED, RESTING } = require('./phases');
const { CURRENT_CHANNELS } = require('./dataset');
const { sessionLabel, toMs, parseJson } = require('./session-meta');

const ANALYSIS_VERSION = '2.0.0';
const SUMMARY_SCHEMA = 'btms.analysis.summary/1';

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function iso(ms) {
  return isNum(ms) ? new Date(ms).toISOString() : null;
}

function firstIdx(arr, from = 0, to = arr.length - 1) {
  for (let k = from; k <= to; k++) if (isNum(arr[k])) return k;
  return null;
}

function lastIdx(arr, from = 0, to = arr.length - 1) {
  for (let k = to; k >= from; k--) if (isNum(arr[k])) return k;
  return null;
}

function atIdx(ds, arr, k, unit, method) {
  if (k === null || k === undefined || !isNum(arr[k])) return unavailable(unit, method, 'tidak ada nilai valid');
  return Q(arr[k], unit, method, 1, { t: iso(ds.t[k]), elapsedS: ds.elapsedS[k] });
}

function extremeIdx(arr, cmp, mask) {
  let best = null;
  for (let k = 0; k < arr.length; k++) {
    if (!isNum(arr[k]) || (mask && !mask[k])) continue;
    if (best === null || cmp(arr[k], arr[best])) best = k;
  }
  return best;
}

function selectValues(arr, mask) {
  const out = [];
  for (let k = 0; k < arr.length; k++) if (mask[k] && isNum(arr[k])) out.push(arr[k]);
  return out;
}

// ---------------------------------------------------------------- durasi & sampling

function summarizeDurations(ds) {
  const d = ds.phases.durations;
  const per = {};
  for (const ph of PHASE_LIST) {
    per[ph] = {
      label: PHASE_LABEL[ph],
      samples: Q(d.perPhase[ph].n, 'sampel', `jumlah sampel berfase ${ph}`, d.perPhase[ph].n),
      duration: Q(d.perPhase[ph].durationS, 's',
        'jumlah interval t[k]..t[k+1] yang sampel awalnya berfase ini; interval > integration.maxGapMs dihitung sebagai celah',
        d.perPhase[ph].n)
    };
  }
  const spanS = ds.n >= 2 ? (ds.t[ds.n - 1] - ds.t[0]) / 1000 : null;
  const activeS = d.perPhase.ACTIVE_DISCHARGE.durationS + d.perPhase.LOAD_CONNECTED.durationS;
  const restS = d.perPhase.REST_BEFORE.durationS + d.perPhase.RECOVERY.durationS;
  const s = ds.session;
  const wall = isNum(s.startedMs) && isNum(s.stoppedMs) ? (s.stoppedMs - s.startedMs) / 1000 : null;
  return {
    phaseSource: ds.phases.source,
    phaseSourceNote: ds.phases.source === 'recomputed'
      ? 'Fase dihitung ulang dari arus (baris tanpa kolom phase); aturan di docs/analysis.md.'
      : (ds.phases.source === 'mixed' ? 'Sebagian fase tersimpan, sisanya dihitung ulang dari arus.' : 'Fase dari kolom phase tersimpan (processor).'),
    dataSpan: Q(spanS, 's', 'selisih waktu sampel terakhir dan pertama', ds.n),
    sessionWallClock: wall !== null
      ? Q(wall, 's', 'stopped_at - started_at metadata sesi', 1)
      : unavailable('s', 'stopped_at - started_at metadata sesi', 'sesi belum dihentikan atau waktu tidak tersedia'),
    active: Q(ds.n ? activeS : null, 's', 'durasi fase LOAD_CONNECTED + ACTIVE_DISCHARGE', d.perPhase.ACTIVE_DISCHARGE.n + d.perPhase.LOAD_CONNECTED.n),
    rest: Q(ds.n ? restS : null, 's', 'durasi fase REST_BEFORE + RECOVERY', d.perPhase.REST_BEFORE.n + d.perPhase.RECOVERY.n),
    transitionsOff: Q(ds.n ? d.perPhase.LOAD_DISCONNECTED.durationS : null, 's', 'durasi fase LOAD_DISCONNECTED', d.perPhase.LOAD_DISCONNECTED.n),
    invalid: Q(ds.n ? d.perPhase.INVALID.durationS : null, 's', 'durasi fase INVALID (arus tidak tersedia / arus charge)', d.perPhase.INVALID.n),
    gaps: Q(ds.n ? d.gapS : null, 's', 'jumlah interval > integration.maxGapMs (tidak masuk fase mana pun)', d.gapCount),
    perPhase: per,
    segments: ds.phases.segments.map((sg) => ({
      phase: sg.phase,
      label: sg.label,
      startElapsedS: ds.elapsedS[sg.startIdx],
      endElapsedS: ds.elapsedS[sg.endIdx],
      start: iso(sg.startMs),
      end: iso(sg.endMs),
      samples: sg.n
    }))
  };
}

function summarizeSampling(ds, config) {
  const nominal = isNum(ds.session.samplingIntervalMs) ? ds.session.samplingIntervalMs
    : ((config.integration && config.integration.expectedIntervalMs) || 1000);
  const nominalSource = isNum(ds.session.samplingIntervalMs) ? 'metadata sesi' : 'config.integration.expectedIntervalMs';
  const maxGapMs = ds.energyParams.maxGapMs;
  const dts = [];
  const gaps = [];
  let late = 0;
  let estMissing = 0;
  for (let k = 1; k < ds.n; k++) {
    const dt = ds.t[k] - ds.t[k - 1];
    dts.push(dt);
    if (dt > 1.5 * nominal) {
      late++;
      estMissing += Math.max(0, Math.round(dt / nominal) - 1);
    }
    if (dt > maxGapMs) {
      gaps.push({ start: iso(ds.t[k - 1]), end: iso(ds.t[k]), startElapsedS: ds.elapsedS[k - 1], durationS: dt / 1000 });
    }
  }
  const span = ds.n >= 2 ? ds.t[ds.n - 1] - ds.t[0] : null;
  const expected = span !== null ? Math.floor(span / nominal) + 1 : null;

  // Kehilangan berbasis seq (uint8 bila semua seq <= 255).
  const seqs = ds.cols.seq;
  const seqIdx = [];
  for (let k = 0; k < ds.n; k++) if (Number.isInteger(seqs[k])) seqIdx.push(k);
  let seqMissing = null; let seqDup = null; let seqOoo = null; let wraps = null; let seqMode = null;
  if (seqIdx.length >= 2) {
    const maxSeq = Math.max(...seqIdx.map((k) => seqs[k]));
    seqMode = maxSeq <= 255 ? 'uint8' : 'monotonic';
    seqMissing = 0; seqDup = 0; seqOoo = 0; wraps = 0;
    for (let j = 1; j < seqIdx.length; j++) {
      const a = seqs[seqIdx[j - 1]];
      const b = seqs[seqIdx[j]];
      if (seqMode === 'uint8') {
        const d = (b - a + 256) % 256;
        if (d === 0) seqDup++;
        else if (d >= 128) seqOoo++;
        else { seqMissing += d - 1; if (b < a) wraps++; }
      } else {
        const d = b - a;
        if (d === 0) seqDup++;
        else if (d < 0) seqOoo++;
        else seqMissing += d - 1;
      }
    }
  }
  const seqTotal = seqMissing !== null ? seqIdx.length + seqMissing : null;
  // Reboot perangkat: uptime turun.
  let reboots = null;
  const up = ds.cols.uptimeMs;
  if (up.some(isNum)) {
    reboots = 0;
    let prev = null;
    for (let k = 0; k < ds.n; k++) {
      if (!isNum(up[k])) continue;
      if (prev !== null && up[k] < prev - 1000) reboots++;
      prev = up[k];
    }
  }
  const dtq = (v, label) => Q(v, 'ms', `interval antarsampel aktual (${label})`, dts.length);
  return {
    samples: Q(ds.n, 'sampel', 'jumlah baris sampel bertimestamp di sesi', ds.n),
    rowsWithoutTimestamp: Q(ds.quality.rowsWithoutTime, 'baris', 'baris tanpa timestamp (tidak dianalisis)', ds.quality.rowsIn),
    duplicateTimestamps: Q(ds.quality.duplicateTimestamps, 'sampel', 'sampel dengan timestamp sama dengan sampel sebelumnya', ds.n),
    nominalInterval: Q(nominal, 'ms', `interval nominal (${nominalSource})`, 1),
    expectedSamples: Q(expected, 'sampel', 'floor(rentang data / interval nominal) + 1', ds.n),
    coveragePct: Q(expected ? Math.min(100, (ds.n / expected) * 100) : null, '%', 'sampel aktual / sampel yang diharapkan pada interval nominal x 100', ds.n),
    estimatedMissingSamples: Q(ds.n >= 2 ? estMissing : null, 'sampel', 'jumlah round(dt/nominal) - 1 untuk interval > 1,5 x nominal', dts.length),
    lateIntervals: Q(ds.n >= 2 ? late : null, 'interval', 'interval > 1,5 x interval nominal', dts.length),
    interval: {
      median: dtq(dts.length ? statistics.median(dts) : null, 'median'),
      mean: dtq(dts.length ? statistics.mean(dts) : null, 'rata-rata'),
      p10: dtq(dts.length ? statistics.percentile(dts, 10) : null, 'persentil 10'),
      p90: dtq(dts.length ? statistics.percentile(dts, 90) : null, 'persentil 90'),
      p99: dtq(dts.length ? statistics.percentile(dts, 99) : null, 'persentil 99'),
      max: dtq(dts.length ? statistics.max(dts) : null, 'maksimum')
    },
    gaps: {
      thresholdMs: maxGapMs,
      count: Q(ds.n >= 2 ? gaps.length : null, 'celah', 'interval > integration.maxGapMs (tidak dijembatani integrasi)', dts.length),
      totalDuration: Q(ds.n >= 2 ? gaps.reduce((a, g) => a + g.durationS, 0) : null, 's', 'jumlah durasi celah', gaps.length),
      list: gaps.slice(0, 50),
      truncated: gaps.length > 50
    },
    sequence: {
      mode: seqMode,
      missing: Q(seqMissing, 'paket', seqMode === 'uint8'
        ? 'celah seq perangkat (modulo 256; delta 1..127 dihitung delta-1) di dalam jendela sesi'
        : 'celah seq perangkat (selisih - 1)', seqIdx.length),
      duplicates: Q(seqDup, 'paket', 'seq sama dengan sampel sebelumnya', seqIdx.length),
      outOfOrder: Q(seqOoo, 'paket', 'seq mundur (delta modulo 256 di 128..255)', seqIdx.length),
      wraps: Q(wraps, 'kali', 'jumlah wrap seq 255 -> 0', seqIdx.length),
      lossPct: Q(seqTotal ? (seqMissing / seqTotal) * 100 : null, '%', 'seq hilang / (sampel + seq hilang) x 100', seqIdx.length),
      note: 'Untuk CSV lama, seq hilang dapat berasal dari throttle penulis CSV (bukan kehilangan paket MQTT).'
    },
    deviceReboots: Q(reboots, 'kali', 'uptime_ms turun > 1 s antarsampel', up.filter(isNum).length),
    elapsedBasis: ds.elapsedBasis
  };
}

// ---------------------------------------------------------------- tegangan & sel

function voltageBlock(ds, arr, unit, label) {
  const loadStart = ds.phases.loadStartIdx;
  const loadEnd = ds.phases.loadEndIdx;
  const beforeIdx = loadStart !== null && loadStart > 0 ? lastIdx(arr, 0, loadStart - 1) : null;
  const atStartIdx = loadStart !== null ? firstIdx(arr, loadStart, Math.min(ds.n - 1, loadStart + 2)) : null;
  const atEndIdx = loadEnd !== null ? lastIdx(arr, Math.max(0, loadEnd - 2), loadEnd) : null;
  const afterIdx = loadEnd !== null && loadEnd + 1 < ds.n ? firstIdx(arr, loadEnd + 1, Math.min(ds.n - 1, loadEnd + 3)) : null;
  const mn = extremeIdx(arr, (a, b) => a < b);
  const mx = extremeIdx(arr, (a, b) => a > b);
  const count = arr.filter(isNum).length;
  const m = (what) => `${label}; ${what}`;
  return {
    start: atIdx(ds, arr, firstIdx(arr), unit, m('sampel valid pertama')),
    end: atIdx(ds, arr, lastIdx(arr), unit, m('sampel valid terakhir')),
    min: mn !== null ? Q(arr[mn], unit, m('minimum'), count, { t: iso(ds.t[mn]), elapsedS: ds.elapsedS[mn] }) : unavailable(unit, m('minimum'), 'tidak ada nilai valid'),
    max: mx !== null ? Q(arr[mx], unit, m('maksimum'), count, { t: iso(ds.t[mx]), elapsedS: ds.elapsedS[mx] }) : unavailable(unit, m('maksimum'), 'tidak ada nilai valid'),
    beforeLoadStart: beforeIdx !== null ? atIdx(ds, arr, beforeIdx, unit, m('sampel diam terakhir sebelum beban mulai'))
      : unavailable(unit, m('sampel diam terakhir sebelum beban mulai'), 'tidak ada sampel diam sebelum beban'),
    atLoadStart: atStartIdx !== null ? atIdx(ds, arr, atStartIdx, unit, m('sampel berbeban pertama'))
      : unavailable(unit, m('sampel berbeban pertama'), 'beban tidak terdeteksi'),
    atLoadEnd: atEndIdx !== null ? atIdx(ds, arr, atEndIdx, unit, m('sampel berbeban terakhir'))
      : unavailable(unit, m('sampel berbeban terakhir'), 'beban tidak terdeteksi'),
    afterLoadEnd: afterIdx !== null ? atIdx(ds, arr, afterIdx, unit, m('sampel pertama setelah beban dilepas'))
      : unavailable(unit, m('sampel pertama setelah beban dilepas'), 'beban tidak dilepas di dalam data sesi')
  };
}

function summarizeCells(ds) {
  const d = ds.derived;
  const loadedMask = ds.phases.phase.map((p) => p === PHASES.ACTIVE_DISCHARGE);
  const restMask = ds.phases.phase.map((p, k) => RESTING.has(p) && ds.phases.atRest[k]);
  const endIdx = ds.phases.loadEndIdx !== null ? lastIdx(d.cellDeltaMv, 0, ds.phases.loadEndIdx) : lastIdx(d.cellDeltaMv);
  const endLabel = ds.phases.loadEndIdx !== null ? 'akhir discharge (sampel berbeban terakhir dengan 6 sel valid)' : 'sampel terakhir dengan 6 sel valid (beban tidak terdeteksi)';
  const deltaCount = d.cellDeltaMv.filter(isNum).length;
  const dmax = extremeIdx(d.cellDeltaMv, (a, b) => a > b);
  const dmaxLoaded = extremeIdx(d.cellDeltaMv, (a, b) => a > b, loadedMask);
  const dmaxRest = extremeIdx(d.cellDeltaMv, (a, b) => a > b, restMask);
  const deltaQ = (k, method, mask) => (k !== null
    ? Q(d.cellDeltaMv[k], 'mV', method, mask ? selectValues(d.cellDeltaMv, mask).length : deltaCount,
      { t: iso(ds.t[k]), elapsedS: ds.elapsedS[k], phase: ds.phases.phase[k] })
    : unavailable('mV', method, 'tidak ada sampel dengan 6 sel valid'));

  // Sel terendah paling sering selama ACTIVE_DISCHARGE.
  const counts = [0, 0, 0, 0, 0, 0];
  let total = 0;
  for (let k = 0; k < ds.n; k++) {
    if (!loadedMask[k] || !Number.isInteger(d.cellMinIdx[k])) continue;
    counts[d.cellMinIdx[k] - 1]++;
    total++;
  }
  let lowCell = null;
  counts.forEach((c, i) => { if (c > 0 && (lowCell === null || c > counts[lowCell - 1])) lowCell = i + 1; });

  const perCell = [];
  for (let c = 0; c < 6; c++) {
    const arr = ds.cols.cells[c];
    const mn = extremeIdx(arr, (a, b) => a < b);
    const mx = extremeIdx(arr, (a, b) => a > b);
    const n = arr.filter(isNum).length;
    const m = `tegangan sel ${c + 1} (JK BMS)`;
    perCell.push({
      cell: c + 1,
      start: atIdx(ds, arr, firstIdx(arr), 'V', `${m}; awal`),
      end: atIdx(ds, arr, lastIdx(arr), 'V', `${m}; akhir`),
      atEndOfDischarge: endIdx !== null ? atIdx(ds, arr, endIdx, 'V', `${m}; ${endLabel}`) : unavailable('V', `${m}; akhir discharge`, 'tidak tersedia'),
      min: mn !== null ? Q(arr[mn], 'V', `${m}; minimum`, n, { t: iso(ds.t[mn]), elapsedS: ds.elapsedS[mn] }) : unavailable('V', `${m}; minimum`),
      max: mx !== null ? Q(arr[mx], 'V', `${m}; maksimum`, n, { t: iso(ds.t[mx]), elapsedS: ds.elapsedS[mx] }) : unavailable('V', `${m}; maksimum`)
    });
  }

  return {
    endOfDischarge: endIdx !== null ? {
      min: Q(d.cellMin[endIdx], 'V', `sel minimum pada ${endLabel}`, 6, { cell: d.cellMinIdx[endIdx], t: iso(ds.t[endIdx]), elapsedS: ds.elapsedS[endIdx] }),
      max: Q(d.cellMax[endIdx], 'V', `sel maksimum pada ${endLabel}`, 6, { cell: d.cellMaxIdx[endIdx], t: iso(ds.t[endIdx]), elapsedS: ds.elapsedS[endIdx] }),
      delta: Q(d.cellDeltaMv[endIdx], 'mV', `ΔV sel (maks - min) pada ${endLabel}`, 6, { t: iso(ds.t[endIdx]), elapsedS: ds.elapsedS[endIdx] })
    } : {
      min: unavailable('V', 'sel minimum akhir discharge', 'tidak ada sampel dengan 6 sel valid'),
      max: unavailable('V', 'sel maksimum akhir discharge', 'tidak ada sampel dengan 6 sel valid'),
      delta: unavailable('mV', 'ΔV sel akhir discharge', 'tidak ada sampel dengan 6 sel valid')
    },
    deltaMax: deltaQ(dmax, 'ΔV sel maksimum seluruh sesi (butuh 6 sel valid)'),
    deltaMaxUnderLoad: deltaQ(dmaxLoaded, 'ΔV sel maksimum saat ACTIVE_DISCHARGE (didominasi jatuh tegangan resistif, bukan ketidakseimbangan SoC)', loadedMask),
    deltaMaxAtRest: deltaQ(dmaxRest, 'ΔV sel maksimum saat diam (REST_BEFORE/RECOVERY, |I| < analysis.restCurrentA)', restMask),
    lowestCellMostFrequent: {
      cell: lowCell,
      count: Q(lowCell ? counts[lowCell - 1] : null, 'sampel', 'jumlah sampel ACTIVE_DISCHARGE dengan sel ini sebagai minimum', total),
      share: Q(lowCell && total ? (counts[lowCell - 1] / total) * 100 : null, '%', 'porsi sampel ACTIVE_DISCHARGE dengan sel ini sebagai minimum', total),
      countsPerCell: counts
    },
    perCell,
    note: 'ΔV saat beban didominasi resistansi internal/sambungan (S05: 0,476 V saat beban, <= 24 mV ±70 s setelah beban dilepas); jangan dibaca sebagai ketidakseimbangan SoC.'
  };
}

// ---------------------------------------------------------------- arus, rasio, teoritis

function channelArray(ds, ch) {
  return ds.cols[ch.col];
}

function summarizeCurrents(ds) {
  const active = ds.phases.phase.map((p) => p === PHASES.ACTIVE_DISCHARGE);
  const out = {};
  for (const ch of CURRENT_CHANNELS) {
    const arr = channelArray(ds, ch);
    const vals = selectValues(arr, active);
    const available = arr.some(isNum);
    out[ch.id] = {
      label: ch.label,
      kind: ch.kind,
      available,
      ...describeQuantity(vals, 'A', `arus ${ch.label} saat ACTIVE_DISCHARGE (discharge negatif)`)
    };
    if (!available) out[ch.id].note = ch.id === 'theoretical'
      ? 'Arus teoritis tidak tersedia (jumlah wirewound sesi tidak diketahui atau model tidak berlaku).'
      : 'Kanal tidak tersedia pada data sesi ini.';
  }
  return {
    phaseScope: PHASES.ACTIVE_DISCHARGE,
    signConvention: 'discharge negatif, charge positif',
    channels: out
  };
}

function summarizeComparison(ds) {
  const st = ds.steady;
  const ratio = [];
  const diff = [];
  for (let k = 0; k < ds.n; k++) {
    if (!st.mask[k]) continue;
    const ina = st.ina[k];
    const bms = st.bms[k];
    if (!isNum(ina) || !isNum(bms)) continue;
    diff.push(ina - bms);
    if (Math.abs(ina) >= ds.derived.minComparisonCurrentA) ratio.push(bms / ina);
  }
  const p = st.params;
  return {
    steadyWindow: {
      minSamples: p.minSamples,
      maxStepA: p.maxStepA,
      excludeAroundStepSamples: p.excludeAround,
      samples: Q(st.count, 'sampel', 'sampel ACTIVE_DISCHARGE di jendela stabil', st.count),
      runs: Q(st.runs.length, 'run', 'jumlah run stabil bersambung', st.runs.length),
      changePoints: Q(st.changePoints.length, 'titik', 'titik ubah (|ΔI| >= maxStepA, pergantian fase, celah waktu)', ds.n)
    },
    ratioBmsOverIna: describeQuantity(ratio, 'rasio',
      `I_BMS / I_INA pada jendela stabil, |I_INA| >= ${ds.derived.minComparisonCurrentA} A`, { percentiles: true }),
    differenceInaMinusBms: describeQuantity(diff, 'A', 'I_INA - I_BMS (terkalibrasi) pada jendela stabil', { percentiles: true }),
    note: 'Rasio/selisih menggambarkan perbedaan dua sensor; tanpa alat ukur acuan tidak dapat disimpulkan sensor mana yang benar. INA dan BMS tidak pernah dirata-ratakan.'
  };
}

function summarizeTheoretical(ds) {
  const L = ds.load;
  const eq = L.equivalent;
  const active = ds.phases.phase.map((p) => p === PHASES.ACTIVE_DISCHARGE);
  const steadyActive = ds.steady.mask;
  let reason = null;
  if (L.theoreticalSource === 'none') {
    reason = !L.wirewoundCount
      ? 'Jumlah wirewound sesi tidak diketahui; arus teoritis tidak dihitung (tidak ada asumsi 0,4C = 2WW).'
      : (L.equivalentError || 'Model beban tidak dapat dihitung.');
  }
  const dev = (arrPct, arrA, label) => ({
    percent: describeQuantity(selectValues(arrPct, steadyActive), '%',
      `(|I_${label}| - |I_teoritis|) / |I_teoritis| x 100 pada jendela stabil`),
    absolute: describeQuantity(selectValues(arrA, steadyActive), 'A',
      `|I_${label}| - |I_teoritis| pada jendela stabil`)
  });
  return {
    available: L.theoreticalSource !== 'none',
    source: L.theoreticalSource,
    reason,
    voltageBasis: L.voltageBasis,
    voltageBasisNote: L.voltageBasisNote,
    wirewoundCount: L.wirewoundCount,
    resistorNominalOhm: Q(L.resistorNominalOhm, 'Ω', L.resistorNominalSource === 'session'
      ? 'resistansi nominal per resistor (metadata sesi)' : 'resistansi nominal per resistor (config.load.resistorNominalOhm)', 1),
    nominalEquivalentOhm: eq ? Q(eq.nominalEquivalentOhm, 'Ω', 'R_nominal / N', 1) : unavailable('Ω', 'R_nominal / N', reason || 'tidak tersedia'),
    equivalentOhm: eq ? Q(eq.equivalentOhm, 'Ω', `R_eq dipakai model (basis ${eq.basis})`, 1, { basis: eq.basis }) : unavailable('Ω', 'R_eq dipakai model', reason || 'tidak tersedia'),
    measuredEquivalentOhm: eq && eq.basis !== 'nominal' ? Q(eq.equivalentOhm, 'Ω', `R_eq terukur (basis ${eq.basis})`, 1)
      : unavailable('Ω', 'R_eq terukur', 'tidak ada pengukuran resistansi pada metadata sesi'),
    activeSamplesWithTheoretical: Q(selectValues(ds.cols.iTheo, active).length, 'sampel', 'sampel ACTIVE_DISCHARGE dengan arus teoritis', ds.n),
    deviation: {
      ina: dev(ds.derived.devPctIna, ds.derived.devAIna, 'INA'),
      bms: dev(ds.derived.devPctBms, ds.derived.devABms, 'BMS'),
      selected: dev(ds.derived.devPctSel, ds.derived.devASel, 'terpilih')
    },
    note: 'Arus/daya teoritis = model beban resistansi konstan (V_pack / R_eq), bukan pengukuran, dan tidak pernah menjadi arus terpilih.'
  };
}

// ---------------------------------------------------------------- energi, daya, C-rate, R semu

function summarizeEnergy(ds) {
  const channels = {};
  const storedMap = {
    ina_cal: { ah: ds.stored.ahIna, wh: ds.stored.whIna, ahCharge: ds.stored.ahChargeIna, label: 'ah_ina / wh_ina' },
    bms_cal: { ah: ds.stored.ahBms, wh: ds.stored.whBms, ahCharge: ds.stored.ahChargeBms, label: 'ah_bms / wh_bms' },
    selected: { ah: ds.stored.ahDischarge, wh: ds.stored.whDischarge, ahCharge: ds.stored.ahCharge, label: 'ah_discharge / wh_discharge' }
  };
  for (const ch of CURRENT_CHANNELS) {
    const e = ds.energy[ch.id];
    const base = { label: ch.label, kind: ch.kind, available: Boolean(e && e.available) };
    if (!e || !e.available) {
      const why = ch.id === 'theoretical' ? 'arus teoritis tidak tersedia' : 'kanal arus tidak tersedia';
      channels[ch.id] = {
        ...base,
        ahDischarge: unavailable('Ah', 'integrasi trapesium', why),
        whDischarge: unavailable('Wh', 'integrasi trapesium', why)
      };
      continue;
    }
    const r = e.result;
    const q = r.quality;
    const integrated = q.integratedDurationS > 0;
    const whOk = integrated && q.energyMissingDurationS < q.integratedDurationS;
    const meth = `integrasi ulang trapesium (domain/energy) arus ${ch.label}, maxGap ${q.maxGapMs} ms, deadband ${q.deadbandA} A`;
    const methWh = `${meth}; V = tegangan pack terpilih`;
    const nInt = q.validSamples;
    const ahNote = integrated ? undefined : { note: 'tidak ada interval terintegrasi' };
    const entry = {
      ...base,
      ahDischarge: Q(integrated ? r.ahDischarge : null, 'Ah', meth, nInt, ahNote),
      ahCharge: Q(integrated ? r.ahCharge : null, 'Ah', meth, nInt, ahNote),
      ahNet: Q(integrated ? r.ahNet : null, 'Ah', `${meth}; net = charge - discharge`, nInt, ahNote),
      whDischarge: Q(whOk ? r.whDischarge : null, 'Wh', methWh, q.validPowerSamples ?? nInt, whOk ? undefined : { note: 'tegangan tidak tersedia' }),
      whCharge: Q(whOk ? r.whCharge : null, 'Wh', methWh, nInt),
      whNet: Q(whOk ? r.whNet : null, 'Wh', `${methWh}; net = charge - discharge`, nInt),
      coveragePct: Q(q.coveragePct, '%', 'durasi terintegrasi / (terintegrasi + hilang) x 100', q.totalSamples),
      integratedDuration: Q(q.integratedDurationS, 's', 'durasi interval yang diintegrasikan', q.totalSamples),
      missingDuration: Q(q.missingDurationS, 's', 'durasi interval hilang (celah > maxGap atau arus tidak valid)', q.totalSamples),
      excludedDuration: Q(q.excludedDurationS, 's', 'durasi jeda yang disengaja (pause) yang dikecualikan', q.totalSamples),
      gapCount: Q(q.gapCount, 'celah', 'interval > maxGap yang tidak dijembatani', q.totalSamples),
      missingStatus: q.missingStatus,
      estimatedMissingAh: Q(q.estimatedMissingAhDischarge, 'Ah',
        'ESTIMASI arus rata-rata kedua ujung celah x durasi celah; TIDAK termasuk total terukur', q.gapCount),
      averageDischargePower: Q(r.avgDischargePowerW, 'W', 'Wh discharge / jam terintegrasi (energi)', nInt),
      peakDischargePower: Q(r.maxDischargePowerW, 'W', 'maksimum V x I discharge per sampel', q.validPowerSamples)
    };
    const st = storedMap[ch.id];
    if (st) {
      const cmp = (calc, stored, unit, what) => {
        const ok = isNum(calc) && isNum(stored);
        return {
          stored: isNum(stored) ? Q(stored, unit, `nilai kumulatif tersimpan terakhir (${st.label})`, 1)
            : unavailable(unit, `nilai kumulatif tersimpan (${st.label})`, 'tidak ada nilai tersimpan (baris lama: integrasi tidak berjalan)'),
          difference: Q(ok ? calc - stored : null, unit, `${what} hitung ulang - tersimpan`, ok ? 1 : 0),
          differencePct: Q(ok && stored !== 0 ? ((calc - stored) / Math.abs(stored)) * 100 : null, '%', `(${what} hitung ulang - tersimpan) / |tersimpan| x 100`, ok ? 1 : 0)
        };
      };
      entry.storedComparison = {
        ahDischarge: cmp(entry.ahDischarge.value, st.ah, 'Ah', 'Ah discharge'),
        whDischarge: cmp(entry.whDischarge.value, st.wh, 'Wh', 'Wh discharge')
      };
    }
    channels[ch.id] = entry;
  }
  return {
    method: 'Trapesium berbasis timestamp sampel; null tidak dianggap 0; interval > maxGap tidak dijembatani; Ah/Wh discharge positif.',
    maxGapMs: ds.energyParams.maxGapMs,
    deadbandA: ds.energyParams.deadbandA,
    voltageForWh: ds.energyParams.voltage,
    pauseIntervals: ds.energyParams.pauseIntervals,
    channels
  };
}

function summarizePower(ds) {
  const active = ds.phases.phase.map((p) => p === PHASES.ACTIVE_DISCHARGE);
  const sel = selectValues(ds.derived.power, active).map((p) => -p);
  const th = selectValues(ds.derived.powerTheo, active).map((p) => -p);
  const block = (vals, label, method) => ({
    averageDischarge: Q(vals.length ? statistics.mean(vals) : null, 'W', `rata-rata besaran daya discharge ${label} saat ACTIVE_DISCHARGE (${method})`, vals.length),
    peakDischarge: Q(vals.length ? statistics.max(vals) : null, 'W', `maksimum besaran daya discharge ${label} saat ACTIVE_DISCHARGE (${method})`, vals.length),
    minDischarge: Q(vals.length ? statistics.min(vals) : null, 'W', `minimum besaran daya discharge ${label} saat ACTIVE_DISCHARGE (${method})`, vals.length)
  });
  return {
    selected: block(sel, 'terpilih', ds.derived.powerSource === 'stored' ? 'power_w tersimpan, P = V x I server' : 'V_pack terpilih x I_terpilih'),
    theoretical: ds.load.theoreticalSource === 'none'
      ? { note: 'Daya teoritis tidak tersedia (jumlah wirewound tidak diketahui).' }
      : block(th, 'teoritis (model)', 'V_pack^2 / R_eq'),
    signNote: 'Daya bertanda negatif saat discharge di data; ringkasan ini melaporkan besarannya (positif).'
  };
}

function summarizeCRate(ds) {
  const cap = ds.load.capacityAh;
  const active = ds.phases.phase.map((p) => p === PHASES.ACTIVE_DISCHARGE);
  const out = {};
  for (const ch of CURRENT_CHANNELS) {
    const arr = channelArray(ds, ch);
    const vals = [];
    for (let k = 0; k < ds.n; k++) {
      if (!active[k]) continue;
      const c = loadModel.cRate(arr[k], cap);
      if (isNum(c)) vals.push(c);
    }
    const m = `|I ${ch.label}| / Q_eff saat ACTIVE_DISCHARGE`;
    out[ch.id] = {
      label: ch.label,
      kind: ch.kind,
      mean: Q(vals.length ? statistics.mean(vals) : null, 'C', `${m}; rata-rata`, vals.length),
      median: Q(vals.length ? statistics.median(vals) : null, 'C', `${m}; median`, vals.length),
      max: Q(vals.length ? statistics.max(vals) : null, 'C', `${m}; maksimum`, vals.length)
    };
  }
  return {
    capacityAh: Q(cap, 'Ah', ds.load.capacitySource === 'session' ? 'kapasitas efektif (metadata sesi)' : 'kapasitas efektif (config.battery.effectiveCapacityAh)', 1),
    channels: out
  };
}

function summarizeApparentResistance(ds) {
  const st = ds.steady.mask;
  const rIna = selectValues(ds.derived.rIna, st);
  const rBms = selectValues(ds.derived.rBms, st);
  const eq = ds.load.equivalent;
  const medIna = rIna.length ? statistics.median(rIna) : null;
  const medBms = rBms.length ? statistics.median(rBms) : null;
  const devPct = (r, ref) => (isNum(r) && isNum(ref) && ref > 0 ? ((r - ref) / ref) * 100 : null);
  const minI = ds.derived.minComparisonCurrentA;
  const steps = ds.loadSteps.steps;
  const multi = steps.filter((s) => !s.short).length > 1;
  return {
    voltageBasis: 'V_pack terminal (INA, fallback tegangan terpilih)',
    ina: describeQuantity(rIna, 'Ω', `V_pack / |I_INA| pada jendela stabil, |I| >= ${minI} A`, { percentiles: true }),
    bms: describeQuantity(rBms, 'Ω', `V_pack / |I_BMS| pada jendela stabil, |I| >= ${minI} A`, { percentiles: true }),
    nominalEquivalentOhm: eq ? Q(eq.nominalEquivalentOhm, 'Ω', 'R_nominal / N', 1) : unavailable('Ω', 'R_nominal / N', 'jumlah wirewound sesi tidak diketahui'),
    measuredEquivalentOhm: eq && eq.basis !== 'nominal' ? Q(eq.equivalentOhm, 'Ω', `R_eq terukur (basis ${eq.basis})`, 1)
      : unavailable('Ω', 'R_eq terukur', 'tidak ada pengukuran resistansi'),
    deviationFromNominalPctIna: Q(eq && !multi ? devPct(medIna, eq.nominalEquivalentOhm) : null, '%',
      '(median R semu INA - R_eq nominal) / R_eq nominal x 100', rIna.length,
      multi ? { note: 'Beberapa langkah beban dalam sesi; bandingkan per langkah.' } : undefined),
    deviationFromNominalPctBms: Q(eq && !multi ? devPct(medBms, eq.nominalEquivalentOhm) : null, '%',
      '(median R semu BMS - R_eq nominal) / R_eq nominal x 100', rBms.length,
      multi ? { note: 'Beberapa langkah beban dalam sesi; bandingkan per langkah.' } : undefined),
    note: 'R semu adalah cek konsistensi model beban (termasuk resistansi kabel/MOSFET/sambungan), bukan penentu sensor yang benar.'
  };
}

function summarizeLoadSteps(ds) {
  const steps = ds.loadSteps.steps;
  const rNom = ds.loadSteps.resistorNominalOhm;
  return {
    count: steps.filter((s) => !s.short).length,
    totalDetected: steps.length,
    resistorNominalOhm: Q(rNom, 'Ω', 'R nominal per resistor untuk estimasi N efektif', rNom === null ? 0 : 1),
    method: 'Segmentasi R semu (V_pack/|I_deteksi|) konstan; langkah baru bila |ΔR|/R > ambang selama >= sampel konfirmasi. N efektif = R_nominal / R_semu.',
    steps: steps.map((s) => {
      const extra = { short: s.short, basis: s.basis };
      return {
        index: s.index,
        start: iso(s.startMs),
        end: iso(s.endMs),
        startElapsed: Q(s.startElapsedS, 's', 'awal langkah (elapsed)', 1),
        endElapsed: Q(s.endElapsedS, 's', 'akhir langkah (elapsed)', 1),
        duration: Q(s.durationS, 's', 'durasi langkah', s.nSamples, extra),
        voltageMedian: Q(s.voltageMedianV, 'V', 'median V_pack langkah', s.nUsed),
        currentInaMedian: Q(s.currentInaMedianA, 'A', 'median arus INA langkah', s.nUsed),
        currentBmsMedian: Q(s.currentBmsMedianA, 'A', 'median arus BMS langkah', s.nUsed),
        apparentOhmIna: Q(s.apparentOhmIna, 'Ω', `median V/|I_INA| langkah (${s.basis === 'steady' ? 'jendela stabil' : 'semua sampel berbeban, langkah terlalu pendek untuk jendela stabil'})`, s.nUsed),
        apparentOhmBms: Q(s.apparentOhmBms, 'Ω', `median V/|I_BMS| langkah (${s.basis === 'steady' ? 'jendela stabil' : 'semua sampel berbeban'})`, s.nUsed),
        ratioBmsOverIna: Q(s.ratioBmsOverIna, 'rasio', 'median I_BMS/I_INA langkah', s.nUsed),
        estimatedNIna: Q(s.estimatedNIna, 'resistor', 'ESTIMASI N efektif = R_nominal / R_semu INA (bukan penetapan jumlah wirewound)', s.nUsed),
        estimatedNBms: Q(s.estimatedNBms, 'resistor', 'ESTIMASI N efektif = R_nominal / R_semu BMS (bukan penetapan jumlah wirewound)', s.nUsed),
        conductanceRatioIna: Q(s.conductanceRatioIna, 'rasio', '(1/R_INA langkah) / (1/R_INA langkah pertama)', s.nUsed),
        conductanceRatioBms: Q(s.conductanceRatioBms, 'rasio', '(1/R_BMS langkah) / (1/R_BMS langkah pertama)', s.nUsed),
        transientsRejected: s.transientsRejected
      };
    }),
    note: 'N efektif adalah informasi berlabel ESTIMASI; nilainya bergantung pada sensor arus yang dipakai dan resistansi seri. Jumlah wirewound sesi tidak ditetapkan otomatis.'
  };
}

// ---------------------------------------------------------------- SoC

function summarizeSoc(ds) {
  const c = ds.cols;
  const variant = (arr, label) => ({
    start: atIdx(ds, arr, firstIdx(arr), '%', `${label}; nilai tersimpan pertama`),
    end: atIdx(ds, arr, lastIdx(arr), '%', `${label}; nilai tersimpan terakhir`)
  });
  const s = ds.session;
  const firstBms = firstIdx(c.socBms);
  const init = socDomain.resolveInitialSoc({ manualPct: s.initialSocPct, bmsPct: firstBms !== null ? c.socBms[firstBms] : null });
  const cap = ds.load.capacityAh;
  const recomputed = {};
  for (const id of ['ina_cal', 'bms_cal', 'selected']) {
    const e = ds.energy[id];
    if (!e || !e.available || !isNum(cap) || !(e.result.quality.integratedDurationS > 0)) {
      recomputed[id] = { available: false };
      continue;
    }
    const r = socDomain.coulombCountingSoc({ initialSocPct: init.pct, capacityAh: cap, ahDischarge: e.result.ahDischarge, ahCharge: e.result.ahCharge });
    const m = `Coulomb counting hitung ulang kanal ${id}, Q_eff ${cap} Ah, SoC awal ${init.method}`;
    recomputed[id] = {
      available: true,
      basis: r.basis,
      initial: Q(init.pct, '%', `SoC awal (${init.method})`, init.pct === null ? 0 : 1, init.pct === null ? { note: init.note } : undefined),
      end: Q(r.socPct, '%', m, 1, r.socPct === null ? { note: 'SoC absolut tidak dihitung karena SoC awal tidak diketahui' } : undefined),
      deltaSoc: Q(r.deltaSocPct, '%', `${m}; perubahan SoC relatif`, 1),
      sessionDod: Q(r.sessionDodPct, '%', 'Ah discharge / Q_eff x 100 (DoD sesi)', 1),
      dodEnd: Q(r.dodPct, '%', '100 - SoC akhir (butuh SoC awal)', r.dodPct === null ? 0 : 1),
      outOfRange: r.outOfRange
    };
  }
  return {
    variants: {
      bms: variant(c.socBms, 'SoC JK BMS'),
      ccSelected: variant(c.socCcSelected, 'SoC Coulomb counting kanal terpilih (processor)'),
      ccIna: variant(c.socCcIna, 'SoC Coulomb counting INA (processor)'),
      ccBms: variant(c.socCcBms, 'SoC Coulomb counting BMS (processor)'),
      dod: variant(c.dodPct, 'DoD tersimpan')
    },
    initial: { pct: init.pct, method: init.method, note: init.note },
    recomputed,
    note: 'SoC adalah estimasi Coulomb counting; tidak ada estimasi SoC dari tegangan (kurva OCV-SoC belum diidentifikasi).'
  };
}

// ---------------------------------------------------------------- termal

function summarizeThermal(ds) {
  const th = ds.thermal;
  const ps = th.perSample;
  const mx = extremeIdx(ps.max, (a, b) => a > b);
  const mn = extremeIdx(ps.min, (a, b) => a < b);
  const dmx = extremeIdx(ps.delta, (a, b) => a > b);
  const nMax = ps.max.filter(isNum).length;
  const startAvgIdx = firstIdx(ps.avg);
  const endAvgIdx = lastIdx(ps.avg);
  // Rata-rata awal/akhir dibandingkan pada sampel dengan jumlah kanal layak yang sama.
  const okChannels = th.channels.filter((c) => c.status === 'ok').length;
  let startFull = null; let endFull = null;
  for (let k = 0; k < ds.n; k++) if (ps.count[k] === okChannels && okChannels > 0) { startFull = k; break; }
  for (let k = ds.n - 1; k >= 0; k--) if (ps.count[k] === okChannels && okChannels > 0) { endFull = k; break; }

  let bestRise = null;
  let bestRate = null;
  const perChannel = th.perChannel.map((pc) => {
    const info = th.channels[pc.channel - 1];
    const m = `T${pc.channel}`;
    if (info.status === 'ok') {
      if (isNum(pc.riseToMax) && (bestRise === null || pc.riseToMax > bestRise.v)) bestRise = { v: pc.riseToMax, ch: pc.channel, n: pc.n };
      if (isNum(pc.maxRateCPerMin) && (bestRate === null || pc.maxRateCPerMin > bestRate.v)) bestRate = { v: pc.maxRateCPerMin, ch: pc.channel, t: pc.maxRateTMs, n: pc.n };
    }
    const base = {
      channel: pc.channel,
      status: info.status,
      reasons: info.reasons,
      reasonLabels: info.reasonLabels,
      evidence: info.evidence
    };
    if (info.status !== 'ok') {
      return {
        ...base,
        note: 'Kanal tidak dipakai di statistik (Tmax/kenaikan/ΔT). Nilai mentah tetap tersimpan.',
        rawFirst: Q(pc.raw ? pc.raw.first : null, '°C', `${m} mentah; sampel pertama (informasi)`, pc.raw ? 1 : 0),
        rawLast: Q(pc.raw ? pc.raw.last : null, '°C', `${m} mentah; sampel terakhir (informasi)`, pc.raw ? 1 : 0),
        rawMin: Q(pc.raw ? pc.raw.min : null, '°C', `${m} mentah; minimum (informasi)`, pc.raw ? pc.raw.n : 0),
        rawMax: Q(pc.raw ? pc.raw.max : null, '°C', `${m} mentah; maksimum (informasi)`, pc.raw ? pc.raw.n : 0)
      };
    }
    const atk = (k, v, what) => (k !== null ? Q(v, '°C', `${m} layak; ${what}`, pc.n, { t: iso(ds.t[k]), elapsedS: ds.elapsedS[k] }) : unavailable('°C', `${m}; ${what}`));
    return {
      ...base,
      start: atk(pc.startIdx, pc.start, 'awal'),
      end: atk(pc.endIdx, pc.end, 'akhir'),
      max: atk(pc.maxIdx, pc.max, 'maksimum'),
      min: atk(pc.minIdx, pc.min, 'minimum'),
      riseToMax: Q(pc.riseToMax, '°C', `${m}; maksimum - awal`, pc.n),
      riseToEnd: Q(pc.riseToEnd, '°C', `${m}; akhir - awal`, pc.n),
      maxRate: Q(pc.maxRateCPerMin, '°C/menit', `${m}; kemiringan regresi linier maksimum pada jendela ${th.params.rateWindowS} s`, pc.n,
        isNum(pc.maxRateTMs) ? { t: iso(pc.maxRateTMs), elapsedS: (pc.maxRateTMs - ds.t0) / 1000 } : undefined)
    };
  });

  const reachQ = (idx, thr, what) => {
    if (!isNum(thr)) return unavailable('s', `waktu pertama Tmax kanal layak >= ambang ${what}`, 'ambang tidak dikonfigurasi');
    if (idx === -1 || idx === null) return Q(null, 's', `waktu pertama Tmax kanal layak >= ${thr} °C (${what})`, nMax, { note: 'tidak tercapai', thresholdC: thr });
    return Q(ds.elapsedS[idx], 's', `waktu pertama Tmax kanal layak >= ${thr} °C (${what})`, nMax, { t: iso(ds.t[idx]), thresholdC: thr, channel: ps.maxChannel[idx] });
  };

  return {
    rules: 'Kanal valid & tidak suspect/dikecualikan saja (lihat docs/analysis.md: rest_outlier, initial_outlier, stuck_offset, erratic, loncatan per sampel).',
    channels: perChannel,
    suspectChannels: th.suspectChannels,
    excludedChannels: th.excludedChannels,
    tMax: mx !== null ? Q(ps.max[mx], '°C', 'maksimum suhu kanal layak seluruh sesi', nMax, { channel: ps.maxChannel[mx], t: iso(ds.t[mx]), elapsedS: ds.elapsedS[mx] })
      : unavailable('°C', 'maksimum suhu kanal layak', 'tidak ada kanal suhu layak'),
    tMin: mn !== null ? Q(ps.min[mn], '°C', 'minimum suhu kanal layak seluruh sesi', nMax, { channel: ps.minChannel[mn], t: iso(ds.t[mn]), elapsedS: ds.elapsedS[mn] })
      : unavailable('°C', 'minimum suhu kanal layak', 'tidak ada kanal suhu layak'),
    deltaTMax: dmx !== null ? Q(ps.delta[dmx], '°C', 'ΔT antarsel maksimum (maks - min kanal layak per sampel, >= 2 kanal)', ps.delta.filter(isNum).length,
      { t: iso(ds.t[dmx]), elapsedS: ds.elapsedS[dmx], hot: ps.maxChannel[dmx], cold: ps.minChannel[dmx] })
      : unavailable('°C', 'ΔT antarsel maksimum', 'kurang dari 2 kanal layak'),
    averageStart: startFull !== null ? Q(ps.avg[startFull], '°C', `rata-rata ${okChannels} kanal layak; sampel pertama dengan semua kanal layak`, okChannels, { t: iso(ds.t[startFull]) })
      : atIdx(ds, ps.avg, startAvgIdx, '°C', 'rata-rata kanal layak; sampel pertama'),
    averageEnd: endFull !== null ? Q(ps.avg[endFull], '°C', `rata-rata ${okChannels} kanal layak; sampel terakhir dengan semua kanal layak`, okChannels, { t: iso(ds.t[endFull]) })
      : atIdx(ds, ps.avg, endAvgIdx, '°C', 'rata-rata kanal layak; sampel terakhir'),
    averageRise: Q(startFull !== null && endFull !== null ? ps.avg[endFull] - ps.avg[startFull] : null, '°C',
      'rata-rata akhir - rata-rata awal (kanal layak yang sama)', okChannels),
    maxRise: bestRise ? Q(bestRise.v, '°C', 'kenaikan maksimum - awal terbesar di antara kanal layak', bestRise.n, { channel: bestRise.ch })
      : unavailable('°C', 'kenaikan suhu maksimum', 'tidak ada kanal layak'),
    maxRate: bestRate ? Q(bestRate.v, '°C/menit', `laju pemanasan maksimum (regresi jendela ${th.params.rateWindowS} s) di antara kanal layak`, bestRate.n,
      { channel: bestRate.ch, t: iso(bestRate.t), elapsedS: isNum(bestRate.t) ? (bestRate.t - ds.t0) / 1000 : null })
      : unavailable('°C/menit', 'laju pemanasan maksimum', 'data tidak cukup'),
    warningReached: reachQ(th.warningIdx, th.params.warningC, 'peringatan overTemperature'),
    alarmReached: reachQ(th.alarmIdx, th.params.alarmC, 'alarm overTemperature'),
    note: 'Offset antar-NTC belum dikalibrasi isotermal; ΔT antarsel kecil harus dibaca bersama ketidakpastian sensor.'
  };
}

// ---------------------------------------------------------------- pemulihan tegangan

function nearestIdx(ds, targetMs, fromIdx, toleranceMs) {
  let best = null;
  for (let k = fromIdx; k < ds.n; k++) {
    const d = Math.abs(ds.t[k] - targetMs);
    if (d <= toleranceMs && (best === null || d < Math.abs(ds.t[best] - targetMs))) best = k;
    if (ds.t[k] > targetMs + toleranceMs) break;
  }
  return best;
}

function summarizeRecovery(ds, config) {
  const windowS = (config.analysis && isNum(config.analysis.recoveryWindowS)) ? config.analysis.recoveryWindowS : 600;
  const nominal = isNum(ds.session.samplingIntervalMs) ? ds.session.samplingIntervalMs : ((config.integration && config.integration.expectedIntervalMs) || 1000);
  const tol = Math.max(2000, 2 * nominal);
  const offsets = [10, 60, windowS];
  const events = ds.phases.loadOffEvents.map((ev, i) => {
    const vBefore = ds.derived.loadVoltage[ev.lastLoadedIdx];
    const sBefore = ds.derived.cellSum[ev.lastLoadedIdx];
    const dBefore = ds.derived.cellDeltaMv[ev.lastLoadedIdx];
    const entry = {
      index: i + 1,
      loadOff: iso(ev.tOffMs),
      loadOffElapsedS: ds.elapsedS[ev.firstOffIdx],
      vBefore: Q(vBefore, 'V', 'V_pack (INA) sampel berbeban terakhir', isNum(vBefore) ? 1 : 0),
      cellSumBefore: Q(sBefore, 'V', 'jumlah tegangan sel sampel berbeban terakhir', isNum(sBefore) ? 1 : 0),
      cellDeltaBefore: Q(dBefore, 'mV', 'ΔV sel sampel berbeban terakhir', isNum(dBefore) ? 1 : 0),
      offsets: {}
    };
    for (const off of offsets) {
      const target = ev.tOffMs + off * 1000;
      const j = nearestIdx(ds, target, ev.firstOffIdx, tol);
      const key = `plus${off}s`;
      let note = null;
      if (j === null) note = target > ds.t[ds.n - 1] ? 'data sesi berakhir sebelum titik ini' : 'tidak ada sampel dalam toleransi';
      else if (ds.phases.phase.slice(ev.firstOffIdx, j + 1).some((p) => LOADED.has(p))) note = 'beban tersambung kembali sebelum titik ini';
      const ok = j !== null && note === null;
      const dv = ok && isNum(ds.derived.loadVoltage[j]) && isNum(vBefore) ? ds.derived.loadVoltage[j] - vBefore : null;
      const ds2 = ok && isNum(ds.derived.cellSum[j]) && isNum(sBefore) ? ds.derived.cellSum[j] - sBefore : null;
      entry.offsets[key] = {
        offsetS: off,
        deltaV: Q(dv, 'V', `V_pack(t_lepas + ${off} s) - V_pack sebelum lepas (tanpa fitting model)`, ok ? 1 : 0, note ? { note } : (ok ? { t: iso(ds.t[j]) } : undefined)),
        deltaCellSum: Q(ds2, 'V', `jumlah sel(t_lepas + ${off} s) - sebelum lepas`, ok && ds2 !== null ? 1 : 0, note ? { note } : undefined),
        cellDelta: Q(ok ? ds.derived.cellDeltaMv[j] : null, 'mV', `ΔV sel pada t_lepas + ${off} s`, ok ? 1 : 0, note ? { note } : undefined)
      };
    }
    return entry;
  });
  return {
    windowS,
    toleranceMs: tol,
    events,
    note: events.length ? 'Pemulihan tegangan diukur langsung dari data (tanpa model RC).'
      : 'Beban tidak dilepas di dalam data sesi; pemulihan tegangan tidak dapat dihitung.'
  };
}

// ---------------------------------------------------------------- event & kualitas

function normalizeProtectionEvent(e) {
  const data = parseJson(e.event_json) || {};
  return {
    id: e.id ?? e.event_id ?? data.id ?? null,
    type: e.type ?? data.type ?? null,
    parameter: e.parameter ?? data.parameter ?? null,
    target: e.target ?? data.target ?? null,
    source: e.source ?? e.detected_by ?? data.source ?? null,
    priority: e.priority ?? data.priority ?? null,
    state: e.state ?? data.state ?? null,
    raisedMs: toMs(e.raisedMs ?? e.raised_ms ?? e.started_at ?? data.raisedMs),
    clearedMs: toMs(e.clearedMs ?? e.cleared_ms ?? e.ended_at ?? data.clearedMs),
    actual: e.actual ?? data.actual ?? null,
    threshold: e.threshold ?? data.threshold ?? null,
    unit: e.unit ?? data.unit ?? null,
    message: e.message ?? e.note ?? data.message ?? null
  };
}

function summarizeEvents(ds, protectionEvents, sessionEvents) {
  const list = (protectionEvents || []).map(normalizeProtectionEvent);
  const byType = {};
  const byParameter = {};
  const byTypeParameter = {};
  let legacyInferredTrips = 0;
  for (const e of list) {
    const t = e.type || 'UNKNOWN';
    const p = e.parameter || 'unknown';
    byType[t] = (byType[t] || 0) + 1;
    byParameter[p] = (byParameter[p] || 0) + 1;
    byTypeParameter[`${t}:${p}`] = (byTypeParameter[`${t}:${p}`] || 0) + 1;
    if (t === 'BMS_TRIP' && e.source === 'inferred') legacyInferredTrips++;
  }
  const sev = (sessionEvents || []).map((e) => ({
    kind: e.kind || e.type || 'unknown',
    tMs: toMs(e.t_ms ?? e.tMs),
    message: e.message || null
  }));
  const byKind = {};
  for (const e of sev) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
  const markers = sev.filter((e) => /load_|note|marker/i.test(e.kind)).slice(0, 100).map((e) => ({
    kind: e.kind,
    t: iso(e.tMs),
    elapsedS: isNum(e.tMs) && isNum(ds.t0) ? (e.tMs - ds.t0) / 1000 : null,
    message: e.message
  }));
  const notes = [];
  if (legacyInferredTrips) {
    notes.push(`${legacyInferredTrips} event BMS_TRIP lama bersumber 'inferred' (inferensi, bukan bit alarm JK BMS); forensik menunjukkan trip tersebut palsu.`);
  }
  return {
    protection: {
      total: Q(list.length, 'event', 'jumlah event proteksi/alarm sesi', list.length),
      byType,
      byParameter,
      byTypeParameter,
      list: list.slice(0, 200).map((e) => ({
        ...e,
        raised: iso(e.raisedMs),
        cleared: iso(e.clearedMs),
        raisedElapsedS: isNum(e.raisedMs) && isNum(ds.t0) ? (e.raisedMs - ds.t0) / 1000 : null
      })),
      truncated: list.length > 200
    },
    session: {
      total: Q(sev.length, 'event', 'jumlah event sesi (marker, status, perpindahan sumber, celah, restart)', sev.length),
      byKind,
      markers
    },
    notes
  };
}

function summarizeQuality(ds) {
  const c = ds.cols;
  const count = (arr) => arr.filter(isNum).length;
  const n = ds.n;
  const reasonCounts = {};
  for (const r of ds.phases.reasons) if (r) reasonCounts[r] = (reasonCounts[r] || 0) + 1;
  const incompleteCells = ds.derived.cellDeltaMv.filter((v) => !isNum(v)).length;
  const legacyRows = n > 0 && c.phaseStored.every((p) => p === null) &&
    c.ahDischarge.every((v) => !isNum(v)) && c.tempValidMask.every((v) => v === null);
  return {
    dataQualityCounts: ds.quality.dataQualityCounts,
    flagCounts: ds.quality.flagCounts,
    currentSourceCounts: ds.quality.currentSourceCounts,
    calibrationVersions: { ina: ds.quality.calVersionIna, bms: ds.quality.calVersionBms },
    originCounts: ds.quality.originCounts,
    fallbackSamples: Q(ds.quality.fallbackSamples, 'sampel', 'sampel dengan fallback sumber arus aktif', n),
    missing: {
      inaCurrent: Q(n - count(ds.derived.inaBest), 'sampel', 'sampel tanpa arus INA', n),
      bmsCurrent: Q(n - count(ds.derived.bmsBest), 'sampel', 'sampel tanpa arus BMS', n),
      selectedCurrent: Q(n - count(c.iSelected), 'sampel', 'sampel tanpa arus terpilih', n),
      packVoltageIna: Q(n - count(c.packIna), 'sampel', 'sampel tanpa tegangan pack INA', n),
      cellsIncomplete: Q(incompleteCells, 'sampel', 'sampel dengan < 6 tegangan sel valid', n)
    },
    implausible: {
      cellValues: Q(ds.quality.cellImplausible, 'nilai', 'tegangan sel di luar validation.cellVoltage (diperlakukan null)', n * 6),
      packVoltageIna: Q(ds.quality.packInaImplausible, 'sampel', 'V_INA di luar validation.packVoltage (diperlakukan null)', n),
      packVoltageSelected: Q(ds.quality.packSelectedImplausible, 'sampel', 'V terpilih di luar validation.packVoltage (diperlakukan null)', n),
      temperatureOutOfRange: ds.quality.tempOutOfRange
    },
    phaseInvalidReasons: reasonCounts,
    temperatureSensors: ds.thermal.channels.map((ch) => ({ channel: ch.channel, status: ch.status, reasons: ch.reasons, reasonLabels: ch.reasonLabels })),
    legacyRows,
    notes: legacyRows ? ['Baris lama tanpa kolom V2 (fase, energi, mask suhu): fase, energi, dan kesehatan sensor dihitung ulang oleh analisis.'] : []
  };
}

// ---------------------------------------------------------------- peringatan tingkat sesi

function buildWarnings(ds, parts) {
  const w = [];
  const s = ds.session;
  if (ds.n === 0) w.push({ code: 'NO_SAMPLES', message: 'Sesi tidak memiliki sampel; ringkasan berisi nilai null.' });
  if (s.origin === 'simulated') w.push({ code: 'SIMULATED', message: 'DATA SIMULASI — bukan hasil eksperimen.' });
  if (s.status === 'reprocessed') w.push({ code: 'REPROCESSED', message: 'REPROCESSED DATA — sesi hasil impor/pengolahan ulang data lama.' });
  if (s.status === 'running' || s.status === 'paused') w.push({ code: 'SESSION_ACTIVE', message: 'Sesi masih berjalan; ringkasan bersifat sementara dan tidak disimpan ke cache.' });
  if (!s.wirewoundCount) w.push({ code: 'WIREWOUND_UNKNOWN', message: 'Jumlah wirewound sesi tidak diketahui: arus/daya teoritis dan R_eq nominal tidak dihitung (tidak ada asumsi 0,4C/0,6C/0,8C = 2/4/6 WW).' });
  if (s.legacy && (s.legacy.cRate || isNum(s.legacy.currentSetpointA))) {
    w.push({
      code: 'LEGACY_SETPOINT_IGNORED',
      message: `Metadata lama menyebut ${s.legacy.cRate || '-'} / ${isNum(s.legacy.currentSetpointA) ? `${s.legacy.currentSetpointA} A` : '-'}; pengujian memakai beban resistansi konstan sehingga setpoint arus lama tidak dipakai dalam analisis.`
    });
  }
  const steps = ds.loadSteps.steps.filter((x) => !x.short);
  if (steps.length > 1) {
    w.push({ code: 'MULTIPLE_LOAD_STEPS', message: `Terdeteksi ${steps.length} langkah beban (R semu berbeda) dalam satu sesi; statistik arus/C-rate sesi mencampur beberapa langkah — gunakan tabel langkah beban.` });
  }
  for (const ch of ds.thermal.channels) {
    if (ch.status === 'suspect') w.push({ code: 'TEMP_SUSPECT', message: `T${ch.channel} suspect (${ch.reasonLabels.join('; ')}); dikecualikan dari Tmax/kenaikan/ΔT.`, channel: ch.channel });
  }
  for (const id of ['selected', 'ina_cal', 'bms_cal']) {
    const e = ds.energy[id];
    if (e && e.available && ['MODERATE', 'SIGNIFICANT'].includes(e.result.quality.missingStatus)) {
      w.push({ code: 'ENERGY_COVERAGE', message: `Cakupan integrasi kanal ${id} ${e.result.quality.coveragePct.toFixed(1)} % (${e.result.quality.missingStatus}); Ah/Wh adalah batas bawah terukur.`, channel: id });
    }
  }
  if (ds.phases.loadStartIdx === null && ds.n > 0) w.push({ code: 'NO_LOAD_DETECTED', message: 'Beban tidak terdeteksi pada sesi ini (arus di bawah ambang aktif).' });
  if (parts.recovery && parts.recovery.events.length === 0 && ds.phases.loadStartIdx !== null) {
    w.push({ code: 'LOAD_STILL_ON_AT_END', message: 'Beban masih aktif pada sampel terakhir sesi; pemulihan tegangan tidak dapat dihitung dari data sesi.' });
  }
  return w;
}

// ---------------------------------------------------------------- utama

/**
 * @param {object} ds                 dataset dari buildDataset
 * @param {object} config
 * @param {object} [opts]             { protectionEvents, sessionEvents, now }
 */
function buildSummary(ds, config, opts = {}) {
  const s = ds.session;
  const parts = {};
  parts.durations = summarizeDurations(ds);
  parts.sampling = summarizeSampling(ds, config);
  parts.packVoltage = {
    ina: voltageBlock(ds, ds.cols.packIna, 'V', 'tegangan pack INA226 (terminal)'),
    cellSum: voltageBlock(ds, ds.derived.cellSum, 'V', 'jumlah tegangan sel JK BMS (total BMS bila tersedia, else Σ6 sel)'),
    selected: voltageBlock(ds, ds.cols.packSelected, 'V', 'tegangan pack terpilih')
  };
  parts.cells = summarizeCells(ds);
  parts.current = summarizeCurrents(ds);
  parts.comparison = summarizeComparison(ds);
  parts.theoretical = summarizeTheoretical(ds);
  parts.energy = summarizeEnergy(ds);
  parts.power = summarizePower(ds);
  parts.cRate = summarizeCRate(ds);
  parts.apparentResistance = summarizeApparentResistance(ds);
  parts.loadSteps = summarizeLoadSteps(ds);
  parts.soc = summarizeSoc(ds);
  parts.thermal = summarizeThermal(ds);
  parts.recovery = summarizeRecovery(ds, config);
  parts.events = summarizeEvents(ds, opts.protectionEvents, opts.sessionEvents);
  parts.dataQuality = summarizeQuality(ds);

  const now = opts.now ? new Date(opts.now) : new Date();
  return {
    schema: SUMMARY_SCHEMA,
    analysisVersion: ANALYSIS_VERSION,
    processingVersion: (config.meta && config.meta.processingVersion) || null,
    computedAt: now.toISOString(),
    session: {
      id: s.id,
      label: sessionLabel(s),
      status: s.status,
      origin: s.origin,
      testType: s.testType,
      wirewoundCount: s.wirewoundCount,
      loadProfile: s.loadProfile,
      workingFluid: s.workingFluid,
      workingFluidLabel: s.workingFluidLabel,
      cellSpacingMm: s.cellSpacingMm,
      repetition: s.repetition,
      repetitionLabel: s.repetitionLabel,
      operator: s.operator,
      startedAt: iso(s.startedMs),
      stoppedAt: iso(s.stoppedMs),
      firstSample: ds.n ? iso(ds.t[0]) : null,
      lastSample: ds.n ? iso(ds.t[ds.n - 1]) : null,
      currentSourcePrimary: s.currentSourcePrimary,
      excludedTemperatureChannels: s.excludedTemperatureChannels,
      legacy: { cRate: s.legacy.cRate || null, currentSetpointA: s.legacy.currentSetpointA ?? null, targetDurationMin: s.legacy.targetDurationMin ?? null },
      fileName: s.fileName,
      importId: s.importId
    },
    ...parts,
    warnings: buildWarnings(ds, parts)
  };
}

/** Baris datar ringkasan (untuk CSV/XLSX/PDF). */
function flattenSummary(summary) {
  return flattenQuantities(summary).filter((r) => !r.key.startsWith('events.protection.list'));
}

module.exports = { buildSummary, flattenSummary, ANALYSIS_VERSION, SUMMARY_SCHEMA };
