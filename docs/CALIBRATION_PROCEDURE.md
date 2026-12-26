# Prosedur Kalibrasi

Dokumen ini berisi langkah kalibrasi arus INA226, pemeriksaan tegangan, dan kalibrasi enam NTC. Perangkat lunak menghitung kandidat koefisien, sedangkan keputusan memakainya ada pada peneliti. Tidak ada koefisien yang diubah secara otomatis.

## 1. Keadaan sekarang

| Besaran | Keadaan | Bagian |
|---|---|---|
| Arus INA226 | Kompensasi R100 mode PREVIEW, **UNVERIFIED** | 2 sampai 6 |
| Tegangan INA226 dan JK BMS | Belum dibandingkan dengan voltmeter | 7 |
| Temperatur TT01–TT06 | Kalibrasi dua titik 19.5 °C dan 29.0 °C, **lereng antarsensor tidak seragam** | 8 |
| Resistansi beban | Nominal 3.3 Ω, belum diukur | 9 |
| Kapasitas efektif 22 Ah | Belum diuji | 9 |

Pengaturan dan pembacaan JK BMS tidak dikalibrasi oleh sistem ini.

## 2. Alat ukur acuan untuk arus

Alat ukur acuan harus independen. JK BMS, INA226, HMI, dan dashboard tidak memenuhi syarat ini, dan alat kalibrasi menolaknya.

1. Pasang alat ukur pada **jalur arus total**, misalnya antara shunt dan beban. Jangan memasangnya pada kabel sense.
2. Pilih alat dengan ketidakpastian paling besar sepertiga dari galat yang ingin dibuktikan. Untuk membuktikan galat 1.5 %, ketidakpastian acuan sebaiknya 0.5 % atau lebih kecil. Banyak tang ampere DC berada di sekitar 2–3 %, sehingga hanya cocok untuk pemeriksaan kasar.
3. Catat merek, tipe, nomor seri, tanggal kalibrasi terakhir, dan akurasi menurut lembar datanya.
4. Lakukan nol (zero) pada tang ampere sebelum setiap rangkaian pengukuran.

## 3. Mengambil titik arus

**Persiapan**

1. Selesaikan pemeriksaan pada [DISCHARGE_TEST_PROCEDURE.md](DISCHARGE_TEST_PROCEDURE.md), termasuk polaritas.
2. Jangan mengubah kabel sense, konektor, atau modul selama kalibrasi.
3. Tentukan batas galat yang akan diterima **sebelum** pengukuran dimulai.

**Titik yang disarankan**

| Titik | Beban | Arus teoritis pada 19.2 V |
|---|---|---:|
| Nol | beban dilepas | 0 A |
| 1 | 1 wirewound | 5.8 A |
| 2 | 2 wirewound | 11.6 A |
| 3 | 4 wirewound | 23.3 A |
| 4 | 6 wirewound | 34.9 A |

Titik 3 dan 4 melampaui batas pemantauan 20 A, dan setiap resistor menerima daya di atas rating 100 W. Ambil kedua titik itu hanya bila JK BMS, kabel, dan pendinginan sudah dipastikan mampu. Arus di luar rentang yang diuji akan berstatus `OUT_OF_CALIBRATION_RANGE`, jadi rentang kalibrasi harus mencakup arus pengujian yang sebenarnya. Beban elektronik dapat dipakai untuk arus di antara titik tersebut.

**Perekaman pada dashboard**

1. Pilih konfigurasi beban sesuai titik yang diukur. Untuk satu resistor, pilih **Jumlah lain** lalu isi 1. Tulis "kalibrasi arus" pada catatan, lalu tekan **Mulai merekam**.
2. Satu sesi boleh memuat beberapa titik dengan beban berbeda. Tulis beban setiap titik pada "Alat dan catatan", karena metadata sesi hanya menyimpan konfigurasi awal.
3. Pasang beban dan tunggu paling sedikit 10 detik sampai arus stabil. Sistem menyimpan rata-rata 10 detik terakhir.
4. Buka kartu **Validasi dengan Alat Ukur** pada halaman Sesi. Isi "Arus acuan (A), discharge positif" serta "Alat dan catatan", lalu tekan **Simpan titik validasi**.
5. Ulangi untuk setiap titik, naik lalu turun, paling sedikit tiga kali per titik.
6. Hapus tanda **Beban masih diminta aktif** sebelum melepas beban, lalu selesaikan sesi. Hasilnya tersimpan pada `data/validation/<nama sesi>_validation.csv`.

