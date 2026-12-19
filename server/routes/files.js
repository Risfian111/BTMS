'use strict';

/**
 * Penyediaan berkas hasil pengujian.
 *
 * Nama berkas berasal dari klien, sehingga wajib divalidasi. Tanpa
 * pemeriksaan basename, permintaan berisi '../' dapat membaca berkas
 * di luar folder data.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const { toExcelCsv } = require('../util/excel-csv');

const SAFE_NAME = /^[A-Za-z0-9._-]+\.csv$/;

function createFilesRouter(config) {
  const router = express.Router();

  const dirs = {
    data: path.resolve(process.cwd(), config.logging.logDir),
    events: path.resolve(process.cwd(), config.logging.eventDir),
    validation: path.resolve(process.cwd(), config.logging.validationDir)
  };

  router.get('/:kind', (req, res) => {
    const dir = dirs[req.params.kind];
    if (!dir) return res.status(404).json({ error: 'jenis berkas tidak dikenal' });
    try {
      const files = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.csv'))
        .map((f) => {
          const st = fs.statSync(path.join(dir, f));
          return { name: f, sizeBytes: st.size, modified: st.mtime.toISOString() };
        })
        .sort((a, b) => b.modified.localeCompare(a.modified));
      res.json(files);
    } catch (err) {
      res.json([]);
    }
  });

  router.get('/:kind/:name', (req, res) => {
    const dir = dirs[req.params.kind];
    const name = req.params.name;

    if (!dir) return res.status(404).json({ error: 'jenis berkas tidak dikenal' });
    if (!SAFE_NAME.test(name) || path.basename(name) !== name) {
      return res.status(400).json({ error: 'nama berkas tidak valid' });
    }

    const full = path.join(dir, name);
    if (!full.startsWith(dir) || !fs.existsSync(full)) {
      return res.status(404).json({ error: 'berkas tidak ditemukan' });
    }

    // ?excel=1: salinan untuk Excel (UTF-16LE + tab, metadata tetap satu sel,
    // teks berawalan formula dinetralkan). Berkas di disk tidak diubah.
    if (req.query.excel === '1') {
      return fs.readFile(full, 'utf8', (err, content) => {
        if (err) return res.status(500).json({ error: 'gagal membaca berkas' });
        res.setHeader('Content-Type', 'text/csv; charset=utf-16le');
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        res.send(toExcelCsv(content));
      });
    }

    res.download(full, name);
  });

  return router;
}

module.exports = { createFilesRouter };
