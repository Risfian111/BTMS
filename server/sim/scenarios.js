'use strict';

/**
 * Katalog 19 skenario simulator BTMS V2.
 *
 * Setiap skenario: kode (Inggris), label & deskripsi (Indonesia), daftar
 * parameter bertipe (default, rentang, satuan), dan perilaku sistem yang
 * DIHARAPKAN (untuk uji penerimaan perangkat lunak). Skenario diterjemahkan
 * menjadi objek "effects" deklaratif yang dibaca engine; skenario tidak
 * menjalankan kode sendiri sehingga mudah diuji dan dipersist.
 *
 * Semua angka fisik di sini ILUSTRATIF (config.simulator.ocvNote). Nilai
 * yang berasal dari forensik lapangan (rasio BMS/INA 1,576, kuantisasi
 * 75,4 mA, lag 1–3 sampel, T1 macet ±55 °C, uptime boot ±3,6 s) dipakai
 * hanya untuk MENIRU perilaku sensor/firmware, bukan sebagai parameter
 * baterai terukur.
 */

const { ILLUSTRATIVE_DEFAULTS } = require('./battery-model');
const { DEFAULT_CURRENT_STEP_A } = require('./jk-bms');
const { INVALID_KINDS } = require('./payload');

class ScenarioError extends Error {
  constructor(message, code = 'INVALID_PARAMS', details = null) {
    super(message);
    this.name = 'ScenarioError';
    this.code = code;
    this.details = details;
  }
}

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

// ---------------------------------------------------------------------------
// Skema parameter
// ---------------------------------------------------------------------------

/** Parameter umum (pengukuran, rangkaian, lingkungan) — tersedia di semua skenario. */
function commonParams(config) {
  return {
    inaGain: { type: 'number', default: 1, min: 0.1, max: 3, label: 'Gain rantai INA226 (1 = ideal; 0,6343 meniru rasio lapangan BMS/INA 1,576)' },
    inaOffsetA: { type: 'number', default: 0, min: -2, max: 2, unit: 'A', label: 'Offset INA226' },
    inaNoiseA: { type: 'number', default: 0.005, min: 0, max: 1, unit: 'A', label: 'Derau INA226 (sigma)' },
    bmsGain: { type: 'number', default: 1, min: 0.1, max: 3, label: 'Gain arus JK BMS (1 = ideal)' },
    bmsOffsetA: { type: 'number', default: 0, min: -2, max: 2, unit: 'A', label: 'Offset arus JK BMS' },
    bmsCurrentStepA: { type: 'number', default: DEFAULT_CURRENT_STEP_A, min: 0.001, max: 1, unit: 'A', label: 'Langkah kuantisasi arus JK BMS (lapangan ±75,4 mA)' },
    bmsLagMinSamples: { type: 'integer', default: 1, min: 0, max: 10, unit: 'sampel', label: 'Lag minimum arus BMS terhadap INA' },
    bmsLagMaxSamples: { type: 'integer', default: 3, min: 0, max: 10, unit: 'sampel', label: 'Lag maksimum arus BMS terhadap INA' },
    ntcNoiseC: { type: 'number', default: 0.05, min: 0, max: 2, unit: 'degC', label: 'Derau NTC (sigma)' },
    pathOhm: { type: 'number', default: ILLUSTRATIVE_DEFAULTS.pathOhm, min: 0, max: 0.5, unit: 'ohm', label: 'Resistansi jalur sel-sense → VBUS INA (ilustratif)' },
    cableOhm: { type: 'number', default: 0, min: 0, max: 2, unit: 'ohm', label: 'Resistansi kabel beban (ditambahkan ke R_eq)' },
    ambientC: { type: 'number', default: ILLUSTRATIVE_DEFAULTS.ambientC, min: -10, max: 60, unit: 'degC', label: 'Suhu ambien' },
    uptimeJitterMs: { type: 'integer', default: 3, min: 0, max: 50, unit: 'ms', label: 'Jitter uptime_ms per siklus (lapangan 0–3 ms)' }
  };
}

const window3 = (startDefault, durationDefault) => ({
  startAfterS: { type: 'number', default: startDefault, min: 0, max: 604800, unit: 's', label: 'Mulai setelah (sejak skenario aktif)' },
  durationS: { type: 'number', default: durationDefault, min: 0, max: 604800, unit: 's', label: 'Durasi (0 = sampai skenario diganti)' },
  repeatEveryS: { type: 'number', default: 0, min: 0, max: 604800, unit: 's', label: 'Ulangi tiap (0 = sekali)' }
});

const initialSoc = (def, label) => ({
  initialSocPct: { type: 'number', default: def, min: 0, max: 100, unit: '%', nullable: true, label }
});

// ---------------------------------------------------------------------------
// Definisi skenario
// ---------------------------------------------------------------------------

function weakCellArrays(n, cell, capacityFactor, r0Factor) {
  const cap = new Array(n).fill(1);
  const r0 = new Array(n).fill(1);
  cap[cell - 1] = capacityFactor;
  r0[cell - 1] = r0Factor;
  return { cap, r0 };
}

