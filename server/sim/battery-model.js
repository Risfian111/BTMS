'use strict';

/**
 * Model fisik pack LiFePO4 6S1P untuk SIMULATOR — sederhana dan ILUSTRATIF.
 *
 * PERINGATAN (wajib dibaca sebelum memakai angka simulator):
 * - Kurva OCV(SoC), parameter RC (R1, tau), kapasitas panas, konduktansi
 *   pendinginan, dan resistansi jalur di modul ini adalah nilai ILUSTRATIF
 *   untuk menguji perangkat lunak (lihat config.simulator.ocvNote). Nilai
 *   tersebut BUKAN parameter baterai terukur dan tidak boleh dikutip sebagai
 *   karakteristik baterai penelitian.
 * - R0 per sel default = config.battery.internalResistanceMohmPerCell, yang
 *   berstatus ASUMSI (config.battery.internalResistanceStatus), belum hasil
 *   identifikasi parameter.
 *
 * Rangkaian (di dalam model arus discharge I >= 0; konvensi sistem
 * "discharge negatif" diterapkan oleh lapisan sensor):
 *
 *   sel i      : V_i = OCV_i(SoC_i) - I*R0_i - V1_i   (V1_i = tegangan RC)
 *   V_sel_sum  = sum(V_i)                            (titik sense sel JK BMS)
 *   V_pack     = V_sel_sum - I*R_path                (node VBUS INA226; R_path =
 *                                                    MOSFET BMS + shunt + sambungan)
 *   V_pack     = I * R_eq                            (beban resistansi konstan)
 *   R_eq       = R_resistor/N (+ R_kabel)            (domain/load-model.js)
 *
 *   => I = (sum OCV_i - sum V1_i) / (sum R0_i + R_path + R_eq)
 *
 * Arus adalah HASIL penyelesaian rangkaian bersama model sel, BUKAN
 * setpoint: arus turun mengikuti turunnya tegangan baterai, dan hanya
 * mengalir bila beban tersambung dan MOSFET discharge BMS menutup.
 */

const { equivalentResistance } = require('../domain/load-model');

/**
 * Kurva OCV(SoC) LiFePO4 — ILUSTRATIF, BUKAN PARAMETER TERUKUR.
 * Bentuk umum LiFePO4: plateau datar sekitar 3,2–3,35 V dan lutut tajam di
 * kedua ujung. Titik-titik ini dipilih agar perilaku perangkat lunak
 * (alarm UV, lutut, imbalance) dapat diuji; kurva OCV-SoC baterai proyek ini
 * belum diidentifikasi.
 */
const OCV_TABLE_ILLUSTRATIVE = Object.freeze([
  [0.000, 2.500],
  [0.010, 2.700],
  [0.025, 2.900],
  [0.050, 3.050],
  [0.100, 3.180],
  [0.150, 3.205],
  [0.200, 3.225],
  [0.300, 3.255],
  [0.400, 3.275],
  [0.500, 3.290],
  [0.600, 3.300],
  [0.700, 3.315],
  [0.800, 3.330],
  [0.900, 3.345],
  [0.950, 3.360],
  [0.980, 3.400],
  [1.000, 3.450]
].map((row) => Object.freeze(row)));

/**
 * Parameter ILUSTRATIF (bukan terukur). Dipakai bila skenario tidak
 * menimpanya. Lihat docs/simulator.md untuk alasan pemilihan nilai.
 */
const ILLUSTRATIVE_DEFAULTS = Object.freeze({
  r1Mohm: 1.0,             // RC tunggal untuk relaksasi tegangan setelah beban dilepas
  tauS: 20,                // konstanta waktu relaksasi RC
  heatCapacityJPerK: 800,  // kapasitas panas tergumpal per sel prismatic
  coolingWPerK: 0.5,       // konduktansi panas sel -> udara ambien
  ambientC: 25,            // suhu ambien default simulator
  pathOhm: 0.005           // jatuh tegangan jalur sel-sense -> node VBUS INA
});

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function ocvFromSoc(soc, table = OCV_TABLE_ILLUSTRATIVE) {
  const s = clamp(isNum(soc) ? soc : 0, 0, 1);
  for (let i = 1; i < table.length; i++) {
    if (s <= table[i][0]) {
      const [s0, v0] = table[i - 1];
      const [s1, v1] = table[i];
      return v0 + ((v1 - v0) * (s - s0)) / (s1 - s0);
    }
  }
  return table[table.length - 1][1];
}

