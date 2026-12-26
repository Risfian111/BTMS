'use strict';

/**
 * Pratinjau impor dan konversi penuh (gelombang 1: belum menulis database).
 *
 *   preview({ fileName, content, mapping, signCorrection, options })
 *     -> { previewId, format, columns, mappingSuggested, sampleRows, checks,
 *          legacyMetadata, warnings, stats, ... }
 *   parseAll({ fileName, content, mapping, signCorrection, options })
 *     -> { samples: NormalizedSample[], report }
 *
 * Keduanya deterministik: tidak memakai jam sistem maupun bilangan acak.
 * previewId = hash(isi file + pemetaan pengguna + parameter yang memengaruhi
 * hasil), sehingga ImportService dapat menyimpan pratinjau dan memastikan
 * commit memakai isi & pemetaan yang sama persis.
 *
 * options:
 *   config          konfigurasi efektif (default: require('config').get())
 *   sessionIndex    isi data/sessions.json V1 (array) — untuk ekor senyap & flag simulasi
 *   eventsContent   isi *_events.csv V1 — diringkas sebagai catatan historis
 *   deviceId        ID perangkat untuk semua sampel (CSV V1 tidak memuatnya)
 *   simulated       true = pengguna menyatakan file simulasi
 *   delimiter, hasHeader, maxBytes   opsi pembaca CSV
 *   energy          { maxGapMs, deadbandA } untuk pratinjau energi saja
 *   stuck           { maxRangeC, minOthersRangeC, minSamples } heuristik sensor macet
 */

const crypto = require('crypto');
const path = require('path');
const { readCsv } = require('./csv-reader');
const { detectFormat } = require('./formats');
const legacy = require('./legacy-csv');
const { resolveMapping, describeMapping, mapRecords, rangesFromConfig, TARGETS } = require('./mapping');
const { runChecks } = require('./checks');
const { buildSamples, validateSignCorrection, signCorrectionMessage, ImportError } = require('./to-normalized');
const { cleanCell } = require('./values');

const PREVIEW_VERSION = 1;
const SAMPLE_ROWS = 20;
const SEQ_UINT8_FORMATS = Object.freeze(['legacy_v1_mqtt', 'legacy_v1_serial', 'processed_v2', 'raw_v2']);

function getConfig(options) {
  if (options && options.config) return options.config;
  return require('../../config').get();
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function contentBytes(content) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (Buffer.isBuffer(content)) return content;
  if (content instanceof Uint8Array) return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (content instanceof ArrayBuffer) return Buffer.from(content);
  throw new ImportError('invalid_content', 'Isi file harus berupa teks atau Buffer.');
}

/** JSON dengan kunci terurut (untuk hash deterministik). */
function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function normalizeUserMapping(mapping) {
  if (mapping === null || mapping === undefined) return null;
  if (typeof mapping === 'object' && !Array.isArray(mapping) && Object.keys(mapping).length === 0) return null;
  return mapping;
}

function baseName(fileName) {
  return fileName ? path.basename(String(fileName).replace(/\\/g, '/')).replace(/\.gz$/i, '') : null;
}

function findSessionEntry(sessionIndex, legacyMetadata, fileName) {
  const list = Array.isArray(sessionIndex) ? sessionIndex
    : (sessionIndex && Array.isArray(sessionIndex.sessions) ? sessionIndex.sessions : null);
  if (!list) return null;
  const id = legacyMetadata && legacyMetadata.sessionId;
  const name = baseName(fileName);
  return list.find((e) => e && id && e.id === id) ||
    list.find((e) => e && name && e.files && e.files.data === name) || null;
}

