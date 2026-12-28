'use strict';

/**
 * Sensor tiruan INA226 dan NTC + pengodean nilai persis seperti firmware
 * Mega (CAN 0x102..0x104, 0x107) yang kemudian di-decode ESP32.
 *
 * Rantai INA226 aktual (audit firmware, Mega:703-721, 415-462):
 *   - register shunt int16, LSB 2,5 uV  -> Vsh_mV = raw * 0,0025
 *   - I = Vsh_mV / 1000 / R_shunt (0,00075 ohm, nominal 75 mV / 100 A)
 *   - register bus LSB 1,25 mV           -> Vbus
 *   - statusINAData = finite && Vbus <= 36 V && |I| <= 100 A
 *   - CAN 0x103: V uint16 mV, I int16 mA (hanya +-32,767 A), P int16 W = round(Vbus*I)
 *     valid hanya bila statusINAData && -32,768 <= I <= 32,767 A; bila tidak, V/I/P = 0
 *   - CAN 0x104: shunt int16 dalam 0,01 mV; valid = statusINAData (tanpa batas 32,767 A)
 *
 * Gain INA (default 1,0) meniru galat gain perangkat keras. Contoh: 0,6343
 * meniru rasio lapangan BMS/INA = 1,576 (S05). Simulator TIDAK menyatakan
 * sensor mana yang benar; tanpa alat ukur acuan hal itu tidak dapat
 * disimpulkan.
 */

const INA_SHUNT_LSB_MV = 0.0025;
const INA_BUS_LSB_V = 0.00125;
const INA_MAX_BUS_V = 36;
const INA_MAX_ABS_CURRENT_A = 100;
const CAN_I16_MAX = 32767;
const CAN_I16_MIN = -32768;

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

/** Mega teganganKe_mV: V <= 0 atau tidak finite -> 0; dibulatkan ke mV, uint16. */
function voltageToMv(v) {
  if (!isNum(v) || v <= 0) return 0;
  return Math.min(65535, Math.round(v * 1000));
}

/** Mega floatKeI16: roundf lalu clamp ke int16. */
function floatToI16(x) {
  if (!isNum(x)) return 0;
  return Math.max(CAN_I16_MIN, Math.min(CAN_I16_MAX, Math.round(x)));
}

/** int32 mA (arus JK BMS). */
function floatToI32(x) {
  if (!isNum(x)) return 0;
  return Math.max(-2147483648, Math.min(2147483647, Math.round(x)));
}

class Ina226Sim {
  /**
   * @param {object} p
   * @param {number} p.shuntOhm      config.current.inaShunt.resistanceOhm
   * @param {number} [p.gain=1]      galat gain rantai pengukuran (1 = ideal)
   * @param {number} [p.offsetA=0]
   * @param {number} [p.noiseA=0.005]   derau absolut (sigma) — INA AVG=1, satu konversi 1,1 ms
   * @param {number} [p.noiseRel=0.001] derau relatif terhadap |I|
   * @param {number} [p.vbusNoiseV=0.002]
   * @param {number} [p.vbusOffsetV=0]
   */
  constructor({ shuntOhm, gain = 1, offsetA = 0, noiseA = 0.005, noiseRel = 0.001, vbusNoiseV = 0.002, vbusOffsetV = 0 }) {
    if (!(isNum(shuntOhm) && shuntOhm > 0)) throw new RangeError('resistansi shunt INA harus > 0');
    this.shuntOhm = shuntOhm;
    this.gain = gain;
    this.offsetA = offsetA;
    this.noiseA = noiseA;
    this.noiseRel = noiseRel;
    this.vbusNoiseV = vbusNoiseV;
    this.vbusOffsetV = vbusOffsetV;
  }

