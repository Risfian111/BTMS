'use strict';

/**
 * Tahap 3 pipeline: menilai kewajaran data.
 *
 * Prinsip yang dipegang seluruh sistem:
 *   Data yang tidak sah menjadi null dan ditandai, TIDAK berdegradasi ke 0.
 *   Angka 0.00 V yang tampil merah akan memicu alarm undervoltage palsu
 *   dan mengotori log event sepanjang pengujian 150 menit.
 *
 * Pemeriksaan monotonisitas simpul adalah uji yang khas untuk topologi ini:
 * pada rangkaian seri, potensial simpul terhadap negatif pack MUSTAHIL
 * menurun. Bila vnode[3] < vnode[2], itu bukan kondisi baterai melainkan
 * kegagalan pembacaan I2C, dan tidak akan tertangkap oleh cek rentang biasa.
 */

class Validator {
  constructor(config) {
    this.cfg = config;
    this.n = config.derived.cellCount;
    this.prev = null;          // sampel sah sebelumnya, untuk uji laju
    this.stats = {
      rejectedNode: 0,
      rejectedTemp: 0,
      rejectedCurrent: 0,
      monotonicFailures: 0,
      rateFailures: 0
    };
  }

  validate(raw, tServerMs) {
    const v = this.cfg.validation;
    const n = this.n;

    const flags = {
      node: new Array(n).fill(true),
      temp: new Array(n).fill(true),
      current: new Array(n).fill(true)
    };
    const warnings = [];

    const nodeVoltage = [...raw.nodeVoltage];
    const temperature = [...raw.temperature];
    const channelCurrent = [...raw.channelCurrent];

    // -- Rentang tegangan simpul ---------------------------------------------
    for (let i = 0; i < n; i++) {
      const val = nodeVoltage[i];
      if (val === null || val < v.nodeVoltage.min || val > v.nodeVoltage.max) {
        if (val !== null) this.stats.rejectedNode++;
        nodeVoltage[i] = null;
        flags.node[i] = false;
      }
    }

    // -- Monotonisitas simpul -------------------------------------------------
    if (v.requireMonotonicNodes) {
      let monotonic = true;
      for (let i = 1; i < n; i++) {
        if (nodeVoltage[i] === null || nodeVoltage[i - 1] === null) continue;
        // Toleransi kecil untuk noise pengukuran di sekitar batas.
        if (nodeVoltage[i] < nodeVoltage[i - 1] - 0.05) {
          monotonic = false;
          break;
        }
      }
      if (!monotonic) {
        this.stats.monotonicFailures++;
        warnings.push({
          code: 'node_not_monotonic',
          message: 'Tegangan simpul tidak menaik. Indikasi kegagalan kanal I2C ' +
                   'atau salah pemetaan kanal TCA9548A.'
        });
        for (let i = 0; i < n; i++) { nodeVoltage[i] = null; flags.node[i] = false; }
      }
    }

    // -- Temperatur: rentang dan laju perubahan ------------------------------
    const dtSec = this.prev ? (tServerMs - this.prev.tServerMs) / 1000 : null;

    for (let i = 0; i < n; i++) {
      const val = temperature[i];
      if (val === null || val < v.temperature.min || val > v.temperature.max) {
        if (val !== null) this.stats.rejectedTemp++;
        temperature[i] = null;
        flags.temp[i] = false;
        continue;
      }
      if (dtSec && dtSec > 0 && this.prev.temperature[i] !== null) {
        const rate = Math.abs(val - this.prev.temperature[i]) / dtSec;
        if (rate > v.temperature.maxRateCPerSec) {
          this.stats.rateFailures++;
          temperature[i] = null;
          flags.temp[i] = false;
          warnings.push({
            code: 'temp_rate_exceeded',
            message: `Sensor ${i + 1}: lonjakan ${rate.toFixed(1)} degC/s ditolak.`
          });
        }
      }
    }

    // -- Arus ------------------------------------------------------------------
    for (let i = 0; i < n; i++) {
      const val = channelCurrent[i];
      if (val === null || val < v.current.min || val > v.current.max) {
        if (val !== null) this.stats.rejectedCurrent++;
        channelCurrent[i] = null;
        flags.current[i] = false;
      }
    }

    // -- BMS: hanya diperiksa rentangnya, tidak pernah dibuang diam-diam -------
    const bmsCellVoltage = raw.bms.cellVoltage.map((val) => {
      if (val === null) return null;
      return (val < v.cellVoltage.min || val > v.cellVoltage.max) ? null : val;
    });

    const result = {
      seq: raw.seq,
      tArduino: raw.tArduino,
      tServerMs,
      nodeVoltage,
      channelCurrent,
      temperature,
      flags,
      warnings,
      ahArduino: raw.ahArduino,
      whArduino: raw.whArduino,
      arduinoAlarms: raw.arduinoAlarms,
      bms: { ...raw.bms, cellVoltage: bmsCellVoltage },
      loopTimeMs: raw.loopTimeMs,
      validMask: {
        node: flags.node.reduce((m, ok, i) => (ok ? m | (1 << i) : m), 0),
        temp: flags.temp.reduce((m, ok, i) => (ok ? m | (1 << i) : m), 0),
        current: flags.current.reduce((m, ok, i) => (ok ? m | (1 << i) : m), 0)
      }
    };

    this.prev = { tServerMs, temperature };
    return result;
  }

  getStats() {
    return { ...this.stats };
  }
}

module.exports = { Validator };
