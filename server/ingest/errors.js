'use strict';

/**
 * Kode penolakan dan kode peringatan lapisan ingest.
 *
 * Penolakan (REJECT_CODES): payload tidak dapat dipakai sama sekali dan
 * TIDAK menghasilkan NormalizedSample. Penolakan dihitung di statistik
 * adapter (getStats().rejectedByCode) dan tidak pernah menghentikan server.
 * Kode sejak DUPLICATE berasal dari mqtt/telemetry.js: payloadnya terbaca,
 * tetapi waktu atau pengirimnya tidak dapat dipakai untuk sesi.
 *
 * Peringatan (WARNING_CODES): payload dipakai, tetapi sebagian nilai
 * dinyatakan tidak valid (null) atau ada anomali urutan/waktu. Peringatan
 * ikut ke NormalizedSample.warnings, lalu menjadi flag kualitas di
 * ProcessedSample.quality.flags (lihat server/pipeline/quality.js).
 *
 * severity:
 *   'warning' -> menurunkan kualitas sampel menjadi DEGRADED (bila tidak BAD)
 *   'info'    -> hanya informasi, tidak menurunkan kualitas
 */

const REJECT_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_JSON: 'INVALID_JSON',
  NOT_AN_OBJECT: 'NOT_AN_OBJECT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  SIMULATED_IN_LIVE: 'SIMULATED_IN_LIVE',
  DEVICE_NOT_ALLOWED: 'DEVICE_NOT_ALLOWED',
  SEQ_INVALID: 'SEQ_INVALID',
  CELL_ARRAY_INVALID: 'CELL_ARRAY_INVALID',
  TEMPERATURE_ARRAY_INVALID: 'TEMPERATURE_ARRAY_INVALID',
  TEMPERATURE_VALID_ARRAY_INVALID: 'TEMPERATURE_VALID_ARRAY_INVALID',
  INVALID_FRAME: 'INVALID_FRAME',
  DUPLICATE: 'DUPLICATE',
  FOREIGN_DEVICE: 'FOREIGN_DEVICE',
  OUT_OF_ORDER: 'OUT_OF_ORDER',
  TIMESTAMP_BACKWARDS: 'TIMESTAMP_BACKWARDS',
  STALE_MEASUREMENT: 'STALE_MEASUREMENT',
  LOG_LIMITED: 'LOG_LIMITED'
});

const REJECT_DESCRIPTIONS = Object.freeze({
  INVALID_INPUT: 'Masukan bukan string/Buffer/objek payload.',
  INVALID_JSON: 'Payload bukan JSON yang sah.',
  NOT_AN_OBJECT: 'Payload JSON bukan objek.',
  PAYLOAD_TOO_LARGE: 'Ukuran payload melebihi mqtt.maxPayloadBytes.',
  SIMULATED_IN_LIVE: 'Payload bertanda "simulated": true ditolak pada mode live.',
  DEVICE_NOT_ALLOWED: 'device_id tidak termasuk ingest.allowedDeviceIds.',
  SEQ_INVALID: 'seq bukan bilangan bulat 0..255.',
  CELL_ARRAY_INVALID: 'cell_voltages harus array sepanjang jumlah sel.',
  TEMPERATURE_ARRAY_INVALID: 'temperatures_c harus array sepanjang jumlah sel.',
  TEMPERATURE_VALID_ARRAY_INVALID: 'temperature_valid harus array sepanjang jumlah sel.',
  INVALID_FRAME: 'Frame serial lama tidak dapat dibaca (JSON/seq).',
  DUPLICATE: 'Payload sama diterima lebih dari sekali; hanya dihitung.',
  FOREIGN_DEVICE: 'Sesi sedang merekam perangkat lain.',
  OUT_OF_ORDER: 'Sampel datang setelah sampel yang lebih baru.',
  TIMESTAMP_BACKWARDS: 'Waktu pengukuran tidak maju.',
  STALE_MEASUREMENT: 'Sampel lebih tua dari mqtt.staleAfterMs dan tidak bersambung dengan sampel sebelumnya.',
  LOG_LIMITED: 'Batas pencatatan per menit tercapai; jumlah payload yang tidak disimpan ada pada kolom detail.'
});

