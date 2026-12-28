# Metode Pengolahan Data

Dokumen ini mencatat semua persamaan, batas, dan aturan yang mengubah pembacaan sensor menjadi hasil penelitian. Setiap angka batas berasal dari `config/system.json` dan disalin ke metadata sesi.

## 1. Tingkatan data

| Tingkat | Isi | Boleh berubah |
|---|---|---|
| Mentah | Payload asli, tegangan shunt, arus dengan tanda asli, temperatur sebelum pemeriksaan | Tidak pernah |
| Tervalidasi | Nilai yang lolos pemeriksaan. Yang tidak lolos menjadi kosong | Tidak |
| Terhitung | Arus terkompensasi, daya, Ah, Wh, C-rate, selisih | Dapat dihitung ulang dari data mentah |
| Tampilan | Hasil filter dan pembulatan | Tidak dipakai dalam perhitungan |

Tiga larangan berlaku pada seluruh tahap: nilai yang gagal tidak diganti nol, tidak diganti nilai sebelumnya, dan tidak diganti rata-rata sensor lain. Interpolasi tidak pernah dilakukan.

## 2. Waktu dan tanda

- **Waktu pengukuran** dihitung dari `uptime_ms` perangkat, sehingga keterlambatan jaringan tidak mengubah integrasi. Waktu terima server disimpan tersendiri.
- **Konvensi tanda sistem:** discharge positif, charge negatif. Nilai dengan tanda asli sensor tetap disimpan.

```text
I_norm = s × I_signed        s = +1 bila sensor membaca positif saat discharge, −1 bila negatif
```

Bila arah INA226 dan JK BMS berlawanan pada arus 1 A atau lebih, kanal utama dikosongkan sampai penyebabnya diperbaiki. Sistem tidak menebak sensor mana yang benar.

## 3. Rentang sah

| Besaran | Rentang | Di luar rentang |
|---|---|---|
| Tegangan sel | 2.0–4.0 V | kosong |
| Tegangan pack INA226 | 12–24 V | kosong. Kartu tegangan memakai jumlah sel dan menandainya `cell_sum` |
| Arus | −100 sampai +100 A | kosong |
| Tegangan shunt | −75 sampai +75 mV | kosong, peringatan `invalid_shunt` |
| Temperatur | −20 sampai 100 °C | kosong |

Penanda valid dari perangkat juga harus terpenuhi. Rentang ini hanya membuang nilai yang tidak mungkin. Batas alarm ditetapkan terpisah.

## 4. Pemeriksaan temperatur

```mermaid
flowchart TD
  R["Temperatur mentah TT01-TT06"] --> C{"CAN terhubung?"}
  C -->|"tidak"| ST["SENSOR_STALE"]
  C -->|"ya"| E{"Penanda sah, rentang -20 s.d. 100 C,<br/>ADC tidak di rail?"}
  E -->|"tidak"| F1["Tidak ada pembacaan sah"]
  E -->|"ya"| P{"Loncat lebih dari 5 C per detik?<br/>+15 atau -8 C dari median sensor lain?"}
  P -->|"ya"| U["TEMPERATURE_UNCERTAIN<br/>nilai valid dikosongkan"]
  P -->|"tidak"| L{"Kanal sedang terkunci?"}
  F1 --> K["Hitung kejadian buruk<br/>dalam 60 sampel"]
  U --> K
  K -->|"5 atau lebih"| SF["SENSOR_FAULT, kanal terkunci"]
  L -->|"ya, sampai 60 sampel baik"| SF
  L -->|"tidak"| V["Nilai valid"]
  V --> S["NORMAL, WARNING, OVER_TEMPERATURE"]
  V --> M["Median 3 lalu EMA 0.35<br/>hanya untuk tampilan"]
  R --> A["Alarm suhu memakai nilai tanpa filter"]
```

| Aturan | Nilai |
|---|---|
| Lonjakan | berubah lebih dari 5 °C per detik terhadap pembacaan baik terakhir |
| Menyimpang dari sensor lain | lebih dari 15 °C di atas atau 8 °C di bawah median kanal lain yang tidak terkunci |
| Kanal dikunci | 5 pembacaan buruk dalam 60 sampel |
| Kanal pulih | 60 pembacaan baik berturut-turut, atau 3 bila gangguannya hanya sesaat |
| Dugaan macet | nilai persis sama selama 120 sampel saat sensor lain berubah 0.5 °C atau lebih |
| Selisih saat diam | peringatan bila berbeda lebih dari 4 °C dari median kanal lain |

Batas sisi dingin lebih ketat karena satu sel tidak mungkin jauh lebih dingin daripada sel lain, sedangkan sisi panas dilonggarkan agar pemanasan nyata tidak dianggap gangguan. **Pembacaan panas tetap memicu alarm** walaupun nilainya meragukan. Hanya kanal yang sudah terkunci yang memerlukan 10 pembacaan panas berturut-turut.

Nilai mentah, valid, dan hasil filter disimpan di kolom berbeda. Analisis selalu memakai nilai valid, bukan hasil filter.

## 5. Arus dan daya

