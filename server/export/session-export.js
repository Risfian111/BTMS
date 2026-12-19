'use strict';

/**
 * Workbook Excel satu sesi: Ringkasan, Data (seluruh baris CSV sesi, tanpa
 * downsampling), lalu Event dan Validasi bila berkasnya ada.
 *
 * Sumber: berkas CSV kanonis di data/logs, data/events, data/validation
 * (hanya dibaca), entri data/sessions.json, dan ringkasan sesi di SQLite bila
 * tersedia. Tidak ada isi pengganti untuk data yang tidak ada.
 */

const fs = require('fs');
const path = require('path');
const { parseCsv, isNumericText } = require('./csv-format');
const { createWorkbook, writeTable, writeSummarySheet, localDate, tzLabel, safeFileName } = require('./xlsx');

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

class ExportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function typed(value) {
  if (value === '' || value == null) return null;
  return isNumericText(value) ? Number(value) : value;
}

/** Memisahkan metadata '#', header, dan baris data dari CSV kanonis. */
function splitCanonicalCsv(text) {
  const records = parseCsv(text);
  const comments = [];
  let header = null;
  const rows = [];
  for (const r of records) {
    if (r.length === 1 && r[0].startsWith('#')) { if (!header) comments.push(r[0]); continue; }
    if (r.length === 1 && r[0] === '') continue;
    if (!header) { header = r; continue; }
    rows.push(r);
  }
  return { comments, header: header || [], rows };
}

/**
 * Kolom waktu ISO (timestamp, t_start, ...) dipertahankan apa adanya sebagai
 * teks, ditambah kolom "<nama>_lokal" bertipe tanggal tepat sebelumnya.
 */
function toTable({ header, rows }) {
  const isTime = header.map((h, c) => rows.some((r) => ISO_TIME.test(r[c] || '')) &&
    rows.every((r) => !r[c] || ISO_TIME.test(r[c])));
  const headers = [];
  header.forEach((h, c) => { if (isTime[c]) headers.push(`${h}_lokal`); headers.push(h); });
  const values = rows.map((r) => {
    const out = [];
    for (let c = 0; c < header.length; c++) {
      const raw = r[c] ?? '';
      if (isTime[c]) out.push(raw ? localDate(Date.parse(raw)) : null);
      out.push(isTime[c] ? (raw || null) : typed(raw));
    }
    // Field melebihi jumlah header (tidak seharusnya terjadi) tetap disertakan.
    for (let c = header.length; c < r.length; c++) out.push(typed(r[c]));
    return out;
  });
  const extra = Math.max(0, ...rows.map((r) => r.length - header.length));
  for (let i = 0; i < extra; i++) headers.push(`kolom_tambahan_${i + 1}`);
  return { headers, values };
}

/** '# key : value' -> [key, value]; baris lain -> ['', teks]. */
function metadataRows(comments) {
  return comments
    .map((line) => line.replace(/^#\s?/, ''))
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const m = /^([A-Za-z_][\w]*)\s*:\s?(.*)$/.exec(line.trim());
      return m ? [m[1], typed(m[2].trim())] : ['', line.trim()];
    });
}

function flatten(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else if (Array.isArray(v)) out.push([key, v.length ? JSON.stringify(v) : '[]']);
    else out.push([key, v]);
  }
  return out;
}

function readIfExists(dir, name) {
  if (!name) return null;
  const file = path.join(dir, path.basename(name));
  if (!file.startsWith(dir) || !fs.existsSync(file)) return null;
  return { name: path.basename(name), text: fs.readFileSync(file, 'utf8') };
}

/**
 * Menyiapkan semua isi workbook sebelum respons dimulai, sehingga kesalahan
 * (sesi/berkas tidak ada) masih bisa dijawab dengan status HTTP yang jelas.
 */
function prepareSessionExport({ config, sessions, database }, sessionId) {
  const session = sessions.listSessions().find((s) => s.id === sessionId);
  if (!session) throw new ExportError(404, `Sesi ${sessionId} tidak ditemukan`);
  const dirs = {
    data: path.resolve(process.cwd(), config.logging.logDir),
    events: path.resolve(process.cwd(), config.logging.eventDir),
    validation: path.resolve(process.cwd(), config.logging.validationDir)
  };
  const data = readIfExists(dirs.data, session.files?.data);
  if (!data) throw new ExportError(404, `Berkas data sesi ${sessionId} tidak ditemukan`);
  const events = readIfExists(dirs.events, session.files?.events);
  const validation = readIfExists(dirs.validation, session.files?.validation);

  let summary = null;
  try { summary = database?.getSession(sessionId)?.summary ?? null; } catch { summary = null; }

  const dataCsv = splitCanonicalCsv(data.text);
  if (!dataCsv.header.length) throw new ExportError(422, `Berkas data sesi ${sessionId} tidak memiliki header kolom`);
  return {
    session,
    summary,
    data: { name: data.name, comments: dataCsv.comments, ...toTable(dataCsv) },
    events: events ? { name: events.name, ...toTable(splitCanonicalCsv(events.text)) } : null,
    validation: validation ? { name: validation.name, ...toTable(splitCanonicalCsv(validation.text)) } : null,
    fileName: `${safeFileName(path.basename(data.name, '.csv'))}.xlsx`
  };
}

