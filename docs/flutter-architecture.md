# Flutter Architecture

## High-level structure

The Flutter workspace is located at:

- `aplikasi/battery_monitoring_app`

The project now follows a minimal modular structure:

```text
lib/
  main.dart
  core/
    config/
      app_config.dart
    models/
      btms_telemetry.dart
    services/
      btms_controller.dart
      btms_socket_service.dart
    theme/
      app_theme.dart
  features/
    dashboard/
      dashboard_screen.dart
      widgets/
        metric_card.dart
```

## Architectural choices

### 1. Separation of concerns

- `BtmsTelemetry` is the model layer for payload parsing.
- `BtmsSocketService` owns the realtime connection and event listeners.
- `BtmsController` merges socket status and telemetry into the UI-facing state.
- `DashboardScreen` renders screens and navigation without embedding business logic.

### 2. Backend contract compatibility

The new model intentionally matches the verified backend payload:

- `pack.voltage`
- `pack.current`
- `pack.power`
- `pack.ahSession`
- `pack.whSession`
- `pack.socIndicative`
- `voltage.min/max/delta`
- `temp.min/max/avg`
- `cells[]`
- `status.overall`

### 3. Runtime configuration

The config uses a host strategy:

- `http://localhost:3000` for local desktop/web
- `http://10.0.2.2:3000` for Android emulator
- `http://<host-ip>:3000` for physical devices

This is intentionally separated from the UI so the backend address can change without editing every screen.

## Runtime mode handling

The backend exposes simulation mode through the Node app. The active project uses:

- `npm run sim:win` for Windows simulation mode
- the `/api/health` endpoint to verify the live backend state

The Flutter app marks the connection state as LIVE or SIMULATION based on the backend link payload and current runtime state.

## Current limitation

This is an implementation foundation, not a final pixel-perfect reproduction of the missing Stitch design. Once the authentic screen exports are available, the themed panels, spacing, and typography can be refined to match the original source.
