'use strict';

const assert = require('node:assert/strict');
const config = require('../config').get();
const { MqttTelemetryAdapter, MqttTelemetryError } = require('../server/mqtt/telemetry');
const { MqttLink } = require('../server/mqtt/link');

const near = (a, b, tolerance = 1e-9) => assert.ok(Number.isFinite(a) && Math.abs(a - b) < tolerance, `${a} != ${b}`);
/** INA226 EST dari tegangan shunt, model REV7. */
const est = (mv) => (mv / 0.75 + 0.0054175) * 1.57903;

const adapter = new MqttTelemetryAdapter(config);
const payload = {
  device_id: 'BTMS_ESP32S3',
  source: 'esp32_can',
  uptime_ms: 1000,
  seq: 7,
  cell_voltages: [3.31, 3.30, 3.32, 3.31, 3.29, 3.30],
  total_cell_voltage: 19.83,
  pack_voltage_v: 19.83,
  pack_current_a: 8.8,
  pack_power_w: 174.2,
  bms_current_a: -13.9,
  shunt_voltage_mv: 6.6,
  ina_pack_valid: true,
  ina_shunt_valid: true,
  ina_valid: true,
  bms_current_valid: true,
  cell_voltage_valid: true,
  alarm_bits: 5,
  alarm_valid: true,
  temperatures_c: [24.1, 24.3, null, 24.7, 24.5, 24.2],
  temperature_valid: [true, true, false, true, true, true],
  ntc_valid_mask: 0x3B,
  can_connected: true
};

const sample = adapter.adapt(payload, 1000);
assert.equal(sample.source, 'mqtt');
assert.equal(sample.sourceProtocol, 'esp32_can');
assert.equal(sample.deviceId, 'BTMS_ESP32S3');
assert.equal(sample.canConnected, true);
assert.equal(sample.cells.length, 6);
assert.equal(sample.cells[0].voltage, 3.31);
assert.equal(sample.cells[0].temperature, 24.1);
assert.equal(sample.cells[2].temperature, null);
assert.equal(sample.temp.min, 24.1);
assert.equal(sample.temp.minSensor, 1);
assert.equal(sample.temp.max, 24.7);
assert.equal(sample.temp.maxSensor, 4);
assert.equal(sample.validMask.temp, 0x3B);
assert.equal(sample.current.raw, 8.8);
near(sample.current.compensated, est(6.6));
near(sample.pack.current, est(6.6));
assert.equal(sample.current.direction, 'DISCHARGING');
assert.equal(sample.pack.inaPackValid, true);
assert.equal(sample.pack.voltageSource, 'ina_pack');
assert.equal(sample.pack.shuntVoltageMv, 6.6);
assert.equal(sample.pack.shuntValid, true);
assert.equal(sample.bms.current, -13.9);
assert.equal(sample.current.bms, 13.9);
assert.equal(sample.alarmBits, 5);
assert.equal(sample.bms.alarmBits, 5);
assert.equal(sample.bms.statusBits, null);
assert.equal(sample.voltage.delta, 0.03);
assert.equal(new MqttTelemetryAdapter(config).adapt({ ...payload, alarm_bits: 0x100000000 }, 1000).alarmValid, false);

const packInvalid = new MqttTelemetryAdapter(config).adapt({ ...payload, ina_pack_valid: false }, 1100);
assert.equal(packInvalid.pack.voltage, 19.83);
assert.equal(packInvalid.pack.voltageSource, 'cell_sum');
// 0x103 tidak valid, 0x104 tetap sah: arus diambil dari shunt dan ditandai.
near(packInvalid.current.raw, 8.8);
assert.equal(packInvalid.current.rawSource, 'SHUNT_MV');
assert.ok(packInvalid.warnings.some((w) => w.code === 'ina_pack_frame_invalid'));
assert.equal(packInvalid.pack.power, null);
assert.equal(packInvalid.pack.valid, false);
assert.equal(packInvalid.pack.shuntVoltageMv, 6.6);
const inaInvalid = new MqttTelemetryAdapter(config).adapt({ ...payload, ina_pack_valid: false, ina_shunt_valid: false }, 1100);
assert.equal(inaInvalid.pack.current, null);
assert.equal(inaInvalid.current.raw, null);
assert.equal(inaInvalid.current.calibration.status, 'INVALID');
assert.equal(packInvalid.pack.shuntValid, true);

