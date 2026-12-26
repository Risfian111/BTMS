'use strict';

/**
 * Perbandingan antarsesi (deskriptif) dan kelompok siap banding.
 *
 * compareDatasets(): resample metrik tiap sesi ke grid bersama
 * (config.analysis.compareGridPoints) menurut sumbu penjajaran
 * elapsed | load_start | ah | soc | energy. Interpolasi linier TIDAK
 * menjembatani dua sampel yang berjarak waktu > config.analysis.compareMaxGapS
 * (hasil null). Statistik per sesi (sampel ACTIVE_DISCHARGE secara bawaan)
 * dan per kelompok (KPI skalar antar-repetisi) memakai domain/statistics.
 * Hasil selalu disertai penafian: perbandingan deskriptif, bukan bukti kausal.
 */

const statistics = require('../domain/statistics');
const { describeQuantity, quantity: Q } = require('./quantity');
const { applyFilter, isValidFilter, FILTERS } = require('./filters');
const { PHASES, LOADED } = require('./phases');
const { sessionLabel } = require('./session-meta');
const { AnalysisError } = require('./errors');

const ALIGN_BY = Object.freeze({
  elapsed: { label: 'Waktu sejak mulai sesi', unit: 's' },
  load_start: { label: 'Waktu sejak beban mulai', unit: 's' },
  ah: { label: 'Kapasitas terdischarge (kanal terpilih)', unit: 'Ah' },
  energy: { label: 'Energi terdischarge (kanal terpilih)', unit: 'Wh' },
  soc: { label: 'SoC estimasi', unit: '%' }
});

const DISCLAIMER = 'Perbandingan deskriptif, bukan bukti kausal: perbedaan antarsesi dapat dipengaruhi ' +
  'kondisi awal (tegangan, SoC, suhu), suhu lingkungan, kalibrasi sensor, resistansi sambungan, dan variasi antar-repetisi.';

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function energyCum(ds, kind) {
  const order = ['selected', 'ina_cal', 'ina_raw', 'bms_cal', 'bms_raw'];
  for (const id of order) {
    const e = ds.energy[id];
    if (e && e.available && e.result.quality.integratedDurationS > 0) {
      return { id, values: kind === 'wh' ? e.cumWh : e.cumAh };
    }
  }
  return null;
}

function riseOfAverage(ds) {
  const avg = ds.thermal.perSample.avg;
  const usable = ds.thermal.usable;
  // Kenaikan rata-rata: rata-rata (T_c(t) - T_c(awal)) kanal layak, sehingga offset antarkanal tidak berpengaruh.
  const base = usable.map((arr) => arr.find(isNum));
  return avg.map((_, k) => {
    let s = 0; let c = 0;
    for (let ch = 0; ch < 6; ch++) {
      const v = usable[ch][k];
      if (isNum(v) && isNum(base[ch])) { s += v - base[ch]; c++; }
    }
    return c ? s / c : null;
  });
}

