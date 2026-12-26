-- Tambahan non-destruktif pada skema akuisisi v2 maupun basis v3.
CREATE TABLE IF NOT EXISTS research_samples (
  sample_id INTEGER PRIMARY KEY REFERENCES telemetry_samples(sample_id),
  measured_ms INTEGER NOT NULL,
  processing_version TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json))
);
CREATE TABLE IF NOT EXISTS research_sessions (
  session_id TEXT PRIMARY KEY REFERENCES test_sessions(session_id),
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
  file_name TEXT,
  owner_pid INTEGER,
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('ACTIVE','STOPPED','INTERRUPTED'))
);
CREATE INDEX IF NOT EXISTS ix_research_time ON research_samples(measured_ms);
CREATE INDEX IF NOT EXISTS ix_research_identity ON telemetry_samples(device_id, seq, uptime_ms, ts_ms);
CREATE INDEX IF NOT EXISTS ix_session_time ON telemetry_samples(session_id, ts_ms);
CREATE VIEW IF NOT EXISTS v_research AS
SELECT s.sample_id, s.session_id, s.device_id, s.seq, s.uptime_ms, s.ts_ms,
 strftime('%Y-%m-%dT%H:%M:%fZ', s.ts_ms/1000.0, 'unixepoch') AS received_utc,
 strftime('%Y-%m-%dT%H:%M:%f+07:00', s.ts_ms/1000.0, 'unixepoch','+7 hours') AS received_wib,
 r.measured_ms, r.processing_version,
 json_extract(r.snapshot_json,'$.pack.voltageIna') AS ina_voltage_v,
 json_extract(r.snapshot_json,'$.pack.cellSumBms') AS bms_voltage_v,
 json_extract(r.snapshot_json,'$.pack.shuntVoltageMv') AS shunt_mv,
 json_extract(r.snapshot_json,'$.current.raw') AS ina_raw_a,
 json_extract(r.snapshot_json,'$.current.compensated') AS ina_est_a,
 json_extract(r.snapshot_json,'$.current.signedBms') AS jk_signed_a,
 json_extract(r.snapshot_json,'$.current.bms') AS jk_normalized_a,
 json_extract(r.snapshot_json,'$.current.method') AS current_method,
 json_extract(r.snapshot_json,'$.current.calibration.version') AS calibration_version,
 json_extract(r.snapshot_json,'$.current.cRate') AS c_rate,
 json_extract(r.snapshot_json,'$.quality') AS quality,
 json_extract(r.snapshot_json,'$.status.state') AS protection,
 json_extract(r.snapshot_json,'$.status.tripSource') AS trip_source,
 s.ah_session, s.wh_session, s.alarm_bits, r.snapshot_json
FROM telemetry_samples s LEFT JOIN research_samples r USING(sample_id);
