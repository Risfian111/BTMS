'use strict';

const { cRate } = require('./load-model');

function estimate(rawA, model) {
  return Number.isFinite(rawA) ? (rawA - model.offsetA) * model.gain : null;
}

function measurement(sample, payload, config) {
  const { r100: model, inaShunt, comparisonMinCurrentA } = config.current;
  const limits = config.validation.current;
  const valid = x => Number.isFinite(x) && x >= limits.min && x <= limits.max;
  const warn = (code, message) => sample.warnings.push({ code, message });
  const can = sample.canConnected !== false;
  const versioned = Number(payload.schema_version) >= 2;
  const signKnown = payload.current_sign_convention == null ||
    payload.current_sign_convention === 'INA_POSITIVE_BMS_NEGATIVE';
  const explicitRaw = payload.ina_current_raw_a;
  const kind = payload.pack_current_kind ?? (payload.calibration_mode === 'COMPENSATED'
    ? 'UNKNOWN' : versioned ? 'UNKNOWN' : config.current.legacyPackKind);
  const legacy = sample.current.inaRaw;
  const overflow = payload.can_current_out_of_range === true ||
    (legacy !== null && (legacy < -32.768 || legacy > 32.767));
  if (overflow) warn('can_current_out_of_range', 'CAN 0x103 int16 hanya mewakili −32,768 hingga 32,767 A. Periksa kanal 0x108.');
  let raw = null;
  if (can && valid(explicitRaw) && (payload.ina_raw_valid ?? sample.flags.inaPackValid) === true) {
    raw = explicitRaw;
  } else if (!overflow && kind === 'RAW' && payload.ina_raw_valid !== false) raw = legacy;
  if (versioned && can && payload.pack_voltage_valid != null) {
    const v = payload.pack_voltage_v;
    const r = config.validation.packVoltage;
    sample.pack.voltageIna = payload.pack_voltage_valid === true && Number.isFinite(v) && v >= r.min && v <= r.max ? v : null;
  }
  const mv = sample.pack.shuntMv;
  const shuntA = mv === null ? null : mv / (1000 * inaShunt.resistanceOhm);
  if (mv !== null && (Math.abs(mv) > inaShunt.ratedVoltageMv || !valid(shuntA))) {
    sample.pack.shuntMv = null;
    warn('invalid_shunt', 'Tegangan shunt di luar rentang model.');
  }

  const supplied = payload.ina_current_compensated_a;
  const provided = can && valid(supplied) && typeof payload.calibration_version === 'string' &&
    payload.calibration_version.trim().length > 0 &&
    (payload.ina_compensated_valid ?? sample.flags.inaShuntValid ?? sample.flags.inaPackValid) === true;
  const calibration = { mode:model.mode, version:model.version, gain:model.gain,
    offsetA:model.offsetA, verified:model.verified, source:'UNKNOWN', status:'UNKNOWN' };
  let compensated = null;
  if (model.mode === 'RAW') {
    calibration.source = 'DISABLED';
  } else if (provided) {
    compensated = supplied;
    Object.assign(calibration, {
      source:'FIRMWARE', version:payload.calibration_version, deviceMode:payload.calibration_mode ?? null,
      gain:Number.isFinite(payload.calibration_gain) ? payload.calibration_gain : null,
      offsetA:Number.isFinite(payload.calibration_offset_a) ? payload.calibration_offset_a : null,
      verified:payload.calibration_verified === true && model.verified &&
        payload.calibration_version === model.version
    });
    if (calibration.version !== model.version || calibration.gain == null || calibration.offsetA == null ||
        Math.abs(calibration.gain-model.gain)>1e-6 || Math.abs(calibration.offsetA-model.offsetA)>1e-7) {
      calibration.verified = false;
      warn('calibration_mismatch', 'Model gateway belum cocok dengan konfigurasi server.');
    }
  } else if (sample.pack.shuntMv !== null) {
    compensated = estimate(shuntA, model);
    calibration.source = 'SHUNT_MV';
  } else if (raw !== null && (kind === 'RAW' || valid(explicitRaw))) {
    compensated = estimate(raw, model);
    calibration.source = 'RAW_A';
  }
  if (!can || (compensated !== null && !valid(compensated))) {
    compensated = null;
    calibration.status = 'INVALID';
    warn('estimate_invalid', 'Estimasi INA226 tidak valid.');
  } else if (compensated !== null) {
    calibration.status = calibration.verified ? 'VERIFIED' : 'UNVERIFIED';
    if (model.rangeA && (compensated < model.rangeA[0] || compensated > model.rangeA[1])) {
      calibration.status = 'OUT_OF_CALIBRATION_RANGE';
      calibration.verified = false;
      warn('calibration_range', 'Estimasi berada di luar rentang kalibrasi.');
    }
  } else if (raw === null && (sample.flags.inaPackValid === false || mv !== null)) calibration.status = 'INVALID';

  if (!can && payload.calibration_status === 'STALE') calibration.status = 'STALE';
  if (raw === null) warn('raw_current_unavailable', 'Arus mentah tidak diketahui atau tidak valid.');
  if (!signKnown) warn('unknown_polarity', 'Konvensi polaritas tidak dikenal.');
  const signedBms = sample.current.bmsRaw;
  const bms = signedBms === null || !signKnown ? null : -signedBms;
  const useEst = model.mode === 'COMPENSATED';
  const ina = !signKnown ? null : useEst ? (calibration.verified ? compensated : null) : raw;
  const useReference = config.current.primarySource === 'reference';
  const useBms = config.current.primarySource === 'bms';
  const selected = useReference ? null : useBms ? bms : ina;
  const method = useReference ? 'REFERENCE_UNAVAILABLE' : useBms ? 'JK_BMS' : useEst ? 'INA_COMPENSATED' : 'INA_RAW';
  const voltage = sample.pack.voltageIna;
  const power = i => i !== null && voltage !== null ? i * voltage : null;
  const magnitude = selected === null ? null : Math.abs(selected);
  const differenceA = compensated === null || bms === null ? null : Math.abs(Math.abs(compensated) - Math.abs(bms));
  return { raw, compensated, ina, bms, signedBms, selected, method, magnitude, calibration, overflow, signKnown,
    differenceA, deviationPct: differenceA !== null && Math.abs(bms) >= comparisonMinCurrentA ? 100*differenceA/Math.abs(bms) : null,
    direction: selected === null ? 'UNKNOWN' : magnitude <= config.integration.deadbandA ? 'IDLE'
      : selected > 0 ? 'DISCHARGING' : 'CHARGING',
    rawPowerW:power(raw), compensatedPowerW:power(compensated),
    bmsPowerW:bms === null || sample.pack.cellSumBms === null ? null : bms * sample.pack.cellSumBms,
    cRate:cRate(selected, config.battery.effectiveCapacityAh)
  };
}
module.exports = { measurement, estimate };
