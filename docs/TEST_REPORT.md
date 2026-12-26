# Laporan Pengujian

Laporan ini memuat hasil pengujian perangkat lunak versi 2.1.0 pada 26 Desember 2026.

> **Seluruh hasil di sini berasal dari pengujian perangkat lunak.** Data perangkat yang dipakai adalah rekaman pengujian S04, S05, dan S06. Tidak ada firmware yang dipasang dan tidak ada pengujian dengan baterai atau beban selama revisi ini. Bagian 9 memuat daftar yang masih harus diuji pada perangkat.

## 1. Ringkasan

| Kelompok | Perintah | Hasil |
|---|---|---|
| Uji unit dan regresi | `npm run test:pipeline` | 208 uji lulus, 0 gagal |
| Jalur sesi sampai CSV | `npm run test:pipeline` | lulus |
| Adaptor MQTT dan SQLite | `npm run test:mqtt` | lulus |
| Proteksi | `npm run test:protection` | 11 uji lulus |
| Pemisahan simulator | `npm run test:sim-db` | lulus |
| Ekspor CSV dan Excel | `npm run test:export` | 14 uji lulus, ditambah uji format CSV |
| Server lengkap dengan broker lokal | `npm run test:loopback` | lulus |
| Parameter dan kompilasi firmware | `npm run test:firmware` | lulus, tanpa flashing |
| Tampilan dashboard di Chrome | 6 skenario | 0 galat JavaScript, 0 permintaan gagal |
| Workbook di Excel 16 | pembukaan dan hitung ulang | 0 galat rumus |
| Aplikasi Flutter | `flutter analyze`, `flutter test`, `flutter build web` | 0 temuan, 10 uji lulus, build web berhasil |
| Pemasangan dari nol | klon baru, `npm install`, `npm start`, `npm test` | lulus tanpa Visual Studio |
| Kredensial pada repositori | pemindaian seluruh berkas | 0 temuan |

**Lingkungan:** Windows 11, Node.js 24.11.1, npm 11.6.2, Chrome, Excel 16, Arduino CLI 1.4.1 (AVR 1.8.7, ESP32 3.3.8), Flutter 3.41.4.

Setiap pengujian memakai folder dan database sementara serta broker lokal. Tidak ada pesan yang dikirim ke broker atau topic perangkat.

## 2. Cakupan pengujian otomatis

| No. | Yang diuji | Berkas uji |
|---:|---|---|
| 1 | Payload MQTT lama (REV7) | `acquisition`, `regression-real-data` |
| 2 | Payload MQTT baru (skema 2) | `acquisition`, `measurement` |
| 3–5 | Arus bertanda, discharge positif, charge negatif | `measurement`: empat kombinasi polaritas |
| 6 | Kompensasi R100 | `measurement`, `firmware` |
| 7 | Pencegahan kompensasi ganda | `acquisition`, `measurement`, `reprocess` |
| 8 | Validitas arus | `measurement` |
| 9 | Tegangan shunt tidak sah | `acquisition` |
| 10 | Arus di luar rentang | `measurement` |
| 11 | `seq` kembali ke 0 | `acquisition`, `database-v5`, `firmware` |
| 12 | Sambung ulang MQTT | `tools/test-loopback.js` |
| 13–14 | Pesan ganda dan waktu mundur | `acquisition`, `ingest-dedupe`, `database-v5` |
| 15–17 | Mulai, berhenti, dan mulai ulang sesi | `session-lifecycle`, `database-v5`, `tools/test-integration.js` |
| 18–19 | Integrasi Ah dan Wh | `domain` (10 Ah dan 192 Wh), `acquisition` (3,601 titik) |
| 20–21 | Celah integrasi dan data hilang | `domain`, `acquisition`, `tools/test-loopback.js` |
| 22–23 | Migrasi dan pembacaan database lama | `database-v5`, `acquisition`, `tools/test-database.js` |
| 24–25 | Ekspor CSV dan Excel | `tools/test-csv-export.js`, `tools/test-export.js` |
| 26–27 | Lonjakan suhu dan sensor terlepas | `acquisition`, `sensors` |
| 28 | Nol hasil ukur dibedakan dari data kosong | `measurement`, `database-v5` |
| 29–31 | Trip perkiraan, trip terkonfirmasi, debounce alarm | `protection-events`, `tools/test-protection.js` |
| 32 | Jumlah trip per kejadian | `acquisition`, `regression-real-data` |
| 33–35 | Resistansi beban, C-rate, dan kapasitas | `acquisition`, `research` |
| 36 | Batas CAN pada enam wirewound | `firmware`, `measurement` |
| 37 | Sensor tidak sah disimpan `NULL` | `database-v5`, `measurement` |
| 38 | Tetap berjalan tanpa HMI | `acquisition`, `firmware` |
| 39 | Pemisahan data simulator | `acquisition`, `tools/test-simulator-database.js` |
| 40 | Data asli tidak berubah | `acquisition`, `reprocess`, `tools/test-export.js` |

Nama tanpa folder merujuk pada `tests/unit/<nama>.test.js`.

## 3. Regresi dengan rekaman data perangkat

Payload asli S04–S06 dijalankan ulang melalui program ini dengan polaritas `discharge_negative`.

