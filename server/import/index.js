'use strict';

/**
 * Modul impor CSV historis BTMS V2 (gelombang 1: pratinjau & konversi,
 * belum menulis database). Dipakai ImportService (kontrak §10b):
 *
 *   const imp = require('./server/import');
 *   const pv = imp.preview({ fileName, content, mapping, signCorrection, options });
 *   const { samples, report } = imp.parseAll({ fileName, content, mapping, signCorrection, options });
 *
 * Lihat docs/import.md untuk bentuk data, aturan, dan batasan.
 */

const { preview, parseAll, analyze, canonicalJson, findSessionEntry, PREVIEW_VERSION, SAMPLE_ROWS } = require('./preview');
const { readCsv, decodeContent, detectDelimiter, CsvReadError } = require('./csv-reader');
const formats = require('./formats');
const legacy = require('./legacy-csv');
const mapping = require('./mapping');
const checks = require('./checks');
const toNormalized = require('./to-normalized');
const values = require('./values');

module.exports = {
  // API utama
  preview,
  parseAll,
  analyze,
  // konstanta
  PREVIEW_VERSION,
  SAMPLE_ROWS,
  FORMATS: formats.FORMATS,
  TARGETS: mapping.TARGETS,
  SIGN_CORRECTIONS: toNormalized.SIGN_CORRECTIONS,
  LEGACY_V1_COLUMNS: formats.LEGACY_V1_COLUMNS,
  PROCESSED_V2_REQUIRED: formats.PROCESSED_V2_REQUIRED,
  PROCESSED_V2_EXTRA: formats.PROCESSED_V2_EXTRA,
  MATLAB_V2_COLUMNS: formats.MATLAB_V2_COLUMNS,
  // galat
  ImportError: toNormalized.ImportError,
  MappingError: mapping.MappingError,
  CsvReadError,
  // bagian-bagian (untuk uji & ImportService)
  readCsv,
  decodeContent,
  detectDelimiter,
  detectFormat: formats.detectFormat,
  resolveMapping: mapping.resolveMapping,
  describeMapping: mapping.describeMapping,
  mapRecords: mapping.mapRecords,
  runChecks: checks.runChecks,
  buildSamples: toNormalized.buildSamples,
  parseLegacyHeader: legacy.parseLegacyHeader,
  parseLegacyFileName: legacy.parseLegacyFileName,
  parseLegacyEvents: legacy.parseLegacyEvents,
  canonicalJson,
  findSessionEntry,
  values
};
