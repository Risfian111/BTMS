'use strict';

const { EnergyIntegrator } = require('./energy');

// EnergyIntegrator V2 menerima arus discharge negatif. Inversi hanya
// di batas ini. API penelitian selalu positif untuk discharge, termasuk net.
class SessionEnergy {
  constructor(config) {
    this.config = config;
    this.channels = null;
    this.final = null;
  }

  startSession(session = {}) {
    this.metadata = session.metadata || {};
    this.startMs = session.startedMs ?? null;
    this.final = null;
    this.rejected = 0;
    this.rejectReasons = {};
    this.method = null;
    this.channels = Object.fromEntries(['selected', 'raw', 'compensated', 'bms'].map(label =>
      [label, new EnergyIntegrator({ ...this.config.integration, label })]));
  }

  markBreak() {
    for (const integrator of Object.values(this.channels || {})) integrator.markBreak();
  }

  /** Payload yang diterima selama sesi tetapi tidak dipakai, dihitung per alasan. */
  reject(code = 'UNSPECIFIED') {
    if (!this.channels) return;
    this.rejected++;
    this.rejectReasons[code] = (this.rejectReasons[code] || 0) + 1;
  }

  snapshot() {
    if (!this.channels) return this.final;
    const read = channel => {
      const s = channel.snapshot();
      const q = s.quality;
      const powerDuration = q.integratedDurationS - q.energyMissingDurationS;
      const valid = q.integratedDurationS > 0;
      const ah = valid ? s.ahDischarge : null;
      const wh = powerDuration > 0 ? s.whDischarge : null;
      return {
        ahDischarge: ah, whDischarge: wh,
        ahCharge: valid ? s.ahCharge : null, whCharge: powerDuration > 0 ? s.whCharge : null,
        ahNet: valid ? ah - s.ahCharge : null, whNet: wh === null ? null : wh - s.whCharge,
        quality: { ...q, rejectedSamples: this.rejected + q.totalSamples - q.validSamples,
          rejectReasons: { ...this.rejectReasons },
          complete: valid && !q.missingDurationS && !q.energyMissingDurationS }
      };
    };
    const { selected, raw, compensated, bms } = this.channels;
    return { ...read(selected), raw: read(raw), compensated: read(compensated), bms: read(bms) };
  }

  update(t, readings, voltage, bmsVoltage, method) {
    if (!this.channels) return this.final;
    if (this.method !== null && this.method !== method) this.channels.selected.markBreak();
    this.method = method;
    for (const [name, channel] of Object.entries(this.channels)) {
      const value = readings[name];
      channel.update(t, Number.isFinite(value) ? -value : null, name === 'bms' ? bmsVoltage : voltage);
    }
    return this.snapshot();
  }

  /** @param {number} [endMs] akhir sesi; diisi eksplisit saat pengolahan ulang. */
  stopSession(endMs = Date.now()) {
    this.final = this.snapshot();
    if (this.channels && this.startMs !== null) {
      const {firstMs,lastMs} = this.channels.selected;
      const q = this.final.quality;
      q.sessionDurationS = Math.max(0,endMs-this.startMs)/1000;
      q.beforeFirstS = firstMs == null ? q.sessionDurationS : Math.max(0,firstMs-this.startMs)/1000;
      q.afterLastS = lastMs == null ? 0 : Math.max(0,endMs-lastMs)/1000;
      q.sessionCoveragePct = q.sessionDurationS > 0 ? Math.min(100,100*q.integratedDurationS/q.sessionDurationS) : null;
      if (Math.max(q.beforeFirstS,q.afterLastS)*1000 > this.config.integration.maxGapMs) q.complete = false;
    }
    this.channels = null;
    this.metadata = null;
    return this.final;
  }
}
module.exports = { SessionEnergy };
