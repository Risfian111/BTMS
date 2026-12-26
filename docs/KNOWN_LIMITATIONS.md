# Batasan yang Diketahui

Dokumen ini memuat hal yang belum terbukti, belum tersedia, atau berada di luar kemampuan sistem. Cantumkan butir yang relevan pada laporan bila hasilnya dipakai.

## 1. Ringkasan status

| Bagian | Status |
|---|---|
| Perangkat lunak server dan dashboard | Diuji otomatis dan dengan rekaman data nyata |
| Firmware Mega REV5 dan ESP32-S3 REV8 | Dikompilasi dan diuji logikanya. **Belum pernah dipasang pada perangkat** |
| Kompensasi R100 | **UNVERIFIED**. Berasal dari satu titik pembanding JK BMS |
| Kalibrasi NTC | **UNVERIFIED**. Kemiringan antarsensor tidak seragam |
| Kapasitas efektif 22 Ah | Ditetapkan, belum dibuktikan dengan uji kapasitas penuh |
| Batas proteksi | Provisional. Belum dicocokkan dengan lembar data sel dan pengaturan JK BMS |
| Pengujian 4 dan 6 wirewound | Belum pernah dilakukan |

## 2. Pengukuran arus

1. **Koefisien 1.579030 diturunkan dari satu titik**, yaitu 6.23035 A pada INA226 mentah dan 9.84647 A pada JK BMS. Kesesuaian INA226 EST dengan JK BMS karena itu bukan bukti ketelitian.
2. **Tidak ada alat ukur independen** pada arus pengujian. Kesalahan pada 11, 23, dan 35 A belum diketahui.
3. **R_LOOP, R100, dan shunt belum diukur langsung.** Nilai R_LOOP 0.057153 Ω adalah hasil perhitungan balik. Perubahan suhu, kabel, atau konektor dapat mengubahnya.
4. **Koefisien tidak berlaku untuk pengujian EBD-A20H.** Data pembanding pengujian itu memerlukan pengali sekitar 1.276. Penyebab perbedaannya belum diketahui.
5. **Model linear dengan offset tetap belum diuji** terhadap suhu dan arus besar.
6. **JK BMS bukan acuan.** Resolusinya sekitar 0.075 A, dan pembacaannya tertinggal 1–3 sampel saat arus berubah.
7. **Jalur CAN membatasi arus mentah.** Frame 0x103 berisi mA dalam bilangan 16 bit, sehingga paling besar 32.767 A. Di atas itu server memakai tegangan shunt dari frame 0x104. Satu satuan 0x104 (0.01 mV) setara sekitar 21 mA pada INA226 EST.
8. **Polaritas INA226 pernah berubah** antara rekaman S04–S06 dan firmware REV4. Polaritas harus diperiksa pada setiap pengujian.

## 3. Pengukuran suhu

1. **Kemiringan kalibrasi berbeda antarsensor**, dari −39.1 mV/°C pada TT04 sampai −53.6 mV/°C pada TT02. NTC 10K B3950 dengan pembagi 10 kΩ seharusnya sekitar −56 mV/°C. Data istirahat menunjukkan arah yang sama. Rinciannya ada pada [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md).
2. **Kalibrasi hanya mencakup 19.5–29 °C.** Suhu di atasnya adalah ekstrapolasi. Alarm 45 °C dapat muncul terlalu awal atau terlambat, bergantung pada sensornya.
3. **Selisih suhu antarsel belum dapat dipakai** untuk menilai LHP atau jarak sel sampai keenam NTC dikalibrasi bersama.
4. **TT01 dan TT04 masih terganggu** pada rekaman terakhir, 26 Desember 2026 pukul 12:35. TT03 pernah turun sesaat pada 25 Desember. Penyebab di kabel atau konektor belum dipastikan.
5. **Tidak ada sensor suhu ruang, suhu LHP, laju aliran, atau tekanan.** Kinerja LHP tidak dapat dihitung dari data ini saja.

## 4. Baterai dan perhitungan

1. **SoC adalah estimasi.** Nilainya dihitung dari SoC awal yang diisi operator dikurangi muatan sesi terhadap 22 Ah. Bila SoC awal kosong, SoC tidak ditampilkan. Kesalahan arus ikut menumpuk selama sesi.
2. **C-rate, SoC, dan perkiraan durasi bergantung pada angka 22 Ah.** Bila kapasitas sebenarnya berbeda, ketiganya ikut bergeser.
3. **ESTIMATED DC RESISTANCE bukan resistansi elektrokimia.** Nilainya memuat sambungan antarsel dan bergantung pada waktu pembacaan, arus, suhu, dan SoC.
4. **Tegangan sel berasal dari JK BMS**, dengan resolusi 1 mV, dan belum dibandingkan dengan multimeter terkalibrasi.
5. **Resistansi jalur daya** berubah dari sekitar 20 mΩ pada S05 menjadi sekitar 42 mΩ pada S06. Letak kenaikannya belum diketahui.

