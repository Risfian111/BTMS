# BTMS V2 — Desain & Kontrak Antarmuka

> **Arsip rancangan.** Sebagian isinya tidak dipakai atau sudah diganti, antara lain konvensi discharge negatif dan resistor 6.8 Ω. Susunan yang berlaku ada pada [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md), dan metode pengolahan data ada pada [DATA_PROCESSING_METHOD.md](DATA_PROCESSING_METHOD.md).

Dokumen ini adalah **kontrak** antara modul-modul V2. Setiap modul yang
dibangun paralel WAJIB mematuhi bentuk data, nama fungsi, rute API, dan
nama kolom di sini. Bila sebuah kontrak harus berubah, ubah dokumen ini
terlebih dahulu.

Prioritas proyek (urut): (1) kebenaran pembacaan arus, (2) integritas data
eksperimen, (3) kebenaran Ah/Wh, (4) kesesuaian tiga variasi wirewound,
(5) keandalan database, (6) keandalan komunikasi, (7) kalibrasi & validasi,
(8) pengolahan data ilmiah, (9) kemudahan penggunaan, (10) estetika.

## 0. Aturan umum (berlaku untuk SEMUA modul)

- Node.js CommonJS, `'use strict'`, tanpa framework baru. Dependensi yang
  boleh dipakai: `express`, `socket.io`, `better-sqlite3`, `mqtt`, `exceljs`,
  `serialport` (sudah ada); `chart.js`, `chartjs-plugin-zoom`, `hammerjs`
  (frontend, disajikan lokal dari `node_modules`), `pdfkit` (ekspor PDF),
  `socket.io-client` dan `puppeteer-core` (devDependencies untuk uji). Dependensi lain
  harus disetujui orkestrator.
- **Tidak ada data karangan.** Nilai tidak valid/tidak tersedia = `null`
  (CSV: sel kosong; CSV MATLAB: `NaN`). Nol hanya berarti nol terukur.
- **Tidak ada rata-rata otomatis INA226 dan JK BMS.** Tidak ada penyesuaian
  nilai sensor agar terlihat sama. Arus teoritis tidak pernah menjadi arus
  terpilih.
- Konvensi tanda: **discharge negatif, charge positif**, satuan Ampere.
  Arus/daya teoritis juga diberi tanda negatif saat beban aktif agar dapat
  dibandingkan langsung.
- Data simulasi selalu bertanda `origin: 'simulated'` dan disimpan di
  database terpisah (`config.database.simulationPath`).
- Label UI, dokumentasi, pesan error: Bahasa Indonesia. Identifier kode:
  Inggris.
- Modul domain murni ada di `server/domain/` (sudah selesai & teruji):
  `load-model.js`, `energy.js`, `statistics.js`, `calibration.js`,
  `current.js`, `soc.js`, `clock.js`. **Gunakan, jangan duplikasi.**
- Uji memakai `node:test` + `node:assert/strict` di `tests/unit/*.test.js`
  dan `tests/integration/*.test.js`. Jalankan dengan
  `node --test "tests/**/*.test.js"`. Uji tidak boleh memakai port 3000,
  tidak boleh menyentuh `data/btms.sqlite`, dan harus memakai direktori
  temp (`os.tmpdir()`).
- Server asli di `..\btms-dashboard` SEDANG BERJALAN (port 3000, database
  live). Jangan pernah mengubah apa pun di sana.

## 1. Arsitektur aliran data

```
ESP32 MQTT JSON ─┐
Serial lama ─────┼─► ingest/*-adapter ─► NormalizedSample
Simulator ───────┘          │ (dedupe, DeviceClock)
                            ▼
                  pipeline/processor.js  (kalibrasi aktif, kanal arus,
                            │             pemilih sumber, model beban,
                            │             integrator INA/BMS/terpilih,
                            │             SoC, termal, kualitas, fase)
                            ▼
                   ProcessedSample ──► alarms/engine.js (event)
                            │
             ┌──────────────┼───────────────┬──────────────┐
             ▼              ▼               ▼              ▼
   storage/database   session/manager   realtime/hub   live CSV
   (batch, WAL)       (lifecycle,       (Socket.IO)    (black box)
                       recovery)
```

## 2. NormalizedSample (keluaran `server/ingest/*`)

```js
{
  v: 2,
  origin: 'live' | 'simulated' | 'imported',
  source: 'mqtt' | 'serial' | 'simulator' | 'import',
  deviceId: string | null,
  sourceProtocol: string | null,       // payload.source, mis. 'esp32_can'
  seq: number | null,                  // uint8 0..255 dari ESP32
  uptimeMs: number | null,             // millis() ESP32 saat snapshot CAN lengkap
  receivedMs: number,                  // jam server saat diterima (epoch ms)
  tMs: number,                         // waktu sampel estimasi (DeviceClock), epoch ms
  timeBasis: 'device' | 'server' | 'file',
  deviceRebooted: boolean,
  canConnected: boolean | null,
  cells: [ { index: 1..6, voltage: number|null, valid: boolean } ],  // sumber: JK BMS via CAN
  cellVoltageSource: 'bms' | 'ina_nodes' | 'import' | 'simulator',
  temperatures: [ { index: 1..6, value: number|null, valid: boolean } ],
  pack: {
    voltageIna: number | null,         // tegangan bus INA226 (terminal pack)
    cellSumBms: number | null,         // total_cell_voltage bila cell_voltage_valid
    shuntMv: number | null,
    powerInaReportedW: number | null   // V*I firmware, resolusi 1 W (int16 CAN)
  },
  current: { inaRaw: number|null, bmsRaw: number|null, reference: number|null },
  bms: { alarmBits: number|null, alarmValid: boolean, socPct: number|null, currentValid: boolean },
  flags: { inaPackValid, inaShuntValid, cellVoltageValid, bmsCurrentValid, alarmValid, ntcMask },
  raw: string | null,                  // payload asli (string JSON) untuk raw_frames
  warnings: [ { code, message } ]
}
```

Aturan adapter MQTT (`server/ingest/mqtt-adapter.js`) — kompatibel dengan
payload ESP32 aktual (lihat `DATA_DICTIONARY.md`):

