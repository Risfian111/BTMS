# Kontrak Data MQTT

Dokumen ini menjelaskan pesan yang dikirim ESP32-S3, aturan penerimaan di server, dan pengaturan broker.

## 1. Koneksi

| Parameter | Nilai bawaan | Pengaturan server | Pengaturan ESP32-S3 (`secrets.h`) |
|---|---|---|---|
| Broker | `mqtt://broker.hivemq.com:1883` | `MQTT_URL` | `MQTT_SERVER`, `MQTT_PORT` |
| Topic | `btms/its/cahyo/telemetry/raw` | `MQTT_TOPIC` | `MQTT_TOPIC` |
| Client ID | acak setiap server menyala | `MQTT_CLIENT_ID` | `MQTT_CLIENT_ID` |
| TLS | tidak aktif | `MQTT_TLS=1` | `MQTT_TLS`, `MQTT_ROOT_CA` |
| Nama pengguna dan kata sandi | kosong | `MQTT_USERNAME`, `MQTT_PASSWORD` | nama yang sama |
| QoS dan retain | QoS 0, tanpa retain | - | - |

Nilai bawaan berada di `config/system.json`. Pengaturan pribadi ditulis di `.env` (server) dan `secrets.h` (ESP32-S3). Kedua berkas itu diabaikan Git.

- Server dan ESP32-S3 harus memakai broker dan topic yang sama. Mengubah `.env` tidak mengubah perangkat.
- Gunakan client ID yang berbeda untuk setiap koneksi. Broker memutus klien lama bila ID yang sama tersambung lagi.
- `MQTT_TLS=1` mengubah skema `mqtt://` menjadi `mqtts://` dan port 1883 menjadi 8883. Untuk broker dengan CA sendiri, tambahkan `NODE_EXTRA_CA_CERTS=C:\lokasi\ca.pem` pada lingkungan Windows sebelum menjalankan server.
- Server menyambung ulang setiap 3 s bila koneksi terputus. Data dinyatakan basi (`DATA_STALE`) setelah 5 s tanpa sampel.

> **Broker publik tidak memiliki kendali akses.** Siapa pun dapat membaca dan mengirim pesan pada topic yang sama. Untuk pengambilan data, gunakan broker sendiri dengan TLS dan kata sandi bila memungkinkan. Sebagai pengaman tambahan, isi `ingest.allowedDeviceIds` dengan `["BTMS_ESP32S3"]` agar ID perangkat lain ditolak. Pengaman ini tidak membuktikan keaslian pengirim.

## 2. Alur MQTT

```mermaid
flowchart TD
  A["ESP32-S3: satu siklus CAN"] --> B["Antrean berisi satu data terbaru"]
  B --> C{"Umur data < 5 s dan broker tersambung?"}
  C -->|"tidak"| X["Dibuang, tidak dikirim ulang"]
  C -->|"ya"| D["Publikasi JSON, QoS 0"]
  D --> E["Broker"] --> F["Server"]
  F --> G{"JSON sah, paling besar 8192 byte,<br/>array enam elemen, seq 0-255?"}
  G -->|"tidak"| R["Ditolak dan dicatat di ingest_rejects"]
  G -->|"ya"| H{"Sudah pernah diterima?"}
  H -->|"ya"| I["Dihitung sebagai duplikat"]
  H -->|"tidak"| J{"Urutan dan waktu maju,<br/>perangkat sesuai sesi?"}
  J -->|"tidak"| R
  J -->|"ya"| K["Diproses, disimpan, dan disiarkan"]
```

## 3. Payload REV7 (format yang dipakai saat ini)

Payload REV7 tidak memiliki `schema_version`, sehingga server memperlakukannya sebagai skema 1. Contoh berikut diambil dari sesi S06 pada 25 Desember 2026 pukul 17:26:59 WIB:

```json
{
  "device_id": "BTMS_ESP32S3",
  "seq": 221,
  "source": "esp32_can",
  "cell_voltages": [3.215, 3.145, 3.215, 3.203, 3.209, 3.183],
  "total_cell_voltage": 19.17,
  "bms_current_a": -10.108,
  "bms_current_valid": true,
  "pack_voltage_v": 18.778,
  "pack_current_a": -6.367,
  "pack_power_w": -120,
  "shunt_voltage_mv": -4.78,
  "ina_pack_valid": true,
  "ina_shunt_valid": true,
  "ina_valid": true,
  "alarm_bits": 0,
  "alarm_valid": true,
  "cell_voltage_valid": true,
  "can_connected": true,
  "uptime_ms": 2532250,
  "temperatures_c": [42.38, 22.31, 22.19, -8.29, 20.75, 17.87],
  "temperature_valid": [true, true, true, true, true, true],
  "ntc_valid_mask": 63,
  "ntc_valid": true
}
```

Tiga hal pada contoh ini perlu diperhatikan:

- Arus INA226 bernilai negatif karena polaritas pemasangan saat itu berbeda dari sekarang. Lihat bagian Polaritas pada [HARDWARE_CONFIGURATION.md](HARDWARE_CONFIGURATION.md).
- `pack_current_a` adalah arus mentah yang terdampak R100. Dari `shunt_voltage_mv` −4.78 mV, INA226 EST bernilai −10.055 A, sedangkan JK BMS membaca −10.108 A.
- Perangkat menandai TT01 (42.38 °C) dan TT04 (−8.29 °C) sah, padahal kedua sensor itu bermasalah. Karena itu server tetap menilai kewajaran setiap sensor.

## 4. Payload REV8 (skema 2)

REV8 mempertahankan semua nama kolom REV7 dan menambah kolom berikut.

| Kolom | Arti |
|---|---|
| `schema_version` | 2 |
| `firmware_version` | `ESP32S3-REV8` |
| `measurement_timestamp` | `null`, karena perangkat tidak memiliki jam UTC |
| `can_bus_off`, `can_rx_mask` | Status bus-off MCP2515 dan frame yang diterima. Bit 0 = 0x100, bit 10 = 0x10A |
| `can_current_out_of_range` | Arus melampaui rentang CAN 0x103 |
| `pack_voltage_valid` | Validitas tegangan INA226, terpisah dari arus |
| `pack_current_kind` | Isi `pack_current_a`: `RAW`, `COMPENSATED`, atau `UNKNOWN` |
| `ina_current_raw_a`, `ina_raw_valid`, `ina_raw_source` | Arus mentah bertanda. Sumbernya `CAN_108`, `SHUNT_MV`, atau `UNKNOWN` |
| `ina_current_compensated_a`, `ina_compensated_valid` | INA226 EST bertanda, nilai yang sama dengan AC01 pada HMI |
| `ina_power_raw_w`, `ina_power_compensated_w` | Tegangan INA226 × arus masing-masing |
| `current_sign_convention` | Mis. `INA_POSITIVE_BMS_NEGATIVE` untuk keadaan discharge. Dibuat dari `current.polarity` oleh `tools/sync-firmware.js` |
| `calibration_mode`, `calibration_version`, `calibration_gain`, `calibration_offset_a` | Model R100 yang dipakai perangkat |
| `calibration_verified`, `calibration_status`, `calibration_source` | Status verifikasi dan sumber perhitungan |
| `cell_voltage_valid_mask` | Validitas tiap sel. Bit 0 = sel 1 |
| `ntc_adc_raw`, `ntc_adc_rail_low_mask`, `ntc_adc_rail_high_mask` | Nilai ADC dan penanda batas bawah atau atas |

Kanal yang gagal selalu dikirim sebagai `null`. Tidak ada kolom REV7 yang berubah arti. Skema payload terpisah dari versi skema database.

Ukuran penyangga: REV7 memakai JSON 1536 byte dan paket 2048 byte, sedangkan REV8 memakai JSON 3072 byte dan paket 4096 byte. Payload yang tidak muat tidak dipotong, melainkan tidak dikirim.

## 5. Aturan penerimaan di server

### 5.1 Waktu dan urutan

