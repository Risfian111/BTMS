'use strict';

/**
 * REST API.
 *
 * Socket.IO menangani aliran realtime; REST menangani hal yang bersifat
 * permintaan-jawaban: daftar sesi, unduh berkas, muat ulang kalibrasi.
 * Memisahkan keduanya membuat pengujian dengan curl jauh lebih mudah
 * saat menyiapkan demonstrasi.
 */

const { metadata, loadSnapshot } = require('../domain/discharge');
const express = require('express');
const configLoader = require('../../config');
const path = require('path');
const fs = require('fs');
const log = require('../util/logger');
const { XLSX_MIME, setDownloadHeaders } = require('../export/xlsx');
const { runInWorker } = require('../processing/worker');
const { exportFileName, writeDatabaseXlsx, writeDatabaseCsv } = require('../export/database-export');

/** Respons streaming: tandai bila klien menutup koneksi sebelum selesai. */
function abortFlag(res) {
  let aborted = false;
  res.on('close', () => { if (!res.writableFinished) aborted = true; });
  return () => aborted;
}

/** Kesalahan setelah header terkirim tidak bisa diubah jadi JSON: putus koneksinya. */
function failStream(res, scope, err) {
  log.error('export', `${scope}: ${err.message}`);
  if (!res.headersSent) res.status(500).json({ ok: false, error: `Ekspor gagal: ${err.message}` });
  else res.destroy(err);
}