- Kunci aktual: `device_id, seq, source, cell_voltages[6], total_cell_voltage,
  bms_current_a, bms_current_valid, pack_voltage_v, pack_current_a,
  pack_power_w, shunt_voltage_mv, ina_pack_valid, ina_shunt_valid, ina_valid,
  alarm_bits, alarm_valid, cell_voltage_valid, can_connected, uptime_ms,
  temperatures_c[6] (null bila invalid), temperature_valid[6], ntc_valid_mask,
  ntc_valid`. Alias lama V1 tetap diterima (`cell_voltage`, `sequence`,
  `valid_voltage`, `valid_ina`, `valid_bms_current`, `pack_voltage_V`,
  `pack_current_A`, `pack_power_W`, `shuntVoltage_mV`, `bms_current_A`).
- Nilai dengan flag valid `false` → `null`. Rentang tidak masuk akal →
  `null` + warning. `can_connected === false` → semua kanal `null`.
- Payload tidak valid (JSON rusak, array panjang salah, seq bukan uint8) →
  ditolak dengan `MqttTelemetryError` dan dihitung di statistik link.
- `server/ingest/dedupe.js`: duplikat (deviceId+seq+uptimeMs sama dalam
  jendela 10 s) dibuang dan dihitung; seq mundur (delta modulo 256 di
  128..255) ditandai `out_of_order` dan tidak diintegrasikan.

## 2a. Aturan plausibilitas & forensik data lama (WAJIB)

Hasil forensik DB live & CSV S01–S05 (lihat `AUDIT_REPORT.md`):

- **Dedupe** memakai `(deviceId, bootId, seq)` dalam jendela waktu, BUKAN
  `(seq, uptime)` saja: uptime ESP32 mulai ulang ±3,6 s setiap reboot (349
  grup bentrok di DB lama). `bootId` naik setiap DeviceClock mendeteksi
  reboot (uptime turun). Firmware Nov-2026 (era V2) mengirim 4–5 snapshot
  parsial per seq; impor era itu harus diciutkan ke snapshot terakhir per seq.
- **Tegangan pack INA**: firmware menandai valid bila ≤ 36 V tanpa batas
  bawah → 1.819 payload bernilai 0–7,2 V "valid". Adapter WAJIB menerapkan
  `validation.packVoltage` (min/max) → di luar rentang = `null` + warning
  `ina_voltage_implausible`; fallback ke jumlah sel ditandai
  `packSelectedSource: 'bms_cell_sum'`.
- **Tegangan sel**: sel 0 V setelah boot pernah bertanda valid → nilai di
  luar `validation.cellVoltage` (min/max) = `null` + warning.
- **Nol di jalur kabel**: Mega mengirim 0 untuk nilai invalid; selalu
  hormati flag valid. `bms_current_a = 0` dengan `bms_current_valid=false`
  → `null`.
- **Tanda arus per era**: data 2026-11-01 (firmware era V2) discharge
  POSITIF; data Des-2026 (S03–S05) discharge NEGATIF. Data live V2 =
  negatif. Impor/reprocess menerima parameter eksplisit `signCorrection`
  (`none`|`invert_ina`|`invert_bms`|`invert_both`) yang dicatat sebagai
  asumsi; tidak pernah diterapkan diam-diam.
- **Termal**: T1 lama macet ±55 °C (S05) atau melompat −15..72 °C
  (S03/S04); T4 kadang −31 °C bertanda valid (NTC terbuka). Kesehatan
  sensor per kanal: rentang (`validation.temperature.min/max` → di luar =
  `null`), laju (`temperature.plausibility.maxStepCPerSample`), outlier
  saat diam (≥ `outlierDeltaC` dari median kanal lain selama
  `restOutlierSamples` sampel, butuh ≥ `minSensorsForOutlier` kanal valid),
  dan kanal dikecualikan operator (`temperature.excludedChannels` atau
  metadata sesi `excludedTemperatureChannels`).
  Kanal `suspect`/`excluded` tetap disimpan mentah (temp_C1..C6) tetapi
  tidak ikut statistik min/max/avg/rise dan tidak memicu OT (memicu FAULT
  `temp_suspect`). Suspect karena outlier saat diam bersifat lengket
  sepanjang sesi (bisa dicabut operator); suspect karena laju/rentang
  hanya untuk sampel itu.
- **Lag arus BMS** 1–3 sampel terhadap INA dan kuantisasi ±75 mA:
  perbandingan INA/BMS, kalibrasi capture, dan statistik rasio hanya
  memakai jendela **stabil** (|ΔI| antarsampel < ambang selama ≥ N sampel)
  dan mengecualikan ±3 sampel di sekitar perubahan beban.
- **Kehilangan paket per sesi** dihitung dari celah seq (wrap uint8) dan
  uptime di dalam jendela sesi, bukan penghitung link kumulatif.
- **Daya** dihitung server `P = V × I` (resolusi penuh); `pack_power_w`
  firmware (resolusi 1 W) hanya disimpan sebagai `power_ina_reported_w`.
- **Trip**: semua 4 BMS_TRIP lama adalah inferensi palsu (bit alarm JK
  valid = 0). Pelepasan beban bertahap oleh operator (8,96 → 6,29 → 0 A)
  bukan trip.

## 3. ProcessedSample (keluaran `server/pipeline/processor.js`)

ProcessedSample adalah objek yang disimpan, disiarkan (`telemetry`), dan
diekspor. Ia **mempertahankan seluruh field V1** agar aplikasi lama tetap
berjalan, lalu menambah blok V2.

