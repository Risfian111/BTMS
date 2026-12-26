'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {boards, root, sync, header} = require('../../tools/sync-firmware');
const config = require('../../config/system.json');
const {estimate} = require('../../server/domain/measurement');

test('Mega dan ESP32 menggunakan parameter dari konfigurasi yang sama', () => {
  sync(true);
  const edited = structuredClone(config);
  edited.current.r100.gain += 0.1;
  assert.throws(() => header(edited), /tidak konsisten/);
  const safe = structuredClone(config);
  safe.current.r100.mode = 'COMPENSATED';
  safe.current.r100.verified = false;
  assert.throws(() => header(safe), /verifikasi/);

  // Orientasi sensor pada payload mengikuti konfigurasi, tidak ditulis tetap di sketsa.
  assert.match(header(config), /CURRENT_SIGN_CONVENTION "INA_POSITIVE_BMS_NEGATIVE"/);
  const turned = structuredClone(config);
  turned.current.polarity.ina = 'discharge_negative';
  assert.match(header(turned), /CURRENT_SIGN_CONVENTION "INA_NEGATIVE_BMS_NEGATIVE"/);
  turned.current.polarity.bms = 'otomatis';
  assert.throws(() => header(turned), /Polaritas/);
  assert.match(fs.readFileSync(path.join(root, boards[1], boards[1] + '.ino'), 'utf8'),
    /doc\["current_sign_convention"\] = CURRENT_SIGN_CONVENTION;/);
});

test('MQTT berjalan tanpa ACK HMI, memiliki batas ukuran, tanpa rahasia bawaan', () => {
  const folder = path.join(root, boards[1]);
  const gateway = fs.readFileSync(path.join(folder, boards[1] + '.ino'), 'utf8');
  assert.match(gateway, /xQueueOverwrite\(telemetryQueue, &sample\)/);
  assert.match(gateway, /displayData = sample/);
  assert.match(gateway, /xTaskCreate\(networkTask,/);
  assert.doesNotMatch(gateway.slice(gateway.indexOf('void networkTask'), gateway.indexOf('void serviceNextionReply')), /Nextion\.|screenId/);
  assert.match(gateway, /MQTT_MAX_HEADER_SIZE \+ 2 \+ strlen\(MQTT_TOPIC\) > mqtt.getBufferSize/);
  for (const field of ['ina_current_raw_a', 'ina_current_compensated_a', 'can_current_out_of_range',
    'pack_voltage_valid', 'ntc_adc_raw', 'calibration_version', 'bms_current_valid']) assert.ok(gateway.includes('"' + field + '"'));
  assert.doesNotMatch(gateway, /(WIFI_SSID|WIFI_PASSWORD|MQTT_PASSWORD)\s*=\s*"/);
  const example = fs.readFileSync(path.join(folder, 'secrets.example.h'), 'utf8');
  for (const field of ['WIFI_SSID','WIFI_PASSWORD','MQTT_USERNAME','MQTT_PASSWORD']) {
    assert.ok(example.includes('#define ' + field + ' ""'));
  }
});

function findClang() {
  const candidates = [process.env.BTMS_CLANG, 'clang++'].filter(Boolean);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const ndk = path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'ndk');
    if (fs.existsSync(ndk)) {
      for (const dir of fs.readdirSync(ndk).sort().reverse()) {
        candidates.push(path.join(ndk, dir, 'toolchains/llvm/prebuilt/windows-x86_64/bin/clang++.exe'));
      }
    }
  }
  return candidates.find(c => {
    const probe = spawnSync(c, ['-print-targets'], {encoding:'utf8', windowsHide:true});
    return probe.status === 0 && probe.stdout.includes('wasm32') &&
      spawnSync(path.join(path.dirname(c), 'wasm-ld'), ['--version'], {windowsHide:true}).status === 0;
  });
}

