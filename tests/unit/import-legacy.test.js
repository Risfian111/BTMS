'use strict';

/**
 * Uji impor CSV lama V1 terhadap fixture data nyata (tests/fixtures/legacy).
 * Nilai acuan berasal dari tests/fixtures/README.md (forensik).
 * Jalankan: node --test "tests/unit/import*.test.js"
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const imp = require('../../server/import');

const LEGACY = path.join(__dirname, '..', 'fixtures', 'legacy');
const read = (name) => fs.readFileSync(path.join(LEGACY, name));
const SESSION_INDEX = JSON.parse(read('sessions.json').toString('utf8'));

const S05_GZ = 'S05_0.8C_19mm_ASE_R1_20261220_2005.csv.gz';
const S05_HEAD = 'S05_head160.csv';
const S04 = 'S04_0.6C_20mm_ASE_R1_20261219_1445.csv';
const S03 = 'S03_0.4C_16mm_MET_R1_20261219_1222.csv';
const S01 = 'S01_0.4C_18mm_MET_R2_20261023_1959.csv';

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} != ${b} (tol ${tol})`);
/** Integrasi persis seperti forensik README: trapesium, gap maks 10 s, tanpa deadband. */
const FORENSIC_ENERGY = { energy: { maxGapMs: 10000, deadbandA: 0 } };

