'use strict';

/**
 * Router simulator — docs/V2_DESIGN.md §7 dan §10a.
 *
 *   GET  /api/sim/scenarios   daftar 19 skenario + parameter + perilaku yang diharapkan
 *   GET  /api/sim/status      status runner (skenario, beban, N, R_eq, SoC per sel, I, V, suhu, paket)
 *   POST /api/sim/scenario    { name, params }      (operator)
 *   POST /api/sim/control     { action, ... }       (operator)
 *
 * createSimRouter(ctx) mendefinisikan path /sim/... dan dipasang di bawah
 * /api oleh server/routes/api.js. ctx.sim dibaca pada setiap permintaan;
 * bila null (mode live) semua rute menjawab 409 NOT_SIMULATOR_MODE.
 */

const express = require('express');
const { ScenarioError } = require('../sim/scenarios');

const CLIENT_ERROR_CODES = new Set(['INVALID_PARAMS', 'UNKNOWN_SCENARIO', 'INVALID_ACTION', 'INVALID_ARGUMENT']);

function fail(res, status, error, code) {
  return res.status(status).json({ ok: false, error, code });
}

function handleError(res, err) {
  if (err instanceof ScenarioError || (err && CLIENT_ERROR_CODES.has(err.code))) {
    return fail(res, 400, err.message, err.code || 'INVALID_PARAMS');
  }
  return fail(res, 500, `Kesalahan simulator: ${err && err.message ? err.message : String(err)}`, 'SIM_ERROR');
}

function createSimRouter(ctx = {}) {
  const router = express.Router();
  const jsonBody = express.json({ limit: '64kb' });
  const getSim = () => (ctx && ctx.sim) || null;
  const requireOperator = (req, res, next) => {
    const auth = ctx && ctx.auth;
    if (auth && typeof auth.requireOperator === 'function') return auth.requireOperator(req, res, next);
    return next();
  };
  const logInfo = (msg) => {
    if (ctx && ctx.log && typeof ctx.log.info === 'function') ctx.log.info('sim', msg);
  };

  router.use('/sim', (req, res, next) => {
    if (!getSim()) {
      return fail(res, 409, 'Simulator tidak aktif: server tidak berjalan dalam mode simulator (BTMS_MODE=simulator).', 'NOT_SIMULATOR_MODE');
    }
    return next();
  });

  router.get('/sim/scenarios', (req, res) => {
    try {
      const sim = getSim();
      const status = sim.getStatus();
      res.json({ ok: true, active: status.scenario.code, scenarios: sim.listScenarios() });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/sim/status', (req, res) => {
    try {
      res.json({ ok: true, status: getSim().getStatus() });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sim/scenario', requireOperator, jsonBody, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = body.name !== undefined ? body.name : body.scenario;
    if (typeof name !== 'string' || name.trim() === '') {
      return fail(res, 400, 'Nama skenario wajib diisi (field "name").', 'INVALID_PARAMS');
    }
    if (body.params !== undefined && body.params !== null && (typeof body.params !== 'object' || Array.isArray(body.params))) {
      return fail(res, 400, 'Field "params" harus objek.', 'INVALID_PARAMS');
    }
    try {
      const sim = getSim();
      const scenario = sim.setScenario(name.trim(), body.params || {});
      logInfo(`skenario simulator diganti ke ${scenario.code} lewat REST`);
      return res.json({ ok: true, scenario, status: sim.getStatus() });
    } catch (err) {
      return handleError(res, err);
    }
  });

  router.post('/sim/control', requireOperator, jsonBody, (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (typeof body.action !== 'string' || body.action.trim() === '') {
      return fail(res, 400, 'Field "action" wajib diisi.', 'INVALID_ACTION');
    }
    try {
      const sim = getSim();
      const result = sim.control({ ...body, action: body.action.trim() });
      logInfo(`kontrol simulator: ${body.action.trim()}`);
      return res.json({ ok: true, result, status: sim.getStatus() });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // Body JSON rusak → jawaban JSON (bukan halaman error HTML bawaan Express).
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
      return fail(res, 400, 'Body JSON tidak valid.', 'INVALID_JSON');
    }
    return handleError(res, err);
  });

  return router;
}

module.exports = { createSimRouter };
