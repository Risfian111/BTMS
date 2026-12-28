'use strict';

/**
 * Payload MQTT format ESP32 aktual (BTMS_ESP32S3_CAN_MQTT_HMI_Lengkap REV5,
 * ESP32:535-571) untuk data SIMULASI.
 *
 * - 23 kunci dengan urutan persis firmware, ditambah "simulated": true.
 * - Nilai numerik tidak valid dikirim 0 dengan flag *_valid terpisah
 *   (perilaku firmware); hanya temperatures_c memakai null untuk kanal invalid.
 * - Presisi mengikuti pengodean CAN: sel/pack/arus 1 mV / 1 mA (3 desimal),
 *   pack_power_w bilangan bulat (1 W), shunt_voltage_mv 0,01 mV (2 desimal),
 *   suhu 0,01 degC (2 desimal).
 * - can_connected selalu true pada firmware (snapshot hanya dipublikasikan
 *   bila kedelapan frame CAN lengkap). Payload heartbeat can_connected:false
 *   di modul ini adalah KANDIDAT perbaikan firmware, bukan perilaku aktual.
 */

const ESP32_KEYS = Object.freeze([
  'device_id', 'seq', 'source', 'cell_voltages', 'total_cell_voltage',
  'bms_current_a', 'bms_current_valid', 'pack_voltage_v', 'pack_current_a',
  'pack_power_w', 'shunt_voltage_mv', 'ina_pack_valid', 'ina_shunt_valid',
  'ina_valid', 'alarm_bits', 'alarm_valid', 'cell_voltage_valid',
  'can_connected', 'uptime_ms', 'temperatures_c', 'temperature_valid',
  'ntc_valid_mask', 'ntc_valid'
]);

const SIM_DEVICE_ID = 'BTMS_SIM';
const SIM_SOURCE = 'esp32_can';
const INVALID_KINDS = Object.freeze(['malformed_json', 'wrong_array_length', 'seq_out_of_range']);

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isInt = (x) => Number.isInteger(x);

/** Hindari "-0" pada keluaran (JSON.stringify(-0) === '0', tetapi Object.is tetap berbeda). */
const noNegZero = (x) => (x === 0 ? 0 : x);

/**
 * Bangun objek payload dari nilai frame CAN yang sudah dikodekan Mega.
 * @param {object} f
 * @param {number} f.seq                 uint8
 * @param {number} f.uptimeMs            uint32 (millis ESP32)
 * @param {number[]} f.cellsMv           mV (0 bila invalid)
 * @param {boolean} f.cellValid
 * @param {number} f.bmsCurrentMa        int32 mA
 * @param {boolean} f.bmsCurrentValid
 * @param {number} f.packMv              uint16 mV
 * @param {number} f.packCurrentMa       int16 mA
 * @param {number} f.packPowerW          int16 W
 * @param {boolean} f.inaPackValid
 * @param {number} f.shuntCentiMv        int16 (0,01 mV)
 * @param {boolean} f.inaShuntValid
 * @param {number} f.alarmBits           uint32
 * @param {boolean} f.alarmValid
 * @param {number[]} f.ntcCentiC         int16 centi-degC
 * @param {number} f.ntcMask             bitmask
 * @param {boolean} [f.canConnected=true]
 * @param {object} [opts]
 */
function buildPayloadObject(f, { deviceId = SIM_DEVICE_ID, source = SIM_SOURCE, simulated = true } = {}) {
  const n = f.cellsMv.length;
  const fullMask = (1 << n) - 1;
  const cellVoltages = f.cellsMv.map((mv) => noNegZero(mv / 1000));
  const totalMv = f.cellsMv.reduce((a, b) => a + b, 0);
  const temps = f.ntcCentiC.map((c, i) => ((f.ntcMask >> i) & 1 ? noNegZero(c / 100) : null));
  const tValid = f.ntcCentiC.map((_, i) => Boolean((f.ntcMask >> i) & 1));
  const obj = {
    device_id: deviceId,
    seq: f.seq,
    source,
    cell_voltages: cellVoltages,
    total_cell_voltage: noNegZero(totalMv / 1000),
    bms_current_a: noNegZero(f.bmsCurrentMa / 1000),
    bms_current_valid: Boolean(f.bmsCurrentValid),
    pack_voltage_v: noNegZero(f.packMv / 1000),
    pack_current_a: noNegZero(f.packCurrentMa / 1000),
    pack_power_w: noNegZero(f.packPowerW),
    shunt_voltage_mv: noNegZero(f.shuntCentiMv / 100),
    ina_pack_valid: Boolean(f.inaPackValid),
    ina_shunt_valid: Boolean(f.inaShuntValid),
    ina_valid: Boolean(f.inaPackValid && f.inaShuntValid),
    alarm_bits: f.alarmBits >>> 0,
    alarm_valid: Boolean(f.alarmValid),
    cell_voltage_valid: Boolean(f.cellValid),
    can_connected: f.canConnected !== false,
    uptime_ms: Math.max(0, Math.round(f.uptimeMs)) >>> 0,
    temperatures_c: temps,
    temperature_valid: tValid,
    ntc_valid_mask: f.ntcMask & fullMask,
    ntc_valid: (f.ntcMask & fullMask) === fullMask
  };
  if (simulated) obj.simulated = true;
  return obj;
}

