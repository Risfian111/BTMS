# BTMS: Dashboard Baterai LiFePO4 dengan Loop Heat Pipe

Sistem akuisisi, pemantauan, peringatan, dan pengolahan data untuk pengujian discharge baterai LiFePO4 6S1P dengan pendinginan Loop Heat Pipe (LHP).

Cahyo Okto Risfian / 2042231044
Departemen Teknik Instrumentasi, Fakultas Vokasi, Institut Teknologi Sepuluh Nopember

> **Dashboard tidak dapat memutus arus.** Proteksi fisik hanya dilakukan JK BMS. Bacalah [prosedur pengujian](docs/DISCHARGE_TEST_PROCEDURE.md) sebelum memasang beban.

## 1. Gambaran sistem

```mermaid
flowchart LR
  S["Baterai, JK BMS,<br/>INA226, 6 NTC"] --> M["Arduino Mega 2560"]
  M -->|"CAN"| E["ESP32-S3"]
  E -->|"UART"| H["Nextion"]
  E -->|"MQTT"| N["Server Node.js"]
  N --> D[("SQLite dan CSV")]
  N --> W["Dashboard"]
  D --> X["Excel"]
```

| Parameter | Nilai |
|---|---|
| Baterai | LiFePO4 6S1P, 19.2 V nominal |
| Kapasitas nameplate / efektif | 30 Ah / 22 Ah (dasar C-rate dan SoC, belum diuji) |
| Proteksi fisik | JK BMS 4–8S, RS485 Modbus |
| Sensor arus | INA226 0x40 dengan shunt 100 A / 75 mV |
| Sensor suhu | 6 NTC 10K B3950 |
| Beban | 2, 4, atau 6 wirewound 3.3 Ω 100 W paralel |
| Laju sampel | sekitar 1 Hz |

Rinciannya ada pada [HARDWARE_CONFIGURATION.md](docs/HARDWARE_CONFIGURATION.md) dan [SYSTEM_ARCHITECTURE.md](docs/SYSTEM_ARCHITECTURE.md).

## 2. Menjalankan di Windows

