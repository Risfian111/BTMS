'use strict';

/**
 * Penulis CSV sesi.
 *
 * Header metadata ditulis sebagai baris berawalan '#', sehingga tetap
 * terbaca oleh Excel, Origin, maupun pandas dengan comment='#'.
 * Kolom CSV V1 dipertahankan di awal. csv_schema menjelaskan konvensi baru.
 */

const fs = require('fs');
const path = require('path');
const log = require('../util/logger');

const { canonicalRow } = require('../export/csv-format');
const { measurements, bit } = require('../export/measurements');

const EVENT_COLUMNS = ['id', 't_start', 't_end', 'type', 'source', 'parameter', 'target', 'actual', 'unit', 'threshold',
  'current_flowing', 'acknowledged', 'note', 'category', 'severity', 'uncertain', 'end_note'];

// Tujuh kolom awal sama dengan versi lama. i_ina226 = arus mentah, discharge
// positif, rata-rata pada window_s terakhir.
const VALIDATION_COLUMNS = ['timestamp', 'v_ina226', 'v_reference', 'v_error_pct', 'i_ina226', 'i_reference', 'i_error_pct', 'note',
  'i_ina226_est', 'i_est_error_pct', 'i_bms', 'i_bms_error_pct', 'v_bms', 'v_bms_error_pct',
  'i_ina226_std', 'i_est_std', 'i_bms_std', 'samples', 'window_s', 'stable', 'calibration_version'];

function metadataLines(session, cfg) {
  const m = session.metadata;
  const b = cfg.battery;
  const shunt = cfg.current.inaShunt;
  const attrs = {
    csv_schema:'BTMS-4', session_id:session.id, started_at:session.startedAt, experiment_id:m.experimentId,
    load_type:m.loadType, wirewound_count:m.wirewoundCount, resistor_nominal_ohm:m.resistorNominalOhm,
    equivalent_ohm:m.equivalentOhm, resistor_rating_w:m.resistorPowerRatingW,
    c_rate:m.cRate, current_setpoint_a:m.currentSetpoint,
    cell_spacing_mm:m.cellSpacingMm, working_fluid:m.workingFluid, repetition:m.repetition,
    target_duration_min:m.targetDurationMin, operator:m.operator, notes:m.notes, cooling:m.cooling,
    ambient_temperature_c:m.ambientTemperatureC, initial_soc_pct:m.initialSocPct,
    battery:b.configuration+' '+b.chemistry,
    effective_capacity_ah:b.effectiveCapacityAh, nameplate_capacity_ah:b.nominalCapacityAh,
    shunt:'1x external shunt '+shunt.ratedCurrentA+'A/'+shunt.ratedVoltageMv+'mV',
    current_method:'1x INA226 pack measurement, JK BMS pack current comparison, R100 onboard installed',
    current_A:'Kanal utama. Discharge positif dan charge negatif. Lihat current_method per sampel.',
    current_headline:m.inaHeadline || cfg.current.inaHeadline,
    sensor_polarity:m.polarity || { ina:cfg.current.polarity.ina, bms:cfg.current.polarity.bms },
    voltage_method:'MQTT memakai enam tegangan sel JK secara langsung. Lihat voltage_source.',
    compensation:m.calibration || cfg.current.r100, temperature_calibration:m.temperatureCalibration, integration:m.integration || cfg.integration,
    analysis:cfg.analysis, min_comparison_a:cfg.current.comparisonMinCurrentA,
    thresholds:cfg.thresholds, expected_firmware:cfg.meta.expectedFirmware,
    firmware:'Lihat firmware_version pada setiap baris jika dikirim perangkat.',
    processing_version:cfg.meta.processingVersion, server:cfg.meta.serverVersion,
    simulated:session.simulated ? 'YES — BUKAN DATA PENGUJIAN' : 'no',
    ...session.headerExtra
  };
  return Object.entries(attrs).map(([key, value]) => {
    const str = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
    return '# ' + key + ' : ' + str.replace(/[\r\n\t]/g, ' ');
  });
}

class CsvWriter {
  constructor(config) {
    this.cfg = config;
    this.n = config.derived.cellCount;
    this.fd = null;
    this.filePath = null;
    this.rows = 0;
  }

  _columns() {
    const n = this.n;
    const range = (p) => Array.from({ length: n }, (_, i) => `${p}${i + 1}`);
    return [
      'timestamp', 'elapsed_s', 'seq',
      ...range('vnode'), ...range('cell_V'), ...range('temp_C'),
      'pack_V', 'current_A', 'current_spread_A', 'power_W',
      'ah_session', 'wh_session', 'ah_arduino', 'soc_pct',
      'temp_min', 'temp_max', 'temp_avg', 'dv_cell',
      'bms_online', 'bms_soc', 'bms_current_A', 'bms_max_dev_V',
      'ov', 'uv', 'oc', 'ot', 'bms_trip', 'status',
      'valid_node', 'valid_temp', 'valid_current',
      ...Object.keys(measurements({}, {}, n)), 'alarm_bits', 'raw_mqtt_json'
    ];
  }

