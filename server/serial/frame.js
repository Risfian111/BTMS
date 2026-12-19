'use strict';

/**
 * Pemisah frame dari aliran byte serial.
 *
 * Format frame:  #<payload>*<XOR hex>\n
 * XOR dihitung atas seluruh karakter payload di antara '#' dan '*'.
 *
 * Baris yang diawali '!' adalah pesan informasi firmware (boot, dump BMS)
 * dan diteruskan sebagai notice, bukan telemetri.
 *
 * Modul ini sengaja tidak tahu apa-apa tentang isi JSON. Tugasnya hanya
 * memastikan sebuah baris utuh dan tidak rusak di jalur transmisi.
 */

const MAX_BUFFER = 8192;

class FrameSplitter {
  constructor(options = {}) {
    this.verifyChecksum = options.verifyChecksum !== false;
    this.buffer = '';
    this.stats = {
      framesOk: 0,
      checksumErrors: 0,
      malformed: 0,
      notices: 0,
      bytesDropped: 0
    };
  }

  static xorChecksum(payload) {
    let c = 0;
    for (let i = 0; i < payload.length; i++) c ^= payload.charCodeAt(i) & 0xff;
    return c;
  }

  /**
   * Memasukkan potongan data mentah.
   * Mengembalikan array hasil: { type: 'frame'|'notice'|'error', ... }
   */
  push(chunk) {
    this.buffer += chunk.toString('utf8');

    // Perlindungan terhadap aliran tanpa newline (perangkat salah baud).
    if (this.buffer.length > MAX_BUFFER) {
      this.stats.bytesDropped += this.buffer.length;
      this.buffer = '';
      return [{ type: 'error', reason: 'buffer_overflow' }];
    }

    const out = [];
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      const result = this._parseLine(line);
      if (result) out.push(result);
    }
    return out;
  }

  _parseLine(line) {
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;

    if (trimmed.startsWith('!')) {
      this.stats.notices++;
      return { type: 'notice', message: trimmed.slice(1) };
    }

    if (!trimmed.startsWith('#')) {
      this.stats.malformed++;
      return { type: 'error', reason: 'no_start_delimiter', raw: trimmed.slice(0, 80) };
    }

    const star = trimmed.lastIndexOf('*');
    if (star === -1) {
      this.stats.malformed++;
      return { type: 'error', reason: 'no_checksum_delimiter', raw: trimmed.slice(0, 80) };
    }

    const payload = trimmed.slice(1, star);
    const given = trimmed.slice(star + 1);

    if (this.verifyChecksum) {
      const expected = FrameSplitter.xorChecksum(payload);
      const parsed = parseInt(given, 16);
      if (Number.isNaN(parsed) || parsed !== expected) {
        this.stats.checksumErrors++;
        return {
          type: 'error',
          reason: 'checksum_mismatch',
          expected: expected.toString(16).toUpperCase(),
          received: given
        };
      }
    }

    this.stats.framesOk++;
    return { type: 'frame', payload };
  }

  reset() {
    this.buffer = '';
  }

  getStats() {
    return { ...this.stats };
  }
}

module.exports = { FrameSplitter };
