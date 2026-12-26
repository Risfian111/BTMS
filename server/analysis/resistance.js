'use strict';

/**
 * ESTIMATED DC RESISTANCE dari langkah beban: R = −ΔV / ΔI.
 *
 * Satu langkah adalah perpindahan antara dua kondisi arus yang stabil (beban
 * dipasang, ditambah, dikurangi, atau dilepas). ΔV dan ΔI adalah selisih
 * rata-rata dua jendela sampel, tepat sebelum dan sesudah langkah itu:
 *
 *   ... stabil [jendela sebelum] x x x | langkah | x x x [jendela sesudah] stabil ...
 *
 * Tiga sampel di setiap sisi (x) dilewati karena arus JK BMS tertinggal 1–3
 * sampel dari INA226. Arus acuan adalah JK BMS karena tegangan sel berasal
 * dari pembacaan alat yang sama. Tanpa arus JK, arus INA226 dipakai dan hanya
 * tegangan pack INA226 yang dihitung.
 *
 * Batas tafsir: nilai ini mencakup resistansi ohmik dan polarisasi beberapa
 * detik pertama pada satu SoC dan temperatur. Ini bukan resistansi internal
 * elektrokimia dan bukan hasil HPPC atau EIS.
 */

const { steadyParams } = require('./steady');
const stats = require('../domain/statistics');

const LABEL = 'ESTIMATED DC RESISTANCE';
const CELLS = [1, 2, 3, 4, 5, 6];
const MIN_VALUES = 3;

function parameters(config) {
  const s = steadyParams(config);
  const r = config.analysis?.dcResistance || {};
  return {
    windowSamples: r.windowSamples ?? 5, minDeltaA: r.minDeltaA ?? 2, maxTransitionS: r.maxTransitionS ?? 15,
    exclude: s.excludeAround, maxStepA: s.maxStepA, maxGapMs: s.maxGapMs
  };
}

/** Kelompok sampel berurutan dengan arus yang hampir tetap, tanpa celah waktu. */
function plateaus(time, current, p) {
  const list = [];
  let previous = null;
  for (let k = 0; k < time.length; k++) {
    if (!Number.isFinite(time[k]) || !Number.isFinite(current[k])) continue;
    const step = Math.max(p.maxStepA, 0.02 * Math.abs(current[k]));
    const dt = previous === null ? Infinity : time[k] - time[previous];
    if (dt <= 0 || dt > p.maxGapMs || Math.abs(current[k] - current[previous]) >= step) list.push([]);
    list.at(-1).push(k);
    previous = k;
  }
  return list.filter((g) => g.length >= p.exclude + p.windowSamples);
}

const difference = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a - b : null);

/** Mean satu besaran pada jendela, null bila nilai sah kurang dari tiga. */
function windowMean(rows, indexes, read) {
  const values = indexes.map((k) => read(rows[k])).filter(Number.isFinite);
  return values.length >= MIN_VALUES ? stats.mean(values) : null;
}

/**
 * @param {object[]} rows  baris hasil research(): arus ternormalisasi, discharge positif
 * @returns {object[]} satu baris per langkah dan besaran
 */
function stepResistance(rows, config) {
  const p = parameters(config);
  const time = rows.map((r) => Date.parse(r.measurement_timestamp || r.timestamp));
  const jk = rows.map((r) => r.bms_current_normalized_a);
  const useJk = plateaus(time, jk, p).length > 1;
  const [source, current] = useJk ? ['JK_BMS', jk] : ['INA226', rows.map((r) => r.current_A)];
  const targets = [
    ...(useJk ? CELLS.map((n) => ['VT0' + n, (r) => r['cell_V' + n]]) : []),
    ...(useJk ? [['SEL_TOTAL', (r) => r.pack_voltage_bms_v]] : []),
    ['PACK_INA226', (r) => r.pack_voltage_ina_v],
    ...(useJk ? [['JALUR_DAYA', (r) => difference(r.pack_voltage_ina_v, r.pack_voltage_bms_v)]] : [])
  ];
  const groups = plateaus(time, current, p);
  const out = [];
  let step = 0;
  for (let g = 1; g < groups.length; g++) {
    const [a, b] = [groups[g - 1], groups[g]];
    if (time[b[0]] - time[a.at(-1)] > p.maxTransitionS * 1000) continue;
    const before = a.slice(-(p.exclude + p.windowSamples), a.length - p.exclude);
    const after = b.slice(p.exclude, p.exclude + p.windowSamples);
    const i0 = stats.mean(before.map((k) => current[k]));
    const i1 = stats.mean(after.map((k) => current[k]));
    if (Math.abs(i1 - i0) < p.minDeltaA) continue;
    step++;
    const rest = config.analysis.restCurrentA;
    const change = Math.abs(i0) < rest ? 'BEBAN_DIPASANG' : Math.abs(i1) < rest ? 'BEBAN_DILEPAS' : 'BEBAN_BERUBAH';
    // Polarisasi bertambah dengan waktu. Hanya estimasi dengan jarak jendela
    // yang mirip yang layak dibandingkan satu sama lain.
    const center = (g) => stats.mean(g.map((k) => time[k]));
    const interval = (center(after) - center(before)) / 1000;
    for (const [target, read] of targets) {
      const v0 = windowMean(rows, before, read);
      const v1 = windowMean(rows, after, read);
      const ohm = v0 === null || v1 === null ? null : -(v1 - v0) / (i1 - i0);
      out.push({
        step, change, target, label: LABEL, current_source: source,
        before_start_s: rows[before[0]].elapsed_s, before_end_s: rows[before.at(-1)].elapsed_s,
        after_start_s: rows[after[0]].elapsed_s, after_end_s: rows[after.at(-1)].elapsed_s,
        window_interval_s: interval, samples_before: before.length, samples_after: after.length,
        current_before_a: i0, current_after_a: i1, delta_current_a: i1 - i0,
        voltage_before_v: v0, voltage_after_v: v1, delta_voltage_v: difference(v1, v0),
        resistance_est_mohm: ohm === null ? null : 1000 * ohm,
        note: ohm === null ? 'TEGANGAN_TIDAK_LENGKAP' : ohm <= 0 ? 'TANDA_TIDAK_SESUAI' : null
      });
    }
  }
  return out;
}

module.exports = { stepResistance, plateaus, LABEL };