```js
{
  // --- kompatibel V1 (jangan dihapus) ---
  seq, tArduino /*=uptimeMs*/, tServerMs /*=tMs*/, source, deviceId,
  cells: [{ index, voltage, voltageValid, temperature, temperatureValid,
            nodeVoltage: null, channelCurrent: null, bmsVoltage: null, bmsDeviation: null }],
  pack: { voltage /*=voltages.packSelected*/, voltageSource, current /*=current.selected*/,
          currentSpread: null, power /*=power.selectedW*/, shuntVoltageMv, shuntValid,
          inaPackValid, ahSession /*=energy.selected.ahDischarge*/,
          whSession /*=energy.selected.whDischarge*/, ahArduino: null, whArduino: null,
          ahDeviationPct: null, socIndicative /*=soc.estimatedPct atau null*/, valid },
  voltage: { min, minCell, max, maxCell, delta, deltaUncertainty, cellUncertainty },
  temp: { min, minSensor, max, maxSensor, avg },
  bms: { online, soc, current /*=current.bmsCalibrated*/, tmin: null, tmax: null,
         statusBits: null, alarmBits, alarmValid, maxDeviationV: null },
  arduinoAlarms: { ov: null, uv: null, oc: null, ot: null },
  validMask: { node: 0, temp, current: 0 },
  loopTimeMs: null,
  warnings: [{ code, message }],

  // --- V2 ---
  v2: true,
  origin: 'live' | 'simulated' | 'imported',
  sessionId: string | null,
  sampleIndex: number | null,                 // urutan dalam sesi (0..)
  time: { tMs, receivedMs, basis, iso, elapsedS /*sejak mulai sesi, null bila tanpa sesi*/ },
  voltages: {
    packIna, packBms /*cellSumBms*/, packSelected, packSelectedSource /*'ina'|'bms_cell_sum'|null*/,
    cellSum, cellMin, cellMax, cellAvg, cellDeltaMv, minCell, maxCell
  },
  current: {
    inaRaw, inaCalibrated, bmsRaw, bmsCalibrated, reference,
    theoretical /*negatif saat beban aktif, null bila tidak aktif*/,
    selected, source /*'ina'|'bms'|'reference'*/, fallbackActive,
    differenceInaBms /*inaCal - bmsCal*/, deviationTheoreticalA, deviationTheoreticalPct,
    calibrationVersion: { ina, bms }, shuntMv
  },
  load: {
    state /*'ACTIVE'|'INACTIVE'|'UNKNOWN'*/, wirewoundCount, resistorNominalOhm,
    equivalentOhm, equivalentBasis, voltageBasis /*'pack_terminal'*/,
    theoreticalCurrentA, theoreticalPowerW, cRateActual, cRateTheoretical,
    apparentOhmIna, apparentOhmBms
  },
  power: { selectedW, inaReportedW, theoreticalW },
  energy: {
    selected: { ahDischarge, ahCharge, ahNet, whDischarge, whCharge, whNet,
                coveragePct, missingDurationS, integratedDurationS, missingStatus },
    ina: { ...sama }, bms: { ...sama }
  },
  soc: {
    bmsPct, ccSelectedPct, ccInaPct, ccBmsPct, estimatedPct /*=ccSelectedPct*/,
    dodPct, sessionDodPct, remainingAh, dischargedAh, initialPct, initialMethod,
    basis /*'absolute'|'relative'*/, outOfRange
  },
  thermal: {
    values[6] /*valid & tidak dikecualikan, else null*/, valid[6], suspect[6], excluded[6],
    min, minSensor, max, maxSensor, avg, delta, rise /*vs awal sesi*/, maxRateCPerMin,
    availableCount, status /*'OK'|'PARTIAL'|'UNAVAILABLE'*/
  },
  alarms: {
    level /*'NORMAL'|'WARNING'|'ALARM'|'TRIP'*/, activeCount, unackedCount,
    flags: { overvoltage, undervoltage, overcurrent, overtemperature, imbalance },
    bmsTrip /*'NONE'|'SUSPECTED'|'CONFIRMED'*/, bmsTripSource /*'none'|'inferred'|'bms_alarm_bits'*/
  },
  comms: { mqtt, can /*'OK'|'DISCONNECTED'|'UNKNOWN'*/, bms /*'OK'|'NO_DATA'*/,
           ina /*'OK'|'INVALID'*/, db /*'OK'|'ERROR'*/, packetRateHz, freshnessMs, lostPackets },
  phase: 'REST_BEFORE' | 'LOAD_CONNECTED' | 'ACTIVE_DISCHARGE' | 'LOAD_DISCONNECTED'
       | 'RECOVERY' | 'INVALID' | null,
  quality: { level /*'GOOD'|'DEGRADED'|'BAD'*/, flags: [string] }
}
```

`status` (dari mesin alarm) dan `link`, `session` ditambahkan saat siaran
seperti V1: `hub.broadcastTelemetry({ ...processed, status, link, session })`.

### API Processor

```js
const { Processor } = require('./server/pipeline/processor');
const p = new Processor({ config, calibrations /*{ina:{gain,offset,version}, bms:{...}}*/ });
p.startSession(session)        // reset integrator, set model beban, SoC awal, pemilih arus
p.pauseSession() / p.resumeSession()   // markBreak('excluded')
p.stopSession()
p.process(normalizedSample, ctx /*{ linkStatus, dbOk }*/) -> { processed, switchEvent|null, loadTransition|null }
p.setCalibrations(cals)        // hanya setelah persetujuan pengguna
p.setPrimarySource(src, reason) -> switchEvent|null
p.markLoad('connected'|'disconnected', note)
p.toState() / Processor.fromState(state, deps)   // pemulihan sesi setelah restart
```

## 4. Mesin alarm (`server/alarms/engine.js`)

Level: monitoring → WARNING → ALARM → TRIP_SUSPECTED (inferred) →
TRIP_CONFIRMED (bit alarm JK BMS) → proteksi fisik (JK BMS, di luar
software). Ditambah FAULT (sensor/komunikasi/database) dan INFO
(perpindahan sumber arus, marker beban, restart).

Event:

```js
{
  id: 'EV-<sessionOr0>-<n>', sessionId, type: 'WARNING'|'ALARM'|'TRIP_SUSPECTED'|'TRIP_CONFIRMED'|'FAULT'|'INFO',
  priority: 'HIGH'|'MEDIUM'|'LOW',
  category: 'protection'|'sensor'|'communication'|'database'|'system'|'current_source',
  parameter: 'cell_ov'|'cell_uv'|'overcurrent'|'overtemperature'|'cell_imbalance'|'sensor_fault'
            |'temp_suspect'|'bms_comm'|'can'|'mqtt'|'database'|'bms_trip'|'current_source_switch'
            |'load_marker'|'server_restart'|'device_reboot'|'data_gap',
  target: 'cell1'..'cell6'|'pack'|'T1'..'T6'|'ina'|'bms'|'link'|'db'|'system',
  actual, threshold, unit, message,
  raisedAt, raisedMs, clearedAt, clearedMs, durationS,
  state: 'ACTIVE_UNACK'|'ACTIVE_ACK'|'CLEARED_UNACK'|'CLOSED',
  latched, acknowledged, ackAt, ackBy, source: 'dashboard'|'bms'|'inferred'|'system', recovery
}
```

