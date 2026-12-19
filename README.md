# BTMS-LHP Battery Monitoring & Protection Dashboard

Dashboard monitoring dan proteksi baterai LiFePO4 6S 30Ah pada plant
Battery Thermal Management System berbasis Loop Heat Pipe.

Cahyo Okto Risfian / 2042231044
Departemen Teknik Instrumentasi, Fakultas Vokasi, ITS

## Peran tiap lapisan

| Lapisan | Peran |
|---|---|
| Arduino Mega 2560 | monitoring dan anunsiasi. Mendeteksi, TIDAK memutus arus |
| JK BMS | proteksi. Memutus MOSFET discharge |
| Node.js | akuisisi, validasi, perhitungan, logging, penyajian |
| Nextion HMI | tampilan lokal di sisi plant |

Dashboard menampilkan `ALARM` bila ambang di `config/system.json`
terlampaui (dihitung server dari data sensor), dan `BMS TRIP` bila BMS
memutus arus. Keduanya tidak pernah disamakan. `BMS TRIP` hanya pasti bila
status BMS terbaca (jalur serial RS-485). Payload MQTT saat ini tidak
mengirim status MOSFET, sehingga trip di jalur MQTT hanya dapat
**diperkirakan** dari arus yang jatuh ke ~0 A selama sesi berjalan. Trip
seperti itu selalu ditandai "perkiraan" di dashboard, event, dan database
(`source: inferred`).

## Instalasi

```bash
npm install
```

`serialport` memerlukan build tools. Bila gagal di Windows, pasang
Visual Studio Build Tools terlebih dahulu. Server tetap dapat dijalankan
dalam mode simulasi tanpa `serialport`.

## Menjalankan

```bash
npm start          # membaca Arduino dari port serial (deteksi otomatis)
npm run sim        # mode simulasi, tanpa hardware
npm run sim:knee   # simulasi dimulai di ujung discharge, untuk menguji alarm
```

Buka http://localhost:3000

## MQTT dan database

Backend secara default berlangganan ke HiveMQ Public Broker pada topic
`btms/its/cahyo/telemetry/raw`, sesuai firmware ESP32-S3. Konfigurasikan
broker dan topic lewat environment sebelum menjalankan server:

```powershell
$env:MQTT_URL = 'mqtt://broker.hivemq.com:1883'
$env:MQTT_TOPIC = 'btms/its/cahyo/telemetry/raw'
$env:MQTT_USERNAME = 'nama-pengguna' # opsional
$env:MQTT_PASSWORD = 'kata-sandi'    # opsional
npm start
```

| Variabel | Fungsi |
|---|---|
| `MQTT_URL` | URL broker. Default dari `config/system.json` (`mqtt.url`) |
| `MQTT_TOPIC` | topic telemetri. Default dari `mqtt.topic` |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | autentikasi broker, opsional |
| `BTMS_SOURCE` | `mqtt` (default) atau `serial` |
| `BTMS_DB_PATH`, `PORT` | lokasi SQLite dan port HTTP, opsional |

Variabel di atas harus diset di shell sebelum `npm start`. Server **tidak**
membaca berkas `.env` secara otomatis. Jangan menulis kredensial di
`config/system.json` atau di kode.

**TLS.** Klien MQTT (mqtt.js) memilih TLS dari skema URL. Pakai
`mqtts://host:8883` (TCP + TLS) atau `wss://host:8884/mqtt` (WebSocket + TLS);
nomor port mengikuti broker yang dipakai. Sertifikat broker diverifikasi
dengan daftar CA bawaan Node.js. Untuk broker dengan CA privat, tambahkan CA
tersebut lewat variabel bawaan Node.js `NODE_EXTRA_CA_CERTS=path\ke\ca.pem`.
Sertifikat klien (mutual TLS) dan opsi TLS lain belum dapat dikonfigurasi.
Dengan `mqtt://` tanpa TLS, username dan password dikirim tanpa enkripsi.

Dashboard menampilkan broker, topic, dan status TLS pada tooltip badge
koneksi. URL yang dikirim ke browser dan `/api/health` sudah dibersihkan
dari kredensial bila kredensial ditulis di dalam URL
(`mqtts://user:pass@host`), tetapi cara yang disarankan tetap
`MQTT_USERNAME`/`MQTT_PASSWORD`.

