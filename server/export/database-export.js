'use strict';

/**
 * Ekspor sampel database sesuai filter aktif (perangkat, sesi, dari/sampai),
 * seluruh baris, bukan hanya halaman tabel yang terlihat.
 *
 * Data dibaca per batch dengan paginasi keyset (sample_id) dan langsung
 * ditulis ke respons, sehingga dataset besar tidak ditahan di memori dan
 * penulisan telemetri yang sedang berjalan tidak terblokir.
 */

const { createWorkbook, writeTable, writeSummarySheet, localDate, tzLabel, safeFileName, stamp } = require('./xlsx');
const { formatRow, encodeExcelCsv } = require('./csv-format');

const { measurements } = require('./measurements');

// Satu batch menahan event loop sekitar 0,1 s. Nilai lebih besar menunda
// penerimaan data dan penilaian alarm selama ekspor.
const BATCH = 250;

function headers(cellCount) {
  const perCell = [];
  for (let i = 1; i <= cellCount; i++) {
    perCell.push(`cell${i}_V`, `cell${i}_V_valid`, `temp${i}_C`, `temp${i}_valid`, `bms${i}_V`);
  }
  return [
    'sample_id', 'waktu_lokal', 'timestamp_utc', 'perangkat', 'sumber', 'sesi', 'seq', 'uptime_ms',
    'pack_V', 'current_A', 'power_W', 'current_spread_A', 'soc_estimasi_pct', 'ah_session', 'wh_session',
    'cell_v_min', 'cell_v_min_idx', 'cell_v_max', 'cell_v_max_idx', 'dv_cell_V',
    'temp_min_C', 'temp_min_idx', 'temp_max_C', 'temp_max_idx', 'temp_avg_C',
    'status', 'bms_trip', 'alarm_bits', 'valid',
    ...perCell, ...Object.keys(measurements({}, {}, cellCount))
  ];
}

const b01 = (v) => (v == null ? null : v ? 1 : 0);

/** Satu sampel ter-hidrasi -> array nilai sesuai headers(). */
function rowValues(r, cellCount) {
  const t = r.telemetry;
  const cells = new Map((t.cells || []).map((c) => [c.index, c]));
  const perCell = [];
  for (let i = 1; i <= cellCount; i++) {
    const c = cells.get(i) || {};
    perCell.push(c.voltage ?? null, b01(c.voltageValid), c.temperature ?? null, b01(c.temperatureValid), c.bmsVoltage ?? null);
  }
  return [
    r.id, localDate(t.tServerMs), r.receivedAt, r.deviceId, t.source, r.sessionId, r.sequence, t.tArduino,
    t.pack.voltage, t.pack.current, t.pack.power, t.pack.currentSpread, t.pack.socIndicative, t.pack.ahSession, t.pack.whSession,
    t.voltage.min, t.voltage.minCell, t.voltage.max, t.voltage.maxCell, t.voltage.delta,
    t.temp.min, t.temp.minSensor, t.temp.max, t.temp.maxSensor, t.temp.avg,
    t.status.overall, t.status.bmsTripped ? 1 : 0, t.alarmBits, t.pack.valid ? 1 : 0,
    ...perCell, ...Object.values(measurements(t, t.status, cellCount))
  ];
}

