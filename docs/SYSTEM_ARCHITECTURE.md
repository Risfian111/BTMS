# Arsitektur Sistem BTMS

Dokumen ini menjelaskan susunan sistem, aliran data dari sensor sampai berkas hasil, pembagian peran proteksi, dan struktur perangkat lunak server. Rincian perangkat keras ada di [HARDWARE_CONFIGURATION.md](HARDWARE_CONFIGURATION.md), sedangkan persamaan pengolahan data ada di [DATA_PROCESSING_METHOD.md](DATA_PROCESSING_METHOD.md).

## 1. Arsitektur keseluruhan

```mermaid
flowchart TB
  subgraph PLANT["Plant pengujian"]
    BAT["Baterai LiFePO4 6S1P"]
    BMS["JK BMS 4-8S<br/>proteksi fisik"]
    INA["INA226 0x40<br/>shunt 100 A / 75 mV"]
    NTC["6 NTC 10K B3950<br/>TT01-TT06"]
    LOAD["Beban wirewound<br/>2, 4, atau 6 x 3.3 ohm"]
  end
  subgraph EMBED["Sistem tertanam"]
    MEGA["Arduino Mega 2560<br/>akuisisi"]
    ESP["ESP32-S3<br/>gateway"]
    HMI["Nextion 5 inci"]
  end
  BROKER["Broker MQTT"]
  subgraph PC["Laptop Windows"]
    NODE["Server Node.js"]
    DB[("SQLite")]
    CSV["CSV sesi"]
    WEB["Dashboard browser"]
    APP["Aplikasi Flutter"]
    XLS["Excel"]
  end
  BAT -->|"B+"| INA --> LOAD -->|"P-"| BMS -->|"B-"| BAT
  BMS -->|"RS485 Modbus"| MEGA
  INA -->|"I2C"| MEGA
  NTC -->|"A0-A5"| MEGA
  MEGA -->|"CAN 250 kbit/s"| ESP
  ESP -->|"UART"| HMI
  ESP -->|"MQTT JSON"| BROKER --> NODE
  NODE --> DB
  NODE --> CSV
  NODE -->|"Socket.IO"| WEB
  NODE -->|"Socket.IO"| APP
  DB --> XLS
  CSV --> XLS
```

HMI menerima data langsung dari ESP32-S3. HMI tetap bekerja walaupun WiFi, broker, atau laptop tidak tersedia. Sebaliknya, server tidak memerlukan HMI.

## 2. Pembagian peran

| Bagian | Peran | Tidak dilakukan |
|---|---|---|
| JK BMS | Proteksi fisik: memutus MOSFET charge dan discharge | - |
| Arduino Mega 2560 | Membaca sensor dan JK BMS, mengirim nilai mentah lewat CAN | Memutus arus, menulis register JK BMS |
| ESP32-S3 | Menerjemahkan CAN, menghitung INA226 EST untuk HMI dan MQTT | Menyimpan data |
| Nextion | Tampilan lokal | Mengolah data |
| Server Node.js | Validasi, perhitungan, penyimpanan, peringatan, ekspor | Memutus arus, mengirim perintah ke perangkat |
| Dashboard dan Flutter | Menampilkan data dan mencatat sesi | Menghitung ulang nilai pengukuran |

Dashboard hanya memberi peringatan (annunciation). Tidak ada tombol atau pesan yang dapat mengaktifkan beban, memutus arus, atau mengubah pengaturan JK BMS.

## 3. Alur akuisisi data

```mermaid
flowchart TD
  A["Mega membaca JK BMS, INA226, dan NTC"] --> B["8 frame CAN dengan seq yang sama"]
  B --> C["ESP32-S3 menggabungkan satu siklus"]
  C --> D["Payload JSON ke MQTT"]
  D --> E{"JSON, ukuran, dan array sah?"}
  E -->|"tidak"| R["ingest_rejects + kode alasan"]
  E -->|"ya"| F{"Duplikat, mundur,<br/>basi, atau perangkat lain?"}
  F -->|"ya"| R
  F -->|"tidak"| G["Penetapan validitas per kanal<br/>nilai tidak sah menjadi null"]
  G --> H["Arus mentah, INA226 EST, JK BMS<br/>lalu normalisasi polaritas"]
  H --> I["Integrasi Ah dan Wh per kanal"]
  I --> J["Penilaian enam NTC"]
  J --> K["Penilaian batas dan event"]
  K --> L[("SQLite")]
  K --> M["CSV sesi"]
  K --> N["Buffer grafik dan Socket.IO"]
```

