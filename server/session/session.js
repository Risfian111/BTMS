'use strict';

/**
 * Siklus hidup sesi uji.
 *
 * Satu sesi = satu kali pengujian discharge pada satu kombinasi
 * (C-rate, jarak antar sel, fluida kerja, pengulangan).
 *
 * Metadata WAJIB diisi sebelum logging dimulai. Ini disengaja: rencana
 * pengujian mencakup 5 jarak x 3 C-rate x 3 pengulangan, dan file tanpa
 * identitas akan mustahil ditelusuri saat penyusunan Bab IV.
 */

const fs = require('fs');
const path = require('path');
const { CsvWriter } = require('./csv');
const { SessionSummary } = require('./summary');
const log = require('../util/logger');

function pad(n, w) { return String(n).padStart(w, '0'); }

function timestampSlug(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}` +
         `_${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}`;
}

class SessionManager {
  constructor(config) {
    this.cfg = config;
    this.csv = new CsvWriter(config);
    this.summary = new SessionSummary(config);
    this.active = null;
    this.lastSummary = null;
    this.validations = [];
    this.lastWriteMs = 0;
    this.indexPath = path.resolve(process.cwd(), config.logging.sessionIndex);
  }

  _validateMetadata(m) {
    const plan = this.cfg.testPlan;
    const errors = [];

    const rate = plan.cRates.find((r) => r.label === m.cRate);
    if (!rate) errors.push(`cRate harus salah satu dari ${plan.cRates.map((r) => r.label).join(', ')}`);
    if (!plan.cellSpacingMm.includes(Number(m.cellSpacingMm)))
      errors.push(`cellSpacingMm harus salah satu dari ${plan.cellSpacingMm.join(', ')}`);
    if (!plan.workingFluids.includes(m.workingFluid))
      errors.push(`workingFluid harus salah satu dari ${plan.workingFluids.join(', ')}`);
    const rep = Number(m.repetition);
    if (!Number.isInteger(rep) || rep < 1 || rep > plan.repetitions)
      errors.push(`repetition harus 1..${plan.repetitions}`);

    if (errors.length) {
      const err = new Error(errors.join('; '));
      err.code = 'INVALID_METADATA';
      throw err;
    }
    return rate;
  }

  _nextId() {
    const list = this.listSessions();
    return `S${pad(list.length + 1, 2)}`;
  }

  start(metadata, options = {}) {
    if (this.active) {
      const err = new Error('Sesi lain masih berjalan');
      err.code = 'SESSION_ACTIVE';
      throw err;
    }

    const rate = this._validateMetadata(metadata);
    const now = new Date();
    const id = this._nextId();

    const meta = {
      cRate: metadata.cRate,
      currentSetpoint: rate.current,
      targetDurationMin: rate.durationMin,
      cellSpacingMm: Number(metadata.cellSpacingMm),
      workingFluid: metadata.workingFluid,
      repetition: Number(metadata.repetition),
      operator: metadata.operator || null,
      notes: metadata.notes || null
    };

    const fileName =
      `${id}_${meta.cRate}_${meta.cellSpacingMm}mm_` +
      `${meta.workingFluid.slice(0, 3).toUpperCase()}_R${meta.repetition}_` +
      `${timestampSlug(now)}.csv`;

    this.active = {
      id,
      startedAt: now.toISOString(),
      startedMs: now.getTime(),
      stoppedAt: null,
      metadata: meta,
      fileName,
      simulated: Boolean(options.simulated),
      points: 0
    };

    this.summary.reset();
    this.validations = [];
    this.lastWriteMs = 0;
    const filePath = this.csv.open(this.active);

    log.info('session', `mulai ${id} — ${meta.cRate}, ${meta.cellSpacingMm} mm, ` +
                        `${meta.workingFluid}, pengulangan ${meta.repetition}`);
    if (this.active.simulated)
      log.warn('session', 'SESI DALAM MODE SIMULASI — bukan data pengujian');

    return { ...this.active, filePath };
  }

  /** Dipanggil tiap sampel. Penulisan dibatasi oleh logging.intervalMs. */
  record(d, status) {
    if (!this.active) return;

    this.summary.update(d, status);

    const now = d.tServerMs;
    if (now - this.lastWriteMs < this.cfg.logging.intervalMs - 50) return;
    this.lastWriteMs = now;

    const elapsedSec = (now - this.active.startedMs) / 1000;
    this.csv.write(d, status, elapsedSec);
    this.active.points++;
  }

  addValidation(record) {
    if (!this.active) {
      const err = new Error('Tidak ada sesi aktif');
      err.code = 'NO_SESSION';
      throw err;
    }
    const entry = {
      timestamp: new Date().toISOString(),
      vIna: record.vIna ?? null,
      vRef: record.vRef ?? null,
      vErrorPct: (record.vIna != null && record.vRef)
        ? ((record.vIna - record.vRef) / record.vRef) * 100 : null,
      iIna: record.iIna ?? null,
      iRef: record.iRef ?? null,
      iErrorPct: (record.iIna != null && record.iRef)
        ? ((record.iIna - record.iRef) / record.iRef) * 100 : null,
      note: record.note || null
    };
    this.validations.push(entry);
    this.summary.addValidation(entry);
    return entry;
  }

  stop(events, linkStatus) {
    if (!this.active) {
      const err = new Error('Tidak ada sesi aktif');
      err.code = 'NO_SESSION';
      throw err;
    }

    this.active.stoppedAt = new Date().toISOString();
    const csvPath = this.csv.close();
    const eventPath = this.csv.writeEvents(this.active, events);
    const validationPath = this.csv.writeValidations(this.active, this.validations);

    const summary = this.summary.build(this.active, events, linkStatus);
    summary.files = {
      data: path.basename(csvPath),
      events: eventPath ? path.basename(eventPath) : null,
      validation: validationPath ? path.basename(validationPath) : null
    };

    this._appendIndex(summary);
    this.lastSummary = summary;

    log.info('session', `selesai ${this.active.id} — ${summary.durationSec} s, ` +
                        `${summary.samples.received} titik, ` +
                        `loss ${summary.samples.lossPct}%`);

    this.active = null;
    return summary;
  }

  _appendIndex(summary) {
    let list = this.listSessions();
    list.push({
      id: summary.sessionId,
      startedAt: summary.startedAt,
      stoppedAt: summary.stoppedAt,
      durationSec: summary.durationSec,
      simulated: summary.simulated,
      metadata: summary.metadata,
      files: summary.files,
      ah: summary.energy.ah,
      eventCount: summary.eventCount
    });
    fs.mkdirSync(path.dirname(this.indexPath), { recursive: true });
    fs.writeFileSync(this.indexPath, JSON.stringify(list, null, 2));
  }

  whenFlushed() {
    return this.csv.whenFlushed();
  }

  listSessions() {
    try {
      return JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
    } catch (err) {
      return [];
    }
  }

  getState() {
    if (!this.active) {
      return { active: false, lastSummary: this.lastSummary };
    }
    const elapsed = (Date.now() - this.active.startedMs) / 1000;
    return {
      active: true,
      id: this.active.id,
      startedAt: this.active.startedAt,
      metadata: this.active.metadata,
      fileName: this.active.fileName,
      simulated: this.active.simulated,
      elapsedSec: Math.round(elapsed),
      targetSec: this.active.metadata.targetDurationMin * 60,
      points: this.active.points,
      validationCount: this.validations.length
    };
  }
}

module.exports = { SessionManager };