function buildCodec(compiler) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'btms-wasm-'));
  try {
    const out = path.join(tmp, 'codec.wasm');
    const compile = spawnSync(compiler, ['--target=wasm32', '-std=c++11', '-ffreestanding',
      '-nostdlib', '-mbulk-memory', '-O2', '-Wl,--no-entry,--export-all', '-o', out,
      path.join(__dirname, '../helpers/firmware-codec.cpp')], {encoding:'utf8', windowsHide:true});
    assert.equal(compile.status, 0, compile.stderr);
    return new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(out))).exports;
  } finally { fs.rmSync(tmp, {recursive:true, force:true}); }
}

const clang = findClang();
const skip = clang ? false : 'Instal clang++ dan wasm-ld untuk menjalankan codec C++';
const codec = clang && buildCodec(clang);
const close = (actual, expected) => assert.ok(Math.abs(actual-expected) < 1e-5, actual + ' != ' + expected);
test('CAN asli 0x103 batas signed int16, 0x108 menyimpan arus 6WR tanpa clipping', {skip}, () => {
  const theoretical = 19.2 / (3.3/6);
  for (const a of [-theoretical,-32.769,-32.768,0,32.767,32.768,theoretical]) {
    codec.reset(255);
    codec.pack(19.2,a,a,1,1);
    codec.finish();
    const ok = a >= -32.768 && a <= 32.767;
    assert.equal(codec.valid103(), Number(ok));
    assert.equal(codec.overflow(), Number(!ok));
    close(codec.voltage(),19.2);
    close(codec.raw(),Math.round(a*1000)/1000);
    if (ok) close(codec.legacy(),a);
    else assert.ok(Number.isNaN(codec.legacy()));
  }
});

test('CAN 0x104 → R100 → AC01 dan MQTT, JK negatif tetap independen, seq 255 → 0', {skip}, () => {
  for (const seq of [255,0]) {
    codec.reset(seq);
    codec.pack(19.2,6.23,9.85,1,1);
    assert.equal(codec.receive(0x104, (467 << 16) | 0x100 | seq, 0, 8),1);
    assert.equal(codec.receive(0x104, 0x100 | seq, 0, 8),0);
    assert.equal(codec.receive(0x105, -9846, (0x100 | seq) << 16, 8),1);
    assert.equal(codec.receive(0x106, 0x80000010, (0x100 | seq) << 16, 8),1);
    codec.finish();
    const wanted = estimate(4.67 / 0.75,config.current.r100);
    close(codec.raw(),6.23);
    close(codec.est(),wanted);
    assert.equal(codec.ac01(),Math.round(wanted*100));
    assert.equal(codec.ac02(),985);
    assert.equal(codec.alarmValid(),1);
    assert.equal(codec.alarms() >>> 0,0x80000010);
  }
});

test('CAN 0x103 ambigu, shunt di luar rentang, rail ADC, DLC, seq dan data hilang', {skip}, () => {
  codec.reset(7);
  codec.pack(19.2,9,9,1,0);
  assert.equal(codec.receive(0x104, (7501 << 16) | 0x107,0,8),1);
  assert.equal(codec.receive(0x105, -1000, 0x01080000,8),0);
  assert.equal(codec.receive(0x106, 16, 0x01070000,7),0);
  codec.receive(0x102,0,0x0707,8);
  codec.receive(0x107,0,0x0707,8);
  codec.receive(0x109,0,0x0107,8);
  codec.receive(0x10a,0,0x2007,8);
  codec.receive(0x100,0x0c800c80,0x0c800107,8);
  codec.finish();
  assert.equal(codec.mask(),0x1e);
  assert.equal(codec.cells(),7);
  assert.ok(Number.isNaN(codec.raw()));
  assert.ok(Number.isNaN(codec.est()));
  assert.equal(codec.ac01(),-1);
  assert.equal(codec.ac02(),-1);
  assert.equal(codec.alarmValid(),0);
});

test('Mega lama dengan 0x104 valid dan arus negatif tanpa ekstensi', {skip}, () => {
  codec.reset(0);
  codec.pack(19.2,-40,-40,1,0);
  codec.receive(0x104, (-3000 << 16) | 0x100, 0, 8);
  codec.finish();
  assert.equal(codec.overflow(),1);
  close(codec.raw(),-40);
  close(codec.est(),estimate(-40,config.current.r100));
  assert.ok(Number.isNaN(codec.voltage()));
});
