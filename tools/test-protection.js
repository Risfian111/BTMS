'use strict';

/**
 * Uji terarah kejujuran status proteksi:
 *   - data hilang tidak boleh dibaca sebagai arus nol (trip) atau pemulihan (alarm selesai)
 *   - sumber/cara deteksi trip dilaporkan apa adanya
 *   - URL broker yang dikirim ke browser tidak membawa kredensial
 * Jalankan: npm run test:protection
 */

const assert = require('node:assert/strict');
const config = require('../config').get();
const { MqttTelemetryAdapter } = require('../server/mqtt/telemetry');
const { ProtectionEngine } = require('../server/pipeline/protect');
const { MqttLink, publicBrokerUrl, usesTls } = require('../server/mqtt/link');

const debounce = config.protection.debounceSamples;
// Adapter baru untuk setiap uji: riwayat sensor dari uji lain tidak ikut terbawa.
let adapter = null;
let seq = 0;

function sample(overrides = {}) {
  seq = (seq + 1) % 256;
  return adapter.adapt({
    device_id: 'TEST',
    uptime_ms: seq * 1000,
    seq,
    cell_voltages: [3.30, 3.30, 3.31, 3.30, 3.29, 3.30],
    pack_voltage_v: 19.8,
    pack_current_a: 8.8,
    pack_power_w: 174.2,
    ina_pack_valid: true,
    cell_voltage_valid: true,
    temperatures_c: [25, 25, 25, 25, 25, 25],
    temperature_valid: [true, true, true, true, true, true],
    can_connected: true,
    ...overrides
  }, seq * 1000);
}

let passed = 0;
function test(name, fn) {
  adapter = new MqttTelemetryAdapter(config);
  seq = 0;
  fn();
  passed++;
  console.log(`  ok  ${name}`);
}

test('tanpa sesi dan tanpa status BMS: deteksi trip "unavailable"', () => {
  const p = new ProtectionEngine(config);
  const s = p.evaluate(sample());
  assert.equal(s.tripDetection, 'unavailable');
  assert.equal(s.bmsTripped, false);
  assert.equal(s.overall, 'NORMAL');
});

test('awal sesi, tanpa beban, arus nol tidak menyimpulkan trip', () => {
  const p = new ProtectionEngine(config);
  p.setExpectedCurrent(8.8);
  p.setLoadRequested(true);
  for (let i = 0; i < 20; i++) {
    const s = p.evaluate(sample({pack_current_a:0,bms_current_valid:true,bms_current_a:0}));
    assert.equal(s.bmsTripped,false);
  }
});

test('arus tidak terbaca (INA tidak valid) TIDAK dianggap trip', () => {
  const p = new ProtectionEngine(config);
  p.setExpectedCurrent(8.8);
  let s;
  for (let i = 0; i < debounce * 3; i++) s = p.evaluate(sample({ ina_pack_valid: false }));
  assert.equal(s.bmsTripped, false);
  assert.equal(s.state, 'SENSOR_FAULT');
  assert.equal(p.getEvents().filter(e => e.type === 'BMS_TRIP').length, 0);
});

test('CAN terputus TIDAK dianggap trip', () => {
  const p = new ProtectionEngine(config);
  p.setExpectedCurrent(8.8);
  let s;
  for (let i = 0; i < debounce * 3; i++) s = p.evaluate(sample({ can_connected: false }));
  assert.equal(s.bmsTripped, false);
  assert.equal(s.state, 'CAN_OFFLINE');
  assert.equal(p.getEvents().filter(e => e.type === 'BMS_TRIP').length, 0);
});

test('trip inferensi hanya sesudah beban diminta dan dua kanal stabil, satu event hingga pulih', () => {
  const p = new ProtectionEngine(config);
  const loaded = {bms_current_valid:true,bms_current_a:-8.8};
  const stopped = {...loaded,pack_current_a:0,bms_current_a:0};
  p.setLoadRequested(true);
  for (let i=0;i<15;i++) p.evaluate(sample(loaded));
  for (let i=1;i<=10;i++) {
    const s = p.evaluate(sample(stopped));
    assert.equal(s.bmsTripped,i>=debounce);
    if (i>=debounce) assert.equal(s.state,'BMS_TRIP_INFERRED');
  }
  assert.equal(p.getEvents().filter(e=>e.type==='BMS_TRIP').length,1);
  assert.equal(p.evaluate(sample(loaded)).closedEvents.length,1);
  p.setLoadRequested(false);
  for(let i=0;i<15;i++) p.evaluate(sample(loaded));
  for(let i=0;i<5;i++) assert.equal(p.evaluate(sample(stopped)).bmsTripped,false);
});

