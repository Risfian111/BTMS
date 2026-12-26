# Prosedur Pengujian Discharge

Prosedur ini dipakai untuk pengujian dengan beban wirewound 2, 4, dan 6 resistor paralel. Bacalah seluruhnya sebelum memasang beban.

> **Dashboard tidak dapat memutus arus.** Proteksi fisik hanya dilakukan JK BMS. Siapkan pemutus manual yang dapat dijangkau, dan jangan meninggalkan pengujian tanpa pengawas.

## 1. Beban dan perkiraan arus

Nilai berikut adalah perhitungan pada 19.2 V, bukan hasil pengukuran.

| Konfigurasi | R total | Arus teoritis | C-rate | Daya total | Daya tiap resistor | Perkiraan durasi (22 Ah) |
|---|---:|---:|---:|---:|---:|---:|
| 2 wirewound | 1.650 Ω | 11.64 A | 0.529 C | 223 W | 111.7 W | 113 menit |
| 4 wirewound | 0.825 Ω | 23.27 A | 1.058 C | 447 W | 111.7 W | 57 menit |
| 6 wirewound | 0.550 Ω | 34.91 A | 1.587 C | 670 W | 111.7 W | 38 menit |

```text
R_total       = 3.3 / N
I_teoritis    = V_beban / R_total
P_resistor    = V_beban² / 3.3
C-rate aktual = |I_terukur| / 22
```

Arus sebenarnya mengikuti tegangan pack, suhu resistor, serta resistansi kabel dan sambungan. Pada tegangan penuh 20.4 V, daya tiap resistor mencapai 126 W.

## 2. Risiko yang harus diterima atau dikurangi

| Risiko | Penjelasan | Tindakan |
|---|---|---|
| Resistor melebihi rating | Setiap resistor menerima 111.7 W pada rating 100 W, untuk semua konfigurasi | Pakai resistor dengan rating lebih besar, atau susun dua resistor seri pada setiap cabang dan hitung ulang bebannya. Heatsink dan kipas saja tidak membuktikan susunan ini aman |
| Arus di atas batas pemantauan 20 A | Terjadi pada 4 dan 6 wirewound | Alarm OC akan aktif. **Jangan menaikkan batas hanya agar alarm hilang.** Pastikan dahulu kemampuan sel, JK BMS, kabel, konektor, dan sekring |
| Sambungan panas | Pada S06 resistansi jalur daya sekitar 42 mΩ, dua kali lipat S05. Pada resistansi itu, panas di sambungan mencapai 23 W pada 23 A dan 52 W pada 35 A | Kencangkan dan bersihkan sambungan sebelum pengujian 4 dan 6 wirewound. Lihat bagian 4 |
| Sel lemah | Sel 2 paling rendah pada semua sesi | Seimbangkan sel sebelum uji kapasitas. Sel terlemah menentukan akhir discharge |
| Suhu sel tidak terpantau | TT01 dan TT04 tidak sah pada S06 dan pada rekaman 26 Desember | Perbaiki sebelum pengujian. Jangan mengganti nilainya dengan rata-rata sensor lain |

Permukaan resistor dapat mencapai ratusan derajat. Jauhkan dari baterai, kabel sense, dan bahan yang mudah terbakar. Sediakan alat pemadam yang sesuai.

## 3. Persiapan laptop

1. Sambungkan pengisi daya dan matikan mode tidur Windows (Settings → System → Power).
2. Pastikan sisa disk lebih dari 5 GB. Halaman Database menampilkannya.
3. Tutup dashboard versi lama agar tidak ada dua server yang merekam data yang sama.
4. Jalankan `npm start`, lalu buka `http://localhost:3000`.
5. Pastikan lencana di kanan atas bertuliskan **Live · MQTT**, bukan Simulasi.

## 4. Pemeriksaan rangkaian

Lakukan saat beban belum terpasang:

1. Bandingkan pengaturan JK BMS (OV, UV, OC, OT) dengan lembar data sel melalui aplikasi JK. Dashboard tidak membaca maupun mengubah pengaturan itu.
2. Pastikan keenam tegangan sel terbaca dan selisihnya wajar. Peringatan muncul pada 50 mV setelah baterai diam 120 detik.
3. Pastikan keenam NTC sah pada halaman Termal. Pegang tiap sensor sebentar untuk memastikan kanalnya sesuai.
4. Pastikan arus INA226 dan JK BMS mendekati nol.