/** Invers kurva ilustratif (monoton naik): SoC (0..1) untuk OCV tertentu. */
function socFromOcv(voltage, table = OCV_TABLE_ILLUSTRATIVE) {
  if (!isNum(voltage) || voltage <= table[0][1]) return 0;
  const last = table[table.length - 1];
  if (voltage >= last[1]) return 1;
  for (let i = 1; i < table.length; i++) {
    if (voltage <= table[i][1]) {
      const [s0, v0] = table[i - 1];
      const [s1, v1] = table[i];
      return s0 + ((s1 - s0) * (voltage - v0)) / (v1 - v0);
    }
  }
  return 1;
}

function toArray(value, n, fallback) {
  if (Array.isArray(value)) return Array.from({ length: n }, (_, i) => (isNum(value[i]) ? value[i] : fallback));
  if (isNum(value)) return new Array(n).fill(value);
  return new Array(n).fill(fallback);
}

/**
 * Pack 6S1P: daftar sel + resistansi jalur + suhu ambien.
 */
class PackModel {
  /**
   * @param {object} p
   * @param {number} p.cellCount
   * @param {number|number[]} p.capacityAh      kapasitas per sel (default kapasitas efektif)
   * @param {number|number[]} p.socPct          SoC awal per sel (0..100)
   * @param {number|number[]} p.r0Mohm          R0 per sel (asumsi)
   * @param {number|number[]} [p.r1Mohm]        R1 RC ilustratif
   * @param {number|number[]} [p.tauS]          tau RC ilustratif
   * @param {number|number[]} [p.tempC]         suhu awal sel
   * @param {number|number[]} [p.heatCapacityJPerK]
   * @param {number|number[]} [p.coolingWPerK]
   * @param {number|number[]} [p.extraHeatW]    panas eksternal per sel (mis. dari resistor di dekatnya)
   * @param {number} [p.pathOhm]
   * @param {number} [p.ambientC]
   */
  constructor(p) {
    const n = p.cellCount;
    if (!Number.isInteger(n) || n < 1) throw new RangeError('cellCount harus bilangan bulat >= 1');
    const d = ILLUSTRATIVE_DEFAULTS;
    const ambientC = isNum(p.ambientC) ? p.ambientC : d.ambientC;
    const capacity = toArray(p.capacityAh, n, NaN);
    const soc = toArray(p.socPct, n, NaN);
    const r0 = toArray(p.r0Mohm, n, NaN);
    const r1 = toArray(p.r1Mohm, n, d.r1Mohm);
    const tau = toArray(p.tauS, n, d.tauS);
    const temp = toArray(p.tempC, n, ambientC);
    const heatCap = toArray(p.heatCapacityJPerK, n, d.heatCapacityJPerK);
    const cooling = toArray(p.coolingWPerK, n, d.coolingWPerK);
    const extra = toArray(p.extraHeatW, n, 0);

    this.cells = [];
    for (let i = 0; i < n; i++) {
      if (!(capacity[i] > 0)) throw new RangeError(`kapasitas sel ${i + 1} harus > 0`);
      if (!(soc[i] >= 0 && soc[i] <= 100)) throw new RangeError(`SoC sel ${i + 1} harus 0..100 %`);
      if (!(r0[i] >= 0)) throw new RangeError(`R0 sel ${i + 1} harus >= 0`);
      if (!(r1[i] > 0) || !(tau[i] > 0)) throw new RangeError(`parameter RC sel ${i + 1} harus > 0`);
      if (!(heatCap[i] > 0) || !(cooling[i] > 0)) throw new RangeError(`parameter termal sel ${i + 1} harus > 0`);
      this.cells.push({
        index: i + 1,
        capacityAh: capacity[i],
        soc: soc[i] / 100,
        r0Ohm: r0[i] / 1000,
        r1Ohm: r1[i] / 1000,
        tauS: tau[i],
        v1: 0,
        tempC: temp[i],
        heatCapacityJPerK: heatCap[i],
        coolingWPerK: cooling[i],
        extraHeatW: extra[i]
      });
    }
    this.pathOhm = isNum(p.pathOhm) && p.pathOhm >= 0 ? p.pathOhm : d.pathOhm;
    this.ambientC = ambientC;
  }

