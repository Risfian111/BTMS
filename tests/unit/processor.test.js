'use strict';

/**
 * Uji Processor V2 (server/pipeline/processor.js): model beban, energi,
 * jeda, out-of-order, fallback sumber arus, SoC, kualitas, kompatibilitas V1,
 * dan pemulihan state (toState/fromState).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../config').get();
const { Processor } = require('../../server/pipeline/processor');

const T0 = 1_800_000_000_000;
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (tol ${tol})`);

let seqCounter = 0;
/** NormalizedSample sintetis (bentuk kontrak §2). */
function mkSample({
  t, ina = null, bms = null, packIna = 19.0, cellV = 3.2, temps = [25, 25.2, 25.4, 25.1, 25.3, 25.0],
  ooo = false, rebooted = false, socPct = null, seqGap = 0, basis = 'device', warnings = []
} = {}) {
  const volts = Array.isArray(cellV) ? cellV : new Array(6).fill(cellV);
  const cells = volts.map((v, i) => ({ index: i + 1, voltage: v, valid: v !== null }));
  return {
    v: 2,
    origin: 'live',
    source: 'mqtt',
    deviceId: 'UJI',
    sourceProtocol: 'esp32_can',
    seq: (seqCounter++) % 256,
    uptimeMs: t - T0 + 100000,
    receivedMs: t + 40,
    tMs: t,
    timeBasis: basis,
    deviceRebooted: rebooted,
    bootId: 0,
    canConnected: true,
    cells,
    cellVoltageSource: 'bms',
    temperatures: temps.map((v, i) => ({ index: i + 1, value: v, valid: v !== null })),
    pack: {
      voltageIna: packIna,
      cellSumBms: cells.every((c) => c.valid) ? cells.reduce((s, c) => s + c.voltage, 0) : null,
      shuntMv: ina === null ? null : ina * 0.75,
      powerInaReportedW: null
    },
    current: { inaRaw: ina, bmsRaw: bms, reference: null },
    bms: { alarmBits: 0, alarmValid: true, socPct, currentValid: bms !== null },
    flags: {
      inaPackValid: true, inaShuntValid: true, cellVoltageValid: true, bmsCurrentValid: bms !== null,
      alarmValid: true, ntcMask: 63, outOfOrder: ooo, seqGap
    },
    raw: null,
    warnings
  };
}

function session(metadata = {}, id = 'S99') {
  return { id, startedAtMs: T0, metadata: { wirewoundCount: 6, resistorNominalOhm: 6.8, ...metadata } };
}

test('model beban R_eq 1,1333 ohm: I_theo, P_theo, deviasi, C-rate, R semu INA & BMS', () => {
  const p = new Processor({ config });
  const info = p.startSession(session());
  close(info.load.equivalentOhm, 6.8 / 6);
  assert.equal(info.load.equivalentBasis, 'nominal');
  p.process(mkSample({ t: T0, ina: -8.737, bms: -13.805, packIna: 17.0 }));
  const { processed: out } = p.process(mkSample({ t: T0 + 1000, ina: -8.737, bms: -13.805, packIna: 17.0 }));
  assert.equal(out.load.state, 'ACTIVE');
  assert.equal(out.load.voltageBasis, 'pack_terminal');
  close(out.load.equivalentOhm, 1.1333333333333333);
  close(out.current.theoretical, -15.0, 1e-12);          // −V/R_eq, bertanda discharge
  close(out.load.theoreticalCurrentA, -15.0, 1e-12);
  close(out.power.theoreticalW, -255.0, 1e-9);           // −V²/R_eq
  close(out.load.theoreticalPowerW, -255.0, 1e-9);
  close(out.current.deviationTheoreticalA, 8.737 - 15.0, 1e-12);
  close(out.current.deviationTheoreticalPct, ((8.737 - 15.0) / 15.0) * 100, 1e-9);
  close(out.load.cRateActual, 8.737 / 22, 1e-12);
  close(out.load.cRateTheoretical, 15.0 / 22, 1e-12);
  close(out.load.apparentOhmIna, 17.0 / 8.737, 1e-12);
  close(out.load.apparentOhmBms, 17.0 / 13.805, 1e-12);
  // Arus teoritis tidak pernah menjadi arus terpilih; sensor tidak dirata-rata.
  assert.equal(out.current.selected, -8.737);
  assert.equal(out.current.source, 'ina');
  close(out.current.differenceInaBms, -8.737 - -13.805, 1e-12);
  close(out.power.selectedW, 17.0 * -8.737, 1e-12);
  // Sampel pertama (beban belum terkonfirmasi): teoritis null.
  const fresh = new Processor({ config });
  fresh.startSession(session());
  const first = fresh.process(mkSample({ t: T0, ina: -8.737, bms: -13.805, packIna: 17.0 })).processed;
  assert.equal(first.load.state, 'UNKNOWN');
  assert.equal(first.current.theoretical, null);
  // R semu tidak dihitung bila |I| < 0,5 A.
  const rest = fresh.process(mkSample({ t: T0 + 1000, ina: -0.2, bms: -0.3, packIna: 19.9 })).processed;
  assert.equal(rest.load.apparentOhmIna, null);
  assert.equal(rest.load.apparentOhmBms, null);
});

