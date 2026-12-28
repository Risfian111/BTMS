'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../config');
const { metadata } = require('../../server/domain/discharge');
const { Bench } = require('../helpers/frames');

const near = (a, b, tolerance = 1e-9) => assert.ok(Number.isFinite(a) && Math.abs(a - b) <= tolerance, `${a} != ${b}`);
/** Enam suhu; TT01 diisi terpisah. null = firmware menandai kanal tidak valid. */
const ntc = (tt01, others = [33, 34, 32, 36, 37]) => ({
  temperatures_c: [tt01, ...others], temperature_valid: [tt01 !== null, ...others.map((x) => x !== null)],
  ntc_valid_mask: [tt01, ...others].reduce((m, x, i) => (x === null ? m : m | 1 << i), 0)
});

test('lonjakan TT01 dari data 25 Desember tidak pernah masuk ke suhu valid', () => {
  const bench = new Bench();
  bench.run(20, ntc(34));
  const spikes = [58.25, 46.44, 17.19, -0.25, 2.33, 61.39, 62.22];
  for (const value of spikes) {
    const t = bench.run(1, ntc(value));
    const [tt01] = t.cells;
    assert.equal(tt01.temperatureRaw, value, 'nilai mentah dipertahankan');
    assert.equal(tt01.temperature, null);
    assert.equal(tt01.temperatureFiltered, null);
    assert.ok(['TEMPERATURE_UNCERTAIN', 'SENSOR_FAULT'].includes(tt01.temperatureStatus));
    // Tidak diganti rata-rata sensor lain dan tidak memengaruhi kanal lain.
    assert.equal(t.temp.validCount, 5);
    assert.equal(t.temp.max, 37);
    assert.equal(t.temp.min, 32);
    assert.equal(t.cells.slice(1).every((c) => c.temperatureValid), true);
  }
  const last = bench.run(1, ntc(60)).cells[0];
  assert.equal(last.temperatureStatus, 'SENSOR_FAULT');
  assert.ok(last.temperatureReasons.includes('NTC_FAULT_LATCHED'));
  assert.ok(last.spikeCount >= 4);
});

test('pembacaan panas pertama langsung menjadi alarm walaupun diragukan', () => {
  const bench = new Bench();
  bench.run(20, ntc(34));
  const t = bench.run(1, ntc(58.25));
  assert.equal(t.temp.alarmMax, 58.25);
  assert.equal(t.temp.alarmUncertain, true);
  assert.equal(t.status.parameters.ot.state, 'ALARM');
  const [event] = bench.events('ot');
  assert.equal(event.target, 'sensor1');
  assert.equal(event.uncertain, true);
  assert.equal(event.actual, 58.25);
});

test('filter tampilan tidak menunda alarm suhu', () => {
  const bench = new Bench();
  bench.run(20, ntc(41));
  const t = bench.run(1, ntc(45.2));
  assert.equal(t.cells[0].temperature, 45.2);
  assert.ok(t.cells[0].temperatureFiltered < 45);
  assert.equal(t.cells[0].temperatureStatus, 'OVER_TEMPERATURE');
  assert.equal(t.status.parameters.ot.state, 'ALARM');
});

test('sel yang benar-benar panas tetap beralarm setelah kanalnya dinilai janggal', () => {
  const bench = new Bench();
  bench.run(20, ntc(34));
  let value = 34;
  const alarms = [];
  for (let k = 0; k < 90; k++) {
    if (value < 70) value += 1;
    alarms.push(bench.run(1, ntc(value)).temp.alarmMax);
  }
  // Batas 45 °C tercapai pada langkah ke-11 dan tidak pernah terputus sesudahnya.
  assert.ok(alarms.slice(10).every((x) => x >= 45), JSON.stringify(alarms));
  assert.equal(bench.events('ot').length, 1);
  assert.equal(bench.closed.filter((e) => e.parameter === 'ot').length, 0);
  assert.equal(bench.engine.state.ot, 'ALARM');
});

test('kanal terkunci memerlukan panas berturut-turut sebelum memicu alarm lagi', () => {
  const bench = new Bench();
  bench.run(20, ntc(34));
  for (const x of [5, 50, 5, 50, 5, 50, 5]) bench.run(1, ntc(x));
  assert.equal(bench.run(1, ntc(52)).temp.alarmMax, 37, 'panas sesaat dari kabel mengambang diabaikan');
  assert.equal(bench.run(8, ntc(52)).temp.alarmMax, 37);
  assert.equal(bench.run(1, ntc(52)).temp.alarmMax, 52, 'sepuluh pembacaan konsisten dilaporkan');
});

test('konektor lepas sesaat pulih dalam tiga sampel, kabel mengambang menunggu enam puluh', () => {
  const loose = new Bench();
  loose.run(20, ntc(34));
  let t = loose.run(30, ntc(null));
  assert.equal(t.cells[0].temperatureStatus, 'SENSOR_FAULT');
  assert.deepEqual(t.cells[0].temperatureReasons, ['NTC_MISSING_OR_DISCONNECTED']);
  assert.equal(t.cells[0].faultLatched, false);
  t = loose.run(2, ntc(34));
  assert.equal(t.cells[0].temperatureStatus, 'TEMPERATURE_UNCERTAIN');
  assert.equal(loose.run(1, ntc(34)).cells[0].temperatureStatus, 'NORMAL');

  const floating = new Bench();
  floating.run(20, ntc(34));
  floating.run(20, (i) => ntc(i % 2 ? null : 5 + 3 * i));
  t = floating.run(59, ntc(34));
  assert.equal(t.cells[0].temperatureValid, false);
  t = floating.run(1, ntc(34));
  assert.equal(t.cells[0].recovered, true);
  assert.equal(t.cells[0].temperatureValid, true);
});

