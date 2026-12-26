'use strict';

const { MqttAdapter, MqttTelemetryError } = require('../ingest/mqtt-adapter');
const { SensorMonitor } = require('../pipeline/sensors');
const { SessionEnergy } = require('../domain/session-energy');
const { measurement } = require('../domain/measurement');

function stats(cells, key) {
  const valid = cells.filter(c => Number.isFinite(c[key]));
  const values = valid.map(c => c[key]);
  const min = valid.length ? Math.min(...values) : null;
  const max = valid.length ? Math.max(...values) : null;
  const avg = valid.length ? values.reduce((a,b) => a+b, 0) / valid.length : null;
  return { min, max, avg, delta: valid.length > 1 ? +((max - min).toFixed(6)) : null,
    minIndex: valid.find(c => c[key] === min)?.index ?? null,
    maxIndex: valid.find(c => c[key] === max)?.index ?? null,
    std: valid.length ? Math.sqrt(values.reduce((sum,v) => sum+(v-avg)**2,0)/valid.length) : null };
}

class MqttTelemetryAdapter extends SessionEnergy {
  constructor(config) {
    super(config);
    this.input = new MqttAdapter({ config });
    this.last = null;
    this.monitor = new SensorMonitor(config);
    this.dropped = 0;
  }

  startSession(session) {
    super.startSession(session);
    this.monitor.reset();
    this.device = undefined;
  }

  getStats() { return { ...this.input.getStats(), dropped: this.dropped }; }

