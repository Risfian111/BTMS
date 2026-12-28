'use strict';

/**
 * Membaca CSV log sesi menjadi deret waktu ringkas untuk perbandingan
 * antar sesi di dashboard. Sumbu x = elapsed_s (detik sejak sesi mulai),
 * sehingga sesi yang berbeda hari tetap bisa ditumpuk dalam satu grafik.
 */

const fs = require('fs');
const { parseCsv: readCsv, isNumericText } = require('../export/csv-format');
const { research } = require('../analysis/research');

const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function parseCsv(text) {
  const records = readCsv(text).filter(r => !(r.length === 1 && (!r[0] || r[0].startsWith('#'))));
  const [header = [], ...data] = records;
  const rows = data.map(fields => {
    const row = Object.create(null);
    header.forEach((h, i) => {
      if (h === 'raw_mqtt_json') return;
      const v = fields[i];
      row[h] = !v ? null : isNumericText(v) ? Number(v) : v;
    });
    return row;
  });
  return { header, rows };
}

/** Ekstrak besaran yang dipakai untuk perbandingan dari satu baris CSV. */
function sample(row, cellCount) {
  const temps = [];
  for (let i = 1; i <= cellCount; i++) {
    const t = num(row[`temp_C${i}`]);
    if (t !== null) temps.push(t);
  }
  const tMax = num(row.temp_max) ?? (temps.length ? Math.max(...temps) : null);
  const tMin = num(row.temp_min) ?? (temps.length ? Math.min(...temps) : null);
  const dv = num(row.dv_cell);
  return {
    t: num(row.elapsed_s),
    v: num(row.pack_V),
    i: num(row.current_A),
    tmax: tMax,
    dt: tMax !== null && tMin !== null ? tMax - tMin : null,
    dv: dv === null ? null : dv * 1000,
    ah: num(row.ah_session),
    wh: num(row.wh_session)
  };
}

const KEYS = ['v', 'i', 'tmax', 'dt', 'dv'];

/** Rata-rata per bucket agar ukuran respons tetap kecil untuk sesi 2,5 jam. */
function downsample(samples, maxPoints) {
  if (samples.length <= maxPoints) return samples;
  const size = samples.length / maxPoints;
  const out = [];
  for (let b = 0; b < maxPoints; b++) {
    const chunk = samples.slice(Math.floor(b * size), Math.floor((b + 1) * size));
    if (!chunk.length) continue;
    const point = { t: chunk[chunk.length - 1].t };
    for (const k of KEYS) {
      const vals = chunk.map((s) => s[k]).filter((v) => v !== null);
      point[k] = vals.length ? vals.reduce((a, c) => a + c, 0) / vals.length : null;
    }
    out.push(point);
  }
  return out;
}

const maxOf = (arr, k) => {
  const vals = arr.map((s) => s[k]).filter((v) => v !== null);
  return vals.length ? vals.reduce((a,b) => Math.max(a,b)) : null;
};

function readSessionSeries(filePath, { config, maxPoints = 400 }) {
  const { rows } = parseCsv(fs.readFileSync(filePath, 'utf8'));
  const { results, legacy, resistance } = research(rows, config);
  const samples = rows.map((r) => sample(r, config.derived.cellCount)).filter((s) => s.t !== null);
  const first = samples[0];
  const last = samples[samples.length - 1];
  const firstT = samples.find((s) => s.tmax !== null)?.tmax ?? null;
  return {
    research: { status:legacy ? 'LEGACY_UNVERIFIED' : 'PROCESSED', results, resistance },
    stats: {
      samples: samples.length,
      durationSec: last ? last.t : 0,
      tMax: maxOf(samples, 'tmax'),
      tRise: firstT !== null && maxOf(samples, 'tmax') !== null ? maxOf(samples, 'tmax') - firstT : null,
      dtMax: maxOf(samples, 'dt'),
      dvMax: maxOf(samples, 'dv'),
      vStart: first?.v ?? null,
      vEnd: last?.v ?? null,
      ah: legacy ? null : last?.ah ?? null,
      wh: legacy ? null : last?.wh ?? null
    },
    points: downsample(samples, maxPoints)
  };
}

module.exports = { readSessionSeries, parseCsv };
