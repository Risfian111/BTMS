'use strict';

/**
 * Adapter payload MQTT ESP32 -> NormalizedSample (kontrak V2_DESIGN.md §2).
 *
 * Adapter ini TIDAK menyimpan state energi/SoC (itu tugas
 * server/pipeline/processor.js). State yang disimpan hanya yang dibutuhkan
 * untuk menilai urutan dan waktu sampel per perangkat:
 *   - DeviceClock (server/domain/clock.js): waktu sampel dari uptime_ms
 *   - bootId: naik setiap reboot terdeteksi (uptime turun)
 *   - Deduplicator (server/ingest/dedupe.js): (deviceId, bootId, seq, uptimeMs)
 *   - sampel terakhir: untuk celah seq (wrap uint8), out-of-order, reboot
 *
 * Aturan nilai (kontrak §2 dan §2a):
 *   - Setiap nilai digerbang flag valid firmware; flag false -> null.
 *   - Nilai di luar rentang validation.* -> null + warning. Nilai sel lain,
 *     kanal suhu lain, dan sensor lain tetap dipakai.
 *   - can_connected === false -> semua kanal null.
 *   - cellSumBms hanya bila keenam sel valid.
 *   - Tidak ada nilai yang dijadikan 0 sebagai pengganti "tidak ada data".
 *
 * Mode:
 *   'live'      origin 'live', payload "simulated": true DITOLAK
 *   'simulator' origin 'simulated' untuk SEMUA payload
 *   'replay'    origin 'imported' (putar ulang raw_frames); payload
 *               simulated tetap berlabel 'simulated'
 */

const { DeviceClock } = require('../domain/clock');
const { Deduplicator } = require('./dedupe');
const { REJECT_CODES, REJECT_DESCRIPTIONS, MqttTelemetryError, makeWarning } = require('./errors');

const MODES = Object.freeze(['live', 'simulator', 'replay']);

const MODE_DEFAULTS = Object.freeze({
  live: { origin: 'live', source: 'mqtt' },
  simulator: { origin: 'simulated', source: 'simulator' },
  replay: { origin: 'imported', source: 'import' }
});

