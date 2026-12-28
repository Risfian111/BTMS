'use strict';

/** Statistik sesi, pembagian fase, acuan manual, dan estimasi resistansi DC. */

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../config').get();
const { research, descriptive, paired } = require('../../server/analysis/research');
const { stepResistance, LABEL } = require('../../server/analysis/resistance');

const near = (actual, expected, tolerance = 1e-9) =>
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

const T0 = Date.parse('2026-12-26T03:00:00.000Z');

/** Baris CSV BTMS-4 minimal. Arus discharge positif, satu sampel per detik. */
function rows(currents, extra = () => ({})) {
  return currents.map((i, k) => ({
    timestamp: new Date(T0 + k * 1000).toISOString(), measurement_timestamp: new Date(T0 + k * 1000).toISOString(),
    elapsed_s: k, seq: k % 256, current_method: 'INA_EST', sign_known: 1, current_A: i,
    ina_current_raw_normalized_a: i === null ? null : i / 1.6, ina_current_compensated_normalized_a: i, bms_current_normalized_a: i,
    valid_ina_current: 1, valid_compensated_current: 1, valid_bms_current: 1,
    pack_voltage_ina_v: 19.2, pack_voltage_bms_v: 19.2, power_W: i === null ? null : 19.2 * i, c_rate_actual: i === null ? null : Math.abs(i) / 22,
    ...extra(k, i)
  }));
}
const repeat = (n, value) => Array.from({ length: n }, () => value);
const find = (results, phase, metric) => results.find((r) => r.phase === phase && r.metric === metric);

test('statistik deskriptif: nilai kosong dihitung sebagai hilang, bukan nol', () => {
  const s = descriptive([4, null, 1, 3, 2, NaN]);
  assert.deepEqual([s.count, s.valid, s.invalid], [6, 4, 2]);
  near(s.missing_pct, 100 / 3);
  assert.deepEqual([s.mean, s.median, s.min, s.max, s.range], [2.5, 2.5, 1, 4, 3]);
  near(s.stdev, Math.sqrt(5 / 3));
  assert.equal(s.ci95_low, null, 'selang kepercayaan tidak diberikan tanpa bukti independensi');
  assert.equal(descriptive([0, 0]).mean, 0, 'nol terukur tetap nol');
  const empty = descriptive([null, null]);
  assert.deepEqual([empty.valid, empty.mean, empty.median, empty.min, empty.range, empty.missing_pct], [0, null, null, null, null, 100]);
  // Urutan numerik, bukan urutan teks (9 < 10 < 100).
  assert.equal(descriptive([100, 9, 10]).median, 10);
});

test('MAE, RMSE, bias, MAPE, dan regresi sesuai hitungan tangan', () => {
  const data = [[1, 1.1], [2, 2.1], [3, 2.9], [4, 4.2], [null, 5], [6, null]].map(([x, y]) => ({ x, y }));
  const p = paired(data, 'x', 'y', 2.5);
  assert.equal(p.pairs, 4, 'baris tanpa salah satu nilai tidak dipasangkan');
  near(p.mae, 0.125);
  near(p.rmse, Math.sqrt(0.0175));
  near(p.bias, 0.075);
  near(p.slope, 1.01);
  near(p.intercept, 0.05);
  near(p.r2, 5.1005 / 5.1475);
  // Hanya x = 3 dan x = 4 yang melewati batas penyebut 2,5.
  assert.equal(p.mape_count, 2);
  near(p.mape_pct, (100 * 0.1 / 3 + 100 * 0.2 / 4) / 2);
});

test('acuan mendekati nol tidak menghasilkan persentase kesalahan', () => {
  const p = paired([0.01, 0.02, -0.01, 0].map((x) => ({ x, y: x + 0.05 })), 'x', 'y', 0.5);
  assert.equal(p.mape_count, 0);
  assert.equal(p.mape_pct, null);
  near(p.mae, 0.05);
});

test('regresi tidak dihitung ketika pembandingnya hampir tetap', () => {
  const noisy = rows(repeat(60, 10), (k) => ({ ina_current_compensated_normalized_a: 10 + 0.02 * (k % 3), bms_current_normalized_a: 10 + 0.07 * (k % 2) }));
  const flat = find(research(noisy, config).results, 'ALL', 'ina_est_normalized_a');
  assert.deepEqual([flat.pairs, flat.slope, flat.intercept, flat.r2], [60, null, null, null]);
  assert.ok(flat.mae > 0 && flat.mape_pct > 0, 'selisihnya tetap dilaporkan');
  const varied = find(research(rows([...repeat(30, 5), ...repeat(30, 10)]), config).results, 'ALL', 'ina_est_normalized_a');
  near(varied.slope, 1);
  near(varied.r2, 1);
});

