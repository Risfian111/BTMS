'use strict';

class MqttTelemetryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MqttTelemetryError';
  }
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function round(value, decimals) {
  if (value === null) return null;
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

class MqttTelemetryAdapter {
  constructor(config) {
    this.cfg = config;
    this.cellCount = config.derived.cellCount;
    this.sessionActive = false;
    this.sessionAh = 0;
    this.sessionWh = 0;
    this.lastIntegrationMs = null;
  }

  startSession() {
    this.sessionAh = 0;
    this.sessionWh = 0;
    this.lastIntegrationMs = null;
    this.sessionActive = true;
  }

  stopSession() {
    this.sessionActive = false;
  }

  adapt(input, receivedAt = Date.now()) {
    let payload = input;
    try {
      if (Buffer.isBuffer(input)) payload = input.toString('utf8');
      if (typeof payload === 'string') payload = JSON.parse(payload);
    } catch (error) {
      throw new MqttTelemetryError(`invalid_json: ${error.message}`);
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new MqttTelemetryError('payload_must_be_an_object');
    }

    const sequence = payload.seq ?? payload.sequence;
    const cellVoltages = payload.cell_voltages ?? payload.cell_voltage;
    const temperatures = payload.temperatures_c;
    const temperatureValidity = payload.temperature_valid;
    const uptimeMs = payload.uptime_ms;
    const cellsAreValid = payload.cell_voltage_valid ?? payload.valid_voltage;
    const legacyInaIsValid = payload.ina_valid ?? payload.valid_ina;
    const inaPackIsValid = payload.ina_pack_valid ?? legacyInaIsValid;
    const inaShuntIsValid = payload.ina_shunt_valid ?? legacyInaIsValid;
    const bmsCurrentIsValid = payload.bms_current_valid ?? payload.valid_bms_current;
    const alarmIsValid = payload.alarm_valid;
    const rawAlarmBits = finite(payload.alarm_bits);
    const canConnected = payload.can_connected !== false;

    if (!Array.isArray(cellVoltages) || cellVoltages.length !== this.cellCount) {
      throw new MqttTelemetryError(`cell_voltage_must_contain_${this.cellCount}_values`);
    }
    if (temperatures !== undefined &&
        (!Array.isArray(temperatures) || temperatures.length !== this.cellCount)) {
      throw new MqttTelemetryError(`temperature_must_contain_${this.cellCount}_values`);
    }
    if (temperatureValidity !== undefined &&
        (!Array.isArray(temperatureValidity) || temperatureValidity.length !== this.cellCount)) {
      throw new MqttTelemetryError(`temperature_valid_must_contain_${this.cellCount}_values`);
    }

    const seq = finite(sequence);
    if (!Number.isInteger(seq) || seq < 0 || seq > 255) {
      throw new MqttTelemetryError('sequence_must_be_uint8');
    }

    const voltageIsValid = cellsAreValid === true && canConnected;
    const rawNtcMask = finite(payload.ntc_valid_mask);
    const ntcMaskIsValid = Number.isInteger(rawNtcMask) &&
      rawNtcMask >= 0 && rawNtcMask < (1 << this.cellCount);
    const cells = cellVoltages.map((value, index) => {
      const measured = finite(value);
      const valid = voltageIsValid && measured !== null &&
        measured >= this.cfg.validation.cellVoltage.min &&
        measured <= this.cfg.validation.cellVoltage.max;
      const measuredTemperature = finite(temperatures?.[index]);
      const tempFlag = Array.isArray(temperatureValidity)
        ? temperatureValidity[index] === true
        : ntcMaskIsValid && (rawNtcMask & (1 << index)) !== 0;
      const tempValid = tempFlag && canConnected && measuredTemperature !== null &&
        measuredTemperature >= this.cfg.validation.temperature.min &&
        measuredTemperature <= this.cfg.validation.temperature.max;
      return {
        index: index + 1,
        voltage: valid ? round(measured, 4) : null,
        voltageValid: valid,
        nodeVoltage: null,
        temperature: tempValid ? round(measuredTemperature, 2) : null,
        temperatureValid: tempValid,
        channelCurrent: null,
        bmsVoltage: null,
        bmsDeviation: null
      };
    });

    const validCellVoltages = cells.filter((cell) => cell.voltageValid)
      .map((cell) => cell.voltage);
    const cellMin = validCellVoltages.length ? Math.min(...validCellVoltages) : null;
    const cellMax = validCellVoltages.length ? Math.max(...validCellVoltages) : null;
    const rawPackVoltage = inaPackIsValid === true && canConnected
      ? finite(payload.pack_voltage_v ?? payload.pack_voltage_V) : null;
    const packVoltageMin = this.cfg.validation.cellVoltage.min * this.cellCount;
    const packVoltageMax = this.cfg.validation.cellVoltage.max * this.cellCount;
    const inaPackVoltageValid = rawPackVoltage !== null &&
      rawPackVoltage >= packVoltageMin && rawPackVoltage <= packVoltageMax;
    const cellVoltageSum = cells.every((cell) => cell.voltageValid)
      ? round(cells.reduce((sum, cell) => sum + cell.voltage, 0), 4) : null;
    const packVoltage = inaPackVoltageValid ? rawPackVoltage : cellVoltageSum;
    const packVoltageSource = inaPackVoltageValid ? 'ina_pack'
      : cellVoltageSum !== null ? 'cell_sum' : null;
    const current = inaPackIsValid === true && canConnected
      ? finite(payload.pack_current_a ?? payload.pack_current_A) : null;
    const power = inaPackIsValid === true && canConnected
      ? finite(payload.pack_power_w ?? payload.pack_power_W) : null;
    const shuntVoltage = inaShuntIsValid === true && canConnected
      ? finite(payload.shunt_voltage_mv ?? payload.shuntVoltage_mV) : null;
    const bmsCurrent = bmsCurrentIsValid === true && canConnected
      ? finite(payload.bms_current_a ?? payload.bms_current_A) : null;

    if (this.sessionActive && this.lastIntegrationMs !== null) {
      const dtHour = Math.max(0, receivedAt - this.lastIntegrationMs) / 3600000;
      if (current !== null &&
          Math.abs(current) >= this.cfg.protection.tripCurrentDeadband) {
        this.sessionAh += Math.abs(current) * dtHour;
        if (power !== null) this.sessionWh += Math.abs(power) * dtHour;
      }
    }
    if (this.sessionActive) this.lastIntegrationMs = receivedAt;

    const socIndicative = Math.max(0, Math.min(100,
      100 - (this.sessionAh / this.cfg.battery.capacityAh) * 100));
    const alarmBits = Number.isInteger(rawAlarmBits) && rawAlarmBits >= 0 && rawAlarmBits <= 0xFFFFFFFF
      ? rawAlarmBits >>> 0 : null;
    const alarmValid = alarmIsValid === true && alarmBits !== null;
    const bmsOnline = bmsCurrent !== null || (alarmValid && canConnected);
    const warnings = [];
    if (!canConnected) {
      warnings.push({
        code: 'can_disconnected',
        message: 'CAN ESP32 tidak terhubung; nilai sampel ditandai tidak valid.'
      });
    }
    if (packVoltageSource === 'cell_sum') {
      warnings.push({
        code: 'pack_voltage_from_cell_sum',
        message: 'Tegangan INA pack tidak valid; tegangan pack ditampilkan dari jumlah tegangan sel.'
      });
    }
    const validTemperatures = cells.filter((cell) => cell.temperatureValid);
    const minTemperature = validTemperatures.reduce((min, cell) =>
      min === null || cell.temperature < min.temperature ? cell : min, null);
    const maxTemperature = validTemperatures.reduce((max, cell) =>
      max === null || cell.temperature > max.temperature ? cell : max, null);
    const temperatureAverage = validTemperatures.length
      ? validTemperatures.reduce((sum, cell) => sum + cell.temperature, 0) / validTemperatures.length
      : null;
    const validTemperatureMask = cells.reduce((mask, cell, index) =>
      cell.temperatureValid ? mask | (1 << index) : mask, 0);

    return {
      source: 'mqtt',
      deviceId: typeof payload.device_id === 'string' ? payload.device_id : null,
      sourceProtocol: typeof payload.source === 'string' ? payload.source : null,
      canConnected,
      alarmBits: alarmIsValid === true ? alarmBits : null,
      alarmValid: alarmIsValid === true && alarmBits !== null,
      seq,
      tArduino: finite(uptimeMs),
      tServerMs: receivedAt,
      cells,
      pack: {
        voltage: packVoltage,
        voltageSource: packVoltageSource,
        current: current === null ? null : round(current, 3),
        currentSpread: null,
        power: power === null ? null : round(power, 2),
        shuntVoltageMv: shuntVoltage === null ? null : round(shuntVoltage, 4),
        shuntValid: shuntVoltage !== null,
        inaPackValid: inaPackVoltageValid && current !== null && power !== null,
        ahSession: round(this.sessionAh, 4),
        whSession: round(this.sessionWh, 3),
        ahArduino: null,
        whArduino: null,
        ahDeviationPct: null,
        socIndicative: this.sessionActive ? round(socIndicative, 1) : null,
        valid: inaPackVoltageValid && current !== null
      },
      voltage: {
        min: cellMin,
        minCell: cellMin === null ? null : cells.find((cell) => cell.voltage === cellMin).index,
        max: cellMax,
        maxCell: cellMax === null ? null : cells.find((cell) => cell.voltage === cellMax).index,
        delta: cellMin === null || cellMax === null ? null : round(cellMax - cellMin, 4),
        deltaUncertainty: round(this.cfg.derived.deltaVUncertainty, 4),
        cellUncertainty: round(this.cfg.derived.cellVoltageUncertainty, 4)
      },
      temp: {
        min: minTemperature ? minTemperature.temperature : null,
        minSensor: minTemperature ? minTemperature.index : null,
        max: maxTemperature ? maxTemperature.temperature : null,
        maxSensor: maxTemperature ? maxTemperature.index : null,
        avg: round(temperatureAverage, 2)
      },
      bms: {
        online: bmsOnline,
        soc: null,
        current: bmsCurrent === null ? null : round(bmsCurrent, 2),
        tmin: null,
        tmax: null,
        statusBits: null,
        alarmBits: alarmValid ? alarmBits : null,
        alarmValid,
        maxDeviationV: null
      },
      arduinoAlarms: { ov: null, uv: null, oc: null, ot: null },
      validMask: {
        node: 0,
        temp: validTemperatureMask,
        current: 0
      },
      loopTimeMs: null,
      warnings
    };
  }
}

module.exports = { MqttTelemetryAdapter, MqttTelemetryError };