'use strict';

/**
 * Arus pack dari dua sensor independen (INA226 dan JK BMS).
 *
 * Tahapannya terpisah dan masing-masing disimpan:
 *   1. raw          arus INA226 dengan tanda asli, terdampak R100
 *   2. compensated  INA226 EST = (raw - offset) x gain, tanda asli sensor
 *   3. *Normalized  konvensi sistem: discharge positif, charge negatif
 *   4. selected     satu kanal untuk kartu utama, daya, C-rate, Ah dan Wh
 *
 * Kompensasi dihitung sebelum normalisasi karena offset nol mengikuti
 * orientasi sensor. JK BMS hanya pembanding: nilainya tidak dipakai untuk
 * mengoreksi INA226 maupun membalik tandanya.
 *
 * Prioritas sumber estimasi (tidak menebak dari besar angka):
 *   FIRMWARE  nilai kompensasi eksplisit dengan calibration_version
 *   SHUNT_MV  tegangan shunt mentah yang sah, model identik dengan REV7
 *   RAW_A     arus mentah yang dinyatakan belum dikompensasi
 *   selain itu UNKNOWN
 */

const { cRate } = require('./load-model');

const CONVENTION = /^INA_(POSITIVE|NEGATIVE)_BMS_(POSITIVE|NEGATIVE)$/;
/** Rentang int16 pada CAN 0x103 (satuan mA). */
const INT16_A = Object.freeze({ min: -32.768, max: 32.767 });

function estimate(rawA, model) {
  return Number.isFinite(rawA) ? (rawA - model.offsetA) * model.gain : null;
}

/** +1 bila pembacaan sensor positif saat discharge, -1 bila negatif. */
function polarityOf(payload, config) {
  const own = config.current.polarity;
  const sign = (text) => (text === 'discharge_negative' ? -1 : 1);
  const declared = payload.current_sign_convention;
  if (declared == null || own.overridePayload) {
    return { ina: sign(own.ina), bms: sign(own.bms), known: true, source: 'CONFIG' };
  }
  const m = CONVENTION.exec(String(declared));
  if (!m) return { ina: null, bms: null, known: false, source: 'PAYLOAD' };
  return { ina: m[1] === 'POSITIVE' ? 1 : -1, bms: m[2] === 'POSITIVE' ? 1 : -1, known: true, source: 'PAYLOAD' };
}

function normalize(value, sign) {
  if (value === null || sign === null) return null;
  return value === 0 ? 0 : sign * value;
}

