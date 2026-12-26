'use strict';

/**
 * Mencatat payload yang ditolak ke database tanpa membiarkan pengirim lain
 * di broker publik memenuhi penyimpanan. Payload di atas batas per menit
 * tetap dihitung, dan jumlahnya ditulis sebagai satu baris LOG_LIMITED.
 */

class RejectLog {
  /**
   * @param {object} database  menyediakan recordReject()
   * @param {{enabled:boolean, maxPerMinute:number}} options
   */
  constructor(database, { enabled = true, maxPerMinute = 60 } = {}) {
    this.database = database;
    this.enabled = enabled;
    this.maxPerMinute = maxPerMinute;
    this.windowStart = null;
    this.written = 0;
    this.suppressed = 0;
  }

  /** @returns {boolean} true bila tersimpan */
  record(entry, now = Date.now()) {
    if (!this.enabled) return false;
    if (this.windowStart === null || now - this.windowStart >= 60000 || now < this.windowStart) {
      this.flush(now);
      this.windowStart = now;
      this.written = 0;
    }
    if (this.written >= this.maxPerMinute) {
      this.suppressed++;
      return false;
    }
    this.written++;
    this.database.recordReject(entry);
    return true;
  }

  flush(now = Date.now()) {
    if (!this.suppressed) return;
    const count = this.suppressed;
    this.suppressed = 0;
    this.database.recordReject({ receivedAt: now, code: 'LOG_LIMITED', message: `${count} payload lain ditolak dan tidak disimpan karena melewati batas per menit.` });
  }
}

module.exports = { RejectLog };
