'use strict';

/**
 * Uji adapter MQTT (server/ingest/mqtt-adapter.js) dengan payload ESP32 asli
 * dari fixture raw_frames, alias V1, penolakan, dan anomali forensik.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');

const config = require('../../config').get();
const { MqttAdapter } = require('../../server/ingest/mqtt-adapter');
const { REJECT_CODES, MqttTelemetryError } = require('../../server/ingest/errors');

const RAW_DIR = path.join(__dirname, '..', 'fixtures', 'raw');

function loadJsonl(name) {
  return zlib.gunzipSync(fs.readFileSync(path.join(RAW_DIR, name))).toString('utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
}

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} (tol ${tol})`);
const codes = (sample) => sample.warnings.map((w) => w.code);

/** Payload ESP32 lengkap (bentuk aktual REV5) dengan nilai yang dapat diubah. */
function esp32Payload(over = {}) {
  return {
    device_id: 'BTMS_ESP32S3',
    seq: 10,
    source: 'esp32_can',
    cell_voltages: [3.3, 3.31, 3.32, 3.3, 3.29, 3.28],
    total_cell_voltage: 19.8,
    bms_current_a: -13.5,
    bms_current_valid: true,
    pack_voltage_v: 19.7,
    pack_current_a: -8.6,
    pack_power_w: -169,
    shunt_voltage_mv: -6.45,
    ina_pack_valid: true,
    ina_shunt_valid: true,
    ina_valid: true,
    alarm_bits: 0,
    alarm_valid: true,
    cell_voltage_valid: true,
    can_connected: true,
    uptime_ms: 50000,
    temperatures_c: [25.1, 25.2, 25.3, 25.4, 25.5, 25.6],
    temperature_valid: [true, true, true, true, true, true],
    ntc_valid_mask: 63,
    ntc_valid: true,
    ...over
  };
}

test('payload ESP32 aktual (S05 baris pertama) -> NormalizedSample sesuai kontrak §2', () => {
  const [row] = loadJsonl('s05_raw_frames.jsonl.gz');
  const adapter = new MqttAdapter({ config, mode: 'live' });
  const res = adapter.ingest(row.payload, row.ts_ms);
  assert.equal(res.rejected, null);
  assert.equal(res.duplicate, false);
  const s = res.sample;
  assert.equal(s.v, 2);
  assert.equal(s.origin, 'live');
  assert.equal(s.source, 'mqtt');
  assert.equal(s.deviceId, 'BTMS_ESP32S3');
  assert.equal(s.sourceProtocol, 'esp32_can');
  assert.equal(s.seq, 77);
  assert.equal(s.uptimeMs, 80732);
  assert.equal(s.receivedMs, row.ts_ms);
  assert.equal(s.timeBasis, 'device');
  assert.ok(s.tMs <= row.ts_ms, 'waktu sampel tidak boleh melebihi waktu terima');
  assert.equal(s.bootId, 0);
  assert.equal(s.deviceRebooted, false);
  assert.equal(s.canConnected, true);
  assert.equal(s.cellVoltageSource, 'bms');
  assert.deepEqual(s.cells.map((c) => c.voltage), [3.322, 3.319, 3.322, 3.321, 3.321, 3.321]);
  assert.ok(s.cells.every((c, i) => c.valid && c.index === i + 1));
  close(s.pack.cellSumBms, 19.926, 1e-9);
  assert.equal(s.pack.voltageIna, 19.948);
  assert.equal(s.pack.shuntMv, 0.01);
  assert.equal(s.pack.powerInaReportedW, 0);
  assert.deepEqual(s.current, { inaRaw: 0.007, bmsRaw: 0, reference: null });
  assert.deepEqual(s.bms, { alarmBits: 0, alarmValid: true, socPct: null, currentValid: true });
  assert.deepEqual(s.temperatures.map((t) => t.value), [55.3, 17.29, 17.57, 13.21, 15.42, 11.62]);
  assert.equal(s.flags.inaPackValid, true);
  assert.equal(s.flags.ntcMask, 63);
  assert.equal(s.flags.outOfOrder, false);
  assert.equal(s.flags.seqGap, null, 'sampel pertama: celah tidak diketahui');
  assert.equal(s.raw, row.payload);
  assert.deepEqual(s.warnings, []);
});

