# BTMS Dashboard Architecture

> **Arsip versi 1.** Dokumen ini hanya menggambarkan jalur serial lama. Susunan yang berlaku ada pada [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md).

```text
Arduino Mega
    |
    | Serial / USB
    v
server/serial
    |
    v
server/pipeline
 parse -> validate -> derive -> protect
    |
    +----------------------+
    |                      |
    v                      v
realtime/hub           session/csv
    |                      |
    v                      v
Socket.IO             data/logs
    |
    v
Browser Dashboard
```

## Responsibilities

- `serial/`: acquisition and framing
- `pipeline/`: parsing, validation, calculation and protection evaluation
- `realtime/`: WebSocket distribution and server-side buffering
- `session/`: test-session lifecycle and CSV logging
- `routes/`: REST API and file download
- `public/`: dashboard UI
- `config/`: system thresholds and calibration
