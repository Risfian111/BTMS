'use strict';

/** Metadata sesi dan pemeriksaan beban wirewound. */

const { theoreticalAt, cRate } = require('./load-model');

function metadata(input, config) {
  const { testPlan:plan, load, battery:b, current } = config;
  const invalid = field => { throw Object.assign(new Error('Parameter sesi tidak valid: ' + field), {code:'INVALID_METADATA'}); };
  const text = v => typeof v === 'string' && v.trim() ? v.trim().slice(0,1000) : null;
  const number = (key, min, max, fallback=null) => {
    const v = input[key];
    if (v == null || v === '') return fallback;
    if (!['string','number'].includes(typeof v) || !String(v).trim() ||
        !Number.isFinite(+v) || +v < min || +v > max) invalid(key);
    return +v;
  };
  const wirewoundCount = number('wirewoundCount',1,load.maxResistors);
  const rate = wirewoundCount === null && plan.legacyCRates.find(r => r.label === input.cRate);
  if (!rate && (!Number.isInteger(wirewoundCount) ||
      (!load.allowCustomCount && !plan.loadVariantCounts.includes(wirewoundCount)))) invalid('wirewoundCount');
  const cellSpacingMm = number('cellSpacingMm',1,1000);
  if (!plan.cellSpacingMm.includes(cellSpacingMm)) invalid('cellSpacingMm');
  const fluid = plan.workingFluids.find(f => [f.label,f.code].includes(input.workingFluid));
  const custom = text(input.customFluid);
  if (!fluid || !/^[A-Z0-9]+$/.test(fluid.code) || (fluid.code === 'CUSTOM' && !custom)) invalid('workingFluid');
  const repetition = number('repetition',1,plan.allowCustomRepetition ? 999 : plan.repetitions);
  if (!Number.isInteger(repetition)) invalid('repetition');
  const resistorNominalOhm = wirewoundCount ? load.resistorNominalOhm : null;
  return {
    loadType:rate ? 'ELECTRONIC' : 'WIREWOUND', wirewoundCount, resistorNominalOhm,
    equivalentOhm:wirewoundCount ? resistorNominalOhm / wirewoundCount : null,
    resistorPowerRatingW:wirewoundCount ? load.resistorPowerRatingW : null,
    cRate:rate?.label ?? null, currentSetpoint:rate?.current ?? null,
    targetDurationMin:number('targetDurationMin',0.01,10080,rate?.durationMin ?? null),
    initialSocPct:number('initialSocPct',0,100),
    cellSpacingMm, workingFluid:fluid.code === 'CUSTOM' ? custom : fluid.label, workingFluidCode:fluid.code,
    repetition, operator:text(input.operator), experimentId:text(input.experimentId), notes:text(input.notes),
    ambientTemperatureC:number('ambientTemperatureC',-100,150),
    cooling:text(input.cooling) || (wirewoundCount ? load.cooling : null),
    chemistry:b.chemistry, configuration:b.configuration, nominalCapacityAh:b.nominalCapacityAh,
    effectiveCapacityAh:b.effectiveCapacityAh, nominalVoltageV:config.derived.packNominalV,
    firmwareVersion:null, expectedFirmware:config.meta.expectedFirmware, processingVersion:config.meta.processingVersion,
    calibrationVersion:current.r100.version, calibrationVerified:current.r100.verified,
    calibration:{...current.r100}, temperatureCalibration:ntcCalibration(config), integration:{...config.integration}, currentSource:current.primarySource,
    inaHeadline:current.inaHeadline, polarity:{ina:current.polarity.ina,bms:current.polarity.bms},
    signConvention:current.signConvention, thresholds:config.thresholds
  };
}

/** Identitas kalibrasi NTC. Koefisiennya ada di firmware, bukan di server. */
function ntcCalibration(config) {
  const { version, method, pointsC, verified } = config.temperature.calibration;
  return { version, method, pointsC, verified };
}

/**
 * Pemeriksaan beban, sebelum dan selama pengujian.
 *
 * Nilai teoritis hanya pembanding dan tidak pernah mengganti atau mengoreksi
 * pembacaan sensor. Tidak adanya peringatan bukan pernyataan bahwa rangkaian
 * aman: status yang tersedia hanya WARNING dan NO_WARNING.
 *
 * @param {object} meta  metadata sesi atau isian formulir
 * @param {object|null} t  telemetri terkini; null = tidak ada data langsung
 */