test('seluruh S05 (3.101 payload) diterima tanpa duplikat, out-of-order, reboot, atau celah', () => {
  const rows = loadJsonl('s05_raw_frames.jsonl.gz');
  const adapter = new MqttAdapter({ config, mode: 'replay' });
  let prevT = null;
  for (const row of rows) {
    const { sample } = adapter.ingest(row.payload, row.ts_ms);
    assert.ok(sample);
    assert.equal(sample.origin, 'imported');
    if (prevT !== null) assert.ok(sample.tMs > prevT, 'tMs harus naik monoton');
    prevT = sample.tMs;
  }
  const st = adapter.getStats();
  assert.equal(st.accepted, 3101);
  assert.equal(st.rejected, 0);
  assert.equal(st.duplicates, 0);
  assert.equal(st.outOfOrder, 0);
  assert.equal(st.reboots, 0);
  assert.equal(st.lostPackets, 0);
  assert.equal(st.lastSeq, 105);
  assert.equal(st.lastDeviceId, 'BTMS_ESP32S3');
});

test('alias kunci V1 tetap diterima', () => {
  const adapter = new MqttAdapter({ config });
  const payload = {
    device_id: 'BTMS_ESP32S3',
    sequence: 5,
    cell_voltage: [3.3, 3.3, 3.3, 3.3, 3.3, 3.3],
    valid_voltage: true,
    valid_ina: true,
    valid_bms_current: true,
    pack_voltage_V: 19.9,
    pack_current_A: -4.2,
    pack_power_W: -84,
    shuntVoltage_mV: -3.15,
    bms_current_A: -6.6,
    uptime_ms: 1000
  };
  const { sample, rejected } = adapter.ingest(JSON.stringify(payload), 1_000_000);
  assert.equal(rejected, null);
  assert.equal(sample.seq, 5);
  assert.deepEqual(sample.cells.map((c) => c.voltage), [3.3, 3.3, 3.3, 3.3, 3.3, 3.3]);
  assert.equal(sample.pack.voltageIna, 19.9);
  assert.equal(sample.current.inaRaw, -4.2);
  assert.equal(sample.pack.powerInaReportedW, -84);
  assert.equal(sample.pack.shuntMv, -3.15);
  assert.equal(sample.current.bmsRaw, -6.6);
  assert.equal(sample.flags.inaPackValid, true, 'valid_ina menjadi alias ina_pack_valid');
  assert.equal(sample.flags.inaShuntValid, true, 'valid_ina menjadi alias ina_shunt_valid');
  // Tanpa kunci suhu: semua kanal null, bukan 0, dan bukan penolakan.
  assert.ok(sample.temperatures.every((t) => t.value === null && t.valid === false));
  // Buffer juga diterima.
  const second = adapter.ingest(Buffer.from(JSON.stringify({ ...payload, sequence: 6, uptime_ms: 2000 })), 1_001_000);
  assert.equal(second.sample.seq, 6);
});

test('penolakan bertipe: JSON rusak, seq, panjang array, ukuran, device, simulated di live', () => {
  const adapter = new MqttAdapter({ config, mode: 'live', allowedDeviceIds: ['BTMS_ESP32S3'] });
  const cases = [
    ['{"seq": 1,', REJECT_CODES.INVALID_JSON],
    ['[1,2,3]', REJECT_CODES.NOT_AN_OBJECT],
    [JSON.stringify(esp32Payload({ seq: 256 })), REJECT_CODES.SEQ_INVALID],
    [JSON.stringify(esp32Payload({ seq: -1 })), REJECT_CODES.SEQ_INVALID],
    [JSON.stringify(esp32Payload({ seq: 1.5 })), REJECT_CODES.SEQ_INVALID],
    [JSON.stringify(esp32Payload({ seq: '7' })), REJECT_CODES.SEQ_INVALID],
    [JSON.stringify(esp32Payload({ cell_voltages: [3.3, 3.3, 3.3, 3.3, 3.3] })), REJECT_CODES.CELL_ARRAY_INVALID],
    [JSON.stringify(esp32Payload({ temperatures_c: [25, 25, 25, 25, 25] })), REJECT_CODES.TEMPERATURE_ARRAY_INVALID],
    [JSON.stringify(esp32Payload({ temperature_valid: [true, true, true, true, true, true, true] })),
      REJECT_CODES.TEMPERATURE_VALID_ARRAY_INVALID],
    [JSON.stringify(esp32Payload({ device_id: 'ASING' })), REJECT_CODES.DEVICE_NOT_ALLOWED],
    [JSON.stringify(esp32Payload({ simulated: true })), REJECT_CODES.SIMULATED_IN_LIVE],
    [JSON.stringify(esp32Payload({ padding: 'x'.repeat(config.mqtt.maxPayloadBytes) })), REJECT_CODES.PAYLOAD_TOO_LARGE],
    [42, REJECT_CODES.INVALID_INPUT]
  ];
  for (const [input, code] of cases) {
    const res = adapter.ingest(input, 5_000_000);
    assert.equal(res.sample, null, `harus ditolak: ${code}`);
    assert.equal(res.rejected.code, code);
    assert.equal(typeof res.rejected.message, 'string');
  }
  const st = adapter.getStats();
  assert.equal(st.rejected, cases.length);
  assert.equal(st.rejectedSimulated, 1);
  assert.equal(st.rejectedByCode.SEQ_INVALID, 4);
  assert.equal(st.accepted, 0);
  assert.ok(new MqttTelemetryError('X', 'pesan') instanceof Error);
});

