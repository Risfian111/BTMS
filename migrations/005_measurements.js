'use strict';

/**
 * Migrasi 005. Menambah kolom pada tabel lama lalu menjalankan
 * 005_measurements.sql. Aman dijalankan ulang: kolom yang sudah ada dilewati.
 */

const fs = require('fs');
const path = require('path');

const COLUMNS = {
  // Kosong = baris versi lama (arus INA226 mentah, tanda asli).
  telemetry_samples: [['current_method', 'TEXT']],
  cell_readings: [
    ['temperature_raw', 'REAL'],        // angka dari perangkat, termasuk yang ditolak
    ['temperature_filtered', 'REAL'],   // median lalu EMA, hanya tampilan
    ['temperature_status', 'TEXT'],
    ['temperature_reasons', 'TEXT'],
    ['temperature_uncertain', 'INTEGER'],
    ['adc_raw', 'INTEGER'],
    ['temperature_rise', 'REAL'],
    ['voltage_change', 'REAL'],
    ['voltage_sag', 'REAL'],
    ['voltage_recovery', 'REAL']
  ],
  protection_events: [
    ['event_type', 'TEXT'],             // ALARM / BMS_TRIP / FAULT. Kolom type lama hanya mengenal dua nilai.
    ['category', 'TEXT'],
    ['severity', 'TEXT'],
    ['uncertain', 'INTEGER'],
    ['end_note', 'TEXT']
  ]
};

function up(db) {
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const existing = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table));
    for (const [name, type] of columns) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec(fs.readFileSync(path.join(__dirname, '005_measurements.sql'), 'utf8'));
}

module.exports = { up };
