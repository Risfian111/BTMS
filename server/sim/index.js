'use strict';

/**
 * Titik masuk modul simulator BTMS V2 (mode BTMS_MODE=simulator / SIM=1).
 * Lihat docs/simulator.md.
 */

const { SimulatorRunner } = require('./runner');
const { SimulationEngine } = require('./engine');
const { ScenarioCatalog, ScenarioError } = require('./scenarios');
const payload = require('./payload');
const battery = require('./battery-model');
const { JK_ALARM_BITS } = require('./jk-bms');

module.exports = {
  SimulatorRunner,
  SimulationEngine,
  ScenarioCatalog,
  ScenarioError,
  JK_ALARM_BITS,
  payload,
  battery
};