HiveMQ Public tidak menyediakan privasi topic atau autentikasi pada koneksi
ini. Siapa pun yang mengetahui topic dapat membaca atau mengirim pesan di
topic tersebut, termasuk memalsukan telemetri. Jangan kirim data sensitif.
Untuk penggunaan terlindungi, gunakan broker privat dengan TLS, autentikasi,
dan ACL per topic. Firmware ESP32 juga harus diubah ke broker yang sama;
perubahan itu di luar repositori dashboard ini.

Firmware ESP32 mengirim tegangan enam sel, `total_cell_voltage`, pembacaan INA
pack/shunt, arus BMS, suhu NTC enam kanal beserta flag validitas, `alarm_bits`,
dan `seq`. Jika tegangan INA pack tidak valid tetapi keenam sel valid, dashboard
menampilkan jumlah tegangan sel sebagai estimasi dan menandainya `Σ sel`.
Suhu NTC dipetakan per sel; sensor invalid atau di luar rentang ditampilkan
kosong. Dashboard menghitung delta tegangan serta integrasi Ah/Wh selama sesi.
`alarm_bits` disimpan mentah dan tidak ditafsirkan menjadi OV/UV/OC/OT sebelum
definisi tiap bit ditetapkan. Payload ini tidak mengirim SOC BMS atau status
MOSFET, sehingga SoC hanya estimasi dari muatan sesi dan trip langsung dari BMS
tidak dapat dipastikan dari payload ini. Payload sebelumnya juga tetap
didukung. Untuk memakai akuisisi serial lama, jalankan dengan `BTMS_SOURCE=serial`;
mode simulator memakai `npm run sim`.

Setiap payload MQTT disimpan bersama telemetry ternormalisasi ke
`data/btms.sqlite`. Metadata sesi, ringkasan akhir, dan event proteksi juga
disimpan di sana; CSV dan `data/sessions.json` tetap dibuat untuk kompatibilitas.
Endpoint `/api/health` menampilkan sumber aktif serta jumlah data SQLite.
Sampel terbaru dapat dibaca dari `/api/database/telemetry?limit=100`; filter
dengan `session_id` untuk mengambil sampel sesi tertentu. Ringkasan dan event
sesi tersedia di `/api/database/sessions/:id`.

## Ekspor data (Excel dan CSV)

| Lokasi | Tombol | Isi |
|---|---|---|
| Sesi → Riwayat Sesi | **Excel (.xlsx)** | workbook satu sesi |
| Sesi → Riwayat Sesi | **CSV**: Data · Event · Validasi | salinan CSV per berkas yang ada |
| Database → Sampel | **Excel (.xlsx)**, **CSV** | seluruh sampel sesuai filter perangkat, sesi, dan rentang tanggal |

Tombol nonaktif dan menampilkan lama proses selama ekspor berjalan. Berkas baru
diunduh setelah server selesai membuatnya. Jumlah baris ditampilkan setelah
berhasil. Filter yang tidak cocok dengan sampel apa pun dijawab "Tidak ada sampel
yang cocok dengan filter." tanpa berkas.

**Workbook sesi** (`<nama berkas sesi>.xlsx`):

- `Ringkasan`: identitas sesi (mode simulasi/hardware, mulai/selesai, durasi,
  C-rate, jarak sel, fluida, ulangan, operator, catatan, jumlah sampel),
  ringkasan hasil dari database bila tersimpan, seluruh metadata `#` berkas CSV,
  dan daftar isi workbook.
- `Data`: seluruh baris berkas `data/logs`, tanpa downsampling, dengan header asli.
  Kolom `timestamp_lokal` (tanggal Excel, zona waktu server) ditambahkan sebelum
  `timestamp` UTC asli.
- `Event` dan `Validasi`: hanya ada bila berkasnya ada di `data/events` /
  `data/validation`.

**Workbook database** (`btms_database_<perangkat>[_<sesi>]_<awal>_sd_<akhir>.xlsx`):
sheet `Ringkasan` (filter, jumlah, rentang data) dan `Data` (satu baris per
sampel, urut waktu). Kolom `Data` berisi waktu lokal dan UTC, perangkat, sumber,
sesi, seq, besaran pack, Ah/Wh, min/maks/ΔV sel, suhu, status, `alarm_bits`
mentah, serta per sel: tegangan, validitas tegangan, suhu, validitas NTC, dan
tegangan BMS. Bila hasil melebihi 1.048.575 baris, data dilanjutkan ke sheet
`Data (2)` dan seterusnya.