Titik dianggap stabil bila tersedia paling sedikit 5 sampel dan simpangan baku setiap kanal arus tidak lebih dari 0.25 A. Titik yang tidak stabil tetap tersimpan, tetapi tidak dipakai dalam perhitungan.

Rekam **data pemeriksaan pada sesi terpisah**, dengan arus yang berbeda dari titik kalibrasi. Data pemeriksaan tidak boleh ikut menghitung koefisien.

## 4. Menghitung kandidat

```powershell
npm run calibrate -- --fit "S07,S08" --check S09 --instrument "Clamp meter merek X, no. seri Y" --operator "Nama" --out kalibrasi-S07-S09.json
```

| Pilihan | Kegunaan |
|---|---|
| `--fit` | Sesi atau berkas validasi untuk menghitung koefisien |
| `--check` | Sesi atau berkas lain untuk memeriksa hasilnya |
| `--instrument` | Alat ukur independen, wajib |
| `--method` | `multi_point` (bawaan, minimal 3 titik) atau `two_point` |
| `--version`, `--operator`, `--out` | Nama versi, nama penguji, dan berkas catatan |

Perhitungannya:

```text
I_acuan    = gain × I_raw + b              regresi kuadrat terkecil
INA_ZERO_A = −b / gain                     tanda dibalik bila INA226 negatif saat discharge
R_LOOP     = (gain − 1) × R100 − R_EXTERNAL
```

Alat ini mencetak tabel titik, bias, RMSE, galat terbesar, dan blok `current.r100` yang siap diperiksa. Konfigurasi dan data pengujian tidak diubah. Permintaan ditolak bila:

- alat ukurnya bukan alat independen;
- sesi berasal dari simulator atau memakai format lama;
- polaritas saat perekaman berbeda dari konfigurasi sekarang;
- satu sumber dipakai dua kali;
- rentang arus kurang dari 1 A;
- hasilnya tidak mungkin menurut model R100 (R_LOOP negatif).

## 5. Menilai hasil

Terima kandidat hanya bila keempat syarat berikut terpenuhi:

1. Galat terbesar **pada data pemeriksaan** tidak melampaui batas yang ditetapkan sebelum pengukuran.
2. Selisih pada tabel tidak berpola melengkung terhadap arus. Pola melengkung menunjukkan hubungan yang tidak linier, misalnya karena pemanasan.
3. R_LOOP masuk akal, yaitu beberapa puluh miliohm untuk kabel tipis.
4. Hasil pengulangan naik dan turun tidak berbeda nyata.

Laporkan galat bersama ketidakpastiannya:

```text
u_gabungan = √( u_acuan² + (s/√n)² + u_resolusi² + u_pengulangan² )
U          = 2 × u_gabungan        (tingkat kepercayaan sekitar 95 %)
```

`u_acuan` diambil dari lembar data alat ukur. Bila lembar data menyatakan batas galat ±a, gunakan `a/√3`. `s` dan `n` adalah simpangan baku dan jumlah sampel tiap titik. `u_resolusi` untuk INA226 EST melalui CAN 0x104 adalah 21 mA/√12 = 6 mA.

**Pemeriksaan fisik yang memperkuat hasil.** Ukur R100 dan R_LOOP dengan metode empat kawat saat rangkaian tidak bertegangan: alirkan arus yang diketahui (misalnya 1 A) dari catu daya terbatas arus, lalu ukur tegangannya. Multimeter biasa tidak cukup teliti untuk 57 mΩ. Bila R_LOOP hasil ukur sesuai dengan hasil regresi, model R100 mendapat dukungan yang tidak bergantung pada JK BMS.

## 6. Menerapkan koefisien

Langkah ini mengubah nilai yang tampil dan tersimpan pada sesi berikutnya. Lakukan saat tidak ada sesi berjalan.

1. Simpan salinan blok `current.r100` yang lama pada catatan kalibrasi.
2. Salin blok kandidat ke `config/system.json`. Gunakan nama versi baru. Jangan memakai ulang nama versi lama.
3. Bila data pemeriksaan memenuhi syarat, ubah `verified` menjadi `true` dan `mode` menjadi `"COMPENSATED"`. Bila belum, biarkan `PREVIEW` dan `false`.
4. Mulai ulang server.
5. Samakan firmware ESP32-S3, lalu unggah secara manual:
   - **REV7**: ubah `zeroA` dan `gain` pada fungsi tampilan AC01;
   - **REV8**: jalankan `node tools/sync-firmware.js`, lalu kompilasi ulang.
