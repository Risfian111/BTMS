# Laporan Akhir Revisi 2.1.0

Laporan ini merangkum audit, perbaikan, dan pengujian BTMS sampai 26 Desember 2026. Perubahan dihitung terhadap cabang `btms-v2-wirewound` (commit `25a1475`). Rinciannya ada pada dokumen yang dirujuk di setiap bagian.

> **Perangkat lunak selesai dan lulus seluruh pengujiannya. Perangkat keras belum diverifikasi.** Firmware REV5 dan REV8 belum dipasang, kompensasi arus dan kalibrasi suhu masih UNVERIFIED, dan TT01 serta TT04 masih terganggu pada rekaman terakhir. Selesaikan bagian 15 sebelum mengambil data tugas akhir.

## 1. Temuan audit awal

### 1.1 Perangkat lunak

| No. | Temuan | Akibat |
|---:|---|---|
| 1 | Ah dan Wh sesi S03–S06 bernilai 0 | Muatan dan energi hasil pengujian tidak tercatat |
| 2 | Arus INA226 dipakai tanpa kompensasi R100 | Arus terbaca sekitar 37 % di bawah JK BMS |
| 3 | Arah arus tidak ditetapkan | Discharge S04–S06 tersimpan negatif, dan pengisian terhitung sebagai discharge |
| 4 | Integrasi memakai waktu terima server tanpa batas jeda | Gangguan jaringan mengubah Ah dan Wh |
| 5 | S06 mencatat 136 trip | Tidak ada pemutusan pada sesi itu |
| 6 | SoC dianggap 100 % pada awal setiap sesi, dan versi 1 memakai kapasitas 30 Ah | SoC tidak menggambarkan keadaan baterai |
| 7 | NTC yang mengambang dinyatakan sah | Suhu palsu antara −20 dan 73 °C masuk ke suhu maksimum dan rata-rata |
| 8 | CSV sesi kehilangan sekitar 20 % baris | Berkas CSV tidak lengkap dibandingkan dengan database |
| 9 | Keterangan CSV menyebut enam INA226 dan median arus | Metode pada berkas tidak sesuai dengan perangkat |
| 10 | Pesan ganda, terlambat, dan basi tetap diproses | Muatan dapat terhitung dua kali |
| 11 | Simulator menulis ke database pengujian | Data buatan bercampur dengan data perangkat |
| 12 | Sesi yang terputus karena server mati tidak pernah ditutup | Hasilnya tidak masuk ke riwayat |
| 13 | Font, ikon, dan pustaka grafik diambil dari internet | Tampilan dashboard rusak bila laptop tidak tersambung ke internet |
| 14 | Perintah sesi diterima dari halaman web mana pun | Halaman lain di browser dapat memulai atau menghentikan sesi |
| 15 | `npm install` gagal pada laptop tanpa Visual Studio | Program tidak dapat dipasang |

### 1.2 Data dan perangkat keras

Temuan ini berasal dari rekaman pengujian dan memerlukan tindakan pada perangkat.

| Temuan | Bukti | Tindakan |
|---|---|---|
| Polaritas INA226 berubah | Negatif saat discharge pada S04–S06, sedangkan keterangan firmware REV4 menyebut positif | Periksa dengan satu resistor sebelum setiap pengujian |
| TT01 dan TT04 terganggu | 26 Desember pukul 12:02–12:35: TT01 −20 sampai 73 °C, TT04 −20 sampai 2 °C | Periksa kabel dan konektor A0 dan A3 |
| Kalibrasi NTC tidak seragam | Pada suhu sebenarnya 45 °C, keenam sensor diperkirakan terbaca 43.6–52.6 °C | Kalibrasi ulang keenam NTC bersama |
| Resistansi jalur daya naik | Sekitar 20 mΩ pada S05, 42 mΩ pada S06 | Kencangkan dan bersihkan sambungan |
| Sel 2 dan 6 paling lemah | Tegangannya paling rendah saat discharge | Seimbangkan sel sebelum uji kapasitas |
| Koefisien R100 berasal dari satu titik JK BMS | INA226 6.23035 A dipasangkan dengan JK BMS 9.84647 A | Kalibrasi dengan alat ukur independen |
| Resistor beban melebihi rating | 111.7 W tiap resistor pada 19.2 V, sedangkan ratingnya 100 W | Pakai rating lebih besar atau ubah susunannya |

## 2. Akar masalah dan perbaikan

