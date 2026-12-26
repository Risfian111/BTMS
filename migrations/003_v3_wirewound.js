'use strict';

/**
 * Migrasi 003 — skema v3 (BTMS V2: beban wirewound constant resistance).
 *
 * Dijalankan oleh server/storage/migrations.js di dalam SATU transaksi,
 * setelah cadangan online dan integrity_check. File ini BEKU: jangan ubah
 * setelah dirilis; perubahan skema berikutnya = migrasi baru (004_...).
 *
 * Sifat:
 *   - Aditif: CREATE TABLE IF NOT EXISTS, ALTER TABLE ADD COLUMN hanya bila
 *     kolom belum ada, CREATE INDEX IF NOT EXISTS. Tidak ada DROP TABLE dan
 *     tidak ada UPDATE pada nilai ukur lama.
 *   - Idempoten: aman dijalankan ulang (mis. bila kode V1 lama sempat membuka
 *     file v3 dan menulis user_version = 2 kembali).
 *   - Satu-satunya perubahan definisi kolom lama: telemetry_samples.bms_tripped
 *     dan telemetry_samples.valid kehilangan NOT NULL + DEFAULT agar nilai
 *     "tidak diketahui" dapat disimpan sebagai NULL (kontrak §6). Dilakukan
 *     dengan prosedur resmi SQLite "Making Other Kinds Of Table Schema
 *     Changes" (writable_schema, tanpa membangun ulang tabel, tanpa menyentuh
 *     baris data); definisi baru diuji dulu pada database kosong di memori.
 *   - View lama (v_samples, v_cells_wide, v_sessions, v_events) tetap ada
 *     dengan nama & kolom lama; v_samples, v_sessions, v_events diperluas
 *     dengan kolom tambahan di belakang. View baru: v_samples_v2,
 *     v_session_events, v_calibration_active.
 *   - Kolom baru test_sessions (status, origin, legacy_metadata_json) diisi
 *     untuk baris lama sesuai kontrak §5. Itu metadata, bukan perubahan nilai.
 */

const Database = require('better-sqlite3');

const ORIGIN_CHECK = "CHECK (origin IN ('live', 'simulated', 'imported'))";