test('mode simulator: semua sampel berlabel simulated, termasuk payload tanpa simulated:true', () => {
  const adapter = new MqttAdapter({ config, mode: 'simulator' });
  const a = adapter.ingest(JSON.stringify(esp32Payload({ simulated: true, device_id: 'BTMS_SIM' })), 1_000_000);
  const b = adapter.ingest(JSON.stringify(esp32Payload({ seq: 11, uptime_ms: 51000, device_id: 'BTMS_SIM' })), 1_001_000);
  assert.equal(a.sample.origin, 'simulated');
  assert.equal(b.sample.origin, 'simulated');
  assert.equal(a.sample.source, 'simulator');
  assert.equal(a.sample.cellVoltageSource, 'simulator');
  // Mode replay: payload simulated tetap berlabel simulated (tidak tercampur data eksperimen).
  const replay = new MqttAdapter({ config, mode: 'replay' });
  const c = replay.ingest(JSON.stringify(esp32Payload({ simulated: true })), 1_000_000);
  assert.equal(c.sample.origin, 'simulated');
  assert.ok(codes(c.sample).includes('simulated_payload'));
});

test('flag valid false -> null (nol di kabel bukan pengukuran)', () => {
  const adapter = new MqttAdapter({ config });
  const { sample } = adapter.ingest(JSON.stringify(esp32Payload({
    bms_current_a: 0, bms_current_valid: false,
    ina_pack_valid: false, pack_voltage_v: 0, pack_current_a: 0, pack_power_w: 0,
    ina_shunt_valid: false, shunt_voltage_mv: 0,
    alarm_valid: false, alarm_bits: 0,
    cell_voltage_valid: false,
    temperature_valid: [true, false, true, true, true, true],
    temperatures_c: [25, null, 25, 25, 25, 25]
  })), 1_000_000);
  assert.equal(sample.current.bmsRaw, null);
  assert.equal(sample.current.inaRaw, null);
  assert.equal(sample.pack.voltageIna, null);
  assert.equal(sample.pack.powerInaReportedW, null);
  assert.equal(sample.pack.shuntMv, null);
  assert.equal(sample.bms.alarmBits, null);
  assert.equal(sample.bms.alarmValid, false);
  assert.equal(sample.bms.currentValid, false);
  assert.ok(sample.cells.every((c) => c.voltage === null && !c.valid));
  assert.equal(sample.pack.cellSumBms, null);
  assert.equal(sample.temperatures[1].value, null);
  assert.equal(sample.temperatures[0].value, 25);
  for (const c of ['bms_current_invalid', 'ina_pack_invalid', 'ina_shunt_invalid', 'cell_voltage_invalid', 'ntc_invalid', 'alarm_invalid']) {
    assert.ok(codes(sample).includes(c), `warning ${c}`);
  }
});

test('can_connected === false -> semua kanal null', () => {
  const adapter = new MqttAdapter({ config });
  const { sample } = adapter.ingest(JSON.stringify(esp32Payload({ can_connected: false })), 1_000_000);
  assert.equal(sample.canConnected, false);
  assert.ok(sample.cells.every((c) => c.voltage === null));
  assert.ok(sample.temperatures.every((t) => t.value === null));
  assert.equal(sample.pack.voltageIna, null);
  assert.equal(sample.pack.cellSumBms, null);
  assert.equal(sample.pack.shuntMv, null);
  assert.equal(sample.current.inaRaw, null);
  assert.equal(sample.current.bmsRaw, null);
  assert.equal(sample.bms.alarmBits, null);
  assert.deepEqual(codes(sample), ['can_disconnected']);
});

test('plausibilitas: arus di luar validation.current dan shunt tidak konsisten', () => {
  const adapter = new MqttAdapter({ config });
  const { sample } = adapter.ingest(JSON.stringify(esp32Payload({ pack_current_a: 150, bms_current_a: -120 })), 1_000_000);
  assert.equal(sample.current.inaRaw, null);
  assert.equal(sample.current.bmsRaw, null);
  assert.equal(sample.pack.powerInaReportedW, null, 'daya firmware dari arus tidak sah ikut null');
  assert.ok(codes(sample).includes('ina_current_implausible'));
  assert.ok(codes(sample).includes('bms_current_implausible'));
  const b = adapter.ingest(JSON.stringify(esp32Payload({ seq: 11, uptime_ms: 51000, shunt_voltage_mv: -3.0 })), 1_001_000);
  assert.equal(b.sample.current.inaRaw, -8.6, 'nilai sensor tidak diubah');
  assert.equal(b.sample.pack.shuntMv, -3.0);
  assert.ok(codes(b.sample).includes('ina_shunt_mismatch'));
});