test('resistansi terukur menang atas nominal; tanpa jumlah wirewound model beban null', () => {
  const p = new Processor({ config });
  const info = p.startSession(session({ resistorMeasuredOhm: [7.1, 7.2, 7.0, 7.15, 7.05, 7.1] }));
  assert.equal(info.load.equivalentBasis, 'measured_each');
  close(info.load.equivalentOhm, 1 / [7.1, 7.2, 7.0, 7.15, 7.05, 7.1].reduce((g, r) => g + 1 / r, 0));
  const q = new Processor({ config });
  const info2 = q.startSession({ id: 'S98', startedAtMs: T0, metadata: {} });
  assert.equal(info2.load.equivalentOhm, null);
  q.process(mkSample({ t: T0, ina: -5, bms: -7.9 }));
  const out = q.process(mkSample({ t: T0 + 1000, ina: -5, bms: -7.9 })).processed;
  assert.equal(out.load.state, 'ACTIVE');
  assert.equal(out.current.theoretical, null);
  assert.ok(out.quality.flags.includes('load_model_unavailable'));
  // Turunan sesi yang diberikan pemanggil dipakai apa adanya.
  const r = new Processor({ config });
  const info3 = r.startSession({ ...session(), derived: { equivalentOhm: 1.2, equivalentBasis: 'measured_equivalent' } });
  assert.equal(info3.load.equivalentOhm, 1.2);
  assert.equal(info3.load.equivalentBasis, 'measured_equivalent');
});

test('tanpa sesi: energi, SoC-CC, teoritis, fase = null (bukan 0)', () => {
  const p = new Processor({ config });
  let out;
  for (let k = 0; k < 4; k++) out = p.process(mkSample({ t: T0 + k * 1000, ina: -8, bms: -12.6 })).processed;
  assert.equal(out.load.state, 'ACTIVE');
  assert.equal(out.sessionId, null);
  assert.equal(out.sampleIndex, null);
  assert.equal(out.time.elapsedS, null);
  assert.equal(out.phase, null);
  for (const ch of ['selected', 'ina', 'bms']) {
    for (const [k, v] of Object.entries(out.energy[ch])) assert.equal(v, null, `energy.${ch}.${k}`);
  }
  assert.equal(out.pack.ahSession, null);
  assert.equal(out.pack.whSession, null);
  assert.equal(out.pack.socIndicative, null);
  assert.equal(out.soc.ccSelectedPct, null);
  assert.equal(out.soc.sessionDodPct, null);
  assert.equal(out.current.theoretical, null);
  assert.equal(out.power.theoreticalW, null);
  assert.equal(out.thermal.rise, null);
  assert.equal(out.comms.lostPackets, null);
  // Nilai terukur tetap tersedia.
  assert.equal(out.current.selected, -8);
  close(out.load.cRateActual, 8 / 22);
});

