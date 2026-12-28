# Laporan Uji Aplikasi Flutter

Diperiksa pada 26 Desember 2026 dengan Flutter 3.41.4 di Windows 11.

| Pemeriksaan | Hasil |
|---|---|
| `flutter analyze` | Tidak ada temuan |
| `flutter test` | 10 uji lulus |
| Tampilan halaman pada ukuran ponsel | Kelima halaman termuat tanpa luapan (uji widget) |
| `flutter build web` | Berhasil |
| Aplikasi desktop Windows | **Belum dibangun**, memerlukan Visual Studio |
| Pemasangan pada ponsel Android | **Belum diuji**, memerlukan Android SDK command-line tools |
| Koneksi ke perangkat nyata | **Belum diuji** |

Cakupan uji:

1. Payload server dibaca dengan benar, termasuk kanal yang kosong.
2. Status sel dan batas perhatian sama dengan dashboard web.
3. Arah arus mengikuti server dan tidak ditebak dari tandanya.
4. Kanal tanpa data tidak tampak normal.
5. Batas dan kapasitas memakai konfigurasi server.
6. Alarm, gangguan, dan trip dibedakan pada riwayat.
7. Label sesi memakai jumlah wirewound.
8. Alamat server dilengkapi secara otomatis.
9. Aplikasi meminta alamat server saat pertama kali dibuka.
10. Kelima halaman menampilkan payload server pada layar ponsel.

Uji ulang:

```powershell
cd aplikasi\battery_monitoring_app
flutter analyze
flutter test
```