test('fase dipisahkan: diam, transisi, stabil, lepas beban, pemulihan', () => {
  const { samples, results } = research(rows([...repeat(20, 0), ...repeat(60, 10), ...repeat(40, 0)]), config);
  const count = (phase) => samples.filter((s) => s.phase === phase).length;
  assert.equal(count('REST_BEFORE'), 20);
  assert.equal(count('LOAD_CONNECTED'), 1);
  assert.equal(count('LOAD_DISCONNECTED') + count('RECOVERY'), 40);
  assert.ok(count('LOAD_DISCONNECTED') >= 1 && count('RECOVERY') >= 37);
  // Tepi langkah beban tidak masuk kelompok stabil.
  assert.ok(count('STABLE_DISCHARGE') >= 50 && count('STABLE_DISCHARGE') < 60);
  assert.ok(count('UNSTABLE_DISCHARGE') > 0);
  const stable = find(results, 'STABLE_DISCHARGE', 'current_A');
  assert.deepEqual([stable.mean, stable.stdev], [10, 0]);
  // Rata-rata seluruh sesi tercampur waktu diam sehingga berbeda.
  near(find(results, 'ALL', 'current_A').mean, 5);
  assert.equal(results.reduce((n, r) => n + (r.metric === 'current_A' && r.phase !== 'ALL' ? r.count : 0), 0), 120);
});

test('satu paket hilang tidak mengubah fase, celah lebih panjang memutus fase', () => {
  const shift = (from, ms) => (k) => (k >= from ? { measurement_timestamp: new Date(T0 + k * 1000 + ms).toISOString() } : {});
  const base = [...repeat(10, 0), ...repeat(60, 10)];
  const short = research(rows(base, shift(40, 1000)), config).samples;
  assert.equal(short.filter((s) => s.phase === 'LOAD_CONNECTED').length, 1);
  const long = research(rows(base, shift(40, 60000)), config).samples;
  assert.equal(long.filter((s) => s.phase === 'LOAD_CONNECTED').length, 2, 'segmen setelah celah dimulai ulang');
});

test('perbandingan antarsensor hanya memakai sampel yang sah pada kedua kanal', () => {
  const data = rows(repeat(30, 10), (k) => ({
    ina_current_compensated_normalized_a: 10.1,
    ...(k < 10 ? { bms_current_normalized_a: 0, valid_bms_current: 0 } : {})
  }));
  const est = find(research(data, config).results, 'ALL', 'ina_est_normalized_a');
  assert.deepEqual([est.valid, est.pairs, est.comparator], [30, 20, 'JK_BMS']);
  near(est.bias, 0.1);
  near(est.mape_pct, 1);
});

test('arah arus tidak diketahui: kanal INA226 dikosongkan, JK BMS tetap dihitung', () => {
  const { results } = research(rows(repeat(20, 10), () => ({ sign_known: 0 })), config);
  for (const metric of ['current_A', 'ina_raw_normalized_a', 'ina_est_normalized_a']) assert.equal(find(results, 'ALL', metric).valid, 0, metric);
  assert.equal(find(results, 'ALL', 'bms_current_normalized_a').valid, 20);
});

test('acuan manual: lima kanal terhadap alat ukur, berkas versi lama tidak dihitung', () => {
  const point = (i) => ({
    timestamp: new Date(T0 + i * 1000).toISOString(), calibration_version: 'R100-REV4', v_reference: 19.2, v_ina226: 19.1, v_bms: 19.3,
    i_reference: i, i_ina226: i / 1.6, i_ina226_est: i * 1.02, i_bms: i - 0.1
  });
  const { results } = research(rows([10]), config, [point(5), point(10), { ...point(8), i_reference: null }]);
  const manual = results.filter((r) => r.phase === 'MANUAL');
  assert.deepEqual(manual.map((r) => [r.metric, r.comparator, r.pairs]), [['i_ina226', 'i_reference', 2],
    ['i_ina226_est', 'i_reference', 2], ['i_bms', 'i_reference', 2], ['v_ina226', 'v_reference', 3], ['v_bms', 'v_reference', 3]]);
  near(manual[1].mape_pct, 2);
  near(manual[2].bias, -0.1);
  near(manual[0].mae, (1.875 + 3.75) / 2);
  // V1 tidak mencatat tanda dan sumber arus pada berkas validasinya.
  const { calibration_version: _, ...old } = point(5);
  const legacy = research(rows([10]), config, [old]);
  assert.equal(legacy.results.filter((r) => r.phase === 'MANUAL').length, 0);
  assert.equal(legacy.ignoredValidation, 1);
});

