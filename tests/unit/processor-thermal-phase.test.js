'use strict';

/**
 * Uji termal (suspect laju/outlier saat diam, kanal dikecualikan, rise, laju)
 * dan fase (diam -> aktif S05, marker operator, INVALID) pada Processor.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');

const config = require('../../config').get();
const { MqttAdapter } = require('../../server/ingest/mqtt-adapter');
const { Processor } = require('../../server/pipeline/processor');
const { LoadStateDetector } = require('../../server/pipeline/load-state');
const { ThermalTracker, channelIndex } = require('../../server/pipeline/thermal');
const { PhaseTracker } = require('../../server/pipeline/phase');

const T0 = 1_800_000_000_000;
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (tol ${tol})`);

function s05Head(n) {
  const rows = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'raw', 's05_raw_frames.jsonl.gz')))
    .toString('utf8').trim().split('\n').slice(0, n).map((l) => JSON.parse(l));
  return rows;
}

function mkSample({ t, i = 0, temps = [25, 25.2, 25.4, 25.1, 25.3, 25.0] }) {
  return {
    v: 2, origin: 'live', source: 'mqtt', deviceId: 'UJI', sourceProtocol: 'esp32_can',
    seq: 0, uptimeMs: null, receivedMs: t, tMs: t, timeBasis: 'device', deviceRebooted: false, bootId: 0,
    canConnected: true,
    cells: [1, 2, 3, 4, 5, 6].map((index) => ({ index, voltage: 3.2, valid: true })),
    cellVoltageSource: 'bms',
    temperatures: temps.map((value, k) => ({ index: k + 1, value, valid: value !== null })),
    pack: { voltageIna: 19.2, cellSumBms: 19.2, shuntMv: null, powerInaReportedW: null },
    current: { inaRaw: i, bmsRaw: i === null ? null : i * 1.5765, reference: null },
    bms: { alarmBits: 0, alarmValid: true, socPct: null, currentValid: i !== null },
    flags: { inaPackValid: true, inaShuntValid: true, cellVoltageValid: true, bmsCurrentValid: true,
      alarmValid: true, ntcMask: 63, outOfOrder: false, seqGap: 0 },
    raw: null,
    warnings: []
  };
}

function startS99(p, metadata = {}) {
  return p.startSession({ id: 'S99', startedAtMs: T0, metadata: { wirewoundCount: 6, resistorNominalOhm: 6.8, ...metadata } });
}

test('S05: fase diam -> beban tersambung -> discharge aktif, transisi beban, T1 suspect lengket', () => {
  const adapter = new MqttAdapter({ config, mode: 'replay' });
  const p = new Processor({ config });
  const outs = [];
  const transitions = [];
  for (const row of s05Head(12)) {
    const { sample } = adapter.ingest(row.payload, row.ts_ms);
    if (!outs.length) startS99(p, { startedAtMs: sample.tMs });
    const res = p.process(sample);
    if (res.loadTransition) transitions.push(res.loadTransition);
    outs.push(res.processed);
  }
  assert.deepEqual(outs.map((o) => o.phase), [
    'REST_BEFORE', 'REST_BEFORE', 'REST_BEFORE',
    'LOAD_CONNECTED', 'LOAD_CONNECTED', 'LOAD_CONNECTED',
    'ACTIVE_DISCHARGE', 'ACTIVE_DISCHARGE', 'ACTIVE_DISCHARGE', 'ACTIVE_DISCHARGE', 'ACTIVE_DISCHARGE', 'ACTIVE_DISCHARGE'
  ]);
  assert.deepEqual(outs.map((o) => o.load.state).slice(0, 6), ['UNKNOWN', 'INACTIVE', 'INACTIVE', 'INACTIVE', 'ACTIVE', 'ACTIVE']);
  assert.deepEqual(transitions.map((t) => [t.from, t.to, t.sampleIndex]), [['UNKNOWN', 'INACTIVE', 1], ['INACTIVE', 'ACTIVE', 4]]);
  // T1 macet ±55 °C saat T2–T6 11,6–17,6 °C: suspect sejak sampel diam pertama, lengket setelah 5 sampel.
  assert.deepEqual(outs.slice(0, 4).map((o) => o.thermal.suspectReasons[0]), Array(4).fill('outlier_pending'));
  assert.ok(outs.slice(4).every((o) => o.thermal.suspectReasons[0] === 'outlier_rest'));
  for (const o of outs) {
    assert.equal(o.thermal.suspect[0], true);
    assert.ok(o.thermal.values[0] > 54, 'nilai mentah T1 tetap dilaporkan');
    assert.ok(o.thermal.max < 20, `T1 tidak ikut statistik (max ${o.thermal.max})`);
    assert.equal(o.temp.max, o.thermal.max);
    assert.notEqual(o.thermal.maxSensor, 1);
    assert.equal(o.thermal.availableCount, 5);
    assert.equal(o.thermal.status, 'PARTIAL');
    assert.ok(o.quality.flags.includes('temp_suspect'));
    assert.ok(o.thermal.suspect.slice(1).every((s) => s === false));
    assert.equal(o.cells[0].temperatureSuspect, true);
  }
  // Pencabutan operator: T1 kembali ikut statistik sampai sesi baru.
  assert.equal(p.clearTemperatureSuspect('T1'), true);
  const { sample } = adapter.ingest(s05Head(13)[12].payload, s05Head(13)[12].ts_ms);
  const cleared = p.process(sample).processed;
  assert.equal(cleared.thermal.suspect[0], false);
  assert.equal(cleared.thermal.maxSensor, 1);
  assert.ok(cleared.thermal.max > 54);
  // Sesi baru mereset suspect lengket dan pencabutan.
  startS99(p);
  assert.deepEqual(p.getSessionSummary().thermal.stickySuspect, []);
});

test('outlier yang dimulai saat beban aktif TIDAK ditandai suspect (sel panas nyata tidak disembunyikan)', () => {
  const p = new Processor({ config });
  startS99(p);
  let out;
  for (let k = 0; k < 20; k++) {
    out = p.process(mkSample({ t: T0 + k * 1000, i: -8, temps: [25 + (k >= 3 ? 30 : 0), 25, 25, 25, 25, 25] })).processed;
  }
  assert.equal(out.load.state, 'ACTIVE');
  assert.equal(out.thermal.suspectReasons[0], null);
  assert.equal(out.thermal.max, 55);
  assert.equal(out.thermal.maxSensor, 1);
});

test('lonjakan laju > maxStepCPerSample: suspect hanya pada sampel itu', () => {
  const p = new Processor({ config });
  const temps = [25, 25, 25, 25, 25, 25];
  const outs = [25, 25, 31.5, 31.7, 31.8].map((t2, k) => {
    const tt = temps.slice();
    tt[1] = t2;
    return p.process(mkSample({ t: T0 + k * 1000, i: -8, temps: tt })).processed;
  });
  assert.equal(outs[2].thermal.suspectReasons[1], 'rate');
  assert.equal(outs[2].thermal.max, 25, 'nilai lonjakan tidak ikut statistik');
  assert.equal(outs[3].thermal.suspect[1], false);
  assert.equal(outs[3].thermal.max, 31.7);
  // Selang > maxGapMs: tidak dibandingkan.
  const later = p.process(mkSample({ t: T0 + 20000, i: -8, temps: [25, 45, 25, 25, 25, 25] })).processed;
  assert.equal(later.thermal.suspect[1], false);
});

test('kanal dikecualikan (metadata sesi & config) tidak ikut statistik dan values = null', () => {
  const p = new Processor({ config });
  startS99(p, { excludedTemperatureChannels: ['T4', 6] });
  const out = p.process(mkSample({ t: T0, i: 0, temps: [25, 25.5, 26, -31.4, 25.2, 90] })).processed;
  assert.deepEqual(out.thermal.excluded, [false, false, false, true, false, true]);
  assert.equal(out.thermal.values[3], null);
  assert.equal(out.thermal.values[5], null);
  assert.equal(out.thermal.max, 26);
  assert.equal(out.thermal.availableCount, 4);
  assert.ok(out.quality.flags.includes('temp_excluded'));
  assert.equal(out.cells[3].temperatureExcluded, true);
  const cfgExcluded = new ThermalTracker({ excludedChannels: ['T2'] });
  const r = cfgExcluded.update({ temperatures: mkSample({ t: T0 }).temperatures, tMs: T0, isRest: true });
  assert.equal(r.excluded[1], true);
  assert.equal(channelIndex('t3', 6), 2);
  assert.equal(channelIndex(7, 6), null);
  assert.throws(() => cfgExcluded.clearSuspect('T9'), RangeError);
});

test('outlier butuh >= minSensorsForOutlier kanal; kanal tidak valid tidak dibandingkan', () => {
  const p = new Processor({ config });
  startS99(p);
  let out;
  for (let k = 0; k < 8; k++) out = p.process(mkSample({ t: T0 + k * 1000, i: 0, temps: [55, 20, null, null, null, null] })).processed;
  assert.equal(out.thermal.suspect[0], false, 'hanya 2 kanal: tidak dapat dinilai');
  assert.equal(out.thermal.status, 'PARTIAL');
  assert.ok(out.quality.flags.includes('thermal_partial'));
  const none = p.process(mkSample({ t: T0 + 9000, i: 0, temps: [null, null, null, null, null, null] })).processed;
  assert.equal(none.thermal.status, 'UNAVAILABLE');
  assert.equal(none.thermal.max, null);
  assert.ok(none.quality.flags.includes('thermal_unavailable'));
});

test('rise terhadap nilai awal sesi dan laju maksimum dengan jendela >= 60 s', () => {
  const p = new Processor({ config });
  startS99(p);
  let out;
  // Rampa 1 °C/menit pada T3 (dan 0,5 °C/menit kanal lain) selama 150 s.
  for (let k = 0; k <= 150; k++) {
    const base = 25 + (0.5 * k) / 60;
    const temps = [base, base, 25 + k / 60, base, base, base];
    out = p.process(mkSample({ t: T0 + k * 1000, i: -8, temps })).processed;
    if (k === 59) assert.equal(out.thermal.maxRateCPerMin, null, 'belum ada sampel berumur >= 60 s');
  }
  close(out.thermal.maxRateCPerMin, 1.0, 1e-9);
  close(out.thermal.rise, 150 / 60, 1e-9);
  close(out.thermal.risePerChannel[2], 2.5, 1e-9);
  close(out.thermal.risePerChannel[0], 1.25, 1e-9);
  close(p.getSessionSummary().thermal.peakRateCPerMin, 1.0, 1e-9);
});

test('fase: lepas beban -> pemulihan, sambung ulang, INVALID saat arus null, marker operator', () => {
  const p = new Processor({ config });
  startS99(p);
  const currents = [0, 0, -8, -8, -8, -8, -8, 0, 0, 0, 0, 0, null, 0, -8, -8, -8, -8, -8];
  const phases = currents.map((i, k) => p.process(mkSample({ t: T0 + k * 1000, i })).processed.phase);
  assert.deepEqual(phases, [
    'REST_BEFORE', 'REST_BEFORE',
    'LOAD_CONNECTED', 'LOAD_CONNECTED', 'LOAD_CONNECTED', 'ACTIVE_DISCHARGE', 'ACTIVE_DISCHARGE',
    'LOAD_DISCONNECTED', 'LOAD_DISCONNECTED', 'LOAD_DISCONNECTED', 'RECOVERY', 'RECOVERY',
    'INVALID', 'RECOVERY',
    'LOAD_CONNECTED', 'LOAD_CONNECTED', 'LOAD_CONNECTED', 'ACTIVE_DISCHARGE', 'ACTIVE_DISCHARGE'
  ]);
  // Marker "dilepas" terlalu dini: arus tetap mengalir -> kembali ACTIVE_DISCHARGE setelah T sampel.
  const marker = p.markLoad('disconnected', 'operator melepas beban');
  assert.equal(marker.kind, 'load_disconnected');
  assert.equal(marker.sessionId, 'S99');
  const more = [-8, -8, -8, -8].map((i, k) => p.process(mkSample({ t: T0 + (30 + k) * 1000, i })).processed.phase);
  assert.deepEqual(more, ['LOAD_DISCONNECTED', 'LOAD_DISCONNECTED', 'LOAD_DISCONNECTED', 'ACTIVE_DISCHARGE']);
  // Marker "tersambung" saat diam -> LOAD_CONNECTED; tanpa arus kembali ke diam.
  const q = new Processor({ config });
  startS99(q);
  q.process(mkSample({ t: T0, i: 0 }));
  q.process(mkSample({ t: T0 + 1000, i: 0 }));
  q.markLoad('connected');
  const seq = [0, 0, 0, 0].map((i, k) => q.process(mkSample({ t: T0 + (2 + k) * 1000, i })).processed.phase);
  assert.deepEqual(seq, ['LOAD_CONNECTED', 'LOAD_CONNECTED', 'LOAD_CONNECTED', 'REST_BEFORE']);
  assert.throws(() => q.markLoad('lepas'), RangeError);
  const dur = p.getSessionSummary().phaseDurationsS;
  const total = Object.values(dur).reduce((s, x) => s + x, 0);
  assert.equal(total, 33, 'durasi fase mencakup seluruh selang sampel (34 sampel, selang 1 s; 30->33)');
});

test('LoadStateDetector: debounce, histeresis, UNKNOWN saat arus null, state dapat dipulihkan', () => {
  const d = new LoadStateDetector({ activeThresholdA: 0.5, inactiveThresholdA: 0.3, debounceSamples: 2 });
  assert.equal(d.update(-0.1).state, 'UNKNOWN');
  assert.equal(d.update(-0.1).state, 'INACTIVE');
  assert.equal(d.update(-0.4).instant, 'BAND');
  assert.equal(d.update(-0.4).state, 'INACTIVE', 'pita histeresis tidak mengubah status');
  assert.equal(d.update(-0.6).state, 'INACTIVE');
  const r = d.update(-0.6);
  assert.equal(r.state, 'ACTIVE');
  assert.deepEqual(r.transition, { from: 'INACTIVE', to: 'ACTIVE' });
  assert.equal(d.update(null).state, 'UNKNOWN');
  assert.equal(d.update(-5).state, 'ACTIVE', 'kembali ke status terkonfirmasi tanpa debounce ulang');
  const restored = LoadStateDetector.fromState(JSON.parse(JSON.stringify(d.toState())), {});
  assert.equal(restored.update(-5).state, 'ACTIVE');
  assert.throws(() => new LoadStateDetector({ activeThresholdA: 0.2, inactiveThresholdA: 0.3 }), RangeError);
  const ph = new PhaseTracker();
  assert.throws(() => ph.mark('x'), RangeError);
});
