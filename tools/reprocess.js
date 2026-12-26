'use strict';

/**
 * Pengolahan ulang satu sesi dari baris perintah. Sumber hanya dibaca.
 *
 *   npm run reprocess -- --session S06 --ina-polarity discharge_negative
 *   npm run reprocess -- --session S06 --ina-polarity discharge_negative \
 *       --compensation r100 --reason "Kabel sense dan modul sama dengan 26 Des 2026"
 *   npm run reprocess -- --csv "D:\arsip\S05.csv" --ina-polarity discharge_negative
 *   npm run reprocess -- --list
 *
 * Tanpa --db dan --csv, data dicari di folder data proyek (BTMS_DATA_DIR).
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const Database = require('better-sqlite3');
const { runtime } = require('../server/runtime');
const { SessionManager } = require('../server/session/session');
const { findSession } = require('../server/processing/sessions');
const { ProcessingError, readParameters, reprocess, listResults } = require('../server/processing/reprocess');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* .env opsional */ }

const OPTIONS = {
  session: { type: 'string' }, db: { type: 'string' }, csv: { type: 'string' }, source: { type: 'string' },
  'ina-polarity': { type: 'string' }, 'bms-polarity': { type: 'string' },
  compensation: { type: 'string' }, gain: { type: 'string' }, offset: { type: 'string' },
  'calibration-version': { type: 'string' }, reason: { type: 'string' }, operator: { type: 'string' },
  wirewound: { type: 'string' }, 'max-gap-ms': { type: 'string' }, 'capacity-ah': { type: 'string' },
  out: { type: 'string' }, list: { type: 'boolean' }, help: { type: 'boolean' }
};

const fmt = (v, digits = 4) => (Number.isFinite(v) ? v.toFixed(digits) : '-');

function report(m) {
  const r = m.results;
  const line = (label, c) => console.log(`  ${label.padEnd(14)} ${fmt(c?.ahDischarge)} Ah   ${fmt(c?.whDischarge, 3)} Wh   ` +
    `cakupan ${fmt(c?.coveragePct, 1)} %`);
  console.log(`${m.session.id} ${m.status}: ${r.samples} sampel dari ${m.source.rows} baris (${m.source.description})`);
  line('INA226 mentah', r.ina226Raw);
  if (r.ina226Est) line('INA226 EST', r.ina226Est);
  line('JK BMS', r.jkBms);
  if (m.previous) console.log(`  Hasil lama     ${fmt(m.previous.ah)} Ah   ${fmt(m.previous.wh, 3)} Wh   trip ${m.previous.tripCount ?? '-'}`);
  console.log('Catatan:');
  for (const note of m.uncertainties) console.log(`  - ${note}`);
}

async function main(argv) {
  const { values: a } = parseArgs({ args: argv, options: OPTIONS });
  if (a.help) {
    console.log(/\/\*\*([\s\S]*?)\*\//.exec(fs.readFileSync(__filename, 'utf8'))[1].replace(/^ \* ?/gm, ''));
    return;
  }
  const { config, dbPath } = runtime(require('../config').get());
  const outputDir = path.resolve(a.out || config.logging.reprocessedDir);
  if (a.list) {
    const results = listResults(outputDir);
    for (const m of results) console.log(`${m.id}  ${m.parameters.compensation}  ${m.source.kind}  ${m.createdAt}`);
    if (!results.length) console.log(`Belum ada hasil pengolahan ulang di ${outputDir}`);
    return;
  }

  const file = a.db ? path.resolve(a.db) : a.csv ? null : dbPath;
  if (a.db && !fs.existsSync(file)) throw new ProcessingError('SOURCE_NOT_FOUND', `Database ${file} tidak ditemukan.`);
  const db = file && fs.existsSync(file) ? new Database(file, { readonly: true, fileMustExist: true }) : null;
  try {
    const csv = a.csv ? path.resolve(a.csv) : null;
    if (csv && !fs.existsSync(csv)) throw new ProcessingError('SOURCE_NOT_FOUND', `CSV ${csv} tidak ditemukan.`);
    const list = a.csv || a.db ? [] : new SessionManager(config).listSessions();
    const sessionId = a.session || (csv && /^#\s*session_id\s*:\s*(\S+)/m.exec(fs.readFileSync(csv, 'utf8'))?.[1]);
    const parameters = readParameters({
      sessionId, source: a.source ?? (csv ? 'csv' : 'auto'), inaPolarity: a['ina-polarity'], bmsPolarity: a['bms-polarity'],
      compensation: a.compensation, gain: a.gain, offsetA: a.offset, calibrationVersion: a['calibration-version'],
      reason: a.reason, operator: a.operator, wirewoundCount: a.wirewound, maxGapMs: a['max-gap-ms'], effectiveCapacityAh: a['capacity-ah']
    }, config);
    const session = findSession({ list, db, csvFile: csv, sessionId });
    if (!session) throw new ProcessingError('SESSION_NOT_FOUND', `Sesi ${sessionId} tidak ditemukan.`);
    const csvFile = csv || (session.files.data ? path.join(config.logging.logDir, path.basename(session.files.data)) : null);
    if (csv) session.files.data = path.basename(csv);
    const manifest = await reprocess({ config, session, parameters, db, dbPath: file, csvFile, outputDir });
    report(manifest);
    console.log(`Hasil tersimpan di ${path.join(outputDir, manifest.id)}`);
  } finally {
    db?.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof ProcessingError || err.code?.startsWith('ERR_PARSE_ARGS') ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { main };