test('anomali forensik: sel 0 V, INA 0,774 V / 2,48 V, T4 −31 °C -> null + warning', () => {
  const rows = loadJsonl('anomalies.jsonl.gz');
  const adapter = new MqttAdapter({ config, mode: 'replay' });
  const byId = new Map();
  for (const row of rows) {
    const res = adapter.ingest(row.payload, row.ts_ms);
    assert.ok(res.sample, `sampel ${row.sample_id} harus diterima`);
    byId.set(row.sample_id, res.sample);
  }
  // Sel 0 V bertanda valid setelah boot.
  for (const id of [217494, 217670, 217671, 217672, 220004, 220005, 220006]) {
    const s = byId.get(id);
    assert.equal(s.flags.cellVoltageValid, true, `${id}: firmware menandai valid`);
    assert.ok(s.cells.every((c) => c.voltage === null && c.valid === false), `${id}: sel 0 V -> null`);
    assert.equal(s.pack.cellSumBms, null);
    assert.ok(codes(s).includes('cell_voltage_implausible'));
    assert.equal(s.pack.voltageIna, null, `${id}: INA < 12 V -> null`);
    assert.ok(codes(s).includes('ina_voltage_implausible'));
  }
  // Sel 0 V dengan flag false: null tanpa warning implausible.
  const s664 = byId.get(217664);
  assert.ok(s664.cells.every((c) => c.voltage === null));
  assert.ok(codes(s664).includes('cell_voltage_invalid'));
  assert.ok(!codes(s664).includes('cell_voltage_implausible'));
  // Substitusi tegangan pack lama: INA tidak sah tetapi sel valid -> jumlah sel tersedia.
  const s673 = byId.get(217673);
  assert.equal(s673.pack.voltageIna, null);
  close(s673.pack.cellSumBms, 20.017, 1e-9);
  assert.ok(codes(s673).includes('ina_voltage_implausible'));
  const s137 = byId.get(218137);
  assert.equal(s137.pack.voltageIna, null, 'INA 2,48 V -> null');
  close(s137.pack.cellSumBms, 19.797, 1e-9);
  // T4 ≈ −31 °C bertanda valid (NTC terbuka) -> null; kanal lain tetap.
  for (const id of [218040, 218041, 218042]) {
    const s = byId.get(id);
    assert.equal(s.temperatures[3].value, null);
    assert.equal(s.temperatures[3].valid, false);
    assert.ok(s.temperatures.filter((t, i) => i !== 3).every((t) => t.valid));
    assert.ok(codes(s).includes('temperature_out_of_range'));
  }
  // Reboot terdeteksi dua kali pada rangkaian anomali (uptime ±3,6 s setelah boot).
  assert.equal(adapter.getStats().reboots, 2);
  assert.equal(byId.get(217664).deviceRebooted, true);
  assert.equal(byId.get(220004).deviceRebooted, true);
  assert.equal(byId.get(220004).bootId, 2);
});

test('firmware era Nov-2026: snapshot parsial per seq ditandai seq_repeated, arus tidak valid = null', () => {
  const rows = loadJsonl('v2era_20261101_sample.jsonl.gz');
  const adapter = new MqttAdapter({ config, mode: 'replay' });
  let repeated = 0;
  for (const row of rows) {
    const { sample } = adapter.ingest(row.payload, row.ts_ms);
    if (codes(sample).includes('seq_repeated')) repeated++;
    assert.equal(sample.current.inaRaw, null, 'ina_pack_valid=false -> null');
    assert.equal(sample.current.bmsRaw, null);
  }
  assert.ok(repeated > 300, `snapshot parsial terdeteksi (${repeated})`);
  assert.equal(adapter.getStats().accepted, 500);
});

test('reset() mengosongkan statistik dan state urutan', () => {
  const adapter = new MqttAdapter({ config });
  adapter.ingest(JSON.stringify(esp32Payload()), 1_000_000);
  adapter.ingest(JSON.stringify(esp32Payload()), 1_000_100);
  assert.equal(adapter.getStats().duplicates, 1);
  adapter.reset();
  const st = adapter.getStats();
  assert.equal(st.accepted, 0);
  assert.equal(st.duplicates, 0);
  assert.equal(st.devices, 0);
  const again = adapter.ingest(JSON.stringify(esp32Payload()), 1_000_200);
  assert.equal(again.duplicate, false, 'setelah reset kunci lama dilupakan');
});