6. Bandingkan AC01 pada HMI dengan INA226 EST pada dashboard. Keduanya harus sama.

Data yang sudah terekam tidak berubah. Setiap sampel menyimpan versi kalibrasi yang berlaku saat itu.

## 7. Tegangan

1. Ukur tegangan pack dan setiap sel dengan multimeter yang akurasinya diketahui, saat baterai diam dan saat dibebani.
2. Isi "Tegangan acuan (V)" pada kartu yang sama, lalu simpan titik validasi. Selisih INA226 dan jumlah sel JK BMS dihitung otomatis.
3. Ukur tegangan pack tepat pada titik sambung INA226. Selisih karena rugi kabel bukan galat sensor.

Tidak ada koefisien tegangan yang diterapkan server. Bila selisihnya melampaui kebutuhan penelitian, laporkan sebagai galat sistematis.

## 8. Temperatur NTC

### 8.1 Mengapa perlu dikalibrasi ulang

Rumus firmware menghasilkan lereng tegangan yang berbeda-beda, padahal keenam sensor bertipe sama:

| | TT01 | TT02 | TT03 | TT04 | TT05 | TT06 | Kurva B3950 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Lereng (mV/°C) | −53.0 | −53.6 | −51.9 | −39.1 | −46.8 | −40.6 | −55.6 |
| Perkiraan pembacaan saat suhu sebenarnya 45 °C | 43.9 | 43.6 | 44.4 | 52.6 | 47.2 | 51.4 | 45.0 |

Perkiraan ini memakai NTC 10 kΩ B3950 dengan resistor pembagi 10 kΩ pada 5 V, dan menganggap titik 19.5 °C benar. Nilai resistor pembagi **belum diperiksa pada rangkaian**.

Rekaman pengujian mendukung dugaan ini. Tegangan sensor dihitung balik dari temperatur yang tercatat dengan koefisien REV4, lalu dibaca dengan kurva B3950. Perhitungan ini menganggap firmware saat perekaman memakai koefisien yang sama:

| Data | Besaran | Menurut firmware | Menurut kurva B3950 |
|---|---|---:|---:|
| S05, 60 detik pertama | rentang TT02–TT06 | 5.5 °C | 1.8 °C |
| 25 Desember 16:40, baterai diam | rentang TT02, TT03, TT05, TT06 | 4.7 °C | 2.1 °C |
| 25 Desember 20:10, baterai diam | rentang TT02, TT03, TT05, TT06 | 6.5 °C | 2.2 °C |
| 26 Desember 12:02–12:35, baterai diam | rentang TT02, TT03, TT05, TT06 | 5.7 °C | 3.5 °C |
| S05, kenaikan selama discharge | TT02 / TT03 | 15.5 / 15.3 °C | 15.0 / 14.3 °C |
| | TT04 / TT06 | **22.3 / 19.6 °C** | **15.8 / 14.3 °C** |
| | TT05 | 13.5 °C | 11.2 °C |

Pada S05, TT04 dan TT06 tampak memanas 4–7 °C lebih banyak daripada TT02. Menurut kurva B3950, selisih itu hampir seluruhnya berasal dari koefisien kalibrasi, bukan dari sel.

Akibatnya, **selisih temperatur antarsel yang sekarang tampil belum dapat dipakai sebagai hasil pengaruh LHP atau jarak sel**. Koefisien tidak diubah dalam pekerjaan ini karena belum ada data termometer acuan.

### 8.2 Langkah kalibrasi

1. Perbaiki lebih dulu sambungan TT01 (A0) dan TT04 (A3).
2. Ukur tegangan 5 V Mega dan resistansi keenam resistor pembagi.
3. Bungkus keenam NTC bersama ujung termometer acuan (akurasi 0.2 °C atau lebih baik) dalam kantong kedap air, lalu benamkan dalam bak air yang diaduk.
4. Ambil titik pada **25 °C dan 45 °C**. Rentang ini mencakup suhu pengujian dan batas alarm 45 °C.
5. Pada tiap titik, tunggu paling sedikit 5 menit sampai pembacaan stabil. Rekam satu sesi selama 2 menit, lalu ambil rata-rata temperatur mentah tiap sensor dari sheet `06_Temperatur_Sel`.
6. Ulangi pada 35 °C sebagai titik pemeriksaan.