function summarySections(p) {
  const s = p.session;
  const m = s.metadata || {};
  const ms = (iso) => (iso ? localDate(Date.parse(iso)) : null);
  const identity = [
    ['ID sesi', s.id],
    ['Mode', s.simulated ? 'SIMULASI (bukan data pengujian)' : 'Hardware'],
    [`Mulai (${tzLabel()})`, ms(s.startedAt)],
    [`Selesai (${tzLabel()})`, ms(s.stoppedAt)],
    ['Durasi (jam:mnt:dtk)', Number.isFinite(s.durationSec) ? s.durationSec / 86400 : null, '[h]:mm:ss'],
    ['Jumlah sampel (baris Data)', p.data.values.length, '0'],
    ['C-rate', m.cRate],
    ['Setpoint arus (A)', m.currentSetpoint, '0.0'],
    ['Jarak sel (mm)', m.cellSpacingMm],
    ['Fluida kerja', m.workingFluid],
    ['Ulangan', m.repetition],
    ['Target durasi (menit)', m.targetDurationMin],
    ['Operator', m.operator || null],
    ['Catatan', m.notes || null]
  ];
  const result = p.summary
    ? flatten(p.summary).filter(([k]) => !/^(events|validations|files|metadata|sessionId|simulated|startedAt|stoppedAt)(\.|$)/.test(k))
    : [['Muatan (Ah)', s.ah ?? null], ['Jumlah event', s.eventCount ?? null],
       ['Keterangan', 'Ringkasan lengkap tidak tersimpan di database untuk sesi ini; hanya nilai di data/sessions.json.']];
  const contents = [
    ['Data', `${p.data.values.length} baris × ${p.data.headers.length} kolom (berkas ${p.data.name})`],
    ['Event', p.events ? `${p.events.values.length} baris (berkas ${p.events.name})` : 'Tidak ada berkas event untuk sesi ini'],
    ['Validasi', p.validation ? `${p.validation.values.length} baris (berkas ${p.validation.name})` : 'Tidak ada berkas validasi untuk sesi ini']
  ];
  const notes = [
    ['Waktu', `Kolom *_lokal ditampilkan dalam ${tzLabel()} (zona waktu server). Kolom timestamp/t_start/t_end berisi nilai UTC asli dari berkas CSV.`],
    ['Warna header', 'Biru = nilai numerik · Hijau = waktu · Abu-abu = teks/status'],
    ['SoC', 'soc_pct adalah estimasi dari muatan sesi, bukan SoC BMS.']
  ];
  return [
    { heading: 'Identitas sesi', rows: identity },
    { heading: p.summary ? 'Ringkasan hasil (dari database)' : 'Ringkasan hasil', rows: result },
    { heading: 'Metadata berkas CSV', rows: metadataRows(p.data.comments) },
    { heading: 'Isi workbook', rows: contents },
    { heading: 'Keterangan ekspor', rows: notes }
  ];
}

/** Menulis workbook ke stream. Mengembalikan jumlah baris Data. */
async function writeSessionWorkbook(stream, prepared) {
  const wb = createWorkbook(stream);
  writeSummarySheet(wb, 'Ringkasan', {
    title: `Ringkasan Sesi ${prepared.session.id}`,
    subtitle: prepared.data.comments[0]?.replace(/^#\s?/, '') || null,
    sections: summarySections(prepared)
  });
  const sample = (t) => t.values.slice(0, 200);
  const rows = await writeTable(wb, 'Data', prepared.data.headers, prepared.data.values, { sampleRows: sample(prepared.data) });
  if (prepared.events) await writeTable(wb, 'Event', prepared.events.headers, prepared.events.values, { sampleRows: sample(prepared.events) });
  if (prepared.validation) await writeTable(wb, 'Validasi', prepared.validation.headers, prepared.validation.values, { sampleRows: sample(prepared.validation) });
  await wb.commit();
  return rows;
}

module.exports = { ExportError, prepareSessionExport, writeSessionWorkbook, splitCanonicalCsv, toTable };
