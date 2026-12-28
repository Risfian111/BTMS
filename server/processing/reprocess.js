'use strict';

/**
 * Pengolahan ulang data historis.
 *
 * Data asli hanya dibaca. Hasilnya selalu berupa paket baru di folder
 * tersendiri dan diberi status REPROCESSED: CSV BTMS-4, event, workbook
 * Excel, serta manifest.json berisi sumber, parameter, dan ketidakpastian.
 *
 * Perhitungannya memakai modul yang sama dengan data langsung (adapter MQTT,
 * SensorMonitor, SessionEnergy, ProtectionEngine), sehingga Ah, Wh, dan
 * validitas sensor sesi lama dan sesi baru dapat dibandingkan.
 *
 * Keputusan yang tidak boleh ditebak harus dinyatakan operator:
 *   inaPolarity    arah kabel sense shunt saat pengujian itu, tanpa nilai bawaan
 *   compensation   none (bawaan), r100, atau custom, dengan alasan tertulis.
 *                  Koefisien terbaru tidak otomatis berlaku untuk sesi lama
 *                  karena kabel, modul, dan beban dapat berbeda.
 * Satu sesi per proses. Tidak ada pilihan untuk mengolah semua sesi sekaligus.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { MqttTelemetryAdapter, MqttTelemetryError } = require('../mqtt/telemetry');
const { ProtectionEngine } = require('../pipeline/protect');
const { loadSnapshot } = require('../domain/discharge');
const { SessionSummary } = require('../session/summary');
const { CsvWriter } = require('../session/csv');
const { splitCanonicalCsv, toTable, writeSessionWorkbook } = require('../export/session-export');
const { safeFileName } = require('../export/xlsx');
const { freeBytes } = require('../util/disk');
const { KINDS, ProcessingError, loadSource, fileSha256 } = require('./source');

const STATUS = 'REPROCESSED';
const MANIFEST_SCHEMA = 'BTMS-REPROCESS-1';
const POLARITIES = ['discharge_positive', 'discharge_negative'];
const MIN_FREE_BYTES = 200 * 1024 * 1024;
const MAX_REJECT_DETAILS = 500;

const bad = (message) => new ProcessingError('INVALID_PARAMETER', message);

/** Memeriksa parameter. Nilai yang tidak dikenal ditolak, bukan diganti diam-diam. */
function readParameters(input, config) {
  const text = (v, max = 1000) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const number = (key, min, max, fallback) => {
    const v = input[key];
    if (v == null || v === '') return fallback;
    const x = typeof v === 'boolean' ? NaN : Number(v);
    if (!Number.isFinite(x) || x < min || x > max) throw bad(`${key} harus berupa angka ${min} sampai ${max}.`);
    return x;
  };
  const choice = (key, options, fallback) => {
    const v = input[key] ?? fallback;
    if (!options.includes(v)) throw bad(`${key} harus salah satu dari: ${options.join(', ')}.`);
    return v;
  };

  const sessionId = text(input.sessionId, 40);
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) throw bad('sessionId wajib diisi.');
  if (!POLARITIES.includes(input.inaPolarity)) {
    throw bad('Polaritas INA226 pada pengujian itu wajib dinyatakan (discharge_positive atau discharge_negative). ' +
      'Nilai saat ini tidak dipakai otomatis karena kabel sense shunt dapat berubah.');
  }
  const compensation = choice('compensation', ['none', 'r100', 'custom'], 'none');
  const reason = text(input.reason);
  if (compensation !== 'none' && !reason) {
    throw bad('Alasan penerapan kompensasi pada sesi ini wajib ditulis.');
  }
  const { r100 } = config.current;
  const { saneGain } = config.calibrationCapture;
  const p = {
    sessionId, source: choice('source', ['auto', 'database', 'csv'], 'auto'),
    inaPolarity: input.inaPolarity, bmsPolarity: choice('bmsPolarity', POLARITIES, config.current.polarity.bms),
    compensation, gain: null, offsetA: null, calibrationVersion: null,
    reason, operator: text(input.operator, 200),
    wirewoundCount: number('wirewoundCount', 1, config.load.maxResistors, null),
    maxGapMs: number('maxGapMs', config.integration.expectedIntervalMs + 1, 60000, config.integration.maxGapMs),
    effectiveCapacityAh: number('effectiveCapacityAh', 0.1, config.battery.nominalCapacityAh, config.battery.effectiveCapacityAh)
  };
  if (p.wirewoundCount !== null && !Number.isInteger(p.wirewoundCount)) throw bad('wirewoundCount harus bilangan bulat.');
  if (compensation === 'r100') {
    Object.assign(p, { gain: r100.gain, offsetA: r100.offsetA, calibrationVersion: r100.version });
  } else if (compensation === 'custom') {
    p.gain = number('gain', saneGain.min, saneGain.max, null);
    p.offsetA = number('offsetA', -1, 1, null);
    p.calibrationVersion = text(input.calibrationVersion, 80);
    if (p.gain === null || p.offsetA === null || !p.calibrationVersion) {
      throw bad('Kompensasi custom memerlukan gain, offsetA, dan calibrationVersion.');
    }
  } else if (['gain', 'offsetA', 'calibrationVersion'].some((key) => input[key] != null && input[key] !== '')) {
    throw bad('gain, offsetA, dan calibrationVersion hanya berlaku untuk compensation = custom.');
  }
  return p;
}

