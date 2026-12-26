'use strict';

/**
 * Menghitung kandidat koefisien kompensasi R100 dari titik validasi terhadap
 * alat ukur independen. Konfigurasi dan data pengujian tidak diubah.
 *
 *   npm run calibrate -- --fit S07,S08 --check S09 --instrument "Clamp meter merek X, no. seri Y"
 *   npm run calibrate -- --fit "D:\arsip\S07_validation.csv" --instrument "..." --method two_point
 *
 * --fit         sesi atau berkas validasi untuk menghitung koefisien
 * --check       sesi atau berkas lain untuk memeriksa hasilnya, tidak ikut dihitung
 * --instrument  alat ukur independen yang dipakai (JK BMS dan INA226 ditolak)
 * --method      multi_point (bawaan, minimal 3 titik) atau two_point
 * --version     nama versi kalibrasi, --operator nama penguji
 * --out         simpan catatan kandidat ke berkas JSON baru
 */

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { runtime } = require('../server/runtime');
const { SessionManager } = require('../server/session/session');
const { parseCsv } = require('../server/session/series');
const { CalibrationError, evaluate, r100Candidate, r100Line } = require('../server/domain/calibration');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* .env opsional */ }

const OPTIONS = {
  fit: { type: 'string', multiple: true }, check: { type: 'string', multiple: true },
  instrument: { type: 'string' }, method: { type: 'string' }, version: { type: 'string' },
  operator: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' }
};
const NOT_INDEPENDENT = /\b(jk|bms|ina\s*-?226|dashboard|hmi)\b/i;

const fmt = (v, digits = 4) => (Number.isFinite(v) ? v.toFixed(digits) : '-');
const refuse = (code, message) => { throw new CalibrationError(message, code); };

/** Titik stabil dari satu berkas validasi. INA226 di dalamnya sudah discharge positif. */
function readPoints(item, config, sessions) {
  const isFile = /\.csv$/i.test(item);
  const session = isFile ? null : sessions.find((s) => s.id === item);
  if (!isFile && !session) refuse('NOT_FOUND', `Sesi ${item} tidak ditemukan.`);
  if (session?.simulated) refuse('SIMULATED', `Sesi ${item} berasal dari simulator.`);
  if (session && !session.files?.validation) refuse('NOT_FOUND', `Sesi ${item} tidak memiliki titik validasi.`);
  const file = isFile ? path.resolve(item) : path.join(config.logging.validationDir, path.basename(session.files.validation));
  if (!fs.existsSync(file)) refuse('NOT_FOUND', `Berkas ${file} tidak ditemukan.`);
  const label = session?.id ?? path.basename(file, '.csv').replace(/_validation$/, '');

  const own = session?.metadata?.polarity?.ina;
  if (own && own !== config.current.polarity.ina) {
    refuse('POLARITY', `Sesi ${label} direkam saat INA226 ${own}, sedangkan konfigurasi sekarang ` +
      `${config.current.polarity.ina}. Titik nol sensor berbeda tanda dan tidak dapat digabung.`);
  }
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const { header, rows } = parseCsv(text);
  if (!['i_ina226', 'i_reference', 'stable', 'calibration_version'].every((name) => header.includes(name))) {
    refuse('OLD_FORMAT', `Berkas ${path.basename(file)} memakai format lama yang belum memisahkan arus mentah dari estimasi.`);
  }
  const complete = rows.filter((r) => Number.isFinite(r.i_ina226) && Number.isFinite(r.i_reference));
  const stable = complete.filter((r) => r.stable === 1);
  return {
    label, file, sha256: createHash('sha256').update(text).digest('hex'),
    points: stable.map((r) => ({ id: `${label} ${r.timestamp}`, raw: r.i_ina226, ref: r.i_reference })),
    unstable: complete.length - stable.length, incomplete: rows.length - complete.length
  };
}

