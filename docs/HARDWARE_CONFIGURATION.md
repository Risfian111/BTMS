# Konfigurasi perangkat keras penelitian BTMS

## Batas validasi

Sumber acuan ialah dua lampiran lengkap Mega R100 REV4 dan ESP32-S3 Current REV7. Sketsa revisi ada di `arduino/BTMS_Mega_R100_REV5` dan `arduino/BTMS_ESP32S3_Current_REV8`. Sketsa `arduino/btms_monitoring` merupakan arsip rancangan enam INA226 dan serial lama. Pemetaan itu tidak sesuai dengan rangkaian penelitian ini. Berkas sumber `HMI Battery 5inch.HMI` tidak tersedia dalam repositori maupun lampiran. Periksa ulang objek, font, nomor halaman dan nilai invalid pada panel fisik.

Kompilasi dan pengujian codec dilakukan tanpa flashing. Revisi yang terpasang di perangkat harus dicatat dari pemeriksaan lapangan. Nama revisi pada konfigurasi menunjukkan target. Verifikasi perangkat keras, proteksi fisik, kalibrasi, kemampuan beban dan kestabilan komunikasi masih diperlukan sebelum pengujian.

## Susunan perangkat

| Bagian | Pemetaan dan parameter |
|---|---|
| Baterai | LiFePO4 6S1P, 6 × 3,2 V atau 19,2 V nominal. Kapasitas nameplate 30 Ah. Parameter efektif penelitian 22 Ah, masih memerlukan uji kapasitas. |
| JK BMS 4–8S pada 6S | RS485 Modbus RTU, 115200 bit/s, alamat 0x01, Serial1 Mega TX18/RX19, adaptor arah otomatis. Fungsi baca 0x03. Register 0x1200 berisi enam tegangan sel, 0x1298 arus, 0x12A0 alarm, mengikuti REV4. |
| INA226 tunggal | Alamat 0x40, I²C Mega SDA20/SCL21, 100 kHz, shunt eksternal high-side 100 A / 75 mV (0,00075 Ω), R100 terpasang 0,100 Ω. Referensi ground sesuai perangkat yang dilaporkan pada P− JK, INA dan Mega. |
| NTC 10 kΩ B3950 | TT01–TT06 pada A0–A5. Konversi menggunakan koefisien dua titik aktual di bawah. |
| CAN Mega | MCP2515 SoftSPI MOSI D49, MISO D51, SCK D47, CS D53, INT D45. |
| CAN ESP32-S3 | MCP2515 SoftSPI MOSI GPIO12, MISO GPIO11, SCK GPIO13, CS GPIO10, INT GPIO14. |
| Nextion 5 inci | 800 × 480, 9600 bit/s 8N1, TX Nextion ke GPIO44 RX0, RX Nextion dari GPIO43 TX0. USB CDC 115200 untuk debug ESP32-S3. |
| Diagnostik Mega | Serial USB 9600 untuk CSV. Pin 18/19 tetap untuk JK BMS. CSV ini berbeda dari protokol serial arsip. |

JK BMS mengendalikan proteksi fisik. Firmware membaca register JK tanpa perintah tulis. Periksa peta register dan polaritas pada perangkat yang digunakan. Bit alarm saja tidak mengonfirmasi posisi MOSFET.

