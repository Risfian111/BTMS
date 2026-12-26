'use strict';

/**
 * Akumulator ringkasan sesi.
 *
 * Diperbarui setiap sampel dengan biaya tetap, sehingga ringkasan tersedia
 * begitu sesi dihentikan tanpa membaca ulang CSV.
 *
 * Nilai yang tidak valid tidak ikut dihitung dan jumlahnya dilaporkan.
 * Statistik lengkap per fase pengujian ada di ekspor Excel.
 */

/** Rata-rata dan simpangan baku berjalan (metode Welford). */
class Running {
  constructor() {
    this.n = 0;
    this.invalid = 0;
    this.mean = 0;
    this.m2 = 0;
    this.min = null;
    this.max = null;
  }

  add(x) {
    if (!Number.isFinite(x)) { this.invalid++; return; }
    this.n++;
    const d = x - this.mean;
    this.mean += d / this.n;
    this.m2 += d * (x - this.mean);
    if (this.min === null || x < this.min) this.min = x;
    if (this.max === null || x > this.max) this.max = x;
  }

  result(digits) {
    return {
      avg: round(this.n ? this.mean : null, digits), std: round(this.n > 1 ? Math.sqrt(this.m2 / (this.n - 1)) : null, digits),
      min: round(this.min, digits), max: round(this.max, digits), valid: this.n, invalid: this.invalid
    };
  }
}

function round(v, digits) {
  return v === null || v === undefined ? null : Math.round(v * 10 ** digits) / 10 ** digits;
}

const count = (store, key) => { store[key] = (store[key] || 0) + 1; };

class SessionSummary {
  constructor(config) {
    this.cfg = config;
    this.reset();
  }

  reset() {
    this.count = 0;
    this.deltaUncertainty = null;
    this.current = new Running();
    this.channels = { raw: new Running(), est: new Running(), bms: new Running() };
    this.power = new Running();
    this.spread = new Running();
    this.cellV = { min: null, minCell: null, minAt: null, max: null, maxCell: null, deltaMax: null };
    this.packV = { start: null, end: null };
    this.temp = { max: null, maxSensor: null, avg: new Running() };
    this.sensors = Array.from({ length: this.cfg.derived.cellCount }, (_, i) => ({
      index: i + 1, temperature: new Running(), voltage: new Running(), fault: 0, uncertain: 0, spikes: null, rise: null
    }));
    this.bms = { onlineCount: 0, maxDeviation: null, tripCount: 0, tripSamples: 0, tripDurationS: 0, lastTripMs: null };
    this.energy = { ah: null, wh: null, ahArduino: null };
    this.quality = {};
    this.warnings = {};
    this.states = {};
    this.directions = {};
    this.validations = [];
  }

  _trackMax(store, key, value, extraKey, extraValue) {
    if (value === null || value === undefined) return;
    if (store[key] === null || value > store[key]) {
      store[key] = value;
      if (extraKey) store[extraKey] = extraValue;
    }
  }

  update(d, status) {
    this.count++;
    this.deltaUncertainty = d.voltage.deltaUncertainty ?? null;

    this.current.add(d.pack.current);
    this.channels.raw.add(d.current?.rawNormalized);
    this.channels.est.add(d.current?.compensatedNormalized);
    this.channels.bms.add(d.current?.bms);
    if (Number.isFinite(d.pack.currentSpread)) this.spread.add(d.pack.currentSpread);
    this.power.add(d.pack.power);

    if (d.pack.voltage !== null) {
      this.packV.start ??= d.pack.voltage;
      this.packV.end = d.pack.voltage;
    }
    if (d.voltage.min !== null && (this.cellV.min === null || d.voltage.min < this.cellV.min)) {
      this.cellV.min = d.voltage.min;
      this.cellV.minCell = d.voltage.minCell;
      this.cellV.minAt = new Date(d.tServerMs).toISOString();
    }
    this._trackMax(this.cellV, 'max', d.voltage.max, 'maxCell', d.voltage.maxCell);
    this._trackMax(this.cellV, 'deltaMax', d.voltage.delta);

    this.temp.avg.add(d.temp.avg);
    this._trackMax(this.temp, 'max', d.temp.max, 'maxSensor', d.temp.maxSensor);
    for (const c of d.cells) {
      const s = this.sensors[c.index - 1];
      if (!s) continue;
      s.voltage.add(c.voltageValid === false ? null : c.voltage);
      s.temperature.add(c.temperatureValid === false ? null : c.temperature);
      if (c.temperatureStatus === 'SENSOR_FAULT') s.fault++;
      if (c.temperatureStatus === 'TEMPERATURE_UNCERTAIN') s.uncertain++;
      if (Number.isFinite(c.spikeCount)) s.spikes = c.spikeCount;
      if (Number.isFinite(c.riseC)) s.rise = c.riseC;
    }

    if (d.bms.online) this.bms.onlineCount++;
    this._trackMax(this.bms, 'maxDeviation', d.bms.maxDeviationV);
    // Trip dihitung dari perubahan keadaan. Jumlah sampel dan durasinya terpisah.
    const b = this.bms;
    if (status.bmsTripped) {
      if (b.lastTripMs === null) b.tripCount++;
      b.tripSamples++;
    }
    if (b.lastTripMs != null && d.tServerMs - b.lastTripMs <= this.cfg.integration.maxGapMs) {
      b.tripDurationS += Math.max(0, d.tServerMs - b.lastTripMs) / 1000;
    }
    b.lastTripMs = status.bmsTripped ? d.tServerMs : null;

    this.energy.ah = d.pack.ahSession;
    this.energy.wh = d.pack.whSession;
    this.energy.ahArduino = d.pack.ahArduino ?? null;

    if (d.quality) count(this.quality, d.quality);
    if (status.state) count(this.states, status.state);
    if (d.current?.direction) count(this.directions, d.current.direction);
    // Satu kode dapat muncul enam kali dalam satu sampel (enam NTC), dihitung sekali.
    for (const code of new Set((d.warnings || []).map((w) => w.code))) count(this.warnings, code);
  }

