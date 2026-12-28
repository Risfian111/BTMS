'use strict';

/**
 * Sinkronisasi waktu sampel perangkat ke jam server.
 *
 * ESP32 tidak memiliki RTC/NTP; payload hanya membawa uptime_ms (millis()
 * ESP32 saat snapshot CAN lengkap). Waktu terima di server mengandung
 * jitter jaringan (broker publik, ratusan ms) sehingga kurang tepat untuk
 * integrasi Ah/Wh.
 *
 * Estimasi waktu sampel:
 *   offset   = min( t_terima - uptime ) pada jendela W sampel terakhir
 *   t_sampel = uptime + offset
 * Nilai minimum menghilangkan sebagian besar keterlambatan jaringan karena
 * keterlambatan hanya dapat MENAMBAH (t_terima - uptime). Hasilnya tidak
 * pernah melebihi t_terima.
 *
 * Reboot perangkat (uptime turun) mereset jendela dan dilaporkan agar
 * pemanggil dapat memutus integrasi.
 */

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

class DeviceClock {
  /**
   * @param {object} [opts]
   * @param {number} [opts.windowSize=120]       jumlah sampel jendela min-filter
   * @param {number} [opts.maxOffsetJumpMs=5000]  lonjakan offset yang dianggap re-sinkron
   * @param {number} [opts.resyncSamples=10]      sampel berturut-turut sebelum offset naik diterima
   */
  constructor({ windowSize = 120, maxOffsetJumpMs = 5000, resyncSamples = 10 } = {}) {
    this.windowSize = windowSize;
    this.maxOffsetJumpMs = maxOffsetJumpMs;
    this.resyncSamples = resyncSamples;
    this.reset();
  }

  reset() {
    this.offsets = [];
    this.behind = 0;
    this.lastUptime = null;
    this.lastSampleMs = null;
    this.offsetMs = null;
  }

  /**
   * @param {number|null} uptimeMs     waktu perangkat (ms sejak boot)
   * @param {number} receivedMs        waktu terima server (ms epoch)
   * @returns {{tMs:number, basis:'device'|'server', offsetMs:(number|null),
   *            rebooted:boolean, resynced:boolean, latencyMs:(number|null)}}
   */
  map(uptimeMs, receivedMs) {
    if (!isFiniteNumber(uptimeMs) || uptimeMs < 0) {
      const tMs = this._monotonic(receivedMs);
      return { tMs, basis: 'server', offsetMs: null, rebooted: false, resynced: false, latencyMs: null };
    }

    let rebooted = false;
    let resynced = false;
    if (this.lastUptime !== null && uptimeMs + 1000 < this.lastUptime) {
      rebooted = true;
      this.offsets = [];
    }
    this.lastUptime = uptimeMs;

    const raw = receivedMs - uptimeMs;
    if (this.offsetMs !== null && Math.abs(raw - this.offsetMs) > this.maxOffsetJumpMs &&
        raw < this.offsetMs) {
      // Offset turun drastis (mis. jam server dikoreksi): sinkron ulang.
      resynced = true;
      this.offsets = [];
    }
    // Offset yang terus lebih besar berarti jam server dimajukan, bukan
    // keterlambatan jaringan. Tanpa ini semua sampel disebut kedaluwarsa
    // sampai jendela minimum terganti.
    this.behind = this.offsetMs !== null && raw - this.offsetMs > this.maxOffsetJumpMs ? this.behind + 1 : 0;
    if (this.behind >= this.resyncSamples) {
      resynced = true;
      this.offsets = this.offsets.slice(1 - this.resyncSamples);
      this.behind = 0;
    }
    this.offsets.push(raw);
    if (this.offsets.length > this.windowSize) this.offsets.shift();
    this.offsetMs = Math.min(...this.offsets);

    const tMs = this._monotonic(uptimeMs + this.offsetMs);
    return {
      tMs,
      basis: 'device',
      offsetMs: this.offsetMs,
      rebooted,
      resynced,
      latencyMs: receivedMs - tMs
    };
  }

  _monotonic(tMs) {
    const t = this.lastSampleMs !== null && tMs <= this.lastSampleMs ? this.lastSampleMs + 1 : tMs;
    this.lastSampleMs = t;
    return t;
  }
}

module.exports = { DeviceClock };