Aturan wajib:
- Debounce `alarms.debounceSamples` sampel berturut-turut untuk naik;
  turun setelah `clearDebounceSamples` sampel melewati ambang − histeresis.
- Latching: event ALARM/TRIP yang sudah clear tetap `CLEARED_UNACK` sampai
  di-acknowledge (bila `latchAlarms`).
- **TRIP_SUSPECTED** hanya bila: beban pernah aktif ≥ `minActiveSeconds`
  dengan |I| ≥ `activeCurrentA`, lalu arus jatuh < `dropCurrentA`, DAN data
  sensor valid & segar (INA valid, CAN tersambung, MQTT tidak stale), DAN
  operator tidak menandai "beban dilepas", DAN ada indikasi proteksi
  (sel minimum ≤ `nearCutoffCellV`, arus sebelumnya ≥ ambang OC, atau bit
  alarm BMS aktif). Tidak pernah saat awal sesi sebelum beban pernah
  aktif, saat data null, CAN/MQTT putus, atau beban dilepas pengguna.
- **TRIP_CONFIRMED** hanya bila `alarmValid` dan bit proteksi JK BMS
  (OVP sel/pack, UVP sel/pack, OCP charge/discharge: bit 4,5,6,11,12,13)
  aktif.
- Temperatur: hanya kanal valid dan tidak dikecualikan operator yang dapat
  memicu overtemperature. Kanal outlier saat diam (selisih ≥
  `temperature.plausibility.outlierDeltaC` dari median kanal lain) memicu
  FAULT `temp_suspect` (bukan alarm OT palsu yang terkunci sepanjang sesi).

API: `evaluate(processed, ctx) -> { status, newEvents, updatedEvents, clearedEvents }`,
`acknowledge(id, by)`, `acknowledgeAll(by)`, `getActive()`, `getRecent(n)`,
`markLoad(state, by)`, `raiseInfo({...})`, `resetSession(sessionId)`,
`toState()/fromState()`.
`status` kompatibel V1: `{ newEvents, closedEvents, events, level, flags, bmsTrip }`.

## 5. Sesi (`server/session/`)

Metadata sesi (input form, divalidasi server):

```js
{
  testType: 'DISCHARGE_CR' | 'CALIBRATION' | 'VALIDATION' | 'CAPACITY_TEST' | 'REST' | 'OTHER',
  operator: string,
  wirewoundCount: 2|4|6 (atau 1..6 bila custom diizinkan, ditandai custom),
  resistorNominalOhm: number (default 6.8),
  resistorMeasuredOhm: number | number[] | null,
  measuredEquivalentOhm: number | null,
  effectiveCapacityAh: number (default 22), nominalCapacityAh: number (default 30),
  initialVoltageV: number | null (null → diambil otomatis dari sampel valid pertama),
  initialSocPct: number | null, (null → metode 'bms' bila tersedia, else 'unknown')
  currentSourcePrimary: 'ina'|'bms'|'reference', autoFallback: boolean,
  cellSpacingMm: number (default 19), workingFluid: 'NONE'|'MET'|'ASE',
  repetition: 1..n atau label custom 'R4', samplingIntervalMs: number (default 1000),
  targetDurationMin: number | null,
  stopConditions: { cellMinV?, packMinV?, durationMin?, ahDischarge? } | null,
  notes: string
}
```

Turunan disimpan: `equivalentOhm`, `equivalentBasis`, `dischargeMode:
'constant_resistance'`, `loadProfile: 'WW2'|'WW4'|'WW6'|'WWn'`,
`predictedAtNominal { currentA, powerW, cRate }`.

- ID sesi: `S` + 2 digit (S01, S02, …) dari penghitung monoton yang disimpan
  di database (`app_meta.last_session_number`) dan dicocokkan dengan ID
  terbesar yang pernah ada (DB + `data/sessions.json`), sehingga aman
  terhadap penghapusan, restart, dan data lama. ID tidak pernah dipakai ulang.
- Nama file: `S01_WW2_19mm_NONE_R1_20261223_1600.csv`
  (`<id>_WW<n>_<spacing>mm_<fluid>_R<rep>_<YYYYMMDD>_<HHMM>.csv`, waktu lokal).
- Nilai kolom: `test_sessions.status` ∈ `running | paused | completed |
  interrupted | reprocessed`; `test_sessions.origin` ∈ `live | simulated |
  imported`. Sesi hasil impor CSV/reprocess raw_frames: `status =
  'reprocessed'` (ditampilkan "REPROCESSED DATA"), `origin = 'imported'`,
  `import_id` terisi. Sesi V1 hasil migrasi: `status` `completed` (atau
  `interrupted` bila `stopped_at` NULL), `origin` dari kolom `simulated`.
- Status: `running` → `paused` ↔ `running` → `completed`; restart server saat
  `running` → dipulihkan otomatis (`autoResumeOnRestart`) dengan event
  `server_restart` dan durasi mati dicatat sebagai missing; atau
  `interrupted` bila pemulihan dimatikan.
- Stop: `{ reason: <stopReasons.code>, note, recordingOnly: true }`.
  **Menghentikan pencatatan TIDAK memutus arus fisik.** UI wajib
  menampilkan ini. Stop condition opsional hanya menghentikan pencatatan.
- Marker operator: `load_connected`, `load_disconnected`, `note`.
- Kualitas sesi: `VALID` | `VALID_WITH_WARNINGS` | `INVALID` | `UNREVIEWED`
  (dihitung otomatis dari cakupan data + dapat di-override operator dengan
  alasan).

