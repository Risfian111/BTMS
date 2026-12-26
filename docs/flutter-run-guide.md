# Menjalankan Aplikasi Flutter

Aplikasi BTMS Monitor menampilkan data dari server BTMS pada ponsel atau desktop. Aplikasi tidak menerima data langsung dari ESP32-S3, sehingga server harus berjalan.

## 1. Menyalakan server

```powershell
npm start          # data perangkat
npm run sim        # data simulasi, untuk mencoba tampilan
```

Jalankan dari folder proyek. Data simulasi diberi tanda dan disimpan terpisah.

## 2. Menjalankan aplikasi

```powershell
cd aplikasi\battery_monitoring_app
flutter pub get
flutter run -d chrome
```

Untuk aplikasi desktop, gunakan `flutter run -d windows`. Perintah ini memerlukan Visual Studio dengan paket **Desktop development with C++**.

Untuk ponsel Android, pasang Android SDK command-line tools dan setujui lisensinya dengan `flutter doctor --android-licenses`, lalu jalankan `flutter run` dengan ponsel tersambung.

## 3. Alamat server

Aplikasi meminta alamat server saat pertama kali dibuka. Alamat dapat diganti pada halaman Pengaturan.

| Tempat aplikasi berjalan | Alamat |
|---|---|
| Laptop yang sama dengan server | `localhost` |
| Emulator Android | `10.0.2.2` |
| Ponsel pada WiFi yang sama | Alamat IPv4 laptop, dari perintah `ipconfig` |

Port 3000 ditambahkan otomatis bila tidak ditulis. Bila ponsel tidak dapat tersambung, izinkan Node.js pada Windows Defender Firewall untuk jaringan **Private**, dan pastikan `BTMS_HOST` bukan `127.0.0.1`.

## 4. Batasan

- Aplikasi hanya memantau dan menandai kejadian sudah dilihat. Memulai sesi, ekspor, dan pengolahan ulang dilakukan di dashboard web.
- Notifikasi hanya muncul selama aplikasi terbuka.
- Login server belum didukung, sehingga aplikasi tidak dapat dipakai melalui Cloudflare Tunnel atau dengan `BTMS_AUTH_ALL=1`.
