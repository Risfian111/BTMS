'use strict';

/**
 * Deteksi duplikat payload telemetri.
 *
 * Kunci: (deviceId, bootId, seq, uptimeMs) dalam jendela waktu
 * ingest.dedupeWindowMs (default 10 s, diukur pada waktu terima server).
 *
 * bootId WAJIB ikut di kunci: uptime ESP32 mulai ulang ±3,6 s setiap
 * reboot sehingga pasangan (seq, uptime) dapat berulang secara sah lintas
 * boot (349 grup bentrok di DB lama). bootId dinaikkan oleh adapter setiap
 * kali reboot terdeteksi, sehingga tabrakan lintas reboot tidak dianggap
 * duplikat.
 *
 * Kelas ini murni (tanpa I/O, tanpa jam global) agar deterministik saat
 * replay dari raw_frames.
 */

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

class Deduplicator {
  /**
   * @param {object} [opts]
   * @param {number} [opts.windowMs=10000]
   */
  constructor({ windowMs = 10000 } = {}) {
    if (!(windowMs > 0)) throw new RangeError('windowMs harus > 0');
    this.windowMs = windowMs;
    this.reset();
  }

  reset() {
    this.seen = new Map();   // key -> receivedMs terakhir dicatat
    this.queue = [];         // [key, receivedMs] urut pencatatan, untuk pemangkasan
    this.head = 0;
    this.latestMs = null;
    this.duplicates = 0;
  }

  static key(deviceId, bootId, seq, uptimeMs) {
    const dev = typeof deviceId === 'string' ? deviceId : '';
    const up = isFiniteNumber(uptimeMs) ? String(uptimeMs) : '-';
    const s = isFiniteNumber(seq) ? String(seq) : '-';
    return `${dev}|${bootId}|${s}|${up}`;
  }

  /** True bila kunci sudah tercatat dalam jendela waktu (tanpa mencatat). */
  isDuplicate(key, receivedMs) {
    const t = this.seen.get(key);
    if (t === undefined) return false;
    return Math.abs(receivedMs - t) <= this.windowMs;
  }

  /** Catat kunci sebagai sudah diterima. */
  record(key, receivedMs) {
    this.seen.set(key, receivedMs);
    this.queue.push([key, receivedMs]);
    if (this.latestMs === null || receivedMs > this.latestMs) this.latestMs = receivedMs;
    this._prune();
  }

  /**
   * Periksa lalu catat. Duplikat tidak memperbarui waktu catatan (jendela
   * dihitung dari kemunculan pertama).
   * @returns {boolean} true bila duplikat
   */
  check(key, receivedMs) {
    if (this.isDuplicate(key, receivedMs)) {
      this.duplicates++;
      return true;
    }
    this.record(key, receivedMs);
    return false;
  }

  _prune() {
    const limit = this.latestMs - this.windowMs;
    while (this.head < this.queue.length && this.queue[this.head][1] < limit) {
      const [key, t] = this.queue[this.head];
      if (this.seen.get(key) === t) this.seen.delete(key);
      this.head++;
    }
    // Pemadatan berkala agar array tidak tumbuh tanpa batas.
    if (this.head > 1024 && this.head * 2 > this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }

  get size() {
    return this.seen.size;
  }
}

module.exports = { Deduplicator };