test('energi tiga kanal (terpilih, INA, BMS) trapezoid pada waktu sampel; Ah null sebelum ada selang', () => {
  const p = new Processor({ config });
  p.startSession(session());
  const first = p.process(mkSample({ t: T0, ina: -10, bms: -15.8, packIna: 19 })).processed;
  assert.equal(first.energy.selected.ahDischarge, null, 'belum ada selang terintegrasi');
  assert.equal(first.pack.ahSession, null);
  let out;
  for (let k = 1; k <= 10; k++) out = p.process(mkSample({ t: T0 + k * 1000, ina: -10, bms: -15.8, packIna: 19 })).processed;
  close(out.energy.selected.ahDischarge, 100 / 3600);
  close(out.energy.ina.ahDischarge, 100 / 3600);
  close(out.energy.bms.ahDischarge, 158 / 3600);
  close(out.energy.selected.whDischarge, 19 * 100 / 3600);
  close(out.energy.bms.whDischarge, 19 * 158 / 3600, 1e-9);
  assert.equal(out.energy.selected.ahCharge, 0);
  close(out.energy.selected.ahNet, -100 / 3600);
  assert.equal(out.energy.selected.coveragePct, 100);
  assert.equal(out.energy.selected.missingStatus, 'NONE');
  assert.equal(out.energy.selected.integratedDurationS, 10);
  close(out.pack.ahSession, out.energy.selected.ahDischarge);
  close(out.pack.whSession, out.energy.selected.whDischarge);
  assert.equal(out.integration.included, true);
  assert.equal(out.sampleIndex, 10);
  assert.equal(out.time.elapsedS, 10);
});

test('pauseSession: selang jeda = excluded, sampel jeda tidak diintegrasikan', () => {
  const p = new Processor({ config });
  p.startSession(session());
  for (let k = 0; k <= 5; k++) p.process(mkSample({ t: T0 + k * 1000, ina: -10, bms: -15.8 }));
  assert.equal(p.pauseSession(), true);
  let paused;
  for (let k = 6; k <= 8; k++) paused = p.process(mkSample({ t: T0 + k * 1000, ina: -10, bms: -15.8 })).processed;
  assert.ok(paused.quality.flags.includes('session_paused'));
  assert.equal(paused.integration.included, false);
  close(paused.energy.selected.ahDischarge, 50 / 3600, 1e-12);
  assert.equal(p.resumeSession(), true);
  const resumed = p.process(mkSample({ t: T0 + 9000, ina: -10, bms: -15.8 })).processed;
  assert.ok(resumed.quality.flags.includes('integration_resumed'));
  const out = p.process(mkSample({ t: T0 + 10000, ina: -10, bms: -15.8 })).processed;
  close(out.energy.selected.ahDischarge, 60 / 3600, 1e-12);
  assert.equal(out.energy.selected.excludedDurationS, 4);
  assert.equal(out.energy.selected.missingDurationS, 0);
  assert.equal(out.energy.selected.coveragePct, 100, 'jeda disengaja bukan data hilang');
});

test('sampel out-of-order disimpan tetapi tidak diintegrasikan dan tidak mengubah state', () => {
  const p = new Processor({ config });
  p.startSession(session());
  for (let k = 0; k <= 3; k++) p.process(mkSample({ t: T0 + k * 1000, ina: -10, bms: -15.8 }));
  const before = p.toState();
  const late = p.process(mkSample({ t: T0 + 1500, ina: 0, bms: 0, ooo: true })).processed;
  assert.equal(late.integration.included, false);
  assert.equal(late.ingest.outOfOrder, true);
  assert.equal(late.phase, 'INVALID');
  assert.equal(late.load.state, 'ACTIVE', 'status beban tidak terpengaruh sampel lama');
  close(late.energy.selected.ahDischarge, 30 / 3600, 1e-12);
  assert.ok(late.quality.flags.includes('current_selected_unavailable') === false);
  const after = p.toState();
  assert.deepEqual(after.loadState, before.loadState);
  assert.deepEqual(after.integrators, before.integrators);
  const next = p.process(mkSample({ t: T0 + 4000, ina: -10, bms: -15.8 })).processed;
  close(next.energy.selected.ahDischarge, 40 / 3600, 1e-12);
});

