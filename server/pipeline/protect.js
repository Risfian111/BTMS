'use strict';

/**
 * Tahap 5 pipeline: evaluasi ambang dan state machine event.
 *
 * PEMBAGIAN PERAN YANG HARUS TERCERMIN DI UI
 *   Arduino  = monitoring & annunciation. Mendeteksi, TIDAK memutus.
 *   JK BMS   = protection. Memutus MOSFET discharge.
 *
 * Empat tingkat status:
 *   NORMAL    semua parameter di dalam batas
 *   WARNING   sudah mencapai warningRatio dari ambang
 *   ALARM     ambang terlampaui, ARUS MASIH MENGALIR (Arduino hanya bicara)
 *   BMS_TRIP  JK BMS memutus, arus berhenti
 *
 * Debounce tiga sampel mencegah satu paket menyimpang memunculkan event
 * palsu yang mengotori log sepanjang pengujian 150 menit.
 *
 * Sumber BMS_TRIP ada dua dan dibedakan secara eksplisit:
 *   source 'jkbms'    dibaca langsung lewat RS-485
 *   source 'inferred' disimpulkan dari arus jatuh ke nol saat beban diset
 * Menandai inferensi sebagai inferensi, bukan sebagai pembacaan langsung,
 * adalah bentuk kejujuran data yang harus dipertahankan di laporan.
 */

const PARAMETERS = ['ov', 'uv', 'oc', 'ot'];

const PARAM_LABEL = {
  ov: 'OVERVOLTAGE',
  uv: 'UNDERVOLTAGE',
  oc: 'OVERCURRENT',
  ot: 'OVERTEMPERATURE'
};

class ProtectionEngine {
  constructor(config) {
    this.cfg = config;
    this.th = config.thresholds;
    this.debounce = config.protection.debounceSamples;
    this.clearDebounce = config.protection.clearDebounceSamples;

    this.counters = {};
    this.clearCounters = {};
    this.state = {};
    for (const p of PARAMETERS) {
      this.counters[p] = 0;
      this.clearCounters[p] = 0;
      this.state[p] = 'NORMAL';
    }

    this.tripState = 'NORMAL';
    this.tripCounter = 0;
    this.tripSource = null;

    this.events = [];
    this.activeEvents = {};
    this.eventCounter = 0;
    this.expectedCurrent = null;   // arus setpoint sesi, untuk inferensi trip
  }

  setExpectedCurrent(amps) {
    this.expectedCurrent = amps;
  }

  _newEvent(type, source, parameter, target, actual, threshold, currentFlowing, note) {
    this.eventCounter++;
    const ev = {
      id: `EV_${String(this.eventCounter).padStart(4, '0')}`,
      tStart: new Date().toISOString(),
      tEnd: null,
      type,
      source,
      parameter,
      target,
      actual,
      // Event trip mencatat arus pack saat trip, jadi satuannya A.
      unit: parameter === 'oc' || parameter === 'trip' ? 'A' : parameter === 'ot' ? 'degC' : 'V',
      threshold,
      currentFlowing,
      acknowledged: false,
      note: note || null
    };
    this.events.push(ev);
    return ev;
  }

  /** Mengembalikan nilai terburuk beserta selnya untuk tiap parameter. */
  _measure(d) {
    return {
      ov: { actual: d.voltage.max, target: d.voltage.maxCell ? `sel${d.voltage.maxCell}` : null,
            limit: this.th.cellOverVoltage, exceeded: (v) => v >= this.th.cellOverVoltage },
      uv: { actual: d.voltage.min, target: d.voltage.minCell ? `sel${d.voltage.minCell}` : null,
            limit: this.th.cellUnderVoltage, exceeded: (v) => v <= this.th.cellUnderVoltage },
      oc: { actual: d.pack.current === null ? null : Math.abs(d.pack.current), target: 'pack',
            limit: this.th.overCurrent, exceeded: (v) => v >= this.th.overCurrent },
      ot: { actual: d.temp.max, target: d.temp.maxSensor ? `sensor${d.temp.maxSensor}` : null,
            limit: this.th.overTemperature, exceeded: (v) => v >= this.th.overTemperature }
    };
  }