function measurement(sample, payload, config) {
  const { r100: model, inaShunt, comparisonMinCurrentA } = config.current;
  const limits = config.validation.current;
  const valid = (x) => Number.isFinite(x) && x >= limits.min && x <= limits.max;
  const warn = (code, message) => sample.warnings.push({ code, message });
  const amp = (x) => `${x.toFixed(2)} A`;
  const can = sample.canConnected !== false;
  const versioned = Number(payload.schema_version) >= 2;

  // -- Tegangan pack (skema 2 memisahkan validitas tegangan dari arus) --------
  if (versioned && can && payload.pack_voltage_valid != null) {
    const v = payload.pack_voltage_v;
    const r = config.validation.packVoltage;
    sample.pack.voltageIna = payload.pack_voltage_valid === true && Number.isFinite(v) &&
      v >= r.min && v <= r.max ? v : null;
  }

  // -- Tegangan shunt ----------------------------------------------------------
  let mv = sample.pack.shuntMv;
  let shuntA = mv === null ? null : mv / (1000 * inaShunt.resistanceOhm);
  if (mv !== null && (Math.abs(mv) > inaShunt.ratedVoltageMv || !valid(shuntA))) {
    warn('invalid_shunt', `Tegangan shunt ${mv} mV di luar rentang shunt ${inaShunt.ratedVoltageMv} mV.`);
    sample.pack.shuntMv = mv = shuntA = null;
  }

  // -- Rentang CAN 0x103 -------------------------------------------------------
  // Mega menolak mengirim 0x103 di luar int16. Tegangan shunt 0x104 tetap sah,
  // sehingga penyebabnya dapat dibedakan dari kegagalan sensor.
  const legacy = sample.current.inaRaw;
  const beyond = (x) => x !== null && (x < INT16_A.min || x > INT16_A.max);
  const packMissing = can && !versioned && sample.flags.inaPackValid === false && shuntA !== null;
  const overflow = payload.can_current_out_of_range === true || beyond(legacy) || (packMissing && beyond(shuntA));
  if (overflow) {
    warn('can_current_out_of_range', 'Arus mentah melampaui CAN 0x103 (int16, −32.768 sampai +32.767 A)' +
      (shuntA === null ? '.' : `; menurut tegangan shunt ${amp(shuntA)}.`) + ' Gunakan kanal 0x108.');
  } else if (packMissing) {
    warn('ina_pack_frame_invalid', 'CAN 0x103 ditandai tidak valid, tetapi tegangan shunt 0x104 sah.');
  }

  // -- Arus mentah -------------------------------------------------------------
  const explicitRaw = payload.ina_current_raw_a;
  const kind = payload.pack_current_kind ?? (versioned || payload.calibration_mode === 'COMPENSATED'
    ? 'UNKNOWN' : config.current.legacyPackKind);
  let raw = null;
  let rawSource = 'UNKNOWN';
  if (can && valid(explicitRaw) && (payload.ina_raw_valid ?? sample.flags.inaPackValid) === true) {
    raw = explicitRaw;
    rawSource = 'EXPLICIT';
  } else if (!overflow && kind === 'RAW' && payload.ina_raw_valid !== false && legacy !== null) {
    raw = legacy;
    rawSource = 'PACK_CURRENT';
  } else if (shuntA !== null) {
    raw = shuntA;
    rawSource = 'SHUNT_MV';
  }

  // -- Kompensasi R100 ---------------------------------------------------------
  // recompute hanya dipakai pengolahan ulang: estimasi selalu dari nilai mentah,
  // bukan dari nilai yang pernah dihitung perangkat.
  const supplied = payload.ina_current_compensated_a;
  const provided = !model.recompute && can && valid(supplied) && typeof payload.calibration_version === 'string' &&
    payload.calibration_version.trim().length > 0 &&
    (payload.ina_compensated_valid ?? sample.flags.inaShuntValid ?? sample.flags.inaPackValid) === true;
  const calibration = {
    mode: model.mode, version: model.version, gain: model.gain, offsetA: model.offsetA,
    verified: model.verified, source: 'UNKNOWN', status: 'UNKNOWN'
  };
  let compensated = null;
  if (model.mode === 'RAW') {
    calibration.source = 'DISABLED';
  } else if (provided) {
    compensated = supplied;
    Object.assign(calibration, {
      source: 'FIRMWARE', version: payload.calibration_version, deviceMode: payload.calibration_mode ?? null,
      gain: Number.isFinite(payload.calibration_gain) ? payload.calibration_gain : null,
      offsetA: Number.isFinite(payload.calibration_offset_a) ? payload.calibration_offset_a : null,
      verified: payload.calibration_verified === true && model.verified &&
        payload.calibration_version === model.version
    });
    if (calibration.version !== model.version || calibration.gain == null || calibration.offsetA == null ||
        Math.abs(calibration.gain - model.gain) > 1e-6 || Math.abs(calibration.offsetA - model.offsetA) > 1e-7) {
      calibration.verified = false;
      warn('calibration_mismatch', `Model kompensasi perangkat (${calibration.version}) berbeda dari konfigurasi server (${model.version}).`);
    } else if (shuntA !== null && Math.abs(supplied - estimate(shuntA, model)) > 0.05 + 0.005 * Math.abs(supplied)) {
      warn('estimate_inconsistent', `Estimasi perangkat ${amp(supplied)} tidak sesuai tegangan shunt ${amp(estimate(shuntA, model))}.`);
    }
  } else if (shuntA !== null) {
    compensated = estimate(shuntA, model);
    calibration.source = 'SHUNT_MV';
  } else if (raw !== null) {
    compensated = estimate(raw, model);
    calibration.source = 'RAW_A';
  }

  if (!can || (compensated !== null && !valid(compensated))) {
    if (compensated !== null) warn('estimate_invalid', 'Estimasi INA226 di luar rentang validasi arus.');
    compensated = null;
    calibration.status = 'INVALID';
  } else if (compensated !== null) {
    calibration.status = calibration.verified ? 'VERIFIED' : 'UNVERIFIED';
    if (model.rangeA && (compensated < model.rangeA[0] || compensated > model.rangeA[1])) {
      calibration.status = 'OUT_OF_CALIBRATION_RANGE';
      calibration.verified = false;
      warn('calibration_range', 'Estimasi berada di luar rentang kalibrasi.');
    }
  } else if (raw === null && (sample.flags.inaPackValid === false || sample.flags.inaShuntValid === false)) {
    calibration.status = 'INVALID';
  } else if (model.mode === 'RAW' && raw !== null) {
    calibration.status = 'UNVERIFIED';
  }
  if (payload.calibration_status === 'STALE') calibration.status = 'STALE';
  if (can && raw === null) warn('raw_current_unavailable', 'Arus mentah INA226 tidak diketahui atau tidak valid.');

  // -- Normalisasi polaritas ---------------------------------------------------
  const polarity = polarityOf(payload, config);
  if (!polarity.known) {
    warn('unknown_polarity', `Konvensi polaritas "${String(payload.current_sign_convention).slice(0, 40)}" tidak dikenal.`);
  }
  const signedBms = sample.current.bmsRaw;
  const rawNormalized = normalize(raw, polarity.ina);
  const compensatedNormalized = normalize(compensated, polarity.ina);
  const bms = normalize(signedBms, polarity.bms);
  const probe = compensatedNormalized ?? rawNormalized;
  const mismatch = probe !== null && bms !== null && Math.abs(probe) >= comparisonMinCurrentA &&
    Math.abs(bms) >= comparisonMinCurrentA && Math.sign(probe) !== Math.sign(bms);
  if (mismatch) {
    warn('polarity_mismatch', `Arah arus INA226 (${amp(probe)}) dan JK BMS (${amp(bms)}) berlawanan. ` +
      'Periksa kabel sense shunt dan current.polarity.');
  }

  // -- Kanal utama -------------------------------------------------------------
  const { primarySource } = config.current;
  const useEst = model.mode === 'COMPENSATED' || (model.mode === 'PREVIEW' && config.current.inaHeadline === 'compensated');
  const estimateUsable = model.mode !== 'COMPENSATED' || calibration.status === 'VERIFIED';
  const inaSigned = !useEst ? raw : estimateUsable ? compensated : null;
  const ina = normalize(inaSigned, polarity.ina);
  const primarySigned = primarySource === 'ina' ? inaSigned : primarySource === 'bms' ? signedBms : null;
  const primary = primarySource === 'ina' ? ina : primarySource === 'bms' ? bms : null;
  const selected = mismatch || !polarity.known ? null : primary;
  const method = primarySource === 'reference' ? 'REFERENCE_UNAVAILABLE' : primarySource === 'bms' ? 'JK_BMS'
    : !useEst ? 'INA_RAW' : model.mode === 'COMPENSATED' ? 'INA_COMPENSATED' : 'INA_EST';
  const magnitude = primarySigned === null ? null : Math.abs(primarySigned);

  const voltage = sample.pack.voltageIna;
  const power = (i, v) => (i !== null && v !== null ? i * v : null);
  const differenceA = compensated === null || bms === null ? null : Math.abs(Math.abs(compensated) - Math.abs(bms));
  return {
    raw, rawSource, compensated, signedBms,
    rawNormalized, compensatedNormalized, bms, ina,
    selected, method, magnitude, calibration, overflow,
    polarity: { ina: polarity.ina, bms: polarity.bms, source: polarity.source },
    signKnown: polarity.known && !mismatch, polarityMismatch: mismatch,
    differenceA,
    deviationPct: differenceA !== null && Math.abs(bms) >= comparisonMinCurrentA ? 100 * differenceA / Math.abs(bms) : null,
    direction: selected === null ? 'UNKNOWN' : Math.abs(selected) <= config.integration.deadbandA ? 'IDLE'
      : selected > 0 ? 'DISCHARGING' : 'CHARGING',
    rawPowerW: power(rawNormalized, voltage), compensatedPowerW: power(compensatedNormalized, voltage),
    bmsPowerW: power(bms, sample.pack.cellSumBms), powerMagnitudeW: power(magnitude, voltage),
    cRate: cRate(magnitude, config.battery.effectiveCapacityAh)
  };
}

/** Kanal integrator. Saat arah INA226 diragukan, hanya kanal JK yang diintegrasikan. */
function integrationChannels(current) {
  if (current.polarity.bms === null) return {};
  const ina = current.signKnown;
  return {
    selected: current.selected,
    raw: ina ? current.rawNormalized : null,
    compensated: ina ? current.compensatedNormalized : null,
    bms: current.bms
  };
}

module.exports = { measurement, estimate, polarityOf, integrationChannels, INT16_A };
