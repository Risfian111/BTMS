# Integritas Data Penelitian

Dokumen ini menetapkan aturan agar setiap angka pada laporan dapat ditelusuri sampai ke payload aslinya.

## 1. Prinsip

1. Data mentah tidak diubah, tidak dihapus, dan tidak ditimpa.
2. Nilai yang gagal ditulis kosong beserta alasannya. Nilai itu tidak diganti nol, nilai sebelumnya, atau rata-rata.
3. Data mentah, terkompensasi, tervalidasi, dan terhitung disimpan terpisah.
4. Setiap hasil menyebut metode, versi kalibrasi, dan status verifikasinya.
5. Data simulator tidak pernah bercampur dengan data pengujian.
6. Selisih terhadap JK BMS dilaporkan sebagai selisih antarsensor, bukan galat.

## 2. Rantai penelusuran

| Pertanyaan | Tempat jawabannya |
|---|---|
| Apa yang benar-benar dikirim perangkat? | `raw_frames.payload`, kolom `raw_mqtt_json` pada CSV |
| Arus ini dari sensor mana? | `current_method` |
| Koefisien apa yang dipakai? | `calibration_profiles`, `calibration_version` per sampel |
| Apakah sudah diverifikasi? | `calibration_status`, `calibrationVerified` pada metadata sesi |
| Mengapa nilai ini kosong? | `warnings`, `temperature_reasons`, kolom `valid_*` |
| Payload apa yang tidak dipakai? | `ingest_rejects` |
| Berapa data yang hilang? | `coverage_pct`, `missing_s`, `gap_count`, `lost_frames` |
| Parameter apa yang berlaku? | `research_sessions.metadata_json`, baris awal CSV, `02_Metadata` |
| Versi pengolahan mana? | `processing_version` |
| Apakah berkas sumber berubah? | SHA-256 pada `02_Metadata` dan `manifest.json` |

## 3. Status data

| Status | Arti | Pemakaian |
|---|---|---|
| `PROCESSED` | Dihitung dari sesi yang direkam versi ini | Dapat dianalisis sesuai mutunya |
| `REPROCESSED` | Dihitung ulang dari data lama dengan parameter yang dinyatakan | Dapat dianalisis. Sertakan manifest |
| `LEGACY_UNVERIFIED` | Data versi lama yang belum diolah ulang | Jangan dipakai untuk hasil akhir |
| `SIMULASI` | Data buatan | Hanya untuk mencoba perangkat lunak |
| `UNVERIFIED` | Model kompensasi atau kalibrasi belum diperiksa | Laporkan sebagai estimasi |

## 4. Data yang sudah ada

| Sesi | Waktu (WIB) | Sampel | Keadaan |
|---|---|---:|---|
| S01, S02 | 23 Oktober 2026 | - | Simulasi. Jangan dipakai |
| S03 | 19 Desember 2026, 12:22 | 18 | Tanpa beban |
| S04 | 19 Desember 2026, 14:45 | 115 | Beban sekitar 3 menit. TT04 kosong, TT01 mengambang |
| S05 | 20 Desember 2026, 20:05 | 3,101 | Discharge 52 menit. TT01 tertahan di 54–56 °C |
| S06 | 25 Desember 2026, 17:20 | 1,242 | Discharge sekitar 18 menit. TT01 dan TT04 tidak sah |

Hal yang perlu disebutkan bila data ini dipakai:

- **Muatan dan energi versi lama bernilai nol** untuk S03–S06, karena penghitungnya tidak pernah diaktifkan saat sesi dimulai. Gunakan hasil pengolahan ulang.
- **INA226 bertanda negatif** pada S04, S05, dan S06. Pilih `discharge_negative` saat mengolah ulang.
- **C-rate pada nama berkas S04–S06 adalah rencana lama**, bukan arus yang terjadi. S06 berlabel 0.4C, sedangkan arus terukurnya sekitar 10 A atau 0.46C.
- **Database utama versi lama memuat data simulator** pada tanggal 28–31 Oktober, 27 November, 1–4 Desember, dan 22–24 Desember 2026, dengan perangkat bernama `simulator`. Data ini tidak dihapus. Saring dengan `device_id = 'BTMS_ESP32S3'`.
- Pengujian EBD-A20H memakai susunan yang berbeda dan tidak boleh dikompensasi dengan koefisien sekarang.

Hasil pengolahan ulang (polaritas `discharge_negative`):

| Sesi | INA226 mentah | INA226 EST | JK BMS | Hasil versi lama |
|---|---:|---:|---:|---:|
| S04 | 0.1605 Ah | 0.2532 Ah | 0.2508 Ah | 0 Ah |
| S05 | 7.4922 Ah | 11.8246 Ah | 11.8046 Ah | 0 Ah |
| S06 | 1.9436 Ah | 3.0671 Ah | 3.0717 Ah | 0 Ah |

Kesesuaian INA226 EST dan JK BMS pada tabel ini **bukan** bukti ketelitian, karena koefisiennya diturunkan dari JK BMS.

## 5. Sebelum, selama, dan sesudah pengujian

**Sebelum**

- Ikuti [DISCHARGE_TEST_PROCEDURE.md](DISCHARGE_TEST_PROCEDURE.md).
- Catat revisi firmware, foto rangkaian, dan perubahan sejak pengujian terakhir.

**Selama**

- Jangan mengubah konfigurasi, kabel, atau firmware.
- Catat kejadian di luar sistem, misalnya kipas mati atau beban disentuh, pada buku catatan beserta waktunya.

**Sesudah**

- Salin folder `data` ke dua tempat yang berbeda pada hari yang sama.
- Simpan CSV asli, workbook, foto, dan buku catatan dalam satu folder per sesi.
- Jangan menyunting CSV asli. Pengolahan tambahan dilakukan pada salinan dengan nama berbeda.

## 6. Mengecualikan data

Data boleh dikecualikan hanya dengan alasan yang ditetapkan sebelum melihat hasilnya dan ditulis dalam laporan, misalnya:

- sensor berstatus `SENSOR_FAULT` atau `SENSOR_STALE`;
- cakupan integrasi di bawah batas yang ditetapkan;
- arah arus kedua sensor bertentangan;
- sesi diakhiri dini karena gangguan alat.

Sebutkan jumlah sampel atau sesi yang dikecualikan. Jangan mengecualikan data karena hasilnya tidak sesuai harapan.

## 7. Repositori

- Repositori GitHub proyek ini **bersifat publik**. Jangan menyimpan kata sandi, `.env`, `secrets.h`, atau firmware yang memuat kata sandi WiFi.
- Folder `data/` diabaikan Git, kecuali beberapa berkas arsip lama. Pencadangan data tidak boleh mengandalkan Git.
- `tests/fixtures` memuat data S04–S06 yang asli untuk pengujian otomatis. Isinya tidak boleh diubah.
