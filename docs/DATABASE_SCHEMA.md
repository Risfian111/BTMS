# Skema Database

Data disimpan dalam SQLite, satu berkas `data/btms.sqlite`. Data simulator memakai berkas lain, `data/sim/btms-sim.sqlite`. Versi skema sekarang adalah **5** dan tersimpan pada `PRAGMA user_version`. Cara peningkatan dari versi lama ada di [DATABASE_MIGRATION.md](DATABASE_MIGRATION.md).

## 1. Prinsip

1. Nilai ukur disimpan sebagai kolom angka, sehingga dapat langsung dibaca di DB Browser for SQLite.
2. **`NULL` berarti tidak tersedia atau tidak sah. Angka 0 berarti hasil ukur nol.**
3. Payload asli dari perangkat disimpan terpisah pada `raw_frames` dan tidak pernah diubah.
4. Arus mentah, arus terkompensasi, dan arus JK BMS memiliki kolom sendiri-sendiri.
5. Waktu disimpan sebagai epoch milidetik UTC. View menampilkannya dalam WIB (UTC+7).

## 2. Relasi

```mermaid
erDiagram
  devices ||--o{ telemetry_samples : "mengirim"
  test_sessions |o--o{ telemetry_samples : "memuat"
  test_sessions ||--o| research_sessions : "metadata"
  test_sessions |o--o{ protection_events : "mencatat"
  telemetry_samples ||--|{ cell_readings : "enam sel"
  telemetry_samples ||--o| measurement_samples : "pengukuran"
  telemetry_samples ||--o| raw_frames : "payload asli"
  calibration_profiles |o--o{ measurement_samples : "model kompensasi"

  devices {
    TEXT device_id PK
    TEXT source
    INTEGER first_seen
    INTEGER last_seen
  }
  test_sessions {
    TEXT session_id PK
    INTEGER started_at
    INTEGER stopped_at
    INTEGER simulated
    REAL ah
    REAL wh
    TEXT summary_json
  }
  research_sessions {
    TEXT session_id PK
    TEXT metadata_json
    TEXT file_name
    TEXT lifecycle
  }
  telemetry_samples {
    INTEGER sample_id PK
    INTEGER ts_ms
    TEXT device_id FK
    TEXT session_id FK
    INTEGER seq
    INTEGER uptime_ms
    REAL pack_voltage
    REAL pack_current
    TEXT current_method
  }
  measurement_samples {
    INTEGER sample_id PK
    REAL shunt_mv
    REAL ina_raw_signed_a
    REAL ina_est_signed_a
    REAL bms_signed_a
    REAL ah_est
    REAL wh_est
    INTEGER calibration_id FK
  }
  cell_readings {
    INTEGER sample_id PK
    INTEGER cell_index PK
    REAL voltage
    REAL temperature
    REAL temperature_raw
    TEXT temperature_status
  }
  raw_frames {
    INTEGER sample_id PK
    TEXT payload
  }
  calibration_profiles {
    INTEGER calibration_id PK
    TEXT mode
    TEXT version
    TEXT status
    REAL gain
    REAL offset_a
  }
  protection_events {
    INTEGER event_pk PK
    TEXT session_id FK
    TEXT event_type
    TEXT parameter
    INTEGER started_at
    INTEGER ended_at
  }
  ingest_rejects {
    INTEGER reject_id PK
    INTEGER ts_ms
    TEXT code
    TEXT payload
  }
```

Diagram hanya memuat kolom utama. `ingest_rejects` sengaja tidak memiliki kunci asing, karena payload yang ditolak belum tentu berasal dari perangkat atau sesi yang dikenal.

## 3. Tabel

| Tabel | Isi | Baris |
|---|---|---|
| `devices` | Perangkat pengirim dan waktu pertama serta terakhir terlihat | satu per perangkat |
| `test_sessions` | Konfigurasi dan hasil akhir sesi | satu per sesi |
| `research_sessions` | Metadata lengkap (JSON), nama CSV, status siklus hidup | satu per sesi baru |
| `telemetry_samples` | Ringkasan pack, sel, temperatur, dan status | satu per sampel |
| `measurement_samples` | Tiga kanal arus, daya, muatan, energi, validitas, beban, dan mutu | satu per sampel baru |
| `cell_readings` | Tegangan dan temperatur per sel | enam per sampel |
| `raw_frames` | Payload MQTT asli | satu per sampel |
| `calibration_profiles` | Model kompensasi yang pernah berlaku | satu per kombinasi |
| `protection_events` | Alarm, trip, dan gangguan, dari awal sampai akhir | satu per kejadian |
| `ingest_rejects` | Payload yang ditolak beserta kode alasannya | satu per payload |

