'use strict';

/**
 * Peta bit word alarm JK BMS (register JK 0x12A0, diteruskan Mega lewat
 * CAN 0x106 byte 0-3 sebagai uint32, JSON ESP32 `alarm_bits`).
 *
 * Sumber peta: firmware Mega `BTMS_Mega_6NTC_CAN_Stable` (REV2) baris
 * 161-167. Firmware sendiri menandai peta ini "belum tervalidasi ulang"
 * terhadap model JK BMS yang terpasang. Karena itu:
 *   - hanya enam bit proteksi di bawah yang dipakai untuk TRIP_CONFIRMED;
 *   - bit lain diteruskan apa adanya sebagai "bit N (tidak dipetakan)";
 *   - setiap event yang memakai peta ini mencantumkan `mapValidated: false`.
 * Nilai `alarm_bits` hanya bermakna bila `alarm_valid = true`; 0 dengan
 * `alarm_valid = false` BUKAN berarti "tidak ada alarm".
 */

const MAP_VALIDATED = false;

const MAP_NOTE = 'Peta bit alarm JK BMS berasal dari firmware Mega (REV2, baris 161-167) ' +
  'dan BELUM tervalidasi ulang di hardware JK BMS yang terpasang.';

const PROTECTION_BITS = Object.freeze([
  Object.freeze({ bit: 4, code: 'CELL_OVP', name: 'Cell OVP', label: 'proteksi tegangan sel lebih' }),
  Object.freeze({ bit: 5, code: 'BATTERY_OVP', name: 'Battery OVP', label: 'proteksi tegangan pack lebih' }),
  Object.freeze({ bit: 6, code: 'CHARGE_OCP', name: 'Charge OCP', label: 'proteksi arus charge lebih' }),
  Object.freeze({ bit: 11, code: 'CELL_UVP', name: 'Cell UVP', label: 'proteksi tegangan sel kurang' }),
  Object.freeze({ bit: 12, code: 'BATTERY_UVP', name: 'Battery UVP', label: 'proteksi tegangan pack kurang' }),
  Object.freeze({ bit: 13, code: 'DISCHARGE_OCP', name: 'Discharge OCP', label: 'proteksi arus discharge lebih' })
]);

const PROTECTION_MASK = PROTECTION_BITS.reduce((mask, b) => (mask | (1 << b.bit)) >>> 0, 0);

function isAlarmWord(x) {
  return Number.isInteger(x) && x >= 0 && x <= 0xFFFFFFFF;
}

function toHex32(x) {
  return `0x${(x >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

/**
 * Uraikan word alarm JK BMS.
 * @param {number|null} bits word mentah (uint32)
 * @returns {null|{raw:number, hex:string, protection:Array<{bit,code,name,label}>,
 *   otherBits:number[], protectionActive:boolean, anyActive:boolean}}
 *   null bila word bukan bilangan bulat uint32 yang sah.
 */
function decode(bits) {
  if (!isAlarmWord(bits)) return null;
  const raw = bits >>> 0;
  const protection = PROTECTION_BITS.filter((b) => ((raw >>> b.bit) & 1) === 1);
  const otherBits = [];
  for (let bit = 0; bit < 32; bit++) {
    if (((raw >>> bit) & 1) === 1 && !PROTECTION_BITS.some((b) => b.bit === bit)) otherBits.push(bit);
  }
  return {
    raw,
    hex: toHex32(raw),
    protection,
    otherBits,
    protectionActive: protection.length > 0,
    anyActive: raw !== 0
  };
}

/** Teks ringkas nama bit, mis. "bit 11 Cell UVP (proteksi tegangan sel kurang)". */
function describe(decoded) {
  if (!decoded) return 'word alarm tidak tersedia';
  const parts = decoded.protection.map((b) => `bit ${b.bit} ${b.name} (${b.label})`);
  for (const bit of decoded.otherBits) parts.push(`bit ${bit} (tidak dipetakan)`);
  return parts.length ? parts.join(', ') : 'tidak ada bit aktif';
}

module.exports = {
  MAP_VALIDATED,
  MAP_NOTE,
  PROTECTION_BITS,
  PROTECTION_MASK,
  isAlarmWord,
  toHex32,
  decode,
  describe
};