/** Metadata per-baris Processed CSV V2 (session_id, wirewound_count, …) + blok '#'. */
function collectFileMetadata(csv, format) {
  const comments = {};
  for (const c of csv.comments) {
    const m = /^#\s*([A-Za-z][\w.-]*)\s*[:=]\s?(.*)$/.exec(c.text);
    if (m && !(m[1] in comments)) comments[m[1]] = m[2].trim();
  }
  if (format.id !== 'processed_v2') return Object.keys(comments).length ? { comments } : null;
  const cols = ['session_id', 'wirewound_count', 'resistor_ohm', 'equivalent_resistance_ohm', 'cell_spacing_mm', 'working_fluid', 'repetition'];
  const columns = {};
  for (const name of cols) {
    const idx = csv.header.indexOf(name);
    if (idx < 0) continue;
    const distinct = [];
    for (const row of csv.rows) {
      const v = cleanCell(row.fields[idx]);
      if (v !== '' && !distinct.includes(v)) {
        distinct.push(v);
        if (distinct.length > 10) break;
      }
    }
    columns[name] = { value: distinct.length ? distinct[0] : null, constant: distinct.length <= 1, distinct };
  }
  return { comments, columns };
}

function numberOrNull(text) {
  if (text === null || text === undefined) return null;
  const n = Number(String(text).trim());
  return Number.isFinite(n) ? n : null;
}

function buildMetadataSuggestion({ format, legacyMetadata, fileMetadata, checks }) {
  const load = checks.load;
  const temp = checks.temperature;
  const meta = {
    wirewoundCount: null,
    wirewoundCountNote: load.note,
    cellSpacingMm: null,
    workingFluid: null,
    repetition: null,
    operator: null,
    notes: null,
    testType: null,
    initialSocPct: null,
    excludedTemperatureChannels: temp.suggestedExcluded || [],
    excludedTemperatureNote: (temp.suggestedExcluded || []).length
      ? `Kanal ${temp.suggestedExcluded.map((i) => `T${i}`).join(', ')} terindikasi bermasalah (lihat checks.temperature); ` +
        'nilai mentah tetap disimpan, pengecualian hanya untuk statistik/alarm dan wajib dikonfirmasi operator.'
      : null,
    sources: {}
  };
  if (legacyMetadata) {
    meta.wirewoundCountNote = `${load.note} Label lama c_rate ${legacyMetadata.cRate || '-'} / setpoint ` +
      `${legacyMetadata.currentSetpointA !== null ? `${String(legacyMetadata.currentSetpointA).replace('.', ',')} A` : '-'} ` +
      'tidak dipakai untuk menentukan jumlah wirewound.';
    meta.cellSpacingMm = legacyMetadata.cellSpacingMm;
    meta.workingFluid = legacyMetadata.workingFluidCode;
    meta.repetition = legacyMetadata.repetition;
    meta.operator = legacyMetadata.operator;
    meta.notes = legacyMetadata.notes;
    for (const k of ['cellSpacingMm', 'workingFluid', 'repetition', 'operator', 'notes']) {
      if (meta[k] !== null) meta.sources[k] = 'legacy_csv_header';
    }
    meta.legacySessionId = legacyMetadata.sessionId;
  } else if (fileMetadata && fileMetadata.columns) {
    const col = fileMetadata.columns;
    const take = (name, key, conv) => {
      if (col[name] && col[name].value !== null && col[name].constant) {
        meta[key] = conv(col[name].value);
        meta.sources[key] = 'processed_v2_column';
      }
    };
    take('wirewound_count', 'wirewoundCount', numberOrNull);
    take('cell_spacing_mm', 'cellSpacingMm', numberOrNull);
    take('working_fluid', 'workingFluid', (x) => x);
    take('repetition', 'repetition', (x) => (numberOrNull(x) !== null ? numberOrNull(x) : x));
    if (meta.wirewoundCount !== null) {
      meta.wirewoundCountNote = `Jumlah wirewound ${meta.wirewoundCount} diambil dari kolom wirewound_count Processed CSV V2 ` +
        '(metadata sesi V2 yang diisi operator); konfirmasi sebelum commit.';
    }
    if (col.session_id && col.session_id.value) meta.sourceSessionId = col.session_id.value;
  }
  return meta;
}