/**
 * Heartbeat KANDIDAT (bukan perilaku firmware aktual): ESP32 hidup dan
 * tersambung MQTT, tetapi snapshot CAN tidak lengkap. Semua flag invalid,
 * semua angka 0 (konvensi firmware), suhu null. seq = seq terakhir yang
 * diterima ESP32 (ESP32 tidak mengetahui seq Mega yang baru).
 */
function buildHeartbeatObject({ seq, uptimeMs, cellCount = 6, deviceId = SIM_DEVICE_ID, source = SIM_SOURCE }) {
  return buildPayloadObject({
    seq: seq & 0xff,
    uptimeMs,
    cellsMv: new Array(cellCount).fill(0),
    cellValid: false,
    bmsCurrentMa: 0,
    bmsCurrentValid: false,
    packMv: 0,
    packCurrentMa: 0,
    packPowerW: 0,
    inaPackValid: false,
    shuntCentiMv: 0,
    inaShuntValid: false,
    alarmBits: 0,
    alarmValid: false,
    ntcCentiC: new Array(cellCount).fill(0),
    ntcMask: 0,
    canConnected: false
  }, { deviceId, source });
}

function serializePayload(obj) {
  return JSON.stringify(obj);
}

/**
 * Hasilkan payload TIDAK VALID dari payload valid (skenario invalid_payload).
 * @param {'malformed_json'|'wrong_array_length'|'seq_out_of_range'} kind
 * @param {object} obj   objek payload valid
 * @returns {string}
 */
function corruptPayload(kind, obj) {
  const json = JSON.stringify(obj);
  switch (kind) {
    case 'malformed_json': {
      // Terpotong di tengah (mis. buffer PubSubClient terpotong): JSON.parse pasti gagal.
      const cut = Math.max(1, Math.floor(json.length * 0.6));
      return `${json.slice(0, cut)}`;
    }
    case 'wrong_array_length':
      return JSON.stringify({ ...obj, cell_voltages: obj.cell_voltages.slice(0, Math.max(0, obj.cell_voltages.length - 1)) });
    case 'seq_out_of_range':
      return JSON.stringify({ ...obj, seq: 300 });
    default:
      throw new RangeError(`jenis payload tidak valid tidak dikenal: ${kind}`);
  }
}

/**
 * Validasi bentuk payload terhadap kamus ESP32 (dipakai uji dan publisher).
 * @param {string|object} input
 * @param {object} [opts]
 * @param {number} [opts.cellCount=6]
 * @param {boolean} [opts.requireSimulated=false]
 * @param {boolean} [opts.strictKeys=true]   tolak kunci di luar kamus (+ simulated)
 * @returns {{ok:boolean, errors:string[], payload:(object|null)}}
 */