```text
I_raw = V_shunt / R_EXTERNAL
I_est = (I_raw − INA_ZERO_A) × gain            lihat CURRENT_COMPENSATION_R100.md

P_raw = V_INA × I_raw
P_est = V_INA × I_est
P_JK  = (V1 + V2 + … + V6) × I_JK

Selisih = | |I_est| − |I_JK| |
Deviasi = 100 × Selisih / |I_JK|               hanya bila |I_JK| ≥ 1 A
```

`P_est` adalah daya pada titik ukur INA226. `P_JK` adalah daya pada terminal sel. Keduanya memang berbeda sebesar rugi pada kabel, konektor, dan MOSFET BMS.

JK BMS adalah **pembanding antarsensor**, bukan acuan. Deviasi terhadap JK BMS bukan galat INA226.

## 6. Muatan dan energi

```text
Ah += (I₁ + I₂) / 2 × Δt / 3600
Wh += (P₁ + P₂) / 2 × Δt / 3600
```

| Aturan | Nilai atau perlakuan |
|---|---|
| Basis waktu | `uptime_ms` perangkat |
| Interval terpanjang | 5000 ms. Lebih lama dari itu dicatat sebagai data hilang |
| Perangkat menyala ulang | selalu memutus integrasi |
| Arus di bawah 0.1 A | dianggap nol agar derau tidak menumpuk |
| Nilai kosong, duplikat, atau waktu mundur | tidak diintegrasikan |
| Charge dan discharge | dijumlahkan terpisah, ditambah nilai bersih (net) |
| Kanal | arus utama, INA226 mentah, INA226 EST, dan JK BMS dihitung sekaligus |
| Energi INA226 | memerlukan V_INA yang sah. Durasi tanpa tegangan dicatat terpisah |

```text
Cakupan (%) = 100 × durasi terintegrasi / (durasi terintegrasi + durasi hilang)
```

Muatan selama data hilang dapat diperkirakan dari arus di kedua ujung celah. Nilainya ditampilkan terpisah sebagai estimasi dan **tidak pernah** ditambahkan pada hasil.

Persamaan diuji dengan 10 A selama 3600 s = 10 Ah, 19.2 V × 10 A selama 3600 s = 192 Wh, 8.8 A selama 3600 s = 8.8 Ah, dan 0 A = 0 Ah.

## 7. C-rate dan estimasi SoC

```text
C-rate aktual = |I_terukur| / 22 Ah
SoC estimasi  = SoC_awal − 100 × Ah_net / 22 Ah
```

SoC hanya dihitung bila SoC awal diisi operator. Nilainya bergantung pada kapasitas 22 Ah yang belum diuji.

## 8. Tegangan sel

```text
ΔV       = V_maks − V_min
σ_sel    = simpangan baku sampel keenam tegangan
Sag      = V sebelum beban − V saat berbeban
Recovery = V setelah beban dilepas − V terakhir saat berbeban
Selisih pack = | ΣV_sel − V_INA |
```

Tegangan sel diterima langsung dari JK BMS. Pengurangan tegangan simpul tidak lagi dipakai.

## 9. Fase pengujian

Fase ditentukan dari arus utama. Beban dianggap aktif pada 0.5 A atau lebih selama 2 sampel, dan lepas di bawah 0.3 A selama 2 sampel.

| Fase | Arti |
|---|---|
| `REST_BEFORE` | Diam sebelum beban pertama |
| `LOAD_CONNECTED` | Peralihan saat beban dipasang |
| `STABLE_DISCHARGE` | Discharge dengan arus stabil |
| `UNSTABLE_DISCHARGE` | Discharge di sekitar perubahan arus |
| `LOAD_DISCONNECTED` | Peralihan saat beban dilepas |
| `RECOVERY` | Setelah beban dilepas |
| `INVALID` | Arus tidak tersedia |

Sampel tidak dianggap stabil bila berada dalam 3 sampel dari perubahan arus 0.2 A atau lebih, dari pergantian fase, atau dari celah data lebih dari 5 detik. Kelompok yang kurang dari 5 sampel juga tidak dipakai. Aturan ini menyingkirkan saat kedua sensor belum membaca arus yang sama, karena JK BMS tertinggal 1–3 sampel.

## 10. Statistik

```text
Simpangan baku  s    = √( Σ(xᵢ − x̄)² / (n − 1) )
Selisih         eᵢ   = yᵢ − xᵢ            y = kanal yang dinilai, x = pembanding
Bias                 = Σeᵢ / n
MAE                  = Σ|eᵢ| / n
RMSE                 = √( Σeᵢ² / n )
MAPE                 = 100 / n × Σ|eᵢ / xᵢ|    hanya untuk |x| ≥ 0.5 A
```

- Pasangan nilai selalu berasal dari sampel yang sama. Data kosong tidak dipasangkan.
- Regresi dan R² hanya dihitung bila tersedia 3 pasangan atau lebih dan pembandingnya bervariasi sekurangnya 1 A atau 0.5 V. Pada arus tetap, R² hanya menggambarkan derau.
- Selang kepercayaan 95 % tidak dihitung untuk deret waktu, karena sampel berurutan tidak saling bebas. Hitunglah selang kepercayaan dari **hasil antarulangan**.
- Statistik dihitung per fase. Gunakan `STABLE_DISCHARGE` untuk membandingkan sensor.

