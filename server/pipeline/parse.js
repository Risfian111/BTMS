'use strict';

/**
 * Tahap 2 pipeline: payload string -> objek mentah.
 *
 * Tugasnya hanya membaca struktur, bukan menilai kewajaran nilai.
 * Penilaian kewajaran ada di validate.js.
 *
 * Aturan yang dipegang: field yang hilang atau bukan angka menjadi null,
 * TIDAK PERNAH menjadi 0. Perbedaan antara "sensor membaca 0 V" dan
 * "sensor tidak memberi data" harus tetap terjaga sampai ke CSV.
 */

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function numArray(v, len) {
  const out = new Array(len).fill(null);
  if (!Array.isArray(v)) return out;
  for (let i = 0; i < len; i++) out[i] = num(v[i]);
  return out;
}

function bit(mask, i) {
  return typeof mask === 'number' ? Boolean(mask & (1 << i)) : true;
}

function bool(v) {
  return v === true || v === 1;
}

class ParseError extends Error {
  constructor(reason, detail) {
    super(`parse: ${reason}`);
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * @param {string} payload  isi frame tanpa '#' dan checksum
 * @param {number} cellCount
 * @returns {object} objek mentah
 */
function parseFrame(payload, cellCount) {
  let raw;
  try {
    raw = JSON.parse(payload);
  } catch (err) {
    throw new ParseError('invalid_json', err.message);
  }

  if (typeof raw !== 'object' || raw === null) {
    throw new ParseError('not_an_object', typeof raw);
  }
  if (typeof raw.s !== 'number') {
    throw new ParseError('missing_sequence', JSON.stringify(raw).slice(0, 80));
  }

  // Bitmask validitas dari firmware. Bila field tidak ada, semua kanal
  // dianggap sah dan validate.js yang akan menyaringnya.
  const fv = raw.fv;
  const ft = raw.ft;
  const fi = raw.fi;

  const nodeVoltage = numArray(raw.vn, cellCount);
  const channelCurrent = numArray(raw.i, cellCount);
  const temperature = numArray(raw.tc, cellCount);

  const flags = {
    node: Array.from({ length: cellCount }, (_, i) => bit(fv, i)),
    temp: Array.from({ length: cellCount }, (_, i) => bit(ft, i)),
    current: Array.from({ length: cellCount }, (_, i) => bit(fi, i))
  };

  // Bitmask firmware diterapkan lebih dulu: kanal yang ditandai gagal
  // di sisi Arduino tidak boleh lolos hanya karena angkanya kebetulan wajar.
  for (let i = 0; i < cellCount; i++) {
    if (!flags.node[i]) nodeVoltage[i] = null;
    if (!flags.temp[i]) temperature[i] = null;
    if (!flags.current[i]) channelCurrent[i] = null;
  }

  const alarms = raw.a || {};
  const bmsRaw = raw.bms || {};
  const bmsOnline = bool(bmsRaw.ok);

  return {
    seq: raw.s,
    tArduino: num(raw.t),

    nodeVoltage,
    channelCurrent,
    temperature,

    ahArduino: num(raw.ah),
    whArduino: num(raw.wh),

    arduinoAlarms: {
      ov: bool(alarms.ov),
      uv: bool(alarms.uv),
      oc: bool(alarms.oc),
      ot: bool(alarms.ot)
    },

    bms: {
      online: bmsOnline,
      cellVoltage: bmsOnline ? numArray(bmsRaw.v, cellCount)
                             : new Array(cellCount).fill(null),
      current: bmsOnline ? num(bmsRaw.i) : null,
      soc: bmsOnline ? num(bmsRaw.soc) : null,
      tmin: bmsOnline ? num(bmsRaw.tmin) : null,
      tmax: bmsOnline ? num(bmsRaw.tmax) : null,
      statusBits: bmsOnline ? (num(bmsRaw.st) || 0) : 0
    },

    loopTimeMs: num(raw.lt)
  };
}

module.exports = { parseFrame, ParseError };