test('semua kanal hilang bersamaan tidak mengunci enam sensor', () => {
  const bench = new Bench();
  bench.run(20, ntc(34));
  bench.run(10, ntc(null, [null, null, null, null, null]));
  const t = bench.run(3, ntc(34));
  assert.equal(t.temp.validCount, 6);
});

test('CAN terputus menjadi SENSOR_STALE, bukan gangguan sensor', () => {
  const bench = new Bench();
  bench.run(20, ntc(34));
  let t = bench.run(20, { can_connected: false });
  assert.ok(t.cells.every((c) => c.temperatureStatus === 'SENSOR_STALE' && c.temperature === null));
  assert.equal(t.status.state, 'CAN_OFFLINE');
  assert.equal(t.temp.alarmMax, null);
  assert.equal(bench.opened.some((e) => e.parameter.startsWith('ntc')), false);
  t = bench.run(3, ntc(34));
  assert.equal(t.temp.validCount, 6);
});

test('sensor macet dicurigai hanya bila sensor lain berubah', () => {
  const bench = new Bench({ temperature: { stuckSamples: 10 } });
  const still = bench.run(30, ntc(34));
  assert.equal(still.warnings.some((w) => w.code === 'ntc_stuck_suspect'), false);
  const moving = bench.run(30, (i) => ntc(34, [33, 34, 32, 36, 37].map((x) => x + 0.1 * i)));
  const flagged = moving.warnings.filter((w) => w.code === 'ntc_stuck_suspect');
  assert.equal(flagged.length, 1);
  assert.match(flagged[0].message, /TT01/);
  assert.equal(moving.cells[0].temperature, 34, 'nilai tetap dipakai karena belum terbukti rusak');
});

test('rail ADC membedakan dugaan putus dan hubung singkat', () => {
  const bench = new Bench();
  const t = bench.run(1, { ...ntc(34), ntc_adc_raw: [1023, 0, 512, 512, 512, 512] });
  assert.deepEqual(t.cells[0].temperatureReasons, ['ADC_HIGH_CHECK_OPEN']);
  assert.deepEqual(t.cells[1].temperatureReasons, ['ADC_LOW_CHECK_SHORT']);
  assert.equal(t.cells[0].temperatureStatus, 'SENSOR_FAULT');
  assert.equal(t.cells[2].adcRaw, 512);
});

test('kanal yang dikecualikan operator tetap direkam tetapi tidak dipakai', () => {
  const bench = new Bench({ temperature: { excludedChannels: [1] } });
  const t = bench.run(5, ntc(60));
  assert.equal(t.cells[0].temperatureRaw, 60);
  assert.equal(t.cells[0].temperature, null);
  assert.ok(t.cells[0].temperatureReasons.includes('EXCLUDED_BY_CONFIG'));
  assert.equal(t.temp.alarmMax, 37);
  assert.equal(t.temp.max, 37);
});

test('jumlah valid dan gagal per sesi serta kenaikan terhadap awal sesi', () => {
  const bench = new Bench();
  bench.run(30, ntc(34));
  bench.adapter.startSession({ metadata: {}, startedMs: 0 });
  bench.run(20, ntc(34));
  bench.run(1, ntc(null));
  const t = bench.run(10, (i) => ntc(34 + 0.2 * i));
  assert.equal(t.cells[0].invalidCount, 3, 'satu hilang dan dua masa pemulihan');
  assert.equal(t.cells[0].validCount, 28);
  assert.equal(t.cells[1].validCount, 31);
  near(t.cells[0].riseC, 1.8);
});

test('sebaran NTC saat istirahat dilaporkan sebagai offset, bukan suhu tidak sah', () => {
  const t = new Bench().run(5, ntc(22, [22.5, 22.3, 21.9, 22.1, 16.5]));
  assert.equal(t.temp.validCount, 6);
  near(t.temp.restSpread, 6);
  const note = t.warnings.filter((w) => w.code === 'ntc_rest_offset');
  assert.equal(note.length, 1);
  assert.match(note[0].message, /TT06/);
  assert.ok(t.load.warnings.includes('NTC_REST_SPREAD'));
});

test('status kalibrasi NTC tercatat pada metadata sesi, konfigurasi yang tidak sah ditolak', () => {
  const cfg = config.get();
  const m = metadata({ wirewoundCount: 2, cellSpacingMm: 19, workingFluid: 'ASE', repetition: 1 }, cfg);
  assert.deepEqual(m.temperatureCalibration, { version: 'NTC-REV4', method: 'two_point', pointsC: [19.5, 29], verified: false });
  for (const calibration of [{ verified: 'ya' }, { pointsC: [29, 19.5] }, { pointsC: [25] }, { version: '' }]) {
    assert.throws(() => config.validateOverrides({ temperature: { calibration } }), /temperature\.calibration/);
  }
});