test('alarm JK saja bukan trip, bukti pemutusan eksplisit adalah trip',()=>{
  const p = new ProtectionEngine(config);
  const a = {alarm_valid:true,alarm_bits:2048};
  assert.equal(p.evaluate(sample(a)).state,'ALARM');
  const claim={...a,bms_trip_confirmed:true,bms_trip_valid:true};
  assert.equal(p.evaluate(sample(claim)).bmsTripped,false);
  const s=p.evaluate(sample({...claim,discharge_mosfet_on:false}));
  assert.equal(s.state,'BMS_TRIP_CONFIRMED');
});

test('OC tetap didebounce tanpa inferensi trip',()=>{
  const p=new ProtectionEngine(config);
  for(let i=1;i<=debounce;i++){
    const s=p.evaluate(sample({pack_current_a:21}));
    assert.equal(s.parameters.oc.state==='ALARM',i===debounce);
  }
});

test('parameter tanpa data ditandai hasData=false', () => {
  const p = new ProtectionEngine(config);
  const s = p.evaluate(sample({ ina_pack_valid: false, temperature_valid: [false, false, false, false, false, false] }));
  assert.equal(s.parameters.oc.hasData, false);
  assert.equal(s.parameters.ot.hasData, false);
  assert.equal(s.parameters.ov.hasData, true);
});

test('ALARM tidak "pulih" hanya karena data hilang', () => {
  const p = new ProtectionEngine(config);
  const hot = { temperatures_c: [25, 25, 50, 25, 25, 25] };
  let s;
  for (let i = 0; i < debounce; i++) s = p.evaluate(sample(hot));
  assert.equal(s.parameters.ot.state, 'ALARM');
  const noTemp = { temperature_valid: [false, false, false, false, false, false] };
  for (let i = 0; i < config.protection.clearDebounceSamples * 3; i++) s = p.evaluate(sample(noTemp));
  assert.equal(s.parameters.ot.state, 'ALARM');
  assert.equal(s.parameters.ot.hasData, false);
  assert.equal(s.overall, 'ALARM');
  // Sensor harus wajar berturut-turut lebih dulu, baru suhu di bawah batas dihitung sebagai pulih.
  const recovery = config.temperature.fault.singleRecoverySamples + config.protection.clearDebounceSamples - 1;
  for (let i = 1; i <= recovery; i++) {
    s = p.evaluate(sample());
    assert.equal(s.parameters.ot.state === 'ALARM', i < recovery);
  }
  assert.equal(s.parameters.ot.state, 'NORMAL');
  assert.equal(s.closedEvents.filter(e=>e.parameter==='ot').length, 1);
});

test('URL broker publik membuang kredensial dan query', () => {
  assert.equal(publicBrokerUrl('mqtts://user:rahasia@broker.example.com:8883/?x=1'), 'mqtts://broker.example.com:8883');
  assert.equal(publicBrokerUrl('wss://u:p@broker.example.com:8884/mqtt'), 'wss://broker.example.com:8884/mqtt');
  assert.equal(publicBrokerUrl('mqtt://broker.hivemq.com:1883'), 'mqtt://broker.hivemq.com:1883');
  assert.equal(usesTls('mqtts://broker.example.com:8883'), true);
  assert.equal(usesTls('wss://broker.example.com:8884/mqtt'), true);
  assert.equal(usesTls('mqtt://broker.hivemq.com:1883'), false);
});

test('status link tidak membawa kredensial', () => {
  const link = new MqttLink({ ...config, mqtt: { ...config.mqtt, url: 'mqtts://user:rahasia@broker.example.com:8883', username: '', password: '' } });
  const status = link.getStatus();
  assert.equal(JSON.stringify(status).includes('rahasia'), false);
  assert.equal(status.tls, true);
  assert.equal(status.authenticated, true);
});

console.log(`Protection & status: OK (${passed} uji)`);
