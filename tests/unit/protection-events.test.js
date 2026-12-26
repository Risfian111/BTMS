'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Bench, frame, T0 } = require('../helpers/frames');

const trips = (bench) => bench.events('trip');
/** Beban diminta operator lalu mengalir stabil selama `seconds`. */
function loaded(bench, seconds = 15, amps = 10) {
  bench.run(5);
  bench.engine.setLoadRequested(true);
  return bench.run(seconds, { amps });
}

test('arus nol sejak sesi dimulai atau beban belum terpasang bukan trip', () => {
  const bench = new Bench();
  bench.engine.setLoadRequested(true);
  const t = bench.run(300);
  assert.equal(trips(bench).length, 0);
  assert.equal(t.status.bmsTripped, false);
  assert.equal(t.status.tripDetection, 'inferred');
});

test('discharge singkat di bawah syarat stabil bukan trip', () => {
  const bench = new Bench();
  loaded(bench, 5);
  bench.run(30);
  assert.equal(trips(bench).length, 0);
});

test('operator melepas beban setelah mematikan permintaan beban bukan trip', () => {
  const bench = new Bench();
  loaded(bench, 60);
  bench.engine.setLoadRequested(false);
  const t = bench.run(60);
  assert.equal(trips(bench).length, 0);
  assert.equal(t.status.tripDetection, 'unavailable');
});

test('arus putus saat beban masih diminta menjadi satu trip inferensi', () => {
  const bench = new Bench();
  loaded(bench, 20);
  const t = bench.run(136);
  assert.equal(trips(bench).length, 1, '136 sampel trip tetap satu kejadian');
  const [event] = trips(bench);
  assert.equal(event.source, 'inferred');
  assert.equal(event.type, 'BMS_TRIP');
  assert.match(event.note, /Belum dikonfirmasi JK BMS/);
  assert.match(event.note, /10\.0 A selama \d+ s/);
  assert.equal(t.status.state, 'BMS_TRIP_INFERRED');
  // Arus kembali: kejadian ditutup. Putus lagi setelah stabil: kejadian kedua.
  bench.run(20, { amps: 10 });
  assert.ok(event.tEnd);
  bench.run(10);
  assert.equal(trips(bench).length, 2);
});

test('hanya satu sensor yang turun: bukan trip', () => {
  const ina = new Bench();
  loaded(ina, 20);
  ina.run(30, { amps: 10, shunt_voltage_mv: 0, pack_current_a: 0 });
  assert.equal(trips(ina).length, 0);
  const jk = new Bench();
  loaded(jk, 20);
  jk.run(30, { amps: 10, bms_current_a: 0 });
  assert.equal(trips(jk).length, 0);
});

test('kehilangan INA226, BMS, CAN atau MQTT saat beban aktif bukan trip', () => {
  const lost = {
    ina: { amps: 0, ina_pack_valid: false, ina_shunt_valid: false },
    bms: { amps: 0, bms_current_valid: false, alarm_valid: false, cell_voltage_valid: false },
    can: { can_connected: false }
  };
  for (const [name, fields] of Object.entries(lost)) {
    const bench = new Bench();
    loaded(bench, 20);
    bench.run(20, fields);
    bench.run(20);
    assert.equal(trips(bench).length, 0, name);
  }
  // MQTT putus 60 s, lalu tersambung kembali dengan arus nol.
  const bench = new Bench();
  loaded(bench, 20);
  bench.k += 60;
  bench.run(20);
  assert.equal(trips(bench).length, 0, 'mqtt');
});

test('trip terkonfirmasi memerlukan status MOSFET atau penyebab dari BMS', () => {
  const claim = { bms_trip_confirmed: true, bms_trip_valid: true };
  const bench = new Bench();
  assert.equal(bench.run(3, claim).status.bmsTripped, false);
  const t = bench.run(1, { ...claim, discharge_mosfet_on: false });
  assert.equal(t.status.state, 'BMS_TRIP_CONFIRMED');
  assert.equal(trips(bench)[0].source, 'jkbms');
  const reason = new Bench();
  assert.equal(reason.run(1, { ...claim, bms_trip_reason: 'CELL_UVP' }).status.state, 'BMS_TRIP_CONFIRMED');
  const offline = new Bench();
  assert.equal(offline.run(1, { ...claim, discharge_mosfet_on: false, can_connected: false }).status.bmsTripped, false);
});

test('debounce ambang: dua sampel diabaikan, tiga sampel satu alarm, pulih dengan histeresis', () => {
  const bench = new Bench();
  const high = { cell_voltages: [3.66, 3.3, 3.3, 3.3, 3.3, 3.3], pack_voltage_v: 20.1 };
  bench.run(5);
  bench.run(2, high);
  bench.run(5);
  assert.equal(bench.events('ov').length, 0);
  bench.run(40, high);
  assert.equal(bench.events('ov').length, 1);
  assert.equal(bench.events('ov')[0].target, 'sel1');
  // 3,62 V sudah di bawah batas tetapi masih di dalam histeresis 0,05 V.
  bench.run(20, { ...high, cell_voltages: [3.62, 3.3, 3.3, 3.3, 3.3, 3.3] });
  assert.equal(bench.events('ov')[0].tEnd, null);
  bench.run(3);
  assert.ok(bench.events('ov')[0].tEnd);
});

test('alarm tegangan tidak pulih hanya karena datanya hilang', () => {
  const bench = new Bench();
  bench.run(5, { cell_voltages: [2.4, 3.2, 3.2, 3.2, 3.2, 3.2] });
  assert.equal(bench.events('uv').length, 1);
  const t = bench.run(30, { cell_voltage_valid: false });
  assert.equal(bench.events('uv')[0].tEnd, null);
  assert.equal(t.status.parameters.uv.state, 'ALARM');
  assert.equal(t.status.parameters.uv.hasData, false);
});