Lalu pasang **satu** resistor selama 10–20 detik:

1. **Polaritas.** Arus harus positif pada kedua sensor. Bila muncul "Arah bertentangan", perbaiki kabel sense atau `current.polarity` sebelum melanjutkan.
2. **Selisih arus.** INA226 EST dan JK BMS seharusnya berbeda kurang dari sekitar 2 %.
3. **Resistansi jalur daya.** Hitung dari halaman Daya:

   ```text
   R_jalur = (V_JK_BMS − V_INA226) / I
   ```

   Pada S05 nilainya sekitar 20 mΩ. Bila hasilnya jauh lebih besar, cari sambungan yang longgar atau panas sebelum menambah beban.

## 5. Mengisi pengaturan sesi

Buka halaman **Sesi** dan isi kartu **Pengaturan Uji**.

| Isian | Keterangan |
|---|---|
| Konfigurasi beban | 2, 4, atau 6 Wirewound. "Jumlah lain" untuk jumlah berbeda, "Elektronik" untuk beban elektronik |
| Jarak sel | 16, 18, 19, 20, atau 22 mm |
| Fluida | Tanpa fluida, Metanol, Aseton, atau Custom |
| Ulangan | Nomor pengulangan |
| ID eksperimen, Operator | Identitas pengujian |
| Suhu lingkungan | Isi hanya bila diukur. Kosongkan bila tidak |
| Pendinginan, Target durasi, Catatan | Kondisi uji. Target durasi hanya penunjuk kemajuan dan **tidak** menghentikan sesi |
| SoC awal | Isi hanya bila diketahui, misalnya 100 setelah pengisian penuh. Bila kosong, estimasi SoC tidak ditampilkan |

Isian ini disimpan pada SQLite, CSV, dan Excel, serta membentuk nama berkas, misalnya `S07_2WR_3p3Ohm_19mm_ASE_R1_20261227_090000.csv`.

## 6. Pemeriksaan awal

Kartu **Pemeriksaan Awal** menghitung arus, daya, dan durasi dari tegangan terkini. Setiap peringatan harus dipahami sebelum memulai:

| Peringatan | Tindakan |
|---|---|
| Daya teoritis tiap resistor melebihi rating | Lihat bagian 2 |
| Arus teoritis melampaui batas arus sistem | Lihat bagian 2 |
| Arus di luar rentang CAN 0x103 | Arus mentah pada 0x103 tidak akan terkirim. Server memakai tegangan shunt 0x104 |
| Sensor temperatur tidak tersedia atau meragukan | Perbaiki sensor. Tanpa sensor, suhu sel itu tidak terpantau |
| Data JK BMS tidak lengkap, atau bit alarm aktif | Selesaikan di JK BMS lebih dahulu |
| Arah arus berlawanan | Perbaiki polaritas |
| Selisih tegangan sel saat istirahat | Seimbangkan sel bila akan menguji kapasitas |
| NTC berbeda beberapa derajat saat istirahat | Catat selisihnya, atau kalibrasi ulang menurut [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md) |
| Kompensasi R100 belum diverifikasi | Hasil INA226 EST dilaporkan sebagai estimasi |
| Batas proteksi masih provisional | Cocokkan dengan JK BMS dan lembar data sel |

Tidak adanya peringatan bukan pernyataan bahwa rangkaian aman. Perekaman tetap dapat dimulai walaupun ada peringatan, supaya kejadian berbahaya pun tercatat.

## 7. Alur sesi

```mermaid
flowchart TD
  A["Isi Pengaturan Uji"] --> B["Pemeriksaan Awal"]
  B --> C{"Peringatan dipahami?"}
  C -->|"belum"| A
  C -->|"ya"| D["Mulai merekam"]
  D --> E["Buat sesi di SQLite dan CSV<br/>integrator dan event dimulai dari nol"]
  E -->|"gagal"| X["Sesi dibatalkan, tidak ada sesi setengah aktif"]
  E --> F["Diam, sekurangnya 2 menit"]
  F --> G["Pasang beban secara manual<br/>lalu beri tanda beban diminta aktif"]
  G --> H["Discharge, pantau V, I, T"]
  H --> I{"Syarat berhenti terpenuhi?"}
  I -->|"belum"| H
  I -->|"ya"| J["Hapus tanda beban diminta aktif"]
  J --> K["Lepas beban"]
  K --> L["Pemulihan, 10 menit"]
  L --> M["Selesai"]
  H -->|"keadaan bahaya"| N["Putuskan beban, lalu Akhiri dini"]
  H -->|"server mati"| O["Sesi ditutup sebagai INTERRUPTED<br/>saat server menyala kembali"]
  M --> P["Ringkasan, CSV, event, SQLite"]
  N --> P
  O --> P
```

