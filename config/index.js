'use strict';

/**
 * Loader konfigurasi.
 *
 * Prinsip: seluruh angka ambang, batas validasi, dan parameter kalibrasi
 * berasal dari SATU tempat. Tidak ada threshold yang di-hardcode di modul lain.
 *
 * Konfigurasi divalidasi saat boot dan proses dihentikan bila ada yang tidak
 * masuk akal. Lebih baik server menolak start daripada berjalan 150 menit
 * dengan ambang proteksi yang salah ketik.
 */

const fs = require('fs');
const path = require('path');

const CONFIG_DIR = __dirname;

function readJson(file) {
  const full = path.join(CONFIG_DIR, file);
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (err) {
    throw new Error(`Gagal membaca ${file}: ${err.message}`);
  }
}

function fail(msg) {
  throw new Error(`[config] ${msg}`);
}

function validate(system, calibration) {
  const n = system.battery.cellCount;

  if (!Number.isInteger(n) || n < 1) fail('battery.cellCount harus bilangan bulat positif');
  if (system.battery.capacityAh <= 0) fail('battery.capacityAh harus > 0');

  const th = system.thresholds;
  if (th.cellUnderVoltage >= th.cellOverVoltage)
    fail('cellUnderVoltage harus lebih kecil dari cellOverVoltage');
  if (th.overCurrent <= 0) fail('overCurrent harus > 0');
  if (th.warningRatio <= 0 || th.warningRatio >= 1)
    fail('warningRatio harus di antara 0 dan 1');

  // Ambang alarm harus berada di dalam rentang validasi, kalau tidak
  // alarm tidak akan pernah aktif karena datanya lebih dulu ditolak.
  const v = system.validation;
  if (th.cellOverVoltage > v.cellVoltage.max)
    fail('cellOverVoltage berada di luar rentang validasi cellVoltage');
  if (th.cellUnderVoltage < v.cellVoltage.min)
    fail('cellUnderVoltage berada di luar rentang validasi cellVoltage');
  if (th.overCurrent > v.current.max)
    fail('overCurrent berada di luar rentang validasi current');
  if (th.overTemperature > v.temperature.max)
    fail('overTemperature berada di luar rentang validasi temperature');

  // Konsistensi rentang tegangan simpul terhadap jumlah sel.
  const maxPack = n * v.cellVoltage.max;
  if (v.nodeVoltage.max > maxPack + 1)
    fail(`nodeVoltage.max (${v.nodeVoltage.max}) tidak konsisten dengan ${n} sel`);

  const arrays = [
    ['nodeOffsetV', calibration.nodeOffsetV],
    ['nodeGain', calibration.nodeGain],
    ['currentOffsetA', calibration.currentOffsetA],
    ['currentGain', calibration.currentGain],
    ['temperatureOffsetC', calibration.temperatureOffsetC]
  ];
  for (const [name, arr] of arrays) {
    if (!Array.isArray(arr) || arr.length !== n)
      fail(`calibration.${name} harus array sepanjang ${n}`);
    if (arr.some((x) => typeof x !== 'number' || !Number.isFinite(x)))
      fail(`calibration.${name} mengandung nilai bukan angka`);
  }

  if (system.protection.debounceSamples < 1)
    fail('protection.debounceSamples minimal 1');
}

function load() {
  const system = readJson('system.json');
  const calibration = readJson('calibration.json');

  validate(system, calibration);

  const config = {
    ...system,
    calibration,

    // Nilai turunan yang sering dipakai, dihitung sekali di sini.
    derived: {
      cellCount: system.battery.cellCount,
      packNominalV: system.battery.cellCount * system.battery.nominalCellVoltage,
      packOverVoltage: system.battery.cellCount * system.thresholds.cellOverVoltage,
      packUnderVoltage: system.battery.cellCount * system.thresholds.cellUnderVoltage,

      // Ketidakpastian delta-V. Tegangan sel adalah selisih dua pengukuran
      // simpul, sehingga ketidakpastiannya berlipat: u_cell = u_node * sqrt(2),
      // dan delta antar dua sel berlipat lagi.
      cellVoltageUncertainty:
        calibration.uncertainty.nodeVoltageV * Math.SQRT2,
      deltaVUncertainty:
        calibration.uncertainty.nodeVoltageV * 2
    }
  };

  return Object.freeze(config);
}

let cached = null;

module.exports = {
  get() {
    if (!cached) cached = load();
    return cached;
  },
  // Dipakai endpoint reload kalibrasi tanpa restart penuh.
  reload() {
    cached = load();
    return cached;
  }
};