API `SessionManager`: `start(input, {origin}) -> session`, `pause(reason)`,
`resume()`, `stop({reason, note, auto})`, `record(processed)`,
`addMarker(type, note, by)`, `getState()`, `recover()`, `nextId()`,
`listSessions(filters)`.

## 6. Database v3 (`server/storage/`, migrasi di `migrations/`)

SQLite (better-sqlite3), WAL, `foreign_keys=ON`, `busy_timeout`, prepared
statements, insert batch dalam transaksi. `PRAGMA user_version = 3`.
Migrasi v2→v3 bersifat **aditif** (CREATE TABLE IF NOT EXISTS, ALTER TABLE
ADD COLUMN), dijalankan dalam transaksi, dan didahului backup otomatis
ke `data/backups/btms_pre_v3_<timestamp>.sqlite`. Data lama tidak dihapus
atau diubah.

Tabel (baru = ★):
- `devices` (lama)
- `test_sessions` (lama + kolom ★: `status, origin, test_type, wirewound_count,
  resistor_nominal_ohm, resistor_measured_json, equivalent_resistance_ohm,
  equivalent_basis, discharge_mode, load_profile, effective_capacity_ah,
  nominal_capacity_ah, initial_voltage_v, initial_soc_pct, initial_soc_method,
  current_source_primary, auto_fallback, sampling_interval_ms, stop_reason,
  stop_note, stop_conditions_json, quality_status, quality_note, file_name,
  calibration_json, processing_version, legacy_metadata_json, import_id,
  metadata_json, updated_at`)
- `telemetry_samples` (lama + kolom lebar ★: `t_ms, received_ms, time_basis,
  sample_index, origin, cell_v1..cell_v6, temp_c1..temp_c6, temp_valid_mask,
  temp_suspect_mask, pack_voltage_ina, pack_voltage_bms, pack_voltage_selected,
  shunt_voltage_mv, current_ina_raw, current_ina_cal, current_bms_raw,
  current_bms_cal, current_reference, current_selected, current_source,
  current_theoretical, current_difference, deviation_theoretical,
  actual_c_rate, power_w, power_theoretical_w, power_ina_reported_w,
  ah_discharge, ah_charge, wh_discharge, wh_charge, ah_ina, ah_bms, wh_ina,
  wh_bms, ah_charge_ina, ah_charge_bms, soc_bms, soc_cc_selected, soc_cc_ina,
  soc_cc_bms, dod_pct, load_state, phase, wirewound_count,
  equivalent_resistance_ohm, data_quality, error_flags, cal_version_ina,
  cal_version_bms, alarm_level, bms_trip, bms_trip_source, mqtt_status,
  can_status, ina_valid, bms_valid`). Baris lama (kolom baru NULL) tetap
  dibaca melalui `cell_readings`.
- `cell_readings`, `raw_frames`, `protection_events` (lama; `protection_events`
  + kolom ★ `priority, state, category, cleared_ms, ack_by, ack_ms, latched,
  message, event_json`)
- ★ `schema_migrations(version, name, applied_at, backup_path)`
- ★ `app_meta(key PRIMARY KEY, value)`
- ★ `battery_packs` (spesifikasi pack yang dipakai sesi)
- ★ `session_events(id, session_id, t_ms, kind, message, data_json)` —
  marker operator, perpindahan sumber arus, gap, restart, perubahan status
- ★ `session_runtime(session_id PRIMARY KEY, saved_ms, state_json)`
- ★ `calibration_points` (titik referensi; `purpose` = 'calibration'|'validation')
- ★ `calibration_records` (versi kalibrasi, status draft/active/superseded/rejected)
- ★ `validation_runs`
- ★ `session_summaries(session_id, version, computed_at, summary_json)`
- ★ `imports` (impor CSV lama / reprocess)
- ★ `system_logs`
- ★ `configuration_history`
- ★ `settings_overrides(id=1, json, updated_at)`

Indeks: `telemetry_samples(session_id, t_ms)`, `(device_id, seq, uptime_ms)`,
`protection_events(session_id)`, `session_events(session_id, t_ms)`,
`calibration_points(purpose, channel)`.

Tambahan kolom `telemetry_samples` ★: `current_fallback` (0/1),
`flags_json` (daftar flag kualitas lengkap, JSON array). Kolom lama diisi
dengan semantik V2 dan didokumentasikan: `pack_voltage` = tegangan pack
terpilih, `pack_current` = arus terpilih, `pack_power` = daya terpilih,
`ah_session`/`wh_session` = Ah/Wh discharge kanal terpilih (**NULL bila
integrasi tidak berjalan, tidak pernah 0 palsu**), `soc_pct` = SoC
estimasi, `status` = level alarm V1, `valid` = 1 bila kualitas bukan BAD.
`bms_tripped`/`valid` boleh NULL untuk baris yang tidak diketahui (jangan
memaksa 0/1).

### 6a. SampleRow (bentuk baris yang dibaca analisis/ekspor)

`getSessionSamples()`/`iterateSessionSamples()`/`querySamples()` mengembalikan
objek datar dengan **nama kolom DB** (snake_case) di atas, ditambah
`sample_id, ts_ms, device_id, session_id, seq, uptime_ms`, kolom lama
(`pack_voltage, pack_current, pack_power, soc_pct, ah_session, wh_session,
cell_v_min, cell_v_min_idx, cell_v_max, cell_v_max_idx, cell_v_delta,
temp_min, temp_min_idx, temp_max, temp_max_idx, temp_avg, status,
bms_tripped, alarm_bits, valid`). Opsi `{ includeRaw: true }` menambah
`raw_payload` (teks raw_frames). Untuk baris V1 (kolom V2 NULL), storage
mengisi `cell_v1..6`/`temp_c1..6` dari `cell_readings` dan
`current_ina_raw` dari `pack_current` lama (karena V1 = arus INA) dengan
`origin` dari `devices.source`; kolom energi V1 (`ah_session` = 0 palsu)
TIDAK dipetakan ke `ah_discharge` (dibiarkan NULL) dan diberi flag
`legacy_energy_not_integrated` di `error_flags`. Nilai NULL tetap `null`.

### 6b. ID event & penghitung