### 8.3 Menghitung konstanta firmware

Untuk setiap sensor, `r1` dan `r2` adalah rata-rata pembacaan pada suhu acuan `t1` dan `t2`. `O` dan `H` adalah offset dan titik tinggi yang sedang dipakai ([HARDWARE_CONFIGURATION.md](HARDWARE_CONFIGURATION.md), bagian 4).

```text
dasar(r) = 19.5 + (r − 19.5) × (H − 19.5) / 9.5 − O

OFFSET baru      = t1 − dasar(r1)
SENSOR_HIGH baru = dasar(r2) + OFFSET baru
REF_LOW  = t1
REF_HIGH = t2
```

Ubah keempat konstanta itu pada firmware Mega dan unggah secara manual. `REF_LOW` dan `REF_HIGH` berlaku untuk semua sensor, sehingga keenam sensor harus dikalibrasi pada suhu yang sama.

Setelah titik pemeriksaan 35 °C diterima, perbarui `temperature.calibration` pada `config/system.json` (`version`, `pointsC`, dan `verified`). Dashboard, metadata sesi, dan Excel menampilkan status ini. Selama `verified` bernilai `false`, halaman Termal menuliskan "kalibrasi NTC UNVERIFIED".

Garis lurus di antara 25 °C dan 45 °C menyimpang paling besar sekitar 0.8 °C dari kurva B3950. Bila diperlukan hasil yang lebih teliti, simpan kode ADC (tersedia pada Mega REV5) dan hitung temperatur dengan persamaan B3950 saat analisis.

### 8.4 Data yang sudah terekam

Rumus firmware linier, sehingga data lama dapat dikoreksi saat analisis tanpa mengulang pengujian:

```text
a = (t2 − t1) / (r2 − r1)
b = t1 − a × r1
T_koreksi = a × T_lama + b
```

Koreksi ini hanya sah untuk sensor yang sama, dengan koefisien firmware yang sama, dan hanya untuk pembacaan yang tidak rusak. Simpan hasilnya sebagai kolom baru dan sebutkan dalam laporan. Jangan menimpa kolom asli.

## 9. Resistor dan kapasitas

**Resistor.** Ukur setiap resistor dalam keadaan dingin, kemudian setelah pengujian. Bila nilainya jauh dari 3.3 Ω, ubah nominalnya pada konfigurasi agar perkiraan arus sesuai. Nilai ini hanya memengaruhi angka teoritis.

**Kapasitas efektif.** Isi penuh baterai, istirahatkan sekurangnya satu jam, lalu lepaskan muatan pada arus yang aman sampai sel pertama mencapai batas bawah atau JK BMS memutus. Muatan discharge dari kanal arus yang sudah terverifikasi adalah kapasitas terukur. Seimbangkan sel lebih dulu, karena sel terlemah menentukan kapasitas pack. Perbarui `battery.effectiveCapacityAh` dan cantumkan arus, suhu, serta tanggal pengujian.

## 10. Catatan kalibrasi

Simpan satu catatan untuk setiap kalibrasi:

| Isian | Contoh |
|---|---|
| Tanggal, lokasi, dan operator | |
| Alat acuan | merek, tipe, nomor seri, tanggal kalibrasi, akurasi |
| Suhu lingkungan | °C |
| Susunan | foto shunt, modul, kabel sense, dan posisinya |
| Firmware terpasang | Mega REV4, ESP32-S3 REV7 |
| Berkas | CSV validasi dan JSON dari `--out` |
| Batas galat yang ditetapkan | sebelum pengukuran |
| Keputusan | diterima atau ditolak, beserta alasannya |

## 11. Kapan kalibrasi diulang

- Kabel sense, konektor, shunt, atau modul INA226 dilepas, diganti, atau dibalik.
- Sensor NTC, resistor pembagi, atau papan Mega diganti.
- Selisih INA226 EST dan JK BMS berubah lebih dari 1 % pada arus yang sama.
- Suhu lingkungan jauh berbeda dari saat kalibrasi.
- Sebelum rangkaian pengambilan data utama, walaupun tidak ada perubahan.