Pada [lembar data INA226, bagian register](https://www.ti.com/lit/ds/symlink/ina226.pdf), register bus memiliki langkah 1,25 mV dan register shunt bertanda memiliki langkah 2,5 µV. Mega mempertahankan konfigurasi 0x4127 dari REV4. Batas konversi komponen dan batas representasi CAN tidak menyatakan kapasitas aman rangkaian. Lihat [protokol CAN](CAN_PROTOCOL.md) dan [model R100](CURRENT_COMPENSATION_R100.md).

```mermaid
flowchart LR
  A[Sel 1 sampai 6] --> B[JK BMS]
  B -->|RS485 Modbus baca| M[Mega 2560]
  C[Shunt eksternal dan R100] --> I[INA226]
  I -->|I²C| M
  D[NTC TT01 sampai TT06] -->|A0 sampai A5| M
  M --> E[CSV USB dan diagnostik ADC]
  M -->|CAN| G[ESP32-S3]
  G --> H[Nextion]
  G --> J[MQTT]
```

## Konversi suhu dan audit TT01

REV5 membuang konversi awal setelah berpindah kanal dan menunggu 2 ms sebagaimana REV4. Pembacaan berikutnya, `ADC`, tetap menjadi masukan suhu. Empat konversi tambahan memeriksa minimum, maksimum dan sentuhan rail. CSV USB menyimpan ADC pertama, minimum dan maksimum. CAN menyampaikan ADC pertama serta bit rail. Setiap sentuhan kode 0 atau 1023 membatalkan temperatur kanal itu. Penyebabnya dapat berupa kabel, kontak, gangguan, catu, rangkaian pembagi atau sensor. Pastikan orientasi pembagi sebelum menyimpulkan hubungan singkat atau rangkaian terbuka.

| Kanal | Pin | Offset (°C) | Sensor titik tinggi (°C) |
|---|---|---:|---:|
| TT01 | A0 | 1,56 | 25,00 |
| TT02 | A1 | 1,98 | 25,07 |
| TT03 | A2 | 1,86 | 24,89 |
| TT04 | A3 | 0,16 | 23,56 |
| TT05 | A4 | 1,24 | 24,36 |
| TT06 | A5 | 0,68 | 23,72 |

Persamaan yang dipertahankan dari lampiran REV4 menggunakan acuan ADC 5,0 V dan suhu dalam °C.

```text
V = ADC × 5,0 / 1023
T_base = 19,9 + (V − 2,66) × (24,6 − 19,9) / (2,23 − 2,66)
T_sensor = T_base + offset[i]
T = 19,5 + (T_sensor − 19,5) × (29,0 − 19,5) / (sensor_high[i] − 19,5)
```

Belum ada bukti bahwa ekstrapolasi linier di luar titik kalibrasi tersebut akurat. Bandingkan TT01 dengan termometer independen serta ADC mentah selama kondisi stabil. Catat setiap perubahan posisi sensor, kabel, konektor dan versi kalibrasi. Lonjakan yang terukur tetap perlu ditinjau sebagai risiko panas atau gangguan sensor.

## Penyiapan dan kompilasi Windows

1. Verifikasi konfigurasi publik di `config/system.json`, khususnya `current.r100`, `current.inaShunt` dan `mqtt`. Perubahan konfigurasi server tidak memperbarui perangkat secara otomatis.
2. Jalankan perintah PowerShell berikut dari akar repositori. Setelah perubahan parameter yang sah, jalankan `node tools/sync-firmware.js` untuk membuat ulang kedua header sebelum pemeriksaan.
3. Gunakan Arduino CLI 1.4.1, Arduino AVR Boards 1.8.7, esp32 3.3.8, ArduinoJson 7.4.3 dan PubSubClient 2.8 sesuai lingkungan verifikasi. Jika CLI tidak terdeteksi, tentukan lokasi executable melalui `ARDUINO_CLI`.

```powershell
node tools/sync-firmware.js --check
node --test tests/unit/firmware.test.js
node tools/check-firmware.js
```

Pemeriksaan membangun salinan sementara untuk `arduino:avr:mega:cpu=atmega2560` dan `esp32:esp32:esp32s3:USBMode=hwcdc,CDCOnBoot=cdc`. Runner memakai templat publik tanpa jaringan pribadi. Tidak ada langkah upload, pembukaan port serial perangkat atau pengiriman MQTT. Untuk menjalankan tes codec C++ diperlukan clang++ dengan target wasm32 dan wasm-ld. Jika perlu, tentukan lokasi melalui `BTMS_CLANG`. Periksa jumlah tes yang dilewati.

Untuk persiapan lokal di Arduino IDE, salin `secrets.example.h` sebagai `secrets.h` di folder ESP32 dan isi pengaturan jaringan secara lokal. File tersebut diabaikan oleh Git. Tanpa SSID, tugas jaringan tidak dijalankan dan pemantauan CAN/HMI tetap tersedia. Gunakan USB CDC On Boot dan periksa pilihan board, flash serta partisi terhadap modul fisik. Lihat [kontrak MQTT](MQTT_SCHEMA.md) untuk TLS dan konfigurasi server.

Pada halaman arus Nextion ID 2, AC01 menampilkan magnitudo estimasi INA226 atau RAW ketika model dinonaktifkan. AC02 menampilkan magnitudo JK BMS. Arus hilang ditandai `--`. Objek Xfloat lama di halaman suhu dan tegangan menggunakan penanda `-99.99` saat invalid. Angka ini tidak disimpan sebagai pengukuran di MQTT. Periksa tampilan sentinel, ketepatan pembulatan dan respons halaman pada panel sebelum penggunaan.
