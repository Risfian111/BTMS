'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../config');
const { Bench, frame } = require('../helpers/frames');

const near = (a, b, tolerance = 1e-9) => assert.ok(Number.isFinite(a) && Math.abs(a - b) <= tolerance, `${a} != ${b}`);
const polarity = (ina, bms = 'discharge_negative') => ({ current: { polarity: { ina, bms } } });
const one = (fields, overrides) => new Bench(overrides).send(frame(1, fields));

test('EST dihitung pada nilai bertanda asli, baru kemudian dinormalisasi', () => {
  // Offset nol mengikuti orientasi sensor, sehingga hasil kedua orientasi tidak simetris.
  const forward = one({ shunt_voltage_mv: 4.67, pack_current_a: 6.227, bms_current_a: -9.85 }).current;
  near(forward.compensated, (4.67 / 0.75 + 0.0054175) * 1.57903);
  near(forward.compensatedNormalized, forward.compensated);
  const reversed = one({ shunt_voltage_mv: -4.67, pack_current_a: -6.227, bms_current_a: -9.85 }, polarity('discharge_negative')).current;
  near(reversed.compensated, (-4.67 / 0.75 + 0.0054175) * 1.57903);
  near(reversed.compensatedNormalized, -reversed.compensated);
  assert.equal(reversed.raw, -6.227);
  assert.equal(reversed.rawNormalized, 6.227);
  assert.equal(reversed.direction, 'DISCHARGING');
  assert.ok(Math.abs(forward.compensatedNormalized - reversed.compensatedNormalized) > 0.01);
});

test('empat kombinasi polaritas menghasilkan discharge positif dan charge negatif', () => {
  for (const ina of ['discharge_positive', 'discharge_negative']) {
    for (const bms of ['discharge_positive', 'discharge_negative']) {
      const s = ina === 'discharge_positive' ? 1 : -1;
      const j = bms === 'discharge_positive' ? 1 : -1;
      for (const [amps, direction] of [[10, 'DISCHARGING'], [-4, 'CHARGING']]) {
        const c = one({ amps, ina: s, bms_current_a: j * amps }, polarity(ina, bms)).current;
        near(c.compensatedNormalized, amps, 0.02);
        near(c.bms, amps);
        assert.equal(c.signedBms, j * amps);
        assert.equal(c.direction, direction);
        assert.equal(c.polarityMismatch, false);
      }
    }
  }
});

test('data historis uji 5 A: 3,250 A mentah menjadi 5,14 A, selisih terhadap JK sekitar 1,08 %', () => {
  const c = one({ shunt_voltage_mv: 3.25 * 0.75, pack_current_a: 3.25, bms_current_a: -5.086 }).current;
  near(c.compensated, 5.141, 0.002);
  near(c.deviationPct, 1.08, 0.05);
  near(c.differenceA, c.compensated - 5.086);
});

test('arah INA226 dan JK berlawanan: kanal INA tidak dipakai, JK tetap berjalan', () => {
  const bench = new Bench();
  bench.adapter.startSession({ metadata: {}, startedMs: 0 });
  const t = bench.run(11, { amps: 10, ina: -1 });
  assert.equal(t.current.polarityMismatch, true);
  assert.equal(t.current.selected, null);
  assert.equal(t.current.direction, 'UNKNOWN');
  // Nilai asli tetap tersimpan dan besarnya tetap dapat ditampilkan.
  assert.ok(t.current.raw < 0 && t.current.signedBms < 0);
  near(t.current.magnitude, 10, 0.02);
  assert.ok(t.warnings.some((w) => w.code === 'polarity_mismatch'));
  assert.equal(t.energy.ahDischarge, null);
  assert.equal(t.energy.compensated.ahDischarge, null);
  near(t.energy.bms.ahDischarge, 10 * 10 / 3600);
});

test('arus di bawah ambang pembanding tidak dianggap polaritas terbalik', () => {
  const c = one({ shunt_voltage_mv: 0.02, pack_current_a: 0.03, bms_current_a: 0.075 }).current;
  assert.equal(c.polarityMismatch, false);
  assert.equal(c.deviationPct, null);
});

test('konvensi dari payload dipakai, konvensi tidak dikenal menjadi UNKNOWN', () => {
  const fields = { amps: 10, ina: -1, schema_version: 2, pack_current_kind: 'RAW' };
  const declared = one({ ...fields, current_sign_convention: 'INA_NEGATIVE_BMS_NEGATIVE' }).current;
  near(declared.compensatedNormalized, 10, 0.02);
  assert.equal(declared.polarity.source, 'PAYLOAD');
  const unknown = one({ ...fields, current_sign_convention: 'ARUS_KELUAR' }).current;
  assert.equal(unknown.selected, null);
  assert.equal(unknown.bms, null);
  assert.equal(unknown.direction, 'UNKNOWN');
  const forced = one({ ...fields, current_sign_convention: 'INA_POSITIVE_BMS_NEGATIVE' },
    { current: { polarity: { ina: 'discharge_negative', overridePayload: true } } }).current;
  near(forced.compensatedNormalized, 10, 0.02);
  assert.equal(forced.polarity.source, 'CONFIG');
});