function calibrate(a, config, sessions) {
  const items = (list = []) => list.flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
  const fitItems = items(a.fit);
  if (!fitItems.length) refuse('USAGE', 'Sebutkan sesi atau berkas validasi dengan --fit.');
  const instrument = a.instrument?.trim();
  if (!instrument) refuse('USAGE', 'Sebutkan alat ukur independen dengan --instrument.');
  if (NOT_INDEPENDENT.test(instrument)) {
    refuse('NOT_INDEPENDENT', 'JK BMS, INA226, dan tampilan sistem ini bukan alat ukur independen. ' +
      'Gunakan alat ukur arus terpisah yang akurasinya diketahui.');
  }
  const read = (list) => list.map((item) => readPoints(item, config, sessions));
  const fitSources = read(fitItems);
  const checkSources = read(items(a.check));
  const used = [...fitSources, ...checkSources].map((s) => s.sha256);
  if (new Set(used).size !== used.length) {
    refuse('DUPLICATE_SOURCE', 'Satu sumber dipakai dua kali. Data pemeriksaan harus terpisah dari data kalibrasi.');
  }

  const { r100: active, inaShunt, polarity } = config.current;
  const { minSpanA, zeroReferenceMaxA } = config.calibrationCapture;
  const inaSign = polarity.ina === 'discharge_negative' ? -1 : 1;
  const points = fitSources.flatMap((s) => s.points);
  const candidate = r100Candidate(points, {
    model: active, externalOhm: inaShunt.resistanceOhm, inaSign, method: a.method ?? 'multi_point',
    version: a.version?.trim() || `LAB-${new Date().toISOString().slice(0, 10)}`, minSpan: minSpanA, zeroA: zeroReferenceMaxA
  });
  const compare = (list) => {
    const [now, next] = [active, candidate.model].map((m) => evaluate(list, r100Line(m, inaSign)));
    return { points: now.residuals.map((r, k) => ({ id: r.id, reference: r.ref, raw: r.raw, active: r.calibrated, candidate: next.residuals[k].calibrated })),
      raw: now.before, active: now.after, candidate: next.after };
  };
  const checkPoints = checkSources.flatMap((s) => s.points);
  const notes = [...candidate.fit.warnings];
  if (!candidate.hasZero) notes.push('Tidak ada titik 0 A. Offset nol merupakan ekstrapolasi garis regresi.');
  if (candidate.fit.nUsed < 3) notes.push('Dua titik tidak dapat menunjukkan penyimpangan linearitas. Tambahkan titik di antaranya.');
  notes.push(`Berlaku pada ${candidate.model.rangeA.map((x) => fmt(x, 2)).join(' sampai ')} A (tanda asli sensor). ` +
    'Di luar itu statusnya OUT_OF_CALIBRATION_RANGE.');
  notes.push(checkPoints.length
    ? 'Bandingkan galat pemeriksaan dengan akurasi alat ukur sebelum mengubah verified menjadi true.'
    : 'Belum ada data pemeriksaan terpisah (--check). Biarkan verified bernilai false.');
  notes.push('Koefisien hanya berlaku untuk modul, kabel sense, dan orientasi yang sama. Ulangi bila salah satunya berubah.');
  return {
    createdAt: new Date().toISOString(), operator: a.operator?.trim() || null, instrument, method: candidate.fit.method,
    inaPolarity: polarity.ina, externalOhm: inaShunt.resistanceOhm, activeModel: active, candidate: candidate.model,
    slopeStdErr: candidate.fit.slopeStdErr, interceptStdErr: candidate.fit.interceptStdErr,
    sources: { fit: fitSources, check: checkSources }, fit: compare(points),
    check: checkPoints.length ? compare(checkPoints) : null, notes
  };
}

function report(r) {
  const table = (title, sources, result) => {
    const skipped = (key) => sources.reduce((sum, s) => sum + s[key], 0);
    console.log(`\n${title}: ${sources.map((s) => s.label).join(', ')}. ${result.points.length} titik dipakai, ` +
      `${skipped('unstable')} tidak stabil dan ${skipped('incomplete')} tidak lengkap dilewati.`);
    console.log('   Acuan (A)   Mentah (A)   Model aktif (A)   Kandidat (A)   Selisih kandidat (A)');
    for (const p of result.points) {
      console.log([fmt(p.reference).padStart(12), fmt(p.raw).padStart(12), fmt(p.active).padStart(17),
        fmt(p.candidate).padStart(14), fmt(p.candidate - p.reference).padStart(22)].join(' '));
    }
    for (const [label, key] of [['Mentah', 'raw'], ['Model aktif', 'active'], ['Kandidat', 'candidate']]) {
      const m = result[key];
      console.log(`  ${label.padEnd(12)} bias ${fmt(m.bias)} A   RMSE ${fmt(m.rmse)} A   galat terbesar ${fmt(m.maxAbsError)} A   MAPE ${fmt(m.mape, 2)} %`);
    }
  };
  console.log(`Alat ukur: ${r.instrument}. Metode: ${r.method}.`);
  table('Data kalibrasi', r.sources.fit, r.fit);
  if (r.check) table('Data pemeriksaan', r.sources.check, r.check);
  if (r.slopeStdErr !== null) {
    console.log(`\nGalat baku regresi: gain ${fmt(r.slopeStdErr, 5)}, titik potong ${fmt(r.interceptStdErr, 5)} A.`);
  }
  console.log('\nKandidat untuk current.r100 pada config/system.json:');
  console.log(JSON.stringify(r.candidate, null, 2));
  console.log('\nCatatan:');
  for (const note of r.notes) console.log(`  - ${note}`);
  console.log('\nKonfigurasi tidak diubah.');
}

function main(argv) {
  const { values: a } = parseArgs({ args: argv, options: OPTIONS });
  if (a.help) {
    console.log(/\/\*\*([\s\S]*?)\*\//.exec(fs.readFileSync(__filename, 'utf8'))[1].replace(/^ \* ?/gm, ''));
    return;
  }
  const file = a.out ? path.resolve(a.out) : null;
  if (file && fs.existsSync(file)) refuse('EXISTS', `Berkas ${file} sudah ada dan tidak ditimpa.`);
  const { config } = runtime(require('../config').get());
  const result = calibrate(a, config, new SessionManager(config).listSessions());
  report(result);
  if (file) {
    fs.writeFileSync(file, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(`Catatan kandidat tersimpan di ${file}`);
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    const known = err instanceof CalibrationError || err.code?.startsWith('ERR_PARSE_ARGS');
    console.error(known ? err.message : err);
    process.exitCode = 1;
  }
}

module.exports = { calibrate };