Nomor mengikuti tabel 1.1. Nama berkas pada kolom kedua merujuk pada kode sebelum revisi.

| No. | Akar masalah | Perbaikan |
|---:|---|---|
| 1 | `server/realtime/hub.js` memulai sesi tanpa memanggil `startSession()` pada `server/mqtt/telemetry.js`, sehingga penghitung tidak pernah aktif | Penghitung mengikuti mulai dan berhentinya sesi |
| 2 | R100 pada modul INA226 tetap terhubung melalui kabel sense saat shunt luar dipakai. Server memakai arus itu apa adanya | Model kompensasi diberi nomor versi. Arus mentah, INA226 EST, dan JK BMS disimpan terpisah |
| 3 | Integrasi memakai `Math.abs()`, dan polaritas sensor tidak ada pada konfigurasi | Polaritas setiap sensor diatur pada `config/system.json`. Charge dan discharge dijumlahkan terpisah |
| 4 | Selang waktu dihitung dari saat pesan diterima | Integrasi trapesium memakai `uptime_ms` perangkat. Jeda lebih dari 5 detik dicatat sebagai data hilang |
| 5 | Trip disimpulkan setiap kali arus nol selama sesi, lalu `server/session/summary.js` menghitungnya pada setiap sampel | Trip dihitung satu kali per kejadian, dan hanya ketika beban diminta aktif. Perkiraan dibedakan dari yang terkonfirmasi |
| 6 | Rumus SoC memakai nilai awal tetap | SoC dihitung hanya bila SoC awal diisi. C-rate dan SoC memakai 22 Ah, sedangkan 30 Ah dicatat sebagai kapasitas nameplate |
| 7 | Validitas hanya diperiksa terhadap penanda firmware dan rentang −20 sampai 100 °C | Setiap kanal dinilai terhadap riwayatnya dan sensor lain. Kanal yang bermasalah ditandai terganggu sampai pembacaannya pulih |
| 8 | `server/session/session.js` melewatkan sampel yang datang kurang dari 950 ms setelah baris terakhir | Setiap sampel yang diterima ditulis |
| 9 | Keterangan ditulis tetap di `server/session/csv.js` | Keterangan diambil dari konfigurasi dan metadata sesi |
| 10 | `seq`, `uptime_ms`, dan penyalaan ulang perangkat tidak diperiksa | Setiap sampel dikenali dari perangkat, penyalaan, `seq`, dan `uptime_ms`. Penolakan dicatat beserta alasannya |
| 11 | Semua sumber data memakai satu berkas database | Simulator memakai `data/sim`. Data bertanda simulasi ditolak pada mode perangkat |
| 12 | Riwayat sesi hanya ditulis saat sesi dihentikan dari dashboard | Saat server menyala kembali, sesi ditutup sebagai INTERRUPTED dan hasilnya dihitung dari sampel tersimpan |
| 13 | `public/index.html` memuat berkas dari Google Fonts dan jsDelivr | Seluruh berkas disimpan lokal |
| 14 | Socket.IO menerima semua asal halaman | Hanya halaman dari alamat server sendiri atau yang terdaftar pada `BTMS_ALLOWED_ORIGINS` |
| 15 | npm menjalankan skrip kompilasi SQLite, padahal paketnya sudah membawa berkas biner | `.npmrc` mematikan skrip tersebut |

## 3. Berkas yang direvisi

88 berkas:

