'use strict';

/**
 * Angka utama satu sesi untuk lembar 01_Ringkasan. Semuanya diambil dari
 * sampel dan statistik yang juga ditulis pada lembar 04–15, sehingga dapat
 * ditelusuri. Nilai yang tidak tersedia ditulis kosong, bukan nol.
 */

const stats = require('../domain/statistics');

const LOADED = new Set(['LOAD_CONNECTED', 'STABLE_DISCHARGE', 'UNSTABLE_DISCHARGE']);

function lastValue(samples, key) {
  for (let k = samples.length - 1; k >= 0; k--) if (Number.isFinite(samples[k][key])) return samples[k][key];
  return null;
}

function firstValue(samples, key) {
  return samples.find((s) => Number.isFinite(s[key]))?.[key] ?? null;
}

/** Nilai ekstrem dari beberapa kanal: { value, channel } atau null. */
function extreme(samples, prefix, better) {
  let found = null;
  for (const s of samples) {
    for (let n = 1; n <= 6; n++) {
      const value = s[prefix + n];
      if (Number.isFinite(value) && (!found || better(value, found.value))) found = { value, channel: n };
    }
  }
  return found;
}

/** Lama berbeban (s). Celah lebih panjang dari batas integrasi tidak dihitung. */
function loadedSeconds(samples, maxGapMs) {
  let total = 0;
  for (let k = 1; k < samples.length; k++) {
    const dt = samples[k].elapsed_s - samples[k - 1].elapsed_s;
    if (LOADED.has(samples[k].phase) && LOADED.has(samples[k - 1].phase) && dt > 0 && dt * 1000 <= maxGapMs) total += dt;
  }
  return total;
}

/**
 * @returns {Array<[string, any, string?]>} [label, nilai, format angka]
 */
function keyResults({ samples, results, resistance, events, config }) {
  const steady = (metric) => results.find((r) => r.phase === 'STABLE_DISCHARGE' && r.metric === metric) || {};
  const est = steady('ina_est_normalized_a');
  const raw = steady('ina_raw_normalized_a');
  const jk = steady('bms_current_normalized_a');
  const power = steady('power_W');
  const low = extreme(samples, 'cell_V', (a, b) => a < b);
  const high = extreme(samples, 'cell_V', (a, b) => a > b);
  const hot = extreme(samples, 'temp_C', (a, b) => a > b);
  const most = (key) => stats.max(samples.map((s) => s[key]));
  const path = stats.median(resistance.filter((r) => r.target === 'JALUR_DAYA' && !r.note).map((r) => r.resistance_est_mohm));
  const complete = lastValue(samples, 'complete');
  const count = (type) => events.filter((e) => e.type === type).length;
  const at = (found, label, unit) => (found ? `${label}${found.channel} ${unit}` : null);
  return [
    ['Lama berbeban', loadedSeconds(samples, config.integration.maxGapMs) / 86400, '[h]:mm:ss'],
    ['Muatan discharge INA226 EST (Ah)', lastValue(samples, 'ah_compensated'), '0.0000'],
    ['Muatan discharge INA226 mentah (Ah)', lastValue(samples, 'ah_raw'), '0.0000'],
    ['Muatan discharge JK BMS (Ah)', lastValue(samples, 'ah_bms'), '0.0000'],
    ['Energi discharge INA226 EST (Wh)', lastValue(samples, 'wh_compensated'), '0.000'],
    ['Energi discharge INA226 mentah (Wh)', lastValue(samples, 'wh_raw'), '0.000'],
    ['Energi discharge JK BMS (Wh)', lastValue(samples, 'wh_bms'), '0.000'],
    ['Cakupan integrasi kanal utama (%)', lastValue(samples, 'coverage_pct'), '0.00'],
    ['Integrasi lengkap', complete === null ? null : complete ? 'Ya' : 'Tidak, lihat missing_s dan missing_voltage_s pada 08'],
    ['Arus rata-rata discharge stabil, INA226 EST (A)', est.mean, '0.000'],
    ['Arus rata-rata discharge stabil, INA226 mentah (A)', raw.mean, '0.000'],
    ['Arus rata-rata discharge stabil, JK BMS (A)', jk.mean, '0.000'],
    ['Bias INA226 EST terhadap JK BMS, stabil (A)', est.bias, '0.0000'],
    ['MAPE INA226 EST terhadap JK BMS, stabil (%)', est.mape_pct, '0.000'],
    ['C-rate aktual rata-rata, stabil', steady('c_rate_actual').mean, '0.000'],
    ['Daya discharge rata-rata, stabil (W)', power.mean, '0.0'],
    ['Daya discharge maksimum (W)', most('discharge_power_w'), '0.0'],
    ['Tegangan pack INA226 awal (V)', firstValue(samples, 'pack_voltage_ina_v'), '0.000'],
    ['Tegangan pack INA226 akhir (V)', lastValue(samples, 'pack_voltage_ina_v'), '0.000'],
    [at(low, 'Tegangan sel terendah, VT0', '(V)') || 'Tegangan sel terendah (V)', low?.value ?? null, '0.000'],
    [at(high, 'Tegangan sel tertinggi, VT0', '(V)') || 'Tegangan sel tertinggi (V)', high?.value ?? null, '0.000'],
    ['Selisih tegangan sel terbesar (mV)', most('delta_cell_mv'), '0.0'],
    [at(hot, 'Temperatur sel tertinggi, TT0', '(°C)') || 'Temperatur sel tertinggi (°C)', hot?.value ?? null, '0.00'],
    ['Rentang temperatur terbesar (°C)', most('temp_delta_c'), '0.00'],
    ['Resistansi jalur daya, ESTIMATED DC RESISTANCE (mΩ)', path, '0.0'],
    ['Alarm batas operasi (kejadian)', count('ALARM'), '0'],
    ['Gangguan sensor dan komunikasi (kejadian)', count('FAULT'), '0'],
    ['Trip BMS (kejadian)', count('BMS_TRIP'), '0'],
    ['Batas tafsir', 'INA226 EST dan JK BMS dibandingkan antarsensor. Selisihnya bukan kesalahan terhadap alat ukur acuan.']
  ];
}

module.exports = { keyResults, loadedSeconds };