const NEW_TABLES = `
CREATE TABLE IF NOT EXISTS app_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT
);

CREATE TABLE IF NOT EXISTS battery_packs (
  pack_id                            INTEGER PRIMARY KEY,
  spec_hash                          TEXT    NOT NULL UNIQUE,
  label                              TEXT,
  chemistry                          TEXT,
  cell_type                          TEXT,
  configuration                      TEXT,
  cell_count                         INTEGER,
  nominal_capacity_ah                REAL,
  effective_capacity_ah              REAL,
  nominal_cell_voltage               REAL,
  max_cell_voltage                   REAL,
  min_cell_voltage                   REAL,
  internal_resistance_mohm_per_cell  REAL,
  internal_resistance_status         TEXT,
  spec_json                          TEXT    NOT NULL,
  created_at                         INTEGER NOT NULL,
  note                               TEXT
);

CREATE TABLE IF NOT EXISTS session_events (
  id          INTEGER PRIMARY KEY,
  session_id  TEXT    NOT NULL REFERENCES test_sessions (session_id),
  t_ms        INTEGER NOT NULL,
  kind        TEXT    NOT NULL,
  message     TEXT,
  data_json   TEXT,
  created_at  INTEGER NOT NULL,
  created_by  TEXT
);

CREATE TABLE IF NOT EXISTS session_runtime (
  session_id  TEXT    PRIMARY KEY REFERENCES test_sessions (session_id),
  saved_ms    INTEGER NOT NULL,
  state_json  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS calibration_points (
  id                     INTEGER PRIMARY KEY,
  purpose                TEXT    NOT NULL CHECK (purpose IN ('calibration', 'validation')),
  channel                TEXT    NOT NULL CHECK (channel IN ('ina', 'bms')),
  raw                    REAL    NOT NULL,
  reference              REAL    NOT NULL,
  n                      INTEGER,
  std                    REAL,
  reference_instrument   TEXT,
  reference_uncertainty  REAL,
  session_id             TEXT    REFERENCES test_sessions (session_id),
  excluded               INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  excluded_reason        TEXT,
  excluded_at            INTEGER,
  excluded_by            TEXT,
  note                   TEXT,
  data_json              TEXT,
  created_at             INTEGER NOT NULL,
  created_by             TEXT
);

CREATE TABLE IF NOT EXISTS calibration_records (
  id                INTEGER PRIMARY KEY,
  channel           TEXT    NOT NULL CHECK (channel IN ('ina', 'bms')),
  version           TEXT    NOT NULL,
  method            TEXT    NOT NULL,
  gain              REAL    NOT NULL,
  offset            REAL    NOT NULL,
  n_points          INTEGER,
  r2                REAL,
  metrics_json      TEXT,
  status            TEXT    NOT NULL CHECK (status IN ('draft', 'active', 'superseded', 'rejected')),
  created_at        INTEGER NOT NULL,
  created_by        TEXT,
  approved_at       INTEGER,
  approved_by       TEXT,
  rejected_at       INTEGER,
  rejected_by       TEXT,
  superseded_at     INTEGER,
  superseded_by_id  INTEGER REFERENCES calibration_records (id),
  note              TEXT,
  point_ids_json    TEXT,
  UNIQUE (channel, version)
);

CREATE TABLE IF NOT EXISTS validation_runs (
  id                 INTEGER PRIMARY KEY,
  channel            TEXT    NOT NULL CHECK (channel IN ('ina', 'bms')),
  record_id          INTEGER REFERENCES calibration_records (id),
  calibration_label  TEXT,
  gain               REAL,
  offset             REAL,
  n_points           INTEGER,
  point_ids_json     TEXT,
  metrics_json       TEXT,
  created_at         INTEGER NOT NULL,
  created_by         TEXT,
  note               TEXT
);

CREATE TABLE IF NOT EXISTS session_summaries (
  session_id    TEXT    NOT NULL REFERENCES test_sessions (session_id),
  version       TEXT    NOT NULL,
  computed_at   INTEGER NOT NULL,
  summary_json  TEXT    NOT NULL,
  PRIMARY KEY (session_id, version)
);

CREATE TABLE IF NOT EXISTS imports (
  id                INTEGER PRIMARY KEY,
  kind              TEXT    NOT NULL,
  status            TEXT    NOT NULL,
  source_name       TEXT,
  source_path       TEXT,
  source_sha256     TEXT,
  session_id        TEXT    REFERENCES test_sessions (session_id),
  rows_read         INTEGER,
  rows_inserted     INTEGER,
  rows_skipped      INTEGER,
  mapping_json      TEXT,
  assumptions_json  TEXT,
  warnings_json     TEXT,
  summary_json      TEXT,
  importer_version  TEXT,
  created_at        INTEGER NOT NULL,
  created_by        TEXT,
  finished_at       INTEGER,
  note              TEXT
);

CREATE TABLE IF NOT EXISTS system_logs (
  id         INTEGER PRIMARY KEY,
  ts_ms      INTEGER NOT NULL,
  level      TEXT    NOT NULL,
  category   TEXT,
  message    TEXT    NOT NULL,
  data_json  TEXT
);

CREATE TABLE IF NOT EXISTS configuration_history (
  id              INTEGER PRIMARY KEY,
  changed_at      INTEGER NOT NULL,
  changed_by      TEXT,
  reason          TEXT,
  session_active  INTEGER CHECK (session_active IN (0, 1)),
  source          TEXT,
  changes_json    TEXT    NOT NULL,
  before_json     TEXT,
  after_json      TEXT,
  config_hash     TEXT
);

CREATE TABLE IF NOT EXISTS settings_overrides (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  json        TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT
);
`;