  /** Margin ke ambang dalam persen. Memungkinkan operator mengantisipasi. */
  _margin(param, actual) {
    if (actual === null) return null;
    if (param === 'uv') {
      const span = this.th.cellOverVoltage - this.th.cellUnderVoltage;
      return Math.max(0, ((actual - this.th.cellUnderVoltage) / span) * 100);
    }
    const limit = param === 'ov' ? this.th.cellOverVoltage
                : param === 'oc' ? this.th.overCurrent
                : this.th.overTemperature;
    return Math.max(0, ((limit - actual) / limit) * 100);
  }

  _isWarning(param, actual, m) {
    if (actual === null) return false;
    const ratio = this.cfg.thresholds.warningRatio;
    const band = 1 - ratio;

    // Tegangan sel memakai RENTANG KERJA (UV..OV), bukan rasio absolut.
    // Rasio absolut akan memicu WARNING pada 3.285 V untuk ambang OV 3.65 V,
    // padahal tegangan itu normal pada plateau LiFePO4.
    if (param === 'ov' || param === 'uv') {
      const span = this.th.cellOverVoltage - this.th.cellUnderVoltage;
      return param === 'ov'
        ? actual >= this.th.cellOverVoltage - span * band
        : actual <= this.th.cellUnderVoltage + span * band;
    }

    // Arus dan temperatur bertolak dari nol, sehingga rasio absolut sah.
    return actual >= m.limit * ratio;
  }

