'use strict';

/**
 * Pemetaan kolom measurement_samples dan cell_readings ke objek telemetri.
 *
 * Satu daftar dipakai untuk menulis dan membaca, sehingga telemetri yang
 * dibaca kembali dari SQLite menghasilkan baris ekspor yang sama dengan
 * saat direkam. Arti dan satuan kolom ada di migrations/005_measurements.sql.
 *
 * Jenis: n angka, b boolean, t teks, l daftar kode dipisahkan tanda |.
 */

const FIELDS = [
  ['measured_ms', 'measurementMs', 'n'], ['latency_ms', 'latencyMs', 'n'], ['boot_id', 'bootId', 'n'],
  ['payload_schema', 'schemaVersion', 'n'], ['source_protocol', 'sourceProtocol', 't'],
  ['firmware_version', 'firmwareVersion', 't'], ['processing_version', 'processingVersion', 't'],

  ['ina_voltage_v', 'pack.voltageIna', 'n'], ['bms_voltage_v', 'pack.cellSumBms', 'n'],
  ['delta_pack_v', 'pack.deltaV', 'n'], ['voltage_source', 'pack.voltageSource', 't'],
  ['ina_pack_valid', 'pack.inaPackValid', 'b'],

  ['shunt_mv', 'pack.shuntVoltageMv', 'n'],
  ['ina_raw_signed_a', 'current.raw', 'n'], ['ina_raw_source', 'current.rawSource', 't'],
  ['ina_est_signed_a', 'current.compensated', 'n'], ['bms_signed_a', 'current.signedBms', 'n'],
  ['ina_raw_norm_a', 'current.rawNormalized', 'n'], ['ina_est_norm_a', 'current.compensatedNormalized', 'n'],
  ['ina_norm_a', 'current.ina', 'n'], ['bms_norm_a', 'current.bms', 'n'],
  ['magnitude_a', 'current.magnitude', 'n'], ['direction', 'current.direction', 't'],
  ['sign_known', 'current.signKnown', 'b'],
  ['ina_polarity', 'current.polarity.ina', 'n'], ['bms_polarity', 'current.polarity.bms', 'n'],
  ['polarity_source', 'current.polarity.source', 't'], ['polarity_mismatch', 'current.polarityMismatch', 'b'],
  ['can_out_of_range', 'current.overflow', 'b'],
  ['difference_a', 'current.differenceA', 'n'], ['deviation_pct', 'current.deviationPct', 'n'], ['c_rate', 'current.cRate', 'n'],

  ['ina_raw_power_w', 'current.rawPowerW', 'n'], ['ina_est_power_w', 'current.compensatedPowerW', 'n'],
  ['bms_power_w', 'current.bmsPowerW', 'n'],

  ['ah_raw', 'energy.raw.ahDischarge', 'n'], ['ah_est', 'energy.compensated.ahDischarge', 'n'], ['ah_bms', 'energy.bms.ahDischarge', 'n'],
  ['wh_raw', 'energy.raw.whDischarge', 'n'], ['wh_est', 'energy.compensated.whDischarge', 'n'], ['wh_bms', 'energy.bms.whDischarge', 'n'],
  ['ah_charge', 'energy.ahCharge', 'n'], ['wh_charge', 'energy.whCharge', 'n'],
  ['ah_net', 'energy.ahNet', 'n'], ['wh_net', 'energy.whNet', 'n'],
  ['integrated_s', 'energy.quality.integratedDurationS', 'n'], ['missing_s', 'energy.quality.missingDurationS', 'n'],
  ['missing_voltage_s', 'energy.quality.energyMissingDurationS', 'n'], ['coverage_pct', 'energy.quality.coveragePct', 'n'],
  ['gap_count', 'energy.quality.gapCount', 'n'], ['rejected_samples', 'energy.quality.rejectedSamples', 'n'],
  ['integration_complete', 'energy.quality.complete', 'b'],

  ['valid_ina_current', 'validity.valid_ina_current', 'b'], ['valid_est_current', 'validity.valid_compensated_current', 'b'],
  ['bms_online', 'bms.online', 'b'], ['valid_bms_current', 'validity.valid_bms_current', 'b'], ['valid_shunt', 'validity.valid_shunt_voltage', 'b'],
  ['valid_pack_voltage', 'validity.valid_pack_voltage', 'b'], ['valid_alarm', 'alarmValid', 'b'],
  ['valid_temp_mask', 'validity.valid_temperature_mask', 'n'], ['valid_cell_mask', 'validity.valid_cell_voltage_mask', 'n'],

  ['cell_avg_v', 'voltage.avg', 'n'], ['cell_std_v', 'voltage.std', 'n'], ['temp_delta_c', 'temp.delta', 'n'],
  ['alarm_max_c', 'temp.alarmMax', 'n'], ['alarm_sensor', 'temp.alarmSensor', 'n'],

  ['wirewound_count', 'load.wirewoundCount', 'n'], ['resistance_ohm', 'load.equivalentOhm', 'n'],
  ['load_voltage_v', 'load.voltageV', 'n'], ['load_voltage_basis', 'load.voltageBasis', 't'],
  ['theoretical_a', 'load.theoreticalCurrentA', 'n'], ['theoretical_w', 'load.theoreticalPowerW', 'n'],
  ['theoretical_c_rate', 'load.theoreticalCRate', 'n'], ['per_resistor_w', 'load.powerPerResistorW', 'n'],
  ['rating_pct', 'load.ratingPct', 'n'], ['estimated_min', 'load.durationMin', 'n'],
  ['load_status', 'load.status', 't'], ['load_warnings', 'load.warnings', 'l'],

  ['quality', 'quality', 't'],
  ['protection_state', 'status.state', 't'], ['trip_source', 'status.tripSource', 't'],
  ['comm_state', 'communication.state', 't'], ['can_connected', 'canConnected', 'b'], ['can_bus_off', 'canBusOff', 'b'],
  ['seq_gap', 'flags.seqGap', 'n'], ['lost_frames', 'communication.lostPackets', 'n'],
  ['duplicate_frames', 'communication.duplicates', 'n'], ['invalid_frames', 'communication.invalidFrames', 'n']
].map(([column, at, kind]) => ({ column, path: at.split('.'), kind }));

