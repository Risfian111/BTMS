'use strict';

/**
 * Simulator frame, HANYA untuk pengujian backend dan frontend tanpa hardware.
 *
 * Aktif hanya bila dijalankan dengan SIM=1. Status link akan membawa
 * simulated: true, dan dashboard WAJIB menampilkan pita peringatan
 * "MODE SIMULASI" sehingga tidak ada satu pun angka simulasi yang bisa
 * tersalin ke laporan tanpa disadari.
 *
 * Model yang dipakai sengaja sederhana dan bukan model baterai yang sahih:
 * penurunan tegangan linier dengan lutut di ujung, kenaikan temperatur
 * eksponensial menuju nilai tunak, plus noise. Cukup untuk menguji
 * pipeline, chart, dan alarm. Tidak boleh dipakai sebagai data penelitian.
 */

const EventEmitter = require('events');
const { FrameSplitter } = require('./frame');

class SerialSimulator extends EventEmitter {
  constructor(config, options = {}) {
    super();
    this.cfg = config;
    this.n = config.derived.cellCount;
    this.simulated = true;
    this.state = 'SEARCHING';

    this.setpoint = options.current || 8.8;      // A, discharge
    this.capacityAh = config.battery.capacityAh;

    // Simulator berjalan 1 Hz waktu nyata, dt = 1 detik.
    // TIDAK ADA faktor percepatan: bila waktu simulasi dipercepat,
    // integrasi Ah di server yang memakai jam dinding akan menyimpang
    // dari kurva tegangan simulator, dan pengujian menjadi tidak sahih.
    // Untuk menguji alarm di ujung discharge, pakai startDod.
    this.startDod = Math.min(0.99, Math.max(0, options.startDod || 0));

    this.seq = 0;
    this.elapsedSec = 0;
    this.consumedAh = this.startDod * config.battery.capacityAh;
    this.consumedWh = 0;
    this.timer = null;
    this.lastFrameAt = null;
    this.frameTimes = [];
    this.lostPackets = 0;
    this.lastSeq = null;

    // Ketidakseragaman antar sel agar delta-V tidak nol.
    this.cellBias = [0.004, -0.002, -0.008, 0.001, 0.003, 0.002];
    this.tempBias = [-0.6, 0.1, 0.4, 1.6, 0.2, -0.4];
  }

  _cellVoltage(dod) {
    // Plateau LiFePO4 sederhana: 3.38 V -> 3.20 V, lutut tajam di akhir.
    const base = 3.38 - 0.18 * dod - 0.9 * Math.pow(Math.max(0, dod - 0.9) / 0.1, 2);
    const sag = this.setpoint * 0.0025;
    return base - sag;
  }

  _temperature(t) {
    const rise = 9 * (1 - Math.exp(-t / 1800)) * (this.setpoint / 8.8);
    return 29.5 + rise;
  }

  start() {
    this.state = 'ONLINE';
    this.emit('state', this.getStatus());
    this.timer = setInterval(() => this.tick(), 1000);
  }

  /** Satu langkah simulasi. Dipisah agar dapat dipanggil langsung oleh tes. */
  tick() {
    {
      const dt = 1;                            // detik
      this.elapsedSec += dt;

      const current = -(this.setpoint + (Math.random() - 0.5) * 0.06);
      this.consumedAh += Math.abs(current) * (dt / 3600);

      const dod = Math.min(1, this.consumedAh / this.capacityAh);
      const vBase = this._cellVoltage(dod);
      const tBase = this._temperature(this.elapsedSec);

      const cells = [];
      const temps = [];
      for (let i = 0; i < this.n; i++) {
        cells.push(vBase + this.cellBias[i] + (Math.random() - 0.5) * 0.002);
        temps.push(tBase + this.tempBias[i] + (Math.random() - 0.5) * 0.15);
      }

      // Simulator memancarkan TEGANGAN SIMPUL KUMULATIF, persis seperti
      // yang dikirim firmware, agar pipeline diuji pada bentuk data asli.
      const vn = [];
      let acc = 0;
      for (let i = 0; i < this.n; i++) { acc += cells[i]; vn.push(acc); }

      const packV = acc;
      this.consumedWh += Math.abs(packV * current) * (dt / 3600);

      const payload = JSON.stringify({
        s: ++this.seq,
        t: Math.round(this.elapsedSec * 1000),
        vn: vn.map((v) => Number(v.toFixed(4))),
        i: Array.from({ length: this.n },
          () => Number((current + (Math.random() - 0.5) * 0.03).toFixed(3))),
        tc: temps.map((t) => Number(t.toFixed(2))),
        fv: 63, ft: 63, fi: 63,
        ah: Number(this.consumedAh.toFixed(4)),
        wh: Number(this.consumedWh.toFixed(3)),
        a: {
          ov: cells.some((c) => c >= this.cfg.thresholds.cellOverVoltage) ? 1 : 0,
          uv: cells.some((c) => c <= this.cfg.thresholds.cellUnderVoltage) ? 1 : 0,
          oc: Math.abs(current) >= this.cfg.thresholds.overCurrent ? 1 : 0,
          ot: temps.some((t) => t >= this.cfg.thresholds.overTemperature) ? 1 : 0
        },
        bms: { ok: 0 },
        lt: 40 + Math.round(Math.random() * 8)
      });

      const now = Date.now();
      this.lastFrameAt = now;
      this.frameTimes.push(now);
      if (this.frameTimes.length > 20) this.frameTimes.shift();

      this.emit('frame', payload, now);
    }
  }

  noteSequence(seq) {
    if (this.lastSeq !== null && seq > this.lastSeq + 1)
      this.lostPackets += seq - this.lastSeq - 1;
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
      port: 'SIMULATOR',
      simulated: true,
      rateHz: rate === null ? null : Math.round(rate * 100) / 100,
      lastFrameAt: this.lastFrameAt,
      stale: false,
      lostPackets: this.lostPackets,
      framesOk: this.seq,
      checksumErrors: 0,
      malformed: 0,
      notices: 0,
      bytesDropped: 0
    };
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.state = 'SEARCHING';
  }
}

module.exports = { SerialSimulator, FrameSplitter };
