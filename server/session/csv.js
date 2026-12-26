'use strict';

/**
 * Penulis CSV sesi.
 *
 * Header metadata ditulis sebagai baris berawalan '#', sehingga tetap
 * terbaca oleh Excel, Origin, maupun pandas dengan comment='#'.
 * Tanpa metadata ini, 45 file hasil pengujian (5 jarak x 3 C-rate x 3
 * pengulangan) tidak akan bisa dibedakan lagi setelah beberapa minggu.
 *
 * Kolom vnode1..6 sengaja dipertahankan berdampingan dengan cell1..6.
 * Bila di kemudian hari ditemukan offset kalibrasi yang lebih baik,
 * seluruh file lama dapat dihitung ulang tanpa mengulang pengujian.
 */

const fs = require('fs');
const path = require('path');
const log = require('../util/logger');

function fmt(v, dec) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  return v.toFixed(dec);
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
      'valid_node', 'valid_temp', 'valid_current'
    ];
  }

  open(session) {
    if (this.fd !== null) throw new Error('CSV sesi sebelumnya masih terbuka');
    if (!/^[A-Za-z0-9._-]+\.csv$/.test(session.fileName)) throw new Error('Nama CSV sesi tidak valid');
    const dir = path.resolve(process.cwd(), this.cfg.logging.logDir);
    fs.mkdirSync(dir, { recursive: true });

    const m = session.metadata;
    const cal = this.cfg.calibration;
    const th = this.cfg.thresholds;
    const cols = this._columns();

    const header = [
      `# ${this.cfg.meta.projectName}`,
      `# ${this.cfg.meta.student} / ${this.cfg.meta.nrp} — ${this.cfg.meta.department}`,
      '#',
      `# session_id       : ${session.id}`,
      `# started_at       : ${session.startedAt}`,
      `# c_rate           : ${m.cRate}`,
      `# current_setpoint : ${m.currentSetpoint} A`,
      `# cell_spacing_mm  : ${m.cellSpacingMm}`,
      `# working_fluid    : ${m.workingFluid}`,
      `# repetition       : ${m.repetition} of ${this.cfg.testPlan.repetitions}`,
      `# target_duration  : ${m.targetDurationMin} min`,
      `# operator         : ${m.operator || '-'}`,
      `# notes            : ${(m.notes || '-').replace(/\r?\n/g, ' ')}`,
      '#',
      `# battery          : ${this.cfg.battery.configuration} ` +
        `${this.cfg.battery.chemistry} ${this.cfg.battery.capacityAh} Ah`,
      '# shunt            : 6x 100A/75mV terpasang seri (redundan)',
      '# current_method   : median dari 6 kanal INA226',
      '# voltage_method   : pengurangan tegangan simpul, terkalibrasi',
      `# calib_offset_V   : [${cal.nodeOffsetV.join(',')}]`,
      `# calib_offset_A   : [${cal.currentOffsetA.join(',')}]`,
      `# uncertainty_dv_V : ${this.cfg.derived.deltaVUncertainty.toFixed(4)}`,
      `# thresholds       : OV=${th.cellOverVoltage} UV=${th.cellUnderVoltage} ` +
        `OC=${th.overCurrent} OT=${th.overTemperature}`,
      `# firmware         : ${this.cfg.meta.expectedFirmware}  ` +
        `server: ${this.cfg.meta.serverVersion}`,
      `# simulated        : ${session.simulated ? 'YES — BUKAN DATA PENGUJIAN' : 'no'}`,
      `# columns          : ${cols.length}`,
      cols.join(',')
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

  write(d, status, elapsedSec) {
    if (this.fd === null) throw new Error('CSV sesi belum dibuka');

    const cells = d.cells;
    const row = [
      new Date(d.tServerMs).toISOString(),
      elapsedSec.toFixed(1),
      d.seq,
      ...cells.map((c) => fmt(c.nodeVoltage, 4)),
      ...cells.map((c) => fmt(c.voltage, 4)),
      ...cells.map((c) => fmt(c.temperature, 2)),
      fmt(d.pack.voltage, 4),
      fmt(d.pack.current, 3),
      fmt(d.pack.currentSpread, 3),
      fmt(d.pack.power, 2),
      fmt(d.pack.ahSession, 4),
      fmt(d.pack.whSession, 3),
      fmt(d.pack.ahArduino, 4),
      fmt(d.pack.socIndicative, 2),
      fmt(d.temp.min, 2),
      fmt(d.temp.max, 2),
      fmt(d.temp.avg, 2),
      fmt(d.voltage.delta, 4),
      d.bms.online ? 1 : 0,
      d.bms.soc === null ? '' : d.bms.soc,
      fmt(d.bms.current, 2),
      fmt(d.bms.maxDeviationV, 4),
      status.parameters.ov.state === 'ALARM' ? 1 : 0,
      status.parameters.uv.state === 'ALARM' ? 1 : 0,
      status.parameters.oc.state === 'ALARM' ? 1 : 0,
      status.parameters.ot.state === 'ALARM' ? 1 : 0,
      status.bmsTripped ? 1 : 0,
      status.overall,
      d.validMask.node,
      d.validMask.temp,
      d.validMask.current
    ];

    fs.writeFileSync(this.fd, row.join(',') + '\n');
    this.rows++;
  }

  writeEvents(session, events) {
    const dir = path.resolve(process.cwd(), this.cfg.logging.eventDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, path.basename(session.fileName, '.csv') + '_events.csv');

    const lines = [
      'id,t_start,t_end,type,source,parameter,target,actual,unit,threshold,' +
      'current_flowing,acknowledged,note'
    ];
    for (const e of events) {
      lines.push([
        e.id, e.tStart, e.tEnd || '', e.type, e.source, e.parameter,
        e.target || '', e.actual === null ? '' : e.actual, e.unit, e.threshold,
        e.currentFlowing ? 1 : 0, e.acknowledged ? 1 : 0,
        `"${(e.note || '').replace(/"/g, "'")}"`
      ].join(','));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', { flag: 'wx' });
    return file;
  }

  writeValidations(session, records) {
    if (!records.length) return null;
    const dir = path.resolve(process.cwd(), this.cfg.logging.validationDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, path.basename(session.fileName, '.csv') + '_validation.csv');

    const lines = ['timestamp,v_ina226,v_reference,v_error_pct,' +
                   'i_ina226,i_reference,i_error_pct,note'];
    for (const r of records) {
      lines.push([
        r.timestamp,
        fmt(r.vIna, 4), fmt(r.vRef, 4), fmt(r.vErrorPct, 3),
        fmt(r.iIna, 3), fmt(r.iRef, 3), fmt(r.iErrorPct, 3),
        `"${(r.note || '').replace(/"/g, "'")}"`
      ].join(','));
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

module.exports = { CsvWriter };
