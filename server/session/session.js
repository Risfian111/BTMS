'use strict';

/**
 * Siklus hidup sesi uji.
 *
 * Setiap hasil akuisisi yang telah diterima pipeline dicatat satu kali.
 * Indeks diterbitkan secara atomik setelah penutupan berkas tiap sesi.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { CsvWriter } = require('./csv');
const { SessionSummary } = require('./summary');
const log = require('../util/logger');

function pad(n, w) { return String(n).padStart(w, '0'); }

function timestampSlug(d) {
  // WIB (UTC+7), terlepas dari zona waktu komputer akuisisi.
  const wib = new Date(d.getTime() + 7 * 3600000).toISOString();
  return wib.slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
}

class SessionManager {
  constructor(config) {
    this.cfg = config;
    this.csv = new CsvWriter(config);
    this.summary = new SessionSummary(config);
    this.active = null;
    this.lastSummary = null;
    this.validations = [];
    this.indexPath = path.resolve(process.cwd(), config.logging.sessionIndex);
  }

  _validateMetadata(m) {
    const plan = this.cfg.testPlan;
    const errors = [];

    const rates = plan.legacyCRates ?? plan.cRates;
    const rate = rates.find((r) => r.label === m.cRate);
    if (!rate) errors.push(`cRate harus salah satu dari ${rates.map((r) => r.label).join(', ')}`);
    if (!plan.cellSpacingMm.includes(Number(m.cellSpacingMm)))
      errors.push(`cellSpacingMm harus salah satu dari ${plan.cellSpacingMm.join(', ')}`);
    const fluids = plan.workingFluids.map((f) => f.label ?? f);
    if (!fluids.includes(m.workingFluid))
      errors.push(`workingFluid harus salah satu dari ${fluids.join(', ')}`);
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

  _nextId(nextNumber = 1) {
    const { idPrefix = 'S', idDigits = 2 } = this.cfg.session ?? {};
    if (!/^[A-Za-z]+$/.test(idPrefix)) throw new Error('Awalan ID sesi tidak valid');
    const pattern = new RegExp(`^${idPrefix}(\\d+)(?:_|$)`, 'i');
    let n = nextNumber;
    function reserve(name) {
      const m = pattern.exec(name);
      if (m) n = Math.max(n, Number(m[1]) + 1);
    }
    for (const s of this.listSessions()) reserve(s.id);
    // CSV yatim dapat tertinggal akibat putus listrik sebelum indeks disimpan.
    const dir = path.resolve(this.cfg.logging.logDir);
    if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) reserve(name);
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('Nomor sesi tidak valid');
    return `${idPrefix}${pad(n, idDigits)}`;
  }

  start(metadata, options = {}) {
    if (this.active) {
      const err = new Error('Sesi lain masih berjalan');
      err.code = 'SESSION_ACTIVE';
      throw err;
    }

    const rate = this._validateMetadata(metadata ?? {});
    const now = new Date();
    const id = this._nextId(options.nextNumber);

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

    const candidate = {
      id,
      startedAt: now.toISOString(),
      startedMs: now.getTime(),
      stoppedAt: null,
      metadata: meta,
      fileName,
      simulated: Boolean(options.simulated),
      loadRequested: false,
      loadTransitions: [],
      initialLink: { ...options.linkStatus },
      points: 0
    };

    let filePath;
    try {
      filePath = this.csv.open(candidate);
    } catch (err) {
      this.cancelStart();
      throw err;
    }
    this.active = candidate;
    this.summary.reset();
    this.validations = [];

    log.info('session', `mulai ${id} — ${meta.cRate}, ${meta.cellSpacingMm} mm, ` +
                        `${meta.workingFluid}, pengulangan ${meta.repetition}`);
    if (this.active.simulated)
      log.warn('session', 'SESI DALAM MODE SIMULASI — bukan data pengujian');

    return { ...this.active, filePath };
  }

  /** Hanya sebelum start diumumkan. Jangan hapus berkas yang sudah ada. */
  cancelStart() {
    this.active = null;
    this.csv.cancelStart();
  }

  /** Tidak ada pembatasan frekuensi tambahan di jalur perekaman CSV. */
  record(d, status) {
    if (!this.active) return;

    this.summary.update(d, status);

    const elapsedSec = (d.tServerMs - this.active.startedMs) / 1000;
    this.active.points++;
    try {
      this.csv.write(d, status, elapsedSec);
    } catch (err) {
      this.active.csvFailures = (this.active.csvFailures ?? 0) + 1;
      throw err;
    }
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
      iErrorPct: (record.iIna != null && Number.isFinite(record.iRef) && record.iRef !== 0 &&
        Math.abs(record.iRef) >= (this.cfg.analysis?.mapeMinReferenceA ?? 0))
        ? ((record.iIna - record.iRef) / record.iRef) * 100 : null,
      note: record.note || null
    };
    this.validations.push(entry);
    this.summary.addValidation(entry);
    return entry;
  }

  stop(events = [], linkStatus, { reason = 'MANUAL', energy } = {}) {
    if (!this.active) {
      const err = new Error('Tidak ada sesi aktif');
      err.code = 'NO_SESSION';
      throw err;
    }

    const session = this.active;
    session.stoppedAt = new Date().toISOString();
    this.active = null;
    const link = { ...linkStatus };
    for (const key of ['lostPackets', 'checksumErrors', 'malformed', 'duplicates', 'invalidFrames']) {
      const initial = session.initialLink[key];
      if (Number.isFinite(initial) && link[key] >= initial) link[key] -= initial;
    }

    // Kegagalan satu media penyimpanan tidak boleh membatalkan keluaran lainnya.
    const storageErrors = session.csvFailures ? ['data'] : [];
    const persist = (kind, fn) => {
      try { return fn(); }
      catch (err) {
        if (!storageErrors.includes(kind)) storageErrors.push(kind);
        log.error('session', `Gagal menyimpan ${kind} sesi ${session.id} (${err.code || 'IO'})`);
        return null;
      }
    };
    const csvPath = persist('data', () => this.csv.close());
    const eventPath = persist('events', () => this.csv.writeEvents(session, events));
    const validationPath = persist('validation', () => this.csv.writeValidations(session, this.validations));
    const summary = this.summary.build(session, events, link, energy);
    summary.stopReason = reason;
    summary.loadTransitions = session.loadTransitions;
    if (energy) summary.integration = energy;
    summary.storageErrors = storageErrors;
    summary.files = {
      data: csvPath ? path.basename(csvPath) : session.fileName,
      events: eventPath ? path.basename(eventPath) : null,
      validation: validationPath ? path.basename(validationPath) : null
    };
    persist('index', () => this._appendIndex(summary));
    this.lastSummary = summary;

    log.info('session', `selesai ${session.id} — ${summary.durationSec} s, ` +
                        `${summary.samples.received} titik, ` +
                        `loss ${summary.samples.lossPct}%`);

    return summary;
  }

  _appendIndex(summary) {
    const list = this.listSessions();
    if (list.some((s) => s.id === summary.sessionId)) throw new Error('ID sesi sudah digunakan');
    list.push({
      id: summary.sessionId,
      startedAt: summary.startedAt,
      stoppedAt: summary.stoppedAt,
      durationSec: summary.durationSec,
      simulated: summary.simulated,
      metadata: summary.metadata,
      files: summary.files,
      ah: summary.energy.ah,
      wh: summary.energy.wh,
      stopReason: summary.stopReason,
      storageErrors: summary.storageErrors,
      eventCount: summary.eventCount
    });
    fs.mkdirSync(path.dirname(this.indexPath), { recursive: true });
    const tempPath = `${this.indexPath}.${randomUUID()}.tmp`;
    const fd = fs.openSync(tempPath, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(list, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, this.indexPath);
  }

  whenFlushed() {
    return this.csv.whenFlushed();
  }

  listSessions() {
    try {
      const list = JSON.parse(fs.readFileSync(this.indexPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(list) || list.some((s) => !s || typeof s.id !== 'string')) {
        throw new Error('Format indeks tidak valid');
      }
      return list;
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      const error = new Error('Indeks sesi tidak dapat dibaca. Periksa izin dan pulihkan dari cadangan.');
      error.code = 'SESSION_INDEX_ERROR';
      throw error;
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
      loadRequested: this.active.loadRequested,
      csvFailures: this.active.csvFailures || 0,
      elapsedSec: Math.round(elapsed),
      targetSec: Number.isFinite(this.active.metadata.targetDurationMin) ? this.active.metadata.targetDurationMin * 60 : null,
      points: this.active.points,
      validationCount: this.validations.length
    };
  }
}

module.exports = { SessionManager };
