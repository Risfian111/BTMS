'use strict';

/**
 * Matematika kalibrasi sensor: I_calibrated = a * I_raw + b
 *
 * Modul ini hanya menghitung kandidat kalibrasi. Kandidat TIDAK diterapkan
 * otomatis: peneliti memeriksa hasilnya lalu menulisnya sendiri ke
 * config/system.json sebagai versi baru (lihat tools/calibrate.js).
 *
 * Metode:
 *   zero_offset   a = 1, b = mean(ref - raw) pada titik dengan |ref| kecil
 *   two_point     garis melalui dua titik (raw1, ref1) dan (raw2, ref2)
 *   multi_point   regresi kuadrat terkecil ref = a * raw + b (>= 3 titik)
 */

const stats = require('./statistics');

const IDENTITY = Object.freeze({ gain: 1, offset: 0 });

const METHODS = Object.freeze(['zero_offset', 'two_point', 'multi_point']);

// Batas kewajaran. Gain di luar rentang ini hampir pasti akibat salah input
// (satuan mA vs A, tanda terbalik), sehingga kandidat diberi peringatan keras.
const SANE_GAIN = Object.freeze({ min: 0.5, max: 2.0 });

class CalibrationError extends Error {
  constructor(message, code = 'CALIBRATION_INVALID') {
    super(message);
    this.name = 'CalibrationError';
    this.code = code;
  }
}

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

/** Terapkan kalibrasi; null tetap null. */
function apply(raw, cal = IDENTITY) {
  if (!isFiniteNumber(raw)) return null;
  const gain = isFiniteNumber(cal?.gain) ? cal.gain : 1;
  const offset = isFiniteNumber(cal?.offset) ? cal.offset : 0;
  return gain * raw + offset;
}

function validPoints(points) {
  return points.filter((p) => isFiniteNumber(p.raw) && isFiniteNumber(p.ref));
}

function fitZeroOffset(points, { zeroToleranceA = 0.05 } = {}) {
  const zero = validPoints(points).filter((p) => Math.abs(p.ref) <= zeroToleranceA);
  if (!zero.length) {
    throw new CalibrationError(
      `zero offset membutuhkan minimal 1 titik dengan |acuan| <= ${zeroToleranceA} (beban terlepas)`,
      'NOT_ENOUGH_POINTS');
  }
  const offset = stats.mean(zero.map((p) => p.ref - p.raw));
  return { gain: 1, offset, usedPoints: zero };
}

function fitTwoPoint(points, { minSpan = 1.0 } = {}) {
  const v = validPoints(points);
  if (v.length < 2) throw new CalibrationError('two-point membutuhkan 2 titik', 'NOT_ENOUGH_POINTS');
  // Ambil dua titik dengan selisih raw terbesar agar sensitivitas maksimal.
  let best = null;
  for (let i = 0; i < v.length; i++) {
    for (let j = i + 1; j < v.length; j++) {
      const span = Math.abs(v[j].raw - v[i].raw);
      if (!best || span > best.span) best = { a: v[i], b: v[j], span };
    }
  }
  if (best.span < minSpan) {
    throw new CalibrationError(
      `dua titik terlalu berdekatan (selisih ${best.span.toFixed(3)} < ${minSpan}); ` +
      'pilih titik pada beban berbeda, mis. 0 A dan 6 wirewound', 'POINTS_TOO_CLOSE');
  }
  const gain = (best.b.ref - best.a.ref) / (best.b.raw - best.a.raw);
  const offset = best.a.ref - gain * best.a.raw;
  return { gain, offset, usedPoints: [best.a, best.b] };
}

function fitMultiPoint(points, { minSpan = 1.0 } = {}) {
  const v = validPoints(points);
  if (v.length < 3) throw new CalibrationError('multi-point membutuhkan minimal 3 titik', 'NOT_ENOUGH_POINTS');
  const raws = v.map((p) => p.raw);
  if (stats.max(raws) - stats.min(raws) < minSpan) {
    throw new CalibrationError('rentang titik kalibrasi terlalu sempit', 'POINTS_TOO_CLOSE');
  }
  const reg = stats.linearRegression(raws, v.map((p) => p.ref));
  if (!reg) throw new CalibrationError('regresi gagal (raw konstan)', 'DEGENERATE');
  return { gain: reg.slope, offset: reg.intercept, usedPoints: v, regression: reg };
}

/**
 * Hitung kandidat kalibrasi beserta statistik kecocokan dan residual.
 *
 * @param {Array<{raw:number, ref:number, id?:any}>} points  titik dataset KALIBRASI
 * @param {'zero_offset'|'two_point'|'multi_point'} method
 * @param {object} [opts]
 */
