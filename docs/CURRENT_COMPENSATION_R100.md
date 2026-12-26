# Kompensasi Arus INA226 akibat R100

Dokumen ini menjelaskan mengapa INA226 membaca arus lebih kecil daripada arus sebenarnya, model yang dipakai untuk memperkirakan arus itu, cara server menerapkannya, serta batas pembuktiannya.

> **Status saat ini: PREVIEW dan UNVERIFIED.** Koefisien diturunkan dari satu titik pembanding JK BMS. JK BMS bukan alat ukur acuan. Sebelum dipakai sebagai hasil akhir penelitian, koefisien harus diperiksa dengan alat ukur independen menurut [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md).

## 1. Penyebab yang dimodelkan

Modul INA226 membawa resistor R100 (0.100 Ω) di antara kedua terminal sense. Resistor ini tetap terpasang ketika shunt eksternal 100 A / 75 mV dipakai. Akibatnya terbentuk rangkaian berikut:

```text
              I_total
   B+ ───────────●──────────────[ R_EXTERNAL 0.00075 Ω ]──────────────●─────── beban
                 │                                                    │
                 └──[ kabel sense + ]──●──[ R100 0.100 Ω ]──●──[ kabel sense − ]──┘
                                       └── INA226 mengukur ─┘
                                               V_module
```

R100 terhubung seri dengan kabel sense, dan rangkaian seri itu paralel dengan shunt eksternal. Sebagian kecil arus mengalir melalui kabel sense, sehingga sebagian tegangan shunt jatuh pada kabel dan konektor. INA226 hanya melihat tegangan pada R100, bukan tegangan shunt seutuhnya.

Resistansi kabel, konektor, dan jalur PCB digabung menjadi satu parameter `R_LOOP`.

## 2. Persamaan

```text
V_module        = V_shunt_terbaca − INA_ZERO_A × R_EXTERNAL
I_sense         = V_module / R100
V_external      = V_module + I_sense × R_LOOP
I_external      = V_external / R_EXTERNAL
I_total         = I_external + I_sense
```

Dengan `I_raw = V_shunt_terbaca / R_EXTERNAL`, kelima persamaan tersebut menjadi satu garis lurus:

```text
gain    = 1 + (R_LOOP + R_EXTERNAL) / R100
I_total = (I_raw − INA_ZERO_A) × gain
```

Bila masukannya tegangan shunt dalam milivolt, gunakan `I_raw = shunt_mv / 0.75`.

| Parameter | Nilai | Satuan | Asal |
|---|---:|---|---|
| `R_EXTERNAL` | 0.00075 | Ω | rating shunt 75 mV / 100 A |
| `R100` | 0.100 | Ω | tulisan pada resistor, belum diukur |
| `R_LOOP` | 0.057153 | Ω | **estimasi** dari pembanding JK BMS, belum diukur |
| `INA_ZERO_A` | −0.0054175 | A | pembacaan INA226 tanpa arus |
| `gain` | 1.579030 | - | dihitung dari ketiga resistansi |

Parameter tersebut disimpan pada `current.r100` di `config/system.json`. Server menolak berjalan bila `gain` tidak sesuai dengan ketiga resistansinya.

## 3. Alur kompensasi

```mermaid
flowchart TD
  P["Payload MQTT"] --> M{"Mode kompensasi"}
  M -->|"RAW"| R0["Hanya arus mentah<br/>sumber DISABLED"]
  M -->|"PREVIEW atau COMPENSATED"| F{"Ada nilai kompensasi<br/>dan calibration_version?"}
  F -->|"ya"| FW["Pakai nilai perangkat<br/>sumber FIRMWARE"]
  F -->|"tidak"| S{"Tegangan shunt sah?"}
  S -->|"ya"| SM["Hitung dari shunt_voltage_mv<br/>sumber SHUNT_MV"]
  S -->|"tidak"| A{"Arus mentah diketahui?"}
  A -->|"ya"| RA["Hitung dari arus mentah<br/>sumber RAW_A"]
  A -->|"tidak"| U["Tidak dihitung<br/>sumber UNKNOWN"]
  FW --> C["Periksa versi model dan kecocokan dengan shunt"]
  SM --> E["INA226 EST, tanda asli sensor"]
  RA --> E
  C --> E
  E --> V{"Dalam batas validasi arus?"}
  V -->|"tidak"| I["Kosong, status INVALID"]
  V -->|"ya"| N["Normalisasi polaritas<br/>discharge positif"]
  N --> H["Kartu utama, daya, C-rate, Ah, Wh"]
```

Urutan ini menetapkan dua hal:

1. **Kompensasi dihitung pada nilai bertanda asli**, baru kemudian arahnya dinormalisasi. Offset nol mengikuti orientasi sensor, sehingga membalik tanda lebih dulu akan menghasilkan offset yang salah arah.
2. **Kompensasi tidak pernah diterapkan dua kali.** Bila perangkat sudah mengirim nilai terkompensasi beserta versinya, server memakai nilai itu apa adanya. Bila tidak, server menghitung dari tegangan shunt atau arus mentah. Asal nilai ditentukan dari nama dan penanda field, tidak pernah ditebak dari besar angkanya.

## 4. Mode

| Mode | Kanal utama INA226 | Syarat |
|---|---|---|
| `RAW` | Arus mentah. Kompensasi dinonaktifkan | - |
| `PREVIEW` (bawaan) | INA226 EST. Arus mentah tetap ditampilkan dan disimpan | - |
| `COMPENSATED` | INA226 terkompensasi, hanya bila statusnya VERIFIED | `verified: true` dan `rangeA` hasil kalibrasi |

Pada mode PREVIEW, kartu utama menampilkan INA226 EST agar sama dengan AC01 pada HMI. Untuk menampilkan arus mentah sebagai kanal utama, ubah `current.inaHeadline` menjadi `"raw"`.

Pada mode apa pun, tiga nilai berikut selalu disimpan terpisah: arus mentah INA226, hasil kompensasi, dan arus JK BMS.

## 5. Status

| Status | Arti |
|---|---|
| `UNVERIFIED` | Nilai tersedia, tetapi modelnya belum diperiksa dengan alat ukur independen |
| `VERIFIED` | Model sudah disetujui peneliti dan nilainya berada dalam rentang yang diuji |
| `OUT_OF_CALIBRATION_RANGE` | Nilai berada di luar `rangeA`. Pada mode COMPENSATED kanal utama dikosongkan |
| `INVALID` | Pembacaan INA226 tidak sah atau CAN terputus |
| `STALE` | Perangkat menandai nilai kompensasinya sudah lama |
| `UNKNOWN` | Tidak ada dasar untuk menghitung kompensasi |

Status `VERIFIED` tidak pernah diberikan secara otomatis. Peneliti mengubah `verified` sendiri setelah memeriksa hasil kalibrasi.

## 6. Contoh perhitungan

Contoh rinci dengan data pengujian terbaru, `I_raw = 6.23035 A`:

```text
V_shunt_terbaca = 6.23035 A × 0.75 mΩ             = 4.672763 mV
V_module        = 4.672763 + 0.0054175 × 0.75     = 4.676826 mV
I_sense         = 4.676826 mV / 0.100 Ω           = 46.76826 mA
V_external      = 4.676826 + 46.76826 × 0.057153  = 7.349772 mV
I_external      = 7.349772 mV / 0.75 mΩ           = 9.79970 A
I_total         = 9.79970 + 0.04677               = 9.84646 A
```

Bentuk sederhana memberi hasil yang sama: `(6.23035 + 0.0054175) × 1.579030 = 9.84646 A`.

| Data | INA226 mentah | INA226 EST | Pembanding | Selisih |
|---|---:|---:|---:|---:|
| Pengujian terbaru | 6.23035 A | 9.84646 A | JK BMS 9.84647 A | 0.00 % (titik asal koefisien) |
| Pengujian sekitar 5 A | 3.250 A | 5.140 A | JK BMS 5.086 A | 1.07 % |
| S06, 25 Desember 2026 | −6.360 A | −10.034 A | JK BMS −10.030 A | 0.04 % |
| Pengujian lama EBD-A20H | 6.890 A | 10.888 A | validator 8.800 A | **23.7 %, model tidak sesuai** |

Perkiraan nilai yang terbaca pada tiga konfigurasi wirewound (19.2 V, arus teoritis):

| Arus total | Arus mentah INA226 | Tegangan modul | Arus kabel sense | Daya pada shunt |
|---:|---:|---:|---:|---:|
| 11.636 A (2 WR) | 7.364 A | 5.527 mV | 55.3 mA | 0.10 W |
| 23.273 A (4 WR) | 14.733 A | 11.054 mV | 110.5 mA | 0.40 W |
| 34.909 A (6 WR) | 22.103 A | 16.581 mV | 165.8 mA | 0.91 W |

Arus mentah 22.1 A masih berada dalam rentang CAN 0x103. Rentang itu baru terlampaui pada arus total sekitar 51.7 A.

## 7. Kepekaan dan resolusi

