-- Migrasi 004: metadata lengkap dan status siklus hidup setiap sesi uji.
-- Hanya menambah. Tabel dan baris lama tidak diubah.
CREATE TABLE IF NOT EXISTS research_sessions (
  session_id TEXT PRIMARY KEY REFERENCES test_sessions(session_id),
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
  file_name TEXT,
  owner_pid INTEGER,                    -- proses server yang membuka sesi
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('ACTIVE','STOPPED','INTERRUPTED'))
);
-- Mengenali sampel yang sama setelah server dimulai ulang. seq hanya 8 bit,
-- sehingga selalu dipakai bersama uptime dan waktu terima.
CREATE INDEX IF NOT EXISTS ix_research_identity ON telemetry_samples(device_id, seq, uptime_ms, ts_ms);