Aturan pokok pada alur ini:

1. Nilai yang tidak tersedia atau tidak sah disimpan sebagai `null` (kosong). Nol hanya berarti hasil ukur nol.
2. Waktu integrasi memakai `uptime_ms` perangkat. Keterlambatan jaringan tidak mengubah hasil Ah dan Wh.
3. Payload asli disimpan pada tabel `raw_frames`, terpisah dari nilai hasil hitung.
4. Payload yang ditolak dicatat bersama alasannya, bukan dibuang diam-diam.
5. SQLite dan CSV ditulis dari objek yang sama. Kegagalan salah satunya tidak menghentikan yang lain dan ditampilkan di dashboard.

## 4. Alur monitoring dan proteksi

```mermaid
flowchart TD
  S["Sampel tervalidasi"] --> P{"Batas dilampaui?<br/>OV 3.65 V, UV 2.50 V<br/>OC 20 A, OT 45 C"}
  P -->|"3 sampel berturut-turut<br/>suhu: 1 sampel"| AL["Event ALARM"]
  P -->|"tidak"| W{"Batas peringatan?<br/>3.535 V, 2.80 V, 18 A, 40 C"}
  W -->|"ya"| WA["Status WARNING"]
  S --> SF{"Sensor atau komunikasi bermasalah?"}
  SF -->|"ya"| FA["Event FAULT"]
  S --> AB{"Bit alarm JK BMS aktif?"}
  AB -->|"ya"| AJ["Event ALARM, sumber jkbms"]
  S --> T{"Status pemutusan dikirim BMS?"}
  T -->|"ya"| TC["BMS_TRIP_CONFIRMED"]
  T -->|"tidak"| TI{"Beban masih diminta dan<br/>kedua arus turun bersamaan?"}
  TI -->|"ya, 3 sampel"| TR["BMS_TRIP_INFERRED"]
  AL --> ST["Status sistem"]
  WA --> ST
  FA --> ST
  AJ --> ST
  TC --> ST
  TR --> ST
  ST --> UI["Banner, badge, dan riwayat kejadian"]
  ST --> DBE[("protection_events")]
```

Status sistem mengambil keadaan pertama yang terpenuhi dari urutan berikut:

`BMS_TRIP_CONFIRMED` / `BMS_TRIP_INFERRED` → `ALARM` → `CAN_OFFLINE` → `BMS_OFFLINE` → `SENSOR_FAULT` → `WARNING` → `UNKNOWN` → `NORMAL`

`MQTT_OFFLINE` dan `DATA_STALE` dinilai setiap detik, juga ketika tidak ada sampel yang masuk.

| Aturan | Nilai | Sumber konfigurasi |
|---|---|---|
| Debounce alarm | 3 sampel untuk membuka, 3 sampel untuk menutup | `protection.debounceSamples`, `protection.clearDebounceSamples` |
| Suhu berlebih | 1 sampel, tanpa filter | tetap, demi keselamatan |
| Histeresis | OV 0.05 V, UV 0.10 V, OC 1 A, OT 2 °C | `alarms.levels.*.hysteresis` |
| Ketidakseimbangan sel | peringatan 50 mV, alarm 100 mV, hanya setelah istirahat 120 s | `alarms.levels.cellImbalance` |
| Dugaan trip | kedua sensor ≥ 1 A selama ≥ 10 s, lalu keduanya ≤ 0.2 A selama 3 sampel | `alarms.tripInference` |

Tiga aturan yang perlu dipahami penguji:

- **Trip dihitung per kejadian.** Satu pemutusan menghasilkan satu event dari awal sampai akhir. Jumlah sampel selama trip dicatat terpisah.
- **Trip terkonfirmasi hanya bila perangkat mengirim buktinya**, yaitu `bms_trip_confirmed`, `bms_trip_valid`, dan status MOSFET atau penyebab trip. Firmware REV7 dan REV8 belum mengirim data ini, sehingga trip saat ini selalu berupa dugaan.
- **Dugaan trip memerlukan penanda "Beban masih diminta aktif"** pada halaman Sesi. Hapus penanda itu sebelum melepas beban secara manual. Tanpa penanda, arus yang turun menjadi nol tidak dianggap trip.

Batas proteksi pada tabel ini masih provisional. Nilainya harus dicocokkan dengan pengaturan JK BMS dan lembar data sel sebelum pengujian. Dashboard tidak mengubah pengaturan JK BMS.

