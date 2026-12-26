'use strict';

/**
 * Regresi terhadap rekaman perangkat asli (S04, S05, S06).
 *
 * Nilai acuan arus mentah dan JK BMS dihitung terpisah dari raw_frames
 * (lihat tests/fixtures/README.md). Kedekatan INA226 EST dan JK BMS di sini
 * adalah perbandingan antarsensor, bukan validasi terhadap alat ukur acuan.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Bench, realFrames } = require('../helpers/frames');

const near = (a, b, tolerance) => assert.ok(Number.isFinite(a) && Math.abs(a - b) <= tolerance, `${a} != ${b}`);

function replay(name, ina, setup = () => {}) {
  const rows = realFrames(name);
  const bench = new Bench({ current: { polarity: { ina } } });
  bench.adapter.startSession({ metadata: {}, startedMs: rows[0].ts_ms });
  setup(bench);
  const samples = rows.map((row) => bench.send(row.payload, row.ts_ms));
  return { rows, bench, samples, energy: bench.adapter.stopSession(rows.at(-1).ts_ms) };
}

for (const [name, count, raw, est, bms] of [
  ['s04_raw_frames', 115, 0.1605, 0.2532, 0.2508],
  ['s05_raw_frames', 3101, 7.4922, 11.8246, 11.8046],
  ['s06_raw_frames', 1242, 1.9436, 3.0671, 3.0717]
]) {
  test(`${name}: semua sampel terpakai dan Ah tiap kanal sesuai acuan`, () => {
    const { bench, samples, energy } = replay(name, 'discharge_negative');
    assert.equal(samples.length, count);
    assert.ok(samples.every(Boolean), 'ada sampel nyata yang terbuang');
    assert.deepEqual(bench.rejected, []);
    near(energy.raw.ahDischarge, raw, 2e-4);
    near(energy.compensated.ahDischarge, est, 2e-4);
    near(energy.bms.ahDischarge, bms, 2e-4);
    assert.equal(energy.ahDischarge, energy.compensated.ahDischarge);
    assert.ok(energy.raw.ahCharge < 1e-3 && energy.compensated.ahCharge < 1e-3);
    // Dengan polaritas yang benar tidak pernah ada tuduhan arah berlawanan.
    assert.equal(bench.events('polarity_mismatch').length, 0);
    assert.equal(samples.filter((t) => t.current.direction === 'UNKNOWN').length, 0);
  });
}

test('S05 dengan polaritas keliru: kesalahan terdeteksi dan tidak ada Ah palsu', () => {
  const { bench, samples, energy } = replay('s05_raw_frames', 'discharge_positive');
  assert.equal(bench.events('polarity_mismatch').length, 1);
  assert.equal(samples.at(-1).pack.current, null);
  assert.equal(samples.at(-1).current.direction, 'UNKNOWN');
  assert.ok(energy.ahDischarge < 1e-3 && energy.ahCharge < 1e-3);
  assert.ok(energy.quality.coveragePct < 1);
  assert.equal(energy.quality.complete, false);
  near(energy.bms.ahDischarge, 11.8046, 2e-4);
});

test('S06: TT01 dan TT04 tidak pernah dianggap sah, empat sensor lain tidak terganggu', () => {
  const { bench, samples } = replay('s06_raw_frames', 'discharge_negative');
  const valid = [0, 0, 0, 0, 0, 0];
  for (const t of samples) t.cells.forEach((c, i) => { valid[i] += c.temperatureValid ? 1 : 0; });
  assert.deepEqual(valid, [0, 1242, 1242, 0, 1242, 1242]);
  // Angka asli yang ditolak tetap dapat diperiksa (versi lama melaporkan puncak 73,01 °C).
  const rawMax = Math.max(...samples.map((t) => t.cells[0].temperatureRaw ?? -Infinity));
  assert.equal(rawMax, 73.01);
  assert.ok(Math.max(...samples.map((t) => t.temp.max)) < 30);
  assert.equal(bench.events('ntc1').length, 1);
  assert.equal(bench.events('ntc4').length, 1);
  assert.equal(bench.events('ot').length, 1);
  assert.equal(bench.events('ot')[0].uncertain, true);
});

test('S06: tanpa permintaan beban tidak ada trip (versi lama mencatat 136)', () => {
  const { bench, samples } = replay('s06_raw_frames', 'discharge_negative');
  assert.equal(bench.events('trip').length, 0);
  assert.ok(samples.every((t) => t.status.bmsTripped === false));
});

test('S06: awal sesi tanpa JK BMS tidak dihitung sebagai arus nol', () => {
  const { samples, energy } = replay('s06_raw_frames', 'discharge_negative');
  const first = samples[0];
  assert.equal(first.current.signedBms, null);
  assert.equal(first.pack.cellSumBms, null);
  assert.equal(first.pack.voltageIna, null, 'V pack 0,457 V bukan tegangan baterai');
  assert.ok(first.cells.every((c) => c.voltage === null));
  // Alarm suhu dari TT01 (63,88 °C) mendahului status komunikasi selama beberapa sampel.
  const early = samples.slice(0, 34);
  assert.ok(early.every((t) => !t.bms.online && ['BMS_OFFLINE', 'ALARM'].includes(t.status.state)));
  assert.equal(samples[34].bms.online, true);
  near(energy.bms.quality.missingDurationS, 35, 1.5);
});
