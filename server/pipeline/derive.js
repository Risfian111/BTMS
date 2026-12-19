'use strict';

/**
 * Tahap 4 pipeline: menghitung besaran turunan.
 *
 * DUA KEPUTUSAN INTI ADA DI FILE INI.
 *
 * 1. TEGANGAN SEL = SELISIH DUA SIMPUL BERURUTAN
 *    Enam INA226 berbagi GND yang sama (TCA9548A tidak memberi isolasi
 *    galvanik), sehingga VBUS INA226 #n membaca potensial simpul n
 *    terhadap negatif pack, bukan tegangan sel n.
 *      Vsel[0] = Vnode[0]
 *      Vsel[n] = Vnode[n] - Vnode[n-1]
 *      Vpack   = Vnode[terakhir]
 *    Konsekuensi metrologis: ketidakpastian tegangan sel adalah
 *    u_node * sqrt(2) karena merupakan hasil pengurangan dua pengukuran.
 *    Nilai itu ikut dilaporkan agar delta-V tidak diklaim lebih presisi
 *    daripada yang sebenarnya.
 *
 * 2. ARUS = MEDIAN DARI ENAM KANAL
 *    Enam shunt terpasang seri pada string 6S, sehingga arus yang
 *    melewatinya identik secara fisika. Enam pembacaan itu redundan,
 *    bukan enam arus berbeda. Median lebih tahan terhadap satu kanal
 *    rusak dibanding rata-rata, dan sebaran antar kanal dipakai sebagai
 *    indikator kesehatan sensor yang berjalan otomatis sepanjang sesi.
 */

const stats = require('../util/stats');

class Deriver {
  constructor(config) {
    this.cfg = config;
    this.n = config.derived.cellCount;
    this.cal = config.calibration;

    this.sessionAh = 0;
    this.sessionWh = 0;
    this.lastIntegrationMs = null;
    this.sessionActive = false;
  }

  startSession() {
    this.sessionAh = 0;
    this.sessionWh = 0;
    this.lastIntegrationMs = null;
    this.sessionActive = true;
  }

  stopSession() {
    this.sessionActive = false;
  }

  _applyNodeCalibration(nodeVoltage) {
    return nodeVoltage.map((v, i) =>
      v === null ? null : v * this.cal.nodeGain[i] + this.cal.nodeOffsetV[i]
    );
  }

  _applyCurrentCalibration(channelCurrent) {
    return channelCurrent.map((v, i) =>
      v === null ? null : v * this.cal.currentGain[i] + this.cal.currentOffsetA[i]
    );
  }

  _applyTempCalibration(temperature) {
    return temperature.map((v, i) =>
      v === null ? null : v + this.cal.temperatureOffsetC[i]
    );
  }

  /** Vsel[n] = Vnode[n] - Vnode[n-1]; null bila salah satu simpul tidak sah. */
  _deriveCellVoltage(node) {
    const out = new Array(this.n).fill(null);
    for (let i = 0; i < this.n; i++) {
      if (node[i] === null) continue;
      if (i === 0) out[0] = node[0];
      else if (node[i - 1] !== null) out[i] = node[i] - node[i - 1];
    }
    return out;
  }

  _integrateEnergy(current, power, tServerMs) {
    if (!this.sessionActive) return;
    if (this.lastIntegrationMs === null) { this.lastIntegrationMs = tServerMs; return; }

    const dtHour = (tServerMs - this.lastIntegrationMs) / 3600000;
    this.lastIntegrationMs = tServerMs;

    if (current === null) return;
    // Deadband mencegah noise di sekitar nol terakumulasi menjadi drift SoC.
    if (Math.abs(current) < this.cfg.protection.tripCurrentDeadband) return;

    this.sessionAh += Math.abs(current) * dtHour;
    if (power !== null) this.sessionWh += Math.abs(power) * dtHour;
  }