  /**
   * Satu pembacaan INA pada awal siklus Mega.
   * @param {object} p
   * @param {number} p.currentSignedA  arus sebenarnya, discharge NEGATIF
   * @param {number} p.packV           tegangan node VBUS sebenarnya
   * @param {null|'i2c_fail'|'vbus_floating'} [p.fault]
   * @param {import('./random').SeededRandom} p.rng
   * @returns {{packMv:number, packCurrentMa:number, packPowerW:number, shuntCentiMv:number,
   *            inaPackValid:boolean, inaShuntValid:boolean, measuredCurrentA:(number|null),
   *            measuredBusV:(number|null)}}
   */
  measure({ currentSignedA, packV, fault = null, rng }) {
    if (fault === 'i2c_fail') {
      return {
        packMv: 0, packCurrentMa: 0, packPowerW: 0, shuntCentiMv: 0,
        inaPackValid: false, inaShuntValid: false, measuredCurrentA: null, measuredBusV: null
      };
    }
    const sigma = this.noiseA + this.noiseRel * Math.abs(currentSignedA);
    const seenA = this.gain * currentSignedA + this.offsetA + rng.normal(sigma);
    let raw = Math.round((seenA * this.shuntOhm * 1000) / INA_SHUNT_LSB_MV);
    raw = Math.max(CAN_I16_MIN, Math.min(CAN_I16_MAX, raw));
    const vshMv = raw * INA_SHUNT_LSB_MV;
    const currentA = vshMv / 1000 / this.shuntOhm;

    let vbus;
    if (fault === 'vbus_floating') {
      // VBUS longgar: firmware menandai valid bila <= 36 V tanpa batas bawah
      // (1.819 payload 0–7,2 V "valid" di data lama).
      vbus = rng.uniform(0, 7.2);
    } else {
      vbus = packV + this.vbusOffsetV + rng.normal(this.vbusNoiseV);
    }
    vbus = Math.max(0, Math.round(vbus / INA_BUS_LSB_V) * INA_BUS_LSB_V);

    const statusData = isNum(vbus) && isNum(currentA) && vbus <= INA_MAX_BUS_V && Math.abs(currentA) <= INA_MAX_ABS_CURRENT_A;
    const packValid = statusData && currentA >= -32.768 && currentA <= 32.767;
    return {
      packMv: packValid ? voltageToMv(vbus) : 0,
      packCurrentMa: packValid ? floatToI16(currentA * 1000) : 0,
      packPowerW: packValid ? floatToI16(vbus * currentA) : 0,
      shuntCentiMv: statusData ? floatToI16(vshMv * 100) : 0,
      inaPackValid: packValid,
      inaShuntValid: statusData,
      measuredCurrentA: statusData ? currentA : null,
      measuredBusV: statusData ? vbus : null
    };
  }
}

/**
 * Enam kanal NTC (A0..A5 Mega, kalibrasi linier dua titik di firmware).
 * Validitas firmware hanya cek rel ADC (0/1023): kanal macet di tengah
 * skala tetap dipublikasikan VALID — ditiru oleh opsi stuck/open-circuit.
 */
class NtcArraySim {
  /**
   * @param {object} p
   * @param {number} p.count
   * @param {number} [p.noiseC=0.05]
   * @param {number[]} [p.offsetsC]   offset per kanal (default 0)
   */
  constructor({ count, noiseC = 0.05, offsetsC = null }) {
    this.count = count;
    this.noiseC = noiseC;
    this.offsetsC = Array.from({ length: count }, (_, i) => (offsetsC && isNum(offsetsC[i]) ? offsetsC[i] : 0));
  }

  /**
   * @param {object} p
   * @param {number[]} p.tempsC          suhu sel sebenarnya
   * @param {object} [p.faults]          { invalidChannels:number[], stuck:{channel,valueC,sigmaC}|null,
   *                                       openCircuitChannels:number[], flickerChannels:number[], flickerPct:number }
   * @param {import('./random').SeededRandom} p.rng
   * @returns {{centiC:number[], mask:number}}  centi-degC int16 (0 bila invalid), bitmask 6 bit
   */
  measure({ tempsC, faults = {}, rng }) {
    const invalid = new Set(faults.invalidChannels || []);
    const open = new Set(faults.openCircuitChannels || []);
    const flicker = new Set(faults.flickerChannels || []);
    const flickerP = isNum(faults.flickerPct) ? faults.flickerPct / 100 : 0;
    const stuck = faults.stuck && Number.isInteger(faults.stuck.channel) ? faults.stuck : null;
    const centiC = [];
    let mask = 0;
    for (let i = 0; i < this.count; i++) {
      const ch = i + 1;
      // Derau tetap diambil agar urutan bilangan acak tidak bergantung pada kanal yang invalid.
      const noise = rng.normal(this.noiseC);
      if (invalid.has(ch) || (flicker.has(ch) && rng.chance(flickerP))) {
        centiC.push(0);
        continue;
      }
      let value;
      if (stuck && stuck.channel === ch) {
        value = stuck.valueC + rng.normal(isNum(stuck.sigmaC) ? stuck.sigmaC : 0.3);
      } else if (open.has(ch)) {
        value = -31 + rng.normal(0.2);
      } else {
        value = tempsC[i] + this.offsetsC[i] + noise;
      }
      centiC.push(floatToI16(value * 100));
      mask |= 1 << i;
    }
    return { centiC, mask };
  }
}

module.exports = {
  INA_SHUNT_LSB_MV,
  INA_BUS_LSB_V,
  voltageToMv,
  floatToI16,
  floatToI32,
  Ina226Sim,
  NtcArraySim
};