  evaluate(d) {
    const measures = this._measure(d);
    const currentFlowing =
      d.pack.current !== null &&
      Math.abs(d.pack.current) >= this.cfg.protection.tripCurrentDeadband;

    const newEvents = [];
    const closedEvents = [];
    const perParam = {};
    const margins = {};

    for (const p of PARAMETERS) {
      const m = measures[p];
      const actual = m.actual;
      margins[p] = this._margin(p, actual);

      const exceeded = actual !== null && m.exceeded(actual);

      if (actual === null) {
        // Tidak ada data valid: jangan dianggap pulih. ALARM yang sedang aktif
        // dipertahankan sampai ada sampel valid di bawah ambang; hitungan
        // debounce dimulai ulang karena urutan sampel valid terputus.
        this.counters[p] = 0;
        this.clearCounters[p] = 0;
        if (this.state[p] !== 'ALARM') this.state[p] = 'NORMAL';
      } else if (exceeded) {
        this.clearCounters[p] = 0;
        this.counters[p]++;
        if (this.counters[p] >= this.debounce && this.state[p] !== 'ALARM') {
          this.state[p] = 'ALARM';
          const ev = this._newEvent(
            'ALARM', 'arduino', p, m.target, actual, m.limit, currentFlowing,
            `terdeteksi ${this.debounce} sampel berturut-turut`
          );
          this.activeEvents[p] = ev;
          newEvents.push(ev);
        }
      } else {
        this.counters[p] = 0;
        if (this.state[p] === 'ALARM') {
          this.clearCounters[p]++;
          if (this.clearCounters[p] >= this.clearDebounce) {
            this.state[p] = 'NORMAL';
            const ev = this.activeEvents[p];
            if (ev) {
              ev.tEnd = new Date().toISOString();
              closedEvents.push(ev);
              delete this.activeEvents[p];
            }
          }
        } else {
          this.state[p] = this._isWarning(p, actual, m) ? 'WARNING' : 'NORMAL';
        }
      }

      perParam[p] = {
        label: PARAM_LABEL[p],
        state: this.state[p],
        // false = kanal tidak valid/tidak terkirim; UI tidak boleh
        // menampilkannya sebagai NORMAL.
        hasData: actual !== null,
        actual,
        target: m.target,
        threshold: m.limit,
        marginPct: margins[p],
        // Status yang dilaporkan firmware, untuk pembanding silang.
        arduinoFlag: typeof d.arduinoAlarms?.[p] === 'boolean'
          ? d.arduinoAlarms[p] : null
      };
    }

    // -- Deteksi trip JK BMS --------------------------------------------------
    let tripSource = null;
    let bmsTripped = false;
    const bmsStatusAvailable = Boolean(d.bms.online) && Number.isInteger(d.bms.statusBits);
    const inferenceActive = Boolean(this.cfg.protection.tripInferenceEnabled) &&
      this.expectedCurrent !== null && this.expectedCurrent > 0;
    const currentKnown = d.pack.current !== null;

    if (bmsStatusAvailable && d.bms.statusBits !== 0) {
      bmsTripped = true;
      tripSource = 'jkbms';
    } else if (inferenceActive && !currentKnown) {
      // Arus tidak terbaca (INA tidak valid / CAN terputus). Data hilang
      // bukan bukti arus nol: status trip dibiarkan seperti sebelumnya.
      bmsTripped = this.tripState === 'BMS_TRIP';
      tripSource = bmsTripped ? this.tripSource : null;
    } else if (inferenceActive && !currentFlowing) {
      this.tripCounter++;
      if (this.tripCounter >= this.debounce) { bmsTripped = true; tripSource = 'inferred'; }
    } else {
      this.tripCounter = 0;
    }
    if (bmsTripped) this.tripSource = tripSource;

    // Cara status trip diketahui pada sampel ini, untuk ditampilkan apa adanya.
    const tripDetection = bmsStatusAvailable ? 'jkbms'
      : inferenceActive ? 'inferred' : 'unavailable';

    if (bmsTripped && this.tripState !== 'BMS_TRIP') {
      this.tripState = 'BMS_TRIP';
      const ev = this._newEvent(
        'BMS_TRIP', tripSource, 'trip', 'pack',
        d.pack.current, this.cfg.protection.tripCurrentDeadband, false,
        tripSource === 'inferred'
          ? 'disimpulkan dari arus jatuh ke nol saat beban diset, bukan dibaca dari BMS'
          : 'dibaca langsung dari JK BMS via RS-485'
      );
      this.activeEvents.trip = ev;
      newEvents.push(ev);
    } else if (!bmsTripped && this.tripState === 'BMS_TRIP') {
      this.tripState = 'NORMAL';
      const ev = this.activeEvents.trip;
      if (ev) { ev.tEnd = new Date().toISOString(); closedEvents.push(ev); delete this.activeEvents.trip; }
    }

    // -- Status keseluruhan ---------------------------------------------------
    let overall = 'NORMAL';
    if (this.tripState === 'BMS_TRIP') overall = 'BMS_TRIP';
    else if (PARAMETERS.some((p) => this.state[p] === 'ALARM')) overall = 'ALARM';
    else if (PARAMETERS.some((p) => this.state[p] === 'WARNING')) overall = 'WARNING';

    return {
      overall,
      currentFlowing,
      parameters: perParam,
      margins,
      bmsTripped,
      tripSource,
      tripDetection,
      newEvents,
      closedEvents,
      activeCount: Object.keys(this.activeEvents).length
    };
  }

  getEvents() {
    return this.events.map((e) => ({ ...e }));
  }

  acknowledge(id) {
    const ev = this.events.find((e) => e.id === id);
    if (ev) ev.acknowledged = true;
    return Boolean(ev);
  }

  resetSession() {
    this.events = [];
    this.activeEvents = {};
    this.eventCounter = 0;
    for (const p of PARAMETERS) {
      this.counters[p] = 0;
      this.clearCounters[p] = 0;
      this.state[p] = 'NORMAL';
    }
    this.tripState = 'NORMAL';
    this.tripCounter = 0;
    this.tripSource = null;
  }
}

module.exports = { ProtectionEngine, PARAMETERS, PARAM_LABEL };