function definitions(config) {
  const n = config.battery.cellCount;
  const th = config.thresholds;
  const zeros = new Array(n).fill(0);
  const ones = new Array(n).fill(1);
  const releaseMode = {
    type: 'enum', values: ['load_removed', 'auto'], default: 'load_removed',
    label: 'Pemulihan MOSFET: load_removed = setelah beban dilepas; auto = otomatis (dapat berulang/hiccup)'
  };

  return [
    {
      code: 'normal',
      label: 'Normal — discharge resistansi konstan',
      description: 'Pack 6S1P dengan variasi antarsel kecil (ilustratif). Beban N wirewound paralel dari sesi baru mengalir setelah operator menandai beban tersambung; arus = V_terminal / R_eq dan turun mengikuti tegangan.',
      expected: [
        'Arus INA dan BMS ≈ V_pack / R_eq (negatif saat discharge) dan turun pelan seiring tegangan turun.',
        'Tidak ada alarm proteksi; level NORMAL; data lengkap tanpa celah.',
        'Arus BMS tertinggal 1–3 sampel saat beban berubah dan terkuantisasi ±75,4 mA.',
        'Ah/Wh terintegrasi kontinu; SoC coulomb counting turun.'
      ],
      params: { ...initialSoc(null, 'SoC awal (kosong = dari sesi/konfigurasi)') },
      build: (p) => ({
        pack: {
          initialSocPct: p.initialSocPct,
          lockInitialSoc: false,
          socOffsetPct: zeros.slice(),
          capacityFactor: [1.000, 0.996, 1.004, 0.998, 1.002, 0.994].slice(0, n).concat(ones).slice(0, n),
          r0Factor: [0.95, 1.00, 1.05, 1.00, 0.98, 1.08].slice(0, n).concat(ones).slice(0, n)
        }
      })
    },
    {
      code: 'weak_cell',
      label: 'Sel lemah',
      description: 'Satu sel (default sel 6, seperti temuan lapangan S04/S05) berkapasitas lebih kecil dan beresistansi lebih besar (ilustratif).',
      expected: [
        'Sel lemah selalu menjadi sel minimum saat berbeban dan turun paling cepat.',
        'ΔV antarsel membesar saat berbeban (resistif) dan mengecil saat diam; imbalance hanya dievaluasi saat diam.',
        'Peringatan undervoltage pertama muncul pada sel lemah menjelang akhir discharge.'
      ],
      params: {
        cell: { type: 'integer', default: n, min: 1, max: n, label: 'Nomor sel lemah' },
        capacityFactor: { type: 'number', default: 0.85, min: 0.3, max: 1, label: 'Faktor kapasitas sel lemah' },
        r0Factor: { type: 'number', default: 3, min: 1, max: 20, label: 'Faktor R0 sel lemah' },
        ...initialSoc(null, 'SoC awal (kosong = dari sesi/konfigurasi)')
      },
      build: (p) => {
        const { cap, r0 } = weakCellArrays(n, p.cell, p.capacityFactor, p.r0Factor);
        return { pack: { initialSocPct: p.initialSocPct, lockInitialSoc: false, socOffsetPct: zeros.slice(), capacityFactor: cap, r0Factor: r0 } };
      }
    },
    {
      code: 'imbalance',
      label: 'Ketidakseimbangan SoC antarsel',
      description: 'SoC awal tiap sel berbeda (offset per sel) di dekat lutut bawah kurva OCV ilustratif sehingga ΔV saat diam terlihat jelas.',
      expected: [
        'ΔV saat diam ≥ 0,05 V (WARNING) / ≥ 0,1 V (ALARM) cell_imbalance — dievaluasi hanya saat beban tidak aktif.',
        'Saat berbeban ΔV didominasi resistansi; tidak boleh menjadi alarm imbalance.',
        'Sel dengan SoC terendah mencapai lutut dan ambang UV lebih dulu.'
      ],
      params: {
        ...initialSoc(15, 'SoC awal pack (dikunci skenario)'),
        socOffsetPct: { type: 'numberArray', length: n, default: [0, -1, -2, -1, 0, -9].slice(0, n).concat(zeros).slice(0, n), min: -50, max: 50, unit: '%', label: 'Offset SoC per sel' }
      },
      validate: (p) => {
        if (p.initialSocPct === null) return 'initialSocPct wajib diisi untuk skenario imbalance';
        const bad = p.socOffsetPct.findIndex((o) => p.initialSocPct + o < 0 || p.initialSocPct + o > 100);
        return bad >= 0 ? `SoC sel ${bad + 1} (${p.initialSocPct + p.socOffsetPct[bad]} %) di luar 0..100 %` : null;
      },
      build: (p) => ({ pack: { initialSocPct: p.initialSocPct, lockInitialSoc: true, socOffsetPct: p.socOffsetPct.slice(), capacityFactor: ones.slice(), r0Factor: ones.slice() } })
    },
    {
      code: 'bms_cutoff',
      label: 'BMS cutoff (undervoltage sel)',
      description: 'SoC awal rendah dan sel 6 sedikit lemah: di bawah beban sel terlemah menembus ambang UVP, JK BMS menyetel bit alarm dan membuka MOSFET discharge.',
      expected: [
        'Sel terlemah < ambang UVP selama tunda → JK BMS menyetel bit 11 (Cell UVP; bit 12 bila total pack < ambang pack) dengan alarm_valid=true.',
        'MOSFET discharge terbuka: arus INA dan BMS → 0; tegangan sel pulih (lompatan IR lalu relaksasi RC).',
        'Server: TRIP_CONFIRMED sumber bms_alarm_bits (bukan inferensi) dan event cell_uv.',
        'releaseMode load_removed: MOSFET aktif kembali hanya setelah beban dilepas DAN semua sel ≥ ambang pulih.'
      ],
      params: {
        ...initialSoc(5, 'SoC awal (dikunci skenario)'),
        cell: { type: 'integer', default: n, min: 1, max: n, label: 'Sel terlemah' },
        capacityFactor: { type: 'number', default: 0.9, min: 0.3, max: 1, label: 'Faktor kapasitas sel terlemah' },
        r0Factor: { type: 'number', default: 2, min: 1, max: 20, label: 'Faktor R0 sel terlemah' },
        cellUvpV: { type: 'number', default: th.cellUnderVoltage, min: 2, max: 3.2, unit: 'V', label: 'Ambang UVP sel JK (provisional)' },
        uvpDelayS: { type: 'number', default: 2, min: 0, max: 60, unit: 's', label: 'Tunda UVP' },
        cellUvprV: { type: 'number', default: 2.7, min: 2, max: 3.4, unit: 'V', label: 'Ambang pulih UVP (ilustratif)' },
        releaseMode
      },
      validate: (p) => {
        if (p.initialSocPct === null) return 'initialSocPct wajib diisi untuk skenario bms_cutoff';
        return p.cellUvprV < p.cellUvpV ? 'cellUvprV harus >= cellUvpV' : null;
      },
      build: (p) => {
        const { cap, r0 } = weakCellArrays(n, p.cell, p.capacityFactor, p.r0Factor);
        return {
          pack: { initialSocPct: p.initialSocPct, lockInitialSoc: true, socOffsetPct: zeros.slice(), capacityFactor: cap, r0Factor: r0 },
          protection: { cellUvpV: p.cellUvpV, packUvpV: n * p.cellUvpV, uvpDelayS: p.uvpDelayS, cellUvprV: p.cellUvprV, releaseMode: p.releaseMode }
        };
      }
    },
    {
      code: 'overcurrent',
      label: 'Arus lebih (R_eq gangguan kecil)',
      description: 'Resistansi beban total dipaksa kecil (GANGGUAN, mis. hubung singkat parsial — bukan varian wirewound uji) sehingga arus > ambang OC; JK BMS memutus setelah tunda OCP.',
      expected: [
        '|I| ≈ 25 A melewati WARNING 18 A dan ALARM 20 A overcurrent (debounce).',
        'Setelah tunda OCP, JK BMS menyetel bit 13 (Discharge OCP) dan memutus arus → 0.',
        'Server: TRIP_CONFIRMED (bit 13); arus teoritis dari R_eq sesi TIDAK dipakai sebagai arus terpilih.',
        'releaseMode load_removed: MOSFET aktif kembali setelah beban dilepas dan waktu pemulihan OCP berlalu.'
      ],
      params: {
        equivalentOhm: { type: 'number', default: 0.75, min: 0.2, max: 10, unit: 'ohm', label: 'R_eq gangguan (menggantikan R_resistor/N)' },
        ocpA: { type: 'number', default: th.overCurrent, min: 1, max: 100, unit: 'A', label: 'Ambang OCP discharge JK (provisional)' },
        ocpDelayS: { type: 'number', default: 5, min: 0, max: 300, unit: 's', label: 'Tunda OCP' },
        ocpRecoveryS: { type: 'number', default: 30, min: 0, max: 3600, unit: 's', label: 'Waktu pemulihan OCP' },
        releaseMode
      },
      build: (p) => ({
        load: { equivalentOhmOverride: p.equivalentOhm },
        protection: { ocpA: p.ocpA, ocpDelayS: p.ocpDelayS, ocpRecoveryS: p.ocpRecoveryS, releaseMode: p.releaseMode }
      })
    },
    {
      code: 'overtemperature',
      label: 'Suhu lebih',
      description: 'Ambien tinggi, pendinginan lemah, dan panas eksternal (mis. dari resistor di dekat sel) pada sel tengah; suhu awal sel dinaikkan agar ambang tercapai dalam beberapa menit.',
      expected: [
        'Suhu kanal panas melewati 40 °C (WARNING) lalu 45 °C (ALARM overtemperature) setelah debounce.',
        'Hanya kanal valid dan tidak dikecualikan yang memicu OT.',
        'Laju kenaikan suhu terlihat pada thermal.maxRateCPerMin; kanal lain tetap normal.'
      ],
      params: {
        ambientC: { type: 'number', default: 35, min: -10, max: 60, unit: 'degC', label: 'Suhu ambien' },
        initialTempC: { type: 'number', default: 40, min: -10, max: 80, unit: 'degC', nullable: true, label: 'Suhu awal sel (kosong = pertahankan)' },
        extraHeatW: { type: 'numberArray', length: n, default: [0, 10, 18, 18, 10, 0].slice(0, n).concat(zeros).slice(0, n), min: 0, max: 200, unit: 'W', label: 'Panas eksternal per sel' },
        coolingWPerK: { type: 'number', default: 0.2, min: 0.01, max: 10, unit: 'W/K', label: 'Konduktansi pendinginan per sel' }
      },
      build: (p) => ({ thermal: { initialTempC: p.initialTempC, extraHeatW: p.extraHeatW.slice(), coolingWPerK: p.coolingWPerK } })
    },
    {
      code: 'ina_disconnected',
      label: 'INA226 terputus / tidak valid',
      description: 'i2c_fail: INA226 gagal dibaca (semua flag INA false, nilai 0). vbus_floating: kabel VBUS longgar — tegangan 0–7,2 V tetapi firmware menandai VALID (anomali lapangan).',
      expected: [
        'i2c_fail: ina_pack_valid/ina_shunt_valid/ina_valid=false, nilai 0 → kanal INA null (bukan 0); comms.ina INVALID.',
        'Sumber utama INA tanpa autoFallback → arus terpilih null; dengan autoFallback → pindah ke BMS dengan event current_source_switch.',
        'vbus_floating: pack_voltage_v 0–7,2 V bertanda valid → server null + warning ina_voltage_implausible; tegangan pack terpilih = jumlah sel BMS.',
        'Fisika tetap berjalan; arus dan sel BMS tetap valid.'
      ],
      params: {
        mode: { type: 'enum', values: ['i2c_fail', 'vbus_floating'], default: 'i2c_fail', label: 'Mode gangguan INA' },
        ...window3(0, 0)
      },
      build: (p) => ({ inaFault: { mode: p.mode, window: { startAfterS: p.startAfterS, durationS: p.durationS, repeatEveryS: p.repeatEveryS } } })
    },
    {
      code: 'bms_disconnected',
      label: 'JK BMS terputus (RS485)',
      description: 'Komunikasi Modbus JK BMS → Mega gagal. Mega masih mengirim cache terakhir bertanda valid hingga BMS_STALE_MS (5 s), lalu flag BMS 0 dan nilai 0.',
      expected: [
        'Selama ≤ staleHoldS pertama, nilai BMS beku (cache) bertanda valid.',
        'Setelah itu cell_voltage_valid, bms_current_valid, alarm_valid = false → sel/arus BMS/alarm null; comms.bms NO_DATA; FAULT bms_comm.',
        'alarm_bits 0 dengan alarm_valid=false tidak boleh dibaca sebagai "tidak ada alarm"; tidak ada inferensi trip.',
        'Proteksi fisik JK BMS tetap bekerja (yang putus hanya komunikasi).'
      ],
      params: {
        ...window3(0, 0),
        staleHoldS: { type: 'number', default: 5, min: 0, max: 60, unit: 's', label: 'Tahan cache bertanda valid (BMS_STALE_MS)' }
      },
      build: (p) => ({ bmsCommFault: { staleHoldS: p.staleHoldS, window: { startAfterS: p.startAfterS, durationS: p.durationS, repeatEveryS: p.repeatEveryS } } })
    },
    {
      code: 'can_disconnected',
      label: 'CAN bus terputus',
      description: 'Frame CAN Mega → ESP32 hilang. Firmware all-or-nothing: snapshot hanya dipublikasikan bila kedelapan frame satu seq lengkap, sehingga tidak ada payload sama sekali. Opsi heartbeat meniru KANDIDAT perbaikan firmware.',
      expected: [
        'Tanpa heartbeat: tidak ada payload (perilaku firmware aktual); link MQTT tetap tersambung tetapi data stale.',
        'seq Mega tetap naik selama putus → setelah pulih terlihat lompatan seq (celah).',
        'Dengan heartbeat (kandidat): payload can_connected:false + semua flag invalid → semua kanal null; comms.can DISCONNECTED.',
        'Tidak ada inferensi trip selama data tidak segar.'
      ],
      params: {
        ...window3(0, 0),
        heartbeat: { type: 'boolean', default: false, label: 'Kirim heartbeat kandidat can_connected:false' }
      },
      build: (p) => ({ canFault: { heartbeat: p.heartbeat, window: { startAfterS: p.startAfterS, durationS: p.durationS, repeatEveryS: p.repeatEveryS } } })
    },
    {
      code: 'mqtt_disconnected',
      label: 'MQTT / WiFi terputus',
      description: 'Runner berhenti mengirim selama jendela putus; fisika baterai tetap berjalan. Tidak ada store-and-forward (QoS0, antrean ESP32 satu slot).',
      expected: [
        'Status link "disconnected" selama jendela; tidak ada payload.',
        'Setelah pulih, sampel pertama adalah snapshot terbaru: celah seq dan uptime nyata, tanpa sampel karangan.',
        'Server: link stale → FAULT mqtt dan data_gap; integrasi Ah tidak menjembatani celah > maxGapMs; tidak ada inferensi trip.'
      ],
      params: { ...window3(30, 60) },
      validate: (p) => (p.repeatEveryS > 0 && (p.durationS <= 0 || p.durationS >= p.repeatEveryS) ? 'durationS harus > 0 dan < repeatEveryS bila berulang' : null),
      build: (p) => ({ mqttOutage: { window: { startAfterS: p.startAfterS, durationS: p.durationS, repeatEveryS: p.repeatEveryS } } })
    },
    {
      code: 'missing_temperature',
      label: 'Sensor suhu hilang / tidak valid',
      description: 'Kanal NTC invalid (seperti T4 pada S03/S04). Opsi: kanal macet bertanda valid (T1 ±55 °C pada S05), NTC terbuka ≈ −31 °C bertanda valid, atau konektor longgar (mask berkedip).',
      expected: [
        'Kanal invalid: temperatures_c null, temperature_valid false, bit ntc_valid_mask 0 → status termal PARTIAL.',
        'stuckChannel bertanda VALID oleh firmware → server menandai suspect (outlier saat diam) → FAULT temp_suspect, bukan alarm OT palsu.',
        'openCircuitChannels ≈ −31 °C bertanda valid → null oleh validasi rentang suhu.',
        'flickerChannels: kanal hilang-timbul acak sesuai flickerPct.'
      ],
      params: {
        invalidChannels: { type: 'channels', default: [Math.min(4, n)], label: 'Kanal NTC invalid' },
        stuckChannel: { type: 'integer', default: null, nullable: true, min: 1, max: n, label: 'Kanal macet (kosong = tidak ada)' },
        stuckValueC: { type: 'number', default: 55.3, min: -20, max: 100, unit: 'degC', label: 'Nilai kanal macet' },
        openCircuitChannels: { type: 'channels', default: [], label: 'Kanal NTC terbuka (≈ −31 °C valid)' },
        flickerChannels: { type: 'channels', default: [], label: 'Kanal berkedip (konektor longgar)' },
        flickerPct: { type: 'number', default: 20, min: 0, max: 100, unit: '%', label: 'Peluang kanal berkedip invalid per siklus' }
      },
      build: (p) => ({
        ntc: {
          invalidChannels: p.invalidChannels.slice(),
          stuck: p.stuckChannel === null ? null : { channel: p.stuckChannel, valueC: p.stuckValueC, sigmaC: 0.3 },
          openCircuitChannels: p.openCircuitChannels.slice(),
          flickerChannels: p.flickerChannels.slice(),
          flickerPct: p.flickerPct
        }
      })
    },
    {
      code: 'packet_loss',
      label: 'Kehilangan paket',
      description: 'Sebagian snapshot hilang secara acak di jaringan (atau satu frame CAN gagal sehingga satu siklus tidak dipublikasikan).',
      expected: [
        'Sekitar lossPct % snapshot hilang → celah seq (wrap uint8 diperhitungkan).',
        'Kehilangan paket per sesi dihitung dari celah seq/uptime di dalam sesi, bukan penghitung kumulatif link.',
        'Interval ≤ maxGapMs tetap diintegrasikan (trapesium); > maxGapMs dicatat missing.'
      ],
      params: { lossPct: { type: 'number', default: 10, min: 0, max: 100, unit: '%', label: 'Persentase paket hilang' } },
      build: (p) => ({ transport: { lossPct: p.lossPct } })
    },
    {
      code: 'duplicate_packet',
      label: 'Paket ganda',
      description: 'Sebagian payload terkirim dua kali dengan string identik (mis. pengiriman ulang broker/jaringan).',
      expected: [
        'Sekitar duplicatePct % payload dikirim dua kali dengan string identik.',
        'Dedupe membuang duplikat (deviceId + bootId + seq dalam jendela) dan menghitungnya; tidak ada integrasi ganda.'
      ],
      params: { duplicatePct: { type: 'number', default: 10, min: 0, max: 100, unit: '%', label: 'Persentase payload ganda' } },
      build: (p) => ({ transport: { duplicatePct: p.duplicatePct } })
    },
    {
      code: 'out_of_order',
      label: 'Urutan paket tertukar',
      description: 'Sebagian payload ditahan lalu dikirim setelah payload berikutnya.',
      expected: [
        'Sekitar reorderPct % payload tiba setelah payload berikutnya (urutan tertukar).',
        'seq mundur (delta modulo 256 di 128..255) ditandai out_of_order dan tidak diintegrasikan.'
      ],
      params: { reorderPct: { type: 'number', default: 10, min: 0, max: 100, unit: '%', label: 'Persentase payload tertukar' } },
      build: (p) => ({ transport: { reorderPct: p.reorderPct } })
    },
    {
      code: 'server_restart',
      label: 'Restart server (perangkat tetap hidup)',
      description: 'Menguji restart terkendali (Ctrl+C lalu start ulang). State runner dipersist; saat start ulang fisika dimajukan sebesar downtime tanpa emisi sehingga data memiliki celah realistis.',
      expected: [
        'State runner tersimpan di stateFile secara berkala dan saat stop().',
        'Saat start ulang: fisika dimajukan sebesar downtime TANPA emisi; uptime_ms dan seq melompat (perangkat tidak reboot); tidak ada sampel karangan di celah.',
        'Server: sesi running dipulihkan otomatis (autoResumeOnRestart) dengan event server_restart; durasi mati dicatat missing; integrasi tidak menjembatani celah.'
      ],
      params: { maxFastForwardS: { type: 'number', default: 86400, min: 60, max: 604800, unit: 's', label: 'Batas fast-forward downtime' } },
      build: (p) => ({ restart: { maxFastForwardS: p.maxFastForwardS } })
    },
    {
      code: 'session_recovery',
      label: 'Pemulihan sesi (reboot ESP32 / crash server)',
      description: 'ESP32 reboot di tengah sesi (senyap beberapa detik, uptime mulai ulang, anomali sel 0 V pasca-boot). Untuk uji crash server, matikan proses secara paksa: runner pulih dari snapshot berkala dan memajukan fisika sebesar downtime.',
      expected: [
        'Reboot ESP32: senyap rebootDurationS lalu uptime_ms mulai ulang dari ±rebootDurationS; seq berlanjut dari Mega (mulai 0 bila megaReset).',
        'postBootZeroCells payload pertama setelah boot berisi sel 0 V bertanda valid (anomali lapangan) → server null + warning.',
        'DeviceClock mendeteksi reboot (uptime turun) → bootId naik; dedupe (deviceId, bootId, seq) tidak membuang sampel pasca-reboot; event device_reboot.',
        'Crash server: sesi dipulihkan dari snapshot runtime; downtime dicatat missing.'
      ],
      params: {
        rebootAtS: { type: 'number', default: 60, min: 0, max: 604800, nullable: true, unit: 's', label: 'Reboot ESP32 pada (kosong = tidak reboot)' },
        rebootDurationS: { type: 'number', default: 4, min: 1, max: 600, unit: 's', label: 'Lama senyap saat reboot' },
        megaReset: { type: 'boolean', default: false, label: 'Mega ikut reset (seq mulai 0)' },
        postBootZeroCells: { type: 'integer', default: 2, min: 0, max: 20, label: 'Jumlah payload sel 0 V bertanda valid pasca-boot' },
        repeatEveryS: { type: 'number', default: 0, min: 0, max: 604800, unit: 's', label: 'Ulangi reboot tiap (0 = sekali)' }
      },
      validate: (p) => (p.repeatEveryS > 0 && p.repeatEveryS <= p.rebootDurationS ? 'repeatEveryS harus > rebootDurationS' : null),
      build: (p) => ({
        device: {
          reboot: p.rebootAtS === null ? null : {
            atS: p.rebootAtS, durationS: p.rebootDurationS, megaReset: p.megaReset,
            postBootZeroCells: p.postBootZeroCells, repeatEveryS: p.repeatEveryS
          }
        }
      })
    },
    {
      code: 'invalid_payload',
      label: 'Payload tidak valid berkala',
      description: 'Setiap everyN siklus dikirim satu payload tidak valid bergiliran: JSON terpotong, panjang array sel salah, seq 300.',
      expected: [
        'Payload tidak valid ditolak adapter (MqttTelemetryError) dan dihitung di statistik link (malformed).',
        'Aliran data valid berlanjut tanpa crash.',
        'Mode replace: sampel asli hilang (celah seq); mode insert: sampel asli tetap terkirim.'
      ],
      params: {
        everyN: { type: 'integer', default: 10, min: 2, max: 10000, unit: 'siklus', label: 'Periode payload tidak valid' },
        kinds: { type: 'enumArray', values: INVALID_KINDS.slice(), default: INVALID_KINDS.slice(), label: 'Jenis payload tidak valid' },
        mode: { type: 'enum', values: ['replace', 'insert'], default: 'replace', label: 'replace = menggantikan sampel; insert = tambahan' }
      },
      validate: (p) => (p.kinds.length === 0 ? 'kinds minimal satu jenis' : null),
      build: (p) => ({ transport: { invalid: { everyN: p.everyN, kinds: p.kinds.slice(), mode: p.mode } } })
    },
    {
      code: 'zero_current',
      label: 'Arus nol — beban tidak pernah tersambung',
      description: 'Operator menandai beban tersambung, tetapi resistor tidak benar-benar terpasang (kabel putus/sambungan lepas): tidak ada arus sama sekali.',
      expected: [
        '|I| ≈ 0 (derau INA beberapa mA, BMS 0); status beban INACTIVE.',
        'Ah ≈ 0 sebagai nol TERUKUR (bukan null) karena sensor valid.',
        'Sistem TIDAK boleh menyimpulkan trip: beban tidak pernah aktif (seperti S03).'
      ],
      params: {},
      build: () => ({ load: { blocked: true } })
    },
    {
      code: 'voltage_recovery',
      label: 'Pemulihan tegangan setelah beban dilepas',
      description: 'Setelah beban mengalir dischargeS detik, simulator melepas beban seperti operator mencabut resistor (opsional bertahap). Tegangan naik seketika (hilangnya jatuh IR) lalu pulih eksponensial (RC ilustratif).',
      expected: [
        'Arus turun ke 0 (atau bertahap mis. 6→4→2→0 seperti S04); tegangan naik seketika lalu relaksasi RC (τ ilustratif 20 s).',
        'ΔV berbeban runtuh saat diam (resistif, bukan imbalance).',
        'Fase LOAD_DISCONNECTED → RECOVERY; TIDAK ada TRIP_SUSPECTED karena tidak ada indikasi proteksi — pelepasan oleh operator bukan trip.'
      ],
      params: {
        dischargeS: { type: 'number', default: 120, min: 1, max: 604800, unit: 's', label: 'Lama beban mengalir sebelum dilepas' },
        unloadSteps: { type: 'countArray', default: [], min: 1, max: config.load.maxResistors, label: 'Jumlah wirewound bertahap sebelum lepas total (mis. 4,2)' },
        stepIntervalS: { type: 'number', default: 3, min: 1, max: 600, unit: 's', label: 'Jeda antartahap' }
      },
      build: (p) => ({ load: { autoDisconnectAfterS: p.dischargeS, unloadSteps: p.unloadSteps.slice(), stepIntervalS: p.stepIntervalS } })
    }
  ];
}