## 11. Estimasi resistansi DC

```text
R_est = −ΔV / ΔI          label: ESTIMATED DC RESISTANCE
```

V dan I adalah rata-rata 5 sampel sebelum dan 5 sampel sesudah langkah beban, dengan melewati 3 sampel di kedua sisi. Langkah dipakai bila |ΔI| ≥ 2 A, peralihannya tidak lebih dari 15 detik, dan tersedia sekurangnya 3 nilai sah di setiap sisi. Arus memakai JK BMS karena tegangan sel juga berasal dari sana.

| Sasaran | Tegangan yang dipakai |
|---|---|
| VT01–VT06 | setiap sel |
| SEL_TOTAL | jumlah enam sel |
| PACK_INA226 | tegangan pada INA226 |
| JALUR_DAYA | selisih jumlah sel dan INA226: kabel, konektor, dan MOSFET |

Nilai ini mencakup efek kontak dan polarisasi selama beberapa detik. Ini **bukan** resistansi internal elektrokimia dan tidak boleh dilaporkan demikian.

## 12. Mutu sampel

| Mutu | Syarat |
|---|---|
| `GOOD` | Semua kanal sah tanpa peringatan yang menurunkan mutu |
| `DEGRADED` | Sebagian sensor tidak sah, JK BMS tidak tersedia, status CAN tidak diketahui, atau ada peringatan |
| `BAD` | Tegangan atau arus pack tidak sah, semua temperatur tidak sah, atau CAN terputus |

Sampel `DEGRADED` tetap dapat dipakai untuk kanal yang sah. Misalnya, gangguan TT01 tidak membatalkan data arus.

## 13. Alur pengolahan dan ekspor

```mermaid
flowchart LR
  RAW["Payload MQTT"] --> RT["Pengolahan langsung<br/>per sampel"]
  RT --> DB[("SQLite")]
  RT --> CSV["CSV sesi, skema BTMS-4"]
  RT --> SUM["Ringkasan sesi"]
  CSV --> AN["Fase, statistik, resistansi DC"]
  DB --> AN
  SUM --> AN
  AN --> WEB["Riwayat Sesi di dashboard"]
  AN --> XL["Excel 15 sheet dan 13 grafik"]
  DB --> DX["Ekspor database<br/>XLSX atau CSV"]
  DB --> RP["Pengolahan ulang"]
  CSV --> RP
  RP --> PK["Paket hasil baru<br/>CSV, Excel, manifest.json"]
```

Dashboard, CSV, SQLite, dan Excel memakai hasil dari satu tempat perhitungan. Excel menghitung ulang sebagian besar statistik dengan rumus, sehingga hasilnya dapat diperiksa langsung di lembar kerja.

## 14. Pengolahan ulang data lama

Pengolahan ulang memutar kembali payload yang tersimpan melalui perhitungan yang sekarang. Dua cara:

- **Dashboard:** Riwayat Sesi, buka satu sesi, lalu **Olah ulang sesi ini**.
- **Baris perintah:**

  ```powershell
  npm run reprocess -- --session S06 --ina-polarity discharge_negative
  npm run reprocess -- --session S06 --ina-polarity discharge_negative --compensation r100 --reason "Modul dan kabel sense sama dengan 26 Desember 2026"
  ```

| Ketentuan | Keterangan |
|---|---|
| Polaritas INA226 | Wajib disebutkan. Tidak ditebak dari data |
| Kompensasi | Bawaannya tidak diterapkan. `r100` memakai model sekarang, `custom` memakai koefisien yang ditulis. Keduanya memerlukan alasan |
| Sumber | Payload di database, atau CSV bila payload tidak tersedia |
| Hasil | Folder baru di `data/research/reprocessed` berisi CSV, event, Excel, dan `manifest.json`. Status datanya REPROCESSED |
| Data asli | Hanya dibaca, tidak pernah diubah |

`manifest.json` mencatat SHA-256 berkas sumber, seluruh parameter, hasil lama dan baru, serta hal yang belum pasti. Sertakan manifest saat menyerahkan data.

Jangan menerapkan gain 1.579030 pada semua data lama. Koefisien itu hanya sesuai bila modul, kabel sense, dan orientasinya sama. Pengujian EBD-A20H, misalnya, memerlukan gain sekitar 1.276.

## 15. Saran pelaporan

1. Laporkan C-rate aktual, bukan teoritis.
2. Tuliskan kanal arus yang dipakai dan status kalibrasinya, misalnya "INA226 EST, UNVERIFIED".
3. Tuliskan cakupan integrasi di samping setiap nilai Ah dan Wh.
4. Sebut perbedaan INA226 dan JK BMS sebagai "selisih antarsensor".
5. Laporkan nilai rata-rata dan simpangan baku dari sekurangnya tiga ulangan.
6. Jangan membandingkan temperatur antarsel sebelum NTC dikalibrasi ulang. Lihat [CALIBRATION_PROCEDURE.md](CALIBRATION_PROCEDURE.md), bagian 8.
