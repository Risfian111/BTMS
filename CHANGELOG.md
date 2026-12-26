# Riwayat Perubahan

Versi terbaru ditulis paling atas. Perubahan yang memengaruhi angka penelitian diberi tanda **[angka]**.

## 2.1.0 (26 Desember 2026)

Cabang `revision/btms-r100-wirewound`. Skema database 5, format CSV `BTMS-4`, versi pengolahan 2.1.0.

### Kesalahan yang diperbaiki

| Kesalahan pada versi 1 | Akibat | Perbaikan |
|---|---|---|
| Penghitung energi tidak diaktifkan saat sesi dimulai **[angka]** | Ah dan Wh sesi S03–S06 bernilai 0 | Penghitung mengikuti siklus sesi |
| Arus mentah INA226 dipakai langsung **[angka]** | Arus sekitar 37 % terlalu rendah | Arus mentah dan INA226 EST ditampilkan serta disimpan terpisah |
| Arus diintegrasikan sebagai nilai mutlak **[angka]** | Pengisian terhitung sebagai discharge | Discharge dan charge dipisah menurut arah |
| Integrasi memakai waktu terima server **[angka]** | Keterlambatan jaringan mengubah Ah dan Wh | Integrasi memakai `uptime_ms` perangkat |
| Celah data dijembatani **[angka]** | Ah dan Wh memuat waktu tanpa pengukuran | Celah lebih dari 5 detik tidak diintegrasikan dan dicatat sebagai data hilang |
| Tanda arus tidak dinormalkan **[angka]** | Discharge S04–S06 tersimpan negatif tanpa keterangan arah | Polaritas tiap sensor diatur di konfigurasi, lalu disamakan menjadi discharge positif |
| Trip dihitung per sampel **[angka]** | S06 tercatat 136 trip, padahal tidak ada pemutusan | Trip dihitung per kejadian, dan perkiraan dibedakan dari yang terkonfirmasi |
| SoC dianggap 100 % saat sesi dimulai **[angka]** | SoC tidak berdasar | SoC hanya dihitung bila SoC awal diisi |
| NTC yang mengambang dianggap sah selama masih dalam rentang **[angka]** | TT01 antara −20 dan 73 °C masuk ke suhu maksimum dan rata-rata | Kanal dinilai terhadap riwayatnya dan sensor lain, lalu dikunci sebagai gangguan |
| CSV sesi tidak menulis semua sampel | Sekitar 20 % baris hilang | Setiap sampel yang diterima ditulis |
| Keterangan CSV menyebut enam INA226 dan median arus | Metode pada berkas tidak sesuai perangkat | Keterangan mengikuti sensor dan konfigurasi yang dipakai |
| Pesan ganda dan terlambat ikut diproses | Muatan dapat terhitung dua kali | Pesan ganda, mundur, dan basi dikenali lalu dicatat |
| `npm install` mencoba mengompilasi SQLite | Pemasangan gagal pada laptop tanpa Visual Studio | Berkas `.npmrc` membuat npm memakai berkas biner bawaan paket |
| Simulator menulis ke database pengujian | Data buatan tercampur dengan data perangkat | Penyimpanan simulator terpisah, dan data bertanda simulasi ditolak pada mode perangkat |

### Ditambahkan

**Pengukuran dan pengolahan**

- Tiga kanal arus terpisah (INA226 mentah, INA226 EST, JK BMS), masing-masing dengan Ah dan Wh.
- Deteksi arah yang bertentangan antara INA226 dan JK BMS. Kanal INA226 tidak diintegrasikan selama hal itu terjadi.
- Penilaian mutu enam NTC: nilai mentah, terfilter, dan valid disimpan terpisah. Alarm suhu memakai nilai tanpa filter.
- Cakupan integrasi, celah data, dan frame hilang pada setiap sesi.
- Statistik per fase, perbandingan INA226 dengan JK BMS, dan ESTIMATED DC RESISTANCE pada langkah beban.
- Pengolahan ulang data lama yang hasilnya terpisah dari data asli, dari dashboard maupun `npm run reprocess`.
- Penghitung kandidat koefisien R100 dari titik validasi (`npm run calibrate`).

