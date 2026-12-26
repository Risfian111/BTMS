'use strict';

// Offline compilation only. Never compile a user's secrets.h or open a serial port.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { boards, root, sync } = require('./sync-firmware');
const paths = ['ProgramFiles', 'LOCALAPPDATA'].map((key, index) =>
  path.join(process.env[key] || '', index ? 'Programs' : '', 'Arduino IDE', 'resources', 'app', 'lib',
    'backend', 'resources', 'arduino-cli.exe'));
const cli = process.env.ARDUINO_CLI || paths.find(file => fs.existsSync(file)) || 'arduino-cli';

const targets = {
  mega: [boards[0], 'arduino:avr:mega:cpu=atmega2560'],
  esp32: [boards[1], 'esp32:esp32:esp32s3:USBMode=hwcdc,CDCOnBoot=cdc']
};
sync(true);
const wanted = process.argv.slice(2);
for (const name of wanted.length ? wanted : Object.keys(targets)) {
  if (!Object.hasOwn(targets, name)) throw new Error('Target harus mega atau esp32');
  const [board, fqbn] = targets[name];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'btms-compile-'));
  try {
    const sketch = path.join(tmp, board);
    fs.mkdirSync(sketch);
    const files = name === 'mega' ? ['can_pack.h'] : ['measurement.h', 'secrets.example.h'];
    for (const file of [board + '.ino', 'btms_config.h', ...files]) {
      fs.copyFileSync(path.join(root, board, file), path.join(sketch, file));
    }
    if (name === 'esp32') {
      // Compile the complete network branch even without a personal secrets.h.
      const template = fs.readFileSync(path.join(sketch, 'secrets.example.h'), 'utf8');
      fs.writeFileSync(path.join(sketch, 'secrets.h'),
        template.replace('#define WIFI_SSID ""', '#define WIFI_SSID "BTMS-build-only"'));
    }
    console.log('Compile', fqbn);
    const result = spawnSync(cli, ['compile', '--jobs', '3', '--fqbn', fqbn,
      '--build-path', path.join(tmp, 'out'), sketch],
    {stdio: 'inherit', windowsHide: true, env: { ...process.env, ARDUINO_BUILD_CACHE_PATH: path.join(tmp, 'cache') }});
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Kompilasi gagal untuk ' + board);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}