/** Async iterator semua baris yang cocok; berhenti bila `isAborted()` true. */
async function* iterateRows(database, filter, maxId, cellCount, isAborted = () => false) {
  let after = 0;
  for (;;) {
    if (isAborted()) return;
    const batch = database.exportBatch(filter, after, maxId, BATCH);
    if (!batch.length) return;
    for (const r of batch) yield rowValues(r, cellCount);
    after = batch[batch.length - 1].id;
    // Beri giliran event loop agar telemetri live tetap diproses.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function exportFileName(filter, info, ext) {
  const parts = ['btms_database', filter.deviceId || 'semua-perangkat'];
  if (filter.sessionId) parts.push(filter.sessionId);
  parts.push(`${stamp(info.firstMs)}_sd_${stamp(info.lastMs)}`);
  return `${safeFileName(parts.join('_'))}.${ext}`;
}

function filterRows(filter, info) {
  const at = (ms) => (Number.isFinite(ms) ? localDate(ms) : null);
  return [
    ['Perangkat', filter.deviceId || 'Semua perangkat'],
    ['Sesi', filter.sessionId || 'Semua sesi'],
    [`Dari (${tzLabel()})`, filter.from ? at(Date.parse(filter.from)) : 'Tanpa batas'],
    [`Sampai (${tzLabel()})`, filter.to ? at(Date.parse(filter.to)) : 'Tanpa batas'],
    ['Jumlah sampel', info.count, '#,##0'],
    [`Sampel pertama (${tzLabel()})`, at(info.firstMs)],
    [`Sampel terakhir (${tzLabel()})`, at(info.lastMs)],
    [`Diekspor (${tzLabel()})`, localDate(Date.now())]
  ];
}

async function writeDatabaseXlsx(stream, { database, filter, info, cellCount, isAborted }) {
  const wb = createWorkbook(stream);
  writeSummarySheet(wb, 'Ringkasan', {
    title: 'Ekspor Database Telemetri BTMS',
    subtitle: 'Seluruh sampel yang cocok dengan filter halaman Database, urut waktu.',
    sections: [
      { heading: 'Filter', rows: filterRows(filter, info) },
      { heading: 'Keterangan ekspor', rows: [
        ['Waktu', `waktu_lokal dalam ${tzLabel()} (Asia/Jakarta); timestamp_utc = nilai asli UTC.`],
        ['Kolom *_valid', '1 = valid, 0 = tidak valid, kosong = tidak tercatat'],
        ['current_method kosong', 'Sampel dari versi 1.x, disalin apa adanya. current_A adalah arus INA226 mentah dengan tanda asli dan ' +
          'tidak dapat digabung langsung dengan sampel baru. Gunakan pengolahan ulang per sesi.'],
        ['soc_estimasi_pct', 'Estimasi dari muatan sesi, bukan SoC BMS.'],
        ['alarm_bits', 'Register alarm JK BMS apa adanya. Arti bit mengikuti alarms.bmsAlarmBits pada config/system.json dan perlu dicocokkan dengan dokumen JK BMS.'],
        ['Warna header', 'Biru = nilai numerik · Hijau = waktu · Abu-abu = teks/status']
      ] }
    ]
  });
  const sample = database.exportBatch(filter, 0, info.maxId, 200).map((r) => rowValues(r, cellCount));
  const rows = await writeTable(wb, 'Data', headers(cellCount),
    iterateRows(database, filter, info.maxId, cellCount, isAborted), { sampleRows: sample, yieldEvery: 0 });
  await wb.commit();
  return rows;
}

/** CSV untuk Excel (UTF-16LE + tab), ditulis bertahap dengan memperhatikan backpressure. */
async function writeDatabaseCsv(res, { database, filter, info, cellCount, isAborted }) {
  const write = (buf) => (res.write(buf) ? Promise.resolve() : new Promise((r) => res.once('drain', r)));
  const csvValue = (v) => (v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : v);
  // BOM + header; baris data per batch.
  await write(encodeExcelCsv([formatRow(headers(cellCount))]));
  let count = 0;
  let lines = [];
  for await (const values of iterateRows(database, filter, info.maxId, cellCount, isAborted)) {
    lines.push(formatRow(values.map(csvValue)));
    count++;
    if (lines.length >= BATCH) {
      await write(Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf16le'));
      lines = [];
    }
  }
  if (lines.length) await write(Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf16le'));
  res.end();
  return count;
}

module.exports = { headers, rowValues, exportFileName, writeDatabaseXlsx, writeDatabaseCsv };
