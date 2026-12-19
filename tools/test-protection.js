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
const adapter = new MqttTelemetryAdapter(config);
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

test('sesi aktif: arus ~0 A memicu trip bertanda "inferred" setelah debounce', () => {
  const p = new ProtectionEngine(config);
  p.setExpectedCurrent(8.8);
  let s;
  for (let i = 0; i < debounce; i++) s = p.evaluate(sample({ pack_current_a: 0, pack_power_w: 0 }));
  assert.equal(s.tripDetection, 'inferred');
  assert.equal(s.bmsTripped, true);
  assert.equal(s.tripSource, 'inferred');
  assert.equal(s.overall, 'BMS_TRIP');
  assert.equal(s.newEvents[0].source, 'inferred');
  assert.equal(s.newEvents[0].unit, 'A');
});

test('arus tidak terbaca (INA tidak valid) TIDAK dianggap trip', () => {
  const p = new ProtectionEngine(config);
  p.setExpectedCurrent(8.8);
  let s;
  for (let i = 0; i < debounce * 3; i++) s = p.evaluate(sample({ ina_pack_valid: false }));
  assert.equal(s.bmsTripped, false);
  assert.equal(s.overall, 'NORMAL');
  assert.equal(p.getEvents().length, 0);
});

test('CAN terputus TIDAK dianggap trip', () => {
  const p = new ProtectionEngine(config);
  p.setExpectedCurrent(8.8);
  let s;
  for (let i = 0; i < debounce * 3; i++) s = p.evaluate(sample({ can_connected: false }));
  assert.equal(s.bmsTripped, false);
  assert.equal(p.getEvents().length, 0);
});

test('trip perkiraan yang aktif bertahan saat arus tidak terbaca, selesai saat arus kembali', () => {
  const p = new ProtectionEngine(config);
  p.setExpectedCurrent(8.8);
  for (let i = 0; i < debounce; i++) p.evaluate(sample({ pack_current_a: 0, pack_power_w: 0 }));
  let s = p.evaluate(sample({ ina_pack_valid: false }));
  assert.equal(s.bmsTripped, true);
  assert.equal(s.tripSource, 'inferred');
  assert.equal(s.closedEvents.length, 0);
  s = p.evaluate(sample());
  assert.equal(s.bmsTripped, false);
  assert.equal(s.closedEvents.length, 1);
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
  // Pulih hanya setelah sampel valid di bawah ambang sebanyak clearDebounce.
  for (let i = 0; i < config.protection.clearDebounceSamples; i++) s = p.evaluate(sample());
  assert.equal(s.parameters.ot.state, 'NORMAL');
  assert.equal(s.closedEvents.length, 1);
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
