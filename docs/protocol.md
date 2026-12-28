# Protokol Serial Versi 1

> **Arsip versi 1.** Data perangkat sekarang datang lewat MQTT. Lihat [MQTT_SCHEMA.md](MQTT_SCHEMA.md) dan [CAN_PROTOCOL.md](CAN_PROTOCOL.md).

Jalur serial masih tersedia dengan `BTMS_SOURCE=serial` untuk rangkaian awal yang memakai enam INA226 dan TCA9548A. Jalur ini tidak dipakai pada rangkaian sekarang.

## 1. Format

Serial USB 115200 baud, satu baris JSON per detik dengan checksum XOR dua digit heksadesimal:

```text
#{"s":1274,"t":764512,"vn":[...],"i":[...],"tc":[...],...}*4B
```

| Kunci | Arti |
|---|---|
| `s`, `t` | Nomor urut dan waktu perangkat (ms) |
| `vn` | **Tegangan simpul kumulatif**, bukan tegangan sel. Tegangan sel adalah selisih dua simpul berurutan |
| `i` | Arus enam kanal INA226 (A) |
| `tc` | Suhu enam sensor (°C) |

Baris berawalan `!` adalah pesan firmware dan tidak dibaca sebagai data. Format ini dibaca oleh `server/pipeline/parse.js`.

## 2. Gangguan yang umum

| Gejala | Penyebab |
|---|---|
| Lencana tetap "Mencari perangkat" | Port tidak ditemukan. Isi `serial.path` di `config/system.json` |
| Port terbuka tetapi tidak ada data | Baud rate berbeda atau firmware masih mencetak tabel teks |
| Peringatan `node_not_monotonic` | Kanal TCA9548A tertukar atau satu INA226 gagal |
| Ah kembali ke nol di tengah pengujian | Membuka port serial mengatur ulang Arduino melalui DTR. Sambungkan dashboard sebelum discharge |