test('reboot perangkat memutus integrasi (missing), bukan dijembatani', () => {
  const p = new Processor({ config });
  p.startSession(session());
  for (let k = 0; k <= 3; k++) p.process(mkSample({ t: T0 + k * 1000, ina: -10, bms: -15.8 }));
  const boot = p.process(mkSample({ t: T0 + 8000, ina: -10, bms: -15.8, rebooted: true })).processed;
  assert.equal(boot.integration.included, false);
  const out = p.process(mkSample({ t: T0 + 9000, ina: -10, bms: -15.8 })).processed;
  close(out.energy.selected.ahDischarge, 40 / 3600, 1e-12);
  assert.equal(out.energy.selected.missingDurationS, 5);
  assert.equal(out.energy.selected.missingStatus, 'SIGNIFICANT');
});

test('fallback otomatis opsional: mati -> arus terpilih null; hidup -> pindah ke BMS dengan switchEvent', () => {
  const off = new Processor({ config });
  off.startSession(session());
  let r;
  for (let k = 0; k < 5; k++) r = off.process(mkSample({ t: T0 + k * 1000, ina: null, bms: -7.9 }));
  assert.equal(r.processed.current.selected, null);
  assert.equal(r.processed.current.source, 'ina');
  assert.equal(r.switchEvent, null);
  assert.equal(r.processed.quality.level, 'BAD');

  const p = new Processor({ config });
  p.startSession(session({ autoFallback: true }));
  const events = [];
  const seqIna = [-5, -5, null, null, null, null, -5, -5, -5, -5, -5];
  const outs = seqIna.map((ina, k) => {
    const res = p.process(mkSample({ t: T0 + k * 1000, ina, bms: -7.9 }));
    if (res.switchEvent) events.push({ k, ...res.switchEvent });
    return res.processed;
  });
  assert.equal(outs[2].current.selected, null, 'belum 3 sampel tidak valid');
  assert.equal(outs[4].current.source, 'bms');
  assert.equal(outs[4].current.selected, -7.9);
  assert.equal(outs[4].current.fallbackActive, true);
  assert.ok(outs[4].quality.flags.includes('current_fallback_active'));
  assert.equal(events.length, 2);
  assert.deepEqual([events[0].from, events[0].to, events[0].reason, events[0].automatic], ['ina', 'bms', 'primary_invalid', true]);
  assert.equal(events[0].k, 4);
  assert.equal(events[0].sessionId, 'S99');
  assert.deepEqual([events[1].from, events[1].to, events[1].reason], ['bms', 'ina', 'primary_restored']);
  assert.equal(outs[10].current.source, 'ina');

  // Pilihan manual operator.
  const ev = p.setPrimarySource('bms', 'operator');
  assert.deepEqual([ev.from, ev.to, ev.reason, ev.automatic], ['ina', 'bms', 'operator', false]);
  const after = p.process(mkSample({ t: T0 + 20000, ina: -5, bms: -7.9 })).processed;
  assert.equal(after.current.selected, -7.9);
  assert.equal(after.current.source, 'bms');
  assert.throws(() => p.setPrimarySource('theoretical'), RangeError);
});

test('sumber utama reference tanpa alat acuan: arus terpilih null, BUKAN arus teoritis', () => {
  const p = new Processor({ config });
  p.startSession(session({ currentSourcePrimary: 'reference' }));
  let out;
  for (let k = 0; k < 4; k++) out = p.process(mkSample({ t: T0 + k * 1000, ina: -8, bms: -12.6 })).processed;
  assert.equal(out.current.selected, null);
  assert.equal(out.current.source, 'reference');
  assert.equal(out.current.theoretical, null, 'status beban UNKNOWN tanpa arus terpilih');
  assert.equal(out.quality.level, 'BAD');
});