/** Ganti satu field CSV pada baris data ke-k (0-based) sebuah teks CSV V1. */
function patchCsv(text, edits) {
  const lines = text.split('\n');
  const headerIdx = lines.findIndex((l) => l.startsWith('timestamp,'));
  const header = lines[headerIdx].split(',');
  for (const { row, column, value } of edits) {
    const li = headerIdx + 1 + row;
    const f = lines[li].split(',');
    f[header.indexOf(column)] = value;
    lines[li] = f.join(',');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// S05 lengkap (gz)
// ---------------------------------------------------------------------------

test('S05 lengkap (gz): format, jumlah baris, waktu, seq wrap/hilang, duplikat — sesuai README', () => {
  const pv = imp.preview({ fileName: S05_GZ, content: read(S05_GZ), options: FORENSIC_ENERGY });
  assert.equal(pv.format.id, 'legacy_v1_mqtt');
  assert.equal(pv.format.confidence, 'exact');
  assert.equal(pv.reader.compressed, 'gzip');
  assert.equal(pv.checks.rows.dataRows, 2430);
  assert.equal(pv.checks.time.validCount, 2430);
  assert.equal(pv.checks.time.firstIso, '2026-12-20T13:05:40.561Z');
  assert.equal(pv.checks.time.lastIso, '2026-12-20T13:57:24.981Z');
  assert.equal(pv.checks.time.monotonic, true);
  assert.equal(pv.checks.time.intervals.over2xExpected, 77, '77 interval > 2 s');
  assert.equal(pv.checks.time.intervals.overMaxGap, 0, 'tidak ada celah > maxGapMs (5 s)');
  assert.equal(pv.checks.time.intervals.maxMs, 4136);
  assert.equal(pv.checks.seq.mode, 'uint8');
  assert.equal(pv.checks.seq.first, 77);
  assert.equal(pv.checks.seq.last, 105);
  assert.equal(pv.checks.seq.wraps, 12);
  assert.equal(pv.checks.seq.missing, 671);
  assert.equal(pv.checks.seq.expectedTotal, 3101, '2430 + 671 = jumlah sampel DB');
  assert.equal(pv.checks.seq.outOfOrder, 0);
  assert.equal(pv.checks.duplicates.hasDuplicates, false);
  assert.equal(pv.checks.elapsed.consistent, true);
  assert.equal(pv.checks.session.headS, 0.605);
  assert.equal(pv.canCommit, true);
  assert.equal(pv.origin, 'imported');
  assert.equal(pv.targetDatabase, 'experiment');
});

test('S05 lengkap: tanda discharge negatif terdeteksi, tanpa saran koreksi', () => {
  const pv = imp.preview({ fileName: S05_GZ, content: read(S05_GZ) });
  const s = pv.checks.sign;
  assert.equal(s.status, 'discharge_negative');
  assert.equal(s.suggestion, 'none');
  assert.equal(s.ina.median, -8.737);
  assert.equal(s.ina.positive, 0);
  close(s.bms.median, -13.8, 0.01, 'median BMS');
  assert.equal(s.bms.positive, 0);
  assert.equal(pv.mappingSuggested.signCorrection, 'none');
});

test('S05 lengkap: T1 macet (54,0..56,4 °C) terdeteksi dan disarankan dikecualikan; T2..T6 OK', () => {
  const pv = imp.preview({ fileName: S05_GZ, content: read(S05_GZ) });
  const [t1, ...others] = pv.checks.temperature.channels;
  assert.equal(t1.index, 1);
  assert.equal(t1.status, 'suspect');
  assert.ok(t1.issues.includes('stuck'), t1.issues.join(','));
  assert.ok(t1.issues.includes('persistent_outlier'));
  assert.equal(t1.min, 54);
  assert.equal(t1.max, 56.4);
  for (const c of others) assert.equal(c.status, 'ok', c.message);
  assert.deepEqual(pv.checks.temperature.suggestedExcluded, [1]);
  assert.deepEqual(pv.mappingSuggested.metadata.excludedTemperatureChannels, [1]);
  assert.ok(pv.warnings.some((w) => w.code === 'temperature_channel_suspect' && w.channel === 1));
});

test('S05 lengkap: pratinjau energi = forensik (INA −7,4917 Ah/−126,595 Wh; BMS −11,8026 Ah/−199,434 Wh)', () => {
  const pv = imp.preview({ fileName: S05_GZ, content: read(S05_GZ), options: FORENSIC_ENERGY });
  const e = pv.stats.energyPreview;
  close(e.ina.ahNet, -7.4917, 5e-5, 'Ah INA');
  close(e.ina.whNet, -126.595, 5e-4, 'Wh INA');
  close(e.bms.ahNet, -11.8026, 5e-5, 'Ah BMS');
  close(e.bms.whNet, -199.434, 5e-4, 'Wh BMS');
  assert.equal(e.ina.gapCount, 0);
  assert.equal(e.ina.coveragePct, 100);
  // Default config (deadband 0,1 A, gap 5 s) memberi angka yang sama untuk S05.
  const def = imp.preview({ fileName: S05_GZ, content: read(S05_GZ) }).stats.energyPreview;
  close(def.ina.ahNet, -7.4917, 5e-5, 'Ah INA (config)');
});

test('S05 lengkap: parseAll -> 2.430 NormalizedSample berlabel imported, raw = baris asli', () => {
  const content = read(S05_GZ);
  const { samples, report } = imp.parseAll({ fileName: S05_GZ, content });
  assert.equal(samples.length, 2430);
  assert.equal(report.sampleCount, 2430);
  assert.deepEqual(report.skipped, []);
  const first = samples[0];
  assert.equal(first.v, 2);
  assert.equal(first.origin, 'imported');
  assert.equal(first.source, 'import');
  assert.equal(first.timeBasis, 'file');
  assert.equal(first.tMs, Date.parse('2026-12-20T13:05:40.561Z'));
  assert.equal(first.receivedMs, first.tMs);
  assert.equal(first.seq, 77);
  assert.equal(first.cellVoltageSource, 'bms');
  assert.equal(first.raw.startsWith('2026-12-20T13:05:40.561Z,0.6,77,'), true);
  assert.equal(samples[2429].seq, 105);
  assert.equal(samples[2429].tMs, Date.parse('2026-12-20T13:57:24.981Z'));
  // valid_node/valid_current = 0 (boilerplate) TIDAK menginvalidasi current_A.
  assert.equal(samples.filter((s) => s.current.inaRaw !== null).length, 2430);
  // Kolom kosong -> null, bukan 0.
  assert.equal(first.bms.socPct, null);
  assert.equal(first.pack.shuntMv, null);
  // ah_session/wh_session/soc_pct V1 tidak dipakai.
  const cols = report.mappingUsed.columns;
  assert.equal(cols.ah_session.target, null);
  assert.equal(cols.ah_session.ignoreReason, 'legacy_energy_not_integrated');
  assert.equal(cols.wh_session.ignoreReason, 'legacy_energy_not_integrated');
  assert.equal(cols.soc_pct.ignoreReason, 'legacy_soc_placeholder');
  assert.equal(cols.valid_current.ignoreReason, 'legacy_boilerplate_valid');
  assert.equal(cols.status.ignoreReason, 'legacy_alarm_state');
  // seq yang hilang tercatat per sampel (sebab: throttle CSV V1 atau paket hilang).
  const gapped = samples.filter((s) => s.flags.seqGap > 0);
  assert.equal(gapped.reduce((a, s) => a + s.flags.seqGap, 0), 671);
  assert.ok(gapped[0].warnings.some((w) => w.code === 'seq_gap'));
  assert.equal(samples.some((s) => s.flags.outOfOrder), false);
  // Deterministik: parse ulang memberi previewId sama.
  assert.equal(imp.parseAll({ fileName: S05_GZ, content }).report.previewId, report.previewId);
});

// ---------------------------------------------------------------------------
// S05 head (160 baris)
// ---------------------------------------------------------------------------

test('S05 head: metadata lama -> legacyMetadata; TIDAK pernah dipetakan ke wirewoundCount', () => {
  const pv = imp.preview({ fileName: S05_HEAD, content: read(S05_HEAD) });
  const m = pv.legacyMetadata;
  assert.equal(pv.checks.rows.dataRows, 160);
  assert.equal(m.sessionId, 'S05');
  assert.equal(m.startedAt, '2026-12-20T13:05:39.956Z');
  assert.equal(m.cRate, '0.8C');
  assert.equal(m.currentSetpointA, 17.6);
  assert.equal(m.cellSpacingMm, 19);
  assert.equal(m.workingFluid, 'Aseton');
  assert.equal(m.workingFluidCode, 'ASE');
  assert.equal(m.repetition, 1);
  assert.equal(m.repetitionOf, 3);
  assert.equal(m.targetDurationMin, 75);
  assert.equal(m.operator, 'CAYO');
  assert.equal(m.notes, null, "'-' = tidak diisi");
  assert.equal(m.simulated, false);
  assert.equal(m.columnsDeclared, 46);
  assert.equal(m.headerLines.length, 25);
  assert.equal(m.boilerplate.shunt, '6x 100A/75mV terpasang seri (redundan)');
  assert.equal(m.boilerplate.current_method, 'median dari 6 kanal INA226');
  assert.equal(m.boilerplate.firmware, '1.3  server: 1.0');
  const meta = pv.mappingSuggested.metadata;
  assert.equal(meta.wirewoundCount, null);
  assert.match(meta.wirewoundCountNote, /3 tingkat beban/);
  assert.match(meta.wirewoundCountNote, /TIDAK ditetapkan otomatis/);
  assert.match(meta.wirewoundCountNote, /0\.8C/);
  assert.equal(meta.cellSpacingMm, 19);
  assert.equal(meta.workingFluid, 'ASE');
  assert.equal(meta.repetition, 1);
  assert.equal(meta.operator, 'CAYO');
  assert.equal(JSON.stringify(pv.mappingSuggested.columns).includes('wirewound'), false);
});

test('S05 head: langkah beban terdeteksi (diam -> ≈3,39 -> ≈6,40 -> ≈8,9 A) tanpa menetapkan jumlah wirewound', () => {
  const pv = imp.preview({ fileName: S05_HEAD, content: read(S05_HEAD) });
  const load = pv.checks.load;
  assert.equal(load.channel, 'ina');
  assert.equal(load.loadDetected, true);
  assert.equal(load.stepped, true);
  const loads = load.levels.filter((l) => l.kind === 'load');
  assert.equal(loads.length, 3);
  close(loads[0].medianA, -3.389, 0.005);
  close(loads[1].medianA, -6.4, 0.02);
  assert.ok(loads[2].medianAbsA > 8.5 && loads[2].medianAbsA < 9.2);
  assert.ok(loads[0].startOffsetS > 2.5 && loads[0].startOffsetS < 3.5, 'beban INA mulai ≈ +3,6 s dari awal sesi');
});

test('S05 head: lag BMS — arus BMS 0.00 saat INA sudah −3,403 A adalah nol terukur (bukan null)', () => {
  const pv = imp.preview({ fileName: S05_HEAD, content: read(S05_HEAD) });
  const row = pv.sampleRows[3];
  assert.equal(row.iso, '2026-12-20T13:05:43.578Z');
  assert.equal(row.sample.current.inaRaw, -3.403);
  assert.equal(row.sample.current.bmsRaw, 0);
  assert.equal(row.sample.bms.currentValid, true);
  assert.equal(pv.sampleRows[4].sample.current.bmsRaw, -5.28);
  assert.equal(pv.sampleRows.length, 20);
  assert.equal(row.sample.pack.powerInaReportedW, -65);
});

test('aturan substitusi V1: pack_V = jumlah sel (4 desimal) -> tegangan INA null, nilai = jumlah sel BMS', () => {
  const text = patchCsv(read(S05_HEAD).toString('utf8'), [{ row: 0, column: 'pack_V', value: '19.9260' }]);
  const { samples, report } = imp.parseAll({ fileName: S05_HEAD, content: text });
  const s = samples[0];
  assert.equal(s.pack.voltageIna, null);
  assert.equal(s.pack.cellSumBms, 19.926);
  assert.equal(s.pack.powerInaReportedW, null);
  assert.ok(s.warnings.some((w) => w.code === 'legacy_pack_voltage_substituted'));
  assert.equal(report.checks.legacyPackSubstitution.rows, 1);
  // Baris lain tidak terpengaruh.
  assert.equal(samples[1].pack.voltageIna, 19.948);
});

test('nilai tidak masuk akal -> null + warning; mask NTC V1 dihormati', () => {
  const text = patchCsv(read(S05_HEAD).toString('utf8'), [
    { row: 0, column: 'cell_V2', value: '0.0000' },
    { row: 1, column: 'pack_V', value: '2.4800' },
    { row: 2, column: 'valid_temp', value: '62' },
    { row: 3, column: 'temp_C4', value: '-31.40' },
    { row: 4, column: 'current_A', value: 'abc' }
  ]);
  const pv = imp.preview({ fileName: S05_HEAD, content: text });
  const r = pv.sampleRows;
  assert.equal(r[0].sample.cells[1].voltage, null);
  assert.equal(r[0].sample.cells[1].valid, false);
  assert.equal(r[0].sample.pack.cellSumBms, null, 'jumlah sel hanya bila keenam sel valid');
  assert.ok(r[0].sample.warnings.some((w) => w.code === 'cell_voltage_implausible'));
  assert.equal(r[1].sample.pack.voltageIna, null);
  assert.equal(r[1].sample.pack.powerInaReportedW, null);
  assert.ok(r[1].sample.warnings.some((w) => w.code === 'ina_voltage_implausible'));
  assert.equal(r[2].sample.temperatures[0].value, null, 'valid_temp 62 -> bit T1 mati');
  assert.equal(r[2].sample.flags.ntcMask, 62);
  assert.ok(r[2].sample.warnings.some((w) => w.code === 'ntc_invalid'));
  assert.equal(r[3].sample.temperatures[3].value, null);
  assert.ok(r[3].sample.warnings.some((w) => w.code === 'temperature_out_of_range'));
  assert.equal(r[4].sample.current.inaRaw, null);
  assert.ok(r[4].sample.warnings.some((w) => w.code === 'value_unparseable'));
  assert.equal(pv.checks.ranges.perTarget['cells[2].voltage'].outOfRange, 1);
  assert.equal(pv.checks.ranges.perTarget['pack.voltageIna'].rejectedMin, 2.48);
  assert.equal(pv.checks.columns.columns.current_A.invalid, 1);
});

// ---------------------------------------------------------------------------
// S04
// ---------------------------------------------------------------------------

test('S04: temp_C4 kosong semua, temp_C1 kosong 16 baris & melompat, ekor senyap 88 s (indeks sesi)', () => {
  const pv = imp.preview({ fileName: S04, content: read(S04), options: { sessionIndex: SESSION_INDEX, ...FORENSIC_ENERGY } });
  assert.equal(pv.format.id, 'legacy_v1_mqtt');
  assert.equal(pv.checks.rows.dataRows, 89);
  assert.ok(pv.checks.columns.allEmpty.includes('temp_C4'));
  const t1 = pv.checks.temperature.channels[0];
  const t4 = pv.checks.temperature.channels[3];
  assert.equal(t4.status, 'unavailable');
  assert.equal(t4.validCount, 0);
  assert.equal(t1.missingCount, 16);
  assert.equal(t1.status, 'suspect');
  assert.ok(t1.issues.includes('erratic'));
  assert.deepEqual(pv.checks.temperature.suggestedExcluded, [1]);
  assert.deepEqual(pv.checks.temperature.unavailable, [4]);
  const sess = pv.checks.session;
  assert.equal(sess.source, 'session_index');
  assert.equal(sess.silentTail, true);
  close(sess.tailS, 88.881, 0.001, 'ekor senyap');
  assert.ok(pv.warnings.some((w) => w.code === 'silent_tail'));
  // Status alarm V1 hanya dicatat.
  assert.deepEqual(Object.keys(pv.legacySummary.statusCounts).sort(), ['ALARM', 'BMS_TRIP', 'NORMAL', 'WARNING']);
  // Energi forensik.
  const e = pv.stats.energyPreview;
  close(e.ina.ahNet, -0.1593, 5e-5, 'Ah INA');
  close(e.ina.whNet, -2.7735, 5e-5, 'Wh INA');
  close(e.bms.ahNet, -0.2500, 5e-5, 'Ah BMS');
  close(e.bms.whNet, -4.3550, 5e-5, 'Wh BMS');
  // Langkah beban: dua tingkat stabil + tingkat singkat ≈3,39 A.
  assert.equal(pv.checks.load.loadLevels, 2);
  assert.equal(pv.checks.load.shortLevels.length, 1);
  close(pv.checks.load.shortLevels[0].medianAbsA, 3.39, 0.01);
});

test('S04 events: trip inferensi V1 dan event terbuka diringkas sebagai catatan historis', () => {
  const pv = imp.preview({ fileName: S04, content: read(S04), options: { eventsContent: read(S04.replace('.csv', '_events.csv')) } });
  assert.equal(pv.legacyEvents.count, 6);
  assert.equal(pv.legacyEvents.inferredTrips, 2);
  assert.equal(pv.legacyEvents.open, 1);
  assert.equal(pv.legacyEvents.byType.ALARM, 4);
  assert.equal(pv.legacyEvents.rows[0].note, 'disimpulkan dari arus jatuh ke nol saat beban diset, bukan dibaca dari BMS');
});

// ---------------------------------------------------------------------------
// S03
// ---------------------------------------------------------------------------

test('S03: tanpa beban, T1 melompat, seq 137/142/147 hilang, Ah = 0 terhitung (bukan placeholder)', () => {
  const pv = imp.preview({ fileName: S03, content: read(S03), options: { sessionIndex: SESSION_INDEX } });
  assert.equal(pv.checks.rows.dataRows, 15);
  assert.equal(pv.checks.load.loadDetected, false);
  assert.match(pv.checks.load.note, /Tidak ada beban terdeteksi/);
  assert.equal(pv.checks.sign.status, 'no_load');
  assert.equal(pv.checks.sign.suggestion, 'none');
  const t1 = pv.checks.temperature.channels[0];
  assert.equal(t1.status, 'suspect');
  assert.ok(t1.issues.includes('erratic'));
  assert.equal(t1.min, -12.8);
  assert.equal(t1.max, 72);
  assert.equal(pv.checks.seq.missing, 3);
  assert.deepEqual(pv.checks.seq.gaps.map((g) => g.fromSeq + 1), [137, 142, 147]);
  assert.equal(pv.checks.session.silentTail, false);
  const e = pv.stats.energyPreview;
  assert.equal(e.ina.ahDischarge, 0);
  assert.equal(e.ina.coveragePct, 100);
  assert.equal(pv.legacySummary.statusCounts.BMS_TRIP, 13);
  assert.equal(pv.mappingSuggested.metadata.wirewoundCount, null);
});

// ---------------------------------------------------------------------------
// S01 (simulasi, era serial)
// ---------------------------------------------------------------------------

test('S01: format serial V1 + header simulated YES -> origin simulated, hanya DB simulasi', () => {
  const pv = imp.preview({ fileName: S01, content: read(S01), options: { sessionIndex: SESSION_INDEX, ...FORENSIC_ENERGY } });
  assert.equal(pv.format.id, 'legacy_v1_serial');
  assert.equal(pv.format.era, 'serial');
  assert.equal(pv.legacyMetadata.simulated, true);
  assert.equal(pv.checks.simulation.simulated, true);
  assert.equal(pv.origin, 'simulated');
  assert.equal(pv.targetDatabase, 'simulation');
  assert.ok(pv.warnings.some((w) => w.code === 'simulated_data'));
  assert.equal(pv.mappingSuggested.columns.vnode1.ignoreReason, 'legacy_node_voltage');
  assert.equal(pv.mappingSuggested.columns.power_W.ignoreReason, 'legacy_derived');
  const e = pv.stats.energyPreview;
  close(e.ina.ahNet, -0.04644, 5e-6, 'Ah');
  close(e.ina.whNet, -0.9356, 5e-5, 'Wh');
  assert.equal(e.bms, null, 'S01 tanpa kanal BMS');
  const { samples } = imp.parseAll({ fileName: S01, content: read(S01) });
  assert.equal(samples.length, 20);
  for (const s of samples) {
    assert.equal(s.origin, 'simulated');
    assert.equal(s.cellVoltageSource, 'simulator');
    assert.equal(s.current.bmsRaw, null);
  }
  assert.equal(samples[0].pack.voltageIna, 20.1492, 'era serial: pack_V = vnode6 tetap tegangan INA');
});

test('crossCheck nama file vs header dan parseLegacyFileName', () => {
  const parsed = imp.parseLegacyFileName('data/S04_0.6C_20mm_ASE_R1_20261219_1445.csv');
  assert.deepEqual(parsed, {
    sessionId: 'S04', cRate: '0.6C', cellSpacingMm: 20, fluidCode: 'ASE', repetition: 1, dateLocal: '2026-12-19', timeLocal: '14:45'
  });
  const pv = imp.preview({ fileName: 'S04_0.6C_22mm_ASE_R1_20261219_1445.csv', content: read(S04) });
  assert.ok(pv.warnings.some((w) => w.code === 'legacy_filename_mismatch' && /cellSpacingMm/.test(w.message)));
});
