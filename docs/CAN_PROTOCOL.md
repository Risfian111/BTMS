# Protokol CAN Mega 2560 ke ESP32-S3

## 1. Parameter bus

| Parameter | Nilai |
|---|---|
| Pengendali | MCP2515 pada kedua sisi, kristal 8 MHz |
| Laju bit | 250 kbit/s |
| ID | standar 11 bit |
| Panjang data (DLC) | 8 byte |
| Urutan byte | big-endian |
| Periode siklus | sasaran 1 s, jeda 20 ms antarframe |
| `seq` | uint8, sama untuk semua ID dalam satu siklus, kembali ke 0 setelah 255 |

Penerima mengabaikan frame RTR, ID extended, DLC selain 8, dan ID yang muncul dua kali dalam satu siklus.

## 2. Daftar frame

Nomor byte dimulai dari nol.

| ID | Nilai | Flag atau mask | Byte `seq` |
|---|---|---|---|
| 0x100 | 0–5: tiga uint16, tegangan sel 1–3 (mV) | 6: status pembacaan JK | 7 |
| 0x101 | 0–5: tiga uint16, tegangan sel 4–6 (mV) | 6: status pembacaan JK | 7 |
| 0x102 | 0–5: tiga int16, TT01–TT03 (0.01 °C) | 6: bit 0–2 per kanal | 7 |
| 0x103 | 0–1: uint16 tegangan pack INA226 (mV); 2–3: int16 arus (mA); 4–5: int16 daya (W) | 6: validitas gabungan | 7 |
| 0x104 | 0–1: int16 tegangan shunt mentah (0.01 mV) | 2: validitas shunt | 3 |
| 0x105 | 0–3: int32 arus JK BMS bertanda (mA) | 4: validitas arus JK | 5 |
| 0x106 | 0–3: uint32 bit alarm JK BMS | 4: validitas alarm | 5 |
| 0x107 | 0–5: tiga int16, TT04–TT06 (0.01 °C) | 6: bit 0–2 per kanal | 7 |
| 0x108 | 0–3: int32 arus mentah INA226 (mA); 4–5: uint16 tegangan (mV) | 6: status ekstensi | 7 |
| 0x109 | 0–5: tiga uint16, ADC TT01–TT03 | 6: batas ADC | 7 |
| 0x10A | 0–5: tiga uint16, ADC TT04–TT06 | 6: batas ADC | 7 |

ID 0x100–0x107 berasal dari Mega REV4 dan tidak diubah. ID 0x108–0x10A hanya dikirim Mega REV5.

- Flag bernilai 1 berarti pembacaan tersedia. Bila flag nol, isi byte diabaikan.
- Mask tiga kanal menempatkan sensor pertama pada bit 0.
- Pada 0x109 dan 0x10A, bit 0–2 menandai batas bawah ADC (kode 0) dan bit 3–5 menandai batas atas (kode 1023).

## 3. Alur data

```mermaid
flowchart LR
  A["Mega: satu siklus pembacaan"] --> B["0x100-0x107<br/>frame utama"]
  A --> C["0x108<br/>arus mentah 32 bit"]
  A --> D["0x109, 0x10A<br/>diagnostik ADC"]
  B --> E{"ID, DLC, dan seq sesuai?"}
  C --> E
  D --> E
  E -->|"ya"| F["Gabungkan dalam satu siklus"]
  E -->|"tidak"| G["Abaikan frame"]
  F --> H{"Siklus selesai?<br/>REV7: delapan ID lengkap<br/>REV8: lengkap, seq berganti, atau 700 ms"}
  H -->|"ya"| I["Konversi satuan dan validitas<br/>kanal hilang = null"]
  I --> J["Nextion"]
  I --> K["Antrean MQTT"]
```

## 4. Rentang arus 0x103

Arus pada 0x103 memakai int16 dalam mA, sehingga rentangnya **−32.768 sampai +32.767 A**. Arus di luar rentang itu tidak dapat dikirim lewat frame ini.

| Bagian | Yang dilakukan bila arus di luar rentang |
|---|---|
| Mega REV4 dan REV5 | Menandai 0x103 tidak sah sebelum konversi. Nilai tidak dipotong dan tidak berputar (overflow) |
| ESP32-S3 REV8 | Mengirim `pack_current_a = null` dan `can_current_out_of_range = true`. Arus mentah tetap dikirim dari 0x108 |
| Server | Memakai tegangan shunt 0x104 untuk menghitung arus, menandai `can_current_out_of_range`, dan tidak menampilkan nol |

