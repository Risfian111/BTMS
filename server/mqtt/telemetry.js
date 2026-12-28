'use strict';

/**
 * Payload ESP32 -> telemetri lengkap (satu objek untuk UI, database, CSV).
 *
 * Kelas ini juga menjadi sumber data sesi (startSession/stopSession dari
 * SessionEnergy), sehingga Ah dan Wh dihitung dari sampel yang sama dengan
 * yang ditampilkan dan disimpan.
 *
 * Waktu integrasi memakai uptime perangkat bila tersedia. Sampel yang
 * tertahan di jaringan tetap dipakai selama uptime dan seq membuktikan
 * bahwa sampel itu bersambung dengan sampel sebelumnya. Sampel lain yang
 * tidak lolos dikembalikan sebagai penolakan beserta kode alasannya.
 */

const { MqttAdapter, MqttTelemetryError } = require('../ingest/mqtt-adapter');
const { SensorMonitor } = require('../pipeline/sensors');
const { SessionEnergy } = require('../domain/session-energy');
const { measurement, integrationChannels } = require('../domain/measurement');

function stats(cells, key) {
  const valid = cells.filter((c) => Number.isFinite(c[key]));
  const values = valid.map((c) => c[key]);
  const min = valid.length ? Math.min(...values) : null;
  const max = valid.length ? Math.max(...values) : null;
  const avg = valid.length ? values.reduce((a, b) => a + b, 0) / valid.length : null;
  return {
    min, max, avg, delta: valid.length > 1 ? +((max - min).toFixed(6)) : null,
    minIndex: valid.find((c) => c[key] === min)?.index ?? null,
    maxIndex: valid.find((c) => c[key] === max)?.index ?? null,
    std: valid.length ? Math.sqrt(values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / valid.length) : null
  };
}

class MqttTelemetryAdapter extends SessionEnergy {
  /**
   * @param {object} config
   * @param {{mode?:'live'|'replay', onReject?:function}} [options]
   */
  constructor(config, { mode = 'live', onReject = null } = {}) {
    super(config);
    this.input = new MqttAdapter({ config, mode });
    this.onReject = onReject;
    this.last = null;
    this.monitor = new SensorMonitor(config);
    this.dropped = 0;
    this.device = undefined;
  }

  startSession(session) {
    super.startSession(session);
    this.monitor.startSession();
    // Sesi mengikuti perangkat yang sedang aktif, bukan pengirim berikutnya.
    this.device = this.last ? this.last.deviceId ?? '' : undefined;
  }

  getStats() { return { ...this.input.getStats(), dropped: this.dropped, deviceId: this.last?.deviceId ?? null }; }

  _discard(code, message, payload, sample, receivedAt) {
    this.reject(code);
    if (this.onReject && code !== 'DUPLICATE') {
      this.onReject({
        code, message, payload, receivedAt, deviceId: sample?.deviceId ?? null,
        seq: sample?.seq ?? null, uptimeMs: sample?.uptimeMs ?? null
      });
    }
  }

