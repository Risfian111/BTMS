-- =============================================================================
-- BTMS-LHP · Skema dasar SQLite (versi 2)
--
-- Tabel dan kolom tambahan versi 4 dan 5 ada di migrations/. Database baru
-- menjalankan berkas ini lebih dulu, lalu migrasi yang sama dengan database
-- lama, sehingga hasil akhirnya identik. Lihat docs/DATABASE_SCHEMA.md.
--
-- Prinsip:
--   * Satu tabel per entitas: perangkat, sesi uji, sampel, sel, event proteksi.
--   * Nilai ukur disimpan sebagai kolom angka (bukan JSON) sehingga bisa
--     langsung di-query, di-rata-rata, dan dibuka di DB Browser for SQLite.
--   * Waktu disimpan sebagai epoch milidetik (INTEGER, UTC). View di bagian
--     bawah menampilkan versi yang mudah dibaca (waktu lokal).
--   * Frame mentah dari alat disimpan terpisah (raw_frames) sebagai jejak audit.
--
-- Satuan: tegangan V, arus A, daya W, suhu °C, muatan Ah, energi Wh.
-- =============================================================================

PRAGMA foreign_keys = ON;

-- -----------------------------------------------------------------------------
-- Perangkat sumber data (ESP32, simulator, serial)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS devices (
  device_id   TEXT    PRIMARY KEY,
  source      TEXT    NOT NULL DEFAULT 'unknown'
                      CHECK (source IN ('mqtt', 'serial', 'simulator', 'unknown')),
  first_seen  INTEGER NOT NULL,            -- epoch ms
  last_seen   INTEGER NOT NULL             -- epoch ms
);

-- -----------------------------------------------------------------------------
-- Sesi uji (satu kombinasi C-rate × jarak sel × fluida × repetisi)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS test_sessions (
  session_id           TEXT    PRIMARY KEY,               -- S01, S02, ...
  started_at           INTEGER NOT NULL,                  -- epoch ms
  stopped_at           INTEGER,                           -- NULL = masih berjalan
  simulated            INTEGER NOT NULL DEFAULT 0 CHECK (simulated IN (0, 1)),

  -- Konfigurasi uji
  c_rate               TEXT,                              -- '0.4C'
  current_setpoint_a   REAL,
  target_duration_min  REAL,
  cell_spacing_mm      REAL,
  working_fluid        TEXT,                              -- 'Metanol' / 'Aseton'
  repetition           INTEGER,
  operator             TEXT,
  notes                TEXT,

  -- Hasil (diisi saat sesi berhenti)
  duration_sec         INTEGER,
  samples_received     INTEGER,
  loss_pct             REAL,
  ah                   REAL,
  wh                   REAL,
  temp_max             REAL,
  temp_rise            REAL,
  cell_delta_v_max     REAL,
  event_count          INTEGER,
  summary_json         TEXT                               -- ringkasan lengkap (arsip)
);

CREATE INDEX IF NOT EXISTS ix_sessions_config
  ON test_sessions (working_fluid, cell_spacing_mm, c_rate, repetition);

-- -----------------------------------------------------------------------------
-- Sampel telemetri (1 baris per frame, ±1 Hz)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_samples (
  sample_id        INTEGER PRIMARY KEY,
  ts_ms            INTEGER NOT NULL,                      -- waktu terima server
  device_id        TEXT    NOT NULL REFERENCES devices (device_id),
  session_id       TEXT    REFERENCES test_sessions (session_id),
  seq              INTEGER,                               -- nomor urut dari alat
  uptime_ms        INTEGER,                               -- millis() alat

  -- Pack
  pack_voltage     REAL,
  pack_current     REAL,                                  -- lihat current_method: terisi = kanal utama, discharge positif;
                                                          -- kosong = baris lama, arus INA226 mentah dengan tanda asli
  pack_power       REAL,
  current_spread   REAL,
  soc_pct          REAL,                                  -- indikatif
  ah_session       REAL,
  wh_session       REAL,

  -- Ringkasan sel
  cell_v_min       REAL,
  cell_v_min_idx   INTEGER,
  cell_v_max       REAL,
  cell_v_max_idx   INTEGER,
  cell_v_delta     REAL,

  -- Ringkasan suhu
  temp_min         REAL,
  temp_min_idx     INTEGER,
  temp_max         REAL,
  temp_max_idx     INTEGER,
  temp_avg         REAL,

  -- Status proteksi saat sampel diterima
  status           TEXT    CHECK (status IN ('NORMAL', 'WARNING', 'ALARM', 'BMS_TRIP')),
  bms_tripped      INTEGER NOT NULL DEFAULT 0 CHECK (bms_tripped IN (0, 1)),
  alarm_bits       INTEGER,
  valid            INTEGER NOT NULL DEFAULT 1 CHECK (valid IN (0, 1))
);