// ---------------------------------------------------------------------------
// Validasi parameter
// ---------------------------------------------------------------------------

function coerceNumber(v) {
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return v;
}

function coerceBoolean(v) {
  if (v === 'true' || v === '1' || v === 1) return true;
  if (v === 'false' || v === '0' || v === 0) return false;
  return v;
}

function parseList(v) {
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return [];
    if (t.startsWith('[')) {
      try { return JSON.parse(t); } catch { return v; }
    }
    return t.split(',').map((x) => x.trim());
  }
  return v;
}

function checkParam(key, spec, raw, cellCount) {
  if (raw === null) {
    if (spec.nullable) return null;
    throw new ScenarioError(`parameter ${key} tidak boleh kosong`);
  }
  switch (spec.type) {
    case 'number':
    case 'integer': {
      const v = coerceNumber(raw);
      if (!isNum(v)) throw new ScenarioError(`parameter ${key} harus angka`);
      if (spec.type === 'integer' && !Number.isInteger(v)) throw new ScenarioError(`parameter ${key} harus bilangan bulat`);
      if (isNum(spec.min) && v < spec.min) throw new ScenarioError(`parameter ${key} minimal ${spec.min}`);
      if (isNum(spec.max) && v > spec.max) throw new ScenarioError(`parameter ${key} maksimal ${spec.max}`);
      return v;
    }
    case 'boolean': {
      const v = coerceBoolean(raw);
      if (typeof v !== 'boolean') throw new ScenarioError(`parameter ${key} harus true/false`);
      return v;
    }
    case 'enum':
      if (!spec.values.includes(raw)) throw new ScenarioError(`parameter ${key} harus salah satu: ${spec.values.join(', ')}`);
      return raw;
    case 'enumArray': {
      const list = parseList(raw);
      if (!Array.isArray(list) || list.some((x) => !spec.values.includes(x))) {
        throw new ScenarioError(`parameter ${key} harus daftar dari: ${spec.values.join(', ')}`);
      }
      return Array.from(new Set(list));
    }
    case 'channels':
    case 'countArray': {
      const list = parseList(raw);
      const max = spec.type === 'channels' ? cellCount : spec.max;
      const min = spec.type === 'channels' ? 1 : spec.min;
      if (!Array.isArray(list)) throw new ScenarioError(`parameter ${key} harus daftar bilangan bulat`);
      const vals = list.map(coerceNumber);
      if (vals.some((x) => !Number.isInteger(x) || x < min || x > max)) {
        throw new ScenarioError(`parameter ${key} harus berisi bilangan bulat ${min}..${max}`);
      }
      return spec.type === 'channels' ? Array.from(new Set(vals)).sort((a, b) => a - b) : vals;
    }
    case 'numberArray': {
      const list = parseList(raw);
      if (!Array.isArray(list) || list.length !== spec.length) throw new ScenarioError(`parameter ${key} harus array ${spec.length} angka`);
      const vals = list.map(coerceNumber);
      if (vals.some((x) => !isNum(x) || (isNum(spec.min) && x < spec.min) || (isNum(spec.max) && x > spec.max))) {
        throw new ScenarioError(`parameter ${key} harus berisi angka ${spec.min}..${spec.max}`);
      }
      return vals;
    }
    default:
      throw new ScenarioError(`tipe parameter ${key} tidak dikenal`);
  }
}

