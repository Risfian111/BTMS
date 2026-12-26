'use strict';

/**
 * Akumulator ringkasan sesi.
 *
 * Diperbarui setiap sampel dengan biaya O(1), sehingga ringkasan siap
 * seketika saat STOP ditekan tanpa perlu membaca ulang file CSV
 * berisi 9000 baris.
 *
 * Blok samples dengan lossPct menjawab langsung Parameter Evaluasi
 * "menampilkan data secara real-time tanpa kehilangan data". Angka
 * konkret jauh lebih kuat daripada pernyataan kualitatif.
 */

class SessionSummary {
  constructor(config) {
    this.cfg = config;
    this.reset();
  }

  reset() {
    this.count = 0;
    this.firstSeq = null;
    this.deltaUncertainty = null;
    this.lastSeq = null;

    this.current = { sum: 0, n: 0, max: null, min: null, spreadSum: 0, spreadMax: null };
    this.power = { max: null };
    this.cellV = { min: null, minCell: null, minAt: null, max: null, maxCell: null,
                   deltaMax: null };
    this.packV = { start: null, end: null };
    this.temp = { max: null, maxSensor: null, sum: 0, n: 0, start: null, end: null };
    this.bms = { onlineCount: 0, maxDeviation: null, tripCount: 0, tripSamples: 0, tripDurationS: 0, lastTripMs: null };
    this.energy = { ah: null, wh: null, ahArduino: null };
    this.validations = [];
  }

  _trackMax(store, key, value, extraKey, extraValue) {
    if (value === null) return;
    if (store[key] === null || value > store[key]) {
      store[key] = value;
      if (extraKey) store[extraKey] = extraValue;
    }
  }

  update(d, status) {
    this.count++;
    if (this.firstSeq === null) this.firstSeq = d.seq;
    this.lastSeq = d.seq;
    this.deltaUncertainty = d.voltage.deltaUncertainty;

    if (d.pack.current !== null) {
      const a = d.pack.current;
      this.current.sum += a;
      this.current.n++;
      if (this.current.max === null || a > this.current.max) this.current.max = a;
      if (this.current.min === null || a < this.current.min) this.current.min = a;
    }
    if (d.pack.currentSpread !== null) {
      this.current.spreadSum += d.pack.currentSpread;
      this._trackMax(this.current, 'spreadMax', d.pack.currentSpread);
    }
    if (d.pack.power !== null) {
      const p = d.pack.power;
      if (this.power.max === null || p > this.power.max) this.power.max = p;
    }

    if (d.pack.voltage !== null) {
      if (this.packV.start === null) this.packV.start = d.pack.voltage;
      this.packV.end = d.pack.voltage;
    }

    if (d.voltage.min !== null &&
        (this.cellV.min === null || d.voltage.min < this.cellV.min)) {
      this.cellV.min = d.voltage.min;
      this.cellV.minCell = d.voltage.minCell;
      this.cellV.minAt = new Date(d.tServerMs).toISOString();
    }
    this._trackMax(this.cellV, 'max', d.voltage.max, 'maxCell', d.voltage.maxCell);
    this._trackMax(this.cellV, 'deltaMax', d.voltage.delta);

    if (d.temp.avg !== null) {
      this.temp.sum += d.temp.avg;
      this.temp.n++;
      if (this.temp.start === null) this.temp.start = d.temp.avg;
      this.temp.end = d.temp.avg;
    }
    this._trackMax(this.temp, 'max', d.temp.max, 'maxSensor', d.temp.maxSensor);

    if (d.bms.online) this.bms.onlineCount++;
    this._trackMax(this.bms, 'maxDeviation', d.bms.maxDeviationV);
    const b = this.bms;
    if (status.bmsTripped) {
      if (b.lastTripMs === null) b.tripCount++;
      b.tripSamples++;
    }
    if (b.lastTripMs != null && d.tServerMs-b.lastTripMs <= this.cfg.integration.maxGapMs)
      b.tripDurationS += Math.max(0,d.tServerMs-b.lastTripMs)/1000;
    b.lastTripMs = status.bmsTripped ? d.tServerMs : null;

    this.energy.ah = d.pack.ahSession;
    this.energy.wh = d.pack.whSession;
    this.energy.ahArduino = d.pack.ahArduino;
  }