test('arus berlebih dinilai dari pembacaan terbesar ketiga kanal', () => {
  const bench = new Bench();
  const t = bench.run(5, { amps: 10, bms_current_a: -21 });
  assert.equal(t.status.parameters.oc.state, 'ALARM');
  assert.equal(t.status.parameters.oc.actual, 21);
});

test('perubahan bit alarm JK menjadi kejadian baru dengan nama bitnya', () => {
  const bench = new Bench();
  bench.run(10, { alarm_bits: 0b1000_0000_0000 });
  bench.run(10, { alarm_bits: 0b10_1000_0000_0000 });
  const t = bench.run(1, { alarm_bits: 1 << 20 });
  const events = bench.events('bms_alarm');
  assert.equal(events.length, 3);
  assert.match(events[0].note, /cell UVP/);
  assert.match(events[1].note, /cell UVP.*discharge OCP/);
  assert.match(events[2].note, /bit 20/);
  assert.equal(t.status.overall, 'ALARM');
  bench.run(1);
  assert.ok(events[2].tEnd);
  // Alarm yang tidak dapat dibaca bukan alarm yang pulih.
  bench.run(1, { alarm_bits: 2048 });
  const unread = bench.run(5, { alarm_valid: false, alarm_bits: 0 });
  assert.equal(bench.events('bms_alarm')[3].tEnd, null);
  assert.equal(unread.status.overall, 'ALARM');
});

test('gangguan sensor dibuka dan ditutup sebagai kejadian, bukan berkedip', () => {
  const bench = new Bench();
  bench.run(20);
  bench.run(40, (i) => ({ temperatures_c: [i % 3 ? 5 + 4 * i : null, 30, 30, 30, 30, 30], temperature_valid: [i % 3 > 0, true, true, true, true, true], ntc_valid_mask: i % 3 ? 63 : 62 }));
  const events = bench.events('ntc1');
  assert.equal(events.length, 1);
  assert.equal(events[0].category, 'SENSOR');
  assert.match(events[0].note, /TT01/);
  bench.run(80);
  assert.ok(events[0].tEnd);
});

test('selisih tegangan sel hanya dinilai setelah istirahat', () => {
  const uneven = { cell_voltages: [3.45, 3.297, 3.45, 3.45, 3.45, 3.297], pack_voltage_v: 20.4 };
  const loadedBench = new Bench();
  loadedBench.run(300, { ...uneven, amps: 10 });
  assert.equal(loadedBench.events('cell_imbalance').length, 0);
  const rest = new Bench();
  rest.run(119, uneven);
  assert.equal(rest.events('cell_imbalance').length, 0);
  rest.run(10, uneven);
  const [event] = rest.events('cell_imbalance');
  assert.equal(event.severity, 'ALARM');
  assert.match(event.note, /153 mV saat istirahat/);
});

test('kejadian diakui tetap aktif sampai penyebabnya hilang', () => {
  const bench = new Bench();
  bench.run(5, { amps: 25 });
  const [event] = bench.events('oc');
  assert.equal(bench.engine.acknowledge(event.id), true);
  const t = bench.run(5, { amps: 25 });
  assert.equal(event.acknowledged, true);
  assert.equal(event.tEnd, null);
  assert.equal(t.status.active.find((e) => e.id === event.id).acknowledged, true);
  assert.equal(bench.engine.acknowledge('EV_9999'), false);
});

test('sesi baru menutup kejadian aktif dan membukanya lagi untuk sesi tersebut', () => {
  const bench = new Bench();
  bench.run(5, { amps: 25 });
  const [before] = bench.events('oc');
  const closed = bench.engine.resetSession(T0 + 66000);
  assert.deepEqual(closed.map((e) => e.parameter), ['oc']);
  assert.match(before.endNote, /sesi baru/);
  bench.run(3, { amps: 25 });
  assert.equal(bench.engine.getEvents().filter((e) => e.parameter === 'oc').length, 1);
});

test('MQTT_OFFLINE dan DATA_STALE dibedakan dan dicatat sekali', () => {
  const { engine } = new Bench();
  const at = (link, s) => engine.communication({ transport: 'mqtt', ...link }, T0 + s * 1000);
  assert.equal(at({ connected: true, stale: false }, 0).state, null);
  assert.equal(at({ connected: true, stale: true }, 1).state, 'DATA_STALE');
  assert.equal(at({ connected: true, stale: true }, 2).newEvents.length, 0);
  const offline = at({ connected: false, stale: true }, 3);
  assert.equal(offline.state, 'MQTT_OFFLINE');
  assert.deepEqual(offline.closedEvents.map((e) => e.parameter), ['DATA_STALE']);
  assert.deepEqual(at({ connected: true, stale: false }, 4).closedEvents.map((e) => e.parameter), ['MQTT_OFFLINE']);
  assert.equal(engine.getEvents().length, 2);
});

test('status UNKNOWN bila alarm JK tidak dapat dibaca, bukan NORMAL', () => {
  const bench = new Bench();
  assert.equal(bench.run(5).status.state, 'NORMAL');
  const t = bench.run(5, { alarm_valid: false });
  assert.equal(t.status.state, 'UNKNOWN');
  assert.notEqual(t.quality, 'GOOD');
});

test('payload mentah tidak berubah oleh pemrosesan', () => {
  const bench = new Bench();
  const text = JSON.stringify(frame(1, { amps: 10 }), null, 1);
  const t = bench.send(Buffer.from(text), T0 + 61000);
  assert.equal(t.rawPayload, text);
  assert.equal(Object.keys(t).includes('rawPayload'), false, 'tidak ikut disiarkan ke browser');
});
