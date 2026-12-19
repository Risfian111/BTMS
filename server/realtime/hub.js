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

      socket.on('session:start', (payload, ack) => {
        try {
          const s = this.ctx.sessions.start(payload, {
            simulated: this.ctx.getLinkStatus().simulated
          });
          this.ctx.protection.resetSession();
          this.ctx.protection.setExpectedCurrent(s.metadata.currentSetpoint);
          this.ctx.buffer.clear();
          this._db('startSession', this.ctx.sessions.getState());
          this.broadcastSession();
          if (ack) ack({ ok: true, session: this.ctx.sessions.getState() });
        } catch (err) {
          if (ack) ack({ ok: false, error: err.message, code: err.code });
        }
      });

      socket.on('session:stop', (_payload, ack) => {
        try {
          const summary = this.ctx.sessions.stop(
            this.ctx.protection.getEvents(),
            this.ctx.getLinkStatus()
          );
          this.ctx.protection.setExpectedCurrent(null);
          this._db('stopSession', summary, summary.events);
          this.io.emit('summary', summary);
          this.broadcastSession();
          if (ack) ack({ ok: true, summary });
        } catch (err) {
          if (ack) ack({ ok: false, error: err.message, code: err.code });
        }
      });

      socket.on('validation:record', (payload, ack) => {
        try {
          const t = this.lastTelemetry;
          const entry = this.ctx.sessions.addValidation({
            vIna: payload.vIna ?? (t ? t.pack.voltage : null),
            vRef: payload.vRef,
            iIna: payload.iIna ?? (t ? t.pack.current : null),
            iRef: payload.iRef,
            note: payload.note
          });
          this.io.emit('validation', entry);
          if (ack) ack({ ok: true, entry });
        } catch (err) {
          if (ack) ack({ ok: false, error: err.message, code: err.code });
        }
      });

      socket.on('event:acknowledge', (id, ack) => {
        const ok = this.ctx.protection.acknowledge(id);
        if (ok) this._db('acknowledgeEvent', id);
        this.io.emit('events', this.ctx.protection.getEvents());
        if (ack) ack({ ok });
      });

      socket.on('chart:full', (_payload, ack) => {
        if (ack) ack({ ok: true, data: this.ctx.buffer.fullSnapshot() });
      });

      socket.on('disconnect', () => {
        log.info('socket', `klien terputus (${socket.id})`);
      });
    });
  }

  /** Tulis ke database tanpa menggagalkan aksi sesi bila database bermasalah. */
  _db(method, ...args) {
    try {
      this.ctx.database?.[method](...args);
    } catch (err) {
      log.error('database', `${method} gagal: ${err.message}`);
    }
  }

  buildSnapshot() {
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
      sessions: this.ctx.sessions.listSessions()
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