**Pengujian dan keselamatan**

- Pemeriksaan beban sebelum sesi untuk 2, 4, dan 6 wirewound: arus teoritis, C-rate, daya tiap resistor, durasi, dan peringatan.
- Penanda "Beban masih diminta aktif" agar pelepasan beban manual tidak dianggap trip.
- Kejadian alarm, gangguan, dan trip dengan waktu mulai, waktu selesai, sumber, dan nilai terburuk.

**Dashboard**

- Kartu Diagnostik Komunikasi, spanduk gangguan sensor, serta status kalibrasi arus dan suhu.
- Riwayat sesi dengan filter dan fitur pengolahan ulang.
- Font dan ikon disimpan lokal, sehingga dashboard tampil tanpa internet.

**Lain-lain**

- Workbook sesi 15 lembar dengan 13 grafik Excel dan rumus yang dapat diperiksa.
- Ekspor dan pengolahan ulang dijalankan terpisah, sehingga perekaman tidak terganggu.
- Berkas `.env.example` dan pemeriksaan ruang disk.
- Penyelarasan parameter firmware dari `config/system.json` (`tools/sync-firmware.js`).
- Lima belas dokumen pada folder `docs` dan pengujian otomatis yang diperluas.

### Perubahan yang perlu diketahui pengguna

- Arus utama dashboard sekarang **INA226 EST** dan berlabel UNVERIFIED. Nilainya sekitar 1.58 kali arus mentah versi sebelumnya.
- **Discharge selalu bernilai positif**, sedangkan charge negatif.
- C-rate dihitung dari **22 Ah**, bukan 30 Ah.

### Database

- Skema 5 menambah tabel sampel, suhu, sesi, kejadian, profil kalibrasi, dan payload yang ditolak. Tabel lama tidak diubah.
- Cadangan dibuat otomatis sebelum migrasi. Lihat [docs/DATABASE_MIGRATION.md](docs/DATABASE_MIGRATION.md).

### MQTT dan CAN

- Payload skema 2 menambah kolom arus EST, status validitas, polaritas, dan versi kalibrasi. Payload skema 1 dari REV7 tetap diterima.
- Frame CAN 0x100–0x107 tidak berubah. REV5 menambah 0x108 (arus mentah 32 bit), 0x109, dan 0x10A (nilai ADC NTC).

### Firmware

- Ditambahkan Mega **REV5** dan ESP32-S3 **REV8**. Keduanya baru dikompilasi, **belum dipasang pada perangkat**. REV4 dan REV7 tetap dapat dipakai dengan server ini.

### Dihapus

- Paket npm `pdfkit`, `chartjs-plugin-zoom`, dan `hammerjs` yang tidak dipakai.
- Kunci konfigurasi versi 2.0.0 yang tidak dibaca kode mana pun.

### Belum selesai

Kompensasi arus, kalibrasi NTC, kapasitas 22 Ah, dan batas proteksi belum diverifikasi. Daftarnya ada pada [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md).

## 2.0.0 (23–26 Desember 2026)

Cabang `btms-v2-wirewound`.

- Rancangan modul domain, analisis, impor, dan simulator untuk pengujian wirewound.
- Konfigurasi versi 2 dan rekaman uji untuk pengujian otomatis.
- Sebagian modul belum terhubung ke server. Daftarnya ada pada [docs/SYSTEM_ARCHITECTURE.md](docs/SYSTEM_ARCHITECTURE.md), bagian 9.

## 1.0 (20 Desember 2026)

- Dashboard awal dengan MQTT, SQLite, CSV, Socket.IO, dan aplikasi Flutter.
- Login untuk akses melalui Cloudflare Tunnel.