/** Registri metrik (label Indonesia, satuan, ekstraktor per sampel). */
const METRICS = Object.freeze({
  pack_voltage: { label: 'Tegangan pack (INA, fallback terpilih)', unit: 'V', get: (ds) => ds.derived.loadVoltage },
  pack_voltage_ina: { label: 'Tegangan pack INA226', unit: 'V', get: (ds) => ds.cols.packIna },
  cell_sum: { label: 'Jumlah tegangan sel (JK BMS)', unit: 'V', get: (ds) => ds.derived.cellSum },
  cell_min: { label: 'Tegangan sel minimum', unit: 'V', get: (ds) => ds.derived.cellMin },
  cell_max: { label: 'Tegangan sel maksimum', unit: 'V', get: (ds) => ds.derived.cellMax },
  cell_delta: { label: 'ΔV sel (maks − min)', unit: 'mV', get: (ds) => ds.derived.cellDeltaMv },
  current_selected: { label: 'Arus terpilih', unit: 'A', get: (ds) => ds.cols.iSelected },
  current_ina: { label: 'Arus INA226', unit: 'A', get: (ds) => ds.derived.inaBest },
  current_bms: { label: 'Arus JK BMS', unit: 'A', get: (ds) => ds.derived.bmsBest },
  current_theoretical: { label: 'Arus teoritis (model)', unit: 'A', get: (ds) => ds.cols.iTheo },
  power: { label: 'Daya terpilih', unit: 'W', get: (ds) => ds.derived.power },
  ah_discharged: { label: 'Ah terdischarge (kanal terpilih)', unit: 'Ah', get: (ds) => { const e = energyCum(ds, 'ah'); return e ? e.values : new Array(ds.n).fill(null); } },
  wh_discharged: { label: 'Wh terdischarge (kanal terpilih)', unit: 'Wh', get: (ds) => { const e = energyCum(ds, 'wh'); return e ? e.values : new Array(ds.n).fill(null); } },
  soc_bms: { label: 'SoC JK BMS', unit: '%', get: (ds) => ds.cols.socBms },
  soc_estimated: { label: 'SoC estimasi (Coulomb counting)', unit: '%', get: (ds) => ds.cols.socCcSelected },
  temp_max: { label: 'Suhu maksimum (kanal layak)', unit: '°C', get: (ds) => ds.thermal.perSample.max },
  temp_avg: { label: 'Suhu rata-rata (kanal layak)', unit: '°C', get: (ds) => ds.thermal.perSample.avg },
  temp_rise: { label: 'Kenaikan suhu rata-rata (kanal layak)', unit: '°C', get: riseOfAverage },
  delta_t: { label: 'ΔT antarsel (kanal layak)', unit: '°C', get: (ds) => ds.thermal.perSample.delta },
  r_apparent_ina: { label: 'R semu INA', unit: 'Ω', get: (ds) => ds.derived.rIna },
  r_apparent_bms: { label: 'R semu BMS', unit: 'Ω', get: (ds) => ds.derived.rBms }
});

const DEFAULT_METRICS = Object.freeze(['pack_voltage', 'current_selected', 'temp_max']);

/** KPI skalar dari ringkasan untuk statistik kelompok. */
function pickQ(...qs) {
  for (const q of qs) if (q && q.value !== null && q.value !== undefined) return q;
  return qs.find(Boolean) || null;
}

const KPIS = Object.freeze([
  { id: 'ahDischargeSelected', label: 'Ah discharge (kanal terpilih)', unit: 'Ah', get: (s) => s.energy.channels.selected.ahDischarge },
  { id: 'ahDischargeIna', label: 'Ah discharge INA226', unit: 'Ah', get: (s) => pickQ(s.energy.channels.ina_cal.ahDischarge, s.energy.channels.ina_raw.ahDischarge) },
  { id: 'ahDischargeBms', label: 'Ah discharge JK BMS', unit: 'Ah', get: (s) => pickQ(s.energy.channels.bms_cal.ahDischarge, s.energy.channels.bms_raw.ahDischarge) },
  { id: 'whDischargeSelected', label: 'Wh discharge (kanal terpilih)', unit: 'Wh', get: (s) => s.energy.channels.selected.whDischarge },
  { id: 'durationActive', label: 'Durasi discharge aktif', unit: 's', get: (s) => s.durations.active },
  { id: 'packVoltageAtLoadEnd', label: 'Tegangan pack INA akhir discharge', unit: 'V', get: (s) => s.packVoltage.ina.atLoadEnd },
  { id: 'cellDeltaEnd', label: 'ΔV sel akhir discharge', unit: 'mV', get: (s) => s.cells.endOfDischarge.delta },
  { id: 'currentInaMedian', label: 'Median arus INA (aktif)', unit: 'A', get: (s) => pickQ(s.current.channels.ina_cal.median, s.current.channels.ina_raw.median) },
  { id: 'currentBmsMedian', label: 'Median arus BMS (aktif)', unit: 'A', get: (s) => pickQ(s.current.channels.bms_cal.median, s.current.channels.bms_raw.median) },
  { id: 'cRateIna', label: 'C-rate median INA', unit: 'C', get: (s) => pickQ(s.cRate.channels.ina_cal.median, s.cRate.channels.ina_raw.median) },
  { id: 'cRateBms', label: 'C-rate median BMS', unit: 'C', get: (s) => pickQ(s.cRate.channels.bms_cal.median, s.cRate.channels.bms_raw.median) },
  { id: 'ratioBmsIna', label: 'Rasio BMS/INA (median, stabil)', unit: 'rasio', get: (s) => s.comparison.ratioBmsOverIna.median },
  { id: 'apparentOhmIna', label: 'R semu INA (median, stabil)', unit: 'Ω', get: (s) => s.apparentResistance.ina.median },
  { id: 'apparentOhmBms', label: 'R semu BMS (median, stabil)', unit: 'Ω', get: (s) => s.apparentResistance.bms.median },
  { id: 'powerAverage', label: 'Daya discharge rata-rata', unit: 'W', get: (s) => s.power.selected.averageDischarge },
  { id: 'tMax', label: 'Tmax kanal layak', unit: '°C', get: (s) => s.thermal.tMax },
  { id: 'maxRise', label: 'Kenaikan suhu maksimum', unit: '°C', get: (s) => s.thermal.maxRise },
  { id: 'averageRise', label: 'Kenaikan suhu rata-rata', unit: '°C', get: (s) => s.thermal.averageRise },
  { id: 'deltaTMax', label: 'ΔT antarsel maksimum', unit: '°C', get: (s) => s.thermal.deltaTMax },
  { id: 'maxRate', label: 'Laju pemanasan maksimum', unit: '°C/menit', get: (s) => s.thermal.maxRate }
]);