function cloneDefault(v) {
  return Array.isArray(v) ? v.slice() : v;
}

// ---------------------------------------------------------------------------
// Katalog
// ---------------------------------------------------------------------------

class ScenarioCatalog {
  constructor(config) {
    this.config = config;
    this.cellCount = config.battery.cellCount;
    this.common = commonParams(config);
    const defs = definitions(config);
    this.specificKeys = new Map(defs.map((d) => [d.code, new Set(Object.keys(d.params))]));
    this.list = defs.map((d) => ({ ...d, params: { ...this.common, ...d.params } }));
    this.byCode = new Map(this.list.map((d) => [d.code, d]));
  }

  codes() {
    return this.list.map((d) => d.code);
  }

  has(code) {
    return this.byCode.has(code);
  }

  get(code) {
    const d = this.byCode.get(code);
    if (!d) throw new ScenarioError(`skenario tidak dikenal: ${code}`, 'UNKNOWN_SCENARIO');
    return d;
  }

  /** Daftar serializable untuk API/UI. */
  describe() {
    return this.list.map((d) => ({
      code: d.code,
      label: d.label,
      description: d.description,
      expected: d.expected.slice(),
      illustrative: true,
      params: Object.entries(d.params).map(([key, spec]) => ({
        key,
        type: spec.type,
        default: cloneDefault(spec.default),
        ...(spec.min !== undefined ? { min: spec.min } : {}),
        ...(spec.max !== undefined ? { max: spec.max } : {}),
        ...(spec.values ? { values: spec.values.slice() } : {}),
        ...(spec.length ? { length: spec.length } : {}),
        ...(spec.unit ? { unit: spec.unit } : {}),
        nullable: Boolean(spec.nullable),
        common: !this.specificKeys.get(d.code).has(key),
        label: spec.label
      }))
    }));
  }