Status pada `research_sessions.lifecycle`:

| Nilai | Arti |
|---|---|
| `ACTIVE` | Sesi sedang berjalan |
| `STOPPED` | Sesi diakhiri dari dashboard |
| `INTERRUPTED` | Server berhenti saat sesi berjalan. Sesi ditutup saat server menyala kembali |

Penjelasan setiap kolom tertulis sebagai komentar pada [schema.sql](../server/storage/schema.sql) dan [005_measurements.sql](../migrations/005_measurements.sql).

## 4. Kolom arus

| Kolom pada `measurement_samples` | Arti |
|---|---|
| `shunt_mv` | Tegangan shunt yang dibaca INA226 |
| `ina_raw_signed_a`, `ina_est_signed_a`, `bms_signed_a` | Tanda asli sensor |
| `ina_raw_norm_a`, `ina_est_norm_a`, `bms_norm_a` | Discharge positif, charge negatif |
| `ina_raw_source` | Asal arus mentah: `EXPLICIT`, `PACK_CURRENT`, `SHUNT_MV`, `UNKNOWN` |
| `difference_a`, `deviation_pct` | Selisih besaran INA226 EST terhadap JK BMS |
| `polarity_mismatch` | 1 bila arah kedua sensor berlawanan |
| `ah_raw`, `ah_est`, `ah_bms` dan `wh_*` | Akumulasi sesi per kanal, hanya discharge |

`telemetry_samples.pack_current` harus dibaca bersama `current_method`:

- **terisi** (misalnya `INA_EST`): kanal utama dengan konvensi discharge positif;
- **kosong**: baris dari versi lama, yaitu arus INA226 mentah dengan tanda asli.

Jangan menggabungkan kedua jenis baris itu dalam satu perhitungan tanpa pengolahan ulang.

## 5. View

| View | Kegunaan |
|---|---|
| `v_sessions` | Daftar sesi, konfigurasi, dan hasil |
| `v_samples` | Ringkasan sampel dalam WIB |
| `v_cells_wide` | Enam tegangan dan enam temperatur dalam satu baris |
| `v_measurements` | Tiga kanal arus, daya, kalibrasi, muatan, dan energi |
| `v_events` | Kejadian beserta durasi dan catatannya |

Contoh:

```sql
-- Hasil setiap sesi
SELECT sesi, jumlah_wirewound, mulai, jumlah_sampel, ah, wh, status_sesi FROM v_sessions;

-- Tiga kanal arus pada satu sesi
SELECT received_wib, ina_raw_norm_a, ina_est_norm_a, bms_norm_a, calibration_status
FROM v_measurements WHERE session_id = 'S07' ORDER BY sample_id;

-- Payload yang ditolak
SELECT code, COUNT(*) AS jumlah FROM ingest_rejects GROUP BY code ORDER BY jumlah DESC;
```

## 6. Pencegahan data ganda

`seq` hanya 8 bit dan berulang setiap 256 sampel, sehingga tidak dapat dipakai sendirian. Satu payload dikenali dari gabungan perangkat, urutan nyala (`boot_id`), `seq`, dan `uptime_ms`. Setelah server dimulai ulang, 10 detik terakhir di database juga diperiksa melalui indeks `ix_research_identity`.

Menyegarkan halaman dashboard tidak menulis apa pun ke database.

## 7. Ukuran dan pemeliharaan

- Pada 1 sampel per detik, database bertambah sekitar **6 MB per jam** atau 144 MB per hari (terukur 1.7 kB per sampel). Data direkam selama server menerima telemetri, juga ketika tidak ada sesi.
- Selama server berjalan terdapat berkas `-wal` dan `-shm` di samping database. Ketiganya satu kesatuan.
- **Menyalin database:** hentikan server dengan Ctrl+C, lalu salin `btms.sqlite`. Jangan menyalin hanya berkas `.sqlite` saat server masih berjalan.
- **Membaca database:** buka salinannya, atau buka dengan mode baca saja. Jangan mengubah baris secara manual, karena jejak asal data akan hilang.
- Halaman Database menampilkan sisa disk dan menandainya bila kurang dari 5 GB. Server juga menulis peringatan di konsol bila tersisa kurang dari 1 GB.