Tegangan shunt 0x104 mampu mewakili ±327.67 mV, jauh di atas rentang ukur INA226 (±81.92 mV), sehingga frame ini tidak menjadi pembatas.

Arus **mentah** enam wirewound belum tentu melampaui rentang. Bila arus sebenarnya 34.909 A dan model R100 berlaku, arus mentah INA226 hanya sekitar 22.10 A. Pelampauan terjadi pada arus terkompensasi atau bila resistor R100 dilepas. Peringatan `CAN_103_RANGE` di dashboard dihitung dari arus teoritis dan berlaku sebagai peringatan perencanaan.

## 5. Ekstensi Mega REV5

Isi byte 6 pada 0x108:

| Bit | Arti |
|---|---|
| 0 | arus mentah dan tegangan bus tersedia |
| 1 | arus yang dipilih Mega tidak dapat diwakili 0x103 |
| 2–3 | mode Mega: 0 RAW, 1 PREVIEW, 2 COMPENSATED |
| 4–7 | cadangan, nol |

Arus pada 0x108 selalu mentah. Pada mode 2, arus 0x103 berisi nilai terkompensasi, sedangkan ESP32-S3 menghitung estimasinya dari 0x104 atau 0x108. Dengan demikian gain tidak dikalikan dua kali.

ESP32-S3 REV7 hanya menerima ID 0x100–0x107, sehingga frame tambahan diabaikan. Periksa kompatibilitas ini pada bus fisik sebelum memakai Mega REV5 bersama REV7.

## 6. Waktu dan gangguan

- Nilai JK BMS berasal dari tiga permintaan Modbus terpisah dengan umur paling lama 5 s. `seq` yang sama menunjukkan satu siklus pengiriman, bukan pembacaan yang tepat serentak. Pada rekaman nyata, arus JK BMS tertinggal 1–3 sampel dari INA226.
- ESP32-S3 REV7 hanya mengirim siklus yang delapan framenya lengkap. Siklus yang tidak lengkap terlihat di server sebagai celah `seq`. REV8 menutup siklus ketika delapan ID utama lengkap, ketika `seq` berikutnya tiba, atau setelah 700 ms, sehingga siklus sebagian tetap dikirim dengan kanal hilang bernilai `null`.
- Tanpa frame baru selama 5 s, ESP32-S3 REV8 mengosongkan tampilan dan mengirim satu pesan `can_connected = false`. REV7 berhenti mengirim data. Server menangani keduanya sebagai data hilang.
- Bus-off pada pengendali setempat dibaca dari bit TXBO register EFLG (0x2D), sesuai [lembar data MCP2515](https://ww1.microchip.com/downloads/en/DeviceDoc/MCP2515-Stand-Alone-CAN-Controller-with-SPI-20001801J.pdf). Frame yang hilang saja belum membuktikan bus-off. Periksa terminasi 120 Ω di kedua ujung, sambungan CANH/CANL, dan ground.

## 7. Bit alarm JK BMS

Bit alarm dikirim utuh pada 0x106 dan disimpan apa adanya. Dashboard menerjemahkan bit berikut menurut pemetaan firmware Mega REV4:

| Bit | Arti |
|---|---|
| 4 | Tegangan sel berlebih (cell OVP) |
| 5 | Tegangan pack berlebih (pack OVP) |
| 6 | Arus charge berlebih (charge OCP) |
| 11 | Tegangan sel kurang (cell UVP) |
| 12 | Tegangan pack kurang (pack UVP) |
| 13 | Arus discharge berlebih (discharge OCP) |

Bit lain ditampilkan sebagai nomor bit. Cocokkan pemetaan ini dengan dokumen register JK BMS yang terpasang. Pemetaannya dapat diubah pada `alarms.bmsAlarmBits`.

## 8. Pengujian

`node --test tests/unit/firmware.test.js` menjalankan kode C++ pengemas CAN dan persamaan R100 sebagai WebAssembly, lalu membandingkannya dengan server. Pengujian ini memerlukan clang++ dan wasm-ld. Pengujian ini **tidak** mengukur sinyal SPI, terminasi, atau waktu CAN fisik.