## 5. Struktur server

| Folder | Isi |
|---|---|
| `config/` | Seluruh parameter sistem dan pemeriksaannya saat server menyala |
| `server/mqtt/`, `server/ingest/` | Koneksi broker, pemeriksaan payload, duplikat, urutan, dan waktu |
| `server/serial/`, `server/pipeline/parse.js`, `validate.js`, `derive.js` | Jalur serial lama (`BTMS_SOURCE=serial`) dan simulator |
| `server/domain/` | Persamaan: arus dan kompensasi, energi, beban, statistik, waktu perangkat |
| `server/pipeline/sensors.js`, `protect.js` | Penilaian NTC, batas, trip, dan event |
| `server/session/` | Siklus hidup sesi, CSV, ringkasan |
| `server/storage/`, `migrations/` | SQLite, skema, dan migrasi |
| `server/analysis/`, `server/export/` | Fase pengujian, statistik, resistansi DC, Excel, dan CSV |
| `server/processing/` | Pengolahan ulang data historis |
| `server/realtime/`, `server/routes/` | Socket.IO dan REST API |
| `public/` | Dashboard (HTML, CSS, JavaScript tanpa kerangka kerja) |
| `aplikasi/battery_monitoring_app/` | Aplikasi Flutter yang membaca server yang sama |
| `arduino/` | Firmware Mega REV5, ESP32-S3 REV8, dan arsip rancangan awal |
| `tools/`, `tests/` | Alat baris perintah dan pengujian |

`server/server.js` hanya merangkai modul. Seluruh perhitungan berada di `server/domain/` sehingga dapat diuji tanpa perangkat.

Ekspor Excel, pembacaan deret grafik satu sesi, dan pengolahan ulang dijalankan di worker thread (paling banyak dua bersamaan). Penerimaan data dan penilaian alarm tetap berjalan di utas utama. Pada pengujian, server menjawab `/api/health` dalam 91 ms atau kurang selama ekspor dan pengolahan ulang berlangsung.

## 6. Konfigurasi sebagai satu sumber

```mermaid
flowchart LR
  SYS["config/system.json"] --> SRV["Server"]
  SYS --> SYNC["node tools/sync-firmware.js"]
  SYNC --> H1["Header Mega REV5"]
  SYNC --> H2["Header ESP32-S3 REV8"]
  ENV[".env"] -->|"broker, port, login, folder data"| SRV
  SRV -->|"snapshot dan /api/config"| UI["Dashboard, Flutter, Excel"]
```

- Parameter baterai, beban, shunt, model R100, batas proteksi, batas validasi, dan integrasi hanya ditulis di `config/system.json`.
- Konfigurasi diperiksa saat server menyala. Server menolak berjalan bila nilainya bertentangan, misalnya gain R100 tidak sesuai dengan resistansinya atau batas peringatan melewati batas alarm.
- Dashboard hanya menampilkan konfigurasi. Untuk mengubahnya, edit berkas, lalu mulai ulang server atau panggil `POST /api/config/reload-calibration` saat tidak ada sesi berjalan. Setelah pemuatan ulang, daftar kejadian di layar dimulai dari kosong, sedangkan kejadian yang sudah tersimpan di SQLite tetap ada.
- Konfigurasi yang berlaku disalin ke metadata setiap sesi (kapasitas, model kalibrasi, polaritas, batas, dan parameter integrasi).
- Kata sandi dan alamat broker pribadi ditulis di `.env`. Berkas itu tidak ikut disimpan ke Git.

## 7. Antarmuka program

### 7.1 REST API