  open(session) {
    if (this.fd !== null) throw new Error('CSV sesi sebelumnya masih terbuka');
    if (!/^[A-Za-z0-9._-]+\.csv$/.test(session.fileName)) throw new Error('Nama CSV sesi tidak valid');
    const dir = path.resolve(process.cwd(), this.cfg.logging.logDir);
    fs.mkdirSync(dir, { recursive: true });

    const cols = this._columns();
    const header = [
      '# ' + this.cfg.meta.projectName,
      '# ' + this.cfg.meta.student + ' / ' + this.cfg.meta.nrp + ' — ' + this.cfg.meta.department,
      ...metadataLines(session, this.cfg), '# columns : ' + cols.length, cols.join(',')
    ].join('\n');

    // Jangan menambah baris pada sesi lama, termasuk sisa percobaan start
    // yang gagal. 'wx' juga menangani dua proses yang memilih nama sama.
    const stem = session.fileName.slice(0, -4);
    for (let suffix = 1; ; suffix++) {
      const name = suffix === 1 ? stem : `${stem}_${suffix}`;
      if (fs.existsSync(path.resolve(this.cfg.logging.eventDir, `${name}_events.csv`)) ||
          fs.existsSync(path.resolve(this.cfg.logging.validationDir, `${name}_validation.csv`))) continue;
      const file = path.join(dir, `${name}.csv`);
      try {
        this.fd = fs.openSync(file, 'wx');
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
      try {
        this.filePath = file;
        this.rows = 0;
        session.fileName = path.basename(file);
        fs.writeFileSync(this.fd, header + '\n');
      } catch (err) {
        this.cancelStart();
        throw err;
      }
      break;
    }
    log.info('csv', `menulis ke ${session.fileName}`);
    return this.filePath;
  }

  /**
   * @param {string|null} [raw]  payload asli; null bila sumbernya tidak menyimpannya
   * @returns {Array} nilai satu baris menurut urutan kolom
   */
  write(d, status, elapsedSec, raw = d.rawPayload) {
    if (this.fd === null) throw new Error('CSV sesi belum dibuka');

    const { cells, pack:p, temp:t, bms, validMask:mask } = d;
    const alarm = key => {
      const param = status.parameters?.[key];
      return param?.hasData === false || param?.state == null ? null : bit(param.state === 'ALARM');
    };
    const row = [
      new Date(d.tServerMs).toISOString(), elapsedSec, d.seq,
      ...cells.map(c => c.nodeVoltage), ...cells.map(c => c.voltage), ...cells.map(c => c.temperature),
      p.voltage, p.current, p.currentSpread, p.power, p.ahSession, p.whSession, p.ahArduino, p.socIndicative,
      t.min, t.max, t.avg, d.voltage.delta,
      bit(bms.online), bms.soc, bms.current, bms.maxDeviationV,
      ...['ov','uv','oc','ot'].map(alarm), bit(status.bmsTripped), status.overall,
      mask.node, mask.temp, mask.current,
      ...Object.values(measurements(d, status, this.n)), d.alarmBits, raw
    ];
    fs.writeFileSync(this.fd, canonicalRow(row) + '\n');
    this.rows++;
    return row;
  }

  writeEvents(session, events) {
    const dir = path.resolve(process.cwd(), this.cfg.logging.eventDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, path.basename(session.fileName, '.csv') + '_events.csv');

    const lines = [EVENT_COLUMNS.join(',')];
    for (const e of events) {
      lines.push(canonicalRow([
        e.id, e.tStart, e.tEnd || '', e.type, e.source, e.parameter,
        e.target || '', e.actual === null ? '' : e.actual, e.unit, e.threshold,
        bit(e.currentFlowing), bit(e.acknowledged), e.note,
        e.category, e.severity, bit(e.uncertain), e.endNote
      ]));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', { flag: 'wx' });
    return file;
  }

  writeValidations(session, records) {
    if (!records.length) return null;
    const dir = path.resolve(process.cwd(), this.cfg.logging.validationDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, path.basename(session.fileName, '.csv') + '_validation.csv');

    const lines = [VALIDATION_COLUMNS.join(',')];
    for (const r of records) {
      lines.push(canonicalRow([
        r.timestamp, r.vIna, r.vRef, r.vErrorPct, r.iIna, r.iRef, r.iErrorPct, r.note,
        r.iEst, r.iEstErrorPct, r.iBms, r.iBmsErrorPct, r.vBms, r.vBmsErrorPct,
        r.iInaStd, r.iEstStd, r.iBmsStd, r.samples, r.windowS, bit(r.stable), r.calibrationVersion
      ]));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', { flag: 'wx' });
    return file;
  }

  // Kesalahan I/O diteruskan ke pengelola sesi sebelum sesi dinyatakan selesai.
  close() {
    if (this.fd === null) return null;
    const fd = this.fd;
    this.fd = null;
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return this.filePath;
  }

  cancelStart() {
    // Berkas parsial dipertahankan untuk audit.
    return this.close();
  }

  whenFlushed() {
    return Promise.resolve();
  }
}

module.exports = { CsvWriter, EVENT_COLUMNS, VALIDATION_COLUMNS };