function sampleRowView(rec, sample, resolved) {
  const values = {};
  for (const target of Object.keys(resolved.targets)) {
    if (target === 'time') continue;
    values[target] = rec.values[target] === undefined ? null : rec.values[target];
  }
  const status = {};
  for (const [target, s] of Object.entries(rec.status)) if (s !== 'ok') status[target] = s;
  return {
    line: rec.line,
    tMs: rec.tMs,
    iso: Number.isFinite(rec.tMs) ? new Date(rec.tMs).toISOString() : null,
    timeText: rec.timeText,
    timeStatus: rec.timeStatus,
    values,
    status,
    warnings: sample ? sample.warnings : rec.warnings,
    sample
  };
}

function columnView(csv, resolved, columnsCheck) {
  return csv.header.map((name, index) => {
    const e = resolved.columns[name];
    const c = columnsCheck.columns[name];
    let example = null;
    for (const row of csv.rows) {
      const v = String(row.fields[index] ?? '').trim();
      if (v !== '') { example = v.length > 40 ? `${v.slice(0, 40)}…` : v; break; }
    }
    const out = {
      index,
      name,
      target: e.target || null,
      kind: e.target ? TARGETS[e.target].kind : null,
      source: e.source || null,
      nonEmpty: c.nonEmpty,
      empty: c.empty,
      missingToken: c.missingToken,
      invalid: c.invalid,
      outOfRange: c.outOfRange,
      example
    };
    if (e.unit) out.unit = e.unit;
    if (!e.target) out.ignoreReason = e.ignoreReason || 'not_mapped';
    if (e.note) out.note = e.note;
    return out;
  });
}

/**
 * Analisis lengkap (dipakai preview dan parseAll).
 */
