'use strict';

/**
 * SimulatorRunner — kontrak docs/V2_DESIGN.md §10b.
 *
 *   new SimulatorRunner({ config, onPayload, onLinkState, log, stateFile })
 *     onPayload(jsonString, receivedMs) dipanggil untuk setiap pesan MQTT tiruan
 *   start() ; stop() ; getStatus() ; listScenarios() ; setScenario(name, params)
 *   applySession({ wirewoundCount, resistorNominalOhm, initialSocPct }) ; control({ action, ... })
 *
 * Tambahan untuk uji deterministik: opsi { clock, scheduler, seed } dan step(n).
 *
 * Prinsip simulator lama yang dipertahankan:
 * - WAKTU NYATA, satu siklus per config.simulator.publishIntervalMs (default
 *   1 s), TANPA faktor percepatan: logika berbasis jam (integrasi, stale,
 *   debounce) tetap sahih.
 * - Banner/log "MODE SIMULASI" yang mencolok; status link membawa
 *   simulated: true; setiap payload membawa "simulated": true dan
 *   device_id "BTMS_SIM".
 *
 * Persistensi: state engine disimpan ke stateFile secara berkala (default
 * tiap config.database.runtimeSnapshotIntervalMs) dan saat stop(). Saat
 * start(), fisika dimajukan sebesar downtime TANPA emisi (perangkat dan
 * baterai fisik tetap berjalan ketika server mati), sehingga data memiliki
 * celah realistis — tidak ada sampel karangan untuk mengisi celah.
 */

const path = require('path');
const { SimulationEngine } = require('./engine');
const { ScenarioError } = require('./scenarios');
const { saveJsonAtomic, loadJson, quarantine } = require('./state-store');

const RUNNER_STATE_KIND = 'btms-sim-runner-state';
const RUNNER_STATE_VERSION = 1;
const DEFAULT_MAX_CATCH_UP_TICKS = 10;

const noop = () => {};

function normalizeLog(log) {
  if (!log) return { info: noop, warn: noop, error: noop };
  if (typeof log === 'function') {
    return {
      info: (...a) => log('info', ...a),
      warn: (...a) => log('warn', ...a),
      error: (...a) => log('error', ...a)
    };
  }
  const pick = (name, fallback) => (typeof log[name] === 'function' ? log[name].bind(log) : (typeof log[fallback] === 'function' ? log[fallback].bind(log) : noop));
  return { info: pick('info', 'log'), warn: pick('warn', 'info'), error: pick('error', 'warn') };
}

class SimulatorRunner {
  /**
   * @param {object} p
   * @param {object} [p.config]        default require('../../config').get()
   * @param {function(string, number):void} [p.onPayload]   (jsonString, receivedMs)
   * @param {function(object):void} [p.onLinkState]          lihat _setLink()
   * @param {object|function} [p.log]  logger { info, warn, error } (argumen pertama: kategori 'sim')
   * @param {string|null} [p.stateFile]
   * @param {{now:function():number}} [p.clock]
   * @param {{setTimeout:function, clearTimeout:function}} [p.scheduler]
   * @param {number|string} [p.seed]
   * @param {string} [p.deviceId]
   * @param {number} [p.persistEveryTicks]
   * @param {number} [p.maxCatchUpTicks]   siklus terlambat maksimum yang dikirim beruntun
   * @param {string} [p.transportLabel]    'in_process' | 'mqtt' (hanya label status)
   * @param {function(object):void} [p.onTick]  dipanggil setelah tiap siklus { ticks, sent, link }
   */
  constructor({
    config, onPayload, onLinkState, onTick, log, stateFile = null, clock, scheduler, seed, deviceId,
    persistEveryTicks, maxCatchUpTicks = DEFAULT_MAX_CATCH_UP_TICKS, transportLabel = 'in_process'
  } = {}) {
    // eslint-disable-next-line global-require
    this.config = config || require('../../config').get();
    this.clock = clock && typeof clock.now === 'function' ? clock : { now: () => Date.now() };
    this.scheduler = scheduler && typeof scheduler.setTimeout === 'function'
      ? scheduler
      : { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) };
    this.onPayload = typeof onPayload === 'function' ? onPayload : noop;
    this.onLinkState = typeof onLinkState === 'function' ? onLinkState : noop;
    this.onTick = typeof onTick === 'function' ? onTick : noop;
    this.log = normalizeLog(log);
    this.stateFile = stateFile ? path.resolve(stateFile) : null;
    this.intervalMs = this.config.simulator.publishIntervalMs;
    this.persistEveryTicks = Number.isInteger(persistEveryTicks) && persistEveryTicks > 0
      ? persistEveryTicks
      : Math.max(1, Math.round(this.config.database.runtimeSnapshotIntervalMs / this.intervalMs));
    this.maxCatchUpTicks = Math.max(1, maxCatchUpTicks);
    this.transportLabel = transportLabel;
    this.seed = seed !== undefined ? seed : (this.clock.now() >>> 0) || 1;
    this.deviceId = deviceId;