/** Kolom baru test_sessions (★ kontrak §6 + battery_pack_id). */
const SESSION_COLUMNS = [
  ['status', "TEXT CHECK (status IN ('running', 'paused', 'completed', 'interrupted', 'reprocessed'))"],
  ['origin', `TEXT ${ORIGIN_CHECK}`],
  ['test_type', 'TEXT'],
  ['wirewound_count', 'INTEGER'],
  ['resistor_nominal_ohm', 'REAL'],
  ['resistor_measured_json', 'TEXT'],
  ['equivalent_resistance_ohm', 'REAL'],
  ['equivalent_basis', 'TEXT'],
  ['discharge_mode', 'TEXT'],
  ['load_profile', 'TEXT'],
  ['effective_capacity_ah', 'REAL'],
  ['nominal_capacity_ah', 'REAL'],
  ['initial_voltage_v', 'REAL'],
  ['initial_soc_pct', 'REAL'],
  ['initial_soc_method', 'TEXT'],
  ['current_source_primary', 'TEXT'],
  ['auto_fallback', 'INTEGER CHECK (auto_fallback IN (0, 1))'],
  ['sampling_interval_ms', 'INTEGER'],
  ['stop_reason', 'TEXT'],
  ['stop_note', 'TEXT'],
  ['stop_conditions_json', 'TEXT'],
  ['quality_status', 'TEXT'],
  ['quality_note', 'TEXT'],
  ['file_name', 'TEXT'],
  ['calibration_json', 'TEXT'],
  ['processing_version', 'TEXT'],
  ['legacy_metadata_json', 'TEXT'],
  ['import_id', 'INTEGER'],
  ['metadata_json', 'TEXT'],
  ['updated_at', 'INTEGER'],
  ['battery_pack_id', 'INTEGER']
];

/** Kolom lebar baru telemetry_samples (★ kontrak §6, urutan kontrak). */
const SAMPLE_COLUMNS = [
  ['t_ms', 'INTEGER'],
  ['received_ms', 'INTEGER'],
  ['time_basis', 'TEXT'],
  ['sample_index', 'INTEGER'],
  ['origin', `TEXT ${ORIGIN_CHECK}`],
  ['cell_v1', 'REAL'], ['cell_v2', 'REAL'], ['cell_v3', 'REAL'],
  ['cell_v4', 'REAL'], ['cell_v5', 'REAL'], ['cell_v6', 'REAL'],
  ['temp_c1', 'REAL'], ['temp_c2', 'REAL'], ['temp_c3', 'REAL'],
  ['temp_c4', 'REAL'], ['temp_c5', 'REAL'], ['temp_c6', 'REAL'],
  ['temp_valid_mask', 'INTEGER'],
  ['temp_suspect_mask', 'INTEGER'],
  ['pack_voltage_ina', 'REAL'],
  ['pack_voltage_bms', 'REAL'],
  ['pack_voltage_selected', 'REAL'],
  ['shunt_voltage_mv', 'REAL'],
  ['current_ina_raw', 'REAL'],
  ['current_ina_cal', 'REAL'],
  ['current_bms_raw', 'REAL'],
  ['current_bms_cal', 'REAL'],
  ['current_reference', 'REAL'],
  ['current_selected', 'REAL'],
  ['current_source', 'TEXT'],
  ['current_theoretical', 'REAL'],
  ['current_difference', 'REAL'],
  ['deviation_theoretical', 'REAL'],
  ['actual_c_rate', 'REAL'],
  ['power_w', 'REAL'],
  ['power_theoretical_w', 'REAL'],
  ['power_ina_reported_w', 'REAL'],
  ['ah_discharge', 'REAL'],
  ['ah_charge', 'REAL'],
  ['wh_discharge', 'REAL'],
  ['wh_charge', 'REAL'],
  ['ah_ina', 'REAL'],
  ['ah_bms', 'REAL'],
  ['wh_ina', 'REAL'],
  ['wh_bms', 'REAL'],
  ['ah_charge_ina', 'REAL'],
  ['ah_charge_bms', 'REAL'],
  ['soc_bms', 'REAL'],
  ['soc_cc_selected', 'REAL'],
  ['soc_cc_ina', 'REAL'],
  ['soc_cc_bms', 'REAL'],
  ['dod_pct', 'REAL'],
  ['load_state', 'TEXT'],
  ['phase', 'TEXT'],
  ['wirewound_count', 'INTEGER'],
  ['equivalent_resistance_ohm', 'REAL'],
  ['data_quality', 'TEXT'],
  ['error_flags', 'TEXT'],
  ['cal_version_ina', 'TEXT'],
  ['cal_version_bms', 'TEXT'],
  ['alarm_level', 'TEXT'],
  ['bms_trip', 'TEXT'],
  ['bms_trip_source', 'TEXT'],
  ['mqtt_status', 'TEXT'],
  ['can_status', 'TEXT'],
  ['ina_valid', 'INTEGER CHECK (ina_valid IN (0, 1))'],
  ['bms_valid', 'INTEGER CHECK (bms_valid IN (0, 1))'],
  ['current_fallback', 'INTEGER CHECK (current_fallback IN (0, 1))'],
  ['flags_json', 'TEXT']
];