function fit(points, method, opts = {}) {
  if (!METHODS.includes(method)) {
    throw new CalibrationError(`metode tidak dikenal: ${method}`, 'UNKNOWN_METHOD');
  }
  const res = method === 'zero_offset' ? fitZeroOffset(points, opts)
    : method === 'two_point' ? fitTwoPoint(points, opts)
      : fitMultiPoint(points, opts);

  const all = validPoints(points);
  const before = stats.errorMetrics(all.map((p) => p.ref), all.map((p) => p.raw), opts);
  const after = stats.errorMetrics(all.map((p) => p.ref), all.map((p) => apply(p.raw, res)), opts);
  const residuals = all.map((p) => ({
    id: p.id ?? null,
    raw: p.raw,
    ref: p.ref,
    calibrated: apply(p.raw, res),
    residual: apply(p.raw, res) - p.ref
  }));
  const warnings = [];
  if (res.gain < SANE_GAIN.min || res.gain > SANE_GAIN.max) {
    warnings.push(`gain ${res.gain.toFixed(4)} di luar rentang wajar ` +
      `${SANE_GAIN.min}..${SANE_GAIN.max}; periksa satuan, tanda arus, dan titik acuan`);
  }
  if (res.gain < 0) warnings.push('gain negatif: tanda arus sensor dan acuan berlawanan');
  return {
    method,
    gain: res.gain,
    offset: res.offset,
    nPoints: all.length,
    nUsed: res.usedPoints.length,
    r2: res.regression ? res.regression.r2 : null,
    slopeStdErr: res.regression ? res.regression.slopeStdErr : null,
    interceptStdErr: res.regression ? res.regression.interceptStdErr : null,
    before,
    after,
    residuals,
    warnings
  };
}

/**
 * Evaluasi kalibrasi pada dataset VALIDASI (terpisah dari dataset
 * kalibrasi): perbandingan sebelum (raw) dan sesudah (terkalibrasi).
 */
function evaluate(points, cal, opts = {}) {
  const v = validPoints(points);
  const refs = v.map((p) => p.ref);
  return {
    n: v.length,
    before: stats.errorMetrics(refs, v.map((p) => p.raw), opts),
    after: stats.errorMetrics(refs, v.map((p) => apply(p.raw, cal)), opts),
    residuals: v.map((p) => ({
      id: p.id ?? null, raw: p.raw, ref: p.ref,
      calibrated: apply(p.raw, cal), residual: apply(p.raw, cal) - p.ref
    }))
  };
}

const round = (x, digits) => Number(x.toFixed(digits));

/**
 * Model kompensasi R100 sebagai garis pada konvensi sistem (discharge positif).
 * Offset model berlaku pada pembacaan INA226 bertanda asli; inaSign bernilai
 * +1 bila sensor positif saat discharge dan -1 bila negatif.
 */
function r100Line(model, inaSign = 1) {
  return { gain: model.gain, offset: -inaSign * model.offsetA * model.gain };
}

/**
 * Kandidat model kompensasi R100 dari titik terhadap alat ukur independen.
 *
 *   I_acuan    = gain x I_mentah + b        regresi, discharge positif
 *   INA_ZERO_A = inaSign x (-b / gain)      kembali ke tanda asli sensor
 *   R_LOOP     = (gain - 1) x R100 - R_EXTERNAL
 *
 * rangeA adalah rentang arus acuan yang benar-benar diuji, juga pada tanda asli
 * sensor. Titik nol diberi toleransi zeroA agar derau saat diam tidak dianggap
 * keluar rentang.
 *
 * @param {Array<{raw:number, ref:number, id?:any}>} points
 */
function r100Candidate(points, { model, externalOhm, version, inaSign = 1, method = 'multi_point', zeroA = 0.05, ...opts }) {
  if (method === 'zero_offset') {
    throw new CalibrationError('Model R100 memerlukan two_point atau multi_point.', 'UNKNOWN_METHOD');
  }
  const result = fit(points, method, opts);
  const loopOhm = round((result.gain - 1) * model.r100Ohm - externalOhm, 6);
  if (loopOhm < 0) {
    throw new CalibrationError(`Gain ${result.gain.toFixed(5)} lebih kecil dari batas model R100 (` +
      `${(1 + externalOhm / model.r100Ohm).toFixed(5)}). Periksa satuan, tanda arus, dan sambungan sense.`, 'MODEL_MISMATCH');
  }
  const refs = validPoints(points).map((p) => p.ref);
  const tested = [stats.min(refs), stats.max(refs)];
  const hasZero = refs.some((ref) => Math.abs(ref) <= zeroA);
  if (hasZero) {
    tested[0] = Math.min(tested[0], -zeroA);
    tested[1] = Math.max(tested[1], zeroA);
  }
  return {
    fit: result,
    hasZero,
    model: {
      mode: 'PREVIEW', version, verified: false, r100Ohm: model.r100Ohm, loopOhm,
      offsetA: round(-inaSign * result.offset / result.gain, 7),
      gain: round(1 + (loopOhm + externalOhm) / model.r100Ohm, 6),
      rangeA: tested.map((a) => round(inaSign * a, 3)).sort((a, b) => a - b)
    }
  };
}

module.exports = {
  IDENTITY, METHODS, SANE_GAIN, CalibrationError, apply, fit, evaluate, r100Line, r100Candidate
};