function createApiRouter(ctx) {
  const router = express.Router();

  router.get('/health', (req, res) => {
    res.json({
      ok: true,
      server: ctx.config.meta.serverVersion,
      uptimeSec: Math.round(process.uptime()),
      source: ctx.source,
      link: ctx.getLinkStatus(),
      database: ctx.database.getStats(),
      session: ctx.sessions.getState()
    });
  });

  router.get('/config', (req, res) => {
    res.json({
      battery: ctx.config.battery, load:ctx.config.load, current:ctx.config.current, integration:ctx.config.integration,
      thresholds: ctx.config.thresholds,
      warning: ctx.config.derived.warning,
      validation: ctx.config.validation,
      testPlan: ctx.config.testPlan,
      derived: ctx.config.derived,
      calibration: ctx.config.calibration
    });
  });

  // Memuat ulang konfigurasi dan kalibrasi tanpa restart, misalnya setelah
  // memperbaiki current.polarity. Ditolak selama sesi berjalan.
  router.post('/config/reload-calibration', (req, res) => {
    if (ctx.sessions.getState().active) {
      return res.status(409).json({
        ok: false,
        error: 'Tidak boleh mengubah kalibrasi saat sesi berjalan. ' +
               'Data akan menjadi tidak konsisten di tengah file.'
      });
    }
    try {
      const fresh = configLoader.reload();
      ctx.applyConfig(fresh);
      log.info('api', 'konfigurasi dimuat ulang');
      res.json({ ok: true, calibration: fresh.calibration, current: fresh.current });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  router.post('/preflight', (req, res) => {
    try {
      const m = metadata(req.body ?? {}, ctx.config);
      const t = ctx.latest?.();
      const link = ctx.getLinkStatus();
      const fresh = link.state === 'ONLINE' && !link.stale && t && Date.now()-t.tServerMs <= ctx.config.alarms.staleAfterMs;
      res.json(loadSnapshot(ctx.config,m,fresh ? t : null));
    } catch (err) { res.status(400).json({error:err.message}); }
  });

  router.get('/sessions', (req, res) => {
    const q = req.query;
    const filtered = ctx.sessions.listSessions().filter(s => {
      const m = s.metadata || {};
      const started = Date.parse(s.startedAt);
      // Tanggal WIB. Sesi tanpa waktu mulai yang sah tidak lolos filter tanggal.
      const day = Number.isFinite(started) ? new Date(started+7*3600000).toISOString().slice(0,10) : null;
      return (!q.date || day === q.date) && (!q.from || day && day >= q.from) && (!q.to || day && day <= q.to) &&
        ['wirewoundCount','cellSpacingMm','repetition'].every(k => !q[k] || String(m[k]) === q[k]) &&
        (!q.workingFluid || [m.workingFluid, m.workingFluidCode].includes(q.workingFluid));
    });
    res.json(filtered);
  });

  // Deret waktu satu sesi (dari CSV log) untuk halaman Analisis.
  router.get('/sessions/:id/series', async (req, res) => {
    const session = ctx.sessions.listSessions().find((s) => s.id === req.params.id);
    if (!session?.files?.data) return res.status(404).json({ error: 'sesi tidak ditemukan' });
    const file = path.resolve(process.cwd(), ctx.config.logging.logDir, path.basename(session.files.data));
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'berkas log tidak ada' });
    try {
      const series = await runInWorker('session-series', { file, config: ctx.config }, () => !res.destroyed);
      if (series) res.json({ id: session.id, metadata: session.metadata, simulated: session.simulated, startedAt: session.startedAt, ...series });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Workbook Excel satu sesi. Dibuat di worker thread agar penerimaan data
  // dan alarm tidak tertunda selama ekspor.
  router.get('/sessions/:id/export.xlsx', async (req, res) => {
    const { id } = req.params;
    const session = ctx.sessions.listSessions().find((s) => s.id === id);
    if (!session) return res.status(404).json({ ok: false, error: `Sesi ${id} tidak ditemukan` });
    let summary = null;
    try { summary = ctx.database?.getSession(id)?.summary ?? null; } catch { summary = null; }
    try {
      const result = await runInWorker('session-export', { config: ctx.config, session, summary }, () => !res.destroyed);
      if (!result) return;
      setDownloadHeaders(res, result.fileName, XLSX_MIME, result.rows);
      res.end(Buffer.from(result.content.buffer));
    } catch (err) {
      if (err.status) return res.status(err.status).json({ ok: false, error: err.message });
      failStream(res, `sesi ${id}`, err);
    }
  });

  router.get('/sessions/current', (req, res) => {
    res.json(ctx.sessions.getState());
  });

  router.get('/database/telemetry', (req, res) => {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(requestedLimit)
      ? Math.max(1, Math.min(requestedLimit, 1000)) : 100;
    res.json(ctx.database.listTelemetry(limit, req.query.session_id || null));
  });

  router.get('/database/overview', (req, res) => {
    res.json(ctx.database.getOverview());
  });

  router.get('/database/rows', (req, res) => {
    const limit = Math.max(1, Math.min(Number.parseInt(req.query.limit, 10) || 25, 200));
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    res.json(ctx.database.queryTelemetry({
      limit, offset,
      deviceId: req.query.device || null,
      sessionId: req.query.session || null,
      from: req.query.from || null,
      to: req.query.to || null
    }));
  });

  // Ekspor seluruh sampel sesuai filter tabel Database: format=xlsx|csv.
  router.get('/database/export', async (req, res) => {
    const format = req.query.format || 'xlsx';
    if (!['xlsx', 'csv'].includes(format)) {
      return res.status(400).json({ ok: false, error: 'format harus xlsx atau csv' });
    }
    const filter = {
      deviceId: req.query.device || null,
      sessionId: req.query.session || null,
      from: req.query.from || null,
      to: req.query.to || null
    };
    for (const key of ['from', 'to']) {
      if (filter[key] && Number.isNaN(Date.parse(filter[key]))) {
        return res.status(400).json({ ok: false, error: `nilai '${key}' bukan tanggal yang valid` });
      }
    }
    let info;
    try {
      info = ctx.database.exportInfo(filter);
    } catch (err) {
      return failStream(res, 'database', err);
    }
    if (!info.count) {
      return res.status(404).json({ ok: false, code: 'EMPTY', error: 'Tidak ada sampel yang cocok dengan filter.' });
    }
    const job = { database: ctx.database, filter, info, cellCount: ctx.config.derived.cellCount, isAborted: abortFlag(res) };
    setDownloadHeaders(res, exportFileName(filter, info, format),
      format === 'xlsx' ? XLSX_MIME : 'text/csv; charset=utf-16le', info.count);
    try {
      if (format === 'xlsx') await writeDatabaseXlsx(res, job);
      else await writeDatabaseCsv(res, job);
    } catch (err) {
      failStream(res, 'database', err);
    }
  });

  router.get('/database/history', (req, res) => {
    const rangeSec = Math.max(0, Number.parseInt(req.query.range, 10) || 0);
    res.json(ctx.database.telemetryHistory({ deviceId: req.query.device || null, rangeSec }));
  });

  router.get('/database/sessions/:id', (req, res) => {
    const session = ctx.database.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'sesi tidak ditemukan' });
    res.json(session);
  });

  router.get('/sessions/:id/quality', (req,res) => {
    const {id} = req.params;
    const rows = ctx.database.queryTelemetry({sessionId:id,limit:Math.min(500, Math.max(1,Number(req.query.limit)||200)),
      offset:Math.max(0,Number(req.query.offset)||0)});
    res.json({total:rows.total,rows:rows.rows.map(({receivedAt,telemetry:t}) => ({
      receivedAt,seq:t.seq,quality:t.quality ?? 'UNKNOWN',validity:t.validity ?? null,
      warnings:t.warnings ?? [],status:t.status?.state ?? t.status?.overall ?? 'UNKNOWN'
    }))});
  });

  // Payload yang diterima broker tetapi tidak dipakai, beserta alasannya.
  router.get('/database/rejects', (req, res) => {
    const limit = Math.max(1, Math.min(Number.parseInt(req.query.limit, 10) || 100, 1000));
    res.json(ctx.database.listRejects({ sessionId: req.query.session || null, limit }));
  });

  router.get('/events', (req, res) => {
    res.json(ctx.protection.getEvents());
  });

  router.get('/chart/full', (req, res) => {
    res.json(ctx.buffer.fullSnapshot());
  });

  router.get('/diagnostics', (req, res) => {
    res.json({
      link: ctx.getLinkStatus(),
      source: ctx.source,
      database: ctx.database.getStats(),
      validator: ctx.validator.getStats(),
      buffer: { samples: ctx.buffer.size(), capacity: ctx.config.chart.serverBufferSec },
      memoryMB: Math.round(process.memoryUsage().rss / 1048576),
      uptimeSec: Math.round(process.uptime())
    });
  });

  return router;
}

module.exports = { createApiRouter };