/** Kolom baru protection_events (★ kontrak §6 + event_type). */
const EVENT_COLUMNS = [
  ['priority', 'TEXT'],
  ['state', 'TEXT'],
  ['category', 'TEXT'],
  ['cleared_ms', 'INTEGER'],
  ['ack_by', 'TEXT'],
  ['ack_ms', 'INTEGER'],
  ['latched', 'INTEGER CHECK (latched IN (0, 1))'],
  ['message', 'TEXT'],
  ['event_json', 'TEXT'],
  ['event_type', 'TEXT']
];

const INDEXES = `
CREATE INDEX IF NOT EXISTS ix_samples_session_tms
  ON telemetry_samples (session_id, t_ms) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_samples_device_seq_uptime
  ON telemetry_samples (device_id, seq, uptime_ms);
CREATE INDEX IF NOT EXISTS ix_events_event_id ON protection_events (event_id);
CREATE INDEX IF NOT EXISTS ix_sessions_started ON test_sessions (started_at);
CREATE INDEX IF NOT EXISTS ix_session_events_session_t ON session_events (session_id, t_ms);
CREATE INDEX IF NOT EXISTS ix_calibration_points_purpose_channel ON calibration_points (purpose, channel);
CREATE UNIQUE INDEX IF NOT EXISTS ux_calibration_records_active
  ON calibration_records (channel) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS ix_validation_runs_channel ON validation_runs (channel, created_at);
CREATE INDEX IF NOT EXISTS ix_imports_session ON imports (session_id);
CREATE INDEX IF NOT EXISTS ix_system_logs_ts ON system_logs (ts_ms);
CREATE INDEX IF NOT EXISTS ix_config_history_time ON configuration_history (changed_at);
`;

// Ekspresi origin baris (kolom V2, atau devices.source untuk baris lama).
const ORIGIN_EXPR = "COALESCE(s.origin, CASE d.source WHEN 'simulator' THEN 'simulated' " +
  "WHEN 'mqtt' THEN 'live' WHEN 'serial' THEN 'live' END)";
const LOCAL = (expr) => `strftime('%Y-%m-%d %H:%M:%S', (${expr}) / 1000, 'unixepoch', 'localtime')`;

function cellJoins() {
  const out = [];
  for (let i = 1; i <= 6; i++) {
    out.push(`LEFT JOIN cell_readings c${i} ON c${i}.sample_id = s.sample_id AND c${i}.cell_index = ${i}`);
  }
  return out.join('\n');
}

function cellCols() {
  const out = [];
  for (let i = 1; i <= 6; i++) out.push(`CASE WHEN s.t_ms IS NULL THEN c${i}.voltage ELSE s.cell_v${i} END AS cell_v${i}`);
  for (let i = 1; i <= 6; i++) out.push(`CASE WHEN s.t_ms IS NULL THEN c${i}.temperature ELSE s.temp_c${i} END AS temp_c${i}`);
  return out.join(',\n  ');
}