## 5. Proteksi

1. **Dashboard tidak dapat memutus arus.** Dashboard hanya memberi peringatan.
2. **Trip hanya diperkirakan.** Firmware REV7 dan REV8 belum mengirim status MOSFET atau penyebab trip dari JK BMS.
3. **Arti bit alarm JK BMS** mengikuti pemetaan yang sudah ada pada firmware dan belum diperiksa ulang dengan memicu tiap alarm.
4. **Pengaturan JK BMS tidak dibaca.** Batas di dashboard dapat berbeda dari batas yang benar-benar memutus arus.
5. **Setiap resistor menerima sekitar 112 W pada rating 100 W**, dan arus 4 atau 6 wirewound melampaui batas pemantauan 20 A. Program memberi peringatan, tetapi tidak membuktikan susunan itu aman.
6. **Waktu respons** alarm tegangan dan arus sekitar 3 detik karena memerlukan tiga sampel. JK BMS tetap menjadi proteksi utama.

## 6. Komunikasi

1. **Broker bawaan bersifat publik.** Siapa pun dapat membaca dan mengirim pada topic itu. Bila ID perangkat dibiarkan kosong pada `ingest.allowedDeviceIds`, data dari pihak lain dapat diterima. Untuk pengujian resmi, gunakan broker dengan login.
2. **Data tidak ditahan saat WiFi putus.** ESP32-S3 tidak menyimpan data sementara. Celah lebih dari 5 detik dicatat sebagai data hilang, bukan diperkirakan.
3. **Laju sampel sekitar 1 Hz.** Perubahan yang lebih cepat, misalnya arus awal saat beban tersambung, tidak terekam.
4. **HMI tidak diperiksa langsung.** Berkas HMI tidak diubah. Pengiriman ke HMI pada REV8 hanya diuji melalui kode firmware.

## 7. Laptop dan penyimpanan

1. Perekaman berhenti bila laptop tertidur atau mati.
2. Database bertambah sekitar 6 MB per jam. Tidak ada penghapusan atau pencadangan otomatis di luar cadangan migrasi.
3. Program memakai satu proses. Dua server tidak boleh memakai folder data yang sama.
4. Workbook diperiksa pada Excel 16. LibreOffice dan Google Sheets belum diperiksa.

## 8. Data lama

1. CSV versi 1 tidak mencatat arah arus dan validitas sensor, dan kehilangan sekitar 20 % baris dibandingkan dengan database.
2. Database versi 1 memuat data simulator di antara data perangkat. Data itu ditandai, tidak dihapus.
3. Muatan, energi, dan jumlah trip versi 1 tidak benar. Pakai hasil pengolahan ulang.
4. Pengolahan ulang tidak dapat memulihkan sampel yang tidak pernah tersimpan atau memperbaiki sensor yang rusak saat pengujian.

## 9. Aplikasi Flutter

Aplikasi hanya diperiksa dengan `flutter analyze`, uji widget, build web, dan tampilan pada peramban. Pemasangan pada ponsel Android dan desktop Windows belum diuji. Kendali sesi, ekspor, dan pengolahan ulang hanya ada pada dashboard web.

## 10. Yang perlu dikerjakan berikutnya

| Prioritas | Pekerjaan | Manfaat |
|---|---|---|
| 1 | Kalibrasi arus INA226 dengan clamp meter atau alat ukur terkalibrasi pada minimal lima titik | Status VERIFIED untuk arus, Ah, dan Wh |
| 2 | Kalibrasi ulang keenam NTC bersama pada 25 dan 45 °C, dengan pemeriksaan pada 35 °C | Perbandingan suhu antarsel menjadi sah |
| 3 | Uji kapasitas penuh pada arus rendah | Membuktikan 22 Ah |
| 4 | Pengukuran sambungan jalur daya | Mengurangi panas sebelum 4 dan 6 wirewound |
| 5 | Mencatat dan mencocokkan pengaturan JK BMS | Batas dashboard sesuai proteksi fisik |
| 6 | Pembacaan status MOSFET dan penyebab trip dari JK BMS | Trip terkonfirmasi, bukan perkiraan |
| 7 | Broker MQTT dengan login dan TLS | Data tidak dapat disusupi |
| 8 | Sensor suhu ruang dan suhu LHP | Analisis perpindahan panas |