  addValidation(record) {
    this.validations.push(record);
  }

  /** Kenaikan suhu rata-rata dari sensor yang sahih, terhadap awal sesi sensor yang sama. */
  _rise() {
    const rises = this.sensors.map((s) => s.rise).filter(Number.isFinite);
    return {
      avg: rises.length ? rises.reduce((a, b) => a + b, 0) / rises.length : null,
      max: rises.length ? Math.max(...rises) : null
    };
  }

  build(session, events, linkStatus, integration = null) {
    const end = session.stoppedAt ? Date.parse(session.stoppedAt) : Date.now();
    const durationSec = (end - Date.parse(session.startedAt)) / 1000;
    const { metadata } = session;
    const target = metadata.targetDurationMin ? metadata.targetDurationMin * 60 : null;

    // Jumlah sampel yang diharapkan tidak boleh lebih kecil dari yang
    // benar-benar diterima, kalau tidak lossPct bisa menjadi negatif.
    const expected = Math.max(1, this.count, Math.round(durationSec * 1000 / this.cfg.logging.intervalMs));
    const lost = linkStatus?.lostPackets ?? 0;
    const ah = integration ? integration.ahDischarge : this.energy.ah;
    const wh = integration ? integration.whDischarge : this.energy.wh;
    const { ahArduino } = this.energy;
    const rise = this._rise();
    const byType = (type) => {
      const list = events.filter((e) => e.type === type);
      return { total: list.length, active: list.filter((e) => !e.tEnd).length, acknowledged: list.filter((e) => e.acknowledged).length };
    };

    return {
      sessionId: session.id,
      metadata,
      simulated: session.simulated,
      startedAt: session.startedAt,
      stoppedAt: session.stoppedAt,
      durationSec: Math.round(durationSec),
      targetDurationSec: target,
      completionPct: target === null ? null : round((durationSec / target) * 100, 1),

      samples: {
        expected, received: this.count, lost,
        lossPct: round((lost / Math.max(expected, this.count + lost)) * 100, 3),
        duplicates: linkStatus?.duplicates ?? null,
        invalidFrames: linkStatus?.invalidFrames ?? null,
        rejected: integration?.quality?.rejectReasons ?? null,
        checksumErrors: linkStatus?.checksumErrors ?? null,
        malformed: linkStatus?.malformed ?? null
      },

      current: {
        ...this.current.result(3),
        setpoint: metadata.currentSetpoint ?? null,
        spreadAvg: round(this.spread.n ? this.spread.mean : null, 3),
        spreadMax: round(this.spread.max, 3),
        // Discharge positif pada ketiga kanal.
        inaRaw: this.channels.raw.result(4), inaEst: this.channels.est.result(4), bms: this.channels.bms.result(4)
      },

      power: { max: round(this.power.max, 2), avg: round(this.power.n ? this.power.mean : null, 2) },

      voltage: {
        packStart: round(this.packV.start, 4), packEnd: round(this.packV.end, 4),
        cellMin: round(this.cellV.min, 4), cellMinAt: this.cellV.minAt, cellMinCell: this.cellV.minCell,
        cellMax: round(this.cellV.max, 4), cellMaxCell: this.cellV.maxCell,
        deltaMax: round(this.cellV.deltaMax, 4), deltaUncertainty: this.deltaUncertainty
      },

      temperature: {
        max: round(this.temp.max, 2), maxSensor: this.temp.maxSensor,
        avg: round(this.temp.avg.n ? this.temp.avg.mean : null, 2),
        riseTotal: round(rise.avg, 2), riseMax: round(rise.max, 2)
      },

      sensors: this.sensors.map((s) => ({
        index: s.index,
        temperature: { ...s.temperature.result(2), rise: round(s.rise, 2), fault: s.fault, uncertain: s.uncertain, spikes: s.spikes },
        voltage: s.voltage.result(4)
      })),

      energy: {
        ah: ah ?? null, wh: wh ?? null, ahArduino: round(ahArduino, 4),
        deviationPct: ahArduino && ah ? round(((ah - ahArduino) / ahArduino) * 100, 2) : null,
        capacityUsedPct: ah == null ? null : round((ah / this.cfg.battery.effectiveCapacityAh) * 100, 2)
      },

      bms: {
        onlinePct: round((this.bms.onlineCount / Math.max(1, this.count)) * 100, 1),
        maxAbsDeviationV: round(this.bms.maxDeviation, 4),
        tripCount: this.bms.tripCount, tripSamples: this.bms.tripSamples, tripDurationS: this.bms.tripDurationS
      },

      quality: { samples: this.quality, warnings: this.warnings, states: this.states, directions: this.directions },
      alarms: byType('ALARM'),
      faults: byType('FAULT'),
      trips: byType('BMS_TRIP'),
      events: events.map((e) => ({ ...e })),
      eventCount: events.length,
      validations: this.validations
    };
  }
}

module.exports = { SessionSummary, Running };
