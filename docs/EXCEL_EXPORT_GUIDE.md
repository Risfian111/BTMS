# Panduan Ekspor Excel dan CSV

Dokumen ini menjelaskan cara mengunduh data, isi setiap lembar kerja, dan cara memakainya untuk Bab 4.

## 1. Pilihan unduhan

| Unduhan | Lokasi | Isi | Pakai untuk |
|---|---|---|---|
| **Excel sesi** | Halaman Sesi, Riwayat Sesi | 15 lembar dan 13 grafik dari satu sesi | Analisis dan laporan |
| **CSV Excel sesi** | Halaman Sesi, Riwayat Sesi | Seluruh kolom satu sesi, siap dibuka di Excel | Pemeriksaan cepat |
| **Excel (.xlsx)** dan **CSV** database | Halaman Database, kartu Sampel | Sampel menurut filter perangkat, sesi, dan waktu | Data di luar sesi, atau gabungan sesi |
| CSV asli | `data/logs/<nama sesi>.csv` | UTF-8 dengan pemisah koma dan titik desimal | Python, MATLAB, arsip |

Nama berkas mengikuti konfigurasi uji, misalnya `S07_2WR_3p3Ohm_19mm_ASE_R1_20261227_090000.xlsx`.

Ekspor boleh dilakukan saat pengujian berjalan. Perhitungannya dikerjakan terpisah, sehingga perekaman tidak terganggu. Sebagai acuan, sesi S06 dengan 1,242 sampel selesai dalam beberapa detik.

## 2. Isi workbook sesi

| Lembar | Isi | Rumus Excel |
|---|---|---|
| `01_Ringkasan` | Identitas, hasil utama, dan keterangan ekspor | - |
| `02_Metadata` | Semua parameter: beban, kapasitas, kalibrasi, polaritas, batas, SHA-256 sumber | - |
| `03_Raw_Data` | Salinan CSV asli tanpa perubahan | - |
| `04_Processed_Data` | Waktu, fase, tegangan pack, arus utama, C-rate, nilai teoritis beban, mutu | - |
| `05_Tegangan_Sel` | Enam tegangan, ΔV, simpangan baku, sag, dan pemulihan | - |
| `06_Temperatur_Sel` | Temperatur valid, mentah, terfilter, kenaikan, status, dan alasannya | - |
| `07_Arus_INA226_BMS` | Tiga kanal arus, selisih, deviasi, dan kalibrasi per sampel | Selisih dan deviasi |
| `08_Daya_Energi` | Daya, Ah, dan Wh per kanal serta cakupan integrasi | Daya discharge |
| `09_Analisis_Discharge` | Statistik setiap kanal menurut fase | Baris fase `ALL` |
| `10_Validasi_Sensor` | Titik validasi terhadap alat ukur | - |
| `11_Alarm_Proteksi` | Kejadian alarm, trip, dan gangguan | - |
| `12_Kualitas_Data` | Validitas, peringatan, dan status komunikasi per sampel | - |
| `13_Grafik` | 13 grafik Excel yang dapat disunting | - |
| `14_Keterangan` | Metode, persamaan, dan batas tafsir | - |
| `15_Resistansi_DC` | ESTIMATED DC RESISTANCE pada setiap langkah beban | ΔI, ΔV, dan resistansi |

Lembar yang memuat rumus menghitung ulang nilainya di Excel, sehingga hasil aplikasi dapat diperiksa. Pada pemeriksaan dengan Excel 16, selisih relatif terbesar antara aplikasi dan Excel adalah 7 × 10⁻¹³.

Warna judul kolom: biru untuk angka, hijau untuk waktu, abu-abu untuk teks dan status.

## 3. Grafik

`13_Grafik` berisi grafik XY terhadap waktu sejak awal sesi:

1. Tegangan pack INA226 dan JK BMS
2. C-rate aktual
3. Tegangan enam sel
4. Ketidakseimbangan sel (ΔV)
5. Temperatur enam sel tervalidasi
6. Rentang temperatur (ΔT)
7. Arus ternormalisasi: INA226 mentah, INA226 EST, dan JK BMS
8. Selisih magnitudo arus
9. Deviasi terhadap JK BMS pada discharge stabil
10. Daya discharge
11. Kapasitas discharge kumulatif
12. Energi discharge kumulatif
13. Alarm dan gangguan sensor