| Kelompok | Berkas |
|---|---|
| Proyek | `package.json`, `package-lock.json`, `.gitattributes`, `.gitignore`, `README.md` |
| Konfigurasi | `config/`: `index.js`, `system.json` |
| Akuisisi dan API | `server/`: `server.js`, `mqtt/link.js`, `mqtt/telemetry.js`, `ingest/errors.js`, `ingest/mqtt-adapter.js`, `realtime/buffer.js`, `realtime/hub.js`, `routes/api.js` |
| Pengukuran dan proteksi | `server/domain/`: `calibration.js`, `clock.js`, `energy.js`. `server/pipeline/`: `derive.js`, `protect.js`, `quality.js` |
| Sesi | `server/session/`: `csv.js`, `series.js`, `session.js`, `summary.js` |
| Database | `server/storage/`: `database.js`, `migrate-v1.js`, `schema.sql` |
| Analisis dan ekspor | `server/analysis/`: `phases.js`, `summary.js`. `server/export/`: `csv-format.js`, `database-export.js`, `session-export.js`, `xlsx.js` |
| Impor dan simulator | `server/import/`: `checks.js`, `index.js`, `mapping.js`. `server/sim/`: `battery-model.js`, `index.js`, `mqtt-sink.js`. `tools/sim-publisher.js` |
| Dashboard | `public/`: `index.html`, `css/app.css`. `public/js/`: `charts/factory.js`, `charts/streaming.js`, `download.js`, `format.js`, `freshness.js`, `main.js`, `socket.js`, `store.js`, `ui.js`. `public/js/pages/`: `analysis.js`, `cells.js`, `database.js`, `overview.js`, `power.js`, `protection.js`, `session.js`, `thermal.js` |
| Aplikasi Flutter | `aplikasi/battery_monitoring_app/`: `README.md`, `lib/core/controller.dart`, `lib/core/models.dart`, `lib/pages/overview_page.dart`, `lib/pages/power_page.dart`, `lib/pages/protection_page.dart`, `lib/pages/shell.dart`, `lib/ui/cell_tile.dart`, `lib/ui/widgets.dart`, `test/btms_models_test.dart`, `test/widget_test.dart` |
| Pengujian | `tests/fixtures/README.md`, `tests/unit/domain.test.js`. `tools/`: `test-database.js`, `test-export.js`, `test-integration.js`, `test-mqtt-telemetry.js`, `test-protection.js`, `test-simulator-database.js` |
| Dokumen lama | `docs/`: `V2_DESIGN.md`, `architecture.md`, `flutter-architecture.md`, `flutter-implementation-plan.md`, `flutter-run-guide.md`, `flutter-testing-report.md`, `protocol.md`, `stitch-design-audit.md` |
| Firmware arsip | `arduino/btms_monitoring/btms_monitoring.ino`, hanya ditambah keterangan arsip |

Tidak ada berkas yang dihapus.

## 4. Berkas baru

79 berkas:

| Kelompok | Berkas |
|---|---|
| Proyek | `.env.example`, `.npmrc`, `CHANGELOG.md` |
| Firmware Mega REV5 | `arduino/BTMS_Mega_R100_REV5/`: `BTMS_Mega_R100_REV5.ino`, `btms_config.h`, `can_pack.h` |
| Firmware ESP32-S3 REV8 | `arduino/BTMS_ESP32S3_Current_REV8/`: `BTMS_ESP32S3_Current_REV8.ino`, `btms_config.h`, `measurement.h`, `secrets.example.h` |
| Migrasi database | `migrations/`: `004_research.sql`, `005_measurements.js`, `005_measurements.sql` |
| Pengukuran | `server/domain/`: `discharge.js`, `measurement.js`, `session-energy.js`. `server/pipeline/sensors.js`, `server/ingest/reject-log.js` |
| Analisis dan ekspor | `server/analysis/`: `research.js`, `resistance.js`. `server/export/`: `charts.js`, `key-results.js`, `measurements.js` |
| Pengolahan ulang | `server/processing/`: `reprocess.js`, `sessions.js`, `source.js`, `worker.js`. `server/routes/reprocess.js` |
| Layanan server | `server/runtime.js`, `server/storage/measurement-columns.js`, `server/util/disk.js`, `server/util/origin.js` |
| Dashboard | `public/css/fonts.css`, `public/fonts/` (`README.md` dan empat berkas `.woff2`), `public/js/diagnostics.js`, `public/js/events.js`, `public/js/pages/history.js`, `public/js/pages/reprocess.js` |
| Pengujian | `tests/fixtures/raw/s06_raw_frames.jsonl.gz`, `tests/helpers/firmware-codec.cpp`, `tests/helpers/frames.js`, `tools/test-loopback.js`. `tests/unit/`: `acquisition`, `calibrate`, `database-v5`, `firmware`, `measurement`, `protection-events`, `regression-real-data`, `reprocess`, `research`, `sensors`, `session-lifecycle` (semuanya `.test.js`) |
| Alat baris perintah | `tools/`: `calibrate.js`, `check-firmware.js`, `import-history.js`, `reprocess.js`, `run-simulator.js`, `sync-firmware.js` |
| Dokumentasi | 16 dokumen pada `docs/`, tercantum pada [README](../README.md) bagian 10 |

## 5. Persamaan yang digunakan

