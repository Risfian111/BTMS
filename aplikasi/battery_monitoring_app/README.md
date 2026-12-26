# BTMS Monitor

Aplikasi pemantau baterai BTMS-LHP untuk ponsel dan desktop. Aplikasi membaca server BTMS melalui Socket.IO dan memerlukan server yang sedang berjalan.

```powershell
flutter pub get
flutter run -d windows
```

- Cara menjalankan dan mengisi alamat server: [flutter-run-guide.md](../../docs/flutter-run-guide.md)
- Susunan kode: [flutter-architecture.md](../../docs/flutter-architecture.md)
- Hasil uji: [flutter-testing-report.md](../../docs/flutter-testing-report.md)

Aplikasi hanya memantau. Aplikasi tidak dapat memutus arus atau mengendalikan sesi.