function compareParams(config = {}) {
  const an = config.analysis || {};
  const w = an.initialConditionWarn || {};
  return {
    gridPoints: Number.isInteger(an.compareGridPoints) && an.compareGridPoints >= 2 ? an.compareGridPoints : 600,
    maxGapS: isNum(an.compareMaxGapS) && an.compareMaxGapS > 0 ? an.compareMaxGapS : 30,
    warn: {
      voltageV: isNum(w.voltageV) ? w.voltageV : 0.1,
      socPct: isNum(w.socPct) ? w.socPct : 5,
      temperatureC: isNum(w.temperatureC) ? w.temperatureC : 3
    }
  };
}

/** Nilai x penjajaran per sampel untuk satu sesi. */
function alignAxis(ds, alignBy, socMode) {
  const n = ds.n;
  if (alignBy === 'elapsed') return { x: ds.elapsedS.slice(), note: null };
  if (alignBy === 'load_start') {
    const k0 = ds.phases.loadStartIdx;
    if (k0 === null) return { x: null, note: 'beban tidak terdeteksi' };
    return { x: ds.t.map((t) => (t - ds.t[k0]) / 1000), note: null };
  }
  if (alignBy === 'ah' || alignBy === 'energy') {
    const e = energyCum(ds, alignBy === 'ah' ? 'ah' : 'wh');
    if (!e) return { x: null, note: 'integrasi arus tidak tersedia' };
    // Hanya fase berbeban agar sumbu kapasitas naik monoton (diam = Ah konstan).
    const x = e.values.map((v, k) => (LOADED.has(ds.phases.phase[k]) && isNum(v) ? v : null));
    return { x, note: e.id !== 'selected' ? `sumbu memakai kanal ${e.id} (arus terpilih tidak tersedia)` : null };
  }
  if (alignBy === 'soc') {
    if (socMode === 'absolute') {
      const stored = ds.cols.socCcSelected;
      if (stored.some(isNum)) return { x: stored.slice(), note: null };
      const init = ds.session.initialSocPct;
      const e = energyCum(ds, 'ah');
      const cap = ds.load.capacityAh;
      if (isNum(init) && e && isNum(cap)) return { x: e.values.map((v) => (isNum(v) ? init - (v / cap) * 100 : null)), note: 'SoC dihitung ulang dari SoC awal manual dan Ah' };
      return { x: null, note: 'SoC absolut tidak tersedia' };
    }
    const e = energyCum(ds, 'ah');
    const cap = ds.load.capacityAh;
    if (!e || !isNum(cap)) return { x: null, note: 'integrasi arus tidak tersedia' };
    return { x: e.values.map((v) => (isNum(v) ? -(v / cap) * 100 : null)), note: 'perubahan SoC relatif (SoC awal tidak diketahui)' };
  }
  throw new AnalysisError('INVALID_ALIGN', `alignBy tidak dikenal: ${alignBy}`, 400);
}