```text
Kompensasi R100    I_EST   = (I_raw − INA_ZERO_A) × [1 + (R_LOOP + R_EXTERNAL) / R100]
Penyamaan tanda    I_norm  = s × I_signed
Muatan (Ah)        Q       = Σ (I₁ + I₂) / 2 × Δt / 3600
Energi (Wh)        E       = Σ (P₁ + P₂) / 2 × Δt / 3600        P = V × I
C-rate             C       = |I| / 22
Estimasi SoC (%)   SoC     = SoC_awal − 100 × Q_net / 22
Beban wirewound    R_total = 3.3 / N        I = V / R_total      P_resistor = V² / 3.3
Selisih sensor     ΔI      = | |I_EST| − |I_JK| |                deviasi = 100 × ΔI / |I_JK|
Resistansi DC      R_est   = −ΔV / ΔI       berlabel ESTIMATED DC RESISTANCE
Jalur daya         R_jalur = (V_JK − V_INA) / I
```

| Lambang | Nilai atau arti |
|---|---|
| `R_EXTERNAL`, `R100`, `R_LOOP` | 0.00075 Ω, 0.100 Ω, 0.057153 Ω |
| `INA_ZERO_A` | −0.0054175 A |
| Pengali kompensasi | 1.579030 |
| `s` | +1 bila sensor membaca positif saat discharge, −1 bila negatif |
| `Δt` | Selisih `uptime_ms` dalam detik. Di atas 5 detik tidak diintegrasikan |
| `Q_net` | Muatan discharge dikurangi muatan charge |
| `N` | Jumlah resistor paralel |

Kompensasi dihitung satu kali dari arus bertanda asli, sebelum tandanya disamakan. Nilai yang sudah dikompensasi oleh firmware REV8 tidak dikompensasi lagi. Syarat dan batas setiap persamaan ada pada [DATA_PROCESSING_METHOD.md](DATA_PROCESSING_METHOD.md) dan [CURRENT_COMPENSATION_R100.md](CURRENT_COMPENSATION_R100.md).

## 6. Perubahan skema database

Skema naik dari versi 2 ke versi 5. Migrasi hanya menambah tabel dan kolom. Baris lama tidak diubah, dan cadangan dibuat otomatis lebih dahulu.

| Perubahan | Isi |
|---|---|
| Tabel `measurement_samples` | Tiga kanal arus, daya, muatan, energi, validitas, beban, dan mutu setiap sampel |
| Tabel `research_sessions` | Metadata lengkap dan status sesi |
| Tabel `calibration_profiles` | Model kompensasi yang pernah berlaku |
| Tabel `ingest_rejects` | Payload yang ditolak beserta alasannya |
| Kolom `current_method` pada `telemetry_samples` | Asal arus utama. Kosong berarti baris versi lama |
| 10 kolom pada `cell_readings` | Suhu mentah dan terfilter, status, alasan, penanda ragu, nilai ADC, kenaikan suhu, perubahan tegangan, sag, dan pemulihan |
| 5 kolom pada `protection_events` | Jenis, kategori, tingkat, penanda ragu, dan catatan penutup |
| View `v_measurements` | View baru untuk tiga kanal arus. Empat view lama diperluas |

Penjelasannya ada pada [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) dan [DATABASE_MIGRATION.md](DATABASE_MIGRATION.md).

## 7. Perubahan payload MQTT

| Skema | Firmware | Keadaan |
|---|---|---|
| 1 | ESP32-S3 REV7 | Tidak berubah dan tetap diterima. Kompensasi dihitung server |
| 2 | ESP32-S3 REV8 | Semua kolom REV7 dipertahankan dengan arti yang sama, ditambah kolom di bawah ini |

| Kelompok kolom baru | Kolom |
|---|---|
| Identitas | `schema_version`, `firmware_version`, `measurement_timestamp` |
| Arus | `ina_current_raw_a`, `ina_raw_valid`, `ina_raw_source`, `ina_current_compensated_a`, `ina_compensated_valid`, `pack_current_kind`, `current_sign_convention` |
| Daya | `ina_power_raw_w`, `ina_power_compensated_w` |
| Kalibrasi | `calibration_mode`, `calibration_version`, `calibration_gain`, `calibration_offset_a`, `calibration_verified`, `calibration_status`, `calibration_source` |
| Diagnostik | `can_bus_off`, `can_rx_mask`, `can_current_out_of_range`, `pack_voltage_valid`, `cell_voltage_valid_mask`, `ntc_adc_raw`, `ntc_adc_rail_low_mask`, `ntc_adc_rail_high_mask` |