### Langkah perekaman

1. Tekan **Mulai merekam** saat beban masih terlepas.
2. Rekam keadaan diam **sekurangnya 2 menit**. Bagian ini diperlukan sebagai acuan tegangan, suhu awal, dan selisih antar-NTC.
3. Pasang beban, lalu beri tanda **Beban masih diminta aktif** pada kartu Beban Sesi. Tanda ini kosong saat sesi dimulai. Tanpa tanda ini, pemutusan oleh JK BMS tidak dapat dikenali sebagai dugaan trip.
4. Pantau halaman Ringkasan dan Termal. Catat kejadian penting beserta waktunya.
5. Sebelum melepas beban, **hapus tanda Beban masih diminta aktif**. Bila lupa, arus yang turun akan dicatat sebagai dugaan trip BMS.
6. Lepas beban, lalu rekam pemulihan sekitar 10 menit.
7. Tekan **Selesai**. Gunakan **Akhiri dini** bila pengujian dihentikan karena masalah. Datanya tetap tersimpan dengan status ABORTED.

### Syarat berhenti

Lepas beban bila salah satu berikut terjadi:

- sel terendah mencapai batas akhir yang ditetapkan (batas mutlak 2.50 V);
- suhu sel mencapai 45 °C, atau naik cepat;
- sensor suhu atau JK BMS berhenti memberi data;
- ada bau, asap, bunyi, kabel atau konektor yang panas;
- JK BMS memutus arus.

## 8. Bila terjadi gangguan

| Kejadian | Yang dilakukan sistem | Yang dilakukan operator |
|---|---|---|
| MQTT atau WiFi putus | Banner data basi muncul. Muatan selama putus tidak ditebak dan dicatat sebagai data hilang | Pantau HMI. Bila HMI juga berhenti, lepas beban |
| Halaman browser tertutup | Perekaman tetap berjalan di server | Buka kembali halaman |
| Server berhenti mendadak | Data yang sudah masuk tetap tersimpan. Sesi ditutup sebagai INTERRUPTED | Jalankan lagi `npm start`, lalu mulai sesi baru |
| Arus mendadak nol | Dugaan trip dicatat bila kedua sensor turun bersamaan | Periksa JK BMS dan beban sebelum menyambung lagi |

## 9. Setelah pengujian

1. Buka **Hasil Sesi Terakhir**. Periksa muatan, energi, **cakupan integrasi**, dan gangguan sensor.
2. Bandingkan muatan INA226 EST dengan JK BMS. Selisih yang jauh lebih besar daripada selisih arusnya menandakan ada data yang hilang.
3. Unduh Excel dari Riwayat Sesi. Panduannya ada di [EXCEL_EXPORT_GUIDE.md](EXCEL_EXPORT_GUIDE.md).
4. Salin folder `data` ke disk lain pada hari yang sama.
5. Catat keadaan fisik: suhu resistor, sambungan, dan perubahan apa pun pada rangkaian.

Sesi dapat dipakai untuk analisis bila cakupan integrasi sekurangnya 95 %, polaritas tidak bertentangan, dan sensor yang dianalisis tidak berstatus gangguan. Bila tidak terpenuhi, ulangi pengujian atau laporkan keterbatasannya.

## 10. Agar antarpengujian dapat dibandingkan

- Mulai dari SoC yang sama, misalnya setelah terisi penuh dan diistirahatkan sekurangnya 1 jam.
- Mulai pada suhu sel dan suhu ruang yang berdekatan.
- Ubah satu faktor saja (jumlah resistor, jarak sel, atau fluida) pada setiap perbandingan.
- Jangan mengubah kabel sense, sensor, atau firmware di tengah rangkaian pengujian.
- Lakukan sekurangnya tiga ulangan untuk setiap kombinasi. Rata-rata dan simpangan baku antarulangan baru bermakna dengan jumlah tersebut.
- Laporkan C-rate **aktual**, bukan teoritis.