function finite(x) {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

function boolOrNull(x) {
  return typeof x === 'boolean' ? x : null;
}

function round6(x) {
  return x === null ? null : Math.round(x * 1e6) / 1e6;
}

function inRange(x, range) {
  return x >= range.min && x <= range.max;
}

function fmt(x, digits = 3) {
  return Number.isFinite(x) ? String(Math.round(x * 10 ** digits) / 10 ** digits) : String(x);
}

function emptyStats() {
  return {
    accepted: 0,
    rejected: 0,
    rejectedByCode: {},
    duplicates: 0,
    outOfOrder: 0,
    reboots: 0,
    rejectedSimulated: 0,
    lostPackets: 0,
    seqGapEvents: 0,
    seqDiscontinuities: 0,
    lastSeq: null,
    lastDeviceId: null,
    lastReceivedMs: null,
    devices: 0
  };
}

class MqttAdapter {
  /**
   * @param {object} opts
   * @param {object} opts.config                     konfigurasi efektif (config.get())
   * @param {'live'|'simulator'|'replay'} [opts.mode='live']
   * @param {function():number} [opts.now=Date.now] jam server bila receivedMs tidak diberikan
   * @param {string} [opts.origin]                   override origin (default dari mode)
   * @param {string} [opts.source]                   override source (default dari mode)
   * @param {string[]} [opts.allowedDeviceIds]       override ingest.allowedDeviceIds
   */
  constructor({ config, mode = 'live', now = Date.now, origin = null, source = null, allowedDeviceIds = null } = {}) {
    if (!config || typeof config !== 'object') throw new TypeError('MqttAdapter: config wajib diisi');
    if (!MODES.includes(mode)) throw new RangeError(`MqttAdapter: mode tidak dikenal "${mode}" (live|simulator|replay)`);
    this.mode = mode;
    this.now = typeof now === 'function' ? now : Date.now;
    this.origin = origin || MODE_DEFAULTS[mode].origin;
    this.source = source || MODE_DEFAULTS[mode].source;
    this._allowedOverride = Array.isArray(allowedDeviceIds) ? allowedDeviceIds.slice() : null;
    this.setConfig(config);
    this.reset();
  }

  /** Terapkan konfigurasi baru untuk payload berikutnya (state urutan dipertahankan). */
  setConfig(config) {
    this.config = config;
    const ing = config.ingest || {};
    const val = config.validation || {};
    this.cellCount = (config.battery && config.battery.cellCount) || (config.derived && config.derived.cellCount) || 6;
    this.dedupeWindowMs = ing.dedupeWindowMs > 0 ? ing.dedupeWindowMs : 10000;
    this.outOfOrderSeqWindow = Number.isInteger(ing.outOfOrderSeqWindow) && ing.outOfOrderSeqWindow > 0
      ? Math.min(ing.outOfOrderSeqWindow, 255) : 128;
    this.clockWindowSize = ing.clockWindowSize > 0 ? ing.clockWindowSize : 120;
    this.clockMaxOffsetJumpMs = ing.clockMaxOffsetJumpMs > 0 ? ing.clockMaxOffsetJumpMs : 5000;
    // Sampel lama yang datang terlambat lebih dari batas ini tidak mungkin
    // out-of-order (ESP32 membuang snapshot >= 5 s dan QoS 0 tanpa retry),
    // sehingga uptime turun yang besar dengan keterlambatan sebesar itu = reboot.
    this.lateLimitMs = this.clockMaxOffsetJumpMs;
    this.rebootUptimeDropMs = ing.rebootUptimeDropMs > 0 ? ing.rebootUptimeDropMs : 1000;
    this.allowedDeviceIds = this._allowedOverride ||
      (Array.isArray(ing.allowedDeviceIds) ? ing.allowedDeviceIds.slice() : []);
    this.maxPayloadBytes = config.mqtt && config.mqtt.maxPayloadBytes > 0 ? config.mqtt.maxPayloadBytes : 8192;
    this.expectedIntervalMs = config.integration && config.integration.expectedIntervalMs > 0
      ? config.integration.expectedIntervalMs : 1000;
    this.cellRange = val.cellVoltage;
    this.packRange = val.packVoltage || {
      min: this.cellCount * val.cellVoltage.min,
      max: this.cellCount * val.cellVoltage.max
    };
    this.tempRange = val.temperature;
    this.currentRange = val.current;
    this.shuntOhm = config.current && config.current.inaShunt && config.current.inaShunt.resistanceOhm > 0
      ? config.current.inaShunt.resistanceOhm : null;
    if (this.dedupe && this.dedupe.windowMs !== this.dedupeWindowMs) this.dedupe.windowMs = this.dedupeWindowMs;
  }

  reset() {
    this.devices = new Map();
    this.dedupe = new Deduplicator({ windowMs: this.dedupeWindowMs });
    this.stats = emptyStats();
  }

  getStats() {
    return {
      ...this.stats,
      rejectedByCode: { ...this.stats.rejectedByCode },
      devices: this.devices.size,
      bootIds: Object.fromEntries([...this.devices.entries()].map(([k, d]) => [k || '(tanpa device_id)', d.bootId]))
    };
  }

  /**
   * Proses satu payload.
   * @param {string|Buffer|object} input  payload JSON ESP32
   * @param {number} [receivedMs]         waktu terima server (epoch ms)
   * @returns {{sample: object|null, rejected: null|{code:string, message:string}, duplicate: boolean}}
   */
  ingest(input, receivedMs) {
    const recv = finite(receivedMs) !== null ? receivedMs : this.now();
    let parsed;
    try {
      parsed = this._parse(input);
      this._checkStructure(parsed.payload);
    } catch (err) {
      if (err instanceof MqttTelemetryError) return this._reject(err);
      throw err;
    }
    const { payload, raw } = parsed;
    const n = this.cellCount;
    const deviceId = typeof payload.device_id === 'string' && payload.device_id.length > 0 ? payload.device_id : null;
    const seq = payload.seq ?? payload.sequence;
    const uptimeRaw = finite(payload.uptime_ms);
    const up = uptimeRaw !== null && uptimeRaw >= 0 ? uptimeRaw : null;

    // ---- urutan, reboot, duplikat ------------------------------------------
    const dev = this._device(deviceId);
    const cls = this._classify(dev, seq, up, recv);
    const bootId = cls.kind === 'reboot' ? dev.bootId + 1 : dev.bootId;
    const key = Deduplicator.key(deviceId, bootId, seq, up) + (up === null ? '|' + raw : '');
    // millis() ESP32 naik monoton dalam satu boot: (seq, uptime) yang sama
    // persis dengan sampel terakhir adalah snapshot yang sama.
    const sameAsLast = dev.last !== null && cls.kind !== 'reboot' && up !== null &&
      dev.last.uptimeMs === up && dev.last.seq === seq;
    if (sameAsLast || this.dedupe.check(key, recv)) {
      this.stats.duplicates++;
      return { sample: null, rejected: null, duplicate: true };
    }

    const warnings = [];
    let deviceRebooted = false;
    if (cls.kind === 'reboot') {
      dev.bootId = bootId;
      deviceRebooted = true;
      this.stats.reboots++;
      this._resetClockForReboot(dev);
      warnings.push(makeWarning('device_reboot',
        `Perangkat reboot: uptime turun ${cls.drop} ms (${dev.last.uptimeMs} -> ${up} ms); bootId ${bootId}.`));
    }

    let tMs;
    let timeBasis;
    const outOfOrder = cls.kind === 'out_of_order';
    if (outOfOrder) {
      // Jangan ubah jam perangkat: estimasi waktu sampel lama memakai offset saat ini.
      if (up !== null && dev.clock.offsetMs !== null) {
        tMs = up + dev.clock.offsetMs;
        timeBasis = 'device';
      } else {
        tMs = recv;
        timeBasis = 'server';
      }
      this.stats.outOfOrder++;
      warnings.push(makeWarning('out_of_order', cls.reason === 'seq_backwards'
        ? `Sampel terlambat: seq ${seq} setelah ${dev.last.seq} (uptime ${up} < ${dev.last.uptimeMs} ms); tidak diintegrasikan.`
        : `uptime mundur ${cls.drop} ms tanpa reboot (seq ${dev.last.seq} -> ${seq}); tidak diintegrasikan.`));
    } else {
      const mapped = dev.clock.map(up, recv);
      tMs = mapped.tMs;
      timeBasis = mapped.basis;
    }
    if (up === null) warnings.push(makeWarning('uptime_missing'));

    let seqGap = null;
    if (cls.kind === 'forward') {
      seqGap = cls.gap;
      if (cls.repeated) {
        warnings.push(makeWarning('seq_repeated',
          `seq ${seq} berulang dengan uptime berbeda (${dev.last.uptimeMs} -> ${up} ms).`));
      }
      if (cls.discontinuity) {
        this.stats.seqDiscontinuities++;
        warnings.push(makeWarning('seq_discontinuity', seqGap === null
          ? `seq mundur ${dev.last.seq} -> ${seq} tanpa uptime; celah tidak dapat ditentukan.`
          : `seq ${dev.last.seq} -> ${seq} tidak konsisten dengan selang waktu (${cls.intervals} interval); ` +
            'celah dihitung dari waktu.'));
      }
      if (seqGap !== null && seqGap > 0) {
        this.stats.lostPackets += seqGap;
        this.stats.seqGapEvents++;
        warnings.push(makeWarning('seq_gap', `${seqGap} paket hilang sebelum seq ${seq}.`));
      }
    }

    if (!outOfOrder) dev.last = { seq, uptimeMs: up, receivedMs: recv, tMs };
    this.stats.accepted++;
    this.stats.lastSeq = seq;
    this.stats.lastDeviceId = deviceId;
    this.stats.lastReceivedMs = recv;

    // ---- nilai -------------------------------------------------------------
    const simulated = payload.simulated === true;
    const origin = simulated ? 'simulated' : this.origin;
    if (simulated && this.mode === 'replay') warnings.push(makeWarning('simulated_payload'));

    const canConnected = payload.can_bus_off === true ? false : boolOrNull(payload.can_connected);
    const canOk = canConnected !== false;
    if (!canOk) warnings.push(makeWarning('can_disconnected'));

    const cellFlag = payload.cell_voltage_valid ?? payload.valid_voltage;
    const inaLegacyFlag = payload.ina_valid ?? payload.valid_ina;
    const inaPackFlag = payload.ina_pack_valid ?? inaLegacyFlag;
    const inaShuntFlag = payload.ina_shunt_valid ?? inaLegacyFlag;
    const bmsCurrentFlag = payload.bms_current_valid ?? payload.valid_bms_current;
    const alarmFlag = payload.alarm_valid;

    // Sel (JK BMS via CAN)
    const cellArr = payload.cell_voltages ?? payload.cell_voltage;
    const cellMask = Number.isInteger(payload.cell_voltage_valid_mask) &&
      payload.cell_voltage_valid_mask >= 0 && payload.cell_voltage_valid_mask < 1<<n
      ? payload.cell_voltage_valid_mask : null;
    const cellsUsable = cellFlag === true && canOk;
    if (canOk && cellFlag !== true) warnings.push(makeWarning('cell_voltage_invalid'));
    const implausibleCells = [];
    const cells = cellArr.map((value, i) => {
      const x = finite(value);
      let voltage = null;
      if ((cellMask === null ? cellsUsable : canOk && (cellMask & (1<<i))) && x !== null) {
        if (inRange(x, this.cellRange)) voltage = x;
        else implausibleCells.push(`sel ${i + 1} = ${fmt(x)} V`);
      }
      return { index: i + 1, voltage, valid: voltage !== null };
    });
    if (implausibleCells.length) {
      warnings.push(makeWarning('cell_voltage_implausible',
        `Tegangan sel di luar ${this.cellRange.min}..${this.cellRange.max} V diabaikan: ${implausibleCells.join(', ')}.`));
    }
    const cellSumBms = cells.every((c) => c.valid)
      ? round6(cells.reduce((s, c) => s + c.voltage, 0)) : null;

    // INA226 pack (ina_pack_valid mencakup V, I, P sekaligus)
    const inaPackUsable = inaPackFlag === true && canOk;
    if (canOk && inaPackFlag !== true) warnings.push(makeWarning('ina_pack_invalid'));
    let voltageIna = null;
    let inaRaw = null;
    let powerInaReportedW = null;
    if (inaPackUsable) {
      const v = finite(payload.pack_voltage_v ?? payload.pack_voltage_V);
      if (v !== null) {
        if (inRange(v, this.packRange)) voltageIna = v;
        else {
          warnings.push(makeWarning('ina_voltage_implausible',
            `Tegangan bus INA226 ${fmt(v)} V di luar ${this.packRange.min}..${this.packRange.max} V; diabaikan.`));
        }
      }
      const i = finite(payload.pack_current_a ?? payload.pack_current_A);
      if (i !== null) {
        if (inRange(i, this.currentRange)) inaRaw = i;
        else {
          warnings.push(makeWarning('ina_current_implausible',
            `Arus INA226 ${fmt(i)} A di luar ${this.currentRange.min}..${this.currentRange.max} A; diabaikan.`));
        }
      }
      // Daya firmware = round(V_bus x I); tidak bermakna bila V atau I tidak sah.
      const p = finite(payload.pack_power_w ?? payload.pack_power_W);
      powerInaReportedW = voltageIna !== null && inaRaw !== null ? p : null;
    }

    const shuntUsable = inaShuntFlag === true && canOk;
    if (canOk && inaShuntFlag !== true) warnings.push(makeWarning('ina_shunt_invalid'));
    const shuntMv = shuntUsable ? finite(payload.shunt_voltage_mv ?? payload.shuntVoltage_mV) : null;
    if (shuntMv !== null && inaRaw !== null && this.shuntOhm !== null) {
      const fromShunt = shuntMv / 1000 / this.shuntOhm;
      const tol = Math.max(0.05, 0.01 * Math.abs(inaRaw));
      if (Math.abs(fromShunt - inaRaw) > tol) {
        warnings.push(makeWarning('ina_shunt_mismatch',
          `Arus INA226 ${fmt(inaRaw)} A vs shunt ${fmt(shuntMv)} mV / ${this.shuntOhm} ohm = ${fmt(fromShunt)} A.`));
      }
    }

    // JK BMS
    const bmsUsable = bmsCurrentFlag === true && canOk;
    if (canOk && bmsCurrentFlag !== true) warnings.push(makeWarning('bms_current_invalid'));
    let bmsRaw = null;
    if (bmsUsable) {
      const b = finite(payload.bms_current_a ?? payload.bms_current_A);
      if (b !== null) {
        if (inRange(b, this.currentRange)) bmsRaw = b;
        else {
          warnings.push(makeWarning('bms_current_implausible',
            `Arus JK BMS ${fmt(b)} A di luar ${this.currentRange.min}..${this.currentRange.max} A; diabaikan.`));
        }
      }
    }
    const alarmBitsRaw = finite(payload.alarm_bits);
    const alarmBitsOk = Number.isInteger(alarmBitsRaw) && alarmBitsRaw >= 0 && alarmBitsRaw <= 0xFFFFFFFF;
    const alarmValid = alarmFlag === true && canOk && alarmBitsOk;
    if (canOk && payload.alarm_valid !== undefined && alarmFlag !== true) warnings.push(makeWarning('alarm_invalid'));
    // SoC JK BMS: firmware saat ini TIDAK mengirimnya. Kunci opsional
    // bms_soc_pct (+ bms_soc_valid) diterima bila kelak tersedia.
    const socRaw = finite(payload.bms_soc_pct);
    const socPct = socRaw !== null && canOk && payload.bms_soc_valid !== false && socRaw >= 0 && socRaw <= 100
      ? socRaw : null;

    // Suhu NTC
    const tArr = Array.isArray(payload.temperatures_c) ? payload.temperatures_c : null;
    const tValidArr = Array.isArray(payload.temperature_valid) ? payload.temperature_valid : null;
    const maskRaw = finite(payload.ntc_valid_mask);
    const ntcMask = Number.isInteger(maskRaw) && maskRaw >= 0 && maskRaw < (1 << n) ? maskRaw : null;
    const invalidChannels = [];
    const outOfRangeTemps = [];
    const temperatures = [];
    for (let i = 0; i < n; i++) {
      const x = tArr ? finite(tArr[i]) : null;
      const inMask = ntcMask !== null && (ntcMask & (1 << i)) !== 0;
      const flag = tValidArr ? tValidArr[i] === true && (payload.ntc_valid_mask == null || inMask) : inMask;
      let value = null;
      if (flag && canOk && x !== null) {
        if (inRange(x, this.tempRange)) value = x;
        else outOfRangeTemps.push(`TT0${i + 1} = ${fmt(x, 2)} °C`);
      } else if (canOk && tArr) {
        invalidChannels.push(`TT0${i + 1}`);
      }
      temperatures.push({ index: i + 1, value, valid: value !== null });
    }
    if (invalidChannels.length) {
      warnings.push(makeWarning('ntc_invalid', `Kanal NTC tidak valid menurut firmware: ${invalidChannels.join(', ')}.`));
    }
    if (outOfRangeTemps.length) {
      warnings.push(makeWarning('temperature_out_of_range',
        `Suhu di luar ${this.tempRange.min}..${this.tempRange.max} °C diabaikan: ${outOfRangeTemps.join(', ')}.`));
    }

    const sample = {
      v: 2,
      origin,
      source: this.source,
      deviceId,
      sourceProtocol: typeof payload.source === 'string' ? payload.source : null,
      seq,
      uptimeMs: up,
      receivedMs: recv,
      tMs,
      timeBasis,
      deviceRebooted,
      bootId: dev.bootId,
      canConnected,
      cells,
      cellVoltageSource: origin === 'simulated' ? 'simulator' : 'bms',
      temperatures,
      pack: { voltageIna, cellSumBms, shuntMv, powerInaReportedW },
      current: { inaRaw, bmsRaw, reference: null },
      bms: {
        alarmBits: alarmValid ? alarmBitsRaw >>> 0 : null,
        alarmValid,
        socPct,
        currentValid: bmsRaw !== null
      },
      flags: {
        inaPackValid: boolOrNull(inaPackFlag),
        inaShuntValid: boolOrNull(inaShuntFlag),
        cellVoltageValid: boolOrNull(cellFlag),
        bmsCurrentValid: boolOrNull(bmsCurrentFlag),
        alarmValid: boolOrNull(alarmFlag),
        ntcMask,
        outOfOrder,
        seqGap
      },
      raw,
      warnings
    };
    return { sample, rejected: null, duplicate: false };
  }

  // -------------------------------------------------------------------------

  _parse(input) {
    let raw;
    if (Buffer.isBuffer(input)) {
      if (input.length > this.maxPayloadBytes) throw this._tooLarge(input.length);
      raw = input.toString('utf8');
    } else if (typeof input === 'string') {
      const bytes = Buffer.byteLength(input, 'utf8');
      if (bytes > this.maxPayloadBytes) throw this._tooLarge(bytes);
      raw = input;
    } else if (input && typeof input === 'object' && !Array.isArray(input)) {
      raw = JSON.stringify(input);
      const bytes = Buffer.byteLength(raw, 'utf8');
      if (bytes > this.maxPayloadBytes) throw this._tooLarge(bytes);
    } else {
      throw new MqttTelemetryError(REJECT_CODES.INVALID_INPUT, REJECT_DESCRIPTIONS.INVALID_INPUT);
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      throw new MqttTelemetryError(REJECT_CODES.INVALID_JSON, `Payload bukan JSON yang sah: ${err.message}`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new MqttTelemetryError(REJECT_CODES.NOT_AN_OBJECT, REJECT_DESCRIPTIONS.NOT_AN_OBJECT);
    }
    return { payload, raw };
  }

  _tooLarge(bytes) {
    return new MqttTelemetryError(REJECT_CODES.PAYLOAD_TOO_LARGE,
      `Payload ${bytes} byte melebihi batas ${this.maxPayloadBytes} byte.`);
  }

  _checkStructure(payload) {
    const n = this.cellCount;
    if (payload.simulated === true && this.mode === 'live') {
      this.stats.rejectedSimulated++;
      throw new MqttTelemetryError(REJECT_CODES.SIMULATED_IN_LIVE, REJECT_DESCRIPTIONS.SIMULATED_IN_LIVE);
    }
    if (this.allowedDeviceIds.length > 0) {
      const id = typeof payload.device_id === 'string' ? payload.device_id : null;
      if (!this.allowedDeviceIds.includes(id)) {
        throw new MqttTelemetryError(REJECT_CODES.DEVICE_NOT_ALLOWED,
          `device_id "${id}" tidak termasuk ingest.allowedDeviceIds.`);
      }
    }
    const seq = payload.seq ?? payload.sequence;
    if (!Number.isInteger(seq) || seq < 0 || seq > 255) {
      throw new MqttTelemetryError(REJECT_CODES.SEQ_INVALID,
        `seq harus bilangan bulat 0..255 (diterima: ${JSON.stringify(seq)}).`);
    }
    const cells = payload.cell_voltages ?? payload.cell_voltage;
    if (!Array.isArray(cells) || cells.length !== n) {
      throw new MqttTelemetryError(REJECT_CODES.CELL_ARRAY_INVALID,
        `cell_voltages harus array ${n} nilai (diterima: ${Array.isArray(cells) ? cells.length + ' nilai' : typeof cells}).`);
    }
    const temps = payload.temperatures_c;
    if (temps !== undefined && temps !== null && (!Array.isArray(temps) || temps.length !== n)) {
      throw new MqttTelemetryError(REJECT_CODES.TEMPERATURE_ARRAY_INVALID,
        `temperatures_c harus array ${n} nilai.`);
    }
    const tValid = payload.temperature_valid;
    if (tValid !== undefined && tValid !== null && (!Array.isArray(tValid) || tValid.length !== n)) {
      throw new MqttTelemetryError(REJECT_CODES.TEMPERATURE_VALID_ARRAY_INVALID,
        `temperature_valid harus array ${n} nilai.`);
    }
  }

  _reject(err) {
    this.stats.rejected++;
    this.stats.rejectedByCode[err.code] = (this.stats.rejectedByCode[err.code] || 0) + 1;
    return { sample: null, rejected: { code: err.code, message: err.message }, duplicate: false };
  }

  _device(deviceId) {
    const key = deviceId || '';
    let dev = this.devices.get(key);
    if (!dev) {
      dev = {
        deviceId,
        bootId: 0,
        clock: new DeviceClock({ windowSize: this.clockWindowSize, maxOffsetJumpMs: this.clockMaxOffsetJumpMs }),
        last: null
      };
      this.devices.set(key, dev);
    }
    return dev;
  }

  /**
   * Reboot: jendela offset jam dimulai ulang (offset boot baru berbeda),
   * tetapi batas monoton tMs dipertahankan agar waktu tidak mundur.
   */
  _resetClockForReboot(dev) {
    const floor = dev.clock.lastSampleMs;
    dev.clock.reset();
    dev.clock.lastSampleMs = floor;
  }

  /**
   * Klasifikasi sampel terhadap sampel terakhir perangkat yang sama.
   * @returns {{kind:'first'|'forward'|'out_of_order'|'reboot', gap?:(number|null),
   *            repeated?:boolean, discontinuity?:boolean, intervals?:number, drop?:number, reason?:string}}
   */
  _classify(dev, seq, up, recv) {
    const last = dev.last;
    if (!last) return { kind: 'first', gap: null };
    const interval = this.expectedIntervalMs;
    const seqFwd = (seq - last.seq + 256) % 256;

    if (up !== null && last.uptimeMs !== null && up < last.uptimeMs) {
      const drop = last.uptimeMs - up;
      if (drop <= this.rebootUptimeDropMs) return { kind: 'out_of_order', drop, reason: 'uptime_backwards' };
      const back = (last.seq - seq + 256) % 256;
      const offset = dev.clock.offsetMs;
      const lateness = offset === null ? Infinity : recv - (up + offset);
      if (back >= 1 && back <= this.outOfOrderSeqWindow && lateness <= this.lateLimitMs) {
        return { kind: 'out_of_order', drop, reason: 'seq_backwards' };
      }
      return { kind: 'reboot', drop, gap: null };
    }

    // Maju dalam waktu. Jumlah interval nominal dari uptime (atau jam server
    // bila uptime tidak ada) dipakai untuk membuka wrap seq uint8.
    let intervals;
    if (up !== null && last.uptimeMs !== null) intervals = Math.round((up - last.uptimeMs) / interval);
    else if (up === null && last.uptimeMs === null) intervals = Math.round((recv - last.receivedMs) / interval);
    else intervals = null;

    if (intervals === null) {
      // Basis waktu berganti (uptime muncul/hilang): hanya seq yang dapat dipakai.
      if (seqFwd === 0) return { kind: 'forward', gap: 0, repeated: true };
      if (seqFwd < 256 - this.outOfOrderSeqWindow) return { kind: 'forward', gap: seqFwd - 1 };
      return { kind: 'forward', gap: null, discontinuity: true };
    }
    if (up === null && seqFwd >= 256 - this.outOfOrderSeqWindow && intervals < 256 - this.outOfOrderSeqWindow) {
      // seq mundur tanpa uptime: out-of-order tidak dapat dibedakan dari reset Mega.
      return { kind: 'forward', gap: null, discontinuity: true };
    }
    const n = Math.max(0, intervals);
    const k = Math.max(0, Math.round((n - seqFwd) / 256));
    const ext = seqFwd + 256 * k;
    if (ext === 0 && n === 0) return { kind: 'forward', gap: 0, repeated: true };
    const tol = Math.max(2, Math.ceil(0.05 * n));
    if (Math.abs(ext - n) <= tol) return { kind: 'forward', gap: Math.max(0, ext - 1), intervals: n };
    return { kind: 'forward', gap: Math.max(0, n - 1), discontinuity: true, intervals: n };
  }
}

module.exports = { MqttAdapter, MqttTelemetryError, MODES };
