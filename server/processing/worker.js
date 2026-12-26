'use strict';

/**
 * Menjalankan pekerjaan berat di luar thread utama. Workbook sesi panjang
 * memerlukan beberapa detik; selama itu server harus tetap menerima data dan
 * menilai alarm. Database dibuka lewat koneksi hanya-baca milik thread ini.
 *
 *   reprocess       mengolah ulang satu sesi, menghasilkan manifest
 *   session-export  workbook Excel satu sesi, menghasilkan { fileName, rows, content }
 *   session-series  deret waktu dan statistik satu sesi untuk dashboard
 *
 * Paling banyak dua pekerjaan berjalan bersamaan agar memori tetap terbatas.
 * Sisanya menunggu giliran menurut urutan permintaan.
 */

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const MAX_PARALLEL = 2;
const waiting = [];
let running = 0;

function next() {
  if (running >= MAX_PARALLEL || !waiting.length) return;
  running++;
  const { task, options, wanted, resolve, reject } = waiting.shift();
  // Permintaan yang sudah ditinggalkan peminta tidak dikerjakan.
  const job = wanted() ? launch(task, options) : Promise.resolve(null);
  job.then(resolve, reject).finally(() => { running--; next(); });
}

/**
 * @param {string} task
 * @param {object} options         data yang dapat disalin antarthread
 * @param {() => boolean} [wanted] false = peminta sudah pergi, hasil null
 * @returns {Promise<object|null>} Galat yang dikenal membawa `status` HTTP dan `code`.
 */
function runInWorker(task, options, wanted = () => true) {
  return new Promise((resolve, reject) => {
    waiting.push({ task, options, wanted, resolve, reject });
    next();
  });
}

function launch(task, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { task, options } });
    let settled = false;
    const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    worker.once('message', ({ value, error }) => (error
      ? finish(reject, Object.assign(new Error(error.message), { code: error.code, status: error.status }))
      : finish(resolve, value)));
    worker.once('error', (err) => finish(reject, err));
    worker.once('exit', (code) => finish(reject, new Error(`Proses ${task} berhenti sebelum selesai (kode ${code})`)));
  });
}

const TASKS = {
  async reprocess(options) {
    const fs = require('node:fs');
    const Database = require('better-sqlite3');
    const { reprocess } = require('./reprocess');
    const { dbPath } = options;
    const db = dbPath && fs.existsSync(dbPath) ? new Database(dbPath, { readonly: true, fileMustExist: true }) : null;
    try { return { value: await reprocess({ ...options, db }) }; }
    finally { db?.close(); }
  },

  async 'session-export'(options) {
    const { PassThrough } = require('node:stream');
    const { buffer } = require('node:stream/consumers');
    const { prepareSessionExport, writeSessionWorkbook } = require('../export/session-export');
    const prepared = prepareSessionExport(options);
    const stream = new PassThrough();
    const [content] = await Promise.all([buffer(stream), writeSessionWorkbook(stream, prepared)]);
    const bytes = new Uint8Array(content);
    return { value: { fileName: prepared.fileName, rows: prepared.data.values.length, content: bytes }, transfer: [bytes.buffer] };
  },

  async 'session-series'({ file, config }) {
    const { readSessionSeries } = require('../session/series');
    return { value: readSessionSeries(file, { config }) };
  }
};

async function work({ task, options }) {
  try {
    const { value, transfer } = await TASKS[task](options);
    parentPort.postMessage({ value }, transfer);
  } catch (err) {
    parentPort.postMessage({ error: { code: err.code ?? null, message: err.message, status: err.status ?? null } });
  }
}

if (!isMainThread && workerData?.task) work(workerData);

module.exports = { runInWorker };
