# Protokol CAN Mega–ESP32-S3

MCP2515 memakai kristal 8 MHz, 250 kbit/s, ID standar 11 bit, DLC 8 dan urutan byte big-endian. Penomoran byte dimulai dari nol. Nomor urut `seq` adalah uint8 yang sama untuk semua ID dalam satu siklus. Setelah 255, nomor urut kembali ke 0. Penerima mengabaikan RTR, ID extended, DLC selain delapan dan kemunculan kedua ID pada siklus yang sama.

| ID | Nilai | Flag atau mask | Byte seq |
|---|---|---|---|
| 0x100 | Byte 0–5, 3 × uint16 mV sel 1–3 | 6, status pembacaan JK | 7 |
| 0x101 | Byte 0–5, 3 × uint16 mV sel 4–6 | 6, status pembacaan JK | 7 |
| 0x102 | Byte 0–5, 3 × int16 per 0,01 °C TT01–03 | 6, bit 0–2 per kanal | 7 |
| 0x103 | Byte 0–1 uint16 mV, 2–3 int16 mA, 4–5 int16 W | 6, validitas gabungan V/I/P | 7 |
| 0x104 | Byte 0–1 int16 per 0,01 mV, shunt mentah | 2, validitas shunt | 3 |
| 0x105 | Byte 0–3 int32 mA bertanda JK | 4, validitas arus JK | 5 |
| 0x106 | Byte 0–3 uint32 bit alarm JK | 4, validitas alarm | 5 |
| 0x107 | Byte 0–5, 3 × int16 per 0,01 °C TT04–06 | 6, bit 0–2 per kanal | 7 |
| 0x108 | Byte 0–3 int32 mA mentah INA, 4–5 uint16 mV INA | 6, status ekstensi | 7 |
| 0x109 | Byte 0–5, 3 × uint16 ADC TT01–03 | 6, rail lokal | 7 |
| 0x10A | Byte 0–5, 3 × uint16 ADC TT04–06 | 6, rail lokal | 7 |

Nilai validitas tunggal 1 berarti pembacaan tersedia. Penerima mengabaikan byte pengisi ketika validitas nol. Setiap mask tiga kanal mengurutkan sensor pertama pada bit 0. Untuk diagnostik ADC, bit 0–2 menandai rail bawah dan bit 3–5 rail atas pada salah satu dari lima pembacaan. Data 0 dan 1023 di sini adalah kode ADC diagnostik, bukan temperatur.

## Ekstensi REV5

Mega REV5 mengirim tiga ID baru sebelum 0x102 dan 0x107. Urutan relatif dan isi delapan ID REV4 dipertahankan. Penerima REV7 yang membatasi ID ke 0x100–0x107 mengabaikan ekstensi. Uji kompatibilitas fisik dan periksa konflik ID pada bus sebelum penggunaan. Gateway REV8 tetap membaca siklus tanpa ekstensi.

Pada 0x108, bit 0 menyatakan arus mentah dan tegangan bus tersedia. Bit 1 menunjukkan arus yang dipilih Mega tidak terwakili oleh 0x103. Bit 2–3 menyatakan mode Mega, yaitu 0 RAW, 1 PREVIEW atau 2 COMPENSATED. Bit 4–7 dicadangkan nol. Arus 0x108 selalu mentah. Pada mode 2, arus 0x103 mengikuti pilihan terkompensasi Mega. Gateway menghitung estimasi dari 0x104, dengan cadangan 0x108, sehingga tidak menggandakan gain pada arus 0x103.

Rentang 0x103 adalah −32,768 hingga +32,767 A. Di luar rentang ini Mega membatalkan status 0x103 sebelum konversi int16. Gateway mengirim `pack_current_a=null`, `can_current_out_of_range=true` dan tetap mengirim arus mentah 0x108 yang valid. Pada Mega lama tanpa 0x108, gateway hanya dapat mengindikasikan kemungkinan pelampauan berdasarkan shunt terukur dan 0x103 yang tidak sah. Arus teoritis 34,909 A pada 6 resistor paralel dan 19,2 V merupakan peringatan perencanaan. Nilai tersebut tidak membuktikan bahwa arus mentah 0x103 melampaui rentangnya.

```mermaid
flowchart LR
  A[Snapshot Mega] --> B[0x100 sampai 0x107]
  A --> C[0x108 arus mentah dan tegangan]
  A --> D[0x109 dan 0x10A diagnostik ADC]
  B --> E{ID dan seq sesuai}
  C --> E
  D --> E
  E -->|Ya| F[Gabungkan hanya dalam satu siklus]
  E -->|Tidak| G[Tolak duplikat atau frame tidak sah]
  F --> H[Konversi satuan dan validitas]
  H --> I[Nextion]
  H --> J[Antrean MQTT]
```

## Waktu dan gangguan

- Periode target Mega 1 s dengan jeda 20 ms antarframe. Ketepatan periode dan keterlambatan RS485 harus diukur pada perangkat. Pembacaan JK berasal dari cache tiga permintaan Modbus berbeda dengan batas umur 5 s. Nomor urut sama menunjukkan siklus yang sama, tanpa jaminan bahwa konversi sensor serentak.
- Gateway menutup siklus saat delapan ID lama lengkap, saat seq berikutnya tiba atau setelah 700 ms. Kanal hilang menjadi null. Laju serta urutan aktual perlu diperiksa jika pengirim lain menggunakan bus yang sama.
- Jika tidak ada frame baru selama 5 s, setelah pernah menerima seq sah gateway mengosongkan tampilan dan mengantrekan satu pemberitahuan kehilangan CAN dengan seq terakhir. Saat boot tanpa seq sah, tidak dibuat sampel. Ketiadaan pesan harus ditangani sebagai kehilangan data.
- EFLG 0x2D bit 5 TXBO menunjukkan bus-off pengendali setempat menurut [lembar data MCP2515, register 6-3](https://ww1.microchip.com/downloads/en/DeviceDoc/MCP2515-Stand-Alone-CAN-Controller-with-SPI-20001801J.pdf). Bus-off pada Mega dilatch untuk pemeriksaan manual. Hilangnya frame tidak cukup untuk menyatakan bus-off pada Mega. Periksa diagnostik USB, terminasi, koneksi dan status pengendali sebelum melanjutkan.
- Bit alarm 0x106 tetap tersedia utuh saat sah. Register ini tidak mengirim status MOSFET. Interpretasi bit proteksi harus dikonfirmasi terhadap model dan revisi JK BMS aktual.

Verifikasi perangkat lunak tersedia melalui `node --test tests/unit/firmware.test.js`. Pengujian menjalankan codec C++ sebagai WebAssembly jika clang++ dan wasm-ld tersedia. Pengujian ini tidak mengukur sinyal SPI, terminasi atau waktu CAN fisik.
