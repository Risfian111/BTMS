'use strict';

/**
 * Ring buffer sampel di sisi server.
 *
 * Dua peran:
 *   1. Menyediakan snapshot untuk klien yang membuka dashboard di tengah
 *      pengujian, sehingga chart langsung terisi riwayat alih-alih kosong.
 *   2. Menyediakan tampilan sesi penuh yang sudah di-downsample.
 *
 * Kapasitas dibatasi chart.serverBufferSec (default 3 jam @1 Hz = 10800
 * sampel). Dengan 25 angka per sampel, konsumsi memorinya ada di orde
 * beberapa megabyte, jauh di bawah batas wajar untuk laptop pengujian.
 */

const stats = require('../util/stats');

class SampleBuffer {
  constructor(config) {
    this.cfg = config;
    this.capacity = config.chart.serverBufferSec;
    this.n = config.derived.cellCount;
    this.items = [];
  }

  clear() {
    this.items = [];
  }

  /** Menyimpan bentuk ringkas, bukan objek telemetri penuh. */
  push(d) {
    this.items.push({
      t: d.tServerMs,
      cv: d.cells.map((c) => c.voltage),
      ct: d.cells.map((c) => c.temperature),
      pv: d.pack.voltage,
      pi: d.pack.current,
      pw: d.pack.power,
      ah: d.pack.ahSession,
      soc: d.pack.socIndicative,
      tmin: d.temp.min,
      tmax: d.temp.max,
      tavg: d.temp.avg,
      dv: d.voltage.delta
    });
    if (this.items.length > this.capacity) {
      this.items.splice(0, this.items.length - this.capacity);
    }
  }

  _slice(windowSec) {
    if (!windowSec) return this.items;
    const cutoff = Date.now() - windowSec * 1000;
    let i = this.items.length - 1;
    while (i >= 0 && this.items[i].t >= cutoff) i--;
    return this.items.slice(i + 1);
  }

  /**
   * @param {string[]} keys  nama series, mis. ['pv','pi'] atau ['cv0'..'cv5']
   * @param {object} opts    { windowSec, downsampleTo }
   */
  series(keys, opts = {}) {
    const source = this._slice(opts.windowSec);
    const out = {};

    for (const key of keys) {
      const m = key.match(/^(cv|ct)(\d)$/);
      let points;
      if (m) {
        const idx = Number(m[2]);
        const field = m[1];
        points = source.map((s) => ({ x: s.t, y: s[field][idx] }));
      } else {
        points = source.map((s) => ({ x: s.t, y: s[key] === undefined ? null : s[key] }));
      }

      out[key] = opts.downsampleTo && points.length > opts.downsampleTo
        ? stats.downsampleLTTB(points, opts.downsampleTo)
        : points;
    }

    return { count: source.length, series: out };
  }

  /** Data untuk klien baru: jendela live penuh resolusi. */
  liveSnapshot() {
    const keys = [
      'pv', 'pi', 'pw', 'soc', 'tmin', 'tmax', 'tavg', 'dv',
      ...Array.from({ length: this.n }, (_, i) => `cv${i}`),
      ...Array.from({ length: this.n }, (_, i) => `ct${i}`)
    ];
    return this.series(keys, { windowSec: this.cfg.chart.liveWindowSec });
  }

  /** Data sesi penuh, diringkas agar chart tetap ringan. */
  fullSnapshot() {
    const keys = [
      'pv', 'pi', 'pw', 'soc', 'tmin', 'tmax', 'tavg', 'dv',
      ...Array.from({ length: this.n }, (_, i) => `cv${i}`),
      ...Array.from({ length: this.n }, (_, i) => `ct${i}`)
    ];
    return this.series(keys, { downsampleTo: this.cfg.chart.downsampleTarget });
  }

  size() {
    return this.items.length;
  }
}

module.exports = { SampleBuffer };