**Kebutuhan:** Windows 10 atau 11, [Node.js](https://nodejs.org) 22.12 atau lebih baru, dan sisa disk minimal 5 GB.

Buka PowerShell pada folder proyek:

```powershell
npm install                          # sekali saja
Copy-Item .env.example .env          # sekali saja, lalu isi seperlunya
npm start
```

Buka `http://localhost:3000`. Lencana kanan atas harus bertuliskan **Live · MQTT** ketika ESP32-S3 mengirim data.

- Hentikan server dengan `Ctrl+C`. Sesi yang masih berjalan akan ditutup dan disimpan.
- Bila PowerShell menolak `npm`, gunakan `npm.cmd install` dan `npm.cmd start`.
- Visual Studio tidak diperlukan. Berkas `.npmrc` mengatur agar npm memakai berkas biner bawaan paket.
- Kesalahan lain dibahas pada [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

### Mencoba tanpa perangkat

```powershell
npm run sim            # discharge normal
npm run sim:knee       # mendekati akhir discharge, untuk mencoba alarm
```

Data simulasi disimpan terpisah pada `data/sim` dan selalu diberi tanda. Data itu tidak pernah masuk ke database pengujian.

## 3. Pengaturan

| Berkas | Isi |
|---|---|
| `.env` | Broker MQTT, port, login, folder data. Tidak ikut Git |
| `config/system.json` | Parameter baterai, beban, kompensasi R100, polaritas, batas proteksi, dan validasi |

`config/system.json` adalah satu-satunya sumber parameter. Setelah mengubahnya, mulai ulang server. Bila koefisien arus atau suhu berubah, jalankan `node tools/sync-firmware.js` agar firmware memakai angka yang sama.

Broker bawaan bersifat publik, sehingga siapa pun dapat membaca dan mengirim data pada topic yang sama. Untuk pengujian resmi, gunakan broker dengan login melalui `MQTT_URL`, `MQTT_USERNAME`, `MQTT_PASSWORD`, dan `MQTT_TLS`, serta isi `ingest.allowedDeviceIds`.

## 4. Melakukan pengujian

1. Periksa rangkaian, polaritas arus, dan keenam NTC.
2. Buka halaman **Sesi**, isi pengaturan uji, lalu baca hasil pemeriksaan beban.
3. Mulai sesi, tunggu baseline, baru sambungkan beban.
4. Centang **Beban masih diminta aktif** setelah beban tersambung.
5. Hapus centang itu sebelum melepas beban, lalu tunggu fase pemulihan.
6. Selesaikan sesi dan unduh workbook Excel.

Langkah lengkap, batas penghentian, dan risikonya ada pada [DISCHARGE_TEST_PROCEDURE.md](docs/DISCHARGE_TEST_PROCEDURE.md).

## 5. Membaca nilai arus

| Label | Arti |
|---|---|
| **INA226 mentah** | Keluaran sensor sebelum kompensasi. Sekitar 37 % terlalu rendah karena R100 |
| **INA226 EST** | Nilai setelah kompensasi R100, dengan persamaan yang sama seperti HMI. Berstatus UNVERIFIED |
| **JK BMS** | Pembacaan BMS, dipakai sebagai pembanding |

Arus discharge bernilai positif dan arus charge bernilai negatif. Kesesuaian INA226 EST dengan JK BMS belum membuktikan ketelitian, karena koefisiennya berasal dari JK BMS. Penjelasannya ada pada [CURRENT_COMPENSATION_R100.md](docs/CURRENT_COMPENSATION_R100.md).

Nilai yang tidak sah ditampilkan sebagai `--` dan disimpan kosong, bukan nol.

## 6. Hasil dan penyimpanan

| Lokasi | Isi |
|---|---|
| `data/btms.sqlite` | Seluruh sampel, payload asli, sesi, dan kejadian |
| `data/logs/` | CSV setiap sesi |
| `data/events/`, `data/validation/` | Kejadian dan titik validasi setiap sesi |
| `data/research/` | Indeks sesi dan hasil pengolahan ulang |

Workbook Excel satu sesi memuat 15 lembar dan 13 grafik. Lihat [EXCEL_EXPORT_GUIDE.md](docs/EXCEL_EXPORT_GUIDE.md).

Data pada folder ini tidak boleh diedit atau dihapus. Cadangkan setelah setiap hari pengujian, saat server berhenti.

## 7. Menggunakan data versi lama

```powershell
# menyalin CSV dan indeks sesi dari folder lama
npm run history:copy -- "..\btms-dashboard\data"
# mengolah ulang satu sesi dari payload lengkap pada database lama
npm run reprocess -- --db "..\btms-dashboard\data\btms.sqlite" --session S06 --ina-polarity discharge_negative --compensation r100 --reason "alasan"
# menampilkan hasil pengolahan ulang yang sudah ada
npm run reprocess -- --list
```

Tutup server versi lama sebelum membaca databasenya. Tanpa `--db`, pengolahan memakai CSV yang kehilangan sekitar 20 % baris.

Folder sumber hanya dibaca. Hasil pengolahan ulang disimpan sebagai data baru, sedangkan data lama tidak berubah. Lihat [DATABASE_MIGRATION.md](docs/DATABASE_MIGRATION.md) dan [DATA_PROCESSING_METHOD.md](docs/DATA_PROCESSING_METHOD.md).

## 8. Perintah lain

| Perintah | Fungsi |
|---|---|
| `npm test` | Seluruh pengujian perangkat lunak |
| `npm run test:pipeline`, `test:mqtt`, `test:protection`, `test:sim-db`, `test:export`, `test:loopback` | Bagian dari pengujian tersebut |
| `npm run test:firmware` | Memeriksa kesamaan parameter dan mengompilasi firmware. Memerlukan Arduino CLI. Tidak melakukan flashing |
| `npm run calibrate -- …` | Menghitung kandidat koefisien dari titik validasi. Tidak mengubah konfigurasi |

Pengujian memakai folder dan database sementara, serta broker lokal. Pengujian tidak mengirim apa pun ke broker sungguhan.

## 9. Struktur folder

| Folder | Isi |
|---|---|
| `server/`, `config/`, `migrations/` | Server, parameter, dan skema database |
| `public/` | Dashboard |
| `arduino/` | Firmware Mega dan ESP32-S3 |
| `aplikasi/battery_monitoring_app/` | Aplikasi Flutter |
| `tools/`, `tests/` | Alat baris perintah dan pengujian |
| `docs/` | Dokumentasi |

## 10. Dokumentasi

| Dokumen | Isi |
|---|---|
| [FINAL_REPORT](docs/FINAL_REPORT.md) | Laporan akhir revisi 2.1.0 dan checklist sebelum pengambilan data |
| [SYSTEM_ARCHITECTURE](docs/SYSTEM_ARCHITECTURE.md) | Susunan sistem, aliran data, proteksi, API |
| [HARDWARE_CONFIGURATION](docs/HARDWARE_CONFIGURATION.md) | Pin, sensor, beban, firmware |
| [CAN_PROTOCOL](docs/CAN_PROTOCOL.md) | Frame CAN 0x100–0x10A |
| [MQTT_SCHEMA](docs/MQTT_SCHEMA.md) | Isi payload skema 1 dan 2 |
| [CURRENT_COMPENSATION_R100](docs/CURRENT_COMPENSATION_R100.md) | Pengaruh R100 dan persamaan kompensasi |
| [CALIBRATION_PROCEDURE](docs/CALIBRATION_PROCEDURE.md) | Kalibrasi arus dan suhu |
| [DATABASE_SCHEMA](docs/DATABASE_SCHEMA.md) | Tabel dan contoh kueri |
| [DATABASE_MIGRATION](docs/DATABASE_MIGRATION.md) | Migrasi, cadangan, dan pengembalian |
| [DISCHARGE_TEST_PROCEDURE](docs/DISCHARGE_TEST_PROCEDURE.md) | Prosedur pengujian 2, 4, dan 6 wirewound |
| [DATA_PROCESSING_METHOD](docs/DATA_PROCESSING_METHOD.md) | Persamaan dan statistik |
| [EXCEL_EXPORT_GUIDE](docs/EXCEL_EXPORT_GUIDE.md) | Isi workbook dan pemakaian untuk Bab 4 |
| [TROUBLESHOOTING](docs/TROUBLESHOOTING.md) | Gejala dan tindakan |
| [TEST_REPORT](docs/TEST_REPORT.md) | Hasil pengujian perangkat lunak |
| [RESEARCH_DATA_INTEGRITY](docs/RESEARCH_DATA_INTEGRITY.md) | Aturan dan status data penelitian |
| [KNOWN_LIMITATIONS](docs/KNOWN_LIMITATIONS.md) | Hal yang belum terbukti atau belum tersedia |

Riwayat perubahan ada pada [CHANGELOG.md](CHANGELOG.md).

## 11. Akses dari luar jaringan

`start-online.bat` membuka dashboard melalui Cloudflare Tunnel dan memerlukan `cloudflared`. Isi `BTMS_AUTH_USER` dan `BTMS_AUTH_PASS` di `.env` lebih dahulu. Berkas itu tidak akan berjalan tanpa kata sandi.

## 12. Status

Perangkat lunak sudah diuji otomatis dan dengan rekaman data perangkat. Firmware REV5 dan REV8 baru dikompilasi, belum dipasang. Kompensasi arus dan kalibrasi suhu masih UNVERIFIED. Bacalah [KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) sebelum memakai hasil untuk kesimpulan.

Lisensi: MIT.