const WARNING_CODES = Object.freeze({
  can_disconnected: {
    severity: 'warning',
    label: 'CAN ESP32 tidak terhubung; semua kanal sampel dinyatakan tidak valid (null).'
  },
  cell_voltage_invalid: {
    severity: 'warning',
    label: 'Flag cell_voltage_valid = false; tegangan sel JK BMS tidak dipakai (null).'
  },
  cell_voltage_implausible: {
    severity: 'warning',
    label: 'Tegangan sel di luar validation.cellVoltage; sel tersebut null (sel lain tetap).'
  },
  ina_pack_invalid: {
    severity: 'warning',
    label: 'Flag ina_pack_valid = false; tegangan, arus, dan daya INA226 null.'
  },
  ina_shunt_invalid: {
    severity: 'warning',
    label: 'Flag ina_shunt_valid = false; tegangan shunt INA226 null.'
  },
  ina_voltage_implausible: {
    severity: 'warning',
    label: 'Tegangan bus INA226 di luar validation.packVoltage; null (fallback jumlah sel bila tersedia).'
  },
  ina_current_implausible: {
    severity: 'warning',
    label: 'Arus INA226 di luar validation.current; null.'
  },
  ina_shunt_mismatch: {
    severity: 'warning',
    label: 'Arus INA226 tidak konsisten dengan tegangan shunt / R_shunt (cek transport/encoding).'
  },
  bms_current_invalid: {
    severity: 'warning',
    label: 'Flag bms_current_valid = false; arus JK BMS null.'
  },
  bms_current_implausible: {
    severity: 'warning',
    label: 'Arus JK BMS di luar validation.current; null.'
  },
  alarm_invalid: {
    severity: 'info',
    label: 'Flag alarm_valid = false; bit alarm JK BMS tidak tersedia.'
  },
  ntc_invalid: {
    severity: 'warning',
    label: 'Sebagian kanal NTC ditandai tidak valid oleh firmware; nilainya null.'
  },
  temperature_out_of_range: {
    severity: 'warning',
    label: 'Suhu di luar validation.temperature (mis. NTC terbuka −31 °C); kanal tersebut null.'
  },
  uptime_missing: {
    severity: 'warning',
    label: 'Payload tanpa uptime_ms; waktu sampel memakai jam server (jitter jaringan).'
  },
  device_reboot: {
    severity: 'warning',
    label: 'Perangkat reboot (uptime turun); bootId naik dan integrasi diputus (missing).'
  },
  seq_gap: {
    severity: 'warning',
    label: 'Ada paket hilang sebelum sampel ini (celah seq/uptime).'
  },
  seq_discontinuity: {
    severity: 'warning',
    label: 'seq tidak konsisten dengan waktu (mis. Mega reset atau paket terlambat); celah dihitung dari waktu.'
  },
  seq_repeated: {
    severity: 'warning',
    label: 'seq sama dengan sampel sebelumnya dengan uptime berbeda (snapshot parsial firmware lama).'
  },
  out_of_order: {
    severity: 'warning',
    label: 'Sampel datang tidak berurutan; disimpan tetapi tidak diintegrasikan.'
  },
  simulated_payload: {
    severity: 'info',
    label: 'Payload bertanda simulated; sampel berlabel origin simulated.'
  },
  late_delivery: {
    severity: 'info',
    label: 'Sampel terlambat di jaringan, tetapi uptime dan seq bersambung; waktu perangkat dipakai.'
  },
  device_conflict: {
    severity: 'warning',
    label: 'Dua perangkat mengirim ke topic yang sama; pastikan hanya satu yang aktif saat pengujian.'
  },
  invalid_shunt: {
    severity: 'warning',
    label: 'Tegangan shunt di luar rentang shunt; estimasi arus tidak memakainya.'
  },
  can_current_out_of_range: {
    severity: 'warning',
    label: 'Arus mentah melampaui rentang int16 CAN 0x103; nilai tidak dipotong.'
  },
  ina_pack_frame_invalid: {
    severity: 'warning',
    label: 'CAN 0x103 tidak valid, tegangan shunt 0x104 tetap sah.'
  },
  raw_current_unavailable: {
    severity: 'warning',
    label: 'Arus mentah INA226 tidak diketahui atau tidak valid.'
  },
  calibration_mismatch: {
    severity: 'warning',
    label: 'Model kompensasi perangkat berbeda dari konfigurasi server.'
  },
  calibration_range: {
    severity: 'warning',
    label: 'Estimasi arus di luar rentang kalibrasi.'
  },
  estimate_inconsistent: {
    severity: 'warning',
    label: 'Estimasi arus dari perangkat tidak sesuai tegangan shunt.'
  },
  estimate_invalid: {
    severity: 'warning',
    label: 'Estimasi arus INA226 tidak valid.'
  },
  unknown_polarity: {
    severity: 'warning',
    label: 'Konvensi polaritas tidak dikenal; arah arus tidak ditetapkan.'
  },
  polarity_mismatch: {
    severity: 'warning',
    label: 'Arah arus INA226 dan JK BMS berlawanan; kanal INA226 tidak diintegrasikan.'
  },
  pack_voltage_from_cell_sum: {
    severity: 'warning',
    label: 'Tegangan pack INA226 tidak tersedia; ditampilkan jumlah enam sel JK.'
  },
  sensor_fault: {
    severity: 'warning',
    label: 'Kanal NTC tidak dapat dipakai.'
  },
  ntc_stuck_suspect: {
    severity: 'warning',
    label: 'Pembacaan NTC tidak berubah sementara sensor lain berubah.'
  },
  ntc_rest_offset: {
    severity: 'info',
    label: 'NTC berbeda dari sensor lain saat belum ada beban; periksa kalibrasi dan pemasangan.'
  },
  sign_corrected: {
    severity: 'info',
    label: 'Tanda arus dikoreksi secara eksplisit (signCorrection) sebagai asumsi impor.'
  },
  legacy_serial: {
    severity: 'info',
    label: 'Sampel dari jalur serial lama (6×INA226 simpul); tegangan sel = selisih simpul.'
  },
  node_not_monotonic: {
    severity: 'warning',
    label: 'Jalur serial lama: tegangan simpul tidak menaik; seluruh simpul null.'
  },
  temp_rate_exceeded: {
    severity: 'warning',
    label: 'Jalur serial lama: lonjakan suhu melebihi validation.temperature.maxRateCPerSec; kanal null.'
  },
  current_spread_high: {
    severity: 'warning',
    label: 'Jalur serial lama: sebaran arus antar kanal INA226 melebihi validation.currentSpreadWarn.'
  },
  bms_deviation_high: {
    severity: 'warning',
    label: 'Jalur serial lama: selisih tegangan sel simpul vs JK BMS melebihi validation.bmsDeviationWarnV.'
  }
});

/**
 * Error bertipe untuk lapisan ingest. Adapter mengembalikan penolakan
 * sebagai data ({ code, message }); kelas ini dipakai bila pemanggil
 * memilih jalur lempar-tangkap (mis. kode lama yang mengharapkan
 * MqttTelemetryError).
 */
class IngestError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'IngestError';
    this.code = code;
    this.detail = detail;
  }

  toRejection() {
    return { code: this.code, message: this.message };
  }
}

class MqttTelemetryError extends IngestError {
  constructor(code, message, detail = null) {
    super(code, message, detail);
    this.name = 'MqttTelemetryError';
  }
}

class SerialFrameError extends IngestError {
  constructor(code, message, detail = null) {
    super(code, message, detail);
    this.name = 'SerialFrameError';
  }
}

/** Buat objek peringatan { code, message } untuk NormalizedSample.warnings. */
function makeWarning(code, message) {
  return { code, message: message || (WARNING_CODES[code] ? WARNING_CODES[code].label : code) };
}

module.exports = {
  REJECT_CODES,
  REJECT_DESCRIPTIONS,
  WARNING_CODES,
  IngestError,
  MqttTelemetryError,
  SerialFrameError,
  makeWarning
};
