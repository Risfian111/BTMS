'use strict';

/**
 * Lapisan serial dengan reconnect otomatis.
 *
 * State machine (sesuai STEP 6):
 *   SEARCHING -> OPENING -> ONLINE
 *        ^                    |
 *        |                    v
 *        +----- WAITING <-----+
 *
 * Dashboard TIDAK BOLEH mati ketika Arduino dicabut. Server tetap
 * berjalan, nilai terakhir ditandai basi, dan sesi logging tidak
 * otomatis ditutup karena putus 10 detik tidak berarti pengujian
 * 150 menit harus dibatalkan.
 *
 * Catatan penting soal DTR: membuka port serial akan me-reset Arduino
 * Mega, sehingga akumulasi Ah/Wh di firmware kembali nol. Sambungkan
 * dashboard SEBELUM memulai discharge. Untuk menghilangkan perilaku ini,
 * potong jumper RESET-EN atau pasang kapasitor 10 uF antara RESET dan GND.
 */

const EventEmitter = require('events');
const { FrameSplitter } = require('./frame');
const log = require('../util/logger');

let SerialPort = null;
try {
  ({ SerialPort } = require('serialport'));
} catch (err) {
  log.warn('serial', 'Modul serialport tidak tersedia. Jalankan npm install, ' +
                     'atau gunakan SIM=1 untuk mode simulasi.');
}

class SerialLink extends EventEmitter {
  constructor(config) {
    super();
    this.cfg = config.serial;
    this.cellCount = config.derived.cellCount;

    this.splitter = new FrameSplitter({ verifyChecksum: this.cfg.verifyChecksum });
    this.port = null;
    this.state = 'SEARCHING';
    this.portPath = null;
    this.backoffIndex = 0;
    this.reconnectTimer = null;
    this.staleTimer = null;
    this.lastFrameAt = null;
    this.frameTimes = [];
    this.lastSeq = null;
    this.lostPackets = 0;
    this.stopped = false;
    this.simulated = false;
  }

  _setState(next, detail) {
    if (this.state === next) return;
    this.state = next;
    log.info('serial', `state -> ${next}${detail ? ' (' + detail + ')' : ''}`);
    this.emit('state', this.getStatus());
  }

  async _findPort() {
    if (this.cfg.path && this.cfg.path !== 'auto') return this.cfg.path;
    if (!SerialPort) return null;

    const ports = await SerialPort.list();
    const patterns = this.cfg.autoDetectPatterns;

    // Prioritaskan perangkat yang mengaku Arduino, baru cocokkan nama port.
    const byVendor = ports.find(
      (p) => (p.manufacturer || '').toLowerCase().includes('arduino')
    );
    if (byVendor) return byVendor.path;

    const byPattern = ports.find((p) =>
      patterns.some((pat) => p.path.includes(pat))
    );
    return byPattern ? byPattern.path : null;
  }

  async start() {
    if (!SerialPort) {
      this._setState('WAITING', 'modul serialport tidak ada');
      return;
    }
    this.stopped = false;
    await this._attempt();
  }

  async _attempt() {
    if (this.stopped) return;

    let path;
    try {
      path = await this._findPort();
    } catch (err) {
      log.error('serial', `gagal enumerasi port: ${err.message}`);
    }

    if (!path) {
      this._setState('SEARCHING');
      this._scheduleRetry();
      return;
    }

    this.portPath = path;
    this._setState('OPENING', path);

    this.port = new SerialPort(
      { path, baudRate: this.cfg.baudRate, autoOpen: false }
    );

    this.port.on('data', (chunk) => this._onData(chunk));
    this.port.on('error', (err) => {
      log.warn('serial', `error: ${err.message}`);
      this._teardown();
      this._scheduleRetry();
    });
    this.port.on('close', () => {
      if (this.stopped) return;
      log.warn('serial', 'port tertutup');
      this._teardown();
      this._scheduleRetry();
    });

    this.port.open((err) => {
      if (err) {
        log.warn('serial', `gagal membuka ${path}: ${err.message}`);
        this._teardown();
        this._scheduleRetry();
        return;
      }
      this.backoffIndex = 0;
      this.splitter.reset();
      log.info('serial', `terbuka pada ${path} @ ${this.cfg.baudRate}`);
      // Belum ONLINE. Status itu baru diberikan setelah frame sah pertama,
      // sehingga port yang terbuka tetapi salah baud tidak dilaporkan sehat.
      this._armStaleTimer();
    });
  }

  _scheduleRetry() {
    if (this.stopped || this.reconnectTimer) return;
    const backoff = this.cfg.reconnectBackoffMs;
    const delay = backoff[Math.min(this.backoffIndex, backoff.length - 1)];
    this.backoffIndex++;
    this._setState('WAITING', `retry ${delay} ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._attempt();
    }, delay);
  }

  _teardown() {
    if (this.staleTimer) { clearTimeout(this.staleTimer); this.staleTimer = null; }
    if (this.port) {
      this.port.removeAllListeners();
      if (this.port.isOpen) { try { this.port.close(() => {}); } catch (e) { /* noop */ } }
      this.port = null;
    }
  }

  _armStaleTimer() {
    if (this.staleTimer) clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => {
      this._setState('WAITING', 'tidak ada frame');
      this.emit('stale');
      this._scheduleRetry();
    }, this.cfg.staleAfterMs);
  }

  _onData(chunk) {
    const results = this.splitter.push(chunk);
    for (const r of results) {
      if (r.type === 'frame') {
        this._onFrame(r.payload);
      } else if (r.type === 'notice') {
        log.info('firmware', r.message);
        this.emit('notice', r.message);
      } else {
        this.emit('frameError', r);
      }
    }
  }

  _onFrame(payload) {
    const now = Date.now();
    this.lastFrameAt = now;
    this.frameTimes.push(now);
    if (this.frameTimes.length > 20) this.frameTimes.shift();

    this._setState('ONLINE');
    this._armStaleTimer();
    this.emit('frame', payload, now);
  }

  /** Dipanggil pipeline setelah parse, untuk menghitung paket hilang. */
  noteSequence(seq) {
    if (this.lastSeq !== null && seq > this.lastSeq + 1) {
      this.lostPackets += seq - this.lastSeq - 1;
    }
    this.lastSeq = seq;
  }

  getRateHz() {
    if (this.frameTimes.length < 2) return null;
    const span = this.frameTimes[this.frameTimes.length - 1] - this.frameTimes[0];
    return span > 0 ? (this.frameTimes.length - 1) / (span / 1000) : null;
  }

  getStatus() {
    const rate = this.getRateHz();
    return {
      state: this.state,
      port: this.portPath,
      simulated: this.simulated,
      rateHz: rate === null ? null : Math.round(rate * 100) / 100,
      lastFrameAt: this.lastFrameAt,
      stale: this.lastFrameAt !== null &&
             Date.now() - this.lastFrameAt > this.cfg.staleAfterMs,
      lostPackets: this.lostPackets,
      ...this.splitter.getStats()
    };
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this._teardown();
    this._setState('SEARCHING', 'dihentikan');
  }
}

module.exports = { SerialLink };
