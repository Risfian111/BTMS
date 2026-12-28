'use strict';

/**
 * Identitas sesi untuk pengolahan ulang, dari indeks sesi, tabel
 * test_sessions, atau header CSV. Hanya membaca, dan menerima database versi
 * lama yang belum dimigrasikan. Parameter yang tidak tercatat dibiarkan kosong.
 */

const fs = require('node:fs');
const { parseLegacyHeader } = require('../import/legacy-csv');

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

function fromTable(db, sessionId) {
  let row;
  try { row = db.prepare('SELECT * FROM test_sessions WHERE session_id = ?').get(sessionId); }
  catch { return null; }
  if (!row) return null;
  let extra = null;
  try { extra = parse(db.prepare('SELECT metadata_json FROM research_sessions WHERE session_id = ?').pluck().get(sessionId)); }
  catch { /* skema lama belum memiliki tabel ini */ }
  const summary = parse(row.summary_json);
  return {
    id: row.session_id, startedAt: iso(row.started_at), stoppedAt: iso(row.stopped_at), simulated: Boolean(row.simulated),
    metadata: {
      ...extra, cRate: row.c_rate, currentSetpoint: row.current_setpoint_a, targetDurationMin: row.target_duration_min,
      cellSpacingMm: row.cell_spacing_mm, workingFluid: row.working_fluid, repetition: row.repetition,
      operator: row.operator, notes: row.notes
    },
    files: summary?.files ?? {},
    previous: {
      source: 'test_sessions', ah: row.ah, wh: row.wh, samples: row.samples_received, eventCount: row.event_count,
      tripCount: summary?.bms?.tripCount ?? null, tempMaxC: row.temp_max, storedStatus: 'Hasil hitungan versi lama, tidak diubah'
    }
  };
}

function fromIndex(list, sessionId) {
  const s = list.find((x) => x.id === sessionId);
  if (!s) return null;
  return {
    id: s.id, startedAt: s.startedAt ?? null, stoppedAt: s.stoppedAt ?? null, simulated: s.simulated ?? null,
    metadata: s.metadata ?? {}, files: s.files ?? {},
    previous: {
      source: 'indeks sesi', ah: s.ah ?? null, wh: s.wh ?? null, samples: null, eventCount: s.eventCount ?? null,
      tripCount: s.tripCount ?? null, tempMaxC: s.tempMax ?? null, storedStatus: 'Hasil hitungan versi lama, tidak diubah'
    }
  };
}

/** Header '# key : value' CSV. Baris BTMS-4 dan V1 memakai nama kunci yang sedikit berbeda. */
function fromCsvHeader(file) {
  const comments = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.startsWith('#')) break;
    comments.push({ line: comments.length + 1, text: line });
  }
  const h = parseLegacyHeader(comments);
  if (!h.sessionId) return null;
  const extra = (key) => {
    const x = Number(h.other[key]);
    return h.other[key] && Number.isFinite(x) ? x : null;
  };
  return {
    id: h.sessionId, startedAt: h.startedAt, stoppedAt: null, simulated: h.simulated,
    metadata: {
      cRate: h.cRate, currentSetpoint: h.currentSetpointA ?? extra('current_setpoint_a'),
      targetDurationMin: h.targetDurationMin ?? extra('target_duration_min'), cellSpacingMm: h.cellSpacingMm,
      workingFluid: h.workingFluid, repetition: h.repetition, operator: h.operator, notes: h.notes,
      wirewoundCount: extra('wirewound_count'), resistorNominalOhm: extra('resistor_nominal_ohm'),
      resistorPowerRatingW: extra('resistor_rating_w'), ambientTemperatureC: extra('ambient_temperature_c'),
      initialSocPct: extra('initial_soc_pct')
    },
    files: {}, previous: null
  };
}

/** Gabungan sumber yang tersedia. Indeks diutamakan, database melengkapi yang kosong. */
function findSession({ list = [], db = null, csvFile = null, sessionId }) {
  const found = [fromIndex(list, sessionId), db && fromTable(db, sessionId),
    csvFile && fs.existsSync(csvFile) ? fromCsvHeader(csvFile) : null].filter((s) => s && s.id === sessionId);
  if (!found.length) return null;
  const pick = (get) => found.map(get).find((v) => v != null) ?? null;
  const merge = (get) => Object.assign({}, ...found.map(get).reverse().map((o) =>
    Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v != null))));
  return {
    id: sessionId, startedAt: pick((s) => s.startedAt), stoppedAt: pick((s) => s.stoppedAt),
    simulated: pick((s) => s.simulated), metadata: merge((s) => s.metadata), files: merge((s) => s.files),
    previous: found.some((s) => s.previous) ? merge((s) => s.previous) : null
  };
}

module.exports = { findSession };
