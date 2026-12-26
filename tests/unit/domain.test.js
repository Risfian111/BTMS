'use strict';

/**
 * Uji numerik deterministik modul domain (node:test, tanpa dependensi).
 * Jalankan: node --test tests/unit
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const load = require('../../server/domain/load-model');
const { EnergyIntegrator, integrateSeries } = require('../../server/domain/energy');
const stats = require('../../server/domain/statistics');
const cal = require('../../server/domain/calibration');
const { buildChannels, CurrentSelector } = require('../../server/domain/current');
const soc = require('../../server/domain/soc');
const { DeviceClock } = require('../../server/domain/clock');

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (tol ${tol})`);

// ---------------------------------------------------------------------------
// Model beban wirewound
// ---------------------------------------------------------------------------
test('R_eq nominal untuk 2, 4, 6 wirewound 6.8 ohm', () => {
  close(load.equivalentResistance({ count: 2, nominalOhm: 6.8 }).equivalentOhm, 3.4);
  close(load.equivalentResistance({ count: 4, nominalOhm: 6.8 }).equivalentOhm, 1.7);
  close(load.equivalentResistance({ count: 6, nominalOhm: 6.8 }).equivalentOhm, 6.8 / 6);
});

test('tabel prediksi pada 19.2 V sesuai spesifikasi pengujian', () => {
  const rows = load.predictionTable({ counts: [2, 4, 6], nominalOhm: 6.8, referenceVoltageV: 19.2, capacityAh: 22 });
  close(rows[0].currentA, 5.647058823529412, 1e-12);
  close(rows[0].powerW, 108.42352941176471, 1e-9);
  close(rows[0].cRate, 0.25668449197860965, 1e-12);
  close(rows[1].currentA, 11.294117647058824, 1e-12);
  close(rows[1].powerW, 216.84705882352941, 1e-9);
  close(rows[1].cRate, 0.5133689839572193, 1e-12);
  close(rows[2].currentA, 16.941176470588236, 1e-12);
  close(rows[2].powerW, 325.2705882352941, 1e-9);
  close(rows[2].cRate, 0.7700534759358288, 1e-12);
  // Dibulatkan seperti di dokumen pengujian.
  assert.equal(rows.map((r) => r.currentA.toFixed(3)).join(','), '5.647,11.294,16.941');
  assert.equal(rows.map((r) => r.powerW.toFixed(2)).join(','), '108.42,216.85,325.27');
  assert.equal(rows.map((r) => r.cRate.toFixed(3)).join(','), '0.257,0.513,0.770');
});

test('R_eq dari resistansi terukur per resistor memakai konduktansi paralel', () => {
  const eq = load.equivalentResistance({ count: 2, nominalOhm: 6.8, measuredOhm: [6.9, 7.1] });
  close(eq.equivalentOhm, 1 / (1 / 6.9 + 1 / 7.1), 1e-12);
  assert.equal(eq.basis, 'measured_each');
  const direct = load.equivalentResistance({ count: 6, nominalOhm: 6.8, measuredEquivalentOhm: 1.2 });
  assert.equal(direct.basis, 'measured_equivalent');
  close(direct.equivalentOhm, 1.2);
});

test('arus teoritis dinamis mengikuti tegangan dan tidak valid tanpa tegangan', () => {
  close(load.theoreticalAt(16.6, 6.8 / 6).currentA, 16.6 / (6.8 / 6), 1e-12);
  assert.equal(load.theoreticalAt(null, 1.7).currentA, null);
  assert.equal(load.theoreticalAt(0, 1.7).currentA, null);
  assert.throws(() => load.equivalentResistance({ count: 0, nominalOhm: 6.8 }));
});

test('deviasi dan resistansi semu dihitung pada besaran', () => {
  const d = load.deviation(-8.6, -14.65);
  close(d.absolute, 8.6 - 14.65, 1e-12);
  close(d.percent, ((8.6 - 14.65) / 14.65) * 100, 1e-9);
  close(load.apparentResistance(16.6, -8.6), 16.6 / 8.6, 1e-12);
  assert.equal(load.apparentResistance(16.6, -0.1), null);
});

// ---------------------------------------------------------------------------
// Coulomb counting & energi
// ---------------------------------------------------------------------------
function constantSeries({ seconds, stepMs = 1000, current, voltage }) {
  const out = [];
  for (let t = 0; t <= seconds * 1000; t += stepMs) out.push({ t, i: current, v: voltage });
  return out;
}

test('arus discharge konstan 10 A selama 3600 s = 10 Ah', () => {
  const { result } = integrateSeries(constantSeries({ seconds: 3600, current: -10, voltage: 19.2 }));
  close(result.ahDischarge, 10, 1e-9);
  close(result.ahCharge, 0, 1e-12);
  close(result.ahNet, -10, 1e-9);
});

test('19.2 V x 10 A discharge selama 3600 s = 192 Wh', () => {
  const { result } = integrateSeries(constantSeries({ seconds: 3600, current: -10, voltage: 19.2 }));
  close(result.whDischarge, 192, 1e-9);
  close(result.avgDischargePowerW, 192, 1e-9);
  close(result.maxDischargePowerW, 192, 1e-9);
  close(result.quality.coveragePct, 100, 1e-12);
  assert.equal(result.quality.missingStatus, 'NONE');
});

test('charge positif dipisah dari discharge', () => {
  const { result } = integrateSeries(constantSeries({ seconds: 1800, current: 4, voltage: 20 }));
  close(result.ahCharge, 2, 1e-9);
  close(result.ahDischarge, 0, 1e-12);
  close(result.whCharge, 40, 1e-9);
});

test('timestamp tidak beraturan diintegrasikan dengan trapesium', () => {
  // Arus naik linier 0 -> -10 A dalam 1 jam dengan langkah tidak beraturan.
  const samples = [0, 400, 1900, 2500, 3600].map((s) => ({ t: s * 1000, i: -10 * s / 3600, v: 20 }));
  const integ = new EnergyIntegrator({ maxGapMs: 3600000, deadbandA: 0 });
  for (const s of samples) integ.update(s.t, s.i, s.v);
  close(integ.snapshot().ahDischarge, 5, 1e-9); // luas segitiga = 0.5 * 10 A * 1 h
});

test('null TIDAK dianggap nol dan interval hilang dicatat', () => {
  const integ = new EnergyIntegrator({ maxGapMs: 5000, deadbandA: 0 });
  integ.update(0, -10, 20);
  integ.update(1000, -10, 20);
  integ.update(2000, null, 20);      // arus tidak valid
  integ.update(3000, -10, 20);
  integ.update(4000, -10, 20);
  const s = integ.snapshot();
  // Hanya [0,1] dan [3,4] yang terintegrasi: 2 s x 10 A.
  close(s.ahDischarge, 20 / 3600, 1e-12);
  close(s.quality.integratedDurationS, 2);
  close(s.quality.missingDurationS, 2);
  close(s.quality.coveragePct, 50);
  assert.equal(s.quality.validSamples, 4);
  assert.equal(s.quality.totalSamples, 5);
});

test('gap komunikasi panjang tidak dijembatani; estimasi dipisah', () => {
  const integ = new EnergyIntegrator({ maxGapMs: 5000, deadbandA: 0 });
  integ.update(0, -10, 20);
  integ.update(1000, -10, 20);
  integ.update(61000, -10, 20);     // MQTT putus 60 s
  integ.update(62000, -10, 20);
  const s = integ.snapshot();
  close(s.ahDischarge, 20 / 3600, 1e-12);
  assert.equal(s.quality.gapCount, 1);
  close(s.quality.missingDurationS, 60);
  close(s.quality.estimatedMissingAhDischarge, 600 / 3600, 1e-12);
  assert.equal(s.quality.missingStatus, 'SIGNIFICANT');
});

test('celah tetap terhitung bila kesinambungan sudah diputus atau ujungnya tidak sah', () => {
  const integ = new EnergyIntegrator({ maxGapMs: 5000, deadbandA: 0 });
  integ.update(0, -10, 20);
  integ.markBreak();                // mis. perangkat menyala ulang
  integ.update(8000, -10, 20);
  integ.update(20000, null, 20);    // sampel pertama setelah putus tidak sah
  integ.update(21000, -10, 20);
  integ.markBreak();                // terputus sebentar, bukan celah
  integ.update(23000, -10, 20);
  const { quality, ahDischarge } = integ.snapshot();
  assert.equal(quality.gapCount, 2);
  close(quality.missingDurationS, 23);
  assert.equal(ahDischarge, 0);
});

test('duplikat dan out-of-order diabaikan', () => {
  const integ = new EnergyIntegrator({ deadbandA: 0 });
  integ.update(0, -10, 20);
  integ.update(1000, -10, 20);
  integ.update(1000, -10, 20);   // duplikat
  integ.update(500, -10, 20);    // mundur
  integ.update(2000, -10, 20);
  const s = integ.snapshot();
  close(s.ahDischarge, 20 / 3600, 1e-12);
  assert.equal(s.quality.nonMonotonicCount, 2);
});

test('deadband menahan derau offset saat idle', () => {
  const integ = new EnergyIntegrator({ deadbandA: 0.1 });
  for (let k = 0; k <= 3600; k++) integ.update(k * 1000, k % 2 ? 0.05 : -0.05, 20);
  assert.equal(integ.snapshot().ahDischarge, 0);
});

test('tegangan tidak valid: Ah tetap, Wh interval dicatat hilang', () => {
  const integ = new EnergyIntegrator({ deadbandA: 0 });
  integ.update(0, -10, 20);
  integ.update(1000, -10, null);
  integ.update(2000, -10, 20);
  const s = integ.snapshot();
  close(s.ahDischarge, 20 / 3600, 1e-12);
  close(s.whDischarge, 0, 1e-12);
  close(s.quality.energyMissingDurationS, 2);
});

test('jeda disengaja dicatat sebagai excluded, bukan missing', () => {
  const integ = new EnergyIntegrator({ deadbandA: 0 });
  integ.update(0, -10, 20);
  integ.update(1000, -10, 20);
  integ.markBreak('excluded');
  integ.update(31000, -10, 20);
  integ.update(32000, -10, 20);
  const s = integ.snapshot();
  close(s.quality.excludedDurationS, 30);
  assert.equal(s.quality.gapCount, 0);
  close(s.quality.missingDurationS, 0);
  close(s.ahDischarge, 20 / 3600, 1e-12);
});

test('dua sesi berturut-turut: sesi kedua mulai dari 0 Ah dan 0 Wh', () => {
  const integ = new EnergyIntegrator({ deadbandA: 0 });
  for (let k = 0; k <= 60; k++) integ.update(k * 1000, -10, 19.2);
  assert.ok(integ.snapshot().ahDischarge > 0);
  integ.reset();
  const s0 = integ.snapshot();
  assert.equal(s0.ahDischarge, 0);
  assert.equal(s0.whDischarge, 0);
  for (let k = 100; k <= 160; k++) integ.update(k * 1000, -10, 19.2);
  close(integ.snapshot().ahDischarge, 600 / 3600, 1e-12);
});

test('state integrator dapat dipulihkan setelah restart; downtime = missing', () => {
  const a = new EnergyIntegrator({ deadbandA: 0 });
  for (let k = 0; k <= 10; k++) a.update(k * 1000, -10, 20);
  const restored = EnergyIntegrator.fromState(JSON.parse(JSON.stringify(a.toState())));
  restored.update(15000, -10, 20);   // 5 s server mati
  restored.update(16000, -10, 20);
  const s = restored.snapshot();
  close(s.ahDischarge, 110 / 3600, 1e-12);
  close(s.quality.missingDurationS, 5);
});

// ---------------------------------------------------------------------------
// Statistik & kalibrasi
// ---------------------------------------------------------------------------
test('statistik deskriptif dan CI 95 %', () => {
  const d = stats.describe([2, 4, 4, 4, 5, 5, 7, 9]);
  close(d.mean, 5);
  close(d.median, 4.5);
  close(d.stdev, Math.sqrt(32 / 7), 1e-12);
  close(d.ci95.halfWidth, 2.365 * Math.sqrt(32 / 7) / Math.sqrt(8), 1e-9);
  assert.equal(stats.confidenceInterval95([1, 2]), null);
  assert.equal(stats.mean([null, NaN]), null);
});

test('metrik galat dan MAPE dengan batas acuan mendekati nol', () => {
  const m = stats.errorMetrics([0, 5, 10], [0.2, 5.5, 9.0], { minRefForPct: 0.5 });
  close(m.mae, (0.2 + 0.5 + 1.0) / 3, 1e-12);
  close(m.rmse, Math.sqrt((0.04 + 0.25 + 1) / 3), 1e-12);
  close(m.maxAbsError, 1.0, 1e-12);
  close(m.bias, (0.2 + 0.5 - 1.0) / 3, 1e-12);
  assert.equal(m.mapeN, 2);
  assert.equal(m.mapeExcluded, 1);
  close(m.mape, (10 + 10) / 2, 1e-9);
});

test('kalibrasi two-point dan multi-point memulihkan gain/offset yang diketahui', () => {
  // Sensor membaca 0.634 x arus sebenarnya + 0.02 A.
  const truth = [0, -5.6, -11.3, -16.9];
  const pts = truth.map((ref, k) => ({ id: k, ref, raw: (ref - 0.02) / (1 / 0.634) + 0 }));
  // raw = 0.634 * (ref - 0.02)  ->  ref = raw / 0.634 + 0.02
  const two = cal.fit(pts, 'two_point');
  close(two.gain, 1 / 0.634, 1e-9);
  close(two.offset, 0.02, 1e-9);
  const multi = cal.fit(pts, 'multi_point');
  close(multi.gain, 1 / 0.634, 1e-9);
  close(multi.offset, 0.02, 1e-9);
  close(multi.after.rmse, 0, 1e-9);
  assert.ok(multi.before.rmse > 1);
  const zero = cal.fit([{ ref: 0, raw: 0.007 }, { ref: 0, raw: 0.003 }], 'zero_offset');
  close(zero.offset, -0.005, 1e-12);
  assert.equal(zero.gain, 1);
  assert.throws(() => cal.fit([{ ref: 1, raw: 1 }, { ref: 1.1, raw: 1.1 }], 'two_point'));
});

// ---------------------------------------------------------------------------
// Kanal arus & pemilihan sumber
// ---------------------------------------------------------------------------
test('kanal arus terpisah, tanpa rata-rata INA dan BMS', () => {
  const ch = buildChannels({ ina: -8.737, bms: -13.8, reference: null },
    { ina: { gain: 1, offset: 0 }, bms: { gain: 1, offset: 0 } });
  close(ch.inaMinusBms, -8.737 + 13.8, 1e-12);
  const sel = new CurrentSelector({ primary: 'ina' });
  const r = sel.select(ch);
  assert.equal(r.value, -8.737);
  assert.equal(r.source, 'ina');
});

test('fallback otomatis opsional: mati secara default, tercatat saat aktif', () => {
  const off = new CurrentSelector({ primary: 'ina' });
  for (let k = 0; k < 10; k++) {
    const r = off.select(buildChannels({ ina: null, bms: -13.8 }));
    assert.equal(r.value, null);
    assert.equal(r.switchEvent, null);
  }
  const on = new CurrentSelector({ primary: 'ina', autoFallback: true,
    invalidSamplesBeforeFallback: 3, validSamplesBeforeReturn: 2 });
  const events = [];
  const seq = [null, null, null, null, -8.7, -8.7, -8.7];
  for (const ina of seq) {
    const r = on.select(buildChannels({ ina, bms: -13.8 }));
    if (r.switchEvent) events.push(r.switchEvent);
  }
  assert.deepEqual(events.map((e) => `${e.from}->${e.to}:${e.reason}`),
    ['ina->bms:primary_invalid', 'bms->ina:primary_restored']);
});

// ---------------------------------------------------------------------------
// SoC
// ---------------------------------------------------------------------------
test('SoC coulomb counting dari SoC awal manual dan kapasitas efektif', () => {
  const r = soc.coulombCountingSoc({ initialSocPct: 90, capacityAh: 22, ahDischarge: 11, ahCharge: 0 });
  close(r.socPct, 40, 1e-12);
  close(r.dodPct, 60, 1e-12);
  close(r.remainingAh, 8.8, 1e-12);
  const unknown = soc.coulombCountingSoc({ initialSocPct: null, capacityAh: 22, ahDischarge: 11, ahCharge: 0 });
  assert.equal(unknown.socPct, null);
  close(unknown.deltaSocPct, -50, 1e-12);
  close(unknown.sessionDodPct, 50, 1e-12);
  assert.equal(soc.resolveInitialSoc({}).method, 'unknown');
  assert.equal(soc.resolveInitialSoc({ manualPct: 80, bmsPct: 70 }).method, 'manual');
});

test('retensi 73.33 % hanya estimasi; SoH belum tervalidasi tanpa uji kapasitas', () => {
  const c = soc.capacityIndicators({ nominalAh: 30, effectiveAh: 22 });
  close(c.retentionEstimatePct, 73.33333333333333, 1e-9);
  assert.equal(c.sohStatus, 'NOT_VALIDATED');
  assert.equal(c.sohStatusLabel, 'Belum tervalidasi');
  assert.equal(c.sohPct, null);
});

// ---------------------------------------------------------------------------
// Jam perangkat
// ---------------------------------------------------------------------------
test('jam perangkat menghilangkan jitter jaringan dan mendeteksi reboot', () => {
  const clock = new DeviceClock({ windowSize: 50 });
  const base = 1_800_000_000_000;
  const jitter = [300, 120, 450, 90, 600, 95];
  const out = jitter.map((j, k) => clock.map(10000 + k * 1000, base + k * 1000 + j));
  // Setelah sampel dengan latensi minimum (90 ms), interval kembali 1000 ms.
  close(out[5].tMs - out[4].tMs, 1000);
  assert.ok(out.every((o) => o.basis === 'device'));
  const r = clock.map(500, base + 7000 + 100);
  assert.equal(r.rebooted, true);
  const s = clock.map(null, base + 9000);
  assert.equal(s.basis, 'server');
});
