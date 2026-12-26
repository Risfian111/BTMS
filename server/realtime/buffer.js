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
      tr: d.cells.map((c) => c.temperatureRaw ?? null),
      tf: d.cells.map((c) => c.temperatureFiltered ?? null),
      pv: d.pack.voltage,
      vi: d.pack.voltageIna,
      vb: d.pack.cellSumBms,
      pi: d.pack.current,
      // Ketiga kanal arus memakai konvensi yang sama: discharge positif.
      ia: d.current?.rawNormalized,
      ie: d.current?.compensatedNormalized,
      ib: d.current?.bms,
      pw: d.pack.power,
      ah: d.pack.ahSession,
      wh: d.pack.whSession,
      dt: d.temp.delta,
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
      const m = key.match(/^(cv|ct|tr|tf)(\d)$/);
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

  _seriesKeys() {
    return [
      'pv', 'vi', 'vb', 'pi', 'ia', 'ie', 'ib', 'pw', 'ah', 'wh', 'soc', 'tmin', 'tmax', 'tavg', 'dv', 'dt',
      ...['cv', 'ct', 'tr', 'tf'].flatMap(key => Array.from({ length: this.n }, (_, i) => key + i))
    ];
  }

  /** Data untuk klien baru: jendela live penuh resolusi. */
  liveSnapshot() {
    return this.series(this._seriesKeys(), { windowSec: this.cfg.chart.liveWindowSec });
  }

  /** Data sesi penuh, diringkas agar chart tetap ringan. */
  fullSnapshot() {
    return this.series(this._seriesKeys(), { downsampleTo: this.cfg.chart.downsampleTarget });
  }

  size() {
    return this.items.length;
  }
}

module.exports = { SampleBuffer };