  get cellCount() {
    return this.cells.length;
  }

  ocvAt(i) {
    return ocvFromSoc(this.cells[i].soc);
  }

  ocvSum() {
    let s = 0;
    for (let i = 0; i < this.cells.length; i++) s += this.ocvAt(i);
    return s;
  }

  isDepleted() {
    return this.cells.some((c) => c.soc <= 0);
  }

  /**
   * Selesaikan rangkaian pada state saat ini.
   * @param {number|null} loadOhm  resistansi beban total; null = rangkaian terbuka
   * @returns {{currentA:number, cellV:number[], cellOcv:number[], cellSumV:number,
   *            packV:number, loadV:number, depleted:boolean}}
   */
  solve(loadOhm) {
    const ocv = this.cells.map((_, i) => this.ocvAt(i));
    const depleted = this.isDepleted();
    let current = 0;
    if (isNum(loadOhm) && loadOhm > 0 && !depleted) {
      let e = 0;
      let r = this.pathOhm + loadOhm;
      for (let i = 0; i < this.cells.length; i++) {
        e += ocv[i] - this.cells[i].v1;
        r += this.cells[i].r0Ohm;
      }
      current = e > 0 ? e / r : 0;
    }
    const cellV = this.cells.map((c, i) => ocv[i] - current * c.r0Ohm - c.v1);
    const cellSumV = cellV.reduce((a, b) => a + b, 0);
    const packV = cellSumV - current * this.pathOhm;
    return {
      currentA: current,
      cellV,
      cellOcv: ocv,
      cellSumV,
      packV,
      loadV: current > 0 ? current * loadOhm : 0,
      depleted
    };
  }

  /**
   * Majukan state sel selama dtS dengan arus discharge konstan currentA
   * (nilai di awal interval; langkah 1 s cukup kecil terhadap tau RC dan
   * konstanta waktu termal).
   */
  integrate(dtS, currentA) {
    const i = isNum(currentA) && currentA > 0 ? currentA : 0;
    for (const c of this.cells) {
      const heatW = i * i * c.r0Ohm + (c.v1 * c.v1) / c.r1Ohm + c.extraHeatW;
      c.soc = Math.max(0, c.soc - (i * dtS) / 3600 / c.capacityAh);
      const a = Math.exp(-dtS / c.tauS);
      c.v1 = c.v1 * a + i * c.r1Ohm * (1 - a);
      const tss = this.ambientC + heatW / c.coolingWPerK;
      c.tempC = tss + (c.tempC - tss) * Math.exp((-c.coolingWPerK * dtS) / c.heatCapacityJPerK);
    }
  }

  setSocPct(socPct, cellIndex = null) {
    if (!(isNum(socPct) && socPct >= 0 && socPct <= 100)) throw new RangeError('SoC harus 0..100 %');
    for (const c of this.cells) {
      if (cellIndex === null || c.index === cellIndex) c.soc = socPct / 100;
    }
  }

  /** Terapkan lingkungan termal (ambien, panas eksternal, pendinginan). */
  setThermal({ ambientC, extraHeatW, coolingWPerK, tempC } = {}) {
    if (isNum(ambientC)) this.ambientC = ambientC;
    const n = this.cells.length;
    if (extraHeatW !== undefined) {
      const arr = toArray(extraHeatW, n, 0);
      this.cells.forEach((c, i) => { c.extraHeatW = arr[i]; });
    }
    if (coolingWPerK !== undefined) {
      const arr = toArray(coolingWPerK, n, ILLUSTRATIVE_DEFAULTS.coolingWPerK);
      this.cells.forEach((c, i) => { if (arr[i] > 0) c.coolingWPerK = arr[i]; });
    }
    if (tempC !== undefined && tempC !== null) {
      const arr = toArray(tempC, n, this.ambientC);
      this.cells.forEach((c, i) => { c.tempC = arr[i]; });
    }
  }

  toState() {
    return {
      pathOhm: this.pathOhm,
      ambientC: this.ambientC,
      cells: this.cells.map((c) => ({ ...c }))
    };
  }

