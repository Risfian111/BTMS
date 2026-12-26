'use strict';

// The Arduino IDE copies each sketch into a separate build directory.
// Keep identical local headers reproducible from the public configuration.
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config/system.json');
const boards = ['BTMS_Mega_R100_REV5', 'BTMS_ESP32S3_Current_REV8'];
const root = path.resolve(__dirname, '..', 'arduino');

function literal(number) {
  if (!Number.isFinite(number)) throw new Error('Parameter numerik firmware tidak sah');
  return String(number).match(/[.e]/i) ? number + 'f' : number + '.0f';
}

function header(c) {
  const {r100: m, inaShunt: shunt} = c.current;
  const mode = ['RAW', 'PREVIEW', 'COMPENSATED'].indexOf(m.mode);
  if (mode < 0 || typeof m.verified !== 'boolean' || (mode === 2 && !m.verified)) {
    throw new Error('Mode COMPENSATED memerlukan verifikasi independen');
  }
  if (![m.version, c.meta.expectedFirmware.esp32, c.meta.expectedFirmware.mega]
    .every(x => typeof x === 'string' && /^[A-Za-z0-9_.-]{1,48}$/.test(x))) throw new Error('Versi tidak sah');
  if (!(m.r100Ohm > 0 && m.loopOhm >= 0 && shunt.resistanceOhm > 0 && shunt.ratedCurrentA > 0 &&
      Math.abs(shunt.ratedVoltageMv - shunt.resistanceOhm * shunt.ratedCurrentA * 1000) < 1e-6 &&
      Math.abs(m.gain - 1 - (m.loopOhm + shunt.resistanceOhm) / m.r100Ohm) < 1e-6)) {
    throw new Error('Parameter R100, shunt dan gain tidak konsisten');
  }
  const range = m.rangeA ?? [-shunt.ratedCurrentA, shunt.ratedCurrentA];
  if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite) ||
      range[0] >= range[1] || range.some(a => Math.abs(a) > shunt.ratedCurrentA)) {
    throw new Error('Rentang kalibrasi tidak sah');
  }
  const sign = (key) => {
    const value = c.current.polarity[key];
    if (!['discharge_positive', 'discharge_negative'].includes(value)) throw new Error('Polaritas arus tidak sah');
    return value === 'discharge_positive' ? 'POSITIVE' : 'NEGATIVE';
  };
  const broker = new URL(c.mqtt.url);
  if (broker.username || broker.password || !['mqtt:', 'mqtts:'].includes(broker.protocol) ||
      !/^[A-Za-z0-9.-]+$/.test(broker.hostname) ||
      !/^[A-Za-z0-9/_.-]{1,192}$/.test(c.mqtt.topic)) throw new Error('Konfigurasi MQTT publik tidak sah');
  return [
    '// Dibuat oleh node tools/sync-firmware.js dari config/system.json. Jangan ubah manual.',
    '#ifndef BTMS_CONFIG_H', '#define BTMS_CONFIG_H',
    '#define INA_CAL_MODE ' + mode,
    '#define MODEL_VERIFIED ' + Number(m.verified),
    '#define MODEL_NAME "' + m.mode + '"',
    '#define MODEL_VERSION "' + m.version + '"',
    '#define GATEWAY_VERSION "' + c.meta.expectedFirmware.esp32 + '"',
    '#define MEGA_VERSION "' + c.meta.expectedFirmware.mega + '"',
    '#define CURRENT_SIGN_CONVENTION "INA_' + sign('ina') + '_BMS_' + sign('bms') + '"',
    '#define BROKER_DEFAULT_HOST "' + broker.hostname + '"',
    '#define BROKER_DEFAULT_PORT ' + (broker.port || (broker.protocol === 'mqtts:' ? 8883 : 1883)),
    '#define BROKER_DEFAULT_TLS ' + Number(broker.protocol === 'mqtts:'),
    '#define BROKER_DEFAULT_TOPIC "' + c.mqtt.topic + '"',
    'constexpr float SHUNT_OHM = ' + literal(shunt.resistanceOhm) + ';',
    'constexpr float MAX_CURRENT_A = ' + literal(shunt.ratedCurrentA) + ';',
    'constexpr float R100_OHM = ' + literal(m.r100Ohm) + ';',
    'constexpr float R_LOOP_OHM = ' + literal(m.loopOhm) + ';',
    'constexpr float INA_ZERO_A = ' + literal(m.offsetA) + ';',
    'constexpr float INA_GAIN = ' + literal(m.gain) + ';',
    'constexpr float inaRawAmp(float mv) { return mv / (1000.0f * SHUNT_OHM); }',
    'constexpr float inaEstimateAmp(float raw) { return (raw - INA_ZERO_A) * INA_GAIN; }',
    'constexpr bool inaInRange(float a) { return a >= -MAX_CURRENT_A && a <= MAX_CURRENT_A; }',
    'constexpr bool inModelRange(float a) { return a >= ' + literal(range[0]) + ' && a <= ' + literal(range[1]) + '; }',
    'constexpr bool fitsCan103(float a) { return a >= -32.768f && a <= 32.767f; }',
    '#endif', ''
  ].join('\n');
}

function sync(check) {
  const contents = header(config);
  for (const board of boards) {
    const filename = path.join(root, board, 'btms_config.h');
    if (!check) fs.writeFileSync(filename, contents);
    else if (fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n') !== contents) {
      throw new Error(board + ' berbeda dari konfigurasi. Jalankan node tools/sync-firmware.js');
    }
  }
}
if (require.main === module) sync(process.argv.includes('--check'));
module.exports = {boards, root, sync, header};