  adapt(input, receivedAt = Date.now()) {
    const result = this.input.ingest(input, receivedAt);
    if (result.rejected || result.duplicate) {
      this.reject();
      const r = result.rejected;
      if (r) {
        this.markBreak();
        throw new MqttTelemetryError(r.code, 'Payload MQTT ditolak (' + r.code + ')');
      }
      return null;
    }
    const s = result.sample;
    const p = JSON.parse(s.raw);
    const cfg = this.config;
    const key = s.deviceId ?? '';
    const prev = this.last?.deviceId === s.deviceId ? this.last : null;
    const stamp = p.measurement_timestamp;
    const measured = stamp == null ? s.tMs : typeof stamp === 'number' ? stamp : Date.parse(stamp);
    const stale = !Number.isFinite(measured) || Math.abs(receivedAt - measured) > cfg.mqtt.staleAfterMs;
    const backwards = prev && (receivedAt <= prev.receivedMs || measured <= prev.measured ||
      (!s.deviceRebooted && s.uptimeMs !== null && s.uptimeMs === prev.uptimeMs));
    if (s.flags.outOfOrder || backwards || stale ||
        (this.channels && this.device !== undefined && key !== this.device)) {
      this.dropped++;
      this.reject();
      if (stale) this.markBreak();
      return null;
    }
    if (this.channels) this.device = key;
    if (!prev || s.deviceRebooted || receivedAt - prev.receivedMs > cfg.integration.maxGapMs ||
        s.warnings.some(w => w.code === 'seq_discontinuity')) this.markBreak();
    this.last = { deviceId: s.deviceId, measured, receivedMs: receivedAt, uptimeMs: s.uptimeMs };
    const current = measurement(s, p, cfg);
    const { voltageIna, cellSumBms } = s.pack;
    const voltage = voltageIna ?? cellSumBms;
    const voltageSource = voltageIna !== null ? 'ina_pack' : voltage !== null ? 'cell_sum' : null;
    if (voltageSource === 'cell_sum') s.warnings.push({ code:'pack_voltage_from_cell_sum', message:'Tegangan pack memakai jumlah sel JK.' });
    const cells = s.cells.map((c,i) => ({
      index:c.index, voltage:c.voltage, voltageValid:c.valid, nodeVoltage:null,
      temperature:s.temperatures[i].value, temperatureValid:s.temperatures[i].valid,
      temperatureRaw: Number.isFinite(p.temperatures_c?.[i]) ? p.temperatures_c[i] : null,
      channelCurrent:null, bmsVoltage:c.voltage, bmsDeviation:null
    }));
    const v = stats(cells, 'voltage');
    const temp = stats(cells, 'temperature');
    const mask = key => cells.reduce((m,c,i) => c[key] ? m | (1<<i) : m, 0);
    const { raw, compensated, bms, selected, method } = current;
    const elapsedDevice = s.uptimeMs !== null && prev?.uptimeMs != null && !s.deviceRebooted &&
      stamp == null && prev.useUptime && cfg.integration.timeBase === 'device';
    const integratedAt = elapsedDevice ? prev.integratedAt + (s.uptimeMs - prev.uptimeMs) : measured;
    this.last.integratedAt = integratedAt;
    this.last.useUptime = stamp == null && s.uptimeMs !== null;
    if (prev && prev.useUptime !== this.last.useUptime) this.markBreak();
    const modelKey = [current.calibration.version,current.calibration.source,
      current.calibration.gain,current.calibration.offsetA].join('|');
    if (this.channels && prev && prev.modelKey !== modelKey) {
      this.channels.compensated.markBreak();
      if (method === 'INA_COMPENSATED') this.channels.selected.markBreak();
    }
    this.last.modelKey = modelKey;
    const energy = this.update(integratedAt, current.signKnown ? current : {}, voltageIna, cellSumBms, method);
    const validity = {
      valid_ina_current:raw !== null, valid_compensated_current:compensated !== null, valid_bms_current:bms !== null,
      valid_pack_voltage:voltageIna !== null, valid_shunt_voltage:s.pack.shuntMv !== null,
      valid_temperature_mask:mask('temperatureValid'), valid_cell_voltage_mask:mask('voltageValid')
    };
    const start = this.metadata?.initialSocPct;
    const soc = Number.isFinite(start) && energy?.ahNet != null
      ? Math.max(0, Math.min(100, start - 100 * energy.ahNet / cfg.battery.effectiveCapacityAh)) : null;
    const data = {
      source:'mqtt', deviceId:s.deviceId, sourceProtocol:s.sourceProtocol, seq:s.seq, bootId:s.bootId,
      firmwareVersion:typeof p.firmware_version === 'string' ? p.firmware_version : null,
      loadVoltageV:s.canConnected !== false && p.load_voltage_valid === true && Number.isFinite(p.load_voltage_v)
        && p.load_voltage_v >= 0 && p.load_voltage_v <= cfg.validation.packVoltage.max ? p.load_voltage_v : null,
      schemaVersion:p.schema_version ?? 1, tArduino:s.uptimeMs, tServerMs:receivedAt, measurementMs:measured, integrationMs:integratedAt,
      canConnected:s.canConnected, canBusOff:p.can_bus_off === true ? true : p.can_bus_off === false ? false : null,
      alarmBits:s.bms.alarmBits, alarmValid:s.bms.alarmValid, warnings:s.warnings,
      flags:s.flags, cells, current, energy, validity,
      ina_current_raw_signed_a:raw, ina_current_compensated_signed_a:compensated,
      bms_current_raw_signed_a:current.signedBms, ina_current_normalized_a:current.ina,
      bms_current_normalized_a:bms, current_magnitude_a:current.magnitude, current_direction:current.direction,
      pack:{
        voltage, voltageSource, voltageIna, cellSumBms, current:selected, currentSpread:null,
        deltaV:voltageIna !== null && cellSumBms !== null ? Math.abs(voltageIna-cellSumBms) : null,
        power: voltageIna !== null && selected !== null ? voltageIna * selected : null,
        shuntVoltageMv:s.pack.shuntMv, shuntValid:s.pack.shuntMv !== null,
        inaPackValid:voltageIna !== null && raw !== null, valid:voltageIna !== null && selected !== null,
        ahSession:energy?.ahDischarge ?? null, whSession:energy?.whDischarge ?? null,
        ahArduino:null, whArduino:null, ahDeviationPct:null, socIndicative:soc
      },
      voltage:{...v, minCell:v.minIndex, maxCell:v.maxIndex, deltaUncertainty:null, cellUncertainty:null},
      temp:{...temp, minSensor:temp.minIndex, maxSensor:temp.maxIndex},
      bms:{ online:bms !== null || s.bms.alarmValid || cellSumBms !== null, current:current.signedBms,
        alarmValid:s.bms.alarmValid, alarmBits:s.bms.alarmBits, soc:s.bms.socPct, statusBits:null,
        tripConfirmed:p.bms_trip_confirmed === true && p.bms_trip_valid === true && s.canConnected === true &&
          (p.discharge_mosfet_on === false || (typeof p.bms_trip_reason === 'string' && p.bms_trip_reason.trim().length>0)),
        maxDeviationV:null, tmin:null, tmax:null },
      arduinoAlarms:{ov:null,uv:null,oc:null,ot:null}, loopTimeMs:null,
      validMask:{ node:0, cell:mask('voltageValid'), temp:mask('temperatureValid'),
        current:(raw !== null ? 1:0) | (bms !== null ? 2:0) | (compensated !== null ? 4:0) }
    };
    // Teks asli hanya untuk penulis CSV. Jangan sebarkan payload broker melalui Socket.IO.
    Object.defineProperty(data, 'rawPayload', {value:s.raw});
    if (s.deviceRebooted || !prev) this.monitor.reset();
    return this.monitor.update(data, p);
  }
}
module.exports = { MqttTelemetryAdapter, MqttTelemetryError, stats };