function analyze(input) {
  const { fileName = null, content, mapping = null, signCorrection = 'none', options = {} } = input || {};
  if (content === undefined || content === null) {
    throw new ImportError('content_required', 'Isi file (content) wajib diisi.');
  }
  const config = getConfig(options);
  const sc = validateSignCorrection(signCorrection);
  const userMapping = normalizeUserMapping(mapping);
  const bytes = contentBytes(content);
  const contentSha256 = sha256(bytes);

  const csv = readCsv(content, { delimiter: options.delimiter, hasHeader: options.hasHeader, maxBytes: options.maxBytes });
  const format = detectFormat(csv);

  let legacyMetadata = null;
  let legacySummary = null;
  if (format.id === 'legacy_v1_mqtt' || format.id === 'legacy_v1_serial') {
    legacyMetadata = legacy.parseLegacyHeader(csv.comments, { era: format.era });
    const parsedName = legacy.parseLegacyFileName(fileName);
    legacyMetadata.fileName = {
      name: fileName,
      parsed: parsedName,
      mismatches: legacy.crossCheckFileName(legacyMetadata, parsedName)
    };
    legacySummary = legacy.summarizeLegacyColumns(csv);
  }
  const fileMetadata = collectFileMetadata(csv, format);

  const suggested = resolveMapping({ csv, format, userMapping: null });
  const resolved = userMapping ? resolveMapping({ csv, format, userMapping }) : suggested;
  const seqUint8 = SEQ_UINT8_FORMATS.includes(format.id);
  const records = mapRecords(csv, resolved, { config, seqUint8 });
  const sessionEntry = findSessionEntry(options.sessionIndex, legacyMetadata, fileName);
  const { checks, warnings: checkWarnings, stats } = runChecks({
    csv, format, resolved, records, config, legacyMetadata, sessionEntry,
    signCorrection: sc, ranges: rangesFromConfig(config), options
  });

  // ---- peringatan & asumsi -------------------------------------------------
  const warnings = [...csv.warnings, ...format.warnings, ...resolved.warnings];
  if (legacyMetadata) {
    if (!legacyMetadata.present) {
      warnings.push({ code: 'legacy_metadata_missing', level: 'warning', message: 'Blok metadata "#" CSV V1 tidak ditemukan; metadata sesi wajib diisi manual.' });
    }
    for (const note of legacyMetadata.notesList) warnings.push({ code: 'legacy_metadata_note', level: 'info', message: note });
    for (const mm of legacyMetadata.fileName.mismatches) {
      warnings.push({
        code: 'legacy_filename_mismatch', level: 'warning',
        message: `Nama file dan header tidak cocok pada ${mm.field}: header "${mm.header}", nama file "${mm.fileName}".`
      });
    }
    if (legacyMetadata.columnsDeclared !== null && legacyMetadata.columnsDeclared !== csv.header.length) {
      warnings.push({
        code: 'legacy_columns_mismatch', level: 'warning',
        message: `Header menyatakan ${legacyMetadata.columnsDeclared} kolom tetapi file memiliki ${csv.header.length}.`
      });
    }
  }
  warnings.push(...checkWarnings);

  const assumptions = [...resolved.assumptions];
  if (sc !== 'none') assumptions.push({ code: 'sign_correction', message: signCorrectionMessage(sc) });
  if (format.id === 'legacy_v1_mqtt') {
    assumptions.push({
      code: 'legacy_pack_substitution_rule',
      message: 'CSV V1 era MQTT: pack_V yang sama persis dengan jumlah sel (4 desimal) dianggap substitusi V1, bukan tegangan INA.'
    });
  }

  let legacyEvents = null;
  if (options.eventsContent !== undefined && options.eventsContent !== null) {
    legacyEvents = legacy.parseLegacyEvents(options.eventsContent);
  }

  const simulation = checks.simulation;
  const origin = simulation.origin;
  const cellVoltageSource = origin === 'simulated' ? 'simulator'
    : format.id === 'legacy_v1_serial' ? 'ina_nodes'
      : (format.id === 'legacy_v1_mqtt' || format.id === 'processed_v2') ? 'bms' : 'import';

  const previewId = `PV-${sha256(canonicalJson({
    v: PREVIEW_VERSION,
    content: contentSha256,
    fileName: fileName || null,
    mapping: userMapping,
    signCorrection: sc,
    deviceId: options.deviceId || null,
    simulated: options.simulated === true,
    delimiter: options.delimiter || null,
    hasHeader: options.hasHeader === undefined ? null : Boolean(options.hasHeader),
    session: sessionEntry ? sha256(canonicalJson(sessionEntry)) : null,
    events: options.eventsContent ? sha256(contentBytes(options.eventsContent)) : null,
    energy: options.energy || null,
    stuck: options.stuck || null
  })).slice(0, 32)}`;

  const ctx = {
    formatId: format.id,
    origin,
    cellVoltageSource,
    deviceId: options.deviceId || null,
    signCorrection: sc,
    mappedTargets: new Set(Object.keys(resolved.targets)),
    seqUint8,
    legacy: format.id.startsWith('legacy_')
  };

  return {
    previewId,
    fileName,
    contentSha256,
    csv,
    format,
    legacyMetadata,
    legacySummary,
    legacyEvents,
    fileMetadata,
    suggested,
    resolved,
    records,
    checks,
    stats,
    warnings,
    assumptions,
    signCorrection: sc,
    ctx,
    config
  };
}

function formatView(format) {
  return {
    id: format.id,
    label: format.label,
    known: format.known,
    confidence: format.confidence,
    era: format.era,
    evidence: format.evidence,
    headerCheck: format.headerCheck ? {
      missing: format.headerCheck.missing,
      extra: format.headerCheck.extra,
      orderMatches: format.headerCheck.orderMatches
    } : null
  };
}

function readerView(csv) {
  return {
    encoding: csv.encoding,
    bom: csv.bom,
    compressed: csv.compressed,
    decodedBytes: csv.byteLength,
    delimiter: csv.delimiter,
    delimiterSource: csv.delimiterSource,
    lineEnding: csv.lineEnding,
    headerLine: csv.headerLine,
    headerSynthetic: csv.headerSynthetic,
    commentLines: csv.comments.length
  };
}

/**
 * Pratinjau impor (kontrak §10b ImportService.preview).
 * @param {{fileName?:string, content:(string|Buffer), mapping?:object, signCorrection?:string, options?:object}} input
 */
