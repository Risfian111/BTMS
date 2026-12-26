'use strict';

function median(values) {
  const a = [...values].sort((a,b) => a-b);
  return a.length ? (a[Math.floor((a.length-1)/2)] + a[Math.floor(a.length/2)]) / 2 : null;
}

class SensorMonitor {
  constructor(config) {
    this.config = config;
    this.reset();
  }

  reset() {
    this.channels = Array.from({length:this.config.derived.cellCount}, () =>
      ({ history:[], filtered:null, valid:0, invalid:0, last:null, bad:false, same:0 }));
    this.active = null;
    this.previousMs = null;
  }

  update(t, payload = {}) {
    const cfg = this.config;
    const now = t.measurementMs ?? t.tServerMs;
    const dt = this.previousMs == null ? null : (now - this.previousMs)/1000;
    const gap = dt == null || dt <= 0 || dt*1000 > cfg.integration.maxGapMs || t.flags?.seqGap > 0;
    this.previousMs = now;
    const active = t.pack.current == null ? null : t.pack.current > cfg.load.activeCurrentThresholdA;
    const { medianWindow, emaAlpha, stuckSamples } = cfg.temperature;
    const maxStep = cfg.temperature.plausibility.maxStepCPerSample;
    const middle = median(t.cells.map(c=>c.temperature).filter(Number.isFinite));
    let hot = null, hotSensor = null;
    for (const [i,c] of t.cells.entries()) {
      const state = this.channels[i];
      const v = c.voltage;
      if (gap || active == null || v == null) {
        state.rest = state.loaded = state.before = state.released = null;
      }
      if (v !== null) state.initialV ??= v;
      if (active && this.active === false) state.before = state.rest;
      if (active === false && this.active) state.released = state.loaded;
      if (active && v !== null) state.loaded = v;
      if (active === false && v !== null) state.rest = v;
      c.changeV = v == null ? null : v-state.initialV;
      c.sagV = active && state.before != null && v != null ? state.before-v : null;
      c.recoveryV = active === false && state.released != null && v != null ? v-state.released : null;

      if (gap) {
        state.last = state.filtered = null;
        state.history = [];
        state.same = 0;
      }
      const adc = payload.ntc_adc_raw?.[i];
      c.adcRaw = Number.isInteger(adc) ? adc : null;
      let x = c.temperature;
      c.temperatureRaw ??= x;
      const reasons = [];
      if (payload.ntc_adc_rail_low_mask & (1<<i)) reasons.push('ADC_LOW_CHECK_SHORT');
      if (payload.ntc_adc_rail_high_mask & (1<<i)) reasons.push('ADC_HIGH_CHECK_OPEN');
      if (adc === 0 || adc === 1023 || (c.adcRaw !== null && (adc < 0 || adc > 1023))) {
        reasons.push(adc === 0 ? 'ADC_LOW_CHECK_SHORT' : adc === 1023 ? 'ADC_HIGH_CHECK_OPEN' : 'ADC_RANGE');
        x = null;
      }
      if (x == null) reasons.push(t.canConnected === false ? 'CAN_OFFLINE' :
        c.temperatureRaw == null ? 'NTC_MISSING_OR_DISCONNECTED' : 'NTC_INVALID');
      // Nilai panas yang dikirim dengan flag sensor sah tetap memicu alarm,
      // termasuk outlier atau nilai di atas rentang validasi statistik.
      const flag = payload.temperature_valid?.[i] ?? ((payload.ntc_valid_mask & (1<<i)) !== 0);
      const alarmValue = x ?? (flag && t.canConnected !== false ? c.temperatureRaw : null);
      if (Number.isFinite(alarmValue) && (hot === null || alarmValue > hot)) {
        hot = alarmValue;
        hotSensor = i+1;
      }
      const delta = x != null && state.last != null ? x - state.last : null;
      c.rateCPerSec = delta != null && dt > 0 ? delta/dt : null;
      state.same = delta === 0 ? state.same+1 : 0;
      if (delta !== null && (Math.abs(delta) > maxStep || Math.abs(c.rateCPerSec) > cfg.validation.temperature.maxRateCPerSec))
        reasons.push('NTC_SPIKE');
      if (x != null && middle != null && Math.abs(x-middle) > cfg.temperature.plausibility.outlierDeltaC)
        reasons.push('NTC_OUTLIER');
      if (state.same >= stuckSamples) reasons.push('NTC_STUCK_SUSPECT');
      state.last = x;
      c.recovered = state.bad && !reasons.length;
      state.bad = reasons.length > 0;
      c.uncertain = state.bad;
      c.temperatureReasons = reasons;
      c.temperatureValid = !state.bad;
      c.temperature = state.bad ? null : x;
      c.temperatureStatus = x == null ? 'SENSOR_FAULT' :
        state.bad ? 'TEMPERATURE_UNCERTAIN' : x >= cfg.thresholds.overTemperature ? 'OVER_TEMPERATURE' :
        x >= cfg.alarms.levels.overTemperature.warning ? 'WARNING' : 'NORMAL';
      if (state.bad) {
        state.invalid++;
        state.history = [];
        state.filtered = null;
        t.warnings.push({code:'sensor_fault', message:'TT0'+(i+1)+' '+reasons.join(', ')});
      } else {
        state.valid++;
        state.first ??= x;
        state.history.push(x);
        if (state.history.length > medianWindow) state.history.shift();
        const m = median(state.history);
        state.filtered = state.filtered === null ? m : emaAlpha*m + (1-emaAlpha)*state.filtered;
      }
      c.temperatureFiltered = state.filtered;
      c.riseC = state.bad ? null : x-state.first;
      c.validCount = state.valid;
      c.invalidCount = state.invalid;
    }
    this.active = active;
    const valid = t.cells.filter(c=>c.temperatureValid);
    const temp = valid.map(c=>c.temperature);
    const min = temp.length ? Math.min(...temp) : null;
    const max = temp.length ? Math.max(...temp) : null;
    t.temp = { min, max, minSensor:valid.find(c=>c.temperature === min)?.index ?? null,
      maxSensor:valid.find(c=>c.temperature === max)?.index ?? null, alarmMax:hot, alarmSensor:hotSensor,
      avg:temp.length ? temp.reduce((a,b)=>a+b,0)/temp.length : null, delta:temp.length > 1 ? max-min : null };
    t.validMask.temp = valid.reduce((mask,c)=>mask | 1<<(c.index-1),0);
    if (t.validity) t.validity.valid_temperature_mask = t.validMask.temp;
    t.quality = !t.pack.valid || !temp.length || t.canConnected === false ? 'BAD' :
      t.warnings.length || valid.length !== t.cells.length || !t.bms.online || !t.alarmValid ||
      t.validMask.cell !== 63 || t.canConnected == null ? 'DEGRADED' : 'GOOD';
    return t;
  }
}
module.exports = { SensorMonitor };
