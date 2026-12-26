# Kontrak MQTT ESP32-S3

## Transport dan konfigurasi

Gateway REV8 memublikasikan JSON UTF-8 dengan `schema_version=2`, QoS 0, tanpa retain. Parameter bawaan kompatibel dengan perangkat penelitian, yaitu `mqtt://broker.hivemq.com:1883` dan topik `btms/its/cahyo/telemetry/raw`. Broker publik tidak menjamin asal atau kerahasiaan data. Jangan kirim identitas pribadi atau rahasia. Gunakan broker terkontrol dengan autentikasi dan TLS untuk data yang memerlukan jaminan asal. Identitas perangkat dan nomor urut saja tidak membuktikan keaslian.

| Variabel lingkungan Node.js | Padanan pada gateway lokal | Keterangan |
|---|---|---|
| `MQTT_URL` | `MQTT_SERVER`, `MQTT_PORT` | URL lengkap pada server. Host dan port terpisah pada ESP32. |
| `MQTT_TOPIC` | `MQTT_TOPIC` | Topik hardware harus sama pada kedua sisi. |
| `MQTT_CLIENT_ID` | `MQTT_CLIENT_ID` | Gunakan ID berbeda untuk setiap koneksi. |
| `MQTT_TLS` | `MQTT_TLS`, `MQTT_ROOT_CA` | Nilai 1 mengaktifkan TLS. Tentukan port TLS yang sesuai dan CA PEM pada gateway. |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | Nama yang sama | Isi secara lokal. Gateway menolak autentikasi tanpa TLS. |

Konfigurasi target publik berasal dari `config/system.json` dan header hasil `node tools/sync-firmware.js`. Pengaturan lokal gateway menggunakan `secrets.h` yang diabaikan Git. Perubahan lingkungan proses Node.js tidak dikirim ke perangkat. Pastikan sertifikat dan waktu ESP32 memadai jika memakai TLS. Jalur TLS dan autentikasi memerlukan uji broker tersendiri.

```mermaid
flowchart LR
  A[CAN satu seq] --> B[Validitas dan estimasi sekali]
  B --> C[Nextion]
  B --> D[Antrean terbaru]
  D --> E{Data masih segar}
  E -->|Ya| F[Serialisasi dan cek ukuran]
  E -->|Tidak| G[Buang pesan kedaluwarsa]
  F --> H[MQTT QoS 0]
  H --> I[Node.js menyimpan payload asli]
  I --> J[Validasi dan deteksi duplikat]
  J --> K[Dashboard dan ekspor]
```

## Kolom gateway REV8

Nilai sensor yang gagal direpresentasikan dengan `null`. Nol sah hanya jika flag, koneksi dan uji plausibilitas mengizinkan. Semua array memiliki enam posisi sesuai urutan sensor. Nomor bit pertama untuk sensor pertama ialah nol.