function preview(input) {
  const a = analyze(input);
  const head = a.records.slice(0, SAMPLE_ROWS);
  const built = buildSamples(head, a.ctx);
  const byLine = new Map(built.lines.map((line, k) => [line, built.samples[k]]));
  const sampleRows = head.map((rec) => sampleRowView(rec, byLine.get(rec.line) || null, a.resolved));

  return {
    previewId: a.previewId,
    version: PREVIEW_VERSION,
    fileName: a.fileName,
    contentSha256: a.contentSha256,
    reader: readerView(a.csv),
    format: formatView(a.format),
    columns: columnView(a.csv, a.resolved, a.checks.columns),
    mappingSuggested: {
      format: a.format.id,
      confidence: a.format.known ? 'auto' : (Object.keys(a.suggested.targets).length ? 'heuristic' : 'none'),
      requiresConfirmation: a.suggested.requiresConfirmation,
      columns: describeMapping(a.suggested),
      time: a.suggested.time,
      issues: a.suggested.issues,
      signCorrection: a.checks.sign.suggestion,
      signCorrectionNote: a.checks.sign.message,
      origin: a.checks.simulation.origin,
      targetDatabase: a.checks.simulation.targetDatabase,
      metadata: buildMetadataSuggestion({
        format: a.format, legacyMetadata: a.legacyMetadata, fileMetadata: a.fileMetadata, checks: a.checks
      })
    },
    mappingUsed: {
      userProvided: a.resolved.userProvided,
      confirmed: a.resolved.confirmed,
      columns: describeMapping(a.resolved),
      time: a.resolved.time,
      issues: a.resolved.issues
    },
    signCorrection: a.signCorrection,
    sampleRows,
    checks: a.checks,
    legacyMetadata: a.legacyMetadata,
    legacySummary: a.legacySummary,
    legacyEvents: a.legacyEvents,
    fileMetadata: a.fileMetadata,
    warnings: a.warnings,
    assumptions: a.assumptions,
    stats: a.stats,
    canCommit: a.checks.canCommit,
    origin: a.checks.simulation.origin,
    targetDatabase: a.checks.simulation.targetDatabase
  };
}

/**
 * Konversi penuh ke NormalizedSample[] (dipakai ImportService.commit).
 * Melempar ImportError('not_committable') bila ada masalah yang memblokir.
 */
function parseAll(input) {
  const a = analyze(input);
  if (!a.checks.canCommit) {
    const blocking = a.checks.blocking;
    throw new ImportError('not_committable',
      `File belum dapat diimpor: ${blocking.map((b) => b.message).join(' ')}`, { blocking, previewId: a.previewId });
  }
  const { samples, lines, skipped } = buildSamples(a.records, a.ctx);
  const report = {
    previewId: a.previewId,
    version: PREVIEW_VERSION,
    fileName: a.fileName,
    contentSha256: a.contentSha256,
    reader: readerView(a.csv),
    format: formatView(a.format),
    mappingUsed: {
      userProvided: a.resolved.userProvided,
      confirmed: a.resolved.confirmed,
      columns: describeMapping(a.resolved),
      time: a.resolved.time
    },
    signCorrection: a.signCorrection,
    assumptions: a.assumptions,
    origin: a.checks.simulation.origin,
    targetDatabase: a.checks.simulation.targetDatabase,
    checks: a.checks,
    legacyMetadata: a.legacyMetadata,
    legacySummary: a.legacySummary,
    legacyEvents: a.legacyEvents,
    fileMetadata: a.fileMetadata,
    metadataSuggested: buildMetadataSuggestion({
      format: a.format, legacyMetadata: a.legacyMetadata, fileMetadata: a.fileMetadata, checks: a.checks
    }),
    warnings: a.warnings,
    stats: a.stats,
    sampleCount: samples.length,
    lines,
    skipped
  };
  return { samples, report };
}

module.exports = {
  PREVIEW_VERSION,
  SAMPLE_ROWS,
  canonicalJson,
  findSessionEntry,
  analyze,
  preview,
  parseAll
};