const packZero = new MqttTelemetryAdapter(config).adapt({ ...payload, pack_voltage_v: 0 }, 1150);
assert.equal(packZero.pack.voltage, 19.83);
assert.equal(packZero.pack.voltageSource, 'cell_sum');

const shuntInvalid = new MqttTelemetryAdapter(config).adapt({ ...payload, ina_shunt_valid: false }, 1200);
assert.equal(shuntInvalid.pack.voltage, 19.83);
assert.equal(shuntInvalid.pack.shuntVoltageMv, null);
assert.equal(shuntInvalid.pack.shuntValid, false);

adapter.startSession();
adapter.adapt({ ...payload, seq:8, uptime_ms:2000 }, 2000);
const integrated = adapter.adapt({ ...payload, seq:12, uptime_ms:5600 }, 5600);
near(integrated.energy.raw.ahDischarge, 0.0088);
near(integrated.energy.raw.whDischarge, 19.83 * 8.8 / 1000);
near(integrated.pack.ahSession, est(6.6) / 1000);
near(integrated.pack.whSession, 19.83 * est(6.6) / 1000);
near(integrated.energy.bms.ahDischarge, 0.0139);
assert.equal(integrated.pack.socIndicative, null);

const invalid = new MqttTelemetryAdapter(config).adapt({ ...payload, cell_voltage_valid: false }, 5600);
assert.equal(invalid.cells.every((cell) => !cell.voltageValid), true);
assert.equal(invalid.voltage.min, null);

const disconnected = new MqttTelemetryAdapter(config).adapt({ ...payload, can_connected: false }, 6600);
assert.equal(disconnected.canConnected, false);
assert.equal(disconnected.pack.valid, false);
assert.equal(disconnected.cells.every((cell) => !cell.voltageValid), true);
assert.equal(disconnected.cells.every((cell) => !cell.temperatureValid), true);
assert.equal(disconnected.warnings[0].code, 'can_disconnected');

const legacy = new MqttTelemetryAdapter(config).adapt({
  device_id: 'battery_6s',
  uptime_ms: 1000,
  sequence: 8,
  cell_voltage: payload.cell_voltages,
  pack_voltage_V: 19.83,
  pack_current_A: 8.8,
  pack_power_W: 174.2,
  bms_current_A: 8.7,
  valid_voltage: true,
  valid_bms_current: true,
  valid_ina: true
}, 7600);
assert.equal(legacy.seq, 8);
assert.equal(legacy.pack.voltage, 19.83);

assert.throws(() => new MqttTelemetryAdapter(config).adapt({ ...payload, cell_voltages: [3.3] }), MqttTelemetryError);
assert.throws(() => new MqttTelemetryAdapter(config).adapt({ ...payload, temperatures_c: [25] }), MqttTelemetryError);
assert.throws(() => new MqttTelemetryAdapter(config).adapt({ ...payload, seq: 256 }), MqttTelemetryError);

const { ProtectionEngine } = require('../server/pipeline/protect');
const protection = new ProtectionEngine(config);
for (let i = 0; i < config.protection.debounceSamples; i++) {
  const status = protection.evaluate(sample);
  assert.equal(status.bmsTripped, false);
}

const link = new MqttLink({ ...config, mqtt: config.mqtt });
assert.equal(config.mqtt.url, 'mqtt://broker.hivemq.com:1883');
assert.equal(config.mqtt.topic, 'btms/its/cahyo/telemetry/raw');
link.noteSequence(254);
link.noteSequence(0);
assert.equal(link.lostPackets, 1);
console.log('MQTT telemetry adapter: OK');