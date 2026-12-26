# Pemecahan Masalah

Dokumen ini membantu menemukan penyebab gangguan berdasarkan gejala yang tampak. Mulailah dari bagian 1, lalu buka bagian yang sesuai.

## 1. Pemeriksaan pertama

1. Baca lencana koneksi di kanan atas dashboard.

   | Lencana | Arti | Tindakan |
   |---|---|---|
   | Live · MQTT | Data perangkat diterima | - |
   | Live · Simulasi | Data buatan | Hentikan server, lalu jalankan `npm start` tanpa `SIM=1` |
   | Menghubungkan broker | Server sedang mencoba tersambung | Tunggu beberapa detik |
   | Broker MQTT terputus | Laptop tidak dapat mencapai broker | Bagian 3.1 |
   | Menunggu data MQTT | Broker tersambung, data belum datang | Bagian 3.2 |
   | Data basi · N dtk | Data pernah datang lalu berhenti lebih dari 5 detik | Bagian 3.2 |
   | Server terputus | Halaman web tidak terhubung ke server | Periksa jendela PowerShell tempat server berjalan |

2. Baca pesan pada jendela PowerShell. Setiap baris memuat waktu, tingkat, dan modul.
3. Buka `http://localhost:3000/api/health` untuk melihat keadaan koneksi, database, dan sesi.
4. Buka `http://localhost:3000/api/diagnostics` untuk melihat jumlah paket hilang, duplikat, dan payload yang ditolak.

Angka yang tampil saat data basi adalah nilai terakhir, bukan kondisi sekarang. Jangan mengambil keputusan keselamatan dari angka tersebut.

## 2. Server tidak menyala

| Pesan atau gejala | Penyebab | Tindakan |
|---|---|---|
| `port 3000 sudah dipakai…` | Server lain masih berjalan | Tutup jendela server lama, atau isi `PORT=3001` di `.env` |
| `[config] …` | Nilai pada `config/system.json` tidak sah atau saling bertentangan | Baca pesannya. Kembalikan nilai terakhir yang benar |
| `Gagal membaca system.json: …` | Penulisan JSON salah, misalnya kurang koma | Perbaiki pada posisi yang disebutkan |
| `Cannot find module …` | Paket belum terpasang | Jalankan `npm install` pada folder proyek |
| `node-gyp rebuild` atau `Could not find any Visual Studio installation` saat `npm install` | npm mencoba mengompilasi paket yang sebenarnya sudah membawa berkas biner. Biasanya karena berkas `.npmrc` proyek tidak ikut tersalin | Pastikan `.npmrc` berisi `ignore-scripts=true` ada di folder proyek, hapus folder `node_modules`, lalu ulangi `npm install` |
| `Unsupported engine` atau galat saat memuat modul | Versi Node.js di bawah 22.12 | Pasang Node.js versi LTS terbaru, lalu ulangi `npm install` |
| `npm.ps1 cannot be loaded` | PowerShell melarang skrip | Pakai `npm.cmd install` dan `npm.cmd start` |
| `Skema lebih baru, migrasi dibatalkan` | Database sudah dipakai program yang lebih baru | Jalankan versi program terbaru |
| `Ruang disk tidak cukup untuk cadangan database …` | Sisa disk kurang untuk cadangan migrasi | Kosongkan disk. Database tidak berubah |

Database rusak atau tidak dapat dibuka: jangan menghapus berkasnya. Salin `data/btms.sqlite` beserta berkas `-wal` dan `-shm` ke tempat lain, lalu ikuti bagian pemulihan pada [DATABASE_MIGRATION.md](DATABASE_MIGRATION.md).

## 3. Data tidak masuk

### 3.1 Broker tidak terhubung

Log menampilkan `mqtt` diikuti kode kesalahan.

| Kode | Arti | Tindakan |
|---|---|---|
| `ENOTFOUND` | Nama broker tidak ditemukan | Periksa koneksi internet dan ejaan `MQTT_URL` |
| `ECONNREFUSED` | Broker menolak port tersebut | Periksa port. Tanpa TLS 1883, dengan TLS 8883 |
| `ETIMEDOUT` atau `koneksi gagal` | Tidak ada jawaban | Jaringan kampus sering menutup port 1883. Coba hotspot ponsel |
| Kode 4 atau 5 | Login broker salah | Periksa `MQTT_USERNAME` dan `MQTT_PASSWORD` di `.env` |

Server mencoba tersambung kembali secara otomatis. HMI tetap bekerja selama broker terputus, tetapi data pada selang itu tidak tersimpan karena ESP32-S3 tidak memiliki penyimpanan sementara.

### 3.2 Broker terhubung, data tidak datang

Periksa berurutan:

1. **ESP32-S3** menyala dan tersambung ke WiFi. Lihat Serial Monitor.
2. **Topic** pada firmware sama dengan `MQTT_TOPIC`. Topic bawaan adalah `btms/its/cahyo/telemetry/raw`.
3. **CAN** hidup. ESP32-S3 REV7 hanya mengirim data setelah menerima siklus delapan frame yang lengkap. Bila Mega mati atau CAN terputus, data akan basi walaupun WiFi baik.
4. **Payload ditolak.** Buka halaman Database, bagian **Payload yang Ditolak**. Artinya ada pada bagian 11.
5. **Mode yang aktif** bukan serial. `BTMS_SOURCE` di `.env` harus kosong atau `mqtt`.

### 3.3 Paket hilang atau tersendat

- Jumlah frame hilang ada pada kartu **Diagnostik Komunikasi** di halaman Ringkasan dan pada `/api/diagnostics`.
- Celah lebih dari 5 detik tidak diintegrasikan. Waktunya masuk ke "data hilang" dan cakupan sesi turun.
- Dekatkan ESP32-S3 ke titik akses dan pakai jaringan khusus pengujian.
- Peringatan **Dua perangkat mengirim ke topic yang sama** berarti ada perangkat atau simulator lain pada topic itu. Matikan salah satunya, atau isi `ingest.allowedDeviceIds`.

## 4. Arus, tegangan, dan energi

| Gejala | Kemungkinan penyebab | Tindakan |
|---|---|---|
| "Arah bertentangan" | Kabel sense shunt terbalik terhadap konfigurasi | Tukar kabel sense, atau ubah `current.polarity.ina`. Lihat bagian 4.1 |
| Arus mentah sekitar 37 % lebih rendah daripada JK BMS | Pengaruh rangkaian R100 | Bukan kerusakan. Pakai INA226 EST. Lihat [CURRENT_COMPENSATION_R100.md](CURRENT_COMPENSATION_R100.md) |
| INA226 EST berbeda lebih dari 2 % dari JK BMS | Kabel sense, sambungan, atau koefisien berubah | Hentikan pengujian, periksa sambungan, lalu ikuti [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md) |
| Arus tidak nol saat tanpa beban | Offset atau beban kecil masih terpasang | Lepas beban. Offset di bawah 0.1 A tidak diintegrasikan |
| "Model kompensasi perangkat berbeda…" | Koefisien firmware tidak sama dengan `config/system.json` | Jalankan `node tools/sync-firmware.js --check`, lalu samakan sebelum merekam |
| "Tegangan shunt di luar rentang shunt" | Kabel sense lepas atau arus di atas 100 A | Hentikan beban dan periksa kabel sense |
| "Arus mentah melampaui rentang int16…" | Arus mentah di atas 32.767 A pada CAN 0x103 | Server memakai tegangan shunt CAN 0x104. Nilai 0x103 tidak dipakai |
| Tegangan INA226 kosong, tegangan pack tetap ada | INA226 tidak terbaca | Tegangan pack diambil dari jumlah enam sel JK BMS dan diberi keterangan |
| V_INA226 jauh lebih rendah dari V_JK saat berbeban | Resistansi kabel dan sambungan | Hitung `(V_JK − V_INA) / I`. Nilai wajar pada susunan ini sekitar 20 mΩ |

### 4.1 Memperbaiki polaritas

1. Pastikan baterai benar-benar sedang discharge.
2. Lihat tanda arus mentah pada halaman Daya.
3. Bila tandanya negatif, isi `"ina": "discharge_negative"` pada `current.polarity` di `config/system.json`.
4. Mulai ulang server saat tidak ada sesi berjalan.
5. Periksa kembali dengan satu resistor. Kedua sensor harus menunjukkan **DISCHARGING**.

Jangan memutar kabel sense dan konfigurasi sekaligus, karena hasilnya kembali terbalik.

### 4.2 Ah dan Wh tidak bertambah

| Periksa | Penjelasan |
|---|---|
| Sesi sedang berjalan | Muatan dan energi hanya dihitung selama sesi |
| Arah arus | Muatan discharge hanya bertambah saat DISCHARGING. Arus pengisian masuk ke penghitung terpisah |
| Tidak ada "Arah bertentangan" | Kanal INA226 dikeluarkan dari integrasi sampai arahnya benar. Kanal JK BMS tetap dihitung |
| Arus di atas 0.1 A | Di bawah nilai itu dianggap nol |
| Tegangan pack tersedia | Wh memerlukan tegangan. Bila kosong, hanya Ah yang bertambah |

## 5. Suhu

| Keterangan di dashboard | Arti | Tindakan |
|---|---|---|
| ADC di batas atas, periksa kabel putus | Sensor atau kabel terbuka | Periksa konektor dan kabel kanal itu |
| ADC di batas bawah, periksa hubung singkat | Kabel sensor terhubung singkat | Ukur resistansi NTC setelah kabel dilepas dari Mega. Sekitar 10 kΩ pada 25 °C |
| di luar rentang sah | Nilai tidak mungkin secara fisik | Periksa kabel dan resistor pembagi 10 kΩ |
| lonjakan tidak wajar | Perubahan terlalu cepat | Periksa sambungan yang goyang dan jarak kabel dari jalur daya |
| jauh dari sensor lain | Berbeda jauh dari kelima sensor lain | Bandingkan dengan termometer |
| berulang kali tidak wajar | Kanal dikunci sebagai gangguan | Perbaiki sensornya. Kanal pulih sendiri setelah pembacaan stabil kembali |
| nilai tidak berubah saat sensor lain berubah | Sensor kemungkinan tidak menempel atau ADC macet | Periksa pemasangan |
| berbeda dari sensor lain saat baterai istirahat, periksa kalibrasi | Selisih kalibrasi antarsensor | Lihat [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md) |

Nilai kanal yang tidak sah dikosongkan dan tidak diganti rata-rata. Suhu maksimum dan alarm dihitung dari kanal yang sah, dan dashboard menyebutkan sel yang tidak terpantau.

Bila sensor tidak dapat diperbaiki saat itu juga, cantumkan nomor kanalnya pada `temperature.excludedChannels` dan tulis alasannya pada catatan sesi. Keterangan bahwa sel tersebut tidak terpantau tetap tampil. Jangan mengeluarkan kanal hanya agar dashboard terlihat normal.

## 6. JK BMS dan trip

| Gejala | Penyebab | Tindakan |
|---|---|---|
| "JK BMS offline" | RS485 terputus atau alamat berbeda | Periksa kabel A/B, ground bersama, alamat 1, dan 115200 baud |
| Arus JK BMS tertinggal 1–3 detik | Sifat pembacaan JK BMS | Bandingkan pada bagian yang stabil, bukan pada perubahan beban |
| "BMS TRIP" | JK BMS mengirim status pemutusan | Hentikan pengujian. Cari penyebabnya pada aplikasi JK |
| "BMS TRIP (PERKIRAAN)" | Kedua arus turun bersamaan saat beban masih diminta | Pastikan melalui aplikasi JK. Bila beban sengaja dilepas, hapus dahulu penanda "Beban masih diminta aktif" pada pengujian berikutnya |
| Beban terputus tetapi tidak ada trip | Penanda "Beban masih diminta aktif" belum dicentang | Centang setelah beban tersambung. Penanda ini mati saat sesi dimulai |
| Alarm arus lebih pada 4 atau 6 wirewound | Arus memang di atas batas 20 A | Jangan menaikkan batas. Lihat [DISCHARGE_TEST_PROCEDURE.md](DISCHARGE_TEST_PROCEDURE.md) bagian 2 |

## 7. Sesi dan berkas CSV

| Gejala | Penyebab | Tindakan |
|---|---|---|
| Tombol mulai tidak aktif | Pemeriksaan beban belum selesai | Lengkapi isian. Bila tertulis "Pemeriksaan gagal", baca alasannya |
| Harus mencentang konfirmasi | Ada risiko pada konfigurasi beban | Baca peringatannya. Centang hanya bila risikonya sudah ditangani |
| "Tidak ada sampel terkini dalam sesi" | Mencatat alat pembanding saat data basi | Tunggu data kembali normal |
| "Masukkan nilai alat pembanding untuk kanal yang sedang valid" | Isian kosong, atau kanalnya sedang tidak sah | Isi kanal yang sah |
| "Sesi berhenti. Gagal menyimpan …" | CSV, ringkasan, atau indeks tidak dapat ditulis | Periksa disk dan tutup berkas yang terbuka di Excel. Sampel tetap ada di SQLite, dan CSV dapat dibuat ulang dari halaman Database |
| Sesi berstatus terputus (`INTERRUPTED`) | Server mati tanpa sempat menutup sesi | Data sampai saat itu dipertahankan. Mulai sesi baru. Integrasi tidak dilanjutkan |
| CSV tampil dalam satu kolom di Excel | Pemisah daftar Windows berbeda | Pakai unduhan **CSV Excel** atau workbook `.xlsx` |

Tutup server dengan `Ctrl+C`. Sesi yang masih berjalan akan ditutup dan disimpan. Menutup jendela secara paksa membuat sesi berstatus terputus.

## 8. Database dan ruang disk