const CELL_FIELDS = [
  ['temperature_raw', 'temperatureRaw', 'n'], ['temperature_filtered', 'temperatureFiltered', 'n'],
  ['temperature_status', 'temperatureStatus', 't'], ['temperature_reasons', 'temperatureReasons', 'l'],
  ['temperature_uncertain', 'uncertain', 'b'], ['adc_raw', 'adcRaw', 'n'], ['temperature_rise', 'riseC', 'n'],
  ['voltage_change', 'changeV', 'n'], ['voltage_sag', 'sagV', 'n'], ['voltage_recovery', 'recoveryV', 'n']
].map(([column, key, kind]) => ({ column, path: [key], kind }));

function encode(value, kind) {
  if (value == null) return null;
  if (kind === 'n') return Number.isFinite(value) ? value : null;
  if (kind === 'b') return value ? 1 : 0;
  return kind === 'l' ? value.join('|') : String(value);
}

function decode(value, kind) {
  if (value == null) return null;
  if (kind === 'b') return value === 1;
  return kind === 'l' ? (value === '' ? [] : value.split('|')) : value;
}

/** Nilai kolom dari objek; bagian yang tidak ada menjadi NULL. */
function read(source, fields) {
  return fields.map(({ path, kind }) => encode(path.reduce((o, key) => o?.[key], source), kind));
}

/** Kebalikan dari read(). `prefix` = awalan alias kolom pada hasil SELECT. */
function write(target, row, fields, prefix = '') {
  for (const { column, path, kind } of fields) {
    let node = target;
    for (const key of path.slice(0, -1)) node = node[key] ??= {};
    node[path.at(-1)] = decode(row[prefix + column], kind);
  }
  return target;
}

module.exports = { FIELDS, CELL_FIELDS, read, write };
