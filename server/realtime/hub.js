'use strict';

/**
 * Hub realtime.
 *
 * Socket.IO dipilih, bukan WebSocket mentah, dengan tiga alasan yang
 * bisa dipertanggungjawabkan saat sidang:
 *   1. Reconnect otomatis di sisi klien sudah tersedia. Laptop yang
 *      layarnya tertidur di tengah pengujian 150 menit akan menyambung
 *      kembali tanpa refresh manual.
 *   2. Mekanisme room dan event bernama menghilangkan kebutuhan membuat
 *      protokol pesan sendiri di atas WebSocket.
 *   3. Fallback HTTP long-polling bila WebSocket diblokir jaringan lab.
 * Biayanya sekitar 40 kB javascript klien, yang tidak berarti untuk
 * dashboard yang dijalankan di localhost.
 *
 * Klien yang baru bergabung menerima 'snapshot' berisi state penuh dan
 * riwayat chart, sehingga tidak ada perbedaan tampilan antara klien yang
 * hadir sejak awal dan yang membuka dashboard di menit ke-90.
 */

const log = require('../util/logger');

function sessionError(code, message) {
  return Object.assign(new Error(message), { code });
}

class RealtimeHub {
  constructor(io, ctx) {
    this.io = io;
    this.ctx = ctx;           // { config, buffer, sessions, protection, getLinkStatus }
    this.lastTelemetry = null;
    this._wire();
  }

  _wire() {
    this.io.on('connection', (socket) => {
      log.info('socket', `klien terhubung (${socket.id})`);
      socket.emit('snapshot', this.buildSnapshot());

      const action = (event, fn) => socket.on(event, (payload, ack) => {
        const answer = typeof ack === 'function' ? ack : () => {};
        try {
          answer({ ok: true, ...fn(payload) });
        } catch (err) {
          answer({ ok: false, error: err.message, code: err.code });
        }
      });
      action('session:start', (payload) => ({ session: this.startSession(payload) }));
      const finish = (reason, payload) => {
        const summary = this.stopSession(reason, payload?.id);
        return summary.storageErrors.length
          ? { ok: false, code: 'FINALIZATION_FAILED', error: `Sesi berhenti. Gagal menyimpan ${summary.storageErrors.join(', ')}`, summary }
          : { summary };
      };
      action('session:stop', (payload) => finish('MANUAL', payload));
      action('session:abort', (payload) => finish('ABORTED', payload));
      action('session:load-requested', (payload) => {
        const session = this._active(payload?.id);
        if (typeof payload?.active !== 'boolean') {
          throw sessionError('INVALID_LOAD_REQUEST', 'Status permintaan beban harus boolean');
        }
        if (session.loadRequested !== payload.active) {
          this.ctx.protection.setLoadRequested(payload.active);
          session.loadRequested = payload.active;
          session.loadTransitions.push({ at: new Date().toISOString(), active: payload.active });
          this.broadcastSession();
        }
        return { session: this.ctx.sessions.getState() };
      });

      action('validation:record', (payload) => {
        const session = this._active(payload?.id);
        const t = this.lastTelemetry;
        const link = this.ctx.getLinkStatus();
        const staleAfterMs = this.ctx.config.alarms.staleAfterMs;
        if (!Number.isFinite(t?.tServerMs) || t.tServerMs < session.startedMs ||
            Date.now() - t.tServerMs > staleAfterMs || link.stale || link.state !== 'ONLINE') {
          throw sessionError('STALE_VALIDATION', 'Tidak ada sampel terkini dalam sesi');
        }
        const vIna = t.pack.voltageIna ?? (t.pack.voltageSource === 'ina_pack' ? t.pack.voltage : null);
        const iIna = t.current?.raw;
        const vRef = payload?.vRef;
        const iRef = payload?.iRef;
        if ((vRef == null && iRef == null) ||
            (vRef != null && (!Number.isFinite(vRef) || !Number.isFinite(vIna))) ||
            (iRef != null && (!Number.isFinite(iRef) || !Number.isFinite(iIna)))) {
          throw sessionError('INVALID_REFERENCE', 'Masukkan pembanding untuk kanal INA226 yang valid');
        }
        const entry = this.ctx.sessions.addValidation({
          vIna, vRef, iIna, iRef, note: typeof payload.note === 'string' ? payload.note : null
        });
        this.io.emit('validation', entry);
        return { entry };
      });

      action('event:acknowledge', (id) => {
        const ok = this.ctx.protection.acknowledge(id);
        if (ok) this.ctx.database?.acknowledgeEvent(id);
        this.io.emit('events', this.ctx.protection.getEvents());
        return { ok };
      });

      action('chart:full', () => ({ data: this.ctx.buffer.fullSnapshot() }));

      socket.on('disconnect', () => {
        log.info('socket', `klien terputus (${socket.id})`);
      });
    });
  }

  _active(expectedId) {
    const session = this.ctx.sessions.active;
    if (!session) throw sessionError('NO_SESSION', 'Tidak ada sesi aktif');
    if (expectedId != null && expectedId !== session.id) {
      throw sessionError('SESSION_CHANGED', 'Sesi sudah berganti. Muat ulang status sesi.');
    }
    return session;
  }