  static fromState(s) {
    if (!s || !Array.isArray(s.cells) || s.cells.length === 0) throw new Error('state pack tidak valid');
    const pack = Object.create(PackModel.prototype);
    pack.pathOhm = s.pathOhm;
    pack.ambientC = s.ambientC;
    pack.cells = s.cells.map((c) => {
      for (const k of ['capacityAh', 'soc', 'r0Ohm', 'r1Ohm', 'tauS', 'v1', 'tempC', 'heatCapacityJPerK', 'coolingWPerK', 'extraHeatW']) {
        if (!isNum(c[k])) throw new Error(`state sel ${c.index}: ${k} tidak valid`);
      }
      return { ...c };
    });
    return pack;
  }
}

/**
 * Bank resistor wirewound paralel (beban resistansi konstan).
 * Resistansi ekuivalen dihitung oleh domain/load-model.js (tidak diduplikasi).
 */
class LoadBank {
  constructor({ count, resistorOhm, measuredOhm = null, measuredEquivalentOhm = null, cableOhm = 0, maxCount = 6 }) {
    this.maxCount = maxCount;
    this.connected = false;
    this.configure({ count, resistorOhm, measuredOhm, measuredEquivalentOhm, cableOhm });
  }

  configure({ count, resistorOhm, measuredOhm, measuredEquivalentOhm, cableOhm }) {
    const next = {
      count: count === undefined ? this.count : count,
      resistorOhm: resistorOhm === undefined ? this.resistorOhm : resistorOhm,
      measuredOhm: measuredOhm === undefined ? this.measuredOhm : measuredOhm,
      measuredEquivalentOhm: measuredEquivalentOhm === undefined ? this.measuredEquivalentOhm : measuredEquivalentOhm,
      cableOhm: cableOhm === undefined ? this.cableOhm : cableOhm
    };
    if (!Number.isInteger(next.count) || next.count < 1 || next.count > this.maxCount) {
      throw new RangeError(`jumlah wirewound harus bilangan bulat 1..${this.maxCount}`);
    }
    if (!(isNum(next.resistorOhm) && next.resistorOhm > 0)) throw new RangeError('resistansi resistor harus > 0');
    if (!(isNum(next.cableOhm) && next.cableOhm >= 0)) throw new RangeError('resistansi kabel harus >= 0');
    // Validasi lewat domain (melempar bila tidak valid).
    const eq = equivalentResistance({
      count: next.count,
      nominalOhm: next.resistorOhm,
      measuredOhm: next.measuredOhm,
      measuredEquivalentOhm: next.measuredEquivalentOhm
    });
    this.count = next.count;
    this.resistorOhm = next.resistorOhm;
    this.measuredOhm = next.measuredOhm === undefined ? null : next.measuredOhm;
    this.measuredEquivalentOhm = next.measuredEquivalentOhm === undefined ? null : next.measuredEquivalentOhm;
    this.cableOhm = next.cableOhm;
    this.eq = eq;
  }

  /** Resistansi total yang dilihat pack: R_eq (domain) + kabel. */
  totalOhm() {
    return this.eq.equivalentOhm + this.cableOhm;
  }

  describe() {
    return {
      connected: this.connected,
      wirewoundCount: this.count,
      resistorOhm: this.resistorOhm,
      resistorEquivalentOhm: this.eq.equivalentOhm,
      equivalentBasis: this.eq.basis,
      cableOhm: this.cableOhm,
      equivalentOhm: this.totalOhm()
    };
  }

  toState() {
    return {
      connected: this.connected,
      count: this.count,
      resistorOhm: this.resistorOhm,
      measuredOhm: this.measuredOhm,
      measuredEquivalentOhm: this.measuredEquivalentOhm,
      cableOhm: this.cableOhm,
      maxCount: this.maxCount
    };
  }

  static fromState(s) {
    const bank = new LoadBank({
      count: s.count,
      resistorOhm: s.resistorOhm,
      measuredOhm: s.measuredOhm,
      measuredEquivalentOhm: s.measuredEquivalentOhm,
      cableOhm: s.cableOhm,
      maxCount: s.maxCount
    });
    bank.connected = Boolean(s.connected);
    return bank;
  }
}

module.exports = {
  OCV_TABLE_ILLUSTRATIVE,
  ILLUSTRATIVE_DEFAULTS,
  ocvFromSoc,
  socFromOcv,
  PackModel,
  LoadBank
};