const VIEWS = `
DROP VIEW IF EXISTS v_samples;
CREATE VIEW v_samples AS
SELECT
  s.sample_id,
  ${LOCAL('s.ts_ms')} AS waktu,
  s.device_id                    AS perangkat,
  s.session_id                   AS sesi,
  s.seq,
  ROUND(s.pack_voltage, 3)       AS tegangan_v,
  ROUND(s.pack_current, 3)       AS arus_a,
  ROUND(s.pack_power, 2)         AS daya_w,
  ROUND(s.soc_pct, 1)            AS soc_pct,
  ROUND(s.cell_v_min, 4)         AS sel_min_v,
  ROUND(s.cell_v_max, 4)         AS sel_max_v,
  ROUND(s.cell_v_delta * 1000, 1) AS delta_v_mv,
  ROUND(s.temp_max, 2)           AS suhu_max_c,
  ROUND(s.temp_max - s.temp_min, 2) AS delta_t_c,
  CASE WHEN s.t_ms IS NULL THEN NULL ELSE ROUND(s.ah_session, 4) END AS ah,
  CASE WHEN s.t_ms IS NULL THEN NULL ELSE ROUND(s.wh_session, 3) END AS wh,
  s.status,
  ${ORIGIN_EXPR}                 AS asal,
  CASE WHEN s.t_ms IS NULL THEN 'v1' ELSE 'v2' END AS generasi,
  ROUND(s.current_ina_raw, 3)    AS arus_ina_mentah_a,
  ROUND(s.current_bms_raw, 3)    AS arus_bms_mentah_a,
  s.current_source               AS sumber_arus,
  s.data_quality                 AS kualitas,
  CASE WHEN s.t_ms IS NULL THEN s.ah_session END AS ah_v1_tersimpan,
  CASE WHEN s.t_ms IS NULL THEN s.wh_session END AS wh_v1_tersimpan
FROM telemetry_samples s
LEFT JOIN devices d ON d.device_id = s.device_id;

DROP VIEW IF EXISTS v_sessions;
CREATE VIEW v_sessions AS
SELECT
  t.session_id                    AS sesi,
  t.working_fluid                 AS fluida,
  t.cell_spacing_mm               AS jarak_mm,
  t.c_rate,
  t.repetition                    AS repetisi,
  CASE t.simulated WHEN 1 THEN 'simulasi' ELSE 'uji nyata' END AS jenis,
  strftime('%Y-%m-%d %H:%M', t.started_at / 1000, 'unixepoch', 'localtime') AS mulai,
  strftime('%Y-%m-%d %H:%M', t.stopped_at / 1000, 'unixepoch', 'localtime') AS selesai,
  COALESCE(t.duration_sec, (st.last_ts - st.first_ts) / 1000) AS durasi_detik,
  st.n                            AS jumlah_sampel,
  CASE WHEN t.legacy_metadata_json IS NOT NULL THEN NULL ELSE ROUND(COALESCE(t.ah, st.ah), 4) END AS ah,
  CASE WHEN t.legacy_metadata_json IS NOT NULL THEN NULL ELSE ROUND(COALESCE(t.wh, st.wh), 3) END AS wh,
  ROUND(st.temp_max, 2)           AS suhu_max_c,
  ROUND(st.dt_max, 2)             AS delta_t_max_c,
  ROUND(st.dv_max * 1000, 1)      AS delta_v_max_mv,
  (SELECT COUNT(*) FROM protection_events e WHERE e.session_id = t.session_id) AS jumlah_event,
  t.operator,
  t.notes                         AS catatan,
  t.status,
  t.origin                        AS asal,
  t.test_type                     AS jenis_uji,
  t.wirewound_count               AS jumlah_wirewound,
  t.load_profile                  AS profil_beban,
  ROUND(t.equivalent_resistance_ohm, 4) AS r_ekuivalen_ohm,
  t.current_source_primary        AS sumber_arus_utama,
  t.stop_reason                   AS alasan_berhenti,
  t.quality_status                AS kualitas,
  t.file_name                     AS nama_berkas,
  CASE WHEN t.legacy_metadata_json IS NOT NULL THEN 'v1' ELSE 'v2' END AS generasi,
  CASE WHEN t.legacy_metadata_json IS NOT NULL THEN t.ah END AS ah_v1_tersimpan,
  CASE WHEN t.legacy_metadata_json IS NOT NULL THEN t.wh END AS wh_v1_tersimpan
FROM test_sessions t
LEFT JOIN (
  SELECT session_id,
         COUNT(*)                 AS n,
         MIN(ts_ms)               AS first_ts,
         MAX(ts_ms)               AS last_ts,
         MAX(ah_session)          AS ah,
         MAX(wh_session)          AS wh,
         MAX(temp_max)            AS temp_max,
         MAX(temp_max - temp_min) AS dt_max,
         MAX(cell_v_delta)        AS dv_max
  FROM telemetry_samples
  WHERE session_id IS NOT NULL
  GROUP BY session_id
) st ON st.session_id = t.session_id;

DROP VIEW IF EXISTS v_events;
CREATE VIEW v_events AS
SELECT
  e.event_pk,
  e.event_id,
  e.session_id AS sesi,
  e.type       AS jenis,
  e.parameter,
  e.target,
  e.actual     AS nilai,
  e.threshold  AS batas,
  e.unit       AS satuan,
  strftime('%Y-%m-%d %H:%M:%S', e.started_at / 1000, 'unixepoch', 'localtime') AS mulai,
  strftime('%Y-%m-%d %H:%M:%S', e.ended_at / 1000, 'unixepoch', 'localtime')   AS selesai,
  CASE e.acknowledged WHEN 1 THEN 'ya' ELSE 'belum' END AS diketahui,
  e.note       AS catatan,
  COALESCE(e.event_type, e.type) AS tipe,
  e.priority   AS prioritas,
  e.category   AS kategori,
  e.state      AS status,
  e.message    AS pesan,
  e.detected_by AS sumber,
  e.ack_by     AS diketahui_oleh,
  strftime('%Y-%m-%d %H:%M:%S', e.ack_ms / 1000, 'unixepoch', 'localtime') AS waktu_diketahui,
  CASE WHEN e.event_json IS NULL THEN 'v1' ELSE 'v2' END AS generasi
FROM protection_events e;

DROP VIEW IF EXISTS v_samples_v2;
CREATE VIEW v_samples_v2 AS
SELECT
  s.sample_id,
  strftime('%Y-%m-%d %H:%M:%f', COALESCE(s.t_ms, s.ts_ms) / 1000.0, 'unixepoch', 'localtime') AS waktu_sampel,
  COALESCE(s.t_ms, s.ts_ms) AS t_ms,
  s.ts_ms                    AS diterima_ms,
  CASE WHEN s.t_ms IS NULL THEN 'server' ELSE s.time_basis END AS basis_waktu,
  s.session_id               AS sesi,
  s.sample_index             AS indeks,
  ${ORIGIN_EXPR}             AS asal,
  s.device_id                AS perangkat,
  s.seq,
  s.uptime_ms,
  ${cellCols()},
  s.pack_voltage_ina,
  s.pack_voltage_bms,
  s.pack_voltage_selected,
  s.shunt_voltage_mv,
  CASE WHEN s.t_ms IS NULL THEN s.pack_current ELSE s.current_ina_raw END AS current_ina_raw,
  s.current_ina_cal,
  s.current_bms_raw,
  s.current_bms_cal,
  s.current_reference,
  s.current_selected,
  s.current_source,
  s.current_fallback,
  s.current_theoretical,
  s.current_difference,
  s.deviation_theoretical,
  s.actual_c_rate,
  s.power_w,
  s.power_theoretical_w,
  s.power_ina_reported_w,
  s.ah_discharge,
  s.wh_discharge,
  s.ah_charge,
  s.wh_charge,
  s.ah_ina,
  s.ah_bms,
  s.wh_ina,
  s.wh_bms,
  s.soc_bms,
  s.soc_cc_selected,
  s.dod_pct,
  s.load_state,
  s.phase,
  s.wirewound_count,
  s.equivalent_resistance_ohm,
  s.alarm_level,
  s.bms_trip,
  s.data_quality,
  CASE WHEN s.t_ms IS NULL THEN 'legacy_energy_not_integrated' ELSE s.error_flags END AS error_flags,
  CASE WHEN s.t_ms IS NULL THEN 'v1' ELSE 'v2' END AS generasi
FROM telemetry_samples s
LEFT JOIN devices d ON d.device_id = s.device_id
${cellJoins()};

DROP VIEW IF EXISTS v_session_events;
CREATE VIEW v_session_events AS
SELECT
  e.id,
  e.session_id AS sesi,
  ${LOCAL('e.t_ms')} AS waktu,
  e.t_ms,
  e.kind       AS jenis,
  e.message    AS pesan,
  e.data_json  AS data,
  e.created_by AS oleh
FROM session_events e;

DROP VIEW IF EXISTS v_calibration_active;
CREATE VIEW v_calibration_active AS
SELECT
  r.channel    AS kanal,
  r.version    AS versi,
  r.method     AS metode,
  r.gain,
  r.offset,
  r.n_points   AS jumlah_titik,
  r.r2,
  ${LOCAL('r.approved_at')} AS disetujui,
  r.approved_by AS disetujui_oleh,
  r.note       AS catatan
FROM calibration_records r
WHERE r.status = 'active';
`;

