'use strict';

/**
 * Pengolahan ulang data historis lewat dashboard.
 *
 *   GET  /api/reprocess?session=S06   daftar hasil
 *   POST /api/reprocess               mengolah satu sesi menjadi paket baru
 *   GET  /api/reprocess/:id/:name     mengunduh berkas hasil (?excel=1 untuk CSV Excel)
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const log = require('../util/logger');
const { toExcelCsv } = require('../export/csv-format');
const { XLSX_MIME, setDownloadHeaders } = require('../export/xlsx');
const { findSession } = require('../processing/sessions');
const { readParameters, listResults, resultFile } = require('../processing/reprocess');
const { runInWorker } = require('../processing/worker');

/** Ringkasan manifest untuk daftar di dashboard. Rincian lengkap ada pada berkasnya. */
function brief(m) {
  const { id, status, createdAt, session, source, parameters, uncertainties, results, previous, files } = m;
  return {
    id, status, createdAt, sessionId: session.id, simulated: session.simulated,
    source: { kind: source.kind, description: source.description, rows: source.rows, sha256: source.sha256 },
    parameters, uncertainties, results, previous,
    files: Object.fromEntries(Object.entries(files).map(([key, f]) => [key, f.name]))
  };
}

function createReprocessRouter(ctx) {
  const router = express.Router();
  let running = null;
  const root = () => ctx.config.logging.reprocessedDir;

  router.get('/', (req, res) => {
    res.json({ running, results: listResults(root(), req.query.session || null).map(brief) });
  });

  router.post('/', async (req, res) => {
    const fail = (status, code, error) => res.status(status).json({ ok: false, code, error });
    if (ctx.sessions.getState().active) {
      return fail(409, 'SESSION_ACTIVE', 'Sesi pengujian sedang berjalan. Pengolahan ulang dapat dimulai setelah sesi selesai.');
    }
    if (running) return fail(409, 'BUSY', `Sesi ${running} sedang diolah. Tunggu sampai selesai.`);
    let options;
    try {
      const parameters = readParameters(req.body ?? {}, ctx.config);
      const session = findSession({ list: ctx.sessions.listSessions(), db: ctx.database.db, sessionId: parameters.sessionId });
      if (!session) return fail(404, 'SESSION_NOT_FOUND', `Sesi ${parameters.sessionId} tidak ditemukan.`);
      const name = session.files.data ? path.basename(session.files.data) : null;
      options = {
        config: ctx.config, session, parameters, dbPath: ctx.database.filePath,
        csvFile: name ? path.join(path.resolve(ctx.config.logging.logDir), name) : null
      };
      running = session.id;
    } catch (err) {
      return err.status ? fail(err.status, err.code, err.message) : fail(500, 'FAILED', 'Pengolahan ulang gagal disiapkan.');
    }
    try {
      const manifest = await runInWorker('reprocess', options);
      log.info('reprocess', `${manifest.id} selesai (${manifest.results.samples} sampel)`);
      res.json({ ok: true, result: brief(manifest) });
    } catch (err) {
      if (err.status) return fail(err.status, err.code, err.message);
      log.error('reprocess', `${options.session.id} gagal (${err.code || err.message})`);
      fail(500, 'FAILED', 'Pengolahan ulang gagal. Data asli tidak berubah.');
    } finally {
      running = null;
    }
  });

  router.get('/:id/:name', (req, res) => {
    const { id, name } = req.params;
    const file = resultFile(root(), id, name);
    if (!file || !fs.existsSync(file)) return res.status(404).json({ ok: false, error: 'Berkas hasil tidak ditemukan.' });
    if (name.endsWith('.csv') && req.query.excel === '1') {
      setDownloadHeaders(res, name, 'text/csv; charset=utf-16le');
      return res.send(toExcelCsv(fs.readFileSync(file, 'utf8')));
    }
    setDownloadHeaders(res, name, name.endsWith('.xlsx') ? XLSX_MIME : name.endsWith('.csv') ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8');
    res.sendFile(file);
  });

  return router;
}

module.exports = { createReprocessRouter };