Kanal yang gagal dikirim sebagai `null`, bukan nol. Frame CAN 0x100–0x107 tidak berubah, sedangkan Mega REV5 menambah 0x108 sampai 0x10A. Rinciannya ada pada [MQTT_SCHEMA.md](MQTT_SCHEMA.md) dan [CAN_PROTOCOL.md](CAN_PROTOCOL.md).

## 8. Perubahan dashboard

| Halaman | Perubahan |
|---|---|
| Semua halaman | Spanduk data basi, sensor terganggu, dan broker terputus. Nilai yang tidak tersedia ditulis `--`. Tampil tanpa internet dan pada layar ponsel |
| Ringkasan | Arus utama INA226 EST dengan label UNVERIFIED, serta kartu Diagnostik Komunikasi |
| Sel | Status setiap sel, sag, pemulihan, dan ketidakseimbangan |
| Termal | Status dan alasan setiap NTC, serta status kalibrasinya |
| Daya | INA226 mentah, INA226 EST, dan JK BMS berdampingan, lengkap dengan selisih, Ah, dan Wh setiap kanal |
| Proteksi | Alarm, gangguan sensor, dan trip dibedakan, masing-masing dengan waktu mulai dan selesai |
| Sesi | Pengaturan 2, 4, dan 6 wirewound, Pemeriksaan Awal, penanda **Beban masih diminta aktif**, titik validasi, dan Riwayat Sesi dengan filter serta pengolahan ulang |
| Analisis | Matriks rencana uji menurut jumlah wirewound, jarak sel, dan fluida. Perbandingan sesi memuat arus, dan sesi versi lama diberi keterangan |
| Database | Payload yang ditolak, sisa ruang disk, serta ekspor XLSX dan CSV |

Workbook setiap sesi berisi 15 lembar dan 13 grafik Excel. Lihat [EXCEL_EXPORT_GUIDE.md](EXCEL_EXPORT_GUIDE.md).

## 9. Hasil pengujian otomatis

| Kelompok | Hasil |
|---|---|
| Uji unit dan regresi | 208 lulus, 0 gagal |
| Sesi, MQTT, SQLite, proteksi, simulator, ekspor, dan server lengkap dengan broker lokal | Lulus |
| Dashboard di Chrome, 6 skenario | 0 galat JavaScript |
| Workbook di Excel 16 | 4,812 rumus, 0 galat |
| Aplikasi Flutter | 0 temuan analisis, 10 uji lulus |
| Migrasi salinan database, 253,619 sampel | Isi tabel lama identik, integritas `ok` |
| Pemindaian kredensial | 0 temuan |

Pengolahan ulang rekaman perangkat dengan polaritas `discharge_negative`:

| Sesi | INA226 mentah | INA226 EST | JK BMS | Versi 1 |
|---|---:|---:|---:|---:|
| S04 | 0.1605 Ah | 0.2532 Ah | 0.2508 Ah | 0 Ah |
| S05 | 7.4922 Ah | 11.8246 Ah | 11.8046 Ah | 0 Ah |
| S06 | 1.9436 Ah | 3.0671 Ah | 3.0717 Ah | 0 Ah |

Pada S06, jumlah trip berubah dari 136 menjadi 0. Kedekatan INA226 EST dengan JK BMS **bukan bukti ketelitian**, karena koefisiennya diturunkan dari JK BMS. Hasil lengkap dan cakupan ke-40 butir uji ada pada [TEST_REPORT.md](TEST_REPORT.md).

## 10. Hasil build

Server dan dashboard dijalankan langsung oleh Node.js, sehingga tidak memiliki langkah build.

| Bagian | Hasil |
|---|---|
| `npm install` pada klon baru | Berhasil dalam 12 detik tanpa Visual Studio |
| `npm start` pada klon baru | Berhasil dan tersambung ke broker |
| Firmware Mega REV5 | Berhasil dikompilasi: flash 16,590 byte (6 %), RAM 1,748 byte (21 %) |
| Firmware ESP32-S3 REV8 | Berhasil dikompilasi: flash 913,385 byte (69 %), RAM 49,148 byte (14 %) |
| Aplikasi Flutter untuk web | Berhasil |
| Aplikasi Flutter untuk Android dan Windows | **Belum dibangun.** Android SDK command-line tools dan Visual Studio belum terpasang di laptop |