| Sesi | Sampel terpakai | INA226 mentah | INA226 EST | JK BMS | Versi 1 |
|---|---:|---:|---:|---:|---:|
| S04 | 115 dari 115 | 0.1605 Ah | 0.2532 Ah | 0.2508 Ah | 0 Ah |
| S05 | 3,101 dari 3,101 | 7.4922 Ah | 11.8246 Ah | 11.8046 Ah | 0 Ah |
| S06 | 1,242 dari 1,242 | 1.9436 Ah | 3.0671 Ah | 3.0717 Ah | 0 Ah |

| Energi | INA226 mentah | INA226 EST | JK BMS |
|---|---:|---:|---:|
| S05 | 126.60 Wh | 199.81 Wh | 202.52 Wh |
| S06 | 36.474 Wh | 57.557 Wh | 58.856 Wh |

Acuan untuk INA226 mentah dan JK BMS dihitung terpisah dari kode yang diuji. Hasil lain dari S06:

- Jumlah trip menjadi **0**. Versi 1 mencatat 136, padahal tidak ada pemutusan.
- TT01 dan TT04 tidak pernah dinyatakan sah. Keempat sensor lain tidak terganggu.
- Pada discharge stabil, INA226 EST 10.065 A dan JK BMS 10.090 A. Bias −0.025 A dan MAPE 0.34 %.
- Bila polaritas sengaja dipilih keliru, program menandai arah yang bertentangan dan tidak menghasilkan muatan palsu.

Kedekatan INA226 EST dan JK BMS menunjukkan bahwa perhitungannya konsisten. Hal ini **bukan bukti ketelitian**, karena koefisiennya diturunkan dari JK BMS.

## 4. Migrasi database

Migrasi dijalankan pada **salinan** database penelitian. Database aslinya tidak dibuka untuk ditulis.

| Pemeriksaan | Hasil |
|---|---|
| Jumlah sampel, pembacaan sel, payload asli | 253,619, 1,521,714, dan 253,619 |
| Isi tabel lama sebelum dan sesudah | identik (SHA-256) |
| Pemeriksaan integritas dan kunci asing | `ok`, 0 pelanggaran |
| Waktu | 2.4–3.8 s |
| Pengembalian ke program versi lama | program lama menyala, jumlah sampel utuh |

## 5. Firmware

Kompilasi dilakukan tanpa memasang program ke perangkat.

| Firmware | Flash | RAM |
|---|---|---|
| Mega REV5 | 16,590 byte (6 %) | 1,748 byte (21 %) |
| ESP32-S3 REV8 | 913,385 byte (69 %) | 49,148 byte (14 %) |

Fungsi konversi CAN dan kompensasi pada firmware juga dikompilasi di laptop dan diuji otomatis:

- Konversi CAN diperiksa untuk arus positif, negatif, nol, batas int16, dan enam wirewound.
- Persamaan R100 pada firmware memberi hasil yang sama dengan server, baik untuk arus positif maupun negatif.
- Kanal yang hilang atau di luar rentang dikirim kosong, bukan nol.

## 6. Tampilan dashboard

Dashboard dijalankan di Chrome dengan broker lokal dan rekaman S06.

| Skenario | Yang diperiksa |
|---|---|
| Sesi berjalan | Pemeriksaan beban, semua halaman, dan nilai langsung |
| Sesi selesai | Titik validasi, ringkasan, rincian sesi, analisis, dan database |
| Tema dan ukuran layar | Tema gelap, data basi, dan lebar 400 piksel tanpa luapan |
| Arah arus bertentangan | Peringatan tampil dan Ah INA226 tidak bertambah |
| Riwayat | Sesi versi lama, pengolahan ulang, dan unduhan hasil |
| Broker terputus | Lencana, spanduk, dan penyambungan kembali tanpa memulai ulang server |

Semua skenario selesai tanpa galat JavaScript, tanpa jawaban HTTP 400 ke atas, dan tanpa permintaan ke internet.

## 7. Excel

Workbook S06 (1,242 baris) dibuka dan dihitung ulang dengan Excel 16.

| Pemeriksaan | Hasil |
|---|---|
| Lembar dan grafik | 15 lembar dan 13 grafik |
| Rumus | 4,812 rumus, 0 galat |
| Selisih relatif terbesar antara aplikasi dan Excel | 6.84 × 10⁻¹³ |

## 8. Kinerja

| Ukuran | Hasil |
|---|---|
| Penulisan satu sampel ke SQLite | 0.35 ms |
| Pertumbuhan database | 1,746 byte per sampel, sekitar 6 MB per jam |
| Jawaban `/api/health` selama ekspor dan pengolahan ulang | paling lama 91 ms |

## 9. Belum diuji

Butir berikut memerlukan perangkat dan **belum boleh dianggap berhasil**:

1. Pemasangan Mega REV5 dan ESP32-S3 REV8, termasuk kecocokan REV5 dengan REV7 pada bus CAN.
2. Tampilan Nextion dengan data REV8.
3. Polaritas INA226 pada rangkaian yang sekarang.
4. Ketelitian arus terhadap alat ukur independen.
5. Discharge dengan 4 dan 6 wirewound.
6. Trip JK BMS yang sebenarnya, serta arti tiap bit alarmnya.
7. Kalibrasi keenam NTC pada suhu di atas 29 °C.
8. Kapasitas 22 Ah.
9. Perekaman lebih dari satu jam tanpa henti dengan perangkat.
10. Aplikasi pada ponsel Android dan desktop Windows.

## 10. Mengulang pengujian

```powershell
npm install
npm test                 # seluruh pengujian perangkat lunak
npm run test:firmware    # memerlukan Arduino CLI, beberapa menit
```
