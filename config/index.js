'use strict';

/**
 * Loader konfigurasi BTMS V2.
 *
 * Prinsip: seluruh angka ambang, batas validasi, parameter baterai, model
 * beban wirewound, dan parameter integrasi berasal dari SATU tempat
 * (config/system.json + config/calibration.json), ditambah override
 * runtime yang disetujui pengguna melalui halaman Pengaturan (disimpan di
 * database beserta riwayat perubahannya, lihat server/settings/).
 *
 * Konfigurasi divalidasi saat boot. Lebih baik server menolak start
 * daripada mencatat pengujian berjam-jam dengan ambang yang salah ketik.
 */

const fs = require('fs');
const path = require('path');

const CONFIG_DIR = __dirname;

function readJson(file) {
  const full = path.join(CONFIG_DIR, file);
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (err) {
    throw new Error(`Gagal membaca ${file}: ${err.message}`);
  }
}

function fail(msg) {
  throw new Error(`[config] ${msg}`);
}

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

/** Gabung dalam (deep merge) untuk override runtime; array diganti utuh. */
function deepMerge(base, override) {
  if (!isPlainObject(override)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

function validate(system, calibration) {
  const n = system.battery.cellCount;
  const b = system.battery;

  if (!Number.isInteger(n) || n < 1) fail('battery.cellCount harus bilangan bulat positif');
  if (!(b.nominalCapacityAh > 0)) fail('battery.nominalCapacityAh harus > 0');
  if (!(b.effectiveCapacityAh > 0)) fail('battery.effectiveCapacityAh harus > 0');
  if (b.effectiveCapacityAh > b.nominalCapacityAh)
    fail('battery.effectiveCapacityAh tidak boleh melebihi nominalCapacityAh');
  if (!(b.minCellVoltage < b.nominalCellVoltage && b.nominalCellVoltage < b.maxCellVoltage))
    fail('urutan tegangan sel harus min < nominal < maks');

  const load = system.load;
  if (!isNum(load.resistorPowerRatingW) || load.resistorPowerRatingW <= 0) fail("Rating resistor tidak sah");
  if (!(load.resistorNominalOhm > 0)) fail('load.resistorNominalOhm harus > 0');
  if (!Number.isInteger(load.maxResistors) || load.maxResistors < 1)
    fail('load.maxResistors harus bilangan bulat >= 1');
  if (!Array.isArray(load.variants) || load.variants.length === 0)
    fail('load.variants minimal satu varian');
  for (const v of load.variants) {
    if (!Number.isInteger(v.count) || v.count < 1 || v.count > load.maxResistors)
      fail(`load.variants: jumlah resistor ${v.count} tidak valid`);
  }
  if (!(load.activeCurrentThresholdA > load.inactiveCurrentThresholdA))
    fail('load.activeCurrentThresholdA harus > inactiveCurrentThresholdA (histeresis deteksi beban)');

  const cur = system.current;
  if (!['ina', 'bms', 'reference'].includes(cur.primarySource))
    fail('current.primarySource harus ina | bms | reference');
  if (cur.signConvention !== 'discharge_positive') fail('Polaritas keluaran harus discharge_positive');
  if (!['raw', 'compensated'].includes(cur.inaHeadline)) fail('current.inaHeadline harus raw | compensated');
  for (const key of ['ina', 'bms']) {
    if (!['discharge_positive', 'discharge_negative'].includes(cur.polarity?.[key]))
      fail(`current.polarity.${key} harus discharge_positive | discharge_negative`);
  }
  if (typeof cur.polarity.overridePayload !== 'boolean') fail('current.polarity.overridePayload harus boolean');
  if (!(cur.inaShunt.resistanceOhm > 0)) fail('current.inaShunt.resistanceOhm harus > 0');
  const expectedShunt = cur.inaShunt.ratedVoltageMv / 1000 / cur.inaShunt.ratedCurrentA;
  if (Math.abs(expectedShunt - cur.inaShunt.resistanceOhm) > 1e-9)
    fail(`current.inaShunt.resistanceOhm (${cur.inaShunt.resistanceOhm}) tidak sama dengan ` +
         `${cur.inaShunt.ratedVoltageMv} mV / ${cur.inaShunt.ratedCurrentA} A = ${expectedShunt}`);

  const model = cur.r100;
  if (!['RAW', 'PREVIEW', 'COMPENSATED'].includes(model.mode) ||
      !['RAW','UNKNOWN'].includes(cur.legacyPackKind) || !model.version ||
      !isNum(model.offsetA) || !isNum(model.gain) || !isNum(model.r100Ohm) ||
      model.r100Ohm <= 0 || !isNum(model.loopOhm) || model.loopOhm < 0 ||
      Math.abs(model.gain - (1 + (model.loopOhm + cur.inaShunt.resistanceOhm)/model.r100Ohm)) > 1e-6)
    fail('Model kompensasi R100 tidak konsisten');
  if (model.rangeA != null && (!Array.isArray(model.rangeA) || model.rangeA.length !== 2 ||
      !model.rangeA.every(isNum) || model.rangeA[0] >= model.rangeA[1])) fail('Rentang kalibrasi tidak sah');
  if (typeof model.verified !== 'boolean' || (model.mode === 'COMPENSATED' && !model.verified))
    fail('Mode COMPENSATED memerlukan verifikasi independen');
  if (!(cur.comparisonMinCurrentA > 0)) fail('Arus minimum pembanding harus positif');
  const integ = system.integration;
  if (!(integ.maxGapMs > integ.expectedIntervalMs))
    fail('integration.maxGapMs harus lebih besar dari expectedIntervalMs');
  if (!(integ.deadbandA >= 0 && integ.deadbandA < 1)) fail('integration.deadbandA harus 0..1 A');

  const th = system.thresholds;
  if (th.cellUnderVoltage >= th.cellOverVoltage)
    fail('cellUnderVoltage harus lebih kecil dari cellOverVoltage');
  if (th.overCurrent <= 0) fail('overCurrent harus > 0');
  if (th.warningRatio <= 0 || th.warningRatio >= 1)
    fail('warningRatio harus di antara 0 dan 1');

  const v = system.validation;
  if (th.cellOverVoltage > v.cellVoltage.max)
    fail('cellOverVoltage berada di luar rentang validasi cellVoltage');
  if (th.cellUnderVoltage < v.cellVoltage.min)
    fail('cellUnderVoltage berada di luar rentang validasi cellVoltage');
  if (th.overCurrent > v.current.max)
    fail('overCurrent berada di luar rentang validasi current');
  if (th.overTemperature > v.temperature.max)
    fail('overTemperature berada di luar rentang validasi temperature');

  const maxPack = n * v.cellVoltage.max;
  if (v.nodeVoltage.max > maxPack + 1)
    fail(`nodeVoltage.max (${v.nodeVoltage.max}) tidak konsisten dengan ${n} sel`);

  // Level alarm: warning harus mendahului alarm sesuai arah.
  for (const [name, lv] of Object.entries(system.alarms.levels)) {
    if (!isNum(lv.warning) || !isNum(lv.alarm) || !isNum(lv.hysteresis) || lv.hysteresis < 0)
      fail(`alarms.levels.${name} harus memiliki warning, alarm, hysteresis numerik`);
    if (lv.direction === 'high' && !(lv.warning <= lv.alarm))
      fail(`alarms.levels.${name}: warning harus <= alarm untuk arah high`);
    if (lv.direction === 'low' && !(lv.warning >= lv.alarm))
      fail(`alarms.levels.${name}: warning harus >= alarm untuk arah low`);
  }
  // Ambang alarm level harus konsisten dengan thresholds lama.
  const lv = system.alarms.levels;
  if (lv.cellOverVoltage.alarm !== th.cellOverVoltage ||
      lv.cellUnderVoltage.alarm !== th.cellUnderVoltage ||
      lv.overCurrent.alarm !== th.overCurrent ||
      lv.overTemperature.alarm !== th.overTemperature) {
    fail('alarms.levels.*.alarm harus sama dengan thresholds (satu sumber kebenaran)');
  }
  if (!(system.alarms.debounceSamples >= 1)) fail('alarms.debounceSamples minimal 1');
  if (!(system.alarms.clearDebounceSamples >= 1)) fail('alarms.clearDebounceSamples minimal 1');

  const f = system.temperature;
  if (!Number.isInteger(f.medianWindow) || f.medianWindow < 1 || f.medianWindow > 101 ||
      !(f.emaAlpha > 0 && f.emaAlpha <= 1) || !Number.isInteger(f.stuckSamples) || f.stuckSamples < 2)
    fail('Parameter filter suhu tidak sah');
  const pl = f.plausibility;
  if (![pl.outlierDeltaC, pl.coldOutlierDeltaC, pl.maxStepCPerSample, pl.restSpreadWarnC].every((x) => x > 0) ||
      !Number.isInteger(pl.minSensorsForOutlier) || pl.minSensorsForOutlier < 3)
    fail('temperature.plausibility tidak sah');
  const fl = f.fault;
  for (const key of ['windowSamples', 'badSamples', 'recoverySamples', 'singleRecoverySamples', 'hotConfirmSamples', 'riseBaselineSamples']) {
    if (!Number.isInteger(fl[key]) || fl[key] < 1) fail(`temperature.fault.${key} harus bilangan bulat >= 1`);
  }
  if (fl.badSamples > fl.windowSamples) fail('temperature.fault.badSamples melebihi windowSamples');
  if (!Array.isArray(f.excludedChannels) || f.excludedChannels.some((x) => !Number.isInteger(x) || x < 1 || x > n))
    fail(`temperature.excludedChannels harus daftar nomor sensor 1..${n}`);
  const plan = system.testPlan;
  if (!plan.cellSpacingMm.includes(system.session.defaultCellSpacingMm))
    fail('session.defaultCellSpacingMm harus termasuk testPlan.cellSpacingMm');
  if (!Array.isArray(plan.workingFluids) || plan.workingFluids.some((f) => !f.code || !f.label))
    fail('testPlan.workingFluids harus daftar {code,label}');

  const arrays = [
    ['nodeOffsetV', calibration.nodeOffsetV],
    ['nodeGain', calibration.nodeGain],
    ['currentOffsetA', calibration.currentOffsetA],
    ['currentGain', calibration.currentGain],
    ['temperatureOffsetC', calibration.temperatureOffsetC]
  ];
  for (const [name, arr] of arrays) {
    if (!Array.isArray(arr) || arr.length !== n)
      fail(`calibration.${name} harus array sepanjang ${n}`);
    if (arr.some((x) => typeof x !== 'number' || !Number.isFinite(x)))
      fail(`calibration.${name} mengandung nilai bukan angka`);
  }

  if (system.protection.debounceSamples < 1)
    fail('protection.debounceSamples minimal 1');
}

/**
 * Satu batas peringatan untuk mesin proteksi dan dashboard. Sumbernya dua:
 * thresholds.warningRatio dan alarms.levels.*.warning. Yang dipakai selalu
 * yang lebih dini memperingatkan, sehingga tidak ada batas yang naik.
 */
function warningLimits(system) {
  const th = system.thresholds;
  const lv = system.alarms.levels;
  const band = (th.cellOverVoltage - th.cellUnderVoltage) * (1 - th.warningRatio);
  const limits = {
    ov: Math.min(lv.cellOverVoltage.warning, th.cellOverVoltage - band),
    uv: Math.max(lv.cellUnderVoltage.warning, th.cellUnderVoltage + band),
    oc: Math.min(lv.overCurrent.warning, th.overCurrent * th.warningRatio),
    ot: Math.min(lv.overTemperature.warning, th.overTemperature * th.warningRatio)
  };
  for (const key of Object.keys(limits)) limits[key] = Math.round(limits[key] * 1e6) / 1e6;
  return limits;
}

function build(system, calibration) {
  validate(system, calibration);
  const b = system.battery;
  return {
    ...system,
    battery: {
      ...b,
      // Alias kompatibilitas modul lama: kapasitas acuan perhitungan = efektif.
      capacityAh: b.effectiveCapacityAh
    },
    calibration,
    derived: {
      cellCount: b.cellCount,
      packNominalV: b.cellCount * b.nominalCellVoltage,
      packOverVoltage: b.cellCount * system.thresholds.cellOverVoltage,
      packUnderVoltage: b.cellCount * system.thresholds.cellUnderVoltage,
      warning: warningLimits(system),
      capacityRetentionEstimatePct: (b.effectiveCapacityAh / b.nominalCapacityAh) * 100,
      // Ketidakpastian delta-V (jalur serial lama berbasis selisih simpul).
      cellVoltageUncertainty: calibration.uncertainty.nodeVoltageV * Math.SQRT2,
      deltaVUncertainty: calibration.uncertainty.nodeVoltageV * 2
    }
  };
}

function deepFreeze(obj) {
  Object.freeze(obj);
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) deepFreeze(value);
  }
  return obj;
}