ID event: `EV-<sessionId|NS>-<6 digit>` dari penghitung monoton per
database (`app_meta.last_event_number`), mis. `EV-S06-000123`. ID event
lama (`EV_0001`) tetap dibaca apa adanya.

API `TelemetryDatabase` (semua sinkron kecuali backup):

```js
open(path, { readonly, migrate=true, backupDir }) / close() / flush()
migrate() -> { from, to, backupPath }
// sesi
nextSessionNumber(knownIds[]) ; createSession(session) ; updateSession(id, patch)
finishSession(id, summary) ; getSession(id) ; listSessions(query) -> { rows, total, page, pageSize }
saveRuntime(sessionId, state) ; loadRuntime(sessionId) ; listRunningSessions()
// sampel
enqueueSample(processed, rawPayloadString) ; getSessionSamples(id, { fromMs, toMs, maxPoints, columns })
iterateSessionSamples(id, cb) ; countSessionSamples(id) ; querySamples(query) -> { rows, total }
// event
saveEvent(event, sessionId) ; listEvents(query) ; addSessionEvent(sessionId, kind, message, data, tMs)
listSessionEvents(sessionId)
// kalibrasi & validasi
insertCalibrationPoint(p) ; listCalibrationPoints(q) ; setCalibrationPointExcluded(id, excluded)
insertCalibrationRecord(r) ; updateCalibrationRecord(id, patch) ; listCalibrationRecords(q)
getActiveCalibrations() -> { ina:{gain,offset,version,id}, bms:{...} }
insertValidationRun(r) ; listValidationRuns(q)
// impor, ringkasan, setelan, log
insertImport(r) ; updateImport(id, patch) ; listImports()
saveSummary(sessionId, version, summary) ; getSummary(sessionId)
getSettingsOverrides() ; saveSettingsOverrides(obj) ; recordConfigChange(entry) ; listConfigHistory(q)
logSystem(level, category, message, data)
// pemeliharaan
stats() ; integrityCheck({ quick }) ; backup(destPath) -> Promise ; listBackups()
```

## 7. REST API (`/api`)

Semua respons JSON `{ ok: true, ... }` atau `{ ok: false, error, code }`
dengan status HTTP yang sesuai. Rute V1 yang sudah ada tetap dijaga
(lihat `server/routes/api.js` lama) atau dialihkan ke implementasi baru.

| Rute | Pemilik |
|---|---|
| `GET /api/config`, `GET /api/status` | core |
| `GET /api/sessions` (filter: `q, wirewound, spacing, fluid, repetition, status, origin, from, to, page, pageSize, sort`) | core |
| `GET /api/sessions/:id`, `/:id/samples`, `/:id/events`, `/:id/summary` | core |
| `POST /api/sessions` (start), `/:id/stop`, `/:id/pause`, `/:id/resume`, `/:id/markers`, `PATCH /api/sessions/:id` | core |
| `GET /api/sessions/:id/analysis`, `POST /api/sessions/:id/recompute` | analysis |
| `POST /api/analysis/compare`, `GET /api/analysis/groups` | analysis |
| `GET /api/plots/:plotId.(svg|pdf)?session=..&sessions=..` , `GET /api/plots/catalog` | analysis |
| `GET /api/sessions/:id/export/:format` (`raw.csv, processed.csv, xlsx, json, matlab.csv, summary.json, summary.csv, events.csv, calibration.csv`) | export |
| `GET/POST /api/calibration/points`, `PATCH /api/calibration/points/:id`, `POST /api/calibration/capture`, `POST /api/calibration/fit`, `POST /api/calibration/records/:id/approve|reject`, `POST /api/calibration/reset`, `GET /api/calibration`, `POST /api/validation/evaluate`, `GET /api/validation/runs`, `GET /api/calibration/report.(csv|json)` | calibration |
| `POST /api/import/preview`, `POST /api/import/commit`, `GET /api/import`, `POST /api/import/reprocess-db` | import |
| `GET /api/settings`, `PUT /api/settings`, `GET /api/settings/history` | settings |
| `GET /api/alarms`, `POST /api/alarms/:id/ack`, `POST /api/alarms/ack-all` | core |
| `GET /api/db/stats`, `POST /api/db/integrity-check`, `POST /api/db/backup`, `GET /api/db/backups`, `GET /api/db/backups/:file` | storage |
| `GET /api/telemetry/recent?seconds=` , `GET /api/telemetry/samples` | core |
| `GET /api/sim/scenarios`, `POST /api/sim/scenario`, `POST /api/sim/control` (hanya mode simulasi) | sim |

Router per pemilik: `server/routes/<nama>.js` mengekspor
`function create<Nama>Router(ctx)`; `server/routes/api.js` merakitnya.

## 8. Socket.IO

Server → klien: `snapshot` (saat konek: config publik, mode, link,
telemetry terakhir, sesi, alarm aktif, buffer chart, ringkasan DB),
`telemetry`, `link`, `session`, `alarm` (`{action:'raise'|'update'|'clear'|'ack', event}`),
`events` (daftar aktif), `event` (kompatibel V1 `{action:'open'|'close', event}`),
`summary`, `notice`, `calibration`, `settings`, `db`.

Klien → server (dengan ack): V1 tetap — `session:start`, `session:stop`,
`validation:record`, `event:acknowledge`, `chart:full`; V2 — `session:pause`,
`session:resume`, `session:marker`, `alarm:ack`, `alarm:ackAll`.

## 9. Format ekspor

**Processed CSV** (header satu baris, tanpa baris komentar; opsi `?meta=1`
menambah blok `#` di awal). Kolom wajib berurutan:

```
timestamp,timestamp_ms,elapsed_s,elapsed_min,session_id,sequence,
wirewound_count,resistor_ohm,equivalent_resistance_ohm,cell_spacing_mm,working_fluid,repetition,
cell_V1,cell_V2,cell_V3,cell_V4,cell_V5,cell_V6,cell_sum_V,
pack_voltage_ina_V,pack_voltage_bms_V,pack_voltage_selected_V,shunt_voltage_mV,
current_ina_raw_A,current_ina_calibrated_A,current_bms_A,current_reference_A,
current_selected_A,current_theoretical_A,current_difference_A,current_source,
actual_c_rate,power_W,power_theoretical_W,
ah_discharge,wh_discharge,ah_ina,ah_bms,wh_ina,wh_bms,
soc_bms_pct,soc_estimated_pct,dod_pct,
cell_min_V,cell_max_V,cell_avg_V,cell_delta_mV,
temp_C1,temp_C2,temp_C3,temp_C4,temp_C5,temp_C6,temp_min_C,temp_max_C,temp_avg_C,temp_delta_C,
overvoltage,undervoltage,overcurrent,overtemperature,bms_trip,bms_trip_source,
mqtt_status,can_status,ina_valid,bms_valid,temperature_valid,data_quality,error_flags
```

Kolom tambahan (setelah kolom wajib, urutan tetap): `sample_index,
timestamp_local, received_ms, time_basis, load_state, phase,
current_bms_raw_A, current_bms_calibrated_A, deviation_theoretical_A,
deviation_theoretical_pct, apparent_resistance_ina_ohm,
apparent_resistance_bms_ohm, ah_charge, wh_charge, ah_net, wh_net,
soc_cc_ina_pct, soc_cc_bms_pct, soc_initial_pct, soc_initial_method,
calibration_version_ina, calibration_version_bms, power_ina_reported_W,
temperature_valid_mask, temp_suspect_mask, origin`.

Semantik: `timestamp` ISO-8601 UTC (ms), `timestamp_local` WIB;
`sequence` = seq perangkat (0..255); `resistor_ohm` = resistansi per
resistor yang dipakai perhitungan (terukur bila ada, else nominal);
`pack_voltage_bms_V` = jumlah tegangan sel JK BMS; `current_bms_A` = arus
JK BMS terkalibrasi (sama dengan raw bila kalibrasi identitas);
`current_difference_A` = INA_cal − BMS_cal; arus/daya teoritis bertanda
negatif dan hanya terisi saat beban aktif; `ah_*`/`wh_*` = discharge
kumulatif sesi (positif); `bms_trip` 0 = tidak ada, 1 = suspected,
2 = confirmed; flag alarm 0/1; `temperature_valid` 1 bila keenam kanal
valid; `error_flags` dipisah `;`. Sel kosong = tidak tersedia.
Proteksi formula injection: string non-numerik yang diawali `= + - @ \t \r`
diberi awalan `'`.

**Raw CSV**: `timestamp, timestamp_ms, received_ms, session_id, device_id,
sequence, uptime_ms`, seluruh kunci payload diratakan
(`cell_voltages_1..6`, `temperatures_c_1..6`, `temperature_valid_1..6`, …),
lalu `payload_json`.

**MATLAB CSV**: `time_s,current_A,pack_voltage_V,cell1_V,…,cell6_V,soc_pct,temperature_C`,
nilai hilang `NaN`, opsi `?sign=hardware|discharge_positive`,
`?source=selected|ina|bms`, `?temp=avg|max`. Disertai sidecar JSON metadata.

**XLSX**: sheet `00_README, 01_TEST_CONFIGURATION, 02_RAW_DATA,
03_PROCESSED_DATA, 04_CELL_VOLTAGE, 05_CURRENT_COMPARISON, 06_POWER_ENERGY,
07_SOC_DOD, 08_TEMPERATURE, 09_PROTECTION_EVENT, 10_SENSOR_VALIDATION,
11_STATISTICAL_SUMMARY, 12_DISCHARGE_COMPARISON, 13_GRAPHS, 14_DATA_QUALITY`
dengan header bersatuan, freeze pane, autofilter, conditional formatting,
dan **chart Excel native** yang merujuk rentang data sheet (diverifikasi
membuka file di Microsoft Excel melalui COM).

## 10a. Komposisi server, mode, path, dan konteks router

**Mode** (`BTMS_MODE=live|simulator`; `SIM=1` = alias simulator):
- `live`: sumber MQTT (default) atau serial lama (`BTMS_SOURCE=serial`),
  database `config.database.path`, payload bertanda `"simulated": true`
  DITOLAK (dihitung `rejectedSimulated`).
- `simulator`: `server/sim/runner.js` membangkitkan payload format ESP32
  (JSON string identik `DATA_DICTIONARY.md` + `"simulated": true`,
  `device_id: "BTMS_SIM"`) yang dimasukkan ke adapter MQTT yang sama
  (in-process; opsional `SIM_TRANSPORT=mqtt` lewat broker ke
  `mqtt.simTopic`). Database `config.database.simulationPath`, folder data
  simulasi `data/sim/…`. Semua sampel `origin: 'simulated'`.

**Path** dihitung dari root proyek (`path.resolve(__dirname, '../..')`),
**bukan** `process.cwd()`:

```js
paths = { root, data /*data*/, logs /*data/logs | data/sim/logs*/, events /*data/events | data/sim/events*/,
          exports /*data/exports*/, imports /*data/imports*/, backups /*data/backups*/,
          serverLogs /*data/server-logs*/, sim /*data/sim*/, legacySessionIndex /*data/sessions.json (baca saja)*/ }
```

`data/sessions.json` dan `data/events/*.csv` lama TIDAK diubah V2; hanya
dibaca untuk impor riwayat dan batas bawah nomor sesi.

**Konteks** (`server/app/context.js`, dibuat core) diteruskan ke setiap
router `create<Nama>Router(ctx)`:

```js
ctx = {
  config /*getter: config efektif*/, configStore, mode, origin, paths,
  db /*TelemetryDatabase aktif sesuai mode*/, processor, alarms, sessions,
  hub /*boleh null di uji*/, link /*{ getStatus() }*/, buffer,
  calibration /*CalibrationService*/, exporter /*ExportService*/,
  analysis /*AnalysisService*/, importer /*ImportService*/,
  sim /*SimulatorRunner|null*/, auth /*{ requireOperator, checkSocket }*/,
  log, version /*{ server, processing, schema }*/
}
```

Router menulis respons `{ ok:true, ... }` / `{ ok:false, error, code }`;
rute yang mengubah state memakai `ctx.auth.requireOperator`.

