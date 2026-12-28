'use strict';

/**
 * Proteksi akses dari internet (HTTP Basic Auth).
 *
 * Aktif hanya bila BTMS_AUTH_USER dan BTMS_AUTH_PASS diisi di .env.
 * Login diminta untuk permintaan yang datang lewat Cloudflare Tunnel
 * (ditandai header cf-connecting-ip yang selalu ditulis ulang Cloudflare).
 * Akses langsung dari laptop/LAN (mis. aplikasi Flutter) tetap tanpa login.
 * Set BTMS_AUTH_ALL=1 untuk mewajibkan login pada semua permintaan.
 */

const crypto = require('crypto');
const log = require('./logger');

const MAX_FAILS = 10;
const LOCK_MS = 15 * 60 * 1000;
const fails = new Map(); // ip -> { count, until }

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req) {
  return req.headers['cf-connecting-ip'] || req.socket?.remoteAddress || 'unknown';
}

function createAuth() {
  const user = process.env.BTMS_AUTH_USER;
  const pass = process.env.BTMS_AUTH_PASS;
  const enabled = Boolean(user && pass);
  const protectAll = process.env.BTMS_AUTH_ALL === '1';

  if (!enabled) {
    log.warn('auth', 'BTMS_AUTH_USER/BTMS_AUTH_PASS belum diisi: login NONAKTIF');
  }

  function needsAuth(req) {
    return enabled && (protectAll || Boolean(req.headers['cf-connecting-ip']));
  }

  /** @returns {'ok'|'missing'|'wrong'|'locked'} */
  function check(req) {
    const ip = clientIp(req);
    const entry = fails.get(ip);
    if (entry && entry.until > Date.now()) return 'locked';

    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) return 'missing';
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    const u = sep >= 0 ? decoded.slice(0, sep) : '';
    const p = sep >= 0 ? decoded.slice(sep + 1) : '';

    // Evaluasi keduanya agar waktu respons tidak membocorkan mana yang salah.
    const okUser = safeEqual(u, user);
    const okPass = safeEqual(p, pass);
    if (okUser && okPass) {
      fails.delete(ip);
      return 'ok';
    }

    const next = { count: (entry?.count || 0) + 1, until: 0 };
    if (next.count >= MAX_FAILS) {
      next.until = Date.now() + LOCK_MS;
      next.count = 0;
      log.warn('auth', `IP ${ip} dikunci 15 menit setelah ${MAX_FAILS} kali gagal login`);
    }
    fails.set(ip, next);
    return 'wrong';
  }

  /** Middleware Express. */
  function middleware(req, res, next) {
    if (!needsAuth(req)) return next();
    const result = check(req);
    if (result === 'ok') return next();
    if (result === 'locked') {
      return res.status(429).send('Terlalu banyak percobaan login. Coba lagi 15 menit lagi.');
    }
    res.set('WWW-Authenticate', 'Basic realm="BTMS Dashboard", charset="UTF-8"');
    return res.status(401).send('Login diperlukan.');
  }

  /** allowRequest untuk Socket.IO (handshake polling & websocket). */
  function allowRequest(req, cb) {
    if (!needsAuth(req)) return cb(null, true);
    cb(null, check(req) === 'ok');
  }

  return { enabled, middleware, allowRequest };
}

module.exports = { createAuth };