CREATE INDEX IF NOT EXISTS ix_samples_ts         ON telemetry_samples (ts_ms);
CREATE INDEX IF NOT EXISTS ix_samples_device_ts  ON telemetry_samples (device_id, ts_ms);
CREATE INDEX IF NOT EXISTS ix_samples_session_ts ON telemetry_samples (session_id, ts_ms)
  WHERE session_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- Pembacaan per sel (6 baris per sampel untuk pack 6S)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cell_readings (
  sample_id          INTEGER NOT NULL REFERENCES telemetry_samples (sample_id) ON DELETE CASCADE,
  cell_index         INTEGER NOT NULL CHECK (cell_index BETWEEN 1 AND 32),
  voltage            REAL,
  voltage_valid      INTEGER CHECK (voltage_valid IN (0, 1)),
  temperature        REAL,
  temperature_valid  INTEGER CHECK (temperature_valid IN (0, 1)),
  bms_voltage        REAL,
  PRIMARY KEY (sample_id, cell_index)
) WITHOUT ROWID;

-- -----------------------------------------------------------------------------
-- Frame mentah dari alat (jejak audit; boleh dikosongkan tanpa merusak data)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS raw_frames (
  sample_id  INTEGER PRIMARY KEY REFERENCES telemetry_samples (sample_id) ON DELETE CASCADE,
  payload    TEXT NOT NULL
);

-- -----------------------------------------------------------------------------
-- Event proteksi (ALARM per parameter dan BMS TRIP)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS protection_events (
  event_pk         INTEGER PRIMARY KEY,
  event_id         TEXT    NOT NULL,                      -- EV_0001, berulang tiap sesi; unik bersama started_at
  session_id       TEXT    REFERENCES test_sessions (session_id),
  device_id        TEXT,
  type             TEXT    NOT NULL CHECK (type IN ('ALARM', 'BMS_TRIP')), -- jenis rinci di event_type
  parameter        TEXT    NOT NULL,                      -- ov / uv / oc / ot / trip / ntc1 ... / can_offline ...
  detected_by      TEXT,                                  -- arduino / jkbms / inferred
  target           TEXT,                                  -- sel3 / sensor4 / pack
  actual           REAL,
  threshold        REAL,
  unit             TEXT,
  current_flowing  INTEGER CHECK (current_flowing IN (0, 1)),
  started_at       INTEGER NOT NULL,                      -- epoch ms
  ended_at         INTEGER,                               -- NULL = masih aktif
  acknowledged     INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  note             TEXT,
  UNIQUE (event_id, started_at)
);

CREATE INDEX IF NOT EXISTS ix_events_session ON protection_events (session_id);
CREATE INDEX IF NOT EXISTS ix_events_time    ON protection_events (started_at);

-- =============================================================================
-- VIEW siap baca (untuk DB Browser / ekspor Excel). Waktu dalam zona lokal.
-- =============================================================================

DROP VIEW IF EXISTS v_samples;
CREATE VIEW v_samples AS
SELECT
  s.sample_id,
  strftime('%Y-%m-%d %H:%M:%S', s.ts_ms / 1000, 'unixepoch', 'localtime') AS waktu,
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
  ROUND(s.ah_session, 4)         AS ah,
  ROUND(s.wh_session, 3)         AS wh,
  s.status
FROM telemetry_samples s;

-- Satu baris per sampel dengan kolom per sel (pack 6S).
DROP VIEW IF EXISTS v_cells_wide;
CREATE VIEW v_cells_wide AS
SELECT
  s.sample_id,
  strftime('%Y-%m-%d %H:%M:%S', s.ts_ms / 1000, 'unixepoch', 'localtime') AS waktu,
  s.session_id AS sesi,
  MAX(CASE c.cell_index WHEN 1 THEN c.voltage END) AS sel1_v,
  MAX(CASE c.cell_index WHEN 2 THEN c.voltage END) AS sel2_v,
  MAX(CASE c.cell_index WHEN 3 THEN c.voltage END) AS sel3_v,
  MAX(CASE c.cell_index WHEN 4 THEN c.voltage END) AS sel4_v,
  MAX(CASE c.cell_index WHEN 5 THEN c.voltage END) AS sel5_v,
  MAX(CASE c.cell_index WHEN 6 THEN c.voltage END) AS sel6_v,
  MAX(CASE c.cell_index WHEN 1 THEN c.temperature END) AS sel1_c,
  MAX(CASE c.cell_index WHEN 2 THEN c.temperature END) AS sel2_c,
  MAX(CASE c.cell_index WHEN 3 THEN c.temperature END) AS sel3_c,
  MAX(CASE c.cell_index WHEN 4 THEN c.temperature END) AS sel4_c,
  MAX(CASE c.cell_index WHEN 5 THEN c.temperature END) AS sel5_c,
  MAX(CASE c.cell_index WHEN 6 THEN c.temperature END) AS sel6_c
FROM telemetry_samples s
JOIN cell_readings c ON c.sample_id = s.sample_id
GROUP BY s.sample_id;

-- Rekap per sesi uji (konfigurasi + statistik dari sampel).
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
  ROUND(COALESCE(t.ah, st.ah), 4) AS ah,
  ROUND(COALESCE(t.wh, st.wh), 3) AS wh,
  ROUND(st.temp_max, 2)           AS suhu_max_c,
  ROUND(st.dt_max, 2)             AS delta_t_max_c,
  ROUND(st.dv_max * 1000, 1)      AS delta_v_max_mv,
  (SELECT COUNT(*) FROM protection_events e WHERE e.session_id = t.session_id) AS jumlah_event,
  t.operator,
  t.notes                         AS catatan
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
  e.note       AS catatan
FROM protection_events e;