test('kalibrasi aktif diterapkan ke kanal terkalibrasi; raw tidak berubah; versi dicatat', () => {
  const p = new Processor({ config, calibrations: { ina: { gain: 1.5765, offset: 0, version: 'INA-v2' } } });
  const out = p.process(mkSample({ t: T0, ina: -8, bms: -12.6 })).processed;
  assert.equal(out.current.inaRaw, -8);
  close(out.current.inaCalibrated, -8 * 1.5765);
  assert.equal(out.current.bmsCalibrated, -12.6);
  assert.deepEqual(out.current.calibrationVersion, { ina: 'INA-v2', bms: null });
  p.setCalibrations({ ina: { gain: 1, offset: 0.05, version: 'INA-v3' }, bms: { gain: 0.99, offset: 0, version: 'BMS-v1' } });
  const out2 = p.process(mkSample({ t: T0 + 1000, ina: -8, bms: -12.6 })).processed;
  close(out2.current.inaCalibrated, -7.95);
  close(out2.current.bmsCalibrated, -12.474);
  assert.deepEqual(out2.current.calibrationVersion, { ina: 'INA-v3', bms: 'BMS-v1' });
});

test('SoC: awal manual (absolut) vs tidak diketahui (relatif) vs dari BMS', () => {
  const run = (md, socPct = null) => {
    const p = new Processor({ config });
    p.startSession(session(md));
    let out;
    // 22 Ah x 10 % = 2,2 Ah = 7920 A·s -> 792 selang 1 s pada 10 A.
    for (let k = 0; k <= 792; k++) out = p.process(mkSample({ t: T0 + k * 1000, ina: -10, bms: -15.8, socPct })).processed;
    return out;
  };
  const manual = run({ initialSocPct: 80 });
  assert.equal(manual.soc.initialMethod, 'manual');
  assert.equal(manual.soc.basis, 'absolute');
  close(manual.soc.ccSelectedPct, 70, 1e-9);
  close(manual.soc.estimatedPct, 70, 1e-9);
  close(manual.pack.socIndicative, 70, 1e-9);
  close(manual.soc.dodPct, 30, 1e-9);
  close(manual.soc.remainingAh, 15.4, 1e-9);
  close(manual.soc.ccBmsPct, 80 - 15.8, 1e-9);
  assert.equal(manual.soc.capacityAh, 22);

  const unknown = run({});
  assert.equal(unknown.soc.initialMethod, 'unknown');
  assert.equal(unknown.soc.basis, 'relative');
  assert.equal(unknown.soc.ccSelectedPct, null);
  assert.equal(unknown.soc.estimatedPct, null);
  assert.equal(unknown.soc.dodPct, null);
  close(unknown.soc.sessionDodPct, 10, 1e-9);
  close(unknown.soc.deltaSocPct, -10, 1e-9);

  const fromBms = run({}, 90);
  assert.equal(fromBms.soc.initialMethod, 'bms');
  close(fromBms.soc.ccSelectedPct, 80, 1e-9);
  assert.equal(fromBms.soc.bmsPct, 90);
});