  /** Seluruh operasi start bersifat sinkron, sehingga klien lain tidak
   * dapat menyisipkan start kedua di tengah persiapan sebuah sesi.
   */
  startSession(metadata) {
    const { sessions, database, dataSource, protection, buffer } = this.ctx;
    if (sessions.active) throw sessionError('SESSION_ACTIVE', 'Sesi lain masih berjalan');
    const linkStatus = this.ctx.getLinkStatus();
    const session = sessions.start(metadata, {
      simulated: this.ctx.source === 'sim' || linkStatus.simulated === true,
      linkStatus,
      nextNumber: database?.nextSessionNumber?.()
    });
    // Hanya sesudah berhasil membuka CSV. Start yang ditolak tidak
    // memengaruhi integrator milik sesi lain.
    try {
      dataSource?.startSession?.(session);
      database?.startSession(sessions.getState());
    } catch (err) {
      try { dataSource?.stopSession?.(); }
      finally { sessions.cancelStart(); }
      throw err;
    }
    try {
      protection.resetSession();
      protection.setLoadRequested?.(false);
      buffer.clear();
    } catch (err) {
      this.stopSession('ABORTED');
      throw err;
    }
    this.lastTelemetry = null;
    this.io.emit('events', protection.getEvents());
    this.broadcastSession();
    return sessions.getState();
  }

  /** Satu jalur finalisasi untuk stop, abort dan shutdown. Upayakan
   * semua media penyimpanan meski sebagian gagal. Jangan ulangi stop.
   */
  stopSession(reason = 'MANUAL', expectedId) {
    this._active(expectedId);
    const { sessions, database, dataSource, protection } = this.ctx;
    const events = protection.getEvents();
    const link = this.ctx.getLinkStatus();
    let energy;
    const failures = [];
    try { energy = dataSource?.stopSession?.(); }
    catch (err) {
      failures.push('integrator');
      log.error('session', `Finalisasi energi gagal (${err.code || 'INTEGRATION'})`);
    }
    protection.setLoadRequested?.(false);
    const summary = sessions.stop(events, link, { reason, energy });
    summary.storageErrors.push(...failures);
    try { database?.stopSession(summary, summary.events); }
    catch (err) {
      summary.storageErrors.push('database');
      log.error('database', `Finalisasi ${summary.sessionId} gagal (${err.code || 'IO'})`);
    }
    if (summary.storageErrors.length) {
      this.broadcastNotice(`Sesi ${summary.sessionId} berhenti. Periksa ${summary.storageErrors.join(', ')}.`);
    }
    this.io.emit('summary', summary);
    this.broadcastSession();
    return summary;
  }

  buildSnapshot() {
    let sessions = [];
    let indexError = null;
    try { sessions = this.ctx.sessions.listSessions(); }
    catch (err) { indexError = err.message; }
    return {
      config: {
        cellCount: this.ctx.config.derived.cellCount,
        thresholds: this.ctx.config.thresholds,
        // Hanya-baca: dipakai UI untuk menampilkan cara kerja proteksi aktif.
        protection: this.ctx.config.protection,
        source: this.ctx.source,
        validation: {
          bmsDeviationWarnV: this.ctx.config.validation.bmsDeviationWarnV,
          currentSpreadWarn: this.ctx.config.validation.currentSpreadWarn
        },
        battery: this.ctx.config.battery,
        load: this.ctx.config.load,
        current: this.ctx.config.current,
        integration: this.ctx.config.integration,
        alarms: this.ctx.config.alarms,
        session: this.ctx.config.session,
        testPlan: this.ctx.config.testPlan,
        chart: this.ctx.config.chart,
        serial: {
          baudRate: this.ctx.config.serial.baudRate,
          expectedFirmware: this.ctx.config.meta.expectedFirmware
        },
        uncertainty: {
          deltaV: this.ctx.config.derived.deltaVUncertainty,
          cellV: this.ctx.config.derived.cellVoltageUncertainty
        },
        meta: this.ctx.config.meta
      },
      link: this.ctx.getLinkStatus(),
      telemetry: this.lastTelemetry,
      session: this.ctx.sessions.getState(),
      events: this.ctx.protection.getEvents(),
      chart: this.ctx.buffer.liveSnapshot(),
      sessions,
      indexError
    };
  }

  broadcastTelemetry(payload) {
    this.lastTelemetry = payload;
    this.io.emit('telemetry', payload);
  }

  broadcastLink(status) {
    this.io.emit('link', status);
  }

  broadcastSession() {
    this.io.emit('session', this.ctx.sessions.getState());
  }

  broadcastEvents(newEvents, closedEvents) {
    for (const e of newEvents) this.io.emit('event', { action: 'open', event: e });
    for (const e of closedEvents) this.io.emit('event', { action: 'close', event: e });
  }

  broadcastNotice(message) {
    this.io.emit('notice', { message, at: new Date().toISOString() });
  }
}

module.exports = { RealtimeHub };