  addValidation(record) {
    this.validations.push(record);
  }

  build(session, events, linkStatus, integration = null) {
    const durationSec = session.stoppedAt
      ? (new Date(session.stoppedAt) - new Date(session.startedAt)) / 1000
      : (Date.now() - new Date(session.startedAt).getTime()) / 1000;

    // Jumlah sampel yang diharapkan tidak boleh lebih kecil dari yang
    // benar-benar diterima, kalau tidak lossPct bisa menjadi negatif.
    const expected = Math.max(1,
      this.count,
      Math.round(durationSec * 1000 / this.cfg.logging.intervalMs)
    );
    const lost = linkStatus?.lostPackets ?? 0;
    const round = (v, d) => (v === null || v === undefined ? null
      : Math.round(v * Math.pow(10, d)) / Math.pow(10, d));

    const ahDev = (this.energy.ahArduino && this.energy.ah)
      ? ((this.energy.ah - this.energy.ahArduino) / this.energy.ahArduino) * 100 : null;

    return {
      sessionId: session.id,
      metadata: session.metadata,
      simulated: session.simulated,
      startedAt: session.startedAt,
      stoppedAt: session.stoppedAt,
      durationSec: Math.round(durationSec),
      targetDurationSec: session.metadata.targetDurationMin ? session.metadata.targetDurationMin * 60 : null,
      completionPct: !session.metadata.targetDurationMin ? null : round(
        (durationSec / (session.metadata.targetDurationMin * 60)) * 100, 1),

      samples: {
        expected,
        received: this.count,
        lost,
        lossPct: round((lost / Math.max(expected,this.count + lost)) * 100, 3),
        checksumErrors: linkStatus ? linkStatus.checksumErrors : null,
        malformed: linkStatus ? linkStatus.malformed : null
      },

      current: {
        avg: round(this.current.n ? this.current.sum / this.current.n : null, 3),
        max: round(this.current.max, 3),
        min: round(this.current.min, 3),
        setpoint: session.metadata.currentSetpoint,
        spreadAvg: round(this.count ? this.current.spreadSum / this.count : null, 3),
        spreadMax: round(this.current.spreadMax, 3)
      },

      power: { max: round(this.power.max, 2) },

      voltage: {
        packStart: round(this.packV.start, 4),
        packEnd: round(this.packV.end, 4),
        cellMin: round(this.cellV.min, 4),
        cellMinAt: this.cellV.minAt,
        cellMinCell: this.cellV.minCell,
        cellMax: round(this.cellV.max, 4),
        cellMaxCell: this.cellV.maxCell,
        deltaMax: round(this.cellV.deltaMax, 4),
        deltaUncertainty: this.deltaUncertainty ?? null
      },

      temperature: {
        max: round(this.temp.max, 2),
        maxSensor: this.temp.maxSensor,
        avg: round(this.temp.n ? this.temp.sum / this.temp.n : null, 2),
        riseTotal: round(
          this.temp.end !== null && this.temp.start !== null
            ? this.temp.end - this.temp.start : null, 2)
      },

      energy: {
        ah: integration?.ahDischarge ?? this.energy.ah,
        wh: integration?.whDischarge ?? this.energy.wh,
        ahArduino: round(this.energy.ahArduino, 4),
        deviationPct: round(ahDev, 2),
        capacityUsedPct: this.energy.ah === null ? null : round(
          (this.energy.ah / this.cfg.battery.capacityAh) * 100, 2)
      },

      bms: {
        onlinePct: round((this.bms.onlineCount / Math.max(1, this.count)) * 100, 1),
        maxAbsDeviationV: round(this.bms.maxDeviation, 4),
        tripCount: this.bms.tripCount, tripSamples:this.bms.tripSamples, tripDurationS:this.bms.tripDurationS
      },

      alarms: {
        total:events.filter(e=>e.type === 'ALARM').length,
        active:events.filter(e=>e.type === 'ALARM' && !e.tEnd).length,
        acknowledged:events.filter(e=>e.type === 'ALARM' && e.acknowledged).length
      },
      events: events.map((e) => ({ ...e })),
      eventCount: events.length,
      validations: this.validations
    };
  }
}

module.exports = { SessionSummary };