| Kolom | Arti |
|---|---|
| `schema_version`, `firmware_version`, `device_id`, `source` | Versi skema MQTT 2, target ESP32S3-REV8, identitas BTMS_ESP32S3, sumber esp32_can. Versi skema basis data terpisah. |
| `seq`, `uptime_ms`, `measurement_timestamp` | Nomor siklus uint8, millis gateway ketika frame pertama tiba, UTC pengukuran bernilai null karena tidak tersedia jam tervalidasi. Uptime bukan waktu Unix. |
| `can_connected`, `can_bus_off`, `can_rx_mask` | Koneksi CAN, TXBO MCP2515 gateway jika diketahui dan mask kehadiran ID mulai 0x100 pada bit 0 sampai 0x10A pada bit 10. |
| `cell_voltages`, `total_cell_voltage` | Tegangan JK langsung per sel dalam V dan jumlah hanya ketika keenam sel sah. |
| `cell_voltage_valid`, `cell_voltage_valid_mask` | Kelengkapan keenam sel dan validitas masing-masing kanal. |
| `pack_voltage_v`, `pack_voltage_valid` | Tegangan INA226 dalam V dari 0x108 jika sah atau 0x103. Validitasnya dapat tetap benar ketika arus 0x103 melampaui rentang. |
| `pack_current_a`, `pack_power_w`, `ina_pack_valid` | Arus signed A dan daya signed W asli 0x103 serta flag gabungannya. Daya 0x103 beresolusi 1 W. |
| `pack_current_kind` | RAW atau COMPENSATED menurut mode dari 0x108. UNKNOWN jika metadata tidak tersedia. |
| `can_current_out_of_range` | Indikasi pelampauan representasi 0x103. Lihat [protokol CAN](CAN_PROTOCOL.md). |
| `shunt_voltage_mv`, `ina_shunt_valid`, `ina_valid` | mV mentah 0x104 dan flag shunt. `ina_valid` merupakan irisan validitas pack lama dan shunt untuk klien terdahulu. |
| `ina_current_raw_a`, `ina_raw_valid`, `ina_raw_source` | Arus mentah bertanda dari CAN_108, atau SHUNT_MV bila dihitung dari shunt. UNKNOWN ketika tidak tersedia. |
| `ina_current_compensated_a`, `ina_compensated_valid` | Estimasi signed A yang juga dipakai AC01. Nilai sah secara numerik dapat berstatus UNVERIFIED. |
| `ina_power_raw_w`, `ina_power_compensated_w` | Tegangan bus × arus masing-masing dengan satuan W. Keduanya memerlukan tegangan sah. |
| `bms_current_a`, `bms_current_valid` | Arus JK asli dengan tanda, dalam A. Magnitudo ditampilkan pada AC02. |
| `current_sign_convention` | INA_POSITIVE_BMS_NEGATIVE untuk discharge. Backend mempertahankan nilai input lalu membalik tanda JK pada kanal normalisasi. |
| `calibration_mode`, `calibration_version`, `calibration_gain`, `calibration_offset_a` | Mode gateway, identitas model, gain tanpa satuan dan offset bertanda dalam A. |
| `calibration_verified`, `calibration_status`, `calibration_source` | Status verifikasi efektif, kondisi kalibrasi dan sumber SHUNT_MV, RAW_A atau UNKNOWN. Sumber RAW_A hanya dipakai bila arus mentah dinyatakan eksplisit. |
| `temperatures_c`, `temperature_valid`, `ntc_valid_mask`, `ntc_valid` | Temperatur hasil konversi Mega sebelum filter server dalam °C, flag per sensor, mask enam bit dan status kelengkapan. |
| `ntc_adc_raw`, `ntc_adc_rail_low_mask`, `ntc_adc_rail_high_mask` | ADC pertama setelah settling dan mask rail dari lima pembacaan. Periksa `can_rx_mask` dan nilai ADC sebelum menafsirkan mask nol pada pengirim lama. |
| `alarm_bits`, `alarm_valid` | uint32 bit alarm JK yang tidak diubah. Tidak ada status MOSFET terkonfirmasi pada firmware ini. |

## Sumber arus dan kompatibilitas

- Pada REV8, satu snapshot memasok AC01 dan MQTT. Nilai estimasi memakai tegangan 0x104 jika tersedia. Resolusi CAN 0,01 mV menyebabkan selisih kecil terhadap kandidat pada CSV USB Mega yang memakai register INA226 sebelum kuantisasi CAN. Bandingkan berdasarkan siklus dan resolusi, bukan kesamaan seluruh digit.
- Data REV7 belum memiliki versi model atau arus estimasi eksplisit. Server dapat menghitung ulang dari shunt valid menurut konfigurasi sesi. Untuk arus gabungan versi lama tanpa shunt, periksa deklarasi `current.legacyPackKind` terhadap mode Mega yang benar. Gunakan UNKNOWN bila sumber belum diketahui. Jangan menerapkan asumsi ini secara massal pada arsip lama.
- Gateway mempertahankan satu antrean snapshot terbaru. Sampel yang tertimpa saat broker lambat tidak dikirim ulang. Pesan berumur 5 s atau lebih dibuang. Saat CAN terputus setelah pernah aktif, satu pesan diagnostik memakai seq terakhir dan uptime deteksi gangguan. Semua kanal ukur menjadi null. Saat tidak ada koneksi broker, pemberitahuan ini bisa tidak sampai.
- Ukuran buffer serialisasi 3072 byte dan paket PubSubClient 4096 byte. Gateway memeriksa alokasi JSON, panjang serialisasi, panjang topik dan overhead MQTT. Payload yang tidak muat tidak dipotong. Uji beban, latensi dan penggunaan heap aktual pada ESP32 tetap diperlukan.
- Data simulator wajib menggunakan jalur simulasi terpisah. Pengujian codec dan kompilasi pada [panduan perangkat](HARDWARE_CONFIGURATION.md) tidak menerbitkan pesan.
