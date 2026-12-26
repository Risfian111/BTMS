'use strict';

/**
 * Penyimpanan SQLite. Skema dasar ada di schema.sql, tambahannya di
 * migrations/004 dan 005.
 *
 * Setiap sampel dipecah menjadi ringkasan (telemetry_samples), pengukuran
 * tiga kanal arus (measurement_samples), pembacaan per sel (cell_readings),
 * dan payload asli (raw_frames). Sesi dan event ditulis saat terjadi, bukan
 * hanya saat server dimatikan.
 *
 * Database lama dimigrasikan sekali saat dibuka. Cadangan utuh dibuat lebih
 * dulu dan baris lama tidak diubah (lihat docs/DATABASE_MIGRATION.md).
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { needsMigration, migrateV1 } = require('./migrate-v1');
const log = require('../util/logger');

const { FIELDS, CELL_FIELDS, read, write } = require('./measurement-columns');
const { WARNING_CODES, REJECT_DESCRIPTIONS } = require('../ingest/errors');

const SCHEMA_VERSION = 5;
const MIGRATIONS = path.resolve(__dirname, '../../migrations');
/** Ruang tambahan untuk WAL selama skema diubah. */
const MIGRATION_RESERVE_BYTES = 128 * 1048576;
/** Langkah migrasi berurutan. Setiap langkah hanya menambah dan aman diulang. */
const STEPS = [
  { version: 4, up: (db) => db.exec(fs.readFileSync(path.join(MIGRATIONS, '004_research.sql'), 'utf8')) },
  { version: 5, up: (db) => require('../../migrations/005_measurements').up(db) }
];
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
const MEASUREMENT_SELECT = FIELDS.map((f) => `m.${f.column} AS m_${f.column}`).join(', ');
const CALIBRATION_KEYS = ['mode', 'version', 'source', 'status', 'gain', 'offset_a', 'verified', 'device_mode'];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v) => (Number.isInteger(v) ? v : null);
const bool = (v) => (v === true ? 1 : v === false ? 0 : null);
const toMs = (v) => {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};
const toIso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const SOURCES = new Set(['mqtt', 'serial', 'simulator']);

/** Nama perangkat yang selalu terisi (kolom device_id wajib). */
function deviceOf(telemetry) {
  if (telemetry.deviceId) return String(telemetry.deviceId);
  if (telemetry.source === 'simulator') return 'simulator';
  return telemetry.source ? `${telemetry.source}-unknown` : 'unknown';
}

/** Telemetri hasil pipeline -> nilai kolom telemetry_samples. */
function sampleColumns(t, status) {
  const pack = t.pack || {};
  const v = t.voltage || {};
  const temp = t.temp || {};
  return {
    ts_ms: toMs(t.tServerMs) ?? Date.now(),
    seq: int(t.seq),
    uptime_ms: int(t.tArduino),
    pack_voltage: num(pack.voltage),
    pack_current: num(pack.current),
    pack_power: num(pack.power),
    current_spread: num(pack.currentSpread),
    soc_pct: num(pack.socIndicative),
    ah_session: num(pack.ahSession),
    wh_session: num(pack.whSession),
    cell_v_min: num(v.min),
    cell_v_min_idx: int(v.minCell),
    cell_v_max: num(v.max),
    cell_v_max_idx: int(v.maxCell),
    cell_v_delta: num(v.delta),
    temp_min: num(temp.min),
    temp_min_idx: int(temp.minSensor),
    temp_max: num(temp.max),
    temp_max_idx: int(temp.maxSensor),
    temp_avg: num(temp.avg),
    status: status?.overall ?? t.status?.overall ?? null,
    bms_tripped: (status?.bmsTripped ?? t.status?.bmsTripped) ? 1 : 0,
    alarm_bits: int(t.alarmBits),
    valid: pack.valid === false ? 0 : 1,
    current_method: t.current?.method ?? null
  };
}

/** Nama cadangan yang mudah dikenali, mis. btms.v2-backup-20261226T140501.sqlite. */
function backupName(file, version) {
  const stem = file.replace(/\.sqlite$/i, '');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  for (let n = 1; ; n++) {
    const name = `${stem}.v${version}-backup-${stamp}${n > 1 ? '-' + n : ''}.sqlite`;
    if (!fs.existsSync(name)) return name;
  }
}

/** Ruang kosong pada disk yang memuat berkas, atau null bila tidak dapat dibaca. */
function freeBytes(file) {
  try {
    const { bavail, bsize } = fs.statfsSync(path.dirname(file));
    return bavail * bsize;
  } catch { return null; }
}

