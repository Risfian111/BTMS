# Migrasi Database

Dokumen ini menjelaskan peningkatan database lama ke skema versi 5, pemeriksaannya, dan cara kembali ke versi sebelumnya.

> Migrasi berjalan otomatis satu kali saat server pertama kali membuka database lama. Cadangan utuh dibuat lebih dulu. **Tidak ada baris lama yang diubah atau dihapus.**

## 1. Versi skema

| Versi | Asal | Perubahan |
|---|---|---|
| 1 | Dashboard awal | Setiap sampel berupa dua kolom JSON |
| 2 | BTMS versi 1 terakhir (`btms-dashboard`) | Tabel terpisah untuk sampel, sel, sesi, event, dan payload asli |
| 4 | Pengembangan versi 2 | Tabel `research_sessions` dan indeks identitas sampel |
| 5 | Versi sekarang | Tabel `measurement_samples`, `calibration_profiles`, `ingest_rejects`, dan kolom tambahan |

Berkas `migrations/002` dan `migrations/003` adalah rancangan lama yang tidak dijalankan. Nomor 3 karena itu tidak dipakai.

Kolom yang ditambahkan pada tabel lama:

| Tabel | Kolom |
|---|---|
| `telemetry_samples` | `current_method` |
| `cell_readings` | `temperature_raw`, `temperature_filtered`, `temperature_status`, `temperature_reasons`, `temperature_uncertain`, `adc_raw`, `temperature_rise`, `voltage_change`, `voltage_sag`, `voltage_recovery` |
| `protection_events` | `event_type`, `category`, `severity`, `uncertain`, `end_note` |

Pada baris lama, semua kolom tambahan bernilai kosong. `current_method` yang kosong menandai arus INA226 mentah dengan tanda asli.

## 2. Urutan migrasi

1. Versi skema dibaca. Skema yang lebih baru daripada program ditolak tanpa perubahan.
2. Ruang disk diperiksa. Migrasi dibatalkan bila sisa ruang kurang dari ukuran database ditambah 128 MB.
3. Cadangan dibuat dengan `VACUUM INTO`, misalnya `btms.v2-backup-20261226T140501.sqlite` di folder yang sama. Waktu pada nama berkas adalah UTC.
4. Cadangan diperiksa dengan `quick_check` dan jumlah sampelnya dibandingkan dengan aslinya.
5. Seluruh perubahan skema dijalankan dalam satu transaksi, disusul pemeriksaan kunci asing.
6. Versi skema ditulis menjadi 5.

Bila satu langkah gagal, transaksi dibatalkan dan database tetap seperti semula. Setiap langkah aman dijalankan ulang.

## 3. Sebelum migrasi database nyata

1. Hentikan server lama dengan **Ctrl+C**. Pastikan tidak ada program lain yang membuka `btms.sqlite`.
2. Salin seluruh folder `data` ke disk lain.
3. Pastikan sisa disk paling sedikit dua kali ukuran `btms.sqlite`.
4. Lakukan percobaan pada salinan:

   ```powershell
   $env:BTMS_DATA_DIR = "D:\uji-migrasi"      # berisi salinan btms.sqlite
   npm start
   ```

5. Periksa halaman Database, Riwayat Sesi, dan satu berkas ekspor. Tutup jendela PowerShell itu agar pengaturan sementaranya hilang.
6. Setelah hasilnya sesuai, jalankan server dengan database sebenarnya.

Dashboard versi lama (`btms-dashboard`) memakai folder `data` sendiri. Menjalankan versi ini dari folder `BTMS_V2` tidak menyentuh database versi lama.

## 4. Hasil uji

Migrasi diuji pada salinan database penelitian tanggal 26 Desember 2026, bukan pada database aslinya:

| Pemeriksaan | Hasil |
|---|---|
| Sampel, pembacaan sel, payload asli | 253,619, 1,521,714, dan 253,619 baris |
| Event, sesi, perangkat | 169, 6, dan 2 baris |
| Isi tabel lama sebelum dan sesudah | identik (SHA-256) |
| `integrity_check` dan kunci asing | `ok`, 0 pelanggaran |
| Waktu migrasi | 2.4–3.8 s, atau 16 s saat disk sibuk |
| Ukuran cadangan dan database baru | 179 MB dan 195 MB |
| Dibuka kembali | 10–14 ms, tanpa cadangan kedua |

Pengujian otomatis mencakup migrasi dari versi 1 dan 2, pembukaan ulang tanpa migrasi kedua, migrasi ulang setelah database dibuka program lama, serta penolakan skema yang lebih baru.

## 5. Kembali ke versi sebelumnya

Database harus dikembalikan bersama programnya.

1. Hentikan server.
2. Pindahkan `btms.sqlite`, `btms.sqlite-wal`, dan `btms.sqlite-shm` ke folder arsip. Jangan menghapusnya, karena berisi data sesudah migrasi.
3. Ganti nama cadangan `btms.v2-backup-….sqlite` menjadi `btms.sqlite`.
4. Jalankan versi program yang lama.

Data yang direkam sesudah migrasi hanya ada di database baru dan CSV sesi. Database lama tidak memuatnya. Langkah ini sudah dicoba pada salinan database. Program lama menyala kembali dan jumlah sampelnya utuh.

> **Jangan membuka database skema 5 dengan program lama.** Program lama tidak menolaknya. Nomor versi ditulis ulang menjadi 2, lalu sampel berikutnya direkam sebagai arus mentah tanpa keterangan metode. Bila hal ini telanjur terjadi, data yang sudah ada tidak berubah. Program baru membuat cadangan lagi dan memigrasikannya ulang, sedangkan sampel dari program lama dikenali dari `current_method` yang kosong.

## 6. Memakai data dari versi lama

Ada dua cara memindahkan riwayat ke folder versi ini:

| Cara | Yang tersalin | Kapan dipakai |
|---|---|---|
| Perintah `history:copy` | CSV dan indeks sesi. Berkas yang sudah ada tidak ditimpa | Melihat riwayat di dashboard baru |
| Menyalin `btms.sqlite` saat kedua server berhenti | Seluruh isi database, termasuk payload asli | Pengolahan ulang yang lengkap |

Perintah pertama memerlukan lokasi folder `data` versi lama:

```powershell
npm run history:copy -- "..\btms-dashboard\data"
```

Bila ID sesi atau isi berkas bertentangan dengan yang sudah ada, penyalinan dibatalkan tanpa mengubah apa pun.

Payload asli diperlukan bila arus akan diolah ulang dengan teliti. CSV versi 1 kehilangan sekitar 20 % baris karena pembatasan laju penulisan. Database juga dapat dibaca langsung tanpa disalin ke folder ini:

```powershell
npm run reprocess -- --db "D:\arsip\btms.sqlite" --session S06 --ina-polarity discharge_negative
```

Berkas database pada perintah tersebut hanya dibaca.