    this.running = false;
    this.paused = false;
    this.timer = null;
    this.nextDueMs = null;
    this.lastTickWallMs = null;
    this.resumeFromWallMs = null;
    this.ticksSincePersist = 0;
    this.linkState = 'stopped';
    this.stats = {
      sent: 0,
      suppressedPause: 0,
      consumerErrors: 0,
      lastPayloadAtMs: null,
      startedAtMs: null,
      restored: null,
      persistErrors: 0,
      lastPersistAtMs: null,
      catchUpFastForwardTicks: 0
    };

    this.engine = new SimulationEngine({ config: this.config, seed: this.seed, deviceId });
    this.restoredFromFile = false;
    if (this.stateFile) this._restoreFromFile();
  }

  // -------------------------------------------------------------------------
  // Persistensi
  // -------------------------------------------------------------------------

  _restoreFromFile() {
    const r = loadJson(this.stateFile);
    if (!r.ok) {
      if (!r.missing) {
        const moved = quarantine(this.stateFile, this.clock.now());
        this.log.warn('sim', `[SIM] state ${path.basename(this.stateFile)} tidak dapat dibaca (${r.error}); mulai dari kondisi awal${moved ? `, file lama dipindah ke ${path.basename(moved)}` : ''}`);
      }
      return;
    }
    const doc = r.data;
    try {
      if (!doc || doc.kind !== RUNNER_STATE_KIND || doc.v !== RUNNER_STATE_VERSION) throw new Error('format state runner tidak dikenal');
      this.engine = SimulationEngine.fromState(doc.engine, { config: this.config });
      this.paused = Boolean(doc.paused);
      this.resumeFromWallMs = Number.isFinite(doc.lastTickWallMs) ? doc.lastTickWallMs : (Number.isFinite(doc.savedAtMs) ? doc.savedAtMs : null);
      if (doc.stats && Number.isFinite(doc.stats.sent)) this.stats.sent = doc.stats.sent;
      this.restoredFromFile = true;
      this.log.info('sim', `[SIM] state dipulihkan dari ${path.basename(this.stateFile)} (skenario ${this.engine.scenario.code})`);
    } catch (err) {
      const moved = quarantine(this.stateFile, this.clock.now());
      this.engine = new SimulationEngine({ config: this.config, seed: this.seed, deviceId: this.deviceId });
      this.log.warn('sim', `[SIM] state tidak dapat dipulihkan (${err.message}); mulai dari kondisi awal${moved ? `, file lama dipindah ke ${path.basename(moved)}` : ''}`);
    }
  }

  /** Simpan state sekarang. @returns {boolean} */
  persist() {
    this.ticksSincePersist = 0;
    if (!this.stateFile) return false;
    const now = this.clock.now();
    const doc = {
      kind: RUNNER_STATE_KIND,
      v: RUNNER_STATE_VERSION,
      savedAtMs: now,
      lastTickWallMs: this.lastTickWallMs,
      paused: this.paused,
      stats: { sent: this.stats.sent },
      engine: this.engine.toState()
    };
    try {
      saveJsonAtomic(this.stateFile, doc);
      this.stats.lastPersistAtMs = now;
      return true;
    } catch (err) {
      this.stats.persistErrors += 1;
      this.log.warn('sim', `[SIM] gagal menyimpan state simulator: ${err.message}`);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Siklus hidup
  // -------------------------------------------------------------------------

  _setLink(state, reason) {
    if (this.linkState === state) return;
    this.linkState = state;
    const info = {
      state,
      reason,
      simulated: true,
      transport: this.transportLabel,
      scenario: this.engine.scenario.code,
      atMs: this.clock.now()
    };
    try {
      this.onLinkState(info);
    } catch (err) {
      this.log.warn('sim', `[SIM] onLinkState gagal: ${err.message}`);
    }
  }

  _linkFromEngine(engineLink) {
    if (engineLink === 'disconnected') return ['disconnected', 'scenario_mqtt_disconnected'];
    if (this.paused) return ['paused', 'operator_pause'];
    return ['connected', 'publishing'];
  }

  start() {
    if (this.running) return this.getStatus();
    const now = this.clock.now();
    if (this.resumeFromWallMs !== null) {
      const downtimeMs = Math.max(0, now - this.resumeFromWallMs);
      const maxS = this.engine.scenario.effects.restart.maxFastForwardS;
      let ticks = Math.floor(downtimeMs / this.intervalMs);
      const maxTicks = Math.floor((maxS * 1000) / this.intervalMs);
      const capped = ticks > maxTicks;
      if (capped) ticks = maxTicks;
      if (ticks > 0) this.engine.fastForward(ticks);
      this.stats.restored = { downtimeMs, fastForwardTicks: ticks, capped, atMs: now, fromFile: this.restoredFromFile };
      this.log.info('sim', `[SIM] downtime ${(downtimeMs / 1000).toFixed(1)} s: fisika dimajukan ${ticks} siklus tanpa emisi${capped ? ` (dibatasi ${maxS} s)` : ''}`);
      this.resumeFromWallMs = null;
    }
    this.running = true;
    this.stats.startedAtMs = now;
    this.nextDueMs = now + this.intervalMs;
    this.log.warn('sim', '[SIM] === MODE SIMULASI === data BUKAN hasil pengukuran; payload bertanda "simulated": true, device_id ' +
      `${this.engine.deviceId}; skenario ${this.engine.scenario.code}; interval ${this.intervalMs} ms waktu nyata`);
    const status = this.engine.getStatus();
    const [st, reason] = this._linkFromEngine(status.link);
    this._setLink(st, reason === 'publishing' ? 'started' : reason);
    this._schedule(this.intervalMs);
    return this.getStatus();
  }

  _schedule(delayMs) {
    if (!this.running) return;
    this.timer = this.scheduler.setTimeout(() => this._onTimer(), Math.max(0, delayMs));
  }

  _onTimer() {
    this.timer = null;
    if (!this.running) return;
    const now = this.clock.now();
    if (now < this.nextDueMs) {
      this._schedule(this.nextDueMs - now);
      return;
    }
    const due = 1 + Math.floor((now - this.nextDueMs) / this.intervalMs);
    const emitCount = Math.min(due, this.maxCatchUpTicks);
    const skip = due - emitCount;
    if (skip > 0) {
      // Event loop tertahan lama (mis. laptop tidur): baterai fisik tetap
      // berjalan, tetapi siklus yang terlewat tidak dikirim beruntun.
      this.engine.fastForward(skip);
      this.stats.catchUpFastForwardTicks += skip;
    }
    for (let i = 0; i < emitCount; i++) this._doTick(now);
    this.nextDueMs += due * this.intervalMs;
    this._schedule(this.nextDueMs - this.clock.now());
  }

  _doTick(receivedMs) {
    const r = this.engine.tick();
    this.lastTickWallMs = receivedMs;
    const [st, reason] = this._linkFromEngine(r.link);
    this._setLink(st, reason);
    const sent = [];
    for (const m of r.messages) {
      if (this.paused) {
        this.stats.suppressedPause += 1;
        continue;
      }
      sent.push(m);
      this.stats.sent += 1;
      this.stats.lastPayloadAtMs = receivedMs;
      try {
        this.onPayload(m.payload, receivedMs);
      } catch (err) {
        // Konsumen (adapter) boleh menolak payload (mis. skenario invalid_payload);
        // simulator tidak boleh berhenti karenanya.
        this.stats.consumerErrors += 1;
      }
    }
    this.ticksSincePersist += 1;
    if (this.ticksSincePersist >= this.persistEveryTicks) this.persist();
    try {
      this.onTick({ ticks: this.engine.counters.ticks, sent: sent.length, link: st });
    } catch (err) {
      this.log.warn('sim', `[SIM] onTick gagal: ${err.message}`);
    }
    return sent;
  }

  /**
   * Jalankan n siklus segera (uji deterministik / langkah manual).
   * receivedMs = clock.now() saat dipanggil.
   * @returns {Array<{payload:string, kind:string, seq:(number|null)}>} pesan yang dikirim
   */
  step(n = 1) {
    const out = [];
    const count = Math.max(0, Math.floor(n));
    for (let i = 0; i < count; i++) out.push(...this._doTick(this.clock.now()));
    return out;
  }

  stop() {
    if (this.timer) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    const wasRunning = this.running;
    this.running = false;
    const saved = this.persist();
    // start() berikutnya pada instance yang sama memajukan fisika sebesar jeda.
    this.resumeFromWallMs = this.lastTickWallMs !== null ? this.lastTickWallMs : this.clock.now();
    this._setLink('stopped', 'stopped');
    if (wasRunning) this.log.info('sim', `[SIM] simulator dihentikan${saved ? '; state disimpan' : ''}`);
    return this.getStatus();
  }

  // -------------------------------------------------------------------------
  // API layanan
  // -------------------------------------------------------------------------

  getStatus() {
    const s = this.engine.getStatus();
    const c = s.counters;
    return {
      ...s,
      mode: 'simulator',
      running: this.running,
      paused: this.paused,
      transport: this.transportLabel,
      publishIntervalMs: this.intervalMs,
      linkState: this.linkState,
      packets: {
        generated: c.generated,
        sent: this.stats.sent,
        dropped: c.dropped,
        duplicated: c.duplicated,
        reordered: c.reordered,
        invalid: c.invalid,
        heartbeats: c.heartbeats,
        suppressed: { ...c.suppressed, pause: this.stats.suppressedPause },
        fastForwardTicks: c.fastForwardTicks,
        consumerErrors: this.stats.consumerErrors
      },
      restored: this.stats.restored,
      persistence: {
        enabled: Boolean(this.stateFile),
        file: this.stateFile ? path.basename(this.stateFile) : null,
        lastPersistAtMs: this.stats.lastPersistAtMs,
        persistErrors: this.stats.persistErrors
      },
      lastPayloadAtMs: this.stats.lastPayloadAtMs,
      startedAtMs: this.stats.startedAtMs
    };
  }

  listScenarios() {
    return this.engine.catalog.describe();
  }

  setScenario(name, params = {}) {
    const result = this.engine.setScenario(name, params || {});
    this.log.info('sim', `[SIM] skenario diganti: ${name}`);
    this.persist();
    // Jendela gangguan dihitung ulang dari awal skenario.
    const [st, reason] = this._linkFromEngine(this.engine.getStatus().link);
    if (this.running) this._setLink(st, reason);
    return result;
  }

  applySession(meta = {}) {
    const result = this.engine.applySession(meta || {});
    this.persist();
    return result;
  }

  /**
   * Aksi: load_connect | load_disconnect | set_wirewound {count, resistorOhm?} |
   * set_soc {socPct, cell?} | reset_battery | pause_publish | resume_publish |
   * reboot_device {durationS?, megaReset?, postBootZeroCells?}
   */
  control(cmd = {}) {
    if (!cmd || typeof cmd !== 'object') throw new ScenarioError('perintah kontrol harus objek', 'INVALID_ACTION');
    const { action } = cmd;
    let result;
    if (action === 'pause_publish') {
      this.paused = true;
      result = { paused: true };
      this.log.info('sim', '[SIM] publikasi dijeda operator (fisika tetap berjalan)');
    } else if (action === 'resume_publish') {
      this.paused = false;
      result = { paused: false };
      this.log.info('sim', '[SIM] publikasi dilanjutkan');
    } else {
      result = this.engine.control(cmd);
      this.log.info('sim', `[SIM] kontrol: ${action}`);
    }
    if (this.running) {
      const [st, reason] = this._linkFromEngine(this.engine.getStatus().link);
      this._setLink(st, reason);
    }
    this.persist();
    return { action, ...result };
  }
}

module.exports = { SimulatorRunner, RUNNER_STATE_KIND, RUNNER_STATE_VERSION, normalizeLog };