function loadSnapshot(config, meta, t) {
  const { load, thresholds, battery, alarms, current: currentConfig } = config;
  const count = meta?.wirewoundCount ?? null;
  const r = meta?.resistorNominalOhm ?? load.resistorNominalOhm;
  const rating = meta?.resistorPowerRatingW ?? load.resistorPowerRatingW;
  const direct = t?.loadVoltageV;
  const v = direct ?? t?.pack?.voltage ?? config.derived.packNominalV;
  const equivalentOhm = count ? r / count : null;
  const { currentA, powerW } = theoreticalAt(v, equivalentOhm);
  const per = count ? v * v / r : null;
  const i = t?.pack?.current ?? null;
  const capacity = battery.effectiveCapacityAh;
  const full = (1 << config.derived.cellCount) - 1;
  const resting = i !== null && Math.abs(i) <= load.activeCurrentThresholdA;

  const warnings = [];
  const check = (code, active) => { if (active) warnings.push(code); };
  check('NO_LIVE_DATA', !t);
  check('RESISTOR_OVER_RATING', per > rating);
  check('OVER_SYSTEM_CURRENT', (currentA ?? meta?.currentSetpoint) > thresholds.overCurrent);
  check('CAN_103_RANGE', currentA > 32.767 || t?.current?.overflow);
  check('TEMPERATURE_UNAVAILABLE', t?.validMask?.temp !== full || t?.cells?.some((c) => c.uncertain));
  check('OVER_TEMPERATURE', (t?.temp?.alarmMax ?? t?.temp?.max) >= thresholds.overTemperature);
  check('BMS_INVALID', !t?.bms?.online || !t.bms.alarmValid || t.bms.current == null || t?.validMask?.cell !== full);
  check('BMS_ALARM', t?.bms?.alarmBits);
  check('CAN_UNVERIFIED', t?.canConnected !== true);
  check('PACK_INVALID', !t?.pack?.valid);
  check('POLARITY_MISMATCH', t?.current?.polarityMismatch);
  check('CELL_IMBALANCE', resting && t?.voltage?.delta >= alarms.levels.cellImbalance.warning);
  check('NTC_REST_SPREAD', t?.temp?.restSpread >= config.temperature.plausibility.restSpreadWarnC);
  check('CALIBRATION_UNVERIFIED', !currentConfig.r100.verified);
  check('SAFETY_UNVERIFIED', alarms.provisional);

  // Sisa muatan memakai SoC awal bila diisi operator. Tanpa itu baterai
  // dianggap penuh di awal sesi dan anggapannya disebutkan.
  const initial = meta?.initialSocPct ?? null;
  const remainingAh = Math.max(0, capacity * (initial ?? 100) / 100 - (t?.energy?.ahNet ?? 0));
  const loaded = i > load.activeCurrentThresholdA;
  const basisA = loaded ? i : currentA ?? meta?.currentSetpoint ?? null;

  return {
    wirewoundCount: count, resistorNominalOhm: r, resistorPowerRatingW: rating, equivalentOhm,
    voltageV: v, voltageBasis: direct != null ? 'MEASURED' : t?.pack?.voltage != null ? 'ESTIMATED_PACK' : 'ESTIMATED_NOMINAL',
    theoreticalCurrentA: currentA, theoreticalPowerW: powerW, theoreticalCRate: cRate(currentA, capacity),
    powerPerResistorW: per, ratingPct: per === null ? null : 100 * per / rating,
    actualCurrentA: i, actualPowerW: t?.pack?.power ?? null, actualCRate: t?.current?.cRate ?? cRate(i, capacity),
    durationMin: basisA > 0 ? 60 * remainingAh / basisA : null,
    durationBasis: !(basisA > 0) ? null : loaded ? 'MEASURED_CURRENT' : count ? 'THEORETICAL_CURRENT' : 'SETPOINT_CURRENT',
    remainingAh, chargeBasis: initial === null ? 'ASSUMED_FULL' : 'INITIAL_SOC',
    active: i === null ? null : loaded, warnings,
    status: warnings.length ? 'WARNING' : 'NO_WARNING'
  };
}

/** Arti kode peringatan, dipakai dashboard, CSV, dan Excel. */
const LOAD_WARNINGS = Object.freeze({
  NO_LIVE_DATA: 'Tidak ada data langsung dari perangkat. Perhitungan memakai tegangan nominal.',
  RESISTOR_OVER_RATING: 'Daya teoritis tiap resistor melebihi rating. Heatsink dan kipas tidak menjamin keamanan.',
  OVER_SYSTEM_CURRENT: 'Arus teoritis melampaui batas arus sistem yang dikonfigurasi.',
  CAN_103_RANGE: 'Arus di luar rentang CAN 0x103 (−32.768 sampai +32.767 A). Nilai mentah hanya tersedia dari shunt 0x104 atau frame 0x108.',
  TEMPERATURE_UNAVAILABLE: 'Satu atau lebih sensor temperatur tidak tersedia atau meragukan. Suhu sel itu tidak terpantau.',
  OVER_TEMPERATURE: 'Suhu melampaui batas alarm.',
  BMS_INVALID: 'Data JK BMS tidak lengkap atau tidak valid.',
  BMS_ALARM: 'Bit alarm JK BMS aktif. Periksa penyebabnya di BMS.',
  CAN_UNVERIFIED: 'Status CAN belum dikonfirmasi perangkat.',
  PACK_INVALID: 'Tegangan atau arus pack belum valid.',
  POLARITY_MISMATCH: 'Arah arus INA226 dan JK BMS berlawanan. Periksa kabel sense shunt dan current.polarity.',
  CELL_IMBALANCE: 'Selisih tegangan sel saat istirahat melewati batas perhatian.',
  NTC_REST_SPREAD: 'NTC berbeda beberapa derajat saat baterai istirahat. Selisih suhu antarsel dipengaruhi offset kalibrasi.',
  CALIBRATION_UNVERIFIED: 'Kompensasi R100 belum diverifikasi dengan alat ukur independen. INA226 EST bersifat estimasi.',
  SAFETY_UNVERIFIED: 'Batas proteksi masih provisional, belum dicocokkan dengan pengaturan JK BMS dan datasheet sel.'
});

module.exports = { metadata, loadSnapshot, LOAD_WARNINGS };
