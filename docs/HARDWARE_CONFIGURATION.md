# Konfigurasi Perangkat Keras

Dokumen ini mencatat susunan perangkat keras penelitian, pemetaan pin, persamaan konversi sensor, dan cara menyiapkan firmware. Isinya mengikuti firmware Mega R100 REV4 dan ESP32-S3 Current REV7 yang dilaporkan terpasang.

> **Batas dokumen ini.** Pemeriksaan dilakukan pada kode sumber, hasil kompilasi, dan rekaman data. Perangkat fisik, tegangan catu, terminasi CAN, dan panel HMI tidak diperiksa langsung. Catat revisi firmware yang benar-benar terpasang sebelum pengambilan data.

## 1. Baterai

| Parameter | Nilai | Keterangan |
|---|---|---|
| Kimia dan susunan | LiFePO4 6S1P | enam sel prismatik |
| Tegangan nominal | 3.2 V per sel, 19.2 V pack | |
| Tegangan sel maksimum dan minimum | 3.65 V dan 2.50 V | cocokkan dengan lembar data sel |
| Kapasitas nameplate | 30 Ah | dari pabrikan |
| Kapasitas efektif | 22 Ah | dipakai untuk C-rate dan estimasi durasi, **memerlukan uji kapasitas** |

Kapasitas efektif diatur pada `battery.effectiveCapacityAh` di `config/system.json`.

## 2. Susunan perangkat

```mermaid
flowchart LR
  subgraph DAYA["Jalur daya"]
    BP["B+"] --> SH["Shunt eksternal<br/>100 A / 75 mV"] --> WW["Wirewound<br/>N x 3.3 ohm"] --> PM["P- JK BMS"] --> BM["B-"]
  end
  SH -->|"kabel sense + R100"| INA["INA226 0x40"]
  INA -->|"I2C 100 kHz<br/>SDA 20, SCL 21"| M["Mega 2560"]
  JK["JK BMS"] -->|"RS485 115200<br/>TX1 18, RX1 19"| M
  NTC["TT01-TT06"] -->|"A0-A5"| M
  M -->|"MCP2515<br/>CAN 250 kbit/s"| E["ESP32-S3"]
  E -->|"UART 9600<br/>GPIO43 TX, GPIO44 RX"| H["Nextion 5 inci 800 x 480"]
  E -->|"WiFi"| Q["Broker MQTT"]
  M -->|"USB 9600"| U["CSV diagnostik"]
```

| Bagian | Pemetaan dan parameter |
|---|---|
| JK BMS 4–8S sebagai 6S | RS485 Modbus RTU, 115200 bit/s, alamat 0x01, Serial1 Mega (TX 18, RX 19), adaptor arah otomatis. Fungsi baca 0x03. Register 0x1200 tegangan sel, 0x1298 arus, 0x12A0 alarm |
| INA226 (satu unit) | Alamat 0x40, I²C Mega SDA 20 dan SCL 21, 100 kHz. Shunt eksternal high-side 100 A / 75 mV = 0.00075 Ω. Resistor R100 0.100 Ω pada modul masih terpasang |
| NTC 10 kΩ B3950 | TT01–TT06 pada A0–A5 |
| CAN Mega | MCP2515 SoftSPI: MOSI 49, MISO 51, SCK 47, CS 53, INT 45. Kristal 8 MHz |
| CAN ESP32-S3 | MCP2515 SoftSPI: MOSI GPIO12, MISO GPIO11, SCK GPIO13, CS GPIO10, INT GPIO14 |
| Nextion 5 inci | 9600 bit/s 8N1. TX Nextion ke GPIO44 (RX0), RX Nextion dari GPIO43 (TX0) |
| USB ESP32-S3 | USB CDC 115200 untuk debug |
| USB Mega | 9600 bit/s, keluaran CSV diagnostik |

Aturan yang tidak boleh dilanggar:

1. JK BMS adalah satu-satunya proteksi fisik. Firmware hanya membaca register JK BMS dan tidak pernah menulis.
2. INA226, Mega, dan P− JK BMS memakai acuan ground yang sama.
3. Bit alarm JK BMS tidak membuktikan posisi MOSFET. Status MOSFET belum dikirim firmware mana pun.

