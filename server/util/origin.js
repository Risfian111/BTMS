'use strict';

/**
 * Pembatasan asal halaman web.
 *
 * Tanpa pemeriksaan ini, halaman web lain yang dibuka di browser operator
 * dapat membaca telemetri atau memulai dan menghentikan sesi. Permintaan
 * tanpa header Origin (aplikasi Flutter, curl) tetap diterima.
 *
 * Alamat tambahan ditulis di BTMS_ALLOWED_ORIGINS, dipisahkan koma, mis.
 * https://btms.contoh.id,http://192.168.1.20:8080
 */

function createOriginPolicy(env = process.env) {
  const extra = new Set((env.BTMS_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean));

  function allowed(req) {
    const { origin, host } = req.headers;
    if (!origin || extra.has(origin)) return true;
    try { return new URL(origin).host === host; }
    catch { return false; }
  }

  function middleware(req, res, next) {
    if (!allowed(req)) return res.status(403).json({ ok: false, error: 'Asal halaman tidak diizinkan' });
    if (extra.has(req.headers.origin)) {
      res.set({ 'Access-Control-Allow-Origin': req.headers.origin, Vary: 'Origin' });
      if (req.method === 'OPTIONS') {
        return res.set({ 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST' }).sendStatus(204);
      }
    }
    next();
  }

  return { allowed, middleware, extra: [...extra] };
}

module.exports = { createOriginPolicy };
