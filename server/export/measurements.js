'use strict';

/**
 * Kolom pengukuran bersama untuk CSV sesi dan ekspor basis data.
 *
 * *_signed_a      tanda asli sensor
 * *_normalized_a  discharge positif, charge negatif
 * Kosong berarti tidak tersedia atau tidak valid. Nol berarti terukur nol.
 */
const bit = v => v == null ? null : Number(!!v);
const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;
const wib = ms => Number.isFinite(ms) ? iso(ms + 7 * 3600000).replace('Z', '+07:00') : null;

function measurements(t = {}, status = {}, n = 6) {
  const { pack:p = {}, current:i = {}, validity:v = {}, load:l = {}, communication:link = {},
    energy:e = {}, voltage:u = {}, temp:temp = {} } = t;
  const c = i.calibration || {};
  const q = e?.quality || {};
  const r = {
    source:t.source, device_id:t.deviceId, firmware_version:t.firmwareVersion,
    schema_version:t.schemaVersion, processing_version:t.processingVersion,
    timestamp_wib:wib(t.tServerMs), measurement_timestamp:iso(t.measurementMs), delivery_latency_ms:t.latencyMs,
    device_uptime_ms:t.tArduino,
    pack_voltage_ina_v:p.voltageIna, pack_voltage_bms_v:p.cellSumBms, delta_pack_voltage_v:p.deltaV,
    voltage_source:p.voltageSource, cell_avg_v:u.avg, cell_std_v:u.std,
    cell_min_v:u.min, cell_min_index:u.minCell, cell_max_v:u.max, cell_max_index:u.maxCell,
    delta_cell_mv:Number.isFinite(u.delta) ? u.delta*1000 : null,
    temp_delta_c:temp.delta, alarm_max_c:temp.alarmMax, alarm_sensor:temp.alarmSensor,
    shunt_voltage_mv:p.shuntVoltageMv, ina_current_raw_signed_a:i.raw,
    ina_current_compensated_signed_a:i.compensated, bms_current_raw_signed_a:i.signedBms,
    ina_current_raw_normalized_a:i.rawNormalized, ina_current_compensated_normalized_a:i.compensatedNormalized,
    ina_current_normalized_a:i.ina, bms_current_normalized_a:i.bms, ina_current_raw_source:i.rawSource,
    ina_polarity:i.polarity?.ina, bms_polarity:i.polarity?.bms, polarity_source:i.polarity?.source,
    polarity_mismatch:bit(i.polarityMismatch),
    current_magnitude_a:i.magnitude, current_direction:i.direction,
    current_method:i.method, sign_known:bit(i.signKnown), can_current_out_of_range:bit(i.overflow),
    difference_a:i.differenceA, deviation_pct:i.deviationPct, c_rate_actual:i.cRate,
    ina_power_raw_w:i.rawPowerW, ina_power_compensated_w:i.compensatedPowerW, bms_power_est_w:i.bmsPowerW,
    ah_raw:e?.raw?.ahDischarge, ah_compensated:e?.compensated?.ahDischarge, ah_bms:e?.bms?.ahDischarge,
    wh_raw:e?.raw?.whDischarge, wh_compensated:e?.compensated?.whDischarge, wh_bms:e?.bms?.whDischarge,
    ah_charge:e?.ahCharge, wh_charge:e?.whCharge, ah_net:e?.ahNet, wh_net:e?.whNet,
    ah_discharge:e?.ahDischarge, wh_discharge:e?.whDischarge,
    integrated_s:q.integratedDurationS, missing_s:q.missingDurationS,
    missing_voltage_s:q.energyMissingDurationS, coverage_pct:q.coveragePct,
    gap_count:q.gapCount, rejected_samples:q.rejectedSamples, complete:bit(q.complete),
    calibration_mode:c.mode, calibration_version:c.version, calibration_source:c.source,
    calibration_verified:bit(c.verified), calibration_status:c.status, calibration_gain:c.gain,
    calibration_offset_a:c.offsetA, wirewound_count:l.wirewoundCount, resistance_ohm:l.equivalentOhm,
    load_voltage_v:l.voltageV, load_voltage_basis:l.voltageBasis, theoretical_current_a:l.theoreticalCurrentA,
    theoretical_power_w:l.theoreticalPowerW, theoretical_c_rate:l.theoreticalCRate,
    per_resistor_w:l.powerPerResistorW, rating_pct:l.ratingPct, estimated_duration_min:l.durationMin,
    load_status:l.status, load_warnings:l.warnings?.join('|'),
    valid_ina_current:bit(v?.valid_ina_current), valid_bms_current:bit(v?.valid_bms_current),
    valid_compensated_current:bit(v?.valid_compensated_current), valid_shunt_voltage:bit(v?.valid_shunt_voltage),
    valid_pack_voltage:bit(v?.valid_pack_voltage), valid_temperature_mask:v?.valid_temperature_mask,
    valid_cell_voltage_mask:v?.valid_cell_voltage_mask,
    measurement_quality:t.quality, warnings:t.warnings?.map(w => w.code).join('|'),
    communication:link.state, can_connected:bit(t.canConnected), seq_gap:t.flags?.seqGap,
    lost_frames:link.lostPackets, duplicates:link.duplicates, invalid_frames:link.invalidFrames,
    protection_state:status.state, trip_source:status.tripSource, alarm_valid:bit(t.alarmValid),
    alarm_active:status.overall == null ? null : bit(status.overall === 'ALARM' || status.bmsTripped),
    sensor_fault:t.cells ? bit(t.cells.some(x => x.uncertain || x.voltageValid === false ||
      x.temperatureValid === false) || p.valid === false) : null
  };
  for (let k = 1; k <= n; k++) {
    const x = t.cells?.find(cell => cell.index === k) || {};
    r['change_v'+k] = x.changeV;
    r['sag_v'+k] = x.sagV;
    r['recovery_v'+k] = x.recoveryV;
    r['temp_raw_c'+k] = x.temperatureRaw;
    r['temp_filtered_c'+k] = x.temperatureFiltered;
    r['temp_rise_c'+k] = x.riseC;
    r['ntc_adc'+k] = x.adcRaw;
    r['temp_status'+k] = x.temperatureStatus;
    r['temp_reasons'+k] = x.temperatureReasons?.join('|');
  }
  return r;
}

module.exports = { measurements, bit };
