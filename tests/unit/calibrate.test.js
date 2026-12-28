'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../../config');
const { CalibrationError, r100Candidate, r100Line, apply } = require('../../server/domain/calibration');
const { CsvWriter } = require('../../server/session/csv');
const { Bench, frame, tempDir } = require('../helpers/frames');

const ROOT = path.join(__dirname, '..', '..');
const BASE = config.get().current.r100;
const EXTERNAL = 0.00075;
const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label ?? ''} ${actual} seharusnya ${expected} ± ${tolerance}`);

/** Arus mentah sensor (tanda asli) bila arus sebenarnya `amps` dan orientasi `sign`. */
const sensor = (amps, model, sign) => sign * amps / model.gain + model.offsetA;

test('kandidat R100 memulihkan koefisien pada kedua orientasi sensor', () => {
  const truth = { loopOhm: 0.0562, offsetA: -0.0061, gain: 1 + (0.0562 + EXTERNAL) / 0.1 };
  for (const [ina, sign] of [['discharge_positive', 1], ['discharge_negative', -1]]) {
    const points = [0, 2, 5, 10, 11.5].map((ref) => ({ ref, raw: sign * sensor(ref, truth, sign) }));
    const { model, hasZero } = r100Candidate(points, { model: BASE, externalOhm: EXTERNAL, version: 'LAB-2', inaSign: sign });
    near(model.gain, truth.gain, 1e-5, 'gain');
    near(model.loopOhm, truth.loopOhm, 1e-6, 'R_LOOP');
    near(model.offsetA, truth.offsetA, 1e-6, 'offset');
    assert.deepEqual(model.rangeA, sign > 0 ? [-0.05, 11.5] : [-11.5, 0.05]);
    assert.deepEqual([model.mode, model.verified, model.version, hasZero], ['PREVIEW', false, 'LAB-2', true]);
    points.forEach((p) => near(apply(p.raw, r100Line(model, sign)), p.ref, 1e-4, 'garis model'));

    // Blok yang sama diterima konfigurasi dan menghasilkan arus sebenarnya pada jalur telemetri.
    const raw = sensor(8, truth, sign);
    const bench = new Bench({ current: { r100: model, polarity: { ina } } });
    const t = bench.send({ ...frame(0, { amps: 8 }), pack_current_a: raw, shunt_voltage_mv: raw * 0.75 });
    near(t.current.compensatedNormalized, 8, 0.001, 'telemetri');
    assert.equal(t.current.calibration.status, 'UNVERIFIED');
  }
});

test('kandidat ditolak bila tidak sesuai model fisik atau titiknya tidak cukup', () => {
  const options = { model: BASE, externalOhm: EXTERNAL, version: 'x' };
  const line = (gain) => [0, 5, 10].map((ref) => ({ ref, raw: ref / gain }));
  assert.throws(() => r100Candidate(line(1.0), options), (err) => err.code === 'MODEL_MISMATCH');
  assert.throws(() => r100Candidate(line(-1.58), options), (err) => err.code === 'MODEL_MISMATCH');
  assert.throws(() => r100Candidate(line(1.58).slice(0, 2), options), (err) => err.code === 'NOT_ENOUGH_POINTS');
  assert.throws(() => r100Candidate([10, 10.1, 10.2].map((ref) => ({ ref, raw: ref / 1.58 })), options), CalibrationError);
  assert.throws(() => r100Candidate(line(1.58), { ...options, method: 'zero_offset' }), CalibrationError);
  const load = r100Candidate([4, 8, 11].map((ref) => ({ ref, raw: ref / 1.58 })), options);
  assert.equal(load.hasZero, false);
  assert.deepEqual(load.model.rangeA, [4, 11]);
});

test('npm run calibrate hanya memakai titik stabil dan tidak mengubah konfigurasi', (t) => {
  const dir = tempDir(t);
  const folder = path.join(dir, 'validation');
  const truth = { gain: 1.56, offsetA: -0.004 };
  const write = (id, points, more = {}) => {
    const file = new CsvWriter({ ...config.get(), logging: { ...config.get().logging, validationDir: folder } })
      .writeValidations({ id, fileName: `${id}.csv` }, points.map(([ref, stable = true, raw = sensor(ref, truth, 1)], k) => ({
        timestamp: new Date(Date.UTC(2026, 11, 27, 1, k)).toISOString(), iIna: raw, iRef: ref, iEst: raw * 1.579, iBms: ref,
        samples: 10, windowS: 10, stable, calibrationVersion: 'R100-REV4' })));
    return { id, startedAt: '2026-12-27T01:00:00.000Z', simulated: false, metadata: { polarity: { ina: 'discharge_positive' } },
      files: { data: `${id}.csv`, validation: path.basename(file) }, ...more };
  };
  const sessions = [
    write('S07', [[0], [5], [10], [7, false, 1], [3, true, null]]),
    write('S08', [[2.5], [8]]),
    write('S10', [[0], [5], [10]], { metadata: { polarity: { ina: 'discharge_negative' } } }),
    write('S11', [[0], [5], [10]], { simulated: true })
  ];
  fs.mkdirSync(path.join(dir, 'research'));
  fs.writeFileSync(path.join(dir, 'research', 'sessions.json'), JSON.stringify(sessions));
  fs.writeFileSync(path.join(folder, 'lama_validation.csv'), 'timestamp,v_ina226,i_ina226,i_reference\n2026-12-20T01:00:00Z,19,6,10\n');
  const before = fs.readFileSync(path.join(ROOT, 'config', 'system.json'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'calibrate.js'), ...args],
      { encoding: 'utf8', env: { ...process.env, SIM: '0', BTMS_MODE: '', BTMS_SOURCE: 'mqtt', BTMS_DATA_DIR: dir } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const meter = ['--instrument', 'Clamp meter uji, no. seri 001'];
  const out = path.join(dir, 'kandidat.json');
  const ok = run('--fit', 'S07', '--check', 'S08', ...meter, '--version', 'LAB-3', '--out', out);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /S07\. 3 titik dipakai, 1 tidak stabil dan 1 tidak lengkap dilewati/);
  assert.match(ok.out, /Konfigurasi tidak diubah/);
  const record = JSON.parse(fs.readFileSync(out, 'utf8'));
  near(record.candidate.gain, truth.gain, 1e-5);
  near(record.candidate.offsetA, truth.offsetA, 1e-6);
  assert.deepEqual([record.candidate.version, record.candidate.verified, record.check.points.length], ['LAB-3', false, 2]);
  assert.ok(record.check.candidate.rmse < 1e-3 && record.check.active.rmse > 0.05);

  const refused = (args, pattern) => {
    const r = run(...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, pattern);
  };
  refused(['--fit', 'S07'], /alat ukur independen/);
  refused(['--fit', 'S07', '--instrument', 'JK BMS'], /bukan alat ukur independen/);
  refused(['--fit', 'S07', '--check', 'S07', ...meter], /dipakai dua kali/);
  refused(['--fit', 'S07,S10', ...meter], /discharge_negative/);
  refused(['--fit', 'S11', ...meter], /simulator/);
  refused(['--fit', 'S99', ...meter], /tidak ditemukan/);
  refused(['--fit', path.join(folder, 'lama_validation.csv'), ...meter], /format lama/);
  refused(['--fit', 'S07', ...meter, '--out', out], /sudah ada/);
  assert.deepEqual(fs.readFileSync(path.join(ROOT, 'config', 'system.json')), before);
});