function hasAbsoluteSoc(ds) {
  return ds.cols.socCcSelected.some(isNum) || (isNum(ds.session.initialSocPct) && Boolean(energyCum(ds, 'ah')) && isNum(ds.load.capacityAh));
}

/**
 * Resample (x,y,t) ke grid. Titik diurutkan menaik menurut x; untuk setiap
 * titik grid dipakai pasangan pengapit terdekat; null bila di luar rentang
 * atau bila jarak waktu pasangan pengapit > maxGapMs.
 */
function resample(x, y, t, grid, maxGapMs) {
  const pts = [];
  for (let k = 0; k < x.length; k++) if (isNum(x[k]) && isNum(y[k]) && isNum(t[k])) pts.push([x[k], y[k], t[k]]);
  pts.sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  const out = new Array(grid.length).fill(null);
  if (!pts.length) return out;
  const xmin = pts[0][0];
  const xmax = pts[pts.length - 1][0];
  let i = 0;
  for (let g = 0; g < grid.length; g++) {
    const gx = grid[g];
    if (gx < xmin || gx > xmax) continue;
    while (i + 1 < pts.length && pts[i + 1][0] <= gx) i++;
    const a = pts[i];
    if (a[0] === gx) { out[g] = a[1]; continue; }
    const b = pts[i + 1];
    if (!b || b[0] === a[0]) continue;
    if (Math.abs(b[2] - a[2]) > maxGapMs) continue;
    out[g] = a[1] + (b[1] - a[1]) * ((gx - a[0]) / (b[0] - a[0]));
  }
  return out;
}

function dominant(counts) {
  let best = null;
  for (const [k, v] of Object.entries(counts || {})) if (best === null || v > counts[best]) best = k;
  return best;
}

function initialConditions(summary) {
  const pv = summary.packVoltage;
  const v = pickQ(pv.ina.beforeLoadStart, pv.ina.start, pv.selected.beforeLoadStart, pv.selected.start);
  return {
    voltage: v,
    socPct: Q(summary.soc.initial.pct, '%', `SoC awal (${summary.soc.initial.method})`, summary.soc.initial.pct === null ? 0 : 1),
    temperature: summary.thermal.averageStart
  };
}

function spreadWarning(code, label, unit, threshold, entries) {
  const vals = entries.filter((e) => isNum(e.value));
  if (vals.length < 2) return null;
  const mn = Math.min(...vals.map((e) => e.value));
  const mx = Math.max(...vals.map((e) => e.value));
  if (mx - mn <= threshold) return null;
  return {
    code,
    message: `${label} awal berbeda ${Number((mx - mn).toPrecision(4))} ${unit} (ambang ${threshold} ${unit}); perbedaan hasil dapat dipengaruhi kondisi awal.`,
    spread: mx - mn,
    threshold,
    values: entries.map((e) => ({ sessionId: e.id, value: e.value }))
  };
}

function groupKey(meta, dims) {
  return dims.map((d) => {
    if (d === 'wirewound') return meta.wirewoundCount ? `${meta.wirewoundCount}WW` : 'WW?';
    if (d === 'fluid') return meta.workingFluid || 'fluida?';
    if (d === 'spacing') return isNum(meta.cellSpacingMm) ? `${meta.cellSpacingMm}mm` : 'spacing?';
    if (d === 'repetition') return meta.repetitionLabel || 'R?';
    return '?';
  }).join(' · ');
}

/**
 * @param {Array<{ds:object, summary:object}>} entries
 * @param {object} opts   { alignBy, metrics, filter, scope:'active'|'all', groupBy }
 * @param {object} config
 */
