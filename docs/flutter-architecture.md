# Arsitektur Aplikasi Flutter

Aplikasi berada pada `aplikasi/battery_monitoring_app` dan membaca server melalui Socket.IO yang sama dengan dashboard web.

## 1. Susunan kode

| Berkas | Tugas |
|---|---|
| `lib/main.dart` | Memuat pengaturan, tema, dan kerangka aplikasi |
| `lib/core/controller.dart` | Koneksi Socket.IO, keadaan data, dan deret waktu 20 menit terakhir |
| `lib/core/models.dart` | Membaca payload server menjadi objek |
| `lib/core/settings.dart` | Alamat server, tema, dan notifikasi yang disimpan di perangkat |
| `lib/core/format.dart` | Format angka |
| `lib/pages/` | Halaman Ringkasan, Sel, Termal, Daya, Proteksi, dan Pengaturan |
| `lib/ui/` | Tema, kartu, dan grafik |

## 2. Aturan

1. Aplikasi menampilkan hasil server dan tidak menghitung ulang arus, Ah, atau status proteksi.
2. Arah arus mengikuti `current.direction` dari server, bukan ditebak dari tandanya.
3. Kanal tanpa data ditampilkan `--` dan tidak dianggap normal.
4. Data dianggap basi setelah 5 detik tanpa sampel, sama seperti dashboard web.
5. Batas proteksi dan kapasitas dibaca dari konfigurasi server.

## 3. Event yang dipakai

| Arah | Event |
|---|---|
| Diterima | `snapshot`, `telemetry`, `link`, `session`, `event`, `events`, `notice` |
| Dikirim | `event:acknowledge` |

Tombol tes koneksi memanggil `GET /api/health`.