Format workbook: header tebal berwarna (biru = angka, hijau = waktu,
abu-abu = teks/status), baris header dibekukan, filter aktif, lebar kolom
mengikuti isi, format angka per besaran (V `0.0000`, A `0.000`, W `0.00`,
°C `0.00`, Ah `0.0000`, Wh `0.000`). Semua nilai ditulis sebagai angka, tanggal,
atau teks, tidak pernah sebagai formula.

**CSV untuk Excel** memakai UTF-16LE dengan BOM dan pemisah **tab**. Format ini
diuji pada Excel 16 dengan locale en-ID (pemisah daftar `;`, desimal `,`):

- UTF-8 dengan baris `sep=,` memang memisahkan kolom, tetapi Excel lalu
  mengabaikan BOM. Akibatnya `—`, `Σ`, dan `°` rusak, dan `"=1+1"` dievaluasi
  sebagai formula.
- UTF-8 dengan koma memasukkan semua kolom ke kolom A.

Baris metadata `#` tetap satu sel. Teks yang diawali `=`, `+`, `-`, atau `@`
diberi awalan `'` agar tidak dibaca sebagai formula, sedangkan angka (termasuk
negatif) tidak diubah. Pada locale berdesimal koma, angka di CSV terbaca sebagai
teks oleh Excel. Untuk analisis angka di Excel, pakai `.xlsx`.

Berkas CSV kanonis di `data/logs`, `data/events`, dan `data/validation` tidak
diubah. Berkas aslinya (UTF-8, koma, untuk pandas/Origin) tetap tersedia di
`/api/files/<data|events|validation>/<nama>`. Tautan di dashboard memakai
`?excel=1`. Endpoint ekspor:

- `GET /api/sessions/:id/export.xlsx`
- `GET /api/database/export?format=xlsx|csv&device=&session=&from=&to=`

## Kualitas data di dashboard

| Kondisi | Tampilan |
|---|---|
| Belum ada sampel | badge koneksi abu-abu (`Menunggu data MQTT`, `Menghubungkan broker`, `Mencari perangkat`); teks `Menunggu data…` |
| Data mengalir | badge hijau `Live · MQTT/Serial/Simulasi`; `Diperbarui HH:MM:SS` |
| Tidak ada sampel baru > 5 dtk | badge kuning `Data basi · N dtk`, banner kuning, angka diredupkan, status sistem diberi `· tidak terkini` dan tidak lagi hijau |
| Socket ke server terputus | badge merah `Server terputus`, banner merah, angka diredupkan |
| Kanal tidak valid | nilai `--` dengan label `Tidak valid`; kartu sel `Tidak valid`; `Suhu tidak valid` per sel; jumlah NTC valid (`4/6 NTC`) di kartu Suhu Maks |
| Parameter proteksi tanpa data | `Tanpa data` (abu-abu), bukan `Normal`. Status sistem `Data tidak lengkap` |

Sumber tegangan pack ditampilkan sebagai tag di kartu Tegangan Pack:
`INA · terukur`, `Σ sel · estimasi` (INA pack tidak valid, keenam sel
valid), atau `Tidak valid`. Arahkan kursor ke tag untuk penjelasan.

SoC di Ringkasan dan Daya adalah **estimasi sesi**: `100 − Ah sesi /
kapasitas × 100`, dengan anggapan baterai penuh saat sesi dimulai. Nilai ini
bukan SoC BMS dan hanya dihitung saat sesi berjalan.

Halaman Proteksi memuat panel **Status BMS** yang menampilkan apa adanya:
cara deteksi trip (`Dari BMS`, `Perkiraan`, atau `Tidak tersedia`), status
trip, arus BMS, `alarm_bits` mentah dalam heksadesimal (belum dipetakan ke
OV/UV/OC/OT), dan SoC BMS (`Tidak tersedia` pada payload MQTT saat ini).

Perilaku proteksi saat data hilang:

- arus yang tidak terbaca (INA tidak valid atau CAN terputus) **tidak**
  dianggap arus nol, sehingga tidak memicu trip perkiraan;
- ALARM yang sedang aktif tidak dianggap pulih hanya karena kanalnya berhenti
  mengirim data. ALARM baru selesai setelah sampel valid berada di bawah
  ambang sebanyak `clearDebounceSamples`.

## Pengujian

