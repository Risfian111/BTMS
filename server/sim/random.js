'use strict';

/**
 * Generator bilangan acak ber-seed untuk simulator.
 *
 * Simulator harus DETERMINISTIK untuk seed yang sama agar uji dapat diulang
 * dan agar state dapat dipersist lalu dilanjutkan setelah restart server.
 * Math.random() tidak dapat di-seed maupun disimpan, sehingga dipakai
 * mulberry32 (state 32-bit tunggal, mudah diserialisasi ke JSON).
 *
 * Derau yang dihasilkan di sini hanya untuk meniru ketidaksempurnaan sensor
 * pada DATA SIMULASI; tidak pernah dicampurkan ke data eksperimen.
 */

function normalizeSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) return (Math.floor(Math.abs(seed)) >>> 0) || 1;
  if (typeof seed === 'string' && seed.length > 0) {
    // FNV-1a 32-bit agar seed teks (mis. nama skenario) stabil.
    let h = 0x811c9dc5;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h || 1;
  }
  return 1;
}

class SeededRandom {
  /** @param {number|string} seed */
  constructor(seed = 1) {
    this.state = normalizeSeed(seed);
    this.spareNormal = null;
  }

  /** Bilangan seragam [0, 1). */
  next() {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Seragam [min, max). */
  uniform(min, max) {
    return min + (max - min) * this.next();
  }

  /** Bilangan bulat seragam [min, max] (inklusif). */
  int(min, max) {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** true dengan peluang p (0..1). */
  chance(p) {
    if (!(p > 0)) return false;
    if (p >= 1) return true;
    return this.next() < p;
  }

  /** Normal standar (Box-Muller), dikalikan sigma. */
  normal(sigma = 1) {
    if (!(sigma > 0)) return 0;
    if (this.spareNormal !== null) {
      const v = this.spareNormal;
      this.spareNormal = null;
      return v * sigma;
    }
    let u = 0;
    while (u <= Number.EPSILON) u = this.next();
    const v = this.next();
    const mag = Math.sqrt(-2 * Math.log(u));
    this.spareNormal = mag * Math.sin(2 * Math.PI * v);
    return mag * Math.cos(2 * Math.PI * v) * sigma;
  }

  toState() {
    return { state: this.state, spareNormal: this.spareNormal };
  }

  static fromState(s) {
    const r = new SeededRandom(1);
    if (s && Number.isInteger(s.state)) r.state = s.state >>> 0;
    r.spareNormal = s && typeof s.spareNormal === 'number' && Number.isFinite(s.spareNormal) ? s.spareNormal : null;
    return r;
  }
}

module.exports = { SeededRandom, normalizeSeed };