Menurut [lembar data INA226](https://www.ti.com/lit/ds/symlink/ina226.pdf), register tegangan bus beresolusi 1.25 mV dan register shunt bertanda beresolusi 2.5 µV. Pada shunt 0.00075 Ω, 2.5 µV setara dengan 3.33 mA arus mentah.

## 3. Polaritas pemasangan

| Sensor | Tanda saat discharge | Dasar |
|---|---|---|
| INA226 | positif | firmware REV4 dan `current.polarity.ina` |
| JK BMS | negatif | firmware REV4 dan `current.polarity.bms` |

Rekaman S04, S05, dan S06 (19, 20, dan 25 Desember 2026) menunjukkan INA226 bernilai **negatif** saat discharge, sedangkan keterangan firmware REV4 menyatakan positif. Kemungkinan kabel sense shunt dibalik di antara kedua waktu itu.

Periksa polaritas setiap kali kabel sense dilepas. Pasang satu resistor beberapa detik, lalu lihat halaman Daya. Bila muncul "Arah bertentangan", tukar kabel sense atau ubah `current.polarity.ina`, lalu muat ulang konfigurasi. Selama arah bertentangan, kanal INA226 tidak diintegrasikan.

## 4. NTC dan konversi temperatur

Mega mengubah nilai ADC menjadi temperatur dengan kalibrasi dua titik per sensor.

```text
V        = ADC × 5.0 / 1023
T_dasar  = 19.9 + (V − 2.66) × (24.6 − 19.9) / (2.23 − 2.66)
T_sensor = T_dasar + offset[i]
T        = 19.5 + (T_sensor − 19.5) × (29.0 − 19.5) / (titik_tinggi[i] − 19.5)
```

| Kanal | Pin | Offset (°C) | Titik tinggi (°C) |
|---|---|---:|---:|
| TT01 | A0 | 1.56 | 25.00 |
| TT02 | A1 | 1.98 | 25.07 |
| TT03 | A2 | 1.86 | 24.89 |
| TT04 | A3 | 0.16 | 23.56 |
| TT05 | A4 | 1.24 | 24.36 |
| TT06 | A5 | 0.68 | 23.72 |

Persamaan ini linier dan hanya didukung titik 19.5 °C dan 29.0 °C. Pembacaan di luar rentang itu merupakan ekstrapolasi.

> **Koefisien tidak seragam.** Lereng TT04, TT05, dan TT06 menyimpang 16–30 % dari kurva NTC B3950, sedangkan TT01–TT03 menyimpang 4–7 %. Menurut perhitungan, enam sensor pada suhu 45 °C yang sama akan terbaca 43.6 sampai 52.6 °C. Kalibrasi ulang bersama diperlukan sebelum temperatur antarsel dibandingkan. Data dan langkahnya ada di [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md), bagian 8.

Keadaan sensor menurut rekaman 19–26 Desember 2026:

| Sensor | Temuan | Pemeriksaan yang disarankan |
|---|---|---|
| TT01 | S03, S04, dan S06: nilai mengambang −20 sampai 73 °C, sebagian kosong. S05: tertahan di 54–56 °C. **26 Desember 12:02–12:35: masih mengambang**, melompat lebih dari 5 °C sebanyak 1,129 kali dalam 2,021 sampel | Kabel dan konektor A0. Pola mengambang khas masukan ADC yang terbuka |
| TT04 | S03 dan S04: kosong. S05: terbaca wajar. S06: −17 sampai −0.4 °C, sempat wajar pada 25 Desember pukul ±18:16. **26 Desember 12:02–12:35: kembali −20 sampai 2 °C** | Kabel dan konektor A3 |
| TT03 | Turun dari 22.4 ke ±15 °C pada 25 Desember, 16:53–16:59 | Kontak sensor pada sel |
| Semua | Saat baterai diam, selisih antarsensor mencapai 5–7 °C | Kalibrasi ulang bersama pada satu suhu acuan |

Mega REV5 (belum dipasang) menambah diagnostik: satu konversi dibuang setelah pindah kanal, jeda 2 ms, lalu lima pembacaan diperiksa. Kode ADC 0 atau 1023 membatalkan kanal itu, dan nilai ADC dikirim lewat CAN 0x109 dan 0x10A. Dengan data ini, kabel putus dapat dibedakan dari sensor yang benar-benar panas atau dingin.

## 5. Beban wirewound

| Jumlah paralel | R total | Arus teoritis pada 19.2 V | C-rate teoritis | Daya tiap resistor |
|---:|---:|---:|---:|---:|
| 2 | 1.650 Ω | 11.636 A | 0.529 C | 111.7 W |
| 4 | 0.825 Ω | 23.273 A | 1.058 C | 111.7 W |
| 6 | 0.550 Ω | 34.909 A | 1.587 C | 111.7 W |

Setiap resistor bernilai 3.3 Ω dengan rating 100 W. Pada 19.2 V, daya tiap resistor sudah **melebihi rating** untuk semua jumlah resistor, karena semuanya menerima tegangan yang sama. Heatsink dan kipas menurunkan suhu, tetapi tidak dengan sendirinya membuat susunan ini aman. Rincian persiapan ada di [DISCHARGE_TEST_PROCEDURE.md](DISCHARGE_TEST_PROCEDURE.md).

## 6. HMI Nextion

- Halaman arus (page ID 2) menampilkan **AC01 = INA226 EST** dan **AC02 = JK BMS**, keduanya sebagai besaran tanpa tanda.
- Persamaan AC01 pada REV7 sama dengan persamaan server. Penjelasannya ada di [CURRENT_COMPENSATION_R100.md](CURRENT_COMPENSATION_R100.md).
- Arus yang tidak tersedia ditampilkan sebagai `--`. Halaman suhu dan tegangan memakai penanda `-99.99` untuk nilai tidak sah. Angka ini hanya tampilan dan tidak pernah dikirim ke MQTT.
- Berkas proyek `HMI Battery 5inch.HMI` disimpan di luar repositori. Formatnya biner dan hanya dapat dibuka dengan Nextion Editor, sehingga isi halamannya tidak diperiksa dalam pekerjaan ini.

## 7. Revisi firmware

| Firmware | Lokasi | Keadaan |
|---|---|---|
| Mega R100 REV4 dan ESP32-S3 Current REV7 | di luar repositori | acuan, dilaporkan terpasang |
| Mega R100 REV5 | `arduino/BTMS_Mega_R100_REV5` | lolos kompilasi, **belum di-flash** |
| ESP32-S3 Current REV8 | `arduino/BTMS_ESP32S3_Current_REV8` | lolos kompilasi, **belum di-flash** |
| `arduino/btms_monitoring` | arsip | rancangan enam INA226, tidak sesuai dengan rangkaian ini |

Server mendukung payload REV7 dan REV8. REV8 dan REV5 menambah arus mentah 32 bit, status kalibrasi, validitas tiap kanal, dan diagnostik ADC. Keduanya bersifat opsional: pengujian dapat dilakukan dengan REV4 dan REV7.

Nama revisi pada `meta.expectedFirmware` hanya menyatakan target, bukan bukti firmware yang terpasang.

## 8. Menyiapkan firmware REV5 dan REV8

Langkah ini hanya diperlukan bila firmware akan diperbarui.

1. Periksa `current.r100`, `current.inaShunt`, `current.polarity`, dan `mqtt` pada `config/system.json`.
2. Buat ulang kedua header, lalu periksa hasilnya:

   ```powershell
   node tools/sync-firmware.js
   node --test tests/unit/firmware.test.js
   npm run test:firmware
   ```

   `test:firmware` hanya mengompilasi salinan sementara. Perintah ini tidak membuka port serial dan tidak mengunggah firmware. Kompilasi pertama membutuhkan beberapa menit.
3. Salin `secrets.example.h` menjadi `secrets.h` di folder ESP32-S3, lalu isi nama dan kata sandi WiFi. Berkas `secrets.h` diabaikan Git.
4. Di Arduino IDE, pilih board ESP32-S3 dengan **USB CDC On Boot: Enabled**, lalu unggah secara manual.
5. Setelah unggah, bandingkan AC01, AC02, tegangan, dan temperatur pada HMI dengan dashboard sebelum memulai pengujian.

Lingkungan yang dipakai saat verifikasi: Arduino CLI 1.4.1, Arduino AVR Boards 1.8.7, esp32 3.3.8, ArduinoJson 7.4.3, PubSubClient 2.8. Bila Arduino CLI tidak ditemukan, isi lokasinya pada variabel `ARDUINO_CLI`.

Perubahan konfigurasi server **tidak** otomatis mengubah firmware. Bila gain atau polaritas diubah di server tetapi tidak di ESP32-S3, HMI dan dashboard akan menampilkan nilai yang berbeda. Dashboard memberi peringatan `calibration_mismatch` bila perangkat mengirim versi model yang berbeda.