// -----------------------------------------------------------------------------

function columnsOf(db, table) {
  return db.prepare('SELECT name, "notnull", dflt_value FROM pragma_table_info(?)').all(table);
}

function addColumnsIfMissing(db, table, columns) {
  const existing = new Set(columnsOf(db, table).map((c) => c.name));
  const added = [];
  for (const [name, type] of columns) {
    if (existing.has(name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    added.push(name);
  }
  return added;
}

/**
 * Lepas NOT NULL + DEFAULT pada telemetry_samples.bms_tripped dan .valid.
 * Prosedur resmi SQLite (lang_altertable.html §7, "simpler procedure"):
 * di dalam transaksi pemanggil, writable_schema=ON, UPDATE sqlite_schema,
 * schema_version + 1, writable_schema=OFF. Baris data tidak disentuh.
 */
function relaxLegacySampleFlags(db) {
  const cols = columnsOf(db, 'telemetry_samples').filter((c) => c.name === 'bms_tripped' || c.name === 'valid');
  if (cols.length !== 2) throw new Error('telemetry_samples tidak memiliki kolom bms_tripped/valid (bukan skema BTMS v2)');
  if (cols.every((c) => c.notnull === 0 && c.dflt_value == null)) return false; // sudah dilonggarkan

  const original = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'telemetry_samples'").pluck().get();
  const rules = [
    [/(^|[\s,(])bms_tripped(\s+)INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0\s+CHECK\s*\(\s*bms_tripped\s+IN\s*\(\s*0\s*,\s*1\s*\)\s*\)/g,
      '$1bms_tripped$2INTEGER CHECK (bms_tripped IN (0, 1))'],
    [/(^|[\s,(])valid(\s+)INTEGER\s+NOT\s+NULL\s+DEFAULT\s+1\s+CHECK\s*\(\s*valid\s+IN\s*\(\s*0\s*,\s*1\s*\)\s*\)/g,
      '$1valid$2INTEGER CHECK (valid IN (0, 1))']
  ];
  let sql = original;
  for (const [re, replacement] of rules) {
    const hits = sql.match(re);
    if (!hits || hits.length !== 1) {
      throw new Error('definisi kolom bms_tripped/valid tidak dikenali; skema telemetry_samples tidak diubah');
    }
    sql = sql.replace(re, replacement);
  }

  // Uji definisi baru pada database kosong: kolom (nama, tipe, urutan, PK) harus sama,
  // hanya NOT NULL/DEFAULT kedua kolom yang berubah.
  const probe = new Database(':memory:');
  try {
    probe.exec('CREATE TABLE devices (device_id TEXT PRIMARY KEY); CREATE TABLE test_sessions (session_id TEXT PRIMARY KEY);');
    probe.exec(sql);
    const before = db.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)').all('telemetry_samples');
    const after = probe.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)').all('telemetry_samples');
    if (before.length !== after.length) throw new Error('jumlah kolom berubah pada uji definisi');
    before.forEach((b, i) => {
      const a = after[i];
      const relaxed = b.name === 'bms_tripped' || b.name === 'valid';
      const same = a.name === b.name && a.type === b.type && a.pk === b.pk &&
        (relaxed ? a.notnull === 0 && a.dflt_value == null : a.notnull === b.notnull && a.dflt_value === b.dflt_value);
      if (!same) throw new Error(`uji definisi gagal pada kolom ${b.name}`);
    });
  } finally {
    probe.close();
  }

  const schemaVersion = db.pragma('schema_version', { simple: true });
  db.unsafeMode(true);
  try {
    db.pragma('writable_schema = ON');
    db.prepare("UPDATE sqlite_schema SET sql = ? WHERE type = 'table' AND name = 'telemetry_samples'").run(sql);
    db.pragma(`schema_version = ${schemaVersion + 1}`);
  } finally {
    db.pragma('writable_schema = OFF');
    db.unsafeMode(false);
  }
  const check = columnsOf(db, 'telemetry_samples').filter((c) => c.name === 'bms_tripped' || c.name === 'valid');
  if (!check.every((c) => c.notnull === 0 && c.dflt_value == null)) {
    throw new Error('pelonggaran NOT NULL bms_tripped/valid tidak terbaca setelah perubahan skema');
  }
  return true;
}

const LEGACY_SESSION_FILL = `
UPDATE test_sessions SET
  status = CASE WHEN stopped_at IS NULL THEN 'interrupted' ELSE 'completed' END,
  origin = CASE WHEN simulated = 1 THEN 'simulated' ELSE 'live' END,
  legacy_metadata_json = json_object(
    'generation', 'v1',
    'migratedAtMs', @now,
    'metadata', json_object(
      'cRate', c_rate,
      'currentSetpointA', current_setpoint_a,
      'targetDurationMin', target_duration_min,
      'cellSpacingMm', cell_spacing_mm,
      'workingFluid', working_fluid,
      'repetition', repetition,
      'operator', operator,
      'notes', notes
    ),
    'results', json_object(
      'durationSec', duration_sec,
      'samplesReceived', samples_received,
      'lossPct', loss_pct,
      'ah', ah,
      'wh', wh,
      'tempMax', temp_max,
      'tempRise', temp_rise,
      'cellDeltaVMax', cell_delta_v_max,
      'eventCount', event_count
    ),
    'flags', json_array('legacy_energy_not_integrated', 'legacy_c_rate_not_wirewound_count')
  )
WHERE status IS NULL
`;

function maxSessionNumber(db) {
  let max = 0;
  for (const id of db.prepare('SELECT session_id FROM test_sessions').pluck().iterate()) {
    const m = /^[A-Za-z_-]*(\d+)$/.exec(String(id));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

function maxEventNumber(db) {
  let max = 0;
  for (const id of db.prepare("SELECT DISTINCT event_id FROM protection_events WHERE event_id GLOB 'EV-*'").pluck().iterate()) {
    const m = /^EV-.+-(\d{6,})$/.exec(String(id));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

function upsertMetaMax(db, key, value) {
  db.prepare(`
    INSERT INTO app_meta (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = CAST(MAX(CAST(app_meta.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)
  `).run(key, String(value));
}

/**
 * @param {import('better-sqlite3').Database} db  koneksi di dalam transaksi
 * @param {{ now:number, appVersion:string|null, fresh:boolean, fromVersion:number }} ctx
 * @returns {object} catatan migrasi (disimpan di schema_migrations.notes)
 */
function up(db, ctx) {
  const now = ctx.now;
  db.exec(NEW_TABLES);
  const relaxed = relaxLegacySampleFlags(db);
  const added = {
    test_sessions: addColumnsIfMissing(db, 'test_sessions', SESSION_COLUMNS),
    telemetry_samples: addColumnsIfMissing(db, 'telemetry_samples', SAMPLE_COLUMNS),
    protection_events: addColumnsIfMissing(db, 'protection_events', EVENT_COLUMNS)
  };
  db.exec(INDEXES);
  db.exec(VIEWS);

  const legacySessions = db.prepare(LEGACY_SESSION_FILL).run({ now }).changes;

  upsertMetaMax(db, 'last_session_number', maxSessionNumber(db));
  upsertMetaMax(db, 'last_event_number', maxEventNumber(db));
  const meta = db.prepare('INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)');
  meta.run('app_id', 'btms-lhp');
  if (ctx.fresh) {
    meta.run('created_by_version', ctx.appVersion || 'unknown');
  } else {
    meta.run('created_by_version', 'legacy (sebelum V2)');
    meta.run('migrated_from_user_version', String(ctx.fromVersion));
    meta.run('migrated_to_v3_by_version', ctx.appVersion || 'unknown');
  }

  return {
    relaxedLegacyFlags: relaxed,
    addedColumns: {
      test_sessions: added.test_sessions.length,
      telemetry_samples: added.telemetry_samples.length,
      protection_events: added.protection_events.length
    },
    legacySessionsLabelled: legacySessions
  };
}

module.exports = {
  version: 3,
  name: 'v3_wirewound',
  description: 'Skema v3: kolom lebar sampel V2, sesi wirewound, kalibrasi, impor, log, app_meta.',
  up,
  // Diekspor untuk uji & dokumentasi (jangan dipakai sebagai sumber pemetaan runtime).
  SESSION_COLUMNS,
  SAMPLE_COLUMNS,
  EVENT_COLUMNS
};
