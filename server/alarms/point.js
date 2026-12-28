'use strict';

/**
 * Titik alarm ber-debounce: satu kondisi untuk satu target pada satu level
 * (mis. "cell_uv / WARNING / cell6"). Mengikuti pola ISA-18.2 HI/HIHI:
 * WARNING dan ALARM adalah dua titik terpisah dengan ambang, histeresis,
 * dan siklus event masing-masing.
 *
 * Aturan:
 *   - naik setelah `raiseSamples` observasi berturut-turut dengan on = true;
 *   - turun setelah `clearSamples` observasi berturut-turut dengan off = true
 *     (off memakai ambang − histeresis ke arah aman, sehingga nilai yang
 *     berada di pita histeresis tidak menurunkan maupun menaikkan);
 *   - observasi tidak diketahui (known = false, mis. nilai null, sensor
 *     diragukan, data basi) TIDAK PERNAH dianggap pulih: kedua penghitung
 *     diulang dan status ditahan.
 */
class DebouncedPoint {
  constructor() {
    this.active = false;
    this.raiseCount = 0;
    this.clearCount = 0;
    this.invalidCount = 0;   // observasi berturut-turut yang dibatalkan (sensor diragukan/dikecualikan)
    this.eventId = null;     // event kejadian yang sedang berjalan
    this.lastEventId = null; // event kejadian sebelumnya (untuk penautan)
    this.peak = null;        // nilai terburuk selama kejadian berjalan
    this.lastValue = null;   // nilai valid terakhir
  }

  /**
   * @param {{known:boolean, on:boolean, off:boolean}} obs
   * @param {number} raiseSamples
   * @param {number} clearSamples
   * @returns {'raise'|'clear'|null}
   */
  update(obs, raiseSamples, clearSamples) {
    if (!obs || obs.known !== true) {
      this.raiseCount = 0;
      this.clearCount = 0;
      return null;
    }
    this.invalidCount = 0;
    if (!this.active) {
      this.clearCount = 0;
      if (obs.on === true) {
        this.raiseCount++;
        if (this.raiseCount >= raiseSamples) {
          this.active = true;
          this.raiseCount = 0;
          return 'raise';
        }
      } else {
        this.raiseCount = 0;
      }
      return null;
    }
    this.raiseCount = 0;
    if (obs.off === true) {
      this.clearCount++;
      if (this.clearCount >= clearSamples) {
        this.active = false;
        this.clearCount = 0;
        return 'clear';
      }
    } else {
      this.clearCount = 0;
    }
    return null;
  }

  /**
   * Observasi yang dibatalkan karena sensornya diragukan/dikecualikan.
   * Kejadian aktif baru ditutup setelah `clearSamples` observasi berturut-
   * turut (lonjakan satu sampel tidak menutup alarm yang nyata).
   * @returns {'invalidate'|null}
   */
  invalidate(clearSamples) {
    this.raiseCount = 0;
    this.clearCount = 0;
    if (!this.active) {
      this.invalidCount = 0;
      return null;
    }
    this.invalidCount++;
    if (this.invalidCount >= clearSamples) {
      this.active = false;
      this.invalidCount = 0;
      return 'invalidate';
    }
    return null;
  }

  /** Paksa non-aktif (batas sesi). */
  forceInactive() {
    this.active = false;
    this.raiseCount = 0;
    this.clearCount = 0;
    this.invalidCount = 0;
  }

  /** Celah data: rangkaian "pulih" tidak boleh menyeberangi celah. */
  breakClearStreak() {
    this.clearCount = 0;
    this.invalidCount = 0;
  }

  trackValue(value, direction) {
    if (!Number.isFinite(value)) return;
    this.lastValue = value;
    if (!this.active) return;
    if (this.peak === null) this.peak = value;
    else if (direction === 'low' ? value < this.peak : value > this.peak) this.peak = value;
  }

  toState() {
    return {
      active: this.active,
      raiseCount: this.raiseCount,
      clearCount: this.clearCount,
      invalidCount: this.invalidCount,
      eventId: this.eventId,
      lastEventId: this.lastEventId,
      peak: this.peak,
      lastValue: this.lastValue
    };
  }

  static fromState(s) {
    const p = new DebouncedPoint();
    if (!s || typeof s !== 'object') return p;
    p.active = s.active === true;
    p.raiseCount = Number.isInteger(s.raiseCount) && s.raiseCount >= 0 ? s.raiseCount : 0;
    p.clearCount = Number.isInteger(s.clearCount) && s.clearCount >= 0 ? s.clearCount : 0;
    p.invalidCount = Number.isInteger(s.invalidCount) && s.invalidCount >= 0 ? s.invalidCount : 0;
    p.eventId = typeof s.eventId === 'string' ? s.eventId : null;
    p.lastEventId = typeof s.lastEventId === 'string' ? s.lastEventId : null;
    p.peak = Number.isFinite(s.peak) ? s.peak : null;
    p.lastValue = Number.isFinite(s.lastValue) ? s.lastValue : null;
    return p;
  }
}

/**
 * Uji ambang dengan histeresis.
 * direction 'high': on = v ≥ th, off = v < th − hyst
 * direction 'low' : on = v ≤ th, off = v > th + hyst
 */
function thresholdTest(value, threshold, hysteresis, direction) {
  if (!Number.isFinite(value) || !Number.isFinite(threshold)) return { known: false, on: false, off: false };
  const h = Number.isFinite(hysteresis) && hysteresis > 0 ? hysteresis : 0;
  if (direction === 'low') {
    return { known: true, on: value <= threshold, off: value > threshold + h };
  }
  return { known: true, on: value >= threshold, off: value < threshold - h };
}

module.exports = { DebouncedPoint, thresholdTest };