function compareDatasets(entries, opts = {}, config = {}) {
  const alignBy = opts.alignBy || 'elapsed';
  if (!ALIGN_BY[alignBy]) {
    throw new AnalysisError('INVALID_ALIGN', `alignBy harus salah satu dari: ${Object.keys(ALIGN_BY).join(', ')}`, 400);
  }
  const metrics = Array.isArray(opts.metrics) && opts.metrics.length ? opts.metrics : DEFAULT_METRICS.slice();
  const unknown = metrics.filter((m) => !METRICS[m]);
  if (unknown.length) {
    throw new AnalysisError('INVALID_METRIC', `metrik tidak dikenal: ${unknown.join(', ')}. Pilihan: ${Object.keys(METRICS).join(', ')}`, 400);
  }
  const filter = opts.filter || 'none';
  if (!isValidFilter(filter)) throw new AnalysisError('INVALID_FILTER', `filter harus salah satu dari: ${Object.keys(FILTERS).join(', ')}`, 400);
  const scope = opts.scope === 'all' ? 'all' : 'active';
  const groupBy = Array.isArray(opts.groupBy) && opts.groupBy.length ? opts.groupBy : ['wirewound', 'fluid', 'spacing'];
  const p = compareParams(config);
  const warnings = [];

  // Mode SoC: absolut hanya bila SEMUA sesi memiliki SoC absolut.
  let socMode = null;
  if (alignBy === 'soc') {
    socMode = entries.every((e) => hasAbsoluteSoc(e.ds)) ? 'absolute' : 'relative';
    if (socMode === 'relative') {
      warnings.push({ code: 'SOC_RELATIVE', message: 'Tidak semua sesi memiliki SoC awal; penjajaran memakai perubahan SoC relatif (−Ah/Q_eff × 100) untuk semua sesi.' });
    }
  }

  const prepared = entries.map(({ ds, summary }) => {
    const ax = alignAxis(ds, alignBy, socMode);
    return { ds, summary, x: ax.x, axisNote: ax.note };
  });

  // Grid bersama (gabungan rentang).
  let gmin = Infinity;
  let gmax = -Infinity;
  for (const pr of prepared) {
    if (!pr.x) continue;
    for (const v of pr.x) if (isNum(v)) { if (v < gmin) gmin = v; if (v > gmax) gmax = v; }
  }
  const grid = [];
  if (isNum(gmin) && isNum(gmax) && gmax > gmin) {
    for (let g = 0; g < p.gridPoints; g++) grid.push(gmin + ((gmax - gmin) * g) / (p.gridPoints - 1));
  } else if (isNum(gmin)) {
    grid.push(gmin);
  }

  const sessions = prepared.map((pr) => {
    const { ds, summary } = pr;
    const series = {};
    const stats = {};
    const scopeMask = ds.phases.phase.map((ph) => (scope === 'active' ? ph === PHASES.ACTIVE_DISCHARGE : true));
    for (const m of metrics) {
      const def = METRICS[m];
      const raw = def.get(ds);
      const y = applyFilter(raw, ds.t, filter, { maxGapMs: ds.energyParams.maxGapMs });
      series[m] = pr.x ? resample(pr.x, y, ds.t, grid, p.maxGapS * 1000) : grid.map(() => null);
      const vals = [];
      for (let k = 0; k < ds.n; k++) if (scopeMask[k] && isNum(raw[k])) vals.push(raw[k]);
      stats[m] = describeQuantity(vals, def.unit, `${def.label} (${scope === 'active' ? 'sampel ACTIVE_DISCHARGE' : 'semua sampel'}, data mentah)`);
    }
    const kpis = {};
    for (const k of KPIS) kpis[k.id] = k.get(summary) || null;
    const s = ds.session;
    return {
      id: s.id,
      label: sessionLabel(s),
      meta: {
        wirewoundCount: s.wirewoundCount,
        workingFluid: s.workingFluid,
        cellSpacingMm: s.cellSpacingMm,
        repetition: s.repetition,
        repetitionLabel: s.repetitionLabel,
        origin: s.origin,
        status: s.status,
        testType: s.testType
      },
      group: groupKey(s, groupBy),
      axisNote: pr.axisNote,
      initial: initialConditions(summary),
      currentSource: dominant(ds.quality.currentSourceCounts) || s.currentSourcePrimary || null,
      calibration: { ina: dominant(ds.quality.calVersionIna), bms: dominant(ds.quality.calVersionBms) },
      samples: ds.n,
      loadSteps: summary.loadSteps.count,
      series,
      stats,
      kpis
    };
  });

  // Peringatan kondisi awal & kanal.
  const ic = (key) => sessions.map((s) => ({ id: s.id, value: s.initial[key] ? s.initial[key].value : null }));
  const wv = spreadWarning('INITIAL_VOLTAGE_DIFFERS', 'Tegangan pack', 'V', p.warn.voltageV, ic('voltage'));
  const ws = spreadWarning('INITIAL_SOC_DIFFERS', 'SoC', '%', p.warn.socPct, ic('socPct'));
  const wt = spreadWarning('INITIAL_TEMPERATURE_DIFFERS', 'Suhu rata-rata', '°C', p.warn.temperatureC, ic('temperature'));
  for (const w of [wv, ws, wt]) if (w) warnings.push(w);
  for (const [key, label] of [['voltage', 'tegangan awal'], ['socPct', 'SoC awal'], ['temperature', 'suhu awal']]) {
    const missing = sessions.filter((s) => !s.initial[key] || s.initial[key].value === null).map((s) => s.id);
    if (missing.length && sessions.length > 1) {
      warnings.push({ code: 'INITIAL_CONDITION_UNKNOWN', message: `${label} tidak diketahui untuk ${missing.join(', ')}; kesetaraan kondisi awal tidak dapat diperiksa.`, sessions: missing });
    }
  }
  const sources = [...new Set(sessions.map((s) => s.currentSource).filter(Boolean))];
  if (sources.length > 1) {
    warnings.push({ code: 'CURRENT_SOURCE_DIFFERS', message: `Kanal arus terpilih berbeda antarsesi (${sessions.map((s) => `${s.id}: ${s.currentSource || '-'}`).join(', ')}); Ah/arus terpilih tidak sebanding langsung.` });
  }
  for (const ch of ['ina', 'bms']) {
    const versions = [...new Set(sessions.map((s) => s.calibration[ch]).filter((v) => v !== null && v !== undefined))];
    if (versions.length > 1) {
      warnings.push({ code: 'CALIBRATION_DIFFERS', message: `Versi kalibrasi ${ch.toUpperCase()} berbeda antarsesi (${sessions.map((s) => `${s.id}: ${s.calibration[ch] || '-'}`).join(', ')}).`, channel: ch });
    }
  }
  const origins = [...new Set(sessions.map((s) => s.meta.origin).filter(Boolean))];
  if (origins.includes('simulated') && origins.length > 1) {
    warnings.push({ code: 'MIXED_ORIGIN', message: 'Perbandingan mencampur data SIMULASI dan eksperimen; hasil tidak boleh dilaporkan sebagai data eksperimen.' });
  }
  const unknownWw = sessions.filter((s) => !s.meta.wirewoundCount).map((s) => s.id);
  if (unknownWw.length) warnings.push({ code: 'WIREWOUND_UNKNOWN', message: `Jumlah wirewound tidak diketahui: ${unknownWw.join(', ')}.`, sessions: unknownWw });
  const multi = sessions.filter((s) => s.loadSteps > 1).map((s) => s.id);
  if (multi.length) warnings.push({ code: 'MULTIPLE_LOAD_STEPS', message: `Sesi dengan beberapa langkah beban: ${multi.join(', ')}; statistik sesi mencampur langkah.`, sessions: multi });
  const noAxis = prepared.filter((pr) => !pr.x).map((pr) => `${pr.ds.session.id} (${pr.axisNote})`);
  if (noAxis.length) warnings.push({ code: 'ALIGN_UNAVAILABLE', message: `Sumbu ${alignBy} tidak tersedia untuk: ${noAxis.join(', ')}; deret sesi tersebut null.` });

  // Statistik kelompok (KPI antar-sesi dalam kelompok).
  const groupsMap = new Map();
  for (const s of sessions) {
    if (!groupsMap.has(s.group)) groupsMap.set(s.group, []);
    groupsMap.get(s.group).push(s);
  }
  const groups = [...groupsMap.entries()].map(([key, members]) => {
    const kpiStats = {};
    for (const k of KPIS) {
      const vals = members.map((m) => (m.kpis[k.id] ? m.kpis[k.id].value : null));
      kpiStats[k.id] = { label: k.label, ...describeQuantity(vals, k.unit, `${k.label}; antar-sesi dalam kelompok (n = jumlah sesi)`) };
    }
    return {
      key,
      groupBy,
      sessionIds: members.map((m) => m.id),
      repetitions: members.map((m) => m.meta.repetitionLabel),
      kpis: kpiStats
    };
  });

  return {
    alignBy,
    alignLabel: ALIGN_BY[alignBy].label,
    socMode,
    axis: { label: socMode === 'relative' ? 'Perubahan SoC relatif' : ALIGN_BY[alignBy].label, unit: ALIGN_BY[alignBy].unit, gridPoints: grid.length, min: grid.length ? grid[0] : null, max: grid.length ? grid[grid.length - 1] : null },
    grid,
    filter: { id: filter, label: FILTERS[filter].label, filtered: filter !== 'none' },
    scope: scope === 'active' ? PHASES.ACTIVE_DISCHARGE : 'ALL',
    maxGapS: p.maxGapS,
    metrics: metrics.map((m) => ({ id: m, label: METRICS[m].label, unit: METRICS[m].unit })),
    kpiDefinitions: KPIS.map((k) => ({ id: k.id, label: k.label, unit: k.unit })),
    sessions,
    groups,
    warnings,
    disclaimer: DISCLAIMER
  };
}