**Auth**: `BTMS_AUTH_USER/PASS` → Basic auth untuk akses lewat Cloudflare
Tunnel (`cf-connecting-ip`) atau semua bila `BTMS_AUTH_ALL=1` (perilaku
V1 dipertahankan). `BTMS_OPERATOR_PIN` (opsional) → wajib untuk semua
operasi tulis REST (header `X-BTMS-Pin`) dan perintah socket
(`handshake.auth.pin`) dari klien mana pun; bila kosong operasi tulis LAN
diizinkan dengan peringatan saat boot. CORS Socket.IO dibatasi
`BTMS_CORS_ORIGINS` (default: same-origin). `/api/health` tetap terbuka
(read-only, tanpa path absolut).

## 10b. API layanan (dipakai router & server)

```js
// server/calibration/service.js
new CalibrationService({ db, processor, config, log, getRecentSamples /*(seconds)->ProcessedSample[]*/ })
listPoints({ purpose, channel, includeExcluded }) ; addPoint({ channel:'ina'|'bms', purpose:'calibration'|'validation',
  raw, reference, referenceInstrument, referenceUncertainty, sessionId, note, by })
capture({ channels, purpose, reference, durationS, referenceInstrument, referenceUncertainty, note, by }) -> Promise<points[]>
setPointExcluded(id, excluded, reason) ; fit({ channel, method, pointIds }) -> record(draft, BELUM diterapkan)
approve(id, { by, note }) -> record(active) + processor.setCalibrations() ; reject(id, { by, note }) ; reset(channel, { by, note })
getActive() ; listRecords(q) ; evaluate({ channel, recordId|'active'|'identity', pointIds }) -> validationRun ; listValidationRuns(q)
report() -> { records, points, runs, active }

// server/export/service.js
new ExportService({ db, config, analysis, log, paths })
formats() ; exportSession(sessionId, format, res, opts)   // streaming ke HTTP response
buildSessionFile(sessionId, format, opts) -> Promise<{ fileName, mime, buffer|filePath }>

// server/analysis/service.js
new AnalysisService({ db, config, log })
sessionAnalysis(sessionId, { recompute }) -> summary (cache session_summaries + processing version)
compare({ sessionIds, alignBy:'elapsed'|'load_start'|'ah'|'soc'|'energy', metrics, filter }) ; groups()
plotCatalog() ; renderPlot(plotId, { sessionId, sessionIds, format:'svg'|'pdf', filter, theme }) -> Promise<Buffer|string>

// server/import/service.js
new ImportService({ db, config, log, paths, createProcessor /*(cfg)->Processor*/ })
preview({ fileName, content, mapping }) -> { previewId, format, columns, mappingSuggested, sampleRows, checks, legacyMetadata, warnings }
commit({ previewId, mapping, metadata, assumptions, by }) -> { importId, sessionId, status:'REPROCESSED', summary }
reprocessDbSession({ sourceDbPath, sessionId, metadata, by }) -> { importId, sessionId, status:'REPROCESSED' } ; listImports()

// server/sim/runner.js
new SimulatorRunner({ config, onPayload /*(jsonString, receivedMs)*/, onLinkState, log, stateFile })
start() ; stop() ; getStatus() ; listScenarios() ; setScenario(name, params)
applySession({ wirewoundCount, resistorNominalOhm, initialSocPct }) ; control({ action, ... })
// action: 'load_connect'|'load_disconnect'|'set_wirewound'|'set_soc'|'reset_battery'|'pause_publish'|'resume_publish'

// server/settings/store.js
new SettingsStore({ db, log })  // membungkus config/index.js applyOverrides/validateOverrides
get() ; getOverrides() ; update(patch, { by, reason, sessionActive }) -> { config, changed } ; history(q) ; on('change', cb)
```

Di mode simulator, marker operator `load_connected`/`load_disconnected`
diteruskan ke `sim.control()` sehingga arus simulasi baru mengalir setelah
operator menandai beban tersambung (meniru pemasangan resistor fisik).

## 10c. Halaman web (hash route)

`#overview` (A), `#cells` (B), `#current` (C, Arus & Daya; alias lama
`#power`), `#thermal` (D), `#alarms` (E; alias `#protection`), `#session`
(F), `#history` (G, Database & Riwayat + impor; alias `#database`),
`#analysis` (H, Analisis & Perbandingan), `#calibration` (I), `#settings` (J).
Frontend memakai vendor lokal `/vendor/chart.umd.js`,
`/vendor/chartjs-plugin-zoom.min.js`, `/vendor/hammer.min.js` (disajikan
core dari `node_modules`).

## 10. Kepemilikan file (agar pekerjaan paralel tidak bentrok)

| Area | File |
|---|---|
| Domain (selesai) | `server/domain/*`, `tests/unit/domain.test.js` |
| Konfigurasi (selesai) | `config/system.json`, `config/index.js` |
| Storage | `server/storage/*`, `migrations/*`, `database/*`, `tools/db-*.js`, `server/routes/db.js` |
| Ingest + pipeline + sesi + realtime + server | `server/ingest/*`, `server/pipeline/processor.js`, `server/session/*`, `server/realtime/*`, `server/server.js`, `server/app/*`, `server/mqtt/*`, `server/routes/api.js`, `server/routes/core.js`, `server/settings/*`, `server/routes/settings.js` |
| Alarm | `server/alarms/*` (dan `server/pipeline/protect.js` sebagai pembungkus kompatibilitas) |
| Simulator | `server/sim/*`, `server/routes/sim.js`, `tools/sim-publisher.js` |
| Analisis & grafik | `server/analysis/*`, `server/routes/analysis.js` |
| Ekspor | `server/export/*`, `server/routes/export.js` |
| Kalibrasi | `server/calibration/*`, `server/routes/calibration.js` |
| Impor | `server/import/*`, `server/routes/import.js`, `tools/import-legacy.js` |
| Frontend | `public/*` |
| MATLAB | `matlab/*` |
| Firmware | `arduino/*`, `esp32/*` |
| Flutter | `aplikasi/*` |
| Dokumentasi & paket | `*.md` di root, `docs/*`, `*.bat`, `.env.example` |
