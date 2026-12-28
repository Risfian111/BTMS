'use strict';

/**
 * Kanal arus terpisah dan pemilihan sumber arus utama.
 *
 * Kanal (seluruhnya dalam AMPERE, konvensi discharge NEGATIF):
 *   I_INA_RAW         arus INA226 pack seperti diterima dari perangkat
 *   I_INA_CALIBRATED  a_ina * I_INA_RAW + b_ina (kalibrasi aktif yang disetujui)
 *   I_BMS_RAW         arus JK BMS seperti diterima
 *   I_BMS_CALIBRATED  a_bms * I_BMS_RAW + b_bms
 *   I_REFERENCE       alat ukur acuan (bila tersedia)
 *   I_THEORETICAL     -V_load / R_eq saat beban aktif (bukan pengukuran)
 *   I_SELECTED        salah satu kanal TERUKUR di atas sesuai sumber aktif
 *
 * Aturan:
 *   - TIDAK ADA rata-rata otomatis INA226 dan JK BMS.
 *   - Nilai sensor tidak pernah diubah agar kedua pembacaan tampak sama.
 *   - I_THEORETICAL tidak pernah dapat menjadi I_SELECTED.
 *   - Automatic fallback OPSIONAL (default mati). Setiap perpindahan sumber
 *     dikembalikan ke pemanggil sebagai event untuk dicatat di event log,
 *     database, dan CSV.
 */

const calibration = require('./calibration');

const SOURCES = Object.freeze(['ina', 'bms', 'reference']);

const SOURCE_LABEL = Object.freeze({
  ina: 'INA226 (pack)',
  bms: 'JK BMS',
  reference: 'Alat ukur acuan'
});

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

/**
 * Susun seluruh kanal arus untuk satu sampel.
 * @param {object} raw  { ina:number|null, bms:number|null, reference:number|null }
 * @param {object} cal  { ina:{gain,offset,version}, bms:{gain,offset,version} }
 */
function buildChannels(raw, cal = {}) {
  const inaRaw = isFiniteNumber(raw.ina) ? raw.ina : null;
  const bmsRaw = isFiniteNumber(raw.bms) ? raw.bms : null;
  const reference = isFiniteNumber(raw.reference) ? raw.reference : null;
  const inaCal = calibration.apply(inaRaw, cal.ina);
  const bmsCal = calibration.apply(bmsRaw, cal.bms);
  return {
    inaRaw,
    inaCalibrated: inaCal,
    bmsRaw,
    bmsCalibrated: bmsCal,
    reference,
    // Selisih antar sensor (INA - BMS) setelah kalibrasi; null bila salah satu tidak ada.
    inaMinusBms: inaCal !== null && bmsCal !== null ? inaCal - bmsCal : null
  };
}

/** Nilai kanal terukur yang dipakai untuk setiap sumber (sudah terkalibrasi). */
function measuredValue(channels, source) {
  if (source === 'ina') return channels.inaCalibrated;
  if (source === 'bms') return channels.bmsCalibrated;
  if (source === 'reference') return channels.reference;
  return null;
}

class CurrentSelector {
  /**
   * @param {object} opts
   * @param {'ina'|'bms'|'reference'} [opts.primary='ina']
   * @param {boolean} [opts.autoFallback=false]
   * @param {string[]} [opts.fallbackOrder=['ina','bms']]
   * @param {number} [opts.invalidSamplesBeforeFallback=3]
   * @param {number} [opts.validSamplesBeforeReturn=5]
   */
  constructor({
    primary = 'ina',
    autoFallback = false,
    fallbackOrder = ['ina', 'bms'],
    invalidSamplesBeforeFallback = 3,
    validSamplesBeforeReturn = 5
  } = {}) {
    if (!SOURCES.includes(primary)) throw new RangeError(`sumber arus tidak dikenal: ${primary}`);
    this.primary = primary;
    this.autoFallback = Boolean(autoFallback);
    this.fallbackOrder = fallbackOrder.filter((s) => SOURCES.includes(s));
    this.invalidSamplesBeforeFallback = Math.max(1, invalidSamplesBeforeFallback | 0);
    this.validSamplesBeforeReturn = Math.max(1, validSamplesBeforeReturn | 0);
    this.active = primary;
    this.primaryInvalidRun = 0;
    this.primaryValidRun = 0;
  }

  /**
   * Ganti sumber utama secara manual (mis. operator memilih JK BMS).
   * @returns {object|null} event perpindahan, atau null bila tidak berubah
   */
  setPrimary(source, reason = 'manual') {
    if (!SOURCES.includes(source)) throw new RangeError(`sumber arus tidak dikenal: ${source}`);
    const from = this.active;
    this.primary = source;
    this.active = source;
    this.primaryInvalidRun = 0;
    this.primaryValidRun = 0;
    return from === source ? null : { from, to: source, reason, automatic: false };
  }

  setAutoFallback(enabled) {
    this.autoFallback = Boolean(enabled);
    if (!this.autoFallback && this.active !== this.primary) {
      const from = this.active;
      this.active = this.primary;
      return { from, to: this.primary, reason: 'auto_fallback_disabled', automatic: false };
    }
    return null;
  }

  /**
   * Pilih arus untuk satu sampel.
   * @param {ReturnType<typeof buildChannels>} channels
   * @returns {{value:(number|null), source:string, fallbackActive:boolean, switchEvent:(object|null)}}
   */
  select(channels) {
    let switchEvent = null;
    const primaryValue = measuredValue(channels, this.primary);

    if (primaryValue === null) {
      this.primaryInvalidRun++;
      this.primaryValidRun = 0;
    } else {
      this.primaryValidRun++;
      this.primaryInvalidRun = 0;
    }

    if (this.autoFallback) {
      if (this.active === this.primary && this.primaryInvalidRun >= this.invalidSamplesBeforeFallback) {
        const alt = this.fallbackOrder.find((s) => s !== this.primary && measuredValue(channels, s) !== null);
        if (alt) {
          switchEvent = { from: this.active, to: alt, reason: 'primary_invalid', automatic: true };
          this.active = alt;
        }
      } else if (this.active !== this.primary) {
        if (this.primaryValidRun >= this.validSamplesBeforeReturn) {
          switchEvent = { from: this.active, to: this.primary, reason: 'primary_restored', automatic: true };
          this.active = this.primary;
        } else if (measuredValue(channels, this.active) === null) {
          // Sumber cadangan juga hilang: cari cadangan lain yang valid.
          const alt = this.fallbackOrder.find((s) => s !== this.active && s !== this.primary &&
            measuredValue(channels, s) !== null);
          if (alt) {
            switchEvent = { from: this.active, to: alt, reason: 'fallback_invalid', automatic: true };
            this.active = alt;
          }
        }
      }
    }

    return {
      value: measuredValue(channels, this.active),
      source: this.active,
      fallbackActive: this.active !== this.primary,
      switchEvent
    };
  }

  toState() {
    return {
      primary: this.primary,
      autoFallback: this.autoFallback,
      fallbackOrder: this.fallbackOrder,
      invalidSamplesBeforeFallback: this.invalidSamplesBeforeFallback,
      validSamplesBeforeReturn: this.validSamplesBeforeReturn,
      active: this.active
    };
  }

  static fromState(state) {
    const s = new CurrentSelector(state);
    if (SOURCES.includes(state.active)) s.active = state.active;
    return s;
  }
}

module.exports = { SOURCES, SOURCE_LABEL, buildChannels, measuredValue, CurrentSelector };
