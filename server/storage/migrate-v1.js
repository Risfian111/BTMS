'use strict';

/**
 * Migrasi database versi 1 -> versi 2.
 *
 * Versi 1 menyimpan tiap sampel sebagai dua kolom JSON (raw_json dan
 * telemetry_json). Migrasi ini:
 *   1. menggabungkan WAL dan mengganti nama file lama menjadi
 *      <nama>.v1-backup.sqlite (data lama TIDAK dihapus),
 *   2. membangun file baru dengan skema v2 di <nama>.migrating,
 *   3. menyalin seluruh sampel, sesi, dan event dengan pemetaan yang sama
 *      dengan penulisan runtime,
 *   4. mengganti nama file baru ke nama aslinya.
 * Jika gagal di tengah jalan, file baru dibuang dan file lama dikembalikan.
 */

const fs = require('fs');
const Database = require('better-sqlite3');
const log = require('../util/logger');

function needsMigration(file) {
  if (!fs.existsSync(file)) return false;
  const db = new Database(file, { fileMustExist: true });
  try {
    if (db.pragma('user_version', { simple: true }) >= 2) return false;
    const cols = db.prepare("SELECT name FROM pragma_table_info('telemetry_samples')").pluck().all();
    return cols.includes('telemetry_json');
  } finally {
    db.close();
  }
}

function freePath(base) {
  if (!fs.existsSync(base)) return base;
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return base.replace(/\.sqlite$/, `-${stamp}.sqlite`);
}

function removeSidecars(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { fs.unlinkSync(file + suffix); } catch { /* tidak ada */ }
  }
}

/** raw_json lama kadang berisi string JSON yang di-stringify ulang; buka satu lapis. */
function unwrapRaw(text) {
  if (text == null) return null;
  try {
    const v = JSON.parse(text);
    return typeof v === 'string' ? v : text;
  } catch {
    return text;
  }
}

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

/**
 * @param {string} file  path database
 * @param {{createSchema:(db)=>void, insertSample:(db)=>Function}} hooks
 * @returns {string} path cadangan database lama
 */