test('kualitas: BAD bila arus/tegangan terpilih null, DEGRADED bila ada peringatan, GOOD bila bersih', () => {
  const p = new Processor({ config });
  const good = p.process(mkSample({ t: T0, ina: -1, bms: -1.6 })).processed;
  assert.equal(good.quality.level, 'GOOD');
  assert.deepEqual(good.quality.flags, []);
  assert.equal(good.pack.valid, true);
  const fallbackV = p.process(mkSample({ t: T0 + 1000, ina: -1, bms: -1.6, packIna: null })).processed;
  assert.equal(fallbackV.voltages.packSelectedSource, 'bms_cell_sum');
  close(fallbackV.voltages.packSelected, 19.2, 1e-9);
  assert.equal(fallbackV.pack.voltageSource, 'cell_sum');
  assert.equal(fallbackV.quality.level, 'DEGRADED');
  assert.ok(fallbackV.quality.flags.includes('pack_voltage_from_cells'));
  const noV = p.process(mkSample({ t: T0 + 2000, ina: -1, bms: -1.6, packIna: null, cellV: [3.2, 3.2, null, 3.2, 3.2, 3.2] })).processed;
  assert.equal(noV.voltages.packSelected, null);
  assert.equal(noV.quality.level, 'BAD');
  assert.ok(noV.quality.flags.includes('pack_voltage_unavailable'));
  assert.equal(noV.pack.valid, false);
  assert.equal(noV.power.selectedW, null);
  const noI = p.process(mkSample({ t: T0 + 3000, ina: null, bms: -1.6 })).processed;
  assert.equal(noI.quality.level, 'BAD');
  assert.ok(noI.quality.flags.includes('current_selected_unavailable'));
  assert.equal(noI.load.state, 'UNKNOWN');
  const warned = p.process(mkSample({ t: T0 + 4000, ina: -1, bms: -1.6,
    warnings: [{ code: 'seq_gap', message: '2 paket hilang' }] })).processed;
  assert.equal(warned.quality.level, 'DEGRADED');
  assert.deepEqual(warned.warnings, [{ code: 'seq_gap', message: '2 paket hilang' }]);
});

test('field kompatibel V1 terisi dari blok V2', () => {
  const p = new Processor({ config });
  p.startSession(session({ initialSocPct: 95 }));
  p.process(mkSample({ t: T0, ina: -6, bms: -9.5, packIna: 18.5 }));
  const out = p.process(mkSample({ t: T0 + 1000, ina: -6, bms: -9.5, packIna: 18.5,
    cellV: [3.1, 3.12, 3.08, 3.11, 3.09, 3.05] })).processed;
  assert.equal(out.seq !== undefined, true);
  assert.equal(out.tArduino, out.time.tMs - T0 + 100000);
  assert.equal(out.tServerMs, out.time.tMs);
  assert.equal(out.pack.voltage, out.voltages.packSelected);
  assert.equal(out.pack.voltageSource, 'ina_pack');
  assert.equal(out.pack.current, out.current.selected);
  assert.equal(out.pack.power, out.power.selectedW);
  assert.equal(out.pack.ahSession, out.energy.selected.ahDischarge);
  assert.equal(out.pack.socIndicative, out.soc.estimatedPct);
  assert.equal(out.pack.currentSpread, null);
  assert.equal(out.bms.current, out.current.bmsCalibrated);
  assert.equal(out.voltage.min, 3.05);
  assert.equal(out.voltage.minCell, 6);
  assert.equal(out.voltage.max, 3.12);
  assert.equal(out.voltage.maxCell, 2);
  close(out.voltage.delta, 0.07, 1e-12);
  close(out.voltages.cellDeltaMv, 70, 1e-9);
  close(out.voltages.cellSum, 18.55, 1e-9);
  assert.equal(out.voltage.deltaUncertainty, null, 'ketidakpastian simpul tidak berlaku untuk sel JK BMS');
  assert.equal(out.temp.max, out.thermal.max);
  assert.equal(out.temp.maxSensor, out.thermal.maxSensor);
  assert.deepEqual(out.arduinoAlarms, { ov: null, uv: null, oc: null, ot: null });
  assert.equal(out.validMask.node, 0);
  assert.equal(out.validMask.temp, 63);
  assert.equal(out.alarms, null);
  assert.equal(out.v2, true);
  assert.equal(out.origin, 'live');
  assert.equal(out.time.iso, new Date(out.time.tMs).toISOString());
  assert.ok(out.cells.every((c) => c.nodeVoltage === null && c.bmsVoltage === null));
  assert.equal(out.comms.can, 'OK');
  assert.equal(out.comms.ina, 'OK');
  assert.equal(out.comms.bms, 'OK');
  assert.equal(out.comms.mqtt, 'UNKNOWN');
  assert.equal(out.comms.db, null);
  assert.equal(out.comms.freshnessMs, 40);
  const withCtx = p.process(mkSample({ t: T0 + 2000, ina: -6, bms: -9.5, seqGap: 2 }),
    { linkStatus: { state: 'ONLINE', transport: 'mqtt', rateHz: 0.99, stale: false }, dbOk: false }).processed;
  assert.equal(withCtx.comms.mqtt, 'OK');
  assert.equal(withCtx.comms.db, 'ERROR');
  assert.equal(withCtx.comms.packetRateHz, 0.99);
  assert.equal(withCtx.comms.lostPackets, 2);
});

