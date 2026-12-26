'use strict';

/** Payload uji dan pemutar data nyata yang dipakai bersama oleh suite unit. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const config = require('../../config');
const { MqttTelemetryAdapter } = require('../../server/mqtt/telemetry');
const { ProtectionEngine } = require('../../server/pipeline/protect');
const { loadSnapshot } = require('../../server/domain/discharge');

const SHUNT_OHM = 0.00075;
const T0 = Date.UTC(2026, 11, 26, 3, 0, 0);

/** Payload format REV7. `amps` = arus discharge sebenarnya, `k` = detik sejak boot. */
function frame(k, { amps = 0, ina = 1, seq = k % 256, ...more } = {}) {
  // Kebalikan dari estimasi R100, sehingga EST pada server kembali ke `amps`.
  const raw = ina * amps / 1.57903 - 0.0054175;
  return {
    device_id: 'BTMS_ESP32S3', source: 'esp32_can', seq, uptime_ms: 60000 + k * 1000, can_connected: true,
    cell_voltage_valid: true, cell_voltages: Array(6).fill(3.25),
    ina_pack_valid: true, pack_voltage_v: 19.5, pack_current_a: +raw.toFixed(3), pack_power_w: +(19.5 * raw).toFixed(1),
    ina_shunt_valid: true, shunt_voltage_mv: raw * SHUNT_OHM * 1000,
    bms_current_a: amps === 0 ? 0 : -amps, bms_current_valid: true,
    temperatures_c: Array(6).fill(30), temperature_valid: Array(6).fill(true), ntc_valid_mask: 63,
    alarm_valid: true, alarm_bits: 0, ...more
  };
}

/** Adapter dan proteksi yang dijalankan bersama seperti pada server. */
class Bench {
  constructor(overrides = {}, { mode = 'live', meta = {} } = {}) {
    this.config = config.validateOverrides(overrides);
    this.adapter = new MqttTelemetryAdapter(this.config, { mode, onReject: (r) => this.rejected.push(r) });
    this.engine = new ProtectionEngine(this.config);
    this.meta = meta;
    this.rejected = [];
    this.opened = [];
    this.closed = [];
    this.k = 0;
  }

  /** Mengirim satu payload; waktu terima = waktu perangkat kecuali disebutkan. */
  send(payload, receivedAt = T0 + payload.uptime_ms) {
    const t = this.adapter.adapt(payload, receivedAt);
    if (!t) return null;
    t.load = loadSnapshot(this.config, this.meta, t);
    t.communication = {};
    t.status = this.engine.evaluate(t);
    this.opened.push(...t.status.newEvents);
    this.closed.push(...t.status.closedEvents);
    return t;
  }

  /** Mengirim `n` payload berurutan, satu per detik. @returns telemetri terakhir */
  run(n, options = {}) {
    let last = null;
    for (let i = 0; i < n; i++, this.k++) {
      last = this.send(frame(this.k, typeof options === 'function' ? options(i) : options));
    }
    return last;
  }

  events(parameter) { return this.opened.filter((e) => e.parameter === parameter); }
}

/** Baris raw_frames dari fixture data nyata. */
function realFrames(name) {
  const file = path.join(__dirname, '../fixtures/raw', name + '.jsonl.gz');
  return zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
}

/** Folder sementara yang dihapus setelah uji. `release` dijalankan lebih dulu, mis. menutup database. */
function tempDir(t, release = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btms-unit-'));
  t.after(() => {
    release();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

module.exports = { frame, Bench, realFrames, tempDir, T0 };
