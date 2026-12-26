'use strict';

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
    calibration:{...current.r100}, integration:{...config.integration}, currentSource:current.primarySource,
    signConvention:current.signConvention, thresholds:config.thresholds
  };
}

function loadSnapshot(config, meta, t) {
  const count = meta?.wirewoundCount ?? null;
  const r = meta?.resistorNominalOhm ?? config.load.resistorNominalOhm;
  const rating = meta?.resistorPowerRatingW ?? config.load.resistorPowerRatingW;
  const direct = t?.loadVoltageV;
  const v = direct ?? t?.pack?.voltage ?? config.derived.packNominalV;
  const equivalentOhm = count ? r/count : null;
  const {currentA, powerW} = theoreticalAt(v,equivalentOhm);
  const per = count ? v*v/r : null;
  const i = t?.pack?.current ?? null;
  const capacity = config.battery.effectiveCapacityAh;
  const warnings = [];
  if (per > rating) warnings.push('RESISTOR_OVER_RATING');
  if ((currentA ?? meta?.currentSetpoint) > config.thresholds.overCurrent) warnings.push('OVER_SYSTEM_CURRENT');
  if (currentA > 32.767 || t?.current?.overflow) warnings.push('CAN_103_RANGE');
  if (t?.validMask?.temp !== 63 || t?.cells?.some(c => c.uncertain)) warnings.push('TEMPERATURE_UNAVAILABLE');
  if ((t?.temp?.alarmMax ?? t?.temp?.max) >= config.thresholds.overTemperature) warnings.push('OVER_TEMPERATURE');
  if (!t?.bms?.online || !t.bms.alarmValid || t.bms.current == null || t?.validMask?.cell !== 63) warnings.push('BMS_INVALID');
  if (t?.bms?.alarmBits) warnings.push('BMS_ALARM');
  if (t?.canConnected !== true) warnings.push('CAN_UNVERIFIED');
  if (!t?.pack?.valid) warnings.push('PACK_INVALID');
  if (config.alarms.provisional) warnings.push('SAFETY_UNVERIFIED');
  return { wirewoundCount:count, resistorNominalOhm:r, resistorPowerRatingW:rating, equivalentOhm,
    voltageV:v, voltageBasis:direct != null ? 'MEASURED' : t?.pack?.voltage != null ? 'ESTIMATED_PACK' : 'ESTIMATED_NOMINAL',
    theoreticalCurrentA:currentA, theoreticalPowerW:powerW, theoreticalCRate:cRate(currentA,capacity),
    powerPerResistorW:per, ratingPct:per === null ? null : 100*per/rating, actualCurrentA:i,
    actualPowerW:t?.pack?.power ?? null, actualCRate:cRate(i,capacity),
    durationMin:i > config.load.activeCurrentThresholdA ? 60*capacity/i : null,
    active:i === null ? null : i > config.load.activeCurrentThresholdA, warnings,
    status:warnings.length ? 'WARNING' : 'NO_WARNING' };
}

module.exports = { metadata, loadSnapshot };
