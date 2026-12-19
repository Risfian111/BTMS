# Flutter Run Guide

## 1. Start the backend simulation

From the backend root:

```powershell
cd "C:\Users\ACER\Downloads\Dashboard_LHP_rapi\Dashboard LHP\btms-dashboard"
npm run sim:win
```

This is the correct Windows command. The shorter Unix-style command fails in PowerShell because `SIM=1` is not recognized in Windows CMD/PowerShell.

Then confirm the backend is live:

```powershell
Invoke-WebRequest -UseBasicParsing http://localhost:3000/api/health
```

## 2. Run the Flutter app

From the Flutter project directory:

```powershell
cd "C:\Users\ACER\Downloads\Dashboard_LHP_rapi\Dashboard LHP\btms-dashboard\aplikasi\battery_monitoring_app"
flutter pub get
flutter run -d windows
```

For web:

```powershell
flutter run -d chrome
```

## 3. Backend host configuration

The app is configured for:

- desktop/web: `http://localhost:3000`
- Android emulator: `http://10.0.2.2:3000`
- device testing: `http://<host-ip>:3000`

## 4. Production notes

- Keep the backend in live mode when monitoring real hardware.
- Keep the simulation script for UI and contract validation only.
- Do not treat simulation data as real hardware readings.

## 5. Testing commands

```powershell
flutter analyze
flutter test
```

## 6. Known environment gap

The Android toolchain still requires Android SDK command-line tools and license acceptance before device-level validation can be completed on the emulator.