Tidak ada firmware yang diunggah ke perangkat.

## 11. Fitur yang telah berhasil

Seluruh fitur berikut lulus pengujian otomatis. Kolom terakhir menunjukkan apakah fitur itu juga diuji dengan rekaman dari perangkat.

| Fitur | Hasil yang dibuktikan | Rekaman perangkat |
|---|---|---|
| Penerimaan payload REV7 | Payload perangkat terbaca. Pesan ganda, mundur, dan basi tidak ikut dihitung | Ya |
| Penerimaan payload REV8 | Seluruh kolom skema 2 terbaca | Belum ada |
| Tiga kanal arus | Mentah, EST, dan JK BMS terpisah dari penerimaan sampai Excel | Ya |
| Kompensasi R100 | Persamaan server sama dengan firmware dan HMI, tanpa kompensasi ganda | Ya |
| Integrasi Ah dan Wh | 10 A selama 1 jam menghasilkan 10 Ah dan 192 Wh. Data hilang tidak dijembatani | Ya |
| Penilaian enam NTC | TT01 dan TT04 pada S06 dikenali sebagai gangguan. Keempat sensor lain tidak terpengaruh | Ya |
| Trip per kejadian | S06 tidak lagi menghasilkan trip palsu | Ya |
| Sesi | Mulai, berhenti, mulai ulang, dan pemulihan setelah server mati | Tidak |
| Migrasi database | Database versi 1 dan 2 terbaca tanpa perubahan pada baris lama | Ya |
| Ekspor CSV dan Excel | Isi berkas sama dengan database | Ya |
| Pengolahan ulang | Hasil baru disimpan terpisah, berkas asli tidak berubah | Ya |
| Pemeriksaan beban | Arus, C-rate, daya, dan peringatan untuk 2, 4, dan 6 wirewound | Tidak |
| Pemisahan simulator | Data simulasi tidak masuk ke database pengujian | Tidak |

## 12. Fitur yang membutuhkan verifikasi hardware

| No. | Butir | Cara memeriksa | Diterima bila |
|---:|---|---|---|
| 1 | Polaritas INA226 | Pasang satu resistor selama 10–20 detik | Kedua sensor bernilai positif, tanpa peringatan arah bertentangan |
| 2 | Ketelitian arus | Bandingkan dengan alat ukur independen pada nol dan empat titik arus | Galat berada dalam batas yang ditetapkan sebelum pengukuran |
| 3 | Keenam NTC | Kalibrasi bersama pada 25 dan 45 °C, lalu periksa pada 35 °C | Galat setiap sensor pada 35 °C berada dalam batas yang ditetapkan |
| 4 | Discharge 4 dan 6 wirewound | Mulai dari 4 wirewound setelah sambungan dan rating diperiksa | JK BMS tidak memutus, dan suhu kabel, konektor, serta sel di bawah batas yang ditetapkan |
| 5 | Bit alarm dan trip JK BMS | Bandingkan dashboard dengan aplikasi JK saat alarm muncul. Jangan memicu alarm dengan membebani baterai berlebihan | Arti setiap bit sama |
| 6 | Mega REV5 dan ESP32-S3 REV8 | Unggah manual, lalu bandingkan dengan REV4 dan REV7 | Nilai pada dashboard sama, dan nilai ADC keenam NTC terkirim |
| 7 | HMI dengan REV8 | Bandingkan AC01 dan AC02 dengan halaman Daya | AC01 sama dengan INA226 EST, AC02 sama dengan JK BMS |
| 8 | Kapasitas 22 Ah | Discharge penuh pada arus rendah dari keadaan penuh | Muatan terukur mendukung nilai 22 Ah |
| 9 | Perekaman panjang | Rekam lebih dari satu jam dengan perangkat | Cakupan integrasi sekurangnya 95 % |
| 10 | Aplikasi pada ponsel Android | Pasang aplikasi pada ponsel | Kelima halaman menampilkan data server |

Dasar setiap butir ada pada [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md), sedangkan langkah kalibrasinya pada [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md).

## 13. Panduan menjalankan pada Windows