test('CSV versi lama tidak diam-diam dihitung sebagai data terverifikasi', () => {
  const { legacy, samples, results, resistance } = research([{ timestamp: new Date(T0).toISOString(), elapsed_s: 0, current_A: -6.36, status: 'NORMAL' }], config);
  assert.equal(legacy, true);
  assert.equal(samples[0].measurement_quality, 'LEGACY_UNVERIFIED');
  assert.ok(results.every((r) => r.valid === 0));
  assert.deepEqual(resistance, []);
});

// -- Resistansi DC ---------------------------------------------------------------

/** Pack dengan resistansi diketahui: sel n memiliki n mΩ, jalur daya 20 mΩ. */
function circuit(currents, { lag = 0, extra } = {}) {
  return rows(currents, (k, i) => {
    const jk = currents[Math.max(0, k - lag)];
    const cells = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => ['cell_V' + n, 3.3 - n * 0.001 * jk]));
    const sum = Object.values(cells).reduce((a, b) => a + b, 0);
    return { ...cells, bms_current_normalized_a: jk, pack_voltage_bms_v: sum, pack_voltage_ina_v: 19.8 - (0.021 + 0.02) * i, ...extra?.(k) };
  });
}
const STEPS = [...repeat(20, 0), ...repeat(20, 10), ...repeat(20, 20), ...repeat(20, 0)];

test('resistansi sel, pack, dan jalur daya kembali ke nilai rangkaian', () => {
  for (const lag of [0, 2]) {
    const { resistance } = research(circuit(STEPS, { lag }), config);
    assert.deepEqual([...new Set(resistance.map((r) => r.step))], [1, 2, 3]);
    assert.deepEqual([1, 2, 3].map((s) => resistance.find((r) => r.step === s).change), ['BEBAN_DIPASANG', 'BEBAN_BERUBAH', 'BEBAN_DILEPAS']);
    for (const r of resistance) {
      const expected = { SEL_TOTAL: 21, PACK_INA226: 41, JALUR_DAYA: 20 }[r.target] ?? Number(r.target.slice(-1));
      near(r.resistance_est_mohm, expected, 1e-6);
      assert.equal(r.label, LABEL);
      assert.equal(r.current_source, 'JK_BMS');
      assert.equal(r.note, null);
      assert.ok(r.before_end_s < r.after_start_s && r.samples_before === 5 && r.samples_after === 5);
    }
  }
});

test('tanpa langkah beban yang jelas tidak ada estimasi', () => {
  const none = (currents) => assert.deepEqual(stepResistance(research(circuit(currents), config).samples, config), []);
  none(repeat(60, 10));
  none([...repeat(20, 0), ...repeat(4, 10), ...repeat(4, 0)]);
  none([...repeat(20, 5), ...repeat(20, 6)]);
  none([...repeat(20, 0), ...Array.from({ length: 40 }, (_, k) => 0.15 * k), ...repeat(20, 6)]);
});

test('tanpa arus JK BMS hanya tegangan INA226 yang dihitung dan sumbernya dinyatakan', () => {
  const data = circuit(STEPS, { extra: () => ({ valid_bms_current: 0 }) });
  const { resistance } = research(data, config);
  assert.deepEqual([...new Set(resistance.map((r) => `${r.target} ${r.current_source}`))], ['PACK_INA226 INA226']);
  resistance.forEach((r) => near(r.resistance_est_mohm, 41, 1e-6));
});

test('tegangan sel yang tidak sah tidak diganti dan diberi alasan', () => {
  const data = circuit(STEPS, { extra: (k) => (k > 20 && k < 40 ? { cell_V3: null } : {}) });
  const cell3 = research(data, config).resistance.filter((r) => r.target === 'VT03');
  assert.deepEqual(cell3.map((r) => [r.resistance_est_mohm === null, r.note]), [[true, 'TEGANGAN_TIDAK_LENGKAP'], [true, 'TEGANGAN_TIDAK_LENGKAP'], [false, null]]);
});