let baseSystem = null;
let baseCalibration = null;
let runtimeOverrides = {};
let cached = null;

function loadBase() {
  baseSystem = readJson('system.json');
  baseCalibration = readJson('calibration.json');
}

function load() {
  if (!baseSystem) loadBase();
  return deepFreeze(build(deepMerge(baseSystem, runtimeOverrides), baseCalibration));
}

module.exports = {
  get() {
    if (!cached) cached = load();
    return cached;
  },
  /** Baca ulang file konfigurasi dari disk (override runtime dipertahankan). */
  reload() {
    loadBase();
    cached = load();
    return cached;
  },
  /**
   * Terapkan override runtime (dari halaman Pengaturan). Divalidasi dulu;
   * bila tidak valid, exception dilempar dan konfigurasi lama tetap aktif.
   */
  applyOverrides(overrides) {
    if (!baseSystem) loadBase();
    const candidate = deepFreeze(build(deepMerge(baseSystem, overrides || {}), baseCalibration));
    runtimeOverrides = overrides || {};
    cached = candidate;
    return cached;
  },
  /** Validasi kandidat override tanpa menerapkan. */
  validateOverrides(overrides) {
    if (!baseSystem) loadBase();
    return build(deepMerge(baseSystem, overrides || {}), baseCalibration);
  },
  getOverrides() {
    return runtimeOverrides;
  },
  getBase() {
    if (!baseSystem) loadBase();
    return baseSystem;
  },
  deepMerge
};