/** Konfigurasi khusus proses ini. Konfigurasi server tidak berubah. */
function processingConfig(config, p) {
  const { r100 } = config.current;
  const none = p.compensation === 'none';
  return {
    ...config,
    battery: { ...config.battery, effectiveCapacityAh: p.effectiveCapacityAh, capacityAh: p.effectiveCapacityAh },
    current: {
      ...config.current, primarySource: 'ina', inaHeadline: none ? 'raw' : 'compensated',
      polarity: { ina: p.inaPolarity, bms: p.bmsPolarity, overridePayload: true },
      // Verifikasi kalibrasi saat ini tidak berlaku mundur ke sesi lama.
      r100: none
        ? { ...r100, mode: 'RAW', version: 'NONE', gain: null, offsetA: null, loopOhm: null, rangeA: null, verified: false }
        : { ...r100, mode: 'PREVIEW', version: p.calibrationVersion, gain: p.gain, offsetA: p.offsetA,
          loopOhm: p.compensation === 'r100' ? r100.loopOhm : null, rangeA: null, verified: false, recompute: true }
    },
    integration: { ...config.integration, maxGapMs: p.maxGapMs },
    ingest: { ...config.ingest, allowedDeviceIds: [] }
  };
}

/** Metadata sesi lama dipertahankan; yang ditambahkan hanya parameter proses ini. */
function processingMetadata(session, cfg, p) {
  const count = p.wirewoundCount ?? session.metadata?.wirewoundCount ?? null;
  const own = p.wirewoundCount !== null;
  const nominal = own ? cfg.load.resistorNominalOhm : session.metadata?.resistorNominalOhm ?? null;
  return {
    ...session.metadata,
    wirewoundCount: count, resistorNominalOhm: nominal,
    equivalentOhm: count && nominal ? nominal / count : null,
    resistorPowerRatingW: own ? cfg.load.resistorPowerRatingW : session.metadata?.resistorPowerRatingW ?? null,
    wirewoundCountBasis: count === null ? 'TIDAK_DICATAT' : own ? 'DITETAPKAN_SAAT_PENGOLAHAN_ULANG' : 'METADATA_SESI',
    nominalCapacityAh: cfg.battery.nominalCapacityAh, effectiveCapacityAh: cfg.battery.effectiveCapacityAh,
    calibration: { ...cfg.current.r100 }, integration: { ...cfg.integration },
    polarity: { ina: p.inaPolarity, bms: p.bmsPolarity }, inaHeadline: cfg.current.inaHeadline,
    processingVersion: cfg.meta.processingVersion
  };
}

function uncertaintiesOf(source, p) {
  const list = [...source.uncertainties,
    'Polaritas INA226 dinyatakan operator saat pengolahan ulang, bukan dibaca dari rekaman.',
    p.compensation === 'none'
      ? 'Arus INA226 adalah nilai mentah yang terdampak resistor R100 onboard. Ah dan Wh INA226 cenderung lebih kecil dari arus sebenarnya.'
      : `Kompensasi ${p.calibrationVersion} belum diverifikasi untuk sesi ini. Kabel sense, modul, dan beban saat itu dapat berbeda dari saat koefisien ditentukan.`,
    'JK BMS adalah pembanding antarsensor, bukan alat ukur acuan.',
    'Permintaan beban tidak dicatat pada data ini, sehingga trip tidak disimpulkan dari turunnya arus.',
    'Alarm dinilai ulang dengan ambang saat ini, bukan ambang saat pengujian.'];
  if (p.wirewoundCount !== null) list.push(`Jumlah wirewound (${p.wirewoundCount}) ditetapkan saat pengolahan ulang, tidak berasal dari metadata sesi.`);
  return list;
}