- Database bertambah sekitar **6 MB per jam** atau 144 MB per hari pada 1 sampel per detik.
- Halaman Database menampilkan peringatan bila sisa disk di bawah 5 GB. Server memperingatkan pada saat menyala bila sisanya di bawah 1 GB.
- Bila disk penuh, server tetap menampilkan data, tetapi status penyimpanan menjadi ERROR. Kosongkan disk secepatnya.
- Jangan menghapus `data/btms.sqlite`, berkas `-wal`, atau cadangannya untuk mengosongkan disk. Pindahkan berkas lain atau salin cadangan ke diska eksternal lebih dahulu.
- Jangan menyalin `btms.sqlite` sendirian saat server berjalan. Hentikan server lebih dahulu.

## 9. Ekspor dan pengolahan ulang

| Gejala | Tindakan |
|---|---|
| "Tidak ada sampel yang cocok dengan filter" | Periksa sesi, perangkat, dan rentang waktu |
| Sesi lama tidak muncul pada Riwayat | Jalankan `npm run history:copy -- "..\btms-dashboard\data"`. Folder sumber hanya dibaca |
| Sebagian lembar workbook kosong | Data untuk lembar itu memang tidak ada, misalnya alat pembanding. Alasannya tertulis pada lembar tersebut. Lihat [EXCEL_EXPORT_GUIDE.md](EXCEL_EXPORT_GUIDE.md) |
| Pengolahan ulang ditolak | Selesaikan sesi yang berjalan, dan sisakan minimal 200 MB pada disk |
| Hasil pengolahan ulang bernilai nol | Polaritas yang dipilih salah. Sesi S04–S06 memakai `discharge_negative` |

## 10. Firmware dan HMI

| Gejala | Tindakan |
|---|---|
| Kompilasi ESP32-S3 gagal karena `secrets.h` | Salin `secrets.example.h` menjadi `secrets.h`, lalu isi WiFi. Berkas ini tidak ikut Git |
| `sync-firmware --check` menyatakan berbeda | Jalankan `node tools/sync-firmware.js`, periksa perubahannya, lalu kompilasi ulang |
| HMI kosong tetapi dashboard normal | Periksa kabel UART, catu daya Nextion, dan baud rate |
| Dashboard kosong tetapi HMI normal | Gangguan ada di WiFi, broker, atau laptop. Lihat bagian 3 |
| Nilai HMI dan dashboard berbeda | Bandingkan versi kompensasi pada halaman Daya. HMI mengikuti koefisien di firmware |

## 11. Kode penolakan payload

Payload yang ditolak dicatat pada tabel `ingest_rejects` dan tidak mengubah hasil sesi.

| Kode | Arti |
|---|---|
| `INVALID_JSON`, `NOT_AN_OBJECT`, `INVALID_INPUT` | Isi pesan bukan objek JSON yang sah |
| `PAYLOAD_TOO_LARGE` | Ukuran melebihi `mqtt.maxPayloadBytes` |
| `SEQ_INVALID` | `seq` bukan bilangan bulat 0–255 |
| `CELL_ARRAY_INVALID` | `cell_voltages` tidak berisi enam nilai |
| `TEMPERATURE_ARRAY_INVALID`, `TEMPERATURE_VALID_ARRAY_INVALID` | Larik suhu atau validitasnya tidak berisi enam nilai |
| `SIMULATED_IN_LIVE` | Data bertanda simulasi masuk ke mode perangkat |
| `DEVICE_NOT_ALLOWED` | Perangkat tidak terdaftar pada `ingest.allowedDeviceIds` |
| `FOREIGN_DEVICE` | Sesi sedang merekam perangkat lain |
| `DUPLICATE` | Pesan yang sama diterima lebih dari sekali |
| `OUT_OF_ORDER`, `TIMESTAMP_BACKWARDS` | Pesan datang setelah pesan yang lebih baru, atau waktunya mundur |
| `STALE_MEASUREMENT` | Pesan terlalu lama tertahan dan tidak bersambung dengan sampel sebelumnya |
| `INVALID_FRAME` | Frame serial lama tidak dapat dibaca |
| `LOG_LIMITED` | Batas pencatatan per menit tercapai. Jumlah yang tidak dicatat ada pada kolom detail |

`DUPLICATE` dalam jumlah kecil adalah hal biasa. `SIMULATED_IN_LIVE` dan `FOREIGN_DEVICE` perlu ditangani sebelum pengujian dimulai.

## 12. Data yang perlu disiapkan saat meminta bantuan

1. Pesan pada jendela PowerShell (salin sebagai teks).
2. Isi `/api/health` dan `/api/diagnostics`.
3. Versi server, revisi firmware, dan waktu kejadian.
4. CSV sesi yang bersangkutan.

Jangan mengirim `.env` atau `secrets.h`, karena keduanya berisi kata sandi.