- **Waktu pengukuran** diperkirakan dari `uptime_ms` ditambah selisih terkecil antara waktu terima dan uptime pada 120 sampel terakhir. Dengan cara ini, keterlambatan jaringan tidak menggeser waktu pengukuran.
- **Duplikat** dikenali dari gabungan perangkat, urutan penyalaan (boot), `seq`, dan uptime. `seq` saja tidak cukup karena berulang setiap 256 siklus.
- **Reboot** dikenali dari uptime yang turun. Integrasi diputus dan dicatat sebagai data hilang.
- **Sampel terlambat** tetap dipakai bila uptime dan `seq` membuktikan bahwa sampel itu bersambung. Sampel ini mendapat peringatan `late_delivery`.
- **Celah** `seq` dihitung sebagai paket hilang. Integrasi hanya diputus bila jarak waktunya lebih dari 5 s.

### 5.2 Kode penolakan

Payload berikut tidak dipakai. Kode, waktu, dan isi pesannya disimpan pada tabel `ingest_rejects` dan ditampilkan di halaman Database.

| Kode | Arti |
|---|---|
| `INVALID_INPUT`, `INVALID_JSON`, `NOT_AN_OBJECT` | Bukan objek JSON yang sah |
| `PAYLOAD_TOO_LARGE` | Lebih dari 8192 byte |
| `SIMULATED_IN_LIVE` | Bertanda `"simulated": true` |
| `DEVICE_NOT_ALLOWED` | `device_id` tidak terdaftar pada `ingest.allowedDeviceIds` |
| `SEQ_INVALID` | `seq` bukan bilangan bulat 0–255 |
| `CELL_ARRAY_INVALID`, `TEMPERATURE_ARRAY_INVALID`, `TEMPERATURE_VALID_ARRAY_INVALID` | Jumlah elemen array tidak enam |
| `DUPLICATE` | Sudah pernah diterima. Hanya dihitung, isinya tidak disimpan |
| `FOREIGN_DEVICE` | Sesi sedang merekam perangkat lain |
| `OUT_OF_ORDER` | Datang setelah sampel yang lebih baru |
| `TIMESTAMP_BACKWARDS` | Waktu pengukuran tidak maju |
| `STALE_MEASUREMENT` | Berumur lebih dari 5 s dan tidak bersambung |
| `LOG_LIMITED` | Lebih dari 60 penolakan per menit. Jumlah sisanya ada pada kolom `detail` |

### 5.3 Peringatan per sampel

Peringatan tidak menolak payload. Kanal yang bermasalah menjadi `null`, lalu kodenya disimpan pada kolom `warnings`. Contohnya `ina_pack_invalid`, `ina_pack_frame_invalid`, `can_current_out_of_range`, `polarity_mismatch`, `calibration_mismatch`, `sensor_fault`, `seq_gap`, dan `device_reboot`. Daftar lengkap beserta artinya ada di `server/ingest/errors.js`.

## 6. Sumber nilai arus

Server memilih sumber INA226 EST dengan urutan tetap, tanpa menebak dari besar angka:

1. `ina_current_compensated_a` yang disertai `calibration_version` (REV8).
2. Dihitung dari `shunt_voltage_mv` yang sah (REV7, persamaan sama dengan HMI).
3. Dihitung dari arus yang dinyatakan mentah, yaitu `ina_current_raw_a` atau `pack_current_a` dengan `pack_current_kind = RAW`.
4. Selain itu, INA226 EST kosong dan statusnya `UNKNOWN`.

Rinciannya ada di [CURRENT_COMPENSATION_R100.md](CURRENT_COMPENSATION_R100.md).

## 7. Simulasi

Data simulasi tidak boleh masuk ke topic perangkat asli.

- `npm run sim` tidak memakai MQTT. Data disimpan di `data/sim/` dengan database terpisah.
- `node tools/sim-publisher.js` mengirim payload bertanda `"simulated": true` dengan `device_id` `BTMS_SIM` ke `mqtt.simTopic`. Alat ini menolak topic perangkat asli.
- Server dalam mode hardware menolak payload bertanda simulasi (`SIMULATED_IN_LIVE`).