| Metode dan alamat | Fungsi |
|---|---|
| `GET /api/health` | Status server, koneksi, database, dan sesi |
| `GET /api/config` | Parameter yang sedang berlaku |
| `POST /api/config/reload-calibration` | Memuat ulang konfigurasi. Ditolak saat sesi berjalan |
| `POST /api/preflight` | Pemeriksaan beban untuk isian formulir sesi |
| `GET /api/sessions` | Daftar sesi. Filter: `date`, `from`, `to`, `wirewoundCount`, `cellSpacingMm`, `workingFluid`, `repetition` |
| `GET /api/sessions/current` | Sesi yang sedang berjalan |
| `GET /api/sessions/:id/series` | Deret waktu dan ringkasan statistik satu sesi |
| `GET /api/sessions/:id/export.xlsx` | Workbook Excel satu sesi |
| `GET /api/sessions/:id/quality` | Mutu dan validitas per sampel |
| `GET /api/database/overview`, `rows`, `history`, `telemetry` | Isi database |
| `GET /api/database/export?format=xlsx` atau `csv` | Ekspor sampel. Filter: `device`, `session`, `from`, `to` |
| `GET /api/database/sessions/:id` | Ringkasan dan event satu sesi |
| `GET /api/database/rejects` | Payload yang ditolak beserta alasannya |
| `GET /api/events` | Event di memori server |
| `GET /api/chart/full` | Buffer grafik (hingga 3 jam) |
| `GET /api/diagnostics` | Penghitung komunikasi dan pemakaian memori |
| `GET /api/files/:jenis`, `GET /api/files/:jenis/:nama` | Berkas CSV `data`, `events`, `validation`. `?excel=1` untuk versi Excel |
| `GET /api/reprocess`, `POST /api/reprocess`, `GET /api/reprocess/:id/:nama` | Pengolahan ulang dan unduhan hasilnya |

### 7.2 Socket.IO

| Arah | Event |
|---|---|
| Server ke klien | `snapshot`, `telemetry`, `link`, `session`, `event`, `events`, `validation`, `summary`, `notice` |
| Klien ke server | `session:start`, `session:stop`, `session:abort`, `session:load-requested`, `validation:record`, `event:acknowledge`, `chart:full` |

Setiap permintaan klien dijawab dengan `{ ok: true, … }` atau `{ ok: false, code, error }`.

## 8. Akses jaringan

- Server menerima koneksi dari jaringan yang sama (`server.host` bernilai `0.0.0.0`). Isi `BTMS_HOST=127.0.0.1` bila dashboard hanya dipakai di laptop itu.
- Halaman web dari alamat lain ditolak kecuali didaftarkan pada `BTMS_ALLOWED_ORIGINS`.
- Login aktif bila `BTMS_AUTH_USER` dan `BTMS_AUTH_PASS` diisi. Login diminta untuk akses lewat Cloudflare Tunnel, dan untuk semua akses bila `BTMS_AUTH_ALL=1`. Sepuluh kali salah mengunci alamat itu selama 15 menit.
- Jangan menjalankan `start-online.bat` tanpa login. Berkas itu berhenti bila `BTMS_AUTH_PASS` belum ada di `.env`.

## 9. Modul cadangan

Sebagian modul dari rancangan awal versi 2 belum dihubungkan ke server. Modul ini tidak memengaruhi dashboard, database, atau hasil ekspor. Kodenya dipertahankan karena memiliki pengujian dan dapat dipakai pada pengembangan berikutnya.

| Modul | Keterangan |
|---|---|
| `server/alarms/` | Mesin alarm alternatif. Yang dipakai adalah `server/pipeline/protect.js` |
| `server/analysis/{compare,dataset,errors,filters,plots,quantity,session-meta,summary,thermal}` | Analisis dan gambar SVG rancangan awal |
| `server/domain/{current,soc}.js` | Pemilihan kanal arus dan SoC rancangan awal |
| `server/pipeline/{processor,quality,phase,thermal,load-state}.js` | Pipeline rancangan awal |
| `server/import/{index,preview,mapping,checks,to-normalized}.js` | Impor CSV umum. Pengolahan ulang memakai `server/import/legacy-csv.js` |
| `server/sim/`, `server/routes/sim.js` | Simulator payload ESP32, hanya dipakai `tools/sim-publisher.js` |
| `migrations/002`, `migrations/003` | Skema rancangan awal, tidak dijalankan |

Beberapa modul tersebut masih memakai konvensi lama (discharge negatif) dan resistor 6.8 Ω. Sesuaikan lebih dulu sebelum menghubungkannya.

Kunci konfigurasi berikut hanya dibaca modul cadangan, sehingga mengubahnya tidak memengaruhi dashboard: `current.autoFallback`, `current.fallbackOrder`, `current.invalidSamplesBeforeFallback`, `current.validSamplesBeforeReturn`, `alarms.latchAlarms`, `alarms.levels.cellImbalance.evaluateAtRestOnly`, `temperature.plausibility.restOutlierSamples`, `session.autoResumeOnRestart`, `database.runtimeSnapshotIntervalMs`, `battery.internalResistanceMohmPerCell`, `analysis.compareGridPoints`, `analysis.compareMaxGapS`, `analysis.initialConditionWarn`, dan bagian `simulator`.

Rancangan awal tersebut tercatat di [V2_DESIGN.md](V2_DESIGN.md) sebagai arsip.