| Pengaruh | Perubahan INA226 EST |
|---|---|
| R_LOOP berubah 1 mΩ | 0.63 % |
| R100 menyimpang 1 % | 0.37 % |
| Suhu kabel sense naik 10 °C (bila seluruh R_LOOP tembaga) | arus sebenarnya sekitar 1.4 % lebih besar daripada EST |
| Satu langkah ADC INA226 (2.5 µV) | 5.3 mA |
| Satu langkah CAN 0x104 (0.01 mV) | 21 mA |

Perubahan 1 mΩ dapat terjadi hanya karena konektor sense dilepas dan dipasang kembali. Karena itu:

- koefisien berlaku untuk satu susunan modul, kabel, konektor, dan orientasi;
- kalibrasi harus diulang bila salah satunya berubah;
- kabel sense sebaiknya pendek, tetap posisinya, dan tidak menempel pada resistor beban.

## 8. Bukti dan batasnya

**Yang mendukung model:**

- Arah penyimpangan sesuai: INA226 selalu membaca lebih kecil.
- Nilai R_LOOP 57 mΩ masuk akal untuk dua kabel sense tipis. Kabel tembaga AWG 24 mencapai nilai itu pada panjang total sekitar 0.7 m.
- Pada data 25 Desember 2026, INA226 EST dan JK BMS berbeda sekitar 0.1–0.5 % di sekitar 10 A.

**Yang belum terbukti:**

- Koefisien berasal dari satu titik JK BMS (9.84647 A). Kesesuaian dengan JK BMS di sekitar arus itu merupakan akibat cara koefisien diturunkan, bukan validasi terpisah.
- Belum ada pembanding independen pada 11, 23, dan 35 A.
- R100 dan R_LOOP belum diukur langsung. Sebagian penyimpangan dapat berasal dari toleransi shunt, galat gain sensor, atau sambungan.
- Data EBD-A20H memerlukan gain sekitar 1.276, bukan 1.579. Susunan saat itu berbeda atau belum tercatat, sehingga koefisien sekarang **tidak boleh** diterapkan pada data tersebut.

Kalimat yang dapat dipakai dalam laporan: *"Arus INA226 dikompensasi menggunakan model rangkaian R100 dengan koefisien estimasi. Hasilnya berstatus belum terverifikasi terhadap alat ukur independen."* Hindari pernyataan bahwa seluruh penyimpangan terbukti berasal dari R100.

**Cara menghilangkan sumber galat.** Melepas R100 dari modul INA226 menghilangkan arus pada kabel sense, sehingga kompensasi tidak lagi diperlukan (mode `RAW`). Ini perubahan perangkat keras yang diputuskan peneliti. Bila dilakukan, catat tanggalnya dan jangan menggabungkan data sebelum dan sesudah perubahan dalam satu kalibrasi.

## 9. Data lama

- Baris yang direkam versi 1 tetap berisi arus mentah dengan tanda asli. Baris itu ditandai LEGACY_UNVERIFIED dan tidak dikompensasi otomatis.
- Kompensasi pada data lama hanya dapat dilakukan lewat pengolahan ulang, dengan menyebutkan polaritas, koefisien, versi, dan alasannya. Hasilnya berupa berkas baru. Lihat [DATA_PROCESSING_METHOD.md](DATA_PROCESSING_METHOD.md).

## 10. Letak persamaan pada kode

| Lokasi | Kegunaan |
|---|---|
| `server/domain/measurement.js` | Perhitungan pada server, satu-satunya tempat |
| `BTMS_ESP32S3_Current_REV7.ino` (di luar repositori) | Nilai AC01 pada HMI |
| `arduino/BTMS_ESP32S3_Current_REV8`, `arduino/BTMS_Mega_R100_REV5` | Firmware yang disiapkan, konstanta dari `config/system.json` |
| Dashboard, Flutter, dan Excel | Hanya menampilkan hasil server |

Pengujian otomatis memeriksa kelima persamaan terhadap bentuk sederhananya, keempat kombinasi polaritas, pencegahan kompensasi ganda, dan kesamaan hasil antara server dan inti perhitungan firmware REV8.

## 11. Perubahan dari versi sebelumnya

| Versi 1 | Versi sekarang | Alasan |
|---|---|---|
| Nilai mutlak arus mentah langsung diintegrasikan menjadi Ah dan Wh | Arus mentah, EST, dan JK BMS dihitung serta disimpan terpisah | Arus mentah sekitar 37 % lebih kecil daripada arus sebenarnya |
| Arah charge dan discharge tidak dibedakan pada integrasi | Normalisasi polaritas eksplisit, discharge positif | Arus charge tidak boleh terhitung sebagai discharge |
| Tidak ada kompensasi R100 pada jalur MQTT | Model R100 dengan versi, mode, status, dan rentang | Nilai dashboard sama dengan HMI, dan koefisiennya dapat ditelusuri |