function validatePayload(input, { cellCount = 6, requireSimulated = false, strictKeys = true } = {}) {
  const errors = [];
  let p = input;
  if (typeof input === 'string') {
    try {
      p = JSON.parse(input);
    } catch (err) {
      return { ok: false, errors: [`JSON rusak: ${err.message}`], payload: null };
    }
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, errors: ['payload harus objek JSON'], payload: null };

  for (const k of ESP32_KEYS) if (!(k in p)) errors.push(`kunci hilang: ${k}`);
  if (strictKeys) {
    for (const k of Object.keys(p)) if (!ESP32_KEYS.includes(k) && k !== 'simulated') errors.push(`kunci tidak dikenal: ${k}`);
  }
  if (requireSimulated && p.simulated !== true) errors.push('payload simulasi wajib "simulated": true');
  if (errors.length) return { ok: false, errors, payload: p };

  const bools = ['bms_current_valid', 'ina_pack_valid', 'ina_shunt_valid', 'ina_valid', 'alarm_valid', 'cell_voltage_valid', 'can_connected', 'ntc_valid'];
  for (const k of bools) if (typeof p[k] !== 'boolean') errors.push(`${k} harus boolean`);
  if (typeof p.device_id !== 'string' || p.device_id.length === 0) errors.push('device_id harus teks');
  if (typeof p.source !== 'string') errors.push('source harus teks');
  if (!isInt(p.seq) || p.seq < 0 || p.seq > 255) errors.push('seq harus uint8 0..255');
  if (!isInt(p.uptime_ms) || p.uptime_ms < 0 || p.uptime_ms > 0xffffffff) errors.push('uptime_ms harus uint32');
  if (!Array.isArray(p.cell_voltages) || p.cell_voltages.length !== cellCount || !p.cell_voltages.every(isNum)) {
    errors.push(`cell_voltages harus array ${cellCount} angka`);
  }
  for (const k of ['total_cell_voltage', 'bms_current_a', 'pack_voltage_v', 'pack_current_a', 'shunt_voltage_mv']) {
    if (!isNum(p[k])) errors.push(`${k} harus angka`);
  }
  if (!isInt(p.pack_power_w)) errors.push('pack_power_w harus bilangan bulat (resolusi 1 W)');
  if (!isInt(p.alarm_bits) || p.alarm_bits < 0 || p.alarm_bits > 0xffffffff) errors.push('alarm_bits harus uint32');
  if (!Array.isArray(p.temperatures_c) || p.temperatures_c.length !== cellCount ||
      !p.temperatures_c.every((t) => t === null || isNum(t))) {
    errors.push(`temperatures_c harus array ${cellCount} angka/null`);
  }
  if (!Array.isArray(p.temperature_valid) || p.temperature_valid.length !== cellCount ||
      !p.temperature_valid.every((t) => typeof t === 'boolean')) {
    errors.push(`temperature_valid harus array ${cellCount} boolean`);
  }
  if (!isInt(p.ntc_valid_mask) || p.ntc_valid_mask < 0 || p.ntc_valid_mask > (1 << cellCount) - 1) {
    errors.push('ntc_valid_mask harus bitmask kanal NTC');
  }
  if (errors.length) return { ok: false, errors, payload: p };

  // Konsistensi internal sesuai firmware.
  if (p.ina_valid !== (p.ina_pack_valid && p.ina_shunt_valid)) errors.push('ina_valid harus = ina_pack_valid && ina_shunt_valid');
  const fullMask = (1 << cellCount) - 1;
  if (p.ntc_valid !== (p.ntc_valid_mask === fullMask)) errors.push('ntc_valid harus = (ntc_valid_mask == semua kanal)');
  p.temperature_valid.forEach((v, i) => {
    if (v !== Boolean((p.ntc_valid_mask >> i) & 1)) errors.push(`temperature_valid[${i}] tidak sesuai ntc_valid_mask`);
    if (v === (p.temperatures_c[i] === null)) errors.push(`temperatures_c[${i}] harus null tepat bila kanal invalid`);
  });
  if (!p.ina_pack_valid && (p.pack_voltage_v !== 0 || p.pack_current_a !== 0 || p.pack_power_w !== 0)) {
    errors.push('firmware mengirim 0 untuk pack V/I/P bila ina_pack_valid=false');
  }
  if (!p.ina_shunt_valid && p.shunt_voltage_mv !== 0) errors.push('firmware mengirim 0 untuk shunt bila ina_shunt_valid=false');
  if (!p.bms_current_valid && p.bms_current_a !== 0) errors.push('firmware mengirim 0 untuk arus BMS bila invalid');
  if (!p.alarm_valid && p.alarm_bits !== 0) errors.push('firmware mengirim alarm_bits 0 bila alarm_valid=false');
  if (!p.cell_voltage_valid && p.cell_voltages.some((v) => v !== 0)) errors.push('firmware mengirim 0 untuk sel bila cell_voltage_valid=false');
  return { ok: errors.length === 0, errors, payload: p };
}

module.exports = {
  ESP32_KEYS,
  SIM_DEVICE_ID,
  SIM_SOURCE,
  INVALID_KINDS,
  buildPayloadObject,
  buildHeartbeatObject,
  serializePayload,
  corruptPayload,
  validatePayload
};