/** Teks frame mentah. Buffer MQTT -> utf8; frame serial -> apa adanya. */
function rawText(raw) {
  if (raw == null) return null;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

class TelemetryDatabase {
  constructor(filePath, { storeRawFrames = true } = {}) {
    this.filePath = path.resolve(process.cwd(), filePath);
    this.storeRawFrames = storeRawFrames;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });

    if (needsMigration(this.filePath)) {
      this.backupPath = migrateV1(this.filePath, {
        createSchema: (db) => this._createSchema(db),
        insertSample: (db) => this._sampleWriter(db)
      });
    }

    this.db = new Database(this.filePath);
    try {
      this._createSchema(this.db);
    } catch (err) {
      this.db.close();
      throw err;
    }
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this._prepare();
    this.knownSessions = new Set(this.db.prepare('SELECT session_id FROM test_sessions').pluck().all());
    // Format snapshot JSON hanya dipakai versi pengembangan sebelum skema v5.
    this.hasSnapshots = Boolean(this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_samples'").get());
  }

  _createSchema(db) {
    const version = db.pragma('user_version', { simple:true });
    if (version > SCHEMA_VERSION) throw new Error('Skema lebih baru, migrasi dibatalkan');
    if (version === SCHEMA_VERSION) return;
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telemetry_samples'").get();
    if (exists) this.backupPath = this._backup(db, version);
    db.transaction(() => {
      if (!exists) db.exec(SCHEMA_SQL);
      for (const step of STEPS) if (step.version > version) step.up(db);
      if (db.pragma('foreign_key_check').length) throw new Error('Relasi database tidak konsisten');
      db.pragma('user_version = ' + SCHEMA_VERSION);
    }).immediate();
    if (exists) log.info('database', `skema v${version} -> v${SCHEMA_VERSION}, cadangan: ${this.backupPath}`);
  }

  /** Salinan utuh sebelum skema berubah. VACUUM INTO mencakup isi WAL yang sudah commit. */
  _backup(db, version) {
    const count = (d) => d.prepare('SELECT COUNT(*) FROM telemetry_samples').pluck().get();
    const dest = backupName(this.filePath, version);
    const size = db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true });
    const free = freeBytes(this.filePath);
    const mb = (bytes) => Math.ceil(bytes / 1048576) + ' MB';
    if (free !== null && free < size + MIGRATION_RESERVE_BYTES) {
      throw new Error(`Ruang disk tidak cukup untuk cadangan database (perlu ${mb(size + MIGRATION_RESERVE_BYTES)}, tersedia ${mb(free)}). Migrasi dibatalkan, database tidak berubah.`);
    }
    log.info('database', `skema v${version} terdeteksi, membuat cadangan ${path.basename(dest)} (${mb(size)})`);
    try {
      db.prepare('VACUUM INTO ?').run(dest);
      const copy = new Database(dest, { readonly: true });
      try {
        if (copy.pragma('quick_check', { simple: true }) !== 'ok' || count(copy) !== count(db)) {
          throw new Error('Cadangan gagal diverifikasi, migrasi dibatalkan');
        }
      } finally { copy.close(); }
    } catch (err) {
      // Berkas ini baru dibuat di atas, bukan cadangan lama.
      fs.rmSync(dest, { force: true });
      throw err;
    }
    return dest;
  }

  /** Penulis sampel (dipakai runtime dan migrasi supaya pemetaannya satu). */
  _sampleWriter(db) {
    const upsertDevice = db.prepare(`
      INSERT INTO devices (device_id, source, first_seen, last_seen)
      VALUES (@device_id, @source, @ts, @ts)
      ON CONFLICT (device_id) DO UPDATE SET
        last_seen  = MAX(devices.last_seen, excluded.last_seen),
        first_seen = MIN(devices.first_seen, excluded.first_seen),
        source     = CASE WHEN devices.source = 'unknown' THEN excluded.source ELSE devices.source END
    `);
    const insertSample = db.prepare(`
      INSERT INTO telemetry_samples (
        sample_id, ts_ms, device_id, session_id, seq, uptime_ms,
        pack_voltage, pack_current, pack_power, current_spread, soc_pct, ah_session, wh_session,
        cell_v_min, cell_v_min_idx, cell_v_max, cell_v_max_idx, cell_v_delta,
        temp_min, temp_min_idx, temp_max, temp_max_idx, temp_avg,
        status, bms_tripped, alarm_bits, valid, current_method
      ) VALUES (
        @sample_id, @ts_ms, @device_id, @session_id, @seq, @uptime_ms,
        @pack_voltage, @pack_current, @pack_power, @current_spread, @soc_pct, @ah_session, @wh_session,
        @cell_v_min, @cell_v_min_idx, @cell_v_max, @cell_v_max_idx, @cell_v_delta,
        @temp_min, @temp_min_idx, @temp_max, @temp_max_idx, @temp_avg,
        @status, @bms_tripped, @alarm_bits, @valid, @current_method
      )
    `);
    const extra = CELL_FIELDS.map((f) => f.column);
    const insertCell = db.prepare(`
      INSERT INTO cell_readings (
        sample_id, cell_index, voltage, voltage_valid, temperature, temperature_valid, bms_voltage, ${extra.join(', ')}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ${extra.map(() => '?').join(', ')})
    `);
    const names = ['sample_id', 'calibration_id', 'warnings', ...FIELDS.map((f) => f.column)];
    const insertMeasurement = db.prepare(
      `INSERT INTO measurement_samples (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
    const calibrationId = this._calibrationLookup(db);
    const insertRaw = db.prepare('INSERT INTO raw_frames (sample_id, payload) VALUES (?, ?)');

    return ({ sampleId = null, telemetry, status = null, sessionId = null, raw = null }) => {
      const cols = sampleColumns(telemetry, status);
      const deviceId = deviceOf(telemetry);
      upsertDevice.run({
        device_id: deviceId,
        source: SOURCES.has(telemetry.source) ? telemetry.source : 'unknown',
        ts: cols.ts_ms
      });
      const id = insertSample.run({ ...cols, sample_id: sampleId, device_id: deviceId, session_id: sessionId })
        .lastInsertRowid;
      for (const c of telemetry.cells || []) {
        if (!Number.isInteger(c.index)) continue;
        insertCell.run(id, c.index, num(c.voltage), bool(c.voltageValid), num(c.temperature),
          bool(c.temperatureValid), num(c.bmsVoltage), ...read(c, CELL_FIELDS));
      }
      const text = raw == null ? null : rawText(raw);
      if (text) insertRaw.run(id, text);
      if (telemetry.current) {
        insertMeasurement.run(id, calibrationId(telemetry.current.calibration, cols.ts_ms),
          telemetry.warnings ? telemetry.warnings.map((w) => w.code).join('|') : null,
          ...read(status ? { ...telemetry, status } : telemetry, FIELDS));
      }
      return id;
    };
  }

  /** Model kompensasi disimpan sekali per kombinasi, bukan diulang di setiap sampel. */
  _calibrationLookup(db) {
    const known = new Map();
    const find = db.prepare(`SELECT calibration_id FROM calibration_profiles
      WHERE ${CALIBRATION_KEYS.map((k) => k + ' IS ?').join(' AND ')}`).pluck();
    const insert = db.prepare(`INSERT INTO calibration_profiles (${CALIBRATION_KEYS.join(', ')}, first_used_ms)
      VALUES (${CALIBRATION_KEYS.map(() => '?').join(', ')}, ?)`);
    return (c, now) => {
      if (!c) return null;
      const values = [c.mode ?? null, c.version ?? null, c.source ?? null, c.status ?? null,
        num(c.gain), num(c.offsetA), bool(c.verified), c.deviceMode ?? null];
      const key = JSON.stringify(values);
      if (!known.has(key)) known.set(key, find.get(...values) ?? insert.run(...values, now).lastInsertRowid);
      return known.get(key);
    };
  }

  _prepare() {
    const db = this.db;
    const writeSample = this._sampleWriter(db);
    this.writeSample = db.transaction((args) => writeSample(args));

    this.stmt = {
      beginResearch:db.prepare("INSERT INTO research_sessions VALUES (?,?,?,?, 'ACTIVE')"),
      finishResearch:db.prepare("UPDATE research_sessions SET lifecycle=?, owner_pid=NULL, metadata_json=? WHERE session_id=?"),
      existing:db.prepare("SELECT sample_id FROM telemetry_samples WHERE device_id=? AND seq=? AND uptime_ms=? AND ts_ms BETWEEN ? AND ? LIMIT 1"),
      research:db.prepare("SELECT * FROM research_sessions WHERE session_id=?"),
      ensureSession: db.prepare(`
        INSERT OR IGNORE INTO test_sessions (session_id, started_at, simulated) VALUES (?, ?, ?)
      `),
      upsertSession: db.prepare(`
        INSERT INTO test_sessions (
          session_id, started_at, stopped_at, simulated, c_rate, current_setpoint_a, target_duration_min,
          cell_spacing_mm, working_fluid, repetition, operator, notes
        ) VALUES (
          @session_id, @started_at, @stopped_at, @simulated, @c_rate, @current_setpoint_a, @target_duration_min,
          @cell_spacing_mm, @working_fluid, @repetition, @operator, @notes
        )
        ON CONFLICT (session_id) DO UPDATE SET
          started_at          = MIN(test_sessions.started_at, excluded.started_at),
          stopped_at          = COALESCE(test_sessions.stopped_at, excluded.stopped_at),
          c_rate              = COALESCE(test_sessions.c_rate, excluded.c_rate),
          current_setpoint_a  = COALESCE(test_sessions.current_setpoint_a, excluded.current_setpoint_a),
          target_duration_min = COALESCE(test_sessions.target_duration_min, excluded.target_duration_min),
          cell_spacing_mm     = COALESCE(test_sessions.cell_spacing_mm, excluded.cell_spacing_mm),
          working_fluid       = COALESCE(test_sessions.working_fluid, excluded.working_fluid),
          repetition          = COALESCE(test_sessions.repetition, excluded.repetition),
          operator            = COALESCE(test_sessions.operator, excluded.operator),
          notes               = COALESCE(test_sessions.notes, excluded.notes)
      `),
      finishSession: db.prepare(`
        UPDATE test_sessions SET
          stopped_at = @stopped_at, duration_sec = @duration_sec, samples_received = @samples_received,
          loss_pct = @loss_pct, ah = @ah, wh = @wh, temp_max = @temp_max, temp_rise = @temp_rise,
          cell_delta_v_max = @cell_delta_v_max, event_count = @event_count, summary_json = @summary_json
        WHERE session_id = @session_id
      `),
      fillSessionResult: db.prepare(`
        UPDATE test_sessions SET
          duration_sec = COALESCE(duration_sec, ?), ah = COALESCE(ah, ?), event_count = COALESCE(event_count, ?)
        WHERE session_id = ?
      `),
      upsertEvent: db.prepare(`
        INSERT INTO protection_events (
          event_id, session_id, device_id, type, parameter, detected_by, target, actual, threshold, unit,
          current_flowing, started_at, ended_at, acknowledged, note, event_type, category, severity, uncertain, end_note
        ) VALUES (
          @event_id, @session_id, @device_id, @type, @parameter, @detected_by, @target, @actual, @threshold, @unit,
          @current_flowing, @started_at, @ended_at, @acknowledged, @note, @event_type, @category, @severity, @uncertain, @end_note
        )
        ON CONFLICT (event_id, started_at) DO UPDATE SET
          ended_at     = COALESCE(excluded.ended_at, protection_events.ended_at),
          end_note     = COALESCE(excluded.end_note, protection_events.end_note),
          acknowledged = MAX(protection_events.acknowledged, excluded.acknowledged),
          session_id   = COALESCE(protection_events.session_id, excluded.session_id)
      `),
      ackEvent: db.prepare(`
        UPDATE protection_events SET acknowledged = 1
        WHERE event_pk = (SELECT MAX(event_pk) FROM protection_events WHERE event_id = ?)
      `),
      insertReject: db.prepare(`
        INSERT INTO ingest_rejects (ts_ms, device_id, session_id, seq, uptime_ms, code, detail, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      sessionRow: db.prepare('SELECT * FROM test_sessions WHERE session_id = ?'),
      sessionEvents: db.prepare('SELECT * FROM protection_events WHERE session_id = ? ORDER BY started_at, event_pk'),
      cellsOf: db.prepare(`
        SELECT * FROM cell_readings
        WHERE sample_id IN (SELECT value FROM json_each(?))
        ORDER BY sample_id, cell_index
      `)
    };
  }

  // ---------------------------------------------------------------------------
  // Tulis
  // ---------------------------------------------------------------------------

  /**
   * Menyimpan satu sampel. `status` = hasil ProtectionEngine.evaluate (opsional)
   * supaya status proteksi ikut tercatat per sampel.
   */
  recordTelemetry(raw, telemetry, sessionId = null, status = null) {
    if (telemetry.source === 'mqtt' && telemetry.bootId === 0 && Number.isInteger(telemetry.tArduino)) {
      const ts = telemetry.tServerMs;
      const duplicate = this.stmt.existing.get(deviceOf(telemetry),telemetry.seq,telemetry.tArduino,ts-10000,ts);
      if (duplicate) return duplicate.sample_id;
    }
    if (sessionId && !this.knownSessions.has(sessionId)) {
      // Pengaman: sesi belum tercatat (mis. server lama) -> buat baris minimal.
      this.stmt.ensureSession.run(sessionId, toMs(telemetry.tServerMs) ?? Date.now(),
        telemetry.source === 'simulator' ? 1 : 0);
      this.knownSessions.add(sessionId);
    }
    return this.writeSample({
      telemetry,
      status,
      sessionId,
      raw: this.storeRawFrames ? raw : null
    });
  }

  /** Payload yang tidak dipakai, disimpan bersama alasannya. */
  recordReject({ receivedAt, deviceId = null, sessionId = null, seq = null, uptimeMs = null, code, message = null, payload = null }) {
    this.stmt.insertReject.run(toMs(receivedAt) ?? Date.now(), deviceId, sessionId, int(seq), int(uptimeMs),
      code, message, rawText(payload)?.slice(0, 8192) ?? null);
  }

  listRejects({ sessionId = null, limit = 100 } = {}) {
    const where = sessionId ? 'WHERE session_id = ?' : '';
    const args = sessionId ? [sessionId] : [];
    return {
      counts: this.db.prepare(`SELECT code, COUNT(*) AS count FROM ingest_rejects ${where} GROUP BY code ORDER BY count DESC`).all(...args)
        .map((r) => ({ ...r, description: REJECT_DESCRIPTIONS[r.code] ?? null })),
      rows: this.db.prepare(`SELECT * FROM ingest_rejects ${where} ORDER BY reject_id DESC LIMIT ${limit | 0}`).all(...args)
        .map((r) => ({ receivedAt: toIso(r.ts_ms), deviceId: r.device_id, sessionId: r.session_id, seq: r.seq,
          uptimeMs: r.uptime_ms, code: r.code, detail: r.detail, payload: r.payload }))
    };
  }

  /** Nomor sesi berikutnya menurut isi database. */
  nextSessionNumber() {
    let next = 1;
    for (const id of this.knownSessions) {
      if (/^S[0-9]+$/.test(id)) next = Math.max(next, Number(id.slice(1))+1);
    }
    return next;
  }

  /**
   * Event yang masih terbuka saat server terhenti mendadak. Waktu akhirnya
   * tidak diketahui, sehingga dipakai waktu sampel terakhir dan dicatat.
   */
  closeInterruptedEvents() {
    return this.db.prepare(`
      UPDATE protection_events SET
        ended_at = MAX(started_at, COALESCE((SELECT MAX(ts_ms) FROM telemetry_samples), started_at)),
        end_note = 'Server berhenti sebelum kejadian ditutup. Waktu akhir memakai sampel terakhir.'
      WHERE ended_at IS NULL AND category IS NOT NULL
    `).run().changes;
  }

  /**
   * Sesi yang ditinggalkan proses server yang sudah mati ditutup sebagai
   * INTERRUPTED. Integrasi tidak dilanjutkan melewati putusnya server.
   * @param {(session, samples) => object} [summarize]  ringkasan dari sampel tersimpan
   */
  recoverInterrupted(summarize = null) {
    const active = this.db.prepare("SELECT * FROM research_sessions WHERE lifecycle='ACTIVE'").all();
    const recovered = [];
    for (const row of active) {
      if (row.owner_pid) {
        try { process.kill(row.owner_pid,0); continue; }
        catch (err) { if (err.code !== 'ESRCH') continue; }
      }
      const session = this.getSession(row.session_id);
      const last = this.listTelemetry(1,row.session_id)[0]?.telemetry;
      const end = last?.tServerMs ?? Date.parse(session.startedAt);
      session.stoppedAt = toIso(end);
      const summary = { ...session,
        durationSec:Math.round((end-Date.parse(session.startedAt))/1000),
        samples:{received:this.exportInfo({sessionId:row.session_id}).count},
        energy:{ah:last?.pack.ahSession ?? null,wh:last?.pack.whSession ?? null},
        integration:last?.energy ?? null, eventCount:session.events.length,
        files:{ data:row.file_name, events:null, validation:null },
        ...summarize?.({ ...session, id:row.session_id, fileName:row.file_name }, this.iterateSession(row.session_id)),
        stopReason:'INTERRUPTED', storageErrors:['interrupted'] };
      delete summary.summary;
      this.stopSession(summary, []);
      recovered.push(summary);
    }
    return recovered;
  }

  /** Dipanggil saat sesi dimulai (state dari SessionManager.getState()). */
  startSession(session) {
    this.db.transaction(() => {
      if (this.stmt.sessionRow.get(session.id)) throw new Error('ID sesi telah terpakai');
      this.stmt.upsertSession.run(this._sessionColumns(session));
      this.stmt.beginResearch.run(session.id, JSON.stringify(session.metadata ?? {}), session.fileName ?? null, process.pid);
    }).immediate();
    this.knownSessions.add(session.id);
  }

  /** Dipanggil saat sesi berhenti; menulis hasil + semua event sesi itu. */
  stopSession(summary, events = summary?.events || []) {
    const tx = this.db.transaction(() => {
      this.stmt.upsertSession.run(this._sessionColumns({
        id: summary.sessionId,
        startedAt: summary.startedAt,
        stoppedAt: summary.stoppedAt,
        simulated: summary.simulated,
        metadata: summary.metadata
      }));
      this.knownSessions.add(summary.sessionId);
      this.stmt.finishSession.run({
        session_id: summary.sessionId,
        stopped_at: toMs(summary.stoppedAt),
        duration_sec: int(summary.durationSec),
        samples_received: int(summary.samples?.received),
        loss_pct: num(summary.samples?.lossPct),
        ah: num(summary.energy?.ah),
        wh: num(summary.energy?.wh),
        temp_max: num(summary.temperature?.max),
        temp_rise: num(summary.temperature?.riseTotal),
        cell_delta_v_max: num(summary.voltage?.deltaMax),
        event_count: int(summary.eventCount) ?? events.length,
        summary_json: JSON.stringify(summary)
      });
      const initial = this.stmt.research.get(summary.sessionId);
      if (initial) this.stmt.finishResearch.run(summary.stopReason === 'INTERRUPTED' ? 'INTERRUPTED' : 'STOPPED',
        JSON.stringify({...JSON.parse(initial.metadata_json),...summary.metadata}), summary.sessionId);
      for (const ev of events) this._saveEvent(ev, { sessionId: summary.sessionId });
    });
    tx();
  }

  /**
   * Menyalin riwayat sesi dari data/sessions.json (sumber lama) ke tabel,
   * tanpa menimpa data yang sudah ada.
   */
  syncSessions(list = []) {
    const tx = this.db.transaction(() => {
      for (const s of list) {
        if (!s?.id || !s.startedAt || this.knownSessions.has(s.id)) continue;
        this.stmt.upsertSession.run(this._sessionColumns(s));
        this.stmt.fillSessionResult.run(int(s.durationSec), num(s.ah), int(s.eventCount), s.id);
        this.knownSessions.add(s.id);
      }
    });
    tx();
  }

  /** Simpan/perbarui event proteksi saat dibuka atau ditutup. */
  saveEvent(event, ctx = {}) {
    if (ctx.sessionId && !this.knownSessions.has(ctx.sessionId)) {
      this.stmt.ensureSession.run(ctx.sessionId, toMs(event.tStart) ?? Date.now(), 0);
      this.knownSessions.add(ctx.sessionId);
    }
    this._saveEvent(event, ctx);
  }

  acknowledgeEvent(eventId) {
    this.stmt.ackEvent.run(eventId);
  }

  _saveEvent(ev, { sessionId = null, deviceId = null } = {}) {
    if (!ev?.id || !ev.tStart) return;
    this.stmt.upsertEvent.run({
      event_id: ev.id,
      session_id: sessionId,
      device_id: deviceId,
      type: ev.type === 'BMS_TRIP' ? 'BMS_TRIP' : 'ALARM',
      parameter: ev.parameter ?? 'unknown',
      detected_by: ev.source ?? null,
      target: ev.target ?? null,
      actual: num(ev.actual),
      threshold: num(ev.threshold),
      unit: ev.unit ?? null,
      current_flowing: bool(ev.currentFlowing),
      started_at: toMs(ev.tStart),
      ended_at: toMs(ev.tEnd),
      acknowledged: ev.acknowledged ? 1 : 0,
      note: ev.note ?? null,
      event_type: ev.type ?? null,
      category: ev.category ?? null,
      severity: ev.severity ?? null,
      uncertain: bool(ev.uncertain),
      end_note: ev.endNote ?? null
    });
  }

  _sessionColumns(s) {
    const m = s.metadata || {};
    const numOrNull = (v) => (v === '' || v == null ? null : num(Number(v)));
    return {
      session_id: s.id,
      started_at: toMs(s.startedAt) ?? Date.now(),
      stopped_at: toMs(s.stoppedAt),
      simulated: s.simulated ? 1 : 0,
      c_rate: m.cRate ?? null,
      current_setpoint_a: numOrNull(m.currentSetpoint),
      target_duration_min: numOrNull(m.targetDurationMin),
      cell_spacing_mm: numOrNull(m.cellSpacingMm),
      working_fluid: m.workingFluid ?? null,
      repetition: m.repetition == null ? null : int(Number(m.repetition)),
      operator: m.operator ?? null,
      notes: m.notes ?? null
    };
  }

  // ---------------------------------------------------------------------------
  // Baca
  // ---------------------------------------------------------------------------

  getStats() {
    return {
      file: this.filePath,
      freeBytes: freeBytes(this.filePath),
      telemetrySamples: this.db.prepare('SELECT COUNT(*) FROM telemetry_samples').pluck().get(),
      sessions: this.db.prepare('SELECT COUNT(*) FROM test_sessions').pluck().get()
    };
  }

  /** Baris tabel -> bentuk { id, receivedAt, deviceId, sequence, sessionId, telemetry } (kompatibel API lama). */
  _hydrate(rows) {
    if (!rows.length) return [];
    const cells = new Map();
    for (const c of this.stmt.cellsOf.all(JSON.stringify(rows.map((r) => r.sample_id)))) {
      if (!cells.has(c.sample_id)) cells.set(c.sample_id, []);
      cells.get(c.sample_id).push({
        index: c.cell_index,
        voltage: c.voltage,
        voltageValid: c.voltage_valid == null ? null : Boolean(c.voltage_valid),
        temperature: c.temperature,
        temperatureValid: c.temperature_valid == null ? null : Boolean(c.temperature_valid),
        bmsVoltage: c.bms_voltage,
        // Kolom tambahan kosong pada baris versi lama.
        ...(c.temperature_status == null && c.temperature_raw == null ? {} : write({}, c, CELL_FIELDS))
      });
    }
    return rows.map((r) => ({
      id: r.sample_id,
      receivedAt: toIso(r.ts_ms),
      deviceId: r.device_id,
      sequence: r.seq,
      sessionId: r.session_id,
      telemetry: r.snapshot_json ? JSON.parse(r.snapshot_json) : this._measured(r, {
        seq: r.seq,
        tServerMs: r.ts_ms,
        tArduino: r.uptime_ms,
        deviceId: r.device_id,
        source: r.source ?? null,
        alarmBits: r.alarm_bits,
        pack: {
          voltage: r.pack_voltage, current: r.pack_current, power: r.pack_power,
          currentSpread: r.current_spread, socIndicative: r.soc_pct,
          ahSession: r.ah_session, whSession: r.wh_session, valid: Boolean(r.valid)
        },
        voltage: {
          min: r.cell_v_min, minCell: r.cell_v_min_idx, max: r.cell_v_max,
          maxCell: r.cell_v_max_idx, delta: r.cell_v_delta
        },
        temp: {
          min: r.temp_min, minSensor: r.temp_min_idx, max: r.temp_max,
          maxSensor: r.temp_max_idx, avg: r.temp_avg
        },
        cells: cells.get(r.sample_id) || [],
        status: { overall: r.status, bmsTripped: Boolean(r.bms_tripped) }
      })
    }));
  }

  /** Melengkapi telemetri dari measurement_samples. Baris versi lama dibiarkan apa adanya. */
  _measured(r, t) {
    if (r.m_sample_id == null) return t;
    write(t, r, FIELDS, 'm_');
    t.current.method = r.current_method;
    t.current.calibration = r.m_calibration_id == null ? null : {
      mode: r.k_mode, version: r.k_version, source: r.k_source, status: r.k_status,
      gain: r.k_gain, offsetA: r.k_offset_a, verified: r.k_verified == null ? null : Boolean(r.k_verified),
      deviceMode: r.k_device_mode
    };
    t.energy.ahDischarge = r.ah_session;
    t.energy.whDischarge = r.wh_session;
    t.warnings = (r.m_warnings ? r.m_warnings.split('|') : [])
      .map((code) => ({ code, message: WARNING_CODES[code]?.label ?? code }));
    return t;
  }

  _select(where, args, tail) {
    return this.db.prepare(`
      SELECT s.*, d.source, m.sample_id AS m_sample_id, m.calibration_id AS m_calibration_id, m.warnings AS m_warnings,
        ${MEASUREMENT_SELECT}, ${CALIBRATION_KEYS.map((key) => `k.${key} AS k_${key}`).join(', ')}
        ${this.hasSnapshots ? ', r.snapshot_json' : ''}
      FROM telemetry_samples s
      LEFT JOIN measurement_samples m ON m.sample_id = s.sample_id
      LEFT JOIN calibration_profiles k ON k.calibration_id = m.calibration_id
      ${this.hasSnapshots ? 'LEFT JOIN research_samples r ON r.sample_id = s.sample_id' : ''}
      LEFT JOIN devices d ON d.device_id = s.device_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ${tail}
    `).all(...args);
  }

  listTelemetry(limit = 100, sessionId = null) {
    const where = sessionId ? ['s.session_id = ?'] : [];
    const rows = this._select(where, sessionId ? [sessionId] : [], `ORDER BY s.sample_id DESC LIMIT ${limit | 0}`);
    return this._hydrate(rows).reverse();
  }

  /** Ringkasan isi database untuk halaman Database di dashboard. */
  getOverview() {
    const totals = this.db.prepare(`
      SELECT COUNT(*) AS count, MIN(ts_ms) AS first, MAX(ts_ms) AS last FROM telemetry_samples
    `).get();
    const devices = this.db.prepare(`
      SELECT d.device_id AS deviceId, d.source, COUNT(s.sample_id) AS count,
             d.first_seen AS first, d.last_seen AS last
      FROM devices d LEFT JOIN telemetry_samples s ON s.device_id = d.device_id
      GROUP BY d.device_id ORDER BY d.last_seen DESC
    `).all().map((d) => ({ ...d, first: toIso(d.first), last: toIso(d.last) }));
    const sessions = this.db.prepare('SELECT * FROM test_sessions ORDER BY started_at DESC').all()
      .map((s) => this._sessionOut(s));
    const telemetrySessions = this.db.prepare(`
      SELECT session_id AS sessionId, COUNT(*) AS count, MIN(ts_ms) AS first
      FROM telemetry_samples WHERE session_id IS NOT NULL
      GROUP BY session_id ORDER BY first DESC
    `).all().map((s) => ({ ...s, first: toIso(s.first) }));
    let sizeBytes = 0;
    for (const suffix of ['', '-wal']) {
      try { sizeBytes += fs.statSync(this.filePath + suffix).size; } catch { /* tidak ada */ }
    }
    return {
      count: totals.count,
      first: toIso(totals.first),
      last: toIso(totals.last),
      devices,
      sessions,
      telemetrySessions,
      events: this.db.prepare('SELECT COUNT(*) FROM protection_events').pluck().get(),
      sizeBytes,
      freeBytes: freeBytes(this.filePath),
      schemaVersion: SCHEMA_VERSION
    };
  }

  /** Klausa WHERE untuk filter tabel/ekspor (perangkat, sesi, rentang waktu). */
  _filterWhere({ deviceId = null, sessionId = null, from = null, to = null } = {}) {
    const where = [];
    const args = [];
    if (deviceId) { where.push('s.device_id = ?'); args.push(deviceId); }
    if (sessionId) { where.push('s.session_id = ?'); args.push(sessionId); }
    const fromMs = toMs(from);
    const toMsV = toMs(to);
    if (fromMs != null) { where.push('s.ts_ms >= ?'); args.push(fromMs); }
    if (toMsV != null) { where.push('s.ts_ms <= ?'); args.push(toMsV); }
    return { where, args };
  }

  /** Daftar sampel berhalaman, terbaru dulu, dengan filter opsional. */
  queryTelemetry({ limit = 25, offset = 0, deviceId = null, sessionId = null, from = null, to = null } = {}) {
    const { where, args } = this._filterWhere({ deviceId, sessionId, from, to });
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this.db.prepare(`SELECT COUNT(*) FROM telemetry_samples s ${clause}`).pluck().get(...args);
    const rows = this._select(where, args, `ORDER BY s.sample_id DESC LIMIT ${limit | 0} OFFSET ${offset | 0}`);
    return { total, rows: this._hydrate(rows) };
  }

  /**
   * Cakupan ekspor untuk filter: jumlah, waktu pertama/terakhir, dan batas
   * sample_id. maxId dibekukan di awal agar sampel yang masuk selama ekspor
   * tidak ikut dan jumlahnya sesuai yang dilaporkan.
   */
  exportInfo(filter = {}) {
    const { where, args } = this._filterWhere(filter);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const r = this.db.prepare(`
      SELECT COUNT(*) AS count, MIN(s.ts_ms) AS first, MAX(s.ts_ms) AS last, MAX(s.sample_id) AS maxId
      FROM telemetry_samples s ${clause}
    `).get(...args);
    return { count: r.count, firstMs: r.first, lastMs: r.last, maxId: r.maxId };
  }

  /**
   * Satu batch ekspor, urut kronologis (sample_id naik), dimulai setelah
   * afterId. Paginasi keyset: tidak ada baris terlewat atau ganda walau
   * data baru terus masuk, dan tidak menahan statement terbuka antar-batch.
   */
  exportBatch(filter = {}, afterId = 0, maxId = Number.MAX_SAFE_INTEGER, limit = 1000) {
    const { where, args } = this._filterWhere(filter);
    where.push('s.sample_id > ?', 's.sample_id <= ?');
    args.push(afterId, maxId);
    return this._hydrate(this._select(where, args, `ORDER BY s.sample_id ASC LIMIT ${limit | 0}`));
  }

  /** Seluruh sampel satu sesi berurutan, dibaca per batch. */
  *iterateSession(sessionId, size = 1000) {
    let after = 0;
    for (;;) {
      const batch = this.exportBatch({ sessionId }, after, Number.MAX_SAFE_INTEGER, size);
      if (!batch.length) return;
      yield* batch;
      after = batch.at(-1).id;
    }
  }

  /**
   * Deret waktu teragregasi (rata-rata per bucket) untuk grafik riwayat.
   * Rentang dihitung mundur dari sampel terakhir perangkat, bukan dari jam
   * sekarang, supaya data lama tetap tampil.
   */
  telemetryHistory({ deviceId = null, rangeSec = 3600, buckets = 240 } = {}) {
    const dev = deviceId ? 'WHERE device_id = ?' : '';
    const devArgs = deviceId ? [deviceId] : [];
    const span = this.db.prepare(`SELECT MIN(ts_ms) AS f, MAX(ts_ms) AS l FROM telemetry_samples ${dev}`).get(...devArgs);
    if (span.l == null) return { points: [], from: null, to: null, bucketSec: 0 };
    const toMsV = span.l;
    const fromMs = rangeSec > 0 ? toMsV - rangeSec * 1000 : span.f;
    const bucketMs = Math.max(1000, Math.ceil((toMsV - fromMs) / buckets));
    const points = this.db.prepare(`
      SELECT CAST(ts_ms / ? AS INTEGER) AS b,
             AVG(pack_voltage) AS v, AVG(pack_current) AS i, AVG(pack_power) AS p,
             AVG(cell_v_delta) AS dv, MAX(temp_max) AS t, COUNT(*) AS n,
             SUM(current_method IS NULL) AS legacy
      FROM telemetry_samples
      WHERE ts_ms >= ? ${deviceId ? 'AND device_id = ?' : ''}
      GROUP BY b ORDER BY b
    `).all(bucketMs, fromMs, ...devArgs)
      .map((r) => ({ x: r.b * bucketMs, v: r.v, i: r.i, p: r.p, dv: r.dv, t: r.t, n: r.n, legacy: r.legacy }));
    // Arus pada baris versi lama memakai tanda asli INA226, bukan konvensi discharge positif.
    const legacySamples = points.reduce((sum, p) => sum + p.legacy, 0);
    return { legacySamples, points, from: toIso(fromMs), to: toIso(toMsV), bucketSec: bucketMs / 1000 };
  }

  _sessionOut(s) {
    return {
      sessionId: s.session_id,
      startedAt: toIso(s.started_at),
      stoppedAt: toIso(s.stopped_at),
      simulated: Boolean(s.simulated),
      metadata: {
        ...JSON.parse(this.stmt.research.get(s.session_id)?.metadata_json ?? "{}"),
        cRate: s.c_rate,
        currentSetpoint: s.current_setpoint_a,
        targetDurationMin: s.target_duration_min,
        cellSpacingMm: s.cell_spacing_mm,
        workingFluid: s.working_fluid,
        repetition: s.repetition,
        operator: s.operator,
        notes: s.notes
      }
    };
  }

  getSession(sessionId) {
    const row = this.stmt.sessionRow.get(sessionId);
    if (!row) return null;
    return {
      ...this._sessionOut(row),
      summary: row.summary_json ? JSON.parse(row.summary_json) : null,
      events: this.stmt.sessionEvents.all(sessionId).map((e) => ({
        id: e.event_id,
        type: e.event_type ?? e.type,
        category: e.category ?? null,
        severity: e.severity ?? null,
        source: e.detected_by,
        parameter: e.parameter,
        target: e.target,
        actual: e.actual,
        threshold: e.threshold,
        unit: e.unit,
        currentFlowing: e.current_flowing == null ? null : Boolean(e.current_flowing),
        tStart: toIso(e.started_at),
        tEnd: toIso(e.ended_at),
        acknowledged: Boolean(e.acknowledged),
        uncertain: e.uncertain == null ? null : Boolean(e.uncertain),
        note: e.note,
        endNote: e.end_note ?? null
      }))
    };
  }

  close() {
    if (this.db?.open) this.db.close();
  }
}

module.exports = { TelemetryDatabase, SCHEMA_VERSION, sampleColumns, deviceOf };