/**
 * Kelompok siap banding dari daftar sesi ternormalisasi.
 * @param {object[]} sessions  hasil normalizeSession
 * @param {object} config
 */
function buildGroups(sessions, config = {}) {
  const plan = config.testPlan || {};
  const counts = Array.isArray(plan.loadVariantCounts) && plan.loadVariantCounts.length ? plan.loadVariantCounts : [2, 4, 6];
  const reps = Number.isInteger(plan.repetitions) ? plan.repetitions : 3;
  const usable = [];
  const unassigned = [];
  for (const s of sessions) {
    if (!s || !s.id) continue;
    if (s.status === 'running' || s.status === 'paused') { unassigned.push({ id: s.id, label: sessionLabel(s), reason: 'sesi masih berjalan' }); continue; }
    if (!s.wirewoundCount) { unassigned.push({ id: s.id, label: sessionLabel(s), reason: 'jumlah wirewound tidak diketahui (data lama: tidak ditebak dari C-rate)' }); continue; }
    if (!s.workingFluid || !isNum(s.cellSpacingMm)) { unassigned.push({ id: s.id, label: sessionLabel(s), reason: 'fluida kerja atau jarak sel tidak diketahui' }); continue; }
    usable.push(s);
  }
  const entry = (s) => ({ id: s.id, label: sessionLabel(s), wirewoundCount: s.wirewoundCount, repetition: s.repetitionLabel, origin: s.origin, status: s.status });

  // Per kondisi (fluida, spacing, origin): pasangan varian beban.
  const byCond = new Map();
  for (const s of usable) {
    const key = `${s.workingFluid}|${s.cellSpacingMm}|${s.origin || '-'}`;
    if (!byCond.has(key)) byCond.set(key, { fluid: s.workingFluid, spacing: s.cellSpacingMm, origin: s.origin, sessions: [] });
    byCond.get(key).sessions.push(s);
  }
  const pairs = [];
  for (let i = 0; i < counts.length; i++) for (let j = i + 1; j < counts.length; j++) pairs.push([counts[i], counts[j]]);
  const conditions = [...byCond.values()].map((c) => {
    const perCount = {};
    for (const n of counts) perCount[n] = c.sessions.filter((s) => s.wirewoundCount === n).map((s) => s.id);
    const other = c.sessions.filter((s) => !counts.includes(s.wirewoundCount)).map((s) => s.id);
    const comparisons = pairs.map(([a, b]) => ({
      id: `${a}v${b}`,
      label: `${a} WW vs ${b} WW`,
      sessionIds: [...perCount[a], ...perCount[b]],
      ready: perCount[a].length > 0 && perCount[b].length > 0,
      missing: [a, b].filter((n) => !perCount[n].length).map((n) => `${n} WW`)
    }));
    comparisons.push({
      id: 'all',
      label: counts.map((n) => `${n} WW`).join(' vs '),
      sessionIds: counts.flatMap((n) => perCount[n]),
      ready: counts.every((n) => perCount[n].length > 0),
      missing: counts.filter((n) => !perCount[n].length).map((n) => `${n} WW`)
    });
    return {
      key: `${c.fluid} · ${c.spacing} mm${c.origin === 'simulated' ? ' · SIMULASI' : ''}`,
      workingFluid: c.fluid,
      cellSpacingMm: c.spacing,
      origin: c.origin,
      sessionsPerWirewound: perCount,
      customWirewound: other,
      comparisons
    };
  });

  // Repetisi per (WW, fluida, spacing).
  const repMap = new Map();
  for (const s of usable) {
    const key = `${s.wirewoundCount}|${s.workingFluid}|${s.cellSpacingMm}|${s.origin || '-'}`;
    if (!repMap.has(key)) repMap.set(key, []);
    repMap.get(key).push(s);
  }
  const repetitions = [...repMap.values()].map((list) => {
    const s0 = list[0];
    const labels = list.map((s) => s.repetitionLabel).filter(Boolean);
    return {
      key: `${s0.wirewoundCount} WW · ${s0.workingFluid} · ${s0.cellSpacingMm} mm${s0.origin === 'simulated' ? ' · SIMULASI' : ''}`,
      wirewoundCount: s0.wirewoundCount,
      workingFluid: s0.workingFluid,
      cellSpacingMm: s0.cellSpacingMm,
      sessionIds: list.map((s) => s.id),
      repetitions: labels,
      plannedRepetitions: reps,
      complete: new Set(labels).size >= reps,
      sessions: list.map(entry)
    };
  });

  // Variasi fluida (WW & spacing sama) dan variasi spacing (WW & fluida sama).
  const variation = (dimKey, otherKeys) => {
    const m = new Map();
    for (const s of usable) {
      const key = otherKeys.map((k) => s[k]).join('|') + `|${s.origin || '-'}`;
      if (!m.has(key)) m.set(key, []);
      m.get(key).push(s);
    }
    return [...m.values()].map((list) => {
      const values = {};
      for (const s of list) {
        const v = String(s[dimKey]);
        if (!values[v]) values[v] = [];
        values[v].push(s.id);
      }
      const s0 = list[0];
      return {
        key: otherKeys.map((k) => (k === 'wirewoundCount' ? `${s0[k]} WW` : (k === 'cellSpacingMm' ? `${s0[k]} mm` : s0[k]))).join(' · '),
        fixed: Object.fromEntries(otherKeys.map((k) => [k, s0[k]])),
        values,
        sessionIds: list.map((s) => s.id),
        ready: Object.keys(values).length > 1
      };
    });
  };

  return {
    plannedWirewoundCounts: counts,
    plannedRepetitions: reps,
    conditions,
    repetitions,
    byFluid: variation('workingFluid', ['wirewoundCount', 'cellSpacingMm']),
    bySpacing: variation('cellSpacingMm', ['wirewoundCount', 'workingFluid']),
    unassigned,
    note: 'Kelompok hanya memuat sesi dengan jumlah wirewound, fluida, dan jarak sel yang tercatat. Data simulasi dipisahkan dari eksperimen.'
  };
}

module.exports = {
  ALIGN_BY,
  METRICS,
  DEFAULT_METRICS,
  KPIS,
  DISCLAIMER,
  compareParams,
  resample,
  alignAxis,
  compareDatasets,
  buildGroups
};