  /**
   * Validasi + lengkapi parameter dengan default.
   * @throws {ScenarioError}
   */
  resolveParams(code, input) {
    const d = this.get(code);
    if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
      throw new ScenarioError('params harus objek');
    }
    const given = input || {};
    for (const key of Object.keys(given)) {
      if (!Object.prototype.hasOwnProperty.call(d.params, key)) {
        throw new ScenarioError(`parameter tidak dikenal untuk skenario ${code}: ${key}`);
      }
    }
    const out = {};
    for (const [key, spec] of Object.entries(d.params)) {
      out[key] = Object.prototype.hasOwnProperty.call(given, key) && given[key] !== undefined
        ? checkParam(key, spec, given[key], this.cellCount)
        : cloneDefault(spec.default);
    }
    if (out.bmsLagMaxSamples < out.bmsLagMinSamples) throw new ScenarioError('bmsLagMaxSamples harus >= bmsLagMinSamples');
    if (typeof d.validate === 'function') {
      const msg = d.validate(out);
      if (msg) throw new ScenarioError(msg);
    }
    return out;
  }

  /**
   * Terjemahkan parameter menjadi effects lengkap untuk engine.
   */
  buildEffects(code, params) {
    const d = this.get(code);
    const n = this.cellCount;
    const p = params;
    const base = {
      code,
      pack: null,
      thermal: { ambientC: p.ambientC, extraHeatW: new Array(n).fill(0), coolingWPerK: ILLUSTRATIVE_DEFAULTS.coolingWPerK, initialTempC: null },
      measurement: {
        ina: { gain: p.inaGain, offsetA: p.inaOffsetA, noiseA: p.inaNoiseA },
        bms: { gain: p.bmsGain, offsetA: p.bmsOffsetA, currentStepA: p.bmsCurrentStepA, lagMinSamples: p.bmsLagMinSamples, lagMaxSamples: p.bmsLagMaxSamples },
        ntcNoiseC: p.ntcNoiseC
      },
      circuit: { pathOhm: p.pathOhm, cableOhm: p.cableOhm },
      load: { equivalentOhmOverride: null, blocked: false, autoDisconnectAfterS: null, unloadSteps: [], stepIntervalS: 3 },
      protection: {},
      inaFault: null,
      bmsCommFault: null,
      canFault: null,
      mqttOutage: null,
      ntc: { invalidChannels: [], stuck: null, openCircuitChannels: [], flickerChannels: [], flickerPct: 0 },
      transport: { lossPct: 0, duplicatePct: 0, reorderPct: 0, invalid: null },
      device: { reboot: null, uptimeJitterMs: p.uptimeJitterMs },
      restart: { maxFastForwardS: 86400 }
    };
    const specific = d.build(p) || {};
    for (const [key, value] of Object.entries(specific)) {
      if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object') {
        base[key] = { ...base[key], ...value };
      } else {
        base[key] = value;
      }
    }
    return base;
  }
}

/** Apakah waktu skenario t (s) berada di dalam jendela gangguan. */
function inWindow(t, w) {
  if (!w) return false;
  const start = w.startAfterS || 0;
  if (t < start) return false;
  const rel = t - start;
  if (w.repeatEveryS > 0) return w.durationS > 0 && rel % w.repeatEveryS < w.durationS;
  return !(w.durationS > 0) || rel < w.durationS;
}

module.exports = { ScenarioCatalog, ScenarioError, inWindow, commonParams };