1. Pasang [Node.js](https://nodejs.org) 22.12 atau lebih baru.
2. Tutup server versi 1, karena kedua versi memakai port 3000.
3. Buka PowerShell pada folder `BTMS_V2`, lalu jalankan:

   ```powershell
   npm install
   Copy-Item .env.example .env
   npm start
   ```

4. Buka `http://localhost:3000`. Lencana kanan atas harus bertuliskan **Live · MQTT** ketika perangkat mengirim data.
5. Hentikan server dengan `Ctrl+C`.

Langkah `npm install` dan `Copy-Item` hanya diperlukan sekali. Bila PowerShell menolak `npm`, gunakan `npm.cmd`. Bila kedua versi harus berjalan bersamaan, isi `PORT=3001` pada `.env`, lalu buka `http://localhost:3001`.

Cara memakai data versi lama ada pada [README](../README.md) bagian 7, dan penyelesaian masalah pada [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## 14. Panduan rollback

| Tujuan | Langkah |
|---|---|
| Memakai versi 1 | Hentikan server ini, lalu jalankan `npm start` pada folder `btms-dashboard`. Program, database, dan cabang `main` versi 1 tidak diubah oleh revisi ini |
| Mengembalikan folder ini ke keadaan sebelum revisi | Bila database sudah dimigrasikan, kembalikan dahulu seperti di bawah. Setelah itu jalankan `git switch btms-v2-wirewound` dan `npm start` |
| Membatalkan satu perubahan | Jalankan `git revert <commit>`, lalu `npm test` |
| Mengembalikan firmware | Unggah kembali Mega REV4 dan ESP32-S3 REV7. Server menerima keduanya |
| Mengembalikan koefisien | Pasang kembali salinan blok `current.r100` yang lama, lalu mulai ulang server |

**Mengembalikan database:**

1. Hentikan server.
2. Pindahkan `btms.sqlite`, `btms.sqlite-wal`, dan `btms.sqlite-shm` ke folder arsip. Jangan menghapusnya.
3. Ganti nama cadangan `btms.v2-backup-….sqlite` menjadi `btms.sqlite`.
4. Jalankan program yang lama.

Langkah tersebut sudah dicoba pada salinan database. Jangan membuka database skema 5 dengan program lama. Akibatnya dijelaskan pada [DATABASE_MIGRATION.md](DATABASE_MIGRATION.md) bagian 5.

## 15. Checklist sebelum pengambilan data TA

**Rangkaian**

- [ ] Tegangan keenam sel terbaca, dan selisihnya saat istirahat kurang dari 50 mV.
- [ ] Sambungan jalur daya sudah dikencangkan. Resistansinya sekitar 20 mΩ atau lebih kecil.
- [ ] Batas OV, UV, OC, dan OT pada JK BMS sudah dicocokkan dengan lembar data sel.
- [ ] Rating resistor, kabel, konektor, dan sekring sesuai dengan arus dan daya pengujian.
- [ ] Pemutus manual dan alat pemadam berada dalam jangkauan.

**Sensor**

- [ ] TT01 dan TT04 sudah diperbaiki. Keenam NTC terbaca sah.
- [ ] Keenam NTC sudah dikalibrasi bersama, dan koefisien firmware sudah diperbarui. Bila belum, selisih suhu antarsel tidak dipakai sebagai hasil.
- [ ] Polaritas sudah diperiksa dengan satu resistor. INA226 dan JK BMS bernilai positif saat discharge.
- [ ] Arus INA226 sudah dibandingkan dengan alat ukur independen. Bila belum, arus dilaporkan sebagai estimasi.
- [ ] Nilai AC01 pada HMI sama dengan INA226 EST pada dashboard.

**Laptop dan server**

- [ ] Server versi 1 sudah ditutup.
- [ ] Pengisi daya tersambung, mode tidur mati, dan sisa disk lebih dari 5 GB.
- [ ] Lencana menampilkan **Live · MQTT**, bukan Simulasi.
- [ ] Broker memakai login, atau `ingest.allowedDeviceIds` sudah diisi.
- [ ] Folder `data` sudah dicadangkan ke disk lain.

**Sesi percobaan**

- [ ] Pengaturan Uji sudah diisi, dan setiap peringatan Pemeriksaan Awal sudah dipahami.
- [ ] Satu sesi pendek sudah direkam: diam 2 menit, beban 5 menit, lalu pemulihan.
- [ ] Cakupan integrasi sesi itu sekurangnya 95 %, dan workbook Excel dapat dibuka.
- [ ] Revisi firmware, foto rangkaian, dan SoC awal sudah dicatat.

Langkah pengujian selengkapnya ada pada [DISCHARGE_TEST_PROCEDURE.md](DISCHARGE_TEST_PROCEDURE.md).