```bash
npm run test:mqtt              # uji adaptor MQTT dan penyimpanan SQLite
npm run test:protection        # uji status proteksi, trip perkiraan, URL broker
npm run test:sim-db            # simulator -> SQLite (DB sementara)
npm run test:export            # format CSV + workbook sesi/database via HTTP (data sementara)
node tools/test-integration.js # uji integrasi backend penuh
```

`test-integration.js` menulis CSV dan `sessions.json` ke `data/` relatif
terhadap direktori kerja. Jalankan dari folder sementara bila tidak ingin
menambah sesi uji ke data proyek. Script `npm run test:pipeline` masih
tercantum di `package.json`, tetapi berkas `tools/test-pipeline.js` tidak
ada di repositori ini.

## Konfigurasi

Seluruh ambang berada di `config/system.json`. Tidak ada nilai ambang
yang di-hardcode di modul lain. Nilai yang sama harus disalin ke
konstanta di firmware Arduino.

Halaman Proteksi menampilkan ambang aktif secara **hanya-baca**. Tidak ada
API untuk mengubah ambang dari dashboard. Ubah `config/system.json`, lalu
restart server. Konfigurasi divalidasi saat start, dan server menolak
berjalan bila nilainya tidak konsisten.

`config/calibration.json` berisi offset per kanal dan sengaja dipisah
karena sering diubah selama tahap validasi sensor. Kalibrasi ini hanya
diterapkan pada sumber serial/simulator. Adaptor MQTT tidak memakainya.
Muat ulang tanpa restart:

```bash
curl -X POST localhost:3000/api/config/reload-calibration
```

Ditolak bila ada sesi berjalan, agar data tidak berubah acuan di tengah file.
Perhatikan bahwa endpoint ini memuat ulang **seluruh** konfigurasi
(`system.json` juga) dan membuat ulang mesin proteksi, sehingga daftar event
di memori server dikosongkan. Event yang sudah tersimpan di SQLite tetap ada.
Karena efek samping ini, endpoint tersebut sengaja tidak dipasang sebagai
tombol di dashboard.

## Komunikasi Arduino

Serial USB 115200. Satu baris JSON ber-checksum XOR per detik:

```
#{"s":1274,"t":764512,"vn":[...],"i":[...],"tc":[...],...}*4B
```

`vn` adalah TEGANGAN SIMPUL KUMULATIF, bukan tegangan sel. Tegangan sel
dihitung di server sebagai selisih dua simpul berurutan, karena enam
INA226 berbagi GND dan TCA9548A tidak memberi isolasi galvanik.

Baris berawalan `!` adalah pesan informasi firmware dan diabaikan parser.

## Troubleshooting

| Gejala | Penyebab dan solusi |
|---|---|
| Link SEARCHING terus | port tidak terdeteksi. Isi `serial.path` secara eksplisit di `system.json` |
| Port terbuka tapi tidak ONLINE | baud salah, atau firmware lama yang masih mencetak tabel ASCII |
| Semua sel bernilai sama besar dan naik | `vn` dibaca sebagai tegangan sel. Periksa wiring VBUS |
| Peringatan `node_not_monotonic` | kanal TCA9548A salah pemetaan, atau satu INA226 gagal |
| Ah mereset di tengah uji | membuka port serial me-reset Arduino via DTR. Sambungkan dashboard sebelum discharge, atau potong jumper RESET-EN |
| Sebaran arus antar kanal besar | satu shunt longgar atau butuh kalibrasi offset |
| Kolom BMS kosong | RS-485 belum dipetakan. Lihat bagian 10 firmware |

## Status pengerjaan

- [x] STEP 1-7 analisis sampai skema data
- [x] STEP 8 backend
- [x] STEP 9-14 frontend: halaman Ringkasan, Sel, Termal, Daya, Proteksi,
      Sesi (mulai/selesai, validasi sensor, ringkasan sesi terakhir, unduh
      CSV), Analisis (matriks rencana uji, perbandingan sesi), dan Database
      (riwayat, tabel sampel, ekspor Excel/CSV)
- [ ] STEP 15 README lengkap: bagian MQTT, kualitas data, dan konfigurasi
      sudah diperbarui; dokumen di `docs/` belum seluruhnya diselaraskan

Menunggu dukungan perangkat/protokol:

- SoC BMS dan status MOSFET/trip langsung pada payload MQTT
- spesifikasi arti tiap bit `alarm_bits` dari firmware/BMS
- tegangan sel per BMS (kolom "BMS" di halaman Sel) pada payload MQTT