// -- Folder hasil ----------------------------------------------------------------

/** YYYYMMDD_HHMMSS waktu Indonesia Barat. */
function slug(ms) {
  return new Date(ms + 7 * 3600000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
}

/** Folder kerja yang belum pernah ada. Hasil lama tidak pernah ditimpa. */
function createFolder(root, sessionId, now) {
  fs.mkdirSync(root, { recursive: true });
  for (let n = 1; ; n++) {
    const id = `${sessionId}_${slug(now)}${n > 1 ? `_${n}` : ''}`;
    if (fs.existsSync(path.join(root, id))) continue;
    try {
      fs.mkdirSync(path.join(root, `${id}.partial`));
      return id;
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
}

const describeFile = (file) => {
  const content = fs.readFileSync(file);
  return { name: path.basename(file), bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
};

const channel = (e) => ({
  ahDischarge: e.ahDischarge, ahCharge: e.ahCharge, whDischarge: e.whDischarge, whCharge: e.whCharge,
  integratedS: e.quality.integratedDurationS, missingS: e.quality.missingDurationS, coveragePct: e.quality.coveragePct
});

// -- Proses ------------------------------------------------------------------------

/**
 * @param {object} options
 * @param {object} options.config       konfigurasi server
 * @param {object} options.session      { id, startedAt, stoppedAt, simulated, metadata, previous }
 * @param {object} options.parameters   hasil readParameters
 * @param {object} [options.db]         koneksi better-sqlite3 untuk membaca raw_frames
 * @param {string} [options.csvFile]    CSV asli sesi
 * @param {string} [options.outputDir]  bawaan config.logging.reprocessedDir
 * @returns {Promise<object>} isi manifest.json
 */
async function reprocess({ config, session, parameters: p, db = null, dbPath = null, csvFile = null, outputDir = null, now = Date.now() }) {
  const root = path.resolve(outputDir || config.logging.reprocessedDir);
  fs.mkdirSync(root, { recursive: true });
  const free = freeBytes(root);
  if (free !== null && free < MIN_FREE_BYTES) {
    throw new ProcessingError('DISK_FULL', `Ruang disk tersisa ${Math.round(free / 1048576)} MB. Kosongkan minimal 200 MB sebelum mengolah ulang.`, 507);
  }
  const source = loadSource({ prefer: p.source, db, dbPath, csvFile, sessionId: p.sessionId });
  if (!source.rows.length) throw new ProcessingError('SOURCE_EMPTY', `Tidak ada baris yang dapat diolah pada ${source.name}.`, 422);

  const cfg = processingConfig(config, p);
  const first = source.rows[0].receivedAt;
  const last = source.rows.at(-1).receivedAt;
  const startedMs = Number.isFinite(Date.parse(session.startedAt)) ? Date.parse(session.startedAt) : first;
  const stoppedMs = Number.isFinite(Date.parse(session.stoppedAt)) ? Date.parse(session.stoppedAt) : last;
  const metadata = processingMetadata(session, cfg, p);
  const uncertainties = uncertaintiesOf(source, p);

  const id = createFolder(root, p.sessionId, now);
  const work = path.join(root, `${id}.partial`);
  const stem = safeFileName(path.basename(session.files?.data || session.id, '.csv'));
  const baseName = `${stem}_${STATUS}_${id.slice(p.sessionId.length + 1)}`;
  let writer = null;
  try {
    const run = {
      id: p.sessionId, startedAt: new Date(startedMs).toISOString(), stoppedAt: new Date(stoppedMs).toISOString(),
      durationSec: Math.round((stoppedMs - startedMs) / 1000), simulated: session.simulated,
      metadata, fileName: `${baseName}.csv`, headerExtra: {
        processing_status: STATUS, reprocessed_at: new Date(now).toISOString(), source_kind: source.kind,
        source_file: source.name, source_sha256: source.sha256, reprocess_reason: p.reason, reprocess_operator: p.operator,
        current_method: p.compensation === 'none' ? 'INA226 mentah tanpa kompensasi R100' : `INA226 EST ${p.calibrationVersion}`,
        firmware: 'Lihat firmware_version pada setiap baris jika dikirim perangkat.'
      }
    };
    const folder = { ...cfg, logging: { ...cfg.logging, logDir: work, eventDir: work, validationDir: work } };
    writer = new CsvWriter(folder);
    writer.open(run);
    const columns = writer._columns();

    const adapter = new MqttTelemetryAdapter(cfg, { mode: 'replay', onReject: (r) => reject(r.code, r.message) });
    const protection = new ProtectionEngine(cfg);
    const summary = new SessionSummary(cfg);
    const rejected = [];
    let current = null;
    const reject = (code, message) => {
      if (rejected.length < MAX_REJECT_DETAILS) {
        rejected.push({ ref: current.ref, timestamp: new Date(current.receivedAt).toISOString(), code, message });
      }
    };
    adapter.startSession({ metadata, startedMs });

    const processed = [];
    let used = 0;
    let mismatched = 0;
    for (const [k, row] of source.rows.entries()) {
      // Server tetap menerima data langsung selama proses berjalan.
      if (k % 100 === 0) await new Promise((resolve) => setImmediate(resolve));
      current = row;
      let t = null;
      try { t = adapter.adapt(row.input, row.receivedAt); }
      catch (err) { if (!(err instanceof MqttTelemetryError)) throw err; }
      if (!t) continue;
      const link = adapter.getStats();
      if (source.kind === 'CSV_LEGACY_V1') t.source = 'csv_v1';
      t.processingVersion = cfg.meta.processingVersion;
      t.communication = { state: 'REPLAY', lostPackets: link.lostPackets, duplicates: link.duplicates, invalidFrames: link.rejected + link.dropped };
      t.load = loadSnapshot(cfg, metadata, t);
      const status = protection.evaluate(t);
      summary.update(t, status);
      if (t.current.polarityMismatch) mismatched++;
      const values = writer.write(t, status, (row.receivedAt - startedMs) / 1000, row.payload);
      processed.push(Object.fromEntries(columns.map((name, i) => [name, values[i] ?? null])));
      used++;
    }
    writer.close();
    const energy = adapter.stopSession(stoppedMs);
    const stats = adapter.getStats();
    if (!used) throw new ProcessingError('SOURCE_EMPTY', 'Tidak ada sampel yang lolos pemeriksaan waktu dan format.', 422);

    const events = protection.getEvents();
    writer.writeEvents(run, events);
    const link = { lostPackets: stats.lostPackets, duplicates: stats.duplicates, invalidFrames: stats.rejected + stats.dropped };
    const result = summary.build(run, events, link, energy);
    if (mismatched) {
      uncertainties.unshift(`Arah arus INA226 dan JK BMS berlawanan pada ${mismatched} dari ${used} sampel. ` +
        'Kanal INA226 tidak diintegrasikan pada sampel itu. Periksa kembali polaritas yang dinyatakan.');
    }

    const processing = {
      status: STATUS, versi: cfg.meta.processingVersion, waktu_proses: new Date(now).toISOString(),
      operator: p.operator, alasan: p.reason, sumber: source.kind, keterangan_sumber: KINDS[source.kind],
      sha256_sumber: source.sha256, cakupan_sha256: source.sha256Of,
      polaritas_ina226: p.inaPolarity, polaritas_jk_bms: p.bmsPolarity,
      kompensasi: p.compensation, versi_kalibrasi: p.calibrationVersion, gain: p.gain, offset_a: p.offsetA,
      status_kalibrasi: p.compensation === 'none' ? 'TIDAK_DITERAPKAN' : 'UNVERIFIED',
      metode_integrasi: cfg.integration.method, basis_waktu: cfg.integration.timeBase, celah_maksimum_ms: p.maxGapMs,
      kapasitas_efektif_ah: p.effectiveCapacityAh, jumlah_wirewound: metadata.wirewoundCount,
      dasar_jumlah_wirewound: metadata.wirewoundCountBasis, trip_inferensi: 'TIDAK_DINILAI',
      comparisonMinCurrentA: cfg.current.comparisonMinCurrentA,
      ketidakpastian: Object.fromEntries(uncertainties.map((text, k) => [String(k + 1), text]))
    };
    const eventFile = path.join(work, `${baseName}_events.csv`);
    const workbook = path.join(work, `${baseName}.xlsx`);
    await writeSessionWorkbook(fs.createWriteStream(workbook, { flags: 'wx' }), {
      session: run, config: cfg, summary: result, sourceSha256: source.sha256,
      data: { name: source.name, comments: source.comments, ...toTable({ header: source.original.headers, rows: source.original.records }) },
      events: { name: path.basename(eventFile), ...toTable(splitCanonicalCsv(fs.readFileSync(eventFile, 'utf8'))) },
      validation: null, processed, processing, processingStatus: STATUS
    });

    // Bukti bahwa sumber CSV tidak berubah selama proses.
    const unchanged = source.kind === 'DATABASE_RAW_FRAMES' ? null : fileSha256(csvFile) === source.sha256;
    const byParameter = {};
    for (const e of events) byParameter[e.parameter] = (byParameter[e.parameter] || 0) + 1;
    const manifest = {
      schema: MANIFEST_SCHEMA, id, status: STATUS, createdAt: new Date(now).toISOString(),
      session: { id: session.id, startedAt: run.startedAt, stoppedAt: run.stoppedAt, simulated: session.simulated, metadata: session.metadata ?? null },
      source: { kind: source.kind, description: KINDS[source.kind], name: source.name, rows: source.rowCount,
        sha256: source.sha256, sha256Of: source.sha256Of, unchangedAfterProcessing: unchanged },
      parameters: p,
      processing: {
        version: cfg.meta.processingVersion, serverVersion: cfg.meta.serverVersion, csvSchema: 'BTMS-4',
        integration: { ...cfg.integration }, thresholds: cfg.thresholds, inferredTrip: 'TIDAK_DINILAI'
      },
      uncertainties,
      results: {
        samples: used, rejected: energy.quality.rejectReasons, lostPackets: stats.lostPackets, reboots: stats.reboots,
        durationS: (stoppedMs - startedMs) / 1000, complete: energy.quality.complete,
        ina226Raw: channel(energy.raw), ina226Est: p.compensation === 'none' ? null : channel(energy.compensated), jkBms: channel(energy.bms),
        current: { ina226Raw: result.current.inaRaw, ina226Est: p.compensation === 'none' ? null : result.current.inaEst, jkBms: result.current.bms },
        polarityMismatchSamples: mismatched, events: events.length, eventsByParameter: byParameter, trips: result.trips.total,
        temperature: result.sensors.map((s) => ({ sensor: `TT0${s.index}`, valid: s.temperature.valid, invalid: s.temperature.invalid, min: s.temperature.min, max: s.temperature.max }))
      },
      previous: session.previous ?? null,
      rejectedRows: rejected,
      files: { csv: describeFile(path.join(work, `${baseName}.csv`)), events: describeFile(eventFile), workbook: describeFile(workbook) }
    };
    fs.writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
    fs.renameSync(work, path.join(root, id));
    return manifest;
  } catch (err) {
    // Folder kerja dibuat oleh proses ini sendiri dan belum memuat hasil yang sah.
    try { writer?.close(); } catch { /* sudah tertutup */ }
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
    throw err;
  }
}

// -- Daftar hasil --------------------------------------------------------------------

function readManifest(root, id) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(path.resolve(root), id, 'manifest.json'), 'utf8'));
    return m.schema === MANIFEST_SCHEMA && m.id === id ? m : null;
  } catch { return null; }
}

/** Hasil pengolahan ulang, terbaru dulu. */
function listResults(root, sessionId = null) {
  let names = [];
  try { names = fs.readdirSync(path.resolve(root), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
  catch { return []; }
  return names.map((name) => readManifest(root, name))
    .filter((m) => m && (!sessionId || m.session.id === sessionId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

/** Lokasi berkas hasil, hanya yang tercantum pada manifest. */
function resultFile(root, id, name) {
  const m = readManifest(root, id);
  const known = m && ['manifest.json', ...Object.values(m.files).map((f) => f.name)].includes(name);
  return known ? path.join(path.resolve(root), id, name) : null;
}

module.exports = { STATUS, ProcessingError, readParameters, processingConfig, reprocess, listResults, readManifest, resultFile };
