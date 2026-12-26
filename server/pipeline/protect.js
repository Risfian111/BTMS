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
    this.setLoadRequested(false);
    this.expectedCurrent = null;   // kompatibilitas V1, tidak dipakai sebagai bukti trip
  }

  interruptTrip() {
    this.runStart = null;
    this.armed = false;
    this.tripCounter = 0;
  }

  interrupt() {
    this.interruptTrip();
    this.previousTime = null;
    for (const p of PARAMETERS) this.counters[p] = this.clearCounters[p] = 0;
  }

  setLoadRequested(value) {
    this.loadRequested = value === true;
    this.interruptTrip();
  }

  setExpectedCurrent(amps) {
    this.expectedCurrent = amps;
  }

  _newEvent(type, source, parameter, target, actual, threshold, currentFlowing, note) {
    this.eventCounter++;
    const ev = {
      id: `EV_${String(this.eventCounter).padStart(4, '0')}`,
      tStart: new Date(this.now).toISOString(),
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
    const currents = [d.pack.current,d.bms.current,d.current?.compensated].filter(Number.isFinite);
    const sensor = d.temp.alarmSensor ?? d.temp.maxSensor;
    return {
      ov: { actual: d.voltage.max, target: d.voltage.maxCell ? `sel${d.voltage.maxCell}` : null,
            limit: this.th.cellOverVoltage, exceeded: (v) => v >= this.th.cellOverVoltage },
      uv: { actual: d.voltage.min, target: d.voltage.minCell ? `sel${d.voltage.minCell}` : null,
            limit: this.th.cellUnderVoltage, exceeded: (v) => v <= this.th.cellUnderVoltage },
      oc: { actual: currents.length ? Math.max(...currents.map(Math.abs)) : null, target: 'pack',
            limit: this.th.overCurrent, exceeded: (v) => v >= this.th.overCurrent },
      ot: { actual: d.temp.alarmMax ?? d.temp.max, target: sensor ? `sensor${sensor}` : null,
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
    this.now = d.tServerMs ?? Date.now();
    if (this.previousTime !== null && (this.now - this.previousTime > this.cfg.integration.maxGapMs ||
        this.now <= this.previousTime || d.flags?.seqGap > 0)) this.interrupt();
    this.previousTime = this.now;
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
        if (this.counters[p] >= (p === 'ot' ? 1 : this.debounce) && this.state[p] !== 'ALARM') {
          this.state[p] = 'ALARM';
          const ev = this._newEvent(
            'ALARM', 'server', p, m.target, actual, m.limit, currentFlowing,
            `terdeteksi ${this.counters[p]} sampel berturut-turut`
          );
          this.activeEvents[p] = ev;
          newEvents.push(ev);
        }
      } else {
        this.counters[p] = 0;
        if (this.state[p] === 'ALARM') {
          const complete = p === 'ot' ? d.validMask?.temp === 63 :
            (p === 'ov' || p === 'uv') ? d.cells.every(c=>c.voltageValid) : d.pack.current != null;
          this.clearCounters[p] = complete ? this.clearCounters[p]+1 : 0;
          if (this.clearCounters[p] >= this.clearDebounce) {
            this.state[p] = 'NORMAL';
            const ev = this.activeEvents[p];
            if (ev) {
              ev.tEnd = new Date(this.now).toISOString();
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
    const rule = this.cfg.alarms.tripInference;
    const ina = d.current?.ina;
    const hasCurrent = Number.isFinite(ina) && d.canConnected === true && d.bms.online &&
      Number.isFinite(d.bms.current);
    const inferenceActive = this.cfg.protection.tripInferenceEnabled && rule.enabled && this.loadRequested;
    const confirmed = d.bms.tripConfirmed === true && d.bms.online && d.canConnected === true;
    if (confirmed) {
      bmsTripped = true;
      tripSource = 'jkbms';
      this.interruptTrip();
    } else if (!inferenceActive || !hasCurrent) {
      this.interruptTrip();
    } else if (ina >= rule.activeCurrentA && -d.bms.current >= rule.activeCurrentA) {
      this.runStart ??= this.now;
      this.armed = this.now-this.runStart >= rule.minActiveSeconds*1000;
      this.tripCounter = 0;
    } else if (this.armed && Math.abs(ina) <= rule.dropCurrentA &&
        Math.abs(d.bms.current) <= rule.dropCurrentA) {
      if (++this.tripCounter >= this.debounce) {
        bmsTripped = true;
        tripSource = 'inferred';
      }
    } else {
      this.interruptTrip();
    }
    const tripDetection = confirmed ? 'jkbms' : inferenceActive ? 'inferred' : 'unavailable';
    if (bmsTripped && this.tripState !== 'BMS_TRIP') {
      this.tripState = 'BMS_TRIP';
      const ev = this._newEvent(
        'BMS_TRIP', tripSource, 'trip', 'pack',
        d.pack.current, this.cfg.protection.tripCurrentDeadband, false,
        tripSource === 'inferred'
          ? 'Dua arus turun setelah discharge stabil dan permintaan beban masih aktif. Belum dikonfirmasi JK.'
          : 'dibaca langsung dari JK BMS via RS-485'
      );
      this.activeEvents.trip = ev;
      newEvents.push(ev);
    } else if (!bmsTripped && this.tripState === 'BMS_TRIP') {
      this.tripState = 'NORMAL';
      const ev = this.activeEvents.trip;
      if (ev) { ev.tEnd = new Date(this.now).toISOString(); closedEvents.push(ev); delete this.activeEvents.trip; }
    }

    const fault = d.canConnected === false || !d.pack.valid || d.validMask?.temp !== 63 ||
      d.cells.some(c => !c.voltageValid);
    const alarmBits = d.alarmValid && d.alarmBits !== 0;
    const bmsOffline = !d.bms.online && d.flags?.bmsCurrentValid === false && d.flags?.alarmValid === false;
    const track = (key, active, actual, note) => {
      if (active && !this.activeEvents[key]) {
        const ev = this._newEvent('ALARM', 'server', key, 'pack', actual, null, currentFlowing, note);
        ev.unit = '';
        this.activeEvents[key] = ev;
        newEvents.push(ev);
      } else if (active === false && this.activeEvents[key]) {
        const ev = this.activeEvents[key];
        ev.tEnd = new Date(this.now).toISOString();
        closedEvents.push(ev);
        delete this.activeEvents[key];
      }
    };
    track('sensor_fault', fault, null, 'Periksa kualitas sensor dan komunikasi.');
    track('bms_alarm', d.alarmValid ? alarmBits : null, d.alarmBits, 'Bit alarm JK aktif. Verifikasi penyebab pada BMS.');
    track('bms_offline', bmsOffline, null, 'Data JK BMS tidak tersedia.');

    // -- Status keseluruhan ---------------------------------------------------
    let overall = 'NORMAL';
    if (this.tripState === 'BMS_TRIP') overall = 'BMS_TRIP';
    else if (this.activeEvents.bms_alarm || PARAMETERS.some((p) => this.state[p] === 'ALARM')) overall = 'ALARM';
    else if (fault || bmsOffline || PARAMETERS.some((p) => this.state[p] === 'WARNING')) overall = 'WARNING';

    const state = bmsTripped ? (confirmed ? 'BMS_TRIP_CONFIRMED' : 'BMS_TRIP_INFERRED') :
      d.canConnected === false ? 'CAN_OFFLINE' : bmsOffline ? 'BMS_OFFLINE' :
      overall === 'ALARM' ? 'ALARM' : fault ? 'SENSOR_FAULT' :
      overall === 'NORMAL' && (!d.bms.online || !d.alarmValid || d.canConnected == null) ? 'UNKNOWN' : overall;
    return {
      state, overall,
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

  communication(link, now = Date.now()) {
    const state = link.stale ? 'DATA_STALE' :
      link.transport === 'mqtt' && link.connected === false ? 'MQTT_OFFLINE' : null;
    const newEvents = [], closedEvents = [];
    this.now = now;
    for (const name of ['DATA_STALE','MQTT_OFFLINE']) {
      const ev = this.activeEvents[name];
      if (state === name && !ev) {
        const alert = this._newEvent('ALARM','server',name,'link',null,null,null,
          'Komunikasi terganggu. Periksa perangkat dan jaringan.');
        alert.unit = '';
        newEvents.push(alert);
        this.activeEvents[name] = alert;
      } else if (ev && state !== name) {
        ev.tEnd = new Date(now).toISOString();
        closedEvents.push(ev);
        delete this.activeEvents[name];
      }
    }
    return { state, newEvents, closedEvents };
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
    this.setLoadRequested(false);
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