function migrateV1(file, { createSchema, insertSample }) {
  const started = Date.now();
  log.warn('database', 'database versi lama terdeteksi, memigrasikan ke skema v2 (sekali saja)...');

  // 1) Gabungkan WAL ke file utama lalu jadikan cadangan.
  {
    const old = new Database(file);
    old.pragma('wal_checkpoint(TRUNCATE)');
    old.pragma('journal_mode = DELETE');
    old.close();
  }
  removeSidecars(file);
  const backup = freePath(file.replace(/\.sqlite$/, '') + '.v1-backup.sqlite');
  fs.renameSync(file, backup);

  const tmp = file + '.' + require('node:crypto').randomUUID() + '.migrating';

  let fresh;
  let old;
  try {
    old = new Database(backup, { readonly: true });
    fresh = new Database(tmp);
    fresh.pragma('journal_mode = OFF');
    fresh.pragma('synchronous = OFF');
    fresh.pragma('foreign_keys = ON');
    createSchema(fresh);

    const write = insertSample(fresh);
    const ensureSession = fresh.prepare(`
      INSERT OR IGNORE INTO test_sessions (session_id, started_at, simulated) VALUES (?, ?, ?)
    `);

    // 2) Sesi lama (bila ada) dengan metadata JSON -> kolom.
    const oldSessions = old.prepare('SELECT * FROM test_sessions').all();
    const insertSession = fresh.prepare(`
      INSERT OR REPLACE INTO test_sessions (
        session_id, started_at, stopped_at, simulated, c_rate, current_setpoint_a, target_duration_min,
        cell_spacing_mm, working_fluid, repetition, operator, notes, summary_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    fresh.transaction(() => {
      for (const s of oldSessions) {
        const m = parse(s.metadata_json) || {};
        insertSession.run(s.session_id, Date.parse(s.started_at) || 0, s.stopped_at ? Date.parse(s.stopped_at) : null,
          s.simulated ? 1 : 0, m.cRate ?? null, m.currentSetpoint ?? null, m.targetDurationMin ?? null,
          m.cellSpacingMm == null ? null : Number(m.cellSpacingMm), m.workingFluid ?? null,
          m.repetition == null ? null : Number(m.repetition), m.operator ?? null, m.notes ?? null, s.summary_json ?? null);
      }
    })();
    const knownSessions = new Set(oldSessions.map((s) => s.session_id));

    // 3) Sampel, dalam batch supaya cepat dan hemat memori.
    const total = old.prepare('SELECT COUNT(*) FROM telemetry_samples').pluck().get();
    const rows = old.prepare(`
      SELECT id, received_at, device_id, sequence, uptime_ms, session_id, raw_json, telemetry_json
      FROM telemetry_samples ORDER BY id
    `);
    const BATCH = 5000;
    let batch = [];
    let done = 0;
    let skipped = 0;
    const flush = fresh.transaction((items) => {
      for (const r of items) {
        const t = parse(r.telemetry_json);
        if (!t) throw new Error('Telemetri lama rusak, migrasi dibatalkan pada sampel ' + r.id);
        t.deviceId = t.deviceId ?? r.device_id ?? null;
        t.tServerMs = t.tServerMs ?? Date.parse(r.received_at);
        t.seq = t.seq ?? r.sequence;
        t.tArduino = t.tArduino ?? r.uptime_ms;
        if (r.session_id && !knownSessions.has(r.session_id)) {
          ensureSession.run(r.session_id, t.tServerMs, t.source === 'simulator' ? 1 : 0);
          knownSessions.add(r.session_id);
        }
        write({ sampleId: r.id, telemetry: t, sessionId: r.session_id, raw: unwrapRaw(r.raw_json) });
      }
    });
    for (const r of rows.iterate()) {
      batch.push(r);
      if (batch.length >= BATCH) {
        flush(batch);
        done += batch.length;
        batch = [];
        if (done % 50000 === 0) log.info('database', `migrasi ${done.toLocaleString('id-ID')} / ${total.toLocaleString('id-ID')} sampel`);
      }
    }
    if (batch.length) { flush(batch); done += batch.length; }

    // 4) Event proteksi lama (bila ada).
    const insertEvent = fresh.prepare(`
      INSERT OR IGNORE INTO protection_events (
        event_id, session_id, type, parameter, detected_by, target, actual, threshold, unit,
        current_flowing, started_at, ended_at, acknowledged, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    fresh.transaction(() => {
      for (const e of old.prepare('SELECT session_id, event_json FROM protection_events').all()) {
        const ev = parse(e.event_json);
        if (!ev?.id || !ev.tStart) throw new Error('Event lama rusak, migrasi dibatalkan');
        if (!knownSessions.has(e.session_id)) {
          ensureSession.run(e.session_id, Date.parse(ev.tStart), 0);
          knownSessions.add(e.session_id);
        }
        insertEvent.run(ev.id, e.session_id, ev.type === 'BMS_TRIP' ? 'BMS_TRIP' : 'ALARM', ev.parameter ?? 'unknown',
          ev.source ?? null, ev.target ?? null, Number.isFinite(ev.actual) ? ev.actual : null,
          Number.isFinite(ev.threshold) ? ev.threshold : null, ev.unit ?? null,
          ev.currentFlowing == null ? null : (ev.currentFlowing ? 1 : 0),
          Date.parse(ev.tStart), ev.tEnd ? Date.parse(ev.tEnd) : null, ev.acknowledged ? 1 : 0, ev.note ?? null);
      }
    })();

    fresh.pragma('journal_mode = DELETE');
    fresh.exec('ANALYZE');
    fresh.close();
    old.close();
    fs.renameSync(tmp, file);

    const mb = (p) => (fs.statSync(p).size / 1048576).toFixed(1);
    log.info('database', `migrasi selesai: ${done.toLocaleString('id-ID')} sampel` +
      `${skipped ? ` (${skipped} rusak dilewati)` : ''} dalam ${((Date.now() - started) / 1000).toFixed(1)} dtk`);
    log.info('database', `ukuran ${mb(backup)} MB -> ${mb(file)} MB; cadangan lama: ${backup}`);
    return backup;
  } catch (err) {
    // Kembalikan keadaan semula.
    try { fresh?.close(); } catch { /* sudah tertutup */ }
    try { old?.close(); } catch { /* sudah tertutup */ }
    try { fs.unlinkSync(tmp); } catch { /* tidak ada */ }
    if (!fs.existsSync(file)) fs.renameSync(backup, file);
    log.error('database', `migrasi gagal, database lama dikembalikan: ${err.message}`);
    throw err;
  }
}

module.exports = { needsMigration, migrateV1 };
