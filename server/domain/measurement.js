'use strict';

const { cRate } = require('./load-model');

function measurement(sample, payload, config) {
  const raw = sample.current.inaRaw;
  const signedBms = sample.current.bmsRaw;
  const bms = signedBms === null ? null : -signedBms;
  const selected = config.current.primarySource === 'bms' ? bms : raw;
  const method = config.current.primarySource === 'bms' ? 'JK_BMS' : 'INA_RAW';
  const voltage = sample.pack.voltageIna;
  const power = i => i !== null && voltage !== null ? i * voltage : null;
  const magnitude = selected === null ? null : Math.abs(selected);
  return {
    raw, compensated: null, bms, signedBms, selected, method, magnitude,
    direction: selected === null ? 'UNKNOWN' : magnitude <= config.integration.deadbandA ? 'IDLE'
      : selected > 0 ? 'DISCHARGING' : 'CHARGING',
    rawPowerW: power(raw), compensatedPowerW: null,
    bmsPowerW: bms === null || sample.pack.cellSumBms === null ? null : bms * sample.pack.cellSumBms,
    cRate: cRate(selected, config.battery.effectiveCapacityAh)
  };
}
module.exports = { measurement };