test('mode kompensasi tidak ditebak dari besar angka', () => {
  // pack_current_a dinyatakan sudah dikompensasi tanpa versi: dibaca dari shunt, bukan dikalikan gain lagi.
  const t = one({ calibration_mode: 'COMPENSATED', pack_current_a: 9.69, shunt_voltage_mv: 4.6, bms_current_a: -9.73 });
  assert.equal(t.current.rawSource, 'SHUNT_MV');
  near(t.current.raw, 4.6 / 0.75);
  near(t.current.compensated, (4.6 / 0.75 + 0.0054175) * 1.57903);
  // Tanpa shunt tidak ada dasar untuk menghitung apa pun.
  const blind = one({ calibration_mode: 'COMPENSATED', pack_current_a: 9.69, shunt_voltage_mv: null, ina_shunt_valid: false });
  assert.equal(blind.current.raw, null);
  assert.equal(blind.current.compensated, null);
  assert.ok(['UNKNOWN', 'INVALID'].includes(blind.current.calibration.status));
});

test('nilai kompensasi berversi dari firmware tidak dikompensasi lagi', () => {
  const t = one({
    schema_version: 2, calibration_mode: 'PREVIEW', calibration_version: 'R100-REV4', calibration_gain: 1.57903,
    calibration_offset_a: -0.0054175, ina_raw_valid: true, ina_current_raw_a: 6.13, shunt_voltage_mv: 4.5975,
    ina_compensated_valid: true, ina_current_compensated_a: 9.688, bms_current_a: -9.73,
    current_sign_convention: 'INA_POSITIVE_BMS_NEGATIVE'
  });
  assert.equal(t.current.compensated, 9.688);
  assert.equal(t.current.calibration.source, 'FIRMWARE');
  assert.equal(t.current.calibration.status, 'UNVERIFIED');
  assert.equal(t.current.raw, 6.13);
});

test('di luar int16 CAN 0x103: nilai shunt dipakai, tidak dipotong, tidak menjadi nol', () => {
  const t = one({ ina_pack_valid: false, pack_current_a: null, shunt_voltage_mv: 25.125, bms_current_a: -52.9 });
  assert.equal(t.current.overflow, true);
  near(t.current.raw, 33.5);
  assert.equal(t.current.rawSource, 'SHUNT_MV');
  assert.ok(t.current.raw > 32.767);
  assert.match(t.warnings.find((w) => w.code === 'can_current_out_of_range').message, /33\.50 A/);
  // 0x103 gagal tetapi arusnya di dalam rentang: penyebabnya disebut berbeda.
  const inside = one({ ina_pack_valid: false, pack_current_a: null, shunt_voltage_mv: 4.6 });
  assert.equal(inside.current.overflow, false);
  assert.ok(inside.warnings.some((w) => w.code === 'ina_pack_frame_invalid'));
});

test('nol terukur tetap nol, pembacaan gagal menjadi null dan tidak memengaruhi kanal lain', () => {
  const zero = one({ shunt_voltage_mv: 0, pack_current_a: 0, bms_current_a: 0 });
  assert.equal(zero.current.raw, 0);
  assert.equal(zero.current.bms, 0);
  assert.equal(zero.validity.valid_ina_current, true);
  assert.equal(zero.current.direction, 'IDLE');
  const failed = one({ amps: 10, ina_pack_valid: false, ina_shunt_valid: false, pack_current_a: 0, pack_voltage_v: 0, shunt_voltage_mv: 0 });
  assert.equal(failed.current.raw, null);
  assert.equal(failed.current.compensated, null);
  assert.equal(failed.pack.voltageIna, null);
  assert.equal(failed.pack.current, null);
  // JK tidak pernah menggantikan INA226 pada kartu utama.
  assert.equal(failed.current.bms, 10);
  assert.equal(failed.current.method, 'INA_EST');
  const jk = one({ amps: 10, bms_current_valid: false, bms_current_a: 0 });
  assert.equal(jk.current.bms, null);
  assert.equal(jk.current.signedBms, null);
  near(jk.current.compensatedNormalized, 10, 0.02);
});

test('mode RAW mematikan kompensasi, COMPENSATED menuntut verifikasi', () => {
  const raw = one({ amps: 10 }, { current: { r100: { mode: 'RAW' } } }).current;
  assert.equal(raw.compensated, null);
  assert.equal(raw.method, 'INA_RAW');
  near(raw.selected, 10 / 1.57903, 0.01);
  assert.throws(() => config.validateOverrides({ current: { r100: { mode: 'COMPENSATED' } } }));
  const verified = { current: { r100: { mode: 'COMPENSATED', verified: true, version: 'LAB-1', rangeA: [0, 12] } } };
  const inside = one({ amps: 10 }, verified).current;
  assert.equal(inside.method, 'INA_COMPENSATED');
  assert.equal(inside.calibration.status, 'VERIFIED');
  near(inside.selected, 10, 0.02);
  const outside = one({ amps: 15 }, verified).current;
  assert.equal(outside.calibration.status, 'OUT_OF_CALIBRATION_RANGE');
  assert.equal(outside.selected, null);
  near(outside.compensatedNormalized, 15, 0.02);
});

test('daya memakai tegangan sensor masing-masing dan tetap bertanda', () => {
  const t = one({ amps: 10, pack_voltage_v: 18.78, cell_voltages: Array(6).fill(3.195) });
  near(t.current.compensatedPowerW, 10 * 18.78, 0.3);
  near(t.current.bmsPowerW, 10 * 19.17, 1e-6);
  near(t.current.rawPowerW, 10 / 1.57903 * 18.78, 0.2);
  assert.ok(one({ amps: -4 }).current.compensatedPowerW < 0);
});
