-- =============================================================================
-- Migrasi 005: kolom pengukuran INA226 mentah, INA226 EST, dan JK BMS.
--
-- Hanya menambah tabel, indeks, dan view. Kolom tambahan pada tabel lama
-- dibuat oleh 005_measurements.js. Tidak ada baris lama yang diubah.
--
-- Konvensi tanda:
--   *_signed_a     tanda asli sensor, sesuai pemasangan
--   *_norm_a       konvensi sistem: discharge positif, charge negatif
-- telemetry_samples.pack_current mengikuti konvensi sistem bila
-- telemetry_samples.current_method terisi. Bila kosong, baris berasal dari
-- versi lama: arus INA226 mentah dengan tanda asli dari perangkat.
-- =============================================================================

-- Setiap kombinasi model kompensasi yang pernah dipakai, supaya nilai EST di
-- masa lalu dapat dihitung ulang.
CREATE TABLE IF NOT EXISTS calibration_profiles (
  calibration_id  INTEGER PRIMARY KEY,
  mode            TEXT,                 -- RAW / PREVIEW / COMPENSATED
  version         TEXT,                 -- mis. R100-REV4
  source          TEXT,                 -- FIRMWARE / SHUNT_MV / RAW_A / DISABLED / UNKNOWN
  status          TEXT,                 -- UNVERIFIED / VERIFIED / OUT_OF_CALIBRATION_RANGE / INVALID / STALE / UNKNOWN
  gain            REAL,
  offset_a        REAL,                 -- INA_ZERO_A
  verified        INTEGER,
  device_mode     TEXT,                 -- calibration_mode yang dilaporkan perangkat
  first_used_ms   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_calibration_profile ON calibration_profiles (
  IFNULL(mode,''), IFNULL(version,''), IFNULL(source,''), IFNULL(status,''),
  IFNULL(gain,''), IFNULL(offset_a,''), IFNULL(verified,''), IFNULL(device_mode,'')
);

-- Satu baris per sampel. NULL berarti tidak tersedia atau tidak valid, bukan nol.
CREATE TABLE IF NOT EXISTS measurement_samples (
  sample_id            INTEGER PRIMARY KEY REFERENCES telemetry_samples(sample_id) ON DELETE CASCADE,

  -- Waktu dan identitas
  measured_ms          INTEGER,         -- perkiraan waktu pengukuran dari uptime perangkat (epoch ms UTC)
  latency_ms           INTEGER,         -- waktu terima dikurangi waktu pengukuran
  boot_id              INTEGER,         -- naik setiap perangkat menyala ulang
  payload_schema       INTEGER,         -- schema_version payload, 1 = format REV7
  source_protocol      TEXT,
  firmware_version     TEXT,
  processing_version   TEXT,

  -- Tegangan pack
  ina_voltage_v        REAL,
  bms_voltage_v        REAL,            -- jumlah enam sel JK BMS
  delta_pack_v         REAL,            -- |V INA226 - V JK BMS|
  voltage_source       TEXT,            -- ina_pack / cell_sum
  ina_pack_valid       INTEGER,

  -- Arus
  shunt_mv             REAL,            -- tegangan shunt mentah
  ina_raw_signed_a     REAL,
  ina_raw_source       TEXT,            -- EXPLICIT / PACK_CURRENT / SHUNT_MV / UNKNOWN
  ina_est_signed_a     REAL,
  bms_signed_a         REAL,
  ina_raw_norm_a       REAL,
  ina_est_norm_a       REAL,
  ina_norm_a           REAL,            -- kanal INA226 yang menjadi nilai utama
  bms_norm_a           REAL,
  magnitude_a          REAL,
  direction            TEXT,            -- DISCHARGING / CHARGING / IDLE / UNKNOWN
  sign_known           INTEGER,
  ina_polarity         INTEGER,         -- +1 bila sensor membaca positif saat discharge, -1 bila negatif
  bms_polarity         INTEGER,
  polarity_source      TEXT,            -- CONFIG / PAYLOAD
  polarity_mismatch    INTEGER,         -- arah INA226 dan JK BMS berlawanan
  can_out_of_range     INTEGER,         -- arus mentah melampaui int16 CAN 0x103
  difference_a         REAL,            -- ||I EST| - |I JK||
  deviation_pct        REAL,            -- terhadap |I JK|, kosong bila arus terlalu kecil
  c_rate               REAL,
  calibration_id       INTEGER REFERENCES calibration_profiles(calibration_id),

  -- Daya
  ina_raw_power_w      REAL,
  ina_est_power_w      REAL,
  bms_power_w          REAL,

  -- Akumulasi sesi per kanal
  ah_raw REAL, ah_est REAL, ah_bms REAL,
  wh_raw REAL, wh_est REAL, wh_bms REAL,
  ah_charge REAL, wh_charge REAL, ah_net REAL, wh_net REAL,
  integrated_s         REAL,
  missing_s            REAL,
  missing_voltage_s    REAL,
  coverage_pct         REAL,
  gap_count            INTEGER,
  rejected_samples     INTEGER,
  integration_complete INTEGER,

  -- Validitas
  bms_online           INTEGER,
  valid_ina_current    INTEGER,
  valid_est_current    INTEGER,
  valid_bms_current    INTEGER,
  valid_shunt          INTEGER,
  valid_pack_voltage   INTEGER,
  valid_alarm          INTEGER,
  valid_temp_mask      INTEGER,         -- bit 0 = TT01
  valid_cell_mask      INTEGER,         -- bit 0 = VT01

  -- Sel dan suhu
  cell_avg_v           REAL,
  cell_std_v           REAL,
  temp_delta_c         REAL,
  alarm_max_c          REAL,            -- pembacaan terpanas tanpa filter, dipakai alarm
  alarm_sensor         INTEGER,

  -- Beban wirewound (teoritis, tidak pernah mengganti pengukuran)
  wirewound_count      INTEGER,
  resistance_ohm       REAL,
  load_voltage_v       REAL,
  load_voltage_basis   TEXT,            -- MEASURED / ESTIMATED_PACK / ESTIMATED_NOMINAL
  theoretical_a        REAL,
  theoretical_w        REAL,
  theoretical_c_rate   REAL,
  per_resistor_w       REAL,
  rating_pct           REAL,
  estimated_min        REAL,
  load_status          TEXT,
  load_warnings        TEXT,

  -- Mutu, proteksi, dan komunikasi
  quality              TEXT,            -- GOOD / DEGRADED / BAD
  warnings             TEXT,            -- kode dipisahkan tanda |
  protection_state     TEXT,
  trip_source          TEXT,            -- jkbms / inferred
  comm_state           TEXT,
  can_connected        INTEGER,
  can_bus_off          INTEGER,
  seq_gap              INTEGER,
  lost_frames          INTEGER,         -- penghitung sejak server menyala
  duplicate_frames     INTEGER,
  invalid_frames       INTEGER
);

-- Payload yang diterima broker tetapi tidak dipakai, beserta alasannya.
CREATE TABLE IF NOT EXISTS ingest_rejects (
  reject_id   INTEGER PRIMARY KEY,
  ts_ms       INTEGER NOT NULL,
  device_id   TEXT,
  session_id  TEXT,
  seq         INTEGER,
  uptime_ms   INTEGER,
  code        TEXT NOT NULL,
  detail      TEXT,
  payload     TEXT
);
CREATE INDEX IF NOT EXISTS ix_rejects_session ON ingest_rejects(session_id, ts_ms);

-- -----------------------------------------------------------------------------
-- View siap baca. Waktu WIB (UTC+7), tidak bergantung zona waktu komputer.
-- -----------------------------------------------------------------------------
DROP VIEW IF EXISTS v_research;

DROP VIEW IF EXISTS v_samples;
CREATE VIEW v_samples AS
SELECT
  s.sample_id,
  strftime('%Y-%m-%d %H:%M:%S', s.ts_ms / 1000, 'unixepoch', '+7 hours') AS waktu,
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
  s.status,
  COALESCE(s.current_method, 'LAMA: INA226 mentah, tanda asli') AS metode_arus
FROM telemetry_samples s;

DROP VIEW IF EXISTS v_cells_wide;
CREATE VIEW v_cells_wide AS
SELECT
  s.sample_id,
  strftime('%Y-%m-%d %H:%M:%S', s.ts_ms / 1000, 'unixepoch', '+7 hours') AS waktu,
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

-- Tegangan, arus tiga kanal, daya, dan statusnya per sampel.
DROP VIEW IF EXISTS v_measurements;
CREATE VIEW v_measurements AS
SELECT
  s.sample_id, s.session_id, s.device_id, s.seq, s.uptime_ms,
  strftime('%Y-%m-%dT%H:%M:%fZ', s.ts_ms / 1000.0, 'unixepoch')                AS received_utc,
  strftime('%Y-%m-%dT%H:%M:%f+07:00', s.ts_ms / 1000.0, 'unixepoch', '+7 hours') AS received_wib,
  strftime('%Y-%m-%dT%H:%M:%fZ', m.measured_ms / 1000.0, 'unixepoch')          AS measured_utc,
  m.latency_ms, m.firmware_version, m.processing_version,
  m.ina_voltage_v, m.bms_voltage_v, m.delta_pack_v,
  m.shunt_mv, m.ina_raw_signed_a, m.ina_est_signed_a, m.bms_signed_a,
  m.ina_raw_norm_a, m.ina_est_norm_a, m.bms_norm_a,
  s.current_method, s.pack_current AS selected_norm_a, m.direction, m.polarity_mismatch,
  m.difference_a, m.deviation_pct, m.c_rate,
  k.mode AS calibration_mode, k.version AS calibration_version, k.status AS calibration_status,
  k.gain AS calibration_gain, k.offset_a AS calibration_offset_a,
  m.ina_raw_power_w, m.ina_est_power_w, m.bms_power_w,
  m.ah_raw, m.ah_est, m.ah_bms, m.wh_raw, m.wh_est, m.wh_bms,
  m.valid_temp_mask, m.valid_cell_mask, m.quality, m.warnings, m.protection_state, m.trip_source, m.comm_state
FROM telemetry_samples s
JOIN measurement_samples m ON m.sample_id = s.sample_id
LEFT JOIN calibration_profiles k ON k.calibration_id = m.calibration_id;

DROP VIEW IF EXISTS v_sessions;
CREATE VIEW v_sessions AS
SELECT
  t.session_id                    AS sesi,
  json_extract(r.metadata_json, '$.wirewoundCount') AS jumlah_wirewound,
  json_extract(r.metadata_json, '$.equivalentOhm')  AS resistansi_ohm,
  t.working_fluid                 AS fluida,
  t.cell_spacing_mm               AS jarak_mm,
  t.c_rate,
  t.repetition                    AS repetisi,
  CASE t.simulated WHEN 1 THEN 'simulasi' ELSE 'uji nyata' END AS jenis,
  strftime('%Y-%m-%d %H:%M', t.started_at / 1000, 'unixepoch', '+7 hours') AS mulai,
  strftime('%Y-%m-%d %H:%M', t.stopped_at / 1000, 'unixepoch', '+7 hours') AS selesai,
  COALESCE(t.duration_sec, (st.last_ts - st.first_ts) / 1000) AS durasi_detik,
  st.n                            AS jumlah_sampel,
  ROUND(COALESCE(t.ah, st.ah), 4) AS ah,
  ROUND(COALESCE(t.wh, st.wh), 3) AS wh,
  ROUND(st.temp_max, 2)           AS suhu_max_c,
  ROUND(st.dt_max, 2)             AS delta_t_max_c,
  ROUND(st.dv_max * 1000, 1)      AS delta_v_max_mv,
  (SELECT COUNT(*) FROM protection_events e WHERE e.session_id = t.session_id) AS jumlah_event,
  COALESCE(r.lifecycle, 'ARSIP')  AS status_sesi,
  t.operator,
  t.notes                         AS catatan
FROM test_sessions t
LEFT JOIN research_sessions r ON r.session_id = t.session_id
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
  COALESCE(e.event_type, e.type) AS jenis,
  e.category   AS kategori,
  e.severity   AS tingkat,
  e.parameter,
  e.target,
  e.actual     AS nilai,
  e.threshold  AS batas,
  e.unit       AS satuan,
  strftime('%Y-%m-%d %H:%M:%S', e.started_at / 1000, 'unixepoch', '+7 hours') AS mulai,
  strftime('%Y-%m-%d %H:%M:%S', e.ended_at / 1000, 'unixepoch', '+7 hours')   AS selesai,
  ROUND((e.ended_at - e.started_at) / 1000.0, 1) AS durasi_s,
  CASE e.acknowledged WHEN 1 THEN 'ya' ELSE 'belum' END AS diketahui,
  e.uncertain  AS meragukan,
  e.note       AS catatan,
  e.end_note   AS catatan_akhir
FROM protection_events e;
