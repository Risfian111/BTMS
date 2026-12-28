'use strict';

const stats = require('../domain/statistics');
const { classifyFromCurrent, phaseParams } = require('./phases');
const { computeSteady } = require('./steady');
const { stepResistance } = require('./resistance');

const PHASES = ['ALL', 'REST_BEFORE', 'LOAD_CONNECTED', 'STABLE_DISCHARGE',
  'LOAD_DISCONNECTED', 'RECOVERY', 'UNSTABLE_DISCHARGE', 'INVALID'];
const channels = prefix => Array.from({ length:6 }, (_,i) => prefix + (i+1));
const metrics = ['current_A', 'ina_raw_normalized_a', 'ina_est_normalized_a',
  'bms_current_normalized_a', 'pack_voltage_ina_v', 'pack_voltage_bms_v',
  'power_W', 'c_rate_actual', 'temp_delta_c', 'delta_cell_mv',
  ...channels('cell_V'), ...channels('temp_C')];

function descriptive(values, independentNormal = false) {
  const valid = values.filter(Number.isFinite);
  const n = valid.length;
  const sorted = Float64Array.from(valid).sort();
  const min = n ? sorted[0] : null;
  const max = n ? sorted[n-1] : null;
  // Independensi dan normalitas deret waktu tidak diasumsikan otomatis.
  const ci = independentNormal === true ? stats.confidenceInterval95(valid) : null;
  return { count:values.length, valid:n, invalid:values.length-n,
    missing_pct:values.length ? 100*(values.length-n)/values.length : null,
    mean:stats.mean(valid), median:n ? (sorted[(n-1) >> 1] + sorted[n >> 1]) / 2 : null, min, max,
    stdev:stats.stdev(valid), range:n ? max-min : null, ci95_low:ci?.lower ?? null, ci95_high:ci?.upper ?? null };
}

/**
 * Pasangkan dua nilai pada satu baris dengan timestamp yang sama. Regresi
 * hanya dihitung bila pembandingnya bervariasi minimal minSpan: pada arus
 * tetap, kemiringan dan R² hanya menggambarkan derau dan kuantisasi.
 */
function paired(rows, x, y, minRefForPct, minSpan = 0) {
  const refs = rows.map(r => r[x]);
  const measurements = rows.map(r => r[y]);
  const { n, mae, rmse, bias, mape, mapeN } = stats.errorMetrics(refs, measurements, { minRefForPct });
  const used = refs.filter((v,k) => Number.isFinite(v) && Number.isFinite(measurements[k]));
  const fit = n >= 3 && stats.max(used)-stats.min(used) >= minSpan ? stats.linearRegression(refs, measurements) : null;
  return { pairs:n, mae, rmse, bias, mape_pct:mape, mape_count:mapeN, slope:fit?.slope ?? null,
    intercept:fit?.intercept ?? null, r2:fit?.r2 ?? null };
}

function classify(rows, config) {
  const times = rows.map(r => Date.parse(r.measurement_timestamp || r.timestamp));
  const p = phaseParams(config);
  const phase = [];
  let start = 0;
  // Modul fase V2 memakai tanda terbalik. Celah waktu memutus segmen dengan
  // batas yang sama seperti integrator; satu paket hilang tidak mengubah fase.
  for (let k = 1; k <= rows.length; k++) {
    if (k < rows.length && times[k] > times[k-1] && times[k]-times[k-1] <= p.maxGapMs) continue;
    const values = rows.slice(start, k).map((r,j) =>
      Number.isFinite(times[start+j]) && Number.isFinite(r.current_A) ? -r.current_A : null);
    for (const name of classifyFromCurrent(values,p).phase) phase.push(name);
    start = k;
  }
  const cols = {
    iInaRaw:rows.map(r => r.ina_raw_normalized_a),
    iInaCal:rows.map(r => r.ina_est_normalized_a),
    iBmsRaw:rows.map(r => r.bms_current_normalized_a), iBmsCal:[]
  };
  const {mask} = computeSteady({ t:times, n:rows.length, cols }, { phase }, config);
  return phase.map((name,k) => name === 'ACTIVE_DISCHARGE'
    ? mask[k] ? 'STABLE_DISCHARGE' : 'UNSTABLE_DISCHARGE' : name);
}

function research(rows, config, validation = [], options = {}) {
  const legacy = rows.length > 0 && !Object.hasOwn(rows[0], 'current_method');
  const samples = rows.map(r => {
    if (legacy) return { timestamp:r.timestamp, elapsed_s:r.elapsed_s, seq:r.seq,
      measurement_quality:'LEGACY_UNVERIFIED', protection_state:r.status };
    const serial = r.current_method === 'SERIAL_LEGACY';
    // Arah tidak dapat dipastikan selama INA226 dan JK BMS berlawanan. Kanal
    // INA226 dikosongkan; menebak tandanya akan menyembunyikan salah pasang.
    const known = r.sign_known === 1 || serial;
    const pick = (valid, value) => known && (serial || valid === 1) ? value : null;
    return { ...r,
      current_A:known ? r.current_A : null,
      ina_raw_normalized_a:pick(r.valid_ina_current, r.ina_current_raw_normalized_a),
      ina_est_normalized_a:pick(r.valid_compensated_current, r.ina_current_compensated_normalized_a),
      bms_current_normalized_a:serial || r.valid_bms_current === 1 ? r.bms_current_normalized_a : null,
      discharge_power_w:Number.isFinite(r.power_W) ? Math.max(0, r.power_W) : null
    };
  });
  const phases = classify(samples, config);
  samples.forEach((r,k) => { r.phase = phases[k]; });
  const results = [];
  const minI = config.analysis.mapeMinReferenceA;
  const span = config.analysis.regressionMinSpan;
  for (const phase of PHASES) {
    const group = phase === 'ALL' ? samples : samples.filter(r => r.phase === phase);
    for (const metric of metrics) {
      const result = { phase, metric, ...descriptive(group.map(r => r[metric]), options.independentNormal) };
      if (['ina_raw_normalized_a','ina_est_normalized_a'].includes(metric)) {
        result.comparator = 'JK_BMS';
        Object.assign(result, paired(group, 'bms_current_normalized_a', metric, minI, span.currentA));
      }
      results.push(result);
    }
  }
  // Acuan yang dicatat operator. Berkas versi lama tidak memiliki kolom
  // calibration_version; tanda arus dan sumbernya tidak diketahui, sehingga
  // hanya ditampilkan di lembar validasi dan tidak dihitung.
  const minV = config.validation.packVoltage.min;
  const manual = validation.filter(r => Number.isFinite(Date.parse(r.timestamp)) && Object.hasOwn(r, 'calibration_version'));
  if (manual.length) for (const [x,y,minimum] of [['i_reference','i_ina226',minI], ['i_reference','i_ina226_est',minI],
      ['i_reference','i_bms',minI], ['v_reference','v_ina226',minV], ['v_reference','v_bms',minV]]) {
    // Seluruh nilai statistik berasal dari pasangan yang sama dengan acuannya.
    const pairs = manual.filter(r => Number.isFinite(r[x]));
    if (pairs.length) results.push({ phase:'MANUAL', metric:y, comparator:x,
      ...descriptive(pairs.map(r => r[y])), ...paired(pairs, x, y, minimum, x === 'i_reference' ? span.currentA : span.voltageV) });
  }
  return { samples, results, legacy, resistance:legacy ? [] : stepResistance(samples, config),
    ignoredValidation:validation.length - manual.length };
}

module.exports = { research, descriptive, paired, channels, PHASES };