Grafiknya asli Excel. Judul, sumbu, dan warna dapat diubah, lalu disalin ke Word. Kanal tanpa data sah tidak menghasilkan titik, dan namanya diberi keterangan "tanpa data sah".

## 4. Kolom penting

| Kolom | Arti |
|---|---|
| `elapsed_s` | Detik sejak sesi dimulai |
| `timestamp`, `timestamp_wib` | Waktu terima server, UTC dan WIB |
| `phase` | Fase pengujian. Lihat [DATA_PROCESSING_METHOD.md](DATA_PROCESSING_METHOD.md), bagian 9 |
| `current_A`, `current_method` | Arus utama dan asalnya. Discharge positif |
| `ina_raw_normalized_a` | INA226 mentah, masih terpengaruh R100 |
| `ina_est_normalized_a` | INA226 EST |
| `bms_current_normalized_a` | JK BMS |
| `*_signed_a` | Tanda asli sensor |
| `calibration_status` | `UNVERIFIED` sampai kalibrasi disetujui |
| `coverage_pct` | Persentase durasi yang terintegrasi |
| `temp_C1` … `temp_C6` | Temperatur valid |
| `temp_raw_c1` … `temp_raw_c6` | Temperatur dari perangkat, termasuk yang ditolak |

**Sel kosong berarti tidak tersedia, bukan nol.** Jangan mengisi sel kosong dengan nol, karena rata-rata dan grafik akan salah.

## 5. Pemakaian untuk Bab 4

| Kebutuhan | Sumber |
|---|---|
| Kurva tegangan dan arus | Grafik 1 dan 7 |
| Kapasitas dan energi | `01_Ringkasan` dan `08_Daya_Energi`. Cantumkan cakupan integrasi |
| C-rate aktual | `09_Analisis_Discharge`, metrik `c_rate_actual`, fase `STABLE_DISCHARGE` |
| Perbandingan INA226 dan JK BMS | `09_Analisis_Discharge`, fase `STABLE_DISCHARGE`, kolom bias, MAE, RMSE, dan MAPE |
| Galat terhadap alat ukur | `10_Validasi_Sensor` dan baris fase `MANUAL` pada `09_Analisis_Discharge` |
| Ketidakseimbangan sel | Grafik 4 dan `05_Tegangan_Sel` |
| Temperatur sel | Grafik 5 dan 6, setelah NTC dikalibrasi ulang |
| Kejadian proteksi | `11_Alarm_Proteksi` |
| Metode pengolahan | `14_Keterangan` dan `02_Metadata` |

Rata-rata antarulangan dihitung dari **hasil setiap sesi**, bukan dari gabungan seluruh sampel.

## 6. Membuka CSV di Excel

- Gunakan tombol **CSV Excel** atau **CSV** pada dashboard. Berkas itu memakai UTF-16 dengan pemisah tab, sehingga langsung terbagi dalam kolom pada pengaturan wilayah Indonesia maupun Inggris.
- CSV asli di `data/logs` memakai pemisah koma dan titik desimal. Pada Excel berwilayah Indonesia, buka lewat **Data → From Text/CSV**, bukan dengan klik ganda.
- Jangan menyimpan ulang CSV asli dari Excel. Excel dapat mengubah format waktu dan membulatkan angka. Bekerjalah pada salinan.

## 7. Sesi dari versi lama

CSV versi 1 tidak mencatat arah arus dan validitas sensor. Workbook sesi lama karena itu berstatus `LEGACY_UNVERIFIED` dan hanya mengisi `03_Raw_Data`. Untuk memperoleh hasil lengkap:

1. Buka sesi pada Riwayat Sesi, lalu gulir ke **Pengolahan ulang**.
2. Pilih tanda INA226 saat discharge. Untuk S04, S05, dan S06 tandanya negatif.
3. Pilih kompensasi, tuliskan alasannya, lalu tekan **Olah ulang sesi ini**.
4. Unduh workbook dari daftar hasil. Statusnya REPROCESSED.

## 8. Batas

- Satu lembar memuat paling banyak 1,048,576 baris. Ekspor database yang lebih panjang dilanjutkan ke lembar `Data (2)`.
- Statistik untuk fase selain `ALL`, serta seluruh MAPE, dihitung aplikasi dan ditulis sebagai angka.
- Selang kepercayaan 95 % sengaja dikosongkan untuk deret waktu. Alasannya ada pada `14_Keterangan`.
- Workbook diperiksa dengan Excel 16 di Windows. LibreOffice dan Google Sheets belum diperiksa.