  adapt(input, receivedAt = Date.now()) {
    const cfg = this.config;
    const result = this.input.ingest(input, receivedAt);
    if (result.duplicate) {
      this._discard('DUPLICATE');
      return null;
    }
    if (result.rejected) {
      const { code, message } = result.rejected;
      this._discard(code, message, input, null, receivedAt);
      throw new MqttTelemetryError(code, 'Payload MQTT ditolak (' + code + ')');
    }

    const s = result.sample;
    const p = JSON.parse(s.raw);
    const key = s.deviceId ?? '';
    const prev = this.last && this.last.deviceId === s.deviceId ? this.last : null;
    const { maxGapMs } = cfg.integration;

    // -- Waktu pengukuran dan kesinambungan ------------------------------------
    const stamp = p.measurement_timestamp;
    const measured = stamp == null ? s.tMs : typeof stamp === 'number' ? stamp : Date.parse(stamp);
    const latencyMs = Number.isFinite(measured) ? receivedAt - measured : null;
    const step = prev && !s.deviceRebooted && s.uptimeMs !== null && prev.uptimeMs !== null ? s.uptimeMs - prev.uptimeMs : null;
    const contiguous = stamp == null && step !== null && step > 0 && step <= maxGapMs && s.flags.seqGap === 0;
    const stale = latencyMs === null || Math.abs(latencyMs) > cfg.mqtt.staleAfterMs;
    const backwards = prev !== null && (step === 0 ||
      (!contiguous && (receivedAt < prev.receivedMs || measured <= prev.measured)));
    const refused = this.channels && this.device !== undefined && key !== this.device ? ['FOREIGN_DEVICE', `Sesi memakai ${this.device}, payload dari ${key}.`]
      : s.flags.outOfOrder ? ['OUT_OF_ORDER', 'Sampel datang setelah sampel yang lebih baru.']
        : backwards ? ['TIMESTAMP_BACKWARDS', 'Waktu pengukuran tidak maju.']
          : stale && !contiguous ? ['STALE_MEASUREMENT', latencyMs === null ? 'Waktu pengukuran tidak sah.' : `Pengukuran berusia ${Math.round(latencyMs)} ms saat diterima.`] : null;
    if (refused) {
      this.dropped++;
      this._discard(...refused, input, s, receivedAt);
      return null;
    }
    if (stale) s.warnings.push({ code: 'late_delivery', message: `Terlambat ${Math.round(latencyMs)} ms di jaringan. Waktu perangkat bersambung.` });
    if (this.last && !prev && receivedAt - this.last.receivedMs <= cfg.mqtt.staleAfterMs) {
      s.warnings.push({ code: 'device_conflict', message: `Dua perangkat mengirim bersamaan (${this.last.deviceId} dan ${s.deviceId}).` });
    }
    if (this.channels) this.device = key;
    const useUptime = stamp == null && s.uptimeMs !== null;
    const byUptime = step !== null && useUptime && prev.useUptime && cfg.integration.timeBase === 'device';
    const integratedAt = byUptime ? prev.integratedAt + step : measured;
    // Celah pada uptime dinilai integrator. Di sini kesinambungan diputus bila
    // dasar waktunya berganti atau urutannya sendiri tidak dapat ditentukan
    // (seq mundur tanpa uptime).
    const ambiguous = s.flags.seqGap === null && s.warnings.some((w) => w.code === 'seq_discontinuity');
    if (!prev || s.deviceRebooted || ambiguous || prev.useUptime !== useUptime ||
      (!byUptime && (step ?? measured - prev.measured) > maxGapMs)) this.markBreak();

    // -- Arus dan energi ---------------------------------------------------------
    const current = measurement(s, p, cfg);
    const { voltageIna, cellSumBms } = s.pack;
    const voltage = voltageIna ?? cellSumBms;
    const voltageSource = voltageIna !== null ? 'ina_pack' : voltage !== null ? 'cell_sum' : null;
    if (voltageSource === 'cell_sum') {
      s.warnings.push({ code: 'pack_voltage_from_cell_sum', message: 'Tegangan pack memakai jumlah enam sel JK.' });
    }
    const { calibration: cal, method } = current;
    const modelKey = [current.polarity.ina, cal.version, cal.gain, cal.offsetA].join('|');
    if (this.channels && prev && prev.modelKey !== modelKey) {
      for (const name of ['selected', 'raw', 'compensated']) this.channels[name].markBreak();
    }
    this.last = { deviceId: s.deviceId, measured, receivedMs: receivedAt, uptimeMs: s.uptimeMs, integratedAt, useUptime, modelKey };
    const energy = this.update(integratedAt, integrationChannels(current), voltageIna, cellSumBms, method);
    const start = this.metadata?.initialSocPct;
    const soc = Number.isFinite(start) && energy?.ahNet != null
      ? Math.max(0, Math.min(100, start - 100 * energy.ahNet / cfg.battery.effectiveCapacityAh)) : null;

    // -- Sel dan suhu ------------------------------------------------------------
    const cells = s.cells.map((c, i) => ({
      index: c.index, voltage: c.voltage, voltageValid: c.valid, nodeVoltage: null,
      temperature: s.temperatures[i].value, temperatureValid: s.temperatures[i].valid,
      temperatureRaw: Number.isFinite(p.temperatures_c?.[i]) ? p.temperatures_c[i] : null,
      channelCurrent: null, bmsVoltage: c.voltage, bmsDeviation: null
    }));
    const v = stats(cells, 'voltage');
    const temp = stats(cells, 'temperature');
    const mask = (name) => cells.reduce((m, c, i) => (c[name] ? m | (1 << i) : m), 0);
    const { raw, compensated, bms, selected } = current;

    const data = {
      source: 'mqtt', deviceId: s.deviceId, sourceProtocol: s.sourceProtocol, seq: s.seq, bootId: s.bootId,
      firmwareVersion: typeof p.firmware_version === 'string' ? p.firmware_version : null,
      loadVoltageV: s.canConnected !== false && p.load_voltage_valid === true && Number.isFinite(p.load_voltage_v) &&
        p.load_voltage_v >= 0 && p.load_voltage_v <= cfg.validation.packVoltage.max ? p.load_voltage_v : null,
      schemaVersion: p.schema_version ?? 1, tArduino: s.uptimeMs, tServerMs: receivedAt,
      measurementMs: measured, integrationMs: integratedAt, latencyMs,
      canConnected: s.canConnected, canBusOff: typeof p.can_bus_off === 'boolean' ? p.can_bus_off : null,
      alarmBits: s.bms.alarmBits, alarmValid: s.bms.alarmValid, warnings: s.warnings,
      flags: s.flags, cells, current, energy,
      validity: {
        valid_ina_current: raw !== null, valid_compensated_current: compensated !== null, valid_bms_current: bms !== null,
        valid_pack_voltage: voltageIna !== null, valid_shunt_voltage: s.pack.shuntMv !== null, valid_alarm_status: s.bms.alarmValid,
        valid_temperature_mask: mask('temperatureValid'), valid_cell_voltage_mask: mask('voltageValid')
      },
      ina_current_raw_signed_a: raw, ina_current_compensated_signed_a: compensated,
      bms_current_raw_signed_a: current.signedBms, ina_current_normalized_a: current.ina,
      bms_current_normalized_a: bms, current_magnitude_a: current.magnitude, current_direction: current.direction,
      pack: {
        voltage, voltageSource, voltageIna, cellSumBms, current: selected, currentSpread: null,
        deltaV: voltageIna !== null && cellSumBms !== null ? Math.abs(voltageIna - cellSumBms) : null,
        power: voltageIna !== null && selected !== null ? voltageIna * selected : null,
        shuntVoltageMv: s.pack.shuntMv, shuntValid: s.pack.shuntMv !== null,
        inaPackValid: voltageIna !== null && raw !== null, valid: voltageIna !== null && selected !== null,
        ahSession: energy?.ahDischarge ?? null, whSession: energy?.whDischarge ?? null,
        ahArduino: null, whArduino: null, ahDeviationPct: null, socIndicative: soc
      },
      voltage: { ...v, minCell: v.minIndex, maxCell: v.maxIndex, deltaUncertainty: null, cellUncertainty: null },
      temp: { ...temp, minSensor: temp.minIndex, maxSensor: temp.maxIndex },
      bms: {
        online: bms !== null || s.bms.alarmValid || cellSumBms !== null, current: current.signedBms,
        alarmValid: s.bms.alarmValid, alarmBits: s.bms.alarmBits, soc: s.bms.socPct, statusBits: null,
        // Status MOSFET atau penyebab trip wajib ikut dikirim agar trip disebut terkonfirmasi.
        tripConfirmed: p.bms_trip_confirmed === true && p.bms_trip_valid === true && s.canConnected === true &&
          (p.discharge_mosfet_on === false || (typeof p.bms_trip_reason === 'string' && p.bms_trip_reason.trim().length > 0)),
        maxDeviationV: null, tmin: null, tmax: null
      },
      arduinoAlarms: { ov: null, uv: null, oc: null, ot: null }, loopTimeMs: null,
      // current: bit 0 INA226 mentah, bit 1 JK BMS, bit 2 INA226 EST.
      validMask: {
        node: 0, cell: mask('voltageValid'), temp: mask('temperatureValid'),
        current: (raw !== null ? 1 : 0) | (bms !== null ? 2 : 0) | (compensated !== null ? 4 : 0)
      }
    };
    // Teks asli hanya untuk penulis CSV dan database. Payload broker tidak disebarkan ke browser.
    Object.defineProperty(data, 'rawPayload', { value: s.raw });
    if (!prev) this.monitor.reset();
    return this.monitor.update(data, p);
  }
}

module.exports = { MqttTelemetryAdapter, MqttTelemetryError, stats };