test('toState/fromState: sesi dipulihkan, downtime tercatat missing, indeks & suspect lanjut', () => {
  const temps = (t1) => [t1, 25.1, 25.3, 25.0, 25.2, 24.9];
  const feed = (p, from, to) => {
    let out;
    for (let k = from; k <= to; k++) {
      const loaded = k >= 6;
      out = p.process(mkSample({ t: T0 + k * 1000, ina: loaded ? -10 : 0.01, bms: loaded ? -15.8 : 0, temps: temps(55) })).processed;
    }
    return out;
  };
  const a = new Processor({ config });
  a.startSession(session({ initialSocPct: 90 }));
  const mid = feed(a, 0, 15);
  assert.equal(mid.thermal.suspectReasons[0], 'outlier_rest');
  const state = JSON.parse(JSON.stringify(a.toState()));
  const ref = feed(a, 16, 30);

  const b = Processor.fromState(state, { config });
  const restored = feed(b, 17, 30);   // sampel 16 hilang saat "server mati"
  assert.equal(restored.sessionId, 'S99');
  assert.equal(restored.sampleIndex, 29, 'indeks melanjutkan dari state');
  assert.equal(restored.thermal.suspectReasons[0], 'outlier_rest', 'suspect lengket bertahan');
  assert.equal(restored.phase, 'ACTIVE_DISCHARGE');
  assert.equal(restored.soc.initialMethod, 'manual');
  assert.equal(restored.soc.initialPct, 90);
  // Referensi: 24 selang beban (6..30). Pulih: selang 15->17 hilang (2 s missing).
  close(ref.energy.selected.ahDischarge, (10 * 24 + 0.5 * 10) / 3600, 1e-9);
  close(restored.energy.selected.ahDischarge, ref.energy.selected.ahDischarge - 20 / 3600, 1e-9);
  assert.equal(restored.energy.selected.missingDurationS, 2);
  // 28 s terintegrasi dari 30 s teramati = 93,3 % -> MODERATE (domain/energy).
  close(restored.energy.selected.coveragePct, (28 / 30) * 100, 1e-9);
  assert.equal(restored.energy.selected.missingStatus, 'MODERATE');
  // Indeks dapat dilanjutkan dari database.
  const c = Processor.fromState(state, { config, sampleIndex: 100 });
  assert.equal(c.process(mkSample({ t: T0 + 40000, ina: -10, bms: -15.8 })).processed.sampleIndex, 100);
  assert.throws(() => Processor.fromState({ v: 99 }, { config }));
});

test('stopSession mengembalikan ringkasan akhir; sampel sesudahnya tanpa energi', () => {
  const p = new Processor({ config });
  p.startSession(session());
  for (let k = 0; k <= 4; k++) p.process(mkSample({ t: T0 + k * 1000, ina: -10, bms: -15.8 }));
  const summary = p.stopSession();
  assert.equal(summary.sessionId, 'S99');
  assert.equal(summary.samples, 5);
  close(summary.energy.selected.ahDischarge, 40 / 3600, 1e-12);
  close(summary.energy.bms.ahDischarge, 63.2 / 3600, 1e-12);
  assert.ok(summary.phaseDurationsS.ACTIVE_DISCHARGE > 0 || summary.phaseDurationsS.LOAD_CONNECTED > 0);
  assert.equal(p.stopSession(), null);
  const after = p.process(mkSample({ t: T0 + 6000, ina: -10, bms: -15.8 })).processed;
  assert.equal(after.energy.selected.ahDischarge, null);
  assert.equal(after.sessionId, null);
  assert.throws(() => p.startSession({ id: '' }), TypeError);
  assert.throws(() => p.process({ v: 1 }), TypeError);
});