  derive(v) {
    const n = this.n;

    const node = this._applyNodeCalibration(v.nodeVoltage);
    const channelCurrent = this._applyCurrentCalibration(v.channelCurrent);
    const temperature = this._applyTempCalibration(v.temperature);

    const cellVoltage = this._deriveCellVoltage(node);
    const packVoltage = node[n - 1];

    const current = stats.median(channelCurrent);
    const currentSpread = stats.spread(channelCurrent);
    const power = (packVoltage !== null && current !== null)
      ? packVoltage * current : null;

    this._integrateEnergy(current, power, v.tServerMs);

    const socIndicative = Math.max(
      0,
      Math.min(100, 100 - (this.sessionAh / this.cfg.battery.capacityAh) * 100)
    );

    const vMin = stats.minWithIndex(cellVoltage);
    const vMax = stats.maxWithIndex(cellVoltage);
    const tMin = stats.minWithIndex(temperature);
    const tMax = stats.maxWithIndex(temperature);

    const deltaV = (vMin && vMax) ? vMax.value - vMin.value : null;

    // Perbandingan terhadap JK BMS: sumber independen untuk tabel akurasi.
    const bmsDeviation = cellVoltage.map((cv, i) => {
      const bv = v.bms.cellVoltage[i];
      return (cv === null || bv === null) ? null : cv - bv;
    });
    const maxBmsDeviation = stats.max(bmsDeviation.map((d) => (d === null ? null : Math.abs(d))));

    const warnings = [...v.warnings];
    if (currentSpread !== null && currentSpread > this.cfg.validation.currentSpreadWarn) {
      warnings.push({
        code: 'current_spread_high',
        message: `Sebaran arus antar kanal ${currentSpread.toFixed(2)} A. ` +
                 'Periksa kalibrasi atau koneksi shunt.'
      });
    }
    if (maxBmsDeviation !== null && maxBmsDeviation > this.cfg.validation.bmsDeviationWarnV) {
      warnings.push({
        code: 'bms_deviation_high',
        message: `Selisih INA226 terhadap JK BMS mencapai ${maxBmsDeviation.toFixed(3)} V.`
      });
    }

    const ahDeviationPct = (v.ahArduino && this.sessionAh > 0.1)
      ? ((this.sessionAh - v.ahArduino) / v.ahArduino) * 100 : null;

    return {
      seq: v.seq,
      tArduino: v.tArduino,
      tServerMs: v.tServerMs,

      cells: cellVoltage.map((cv, i) => ({
        index: i + 1,
        voltage: stats.round(cv, 4),
        voltageValid: cv !== null,
        nodeVoltage: stats.round(node[i], 4),
        temperature: stats.round(temperature[i], 2),
        temperatureValid: temperature[i] !== null,
        channelCurrent: stats.round(channelCurrent[i], 3),
        bmsVoltage: stats.round(v.bms.cellVoltage[i], 3),
        bmsDeviation: stats.round(bmsDeviation[i], 4)
      })),

      pack: {
        voltage: stats.round(packVoltage, 4),
        current: stats.round(current, 3),
        currentSpread: stats.round(currentSpread, 3),
        power: stats.round(power, 2),
        ahSession: stats.round(this.sessionAh, 4),
        whSession: stats.round(this.sessionWh, 3),
        ahArduino: stats.round(v.ahArduino, 4),
        whArduino: stats.round(v.whArduino, 3),
        ahDeviationPct: stats.round(ahDeviationPct, 2),
        socIndicative: stats.round(socIndicative, 1),
        valid: packVoltage !== null && current !== null
      },

      voltage: {
        min: vMin ? stats.round(vMin.value, 4) : null,
        minCell: vMin ? vMin.index + 1 : null,
        max: vMax ? stats.round(vMax.value, 4) : null,
        maxCell: vMax ? vMax.index + 1 : null,
        delta: stats.round(deltaV, 4),
        deltaUncertainty: stats.round(this.cfg.derived.deltaVUncertainty, 4),
        cellUncertainty: stats.round(this.cfg.derived.cellVoltageUncertainty, 4)
      },

      temp: {
        min: tMin ? stats.round(tMin.value, 2) : null,
        minSensor: tMin ? tMin.index + 1 : null,
        max: tMax ? stats.round(tMax.value, 2) : null,
        maxSensor: tMax ? tMax.index + 1 : null,
        avg: stats.round(stats.mean(temperature), 2)
      },

      bms: {
        online: v.bms.online,
        soc: v.bms.soc,
        current: stats.round(v.bms.current, 2),
        tmin: v.bms.tmin,
        tmax: v.bms.tmax,
        statusBits: v.bms.statusBits,
        maxDeviationV: stats.round(maxBmsDeviation, 4)
      },

      arduinoAlarms: v.arduinoAlarms,
      validMask: v.validMask,
      loopTimeMs: v.loopTimeMs,
      warnings
    };
  }
}

module.exports = { Deriver };
