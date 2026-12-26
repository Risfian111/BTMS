'use strict';

/**
 * Tahap 5 pipeline: evaluasi ambang dan state machine event.
 *
 * PEMBAGIAN PERAN YANG HARUS TERCERMIN DI UI
 *   Dashboard, Mega, ESP32  monitoring dan annunciation. Mendeteksi, TIDAK memutus.
 *   JK BMS                  proteksi fisik. Memutus MOSFET discharge.
 *
 * Dua keluaran status:
 *   overall  NORMAL | WARNING | ALARM | BMS_TRIP (tingkat, dipakai kartu dan Flutter)
 *   state    keadaan rinci: NORMAL, WARNING, ALARM, BMS_TRIP_CONFIRMED,
 *            BMS_TRIP_INFERRED, BMS_OFFLINE, SENSOR_FAULT, CAN_OFFLINE, UNKNOWN.
 *            MQTT_OFFLINE dan DATA_STALE berasal dari communication().
 *
 * Satu kejadian = satu event dari dibuka sampai ditutup. Jumlah trip dihitung
 * dari transisi, bukan dari jumlah sampel.
 *
 * Ambang tidak didebounce untuk suhu: pembacaan panas pertama langsung
 * menjadi alarm, dan ditandai "uncertain" bila sensornya diragukan. Data yang
 * hilang tidak pernah dianggap pulih.
 *
 * Trip JK BMS hanya disebut terkonfirmasi bila perangkat mengirim status
 * MOSFET atau penyebabnya. Selebihnya inferensi, dengan tiga syarat: discharge
 * stabil sebelumnya, kedua sensor arus turun bersamaan, dan permintaan beban
 * masih aktif menurut operator.
 */

const PARAMETERS = ['ov', 'uv', 'oc', 'ot'];

const PARAM_LABEL = {
  ov: 'OVERVOLTAGE',
  uv: 'UNDERVOLTAGE',
  oc: 'OVERCURRENT',
  ot: 'OVERTEMPERATURE'
};

const UNITS = { ov: 'V', uv: 'V', oc: 'A', ot: 'degC' };
const LEVEL_KEY = { ov: 'cellOverVoltage', uv: 'cellUnderVoltage', oc: 'overCurrent', ot: 'overTemperature' };

const REASON_TEXT = {
  NTC_MISSING_OR_DISCONNECTED: 'tidak ada pembacaan',
  NTC_INVALID: 'di luar rentang sah',
  NTC_SPIKE: 'lonjakan tidak wajar',
  NTC_OUTLIER: 'jauh dari sensor lain',
  NTC_FAULT_LATCHED: 'berulang kali tidak wajar',
  ADC_LOW_CHECK_SHORT: 'ADC di batas bawah, periksa hubung singkat',
  ADC_HIGH_CHECK_OPEN: 'ADC di batas atas, periksa kabel putus',
  ADC_RANGE: 'ADC di luar rentang',
  EXCLUDED_BY_CONFIG: 'dikecualikan operator'
};

const comma = (x, digits) => x.toFixed(digits).replace('.', ',');

class ProtectionEngine {
  constructor(config) {
    this.cfg = config;
    this.th = config.thresholds;
    this.debounce = config.protection.debounceSamples;
    this.clearDebounce = config.protection.clearDebounceSamples;
    this.warning = config.derived.warning;
    this.events = [];
    this.activeEvents = {};
    this.eventCounter = 0;
    this.expectedCurrent = null;   // kompatibilitas V1, bukan bukti trip
    this.now = Date.now();
    this._resetState();
    this.setLoadRequested(false);
  }

  _resetState() {
    this.counters = {};
    this.clearCounters = {};
    this.state = {};
    this.faultCounters = {};
    for (const p of PARAMETERS) {
      this.counters[p] = 0;
      this.clearCounters[p] = 0;
      this.state[p] = 'NORMAL';
    }
    this.tripState = 'NORMAL';
    this.tripCounter = 0;
    this.previousTime = null;
    this.restSince = null;
  }

  interruptTrip() {
    this.runStart = null;
    this.armed = false;
    this.tripCounter = 0;
    this.lastLoaded = null;
  }

  interrupt() {
    this.interruptTrip();
    this.previousTime = null;
    this.restSince = null;
    this.faultCounters = {};
    for (const p of PARAMETERS) this.counters[p] = this.clearCounters[p] = 0;
  }

  setLoadRequested(value) {
    this.loadRequested = value === true;
    this.interruptTrip();
  }

  setExpectedCurrent(amps) {
    this.expectedCurrent = amps;
  }

  // -- Event ---------------------------------------------------------------------

  _open(key, fields) {
    this.eventCounter++;
    const ev = {
      id: `EV_${String(this.eventCounter).padStart(4, '0')}`,
      tStart: new Date(this.now).toISOString(), tEnd: null,
      type: 'ALARM', category: 'LIMIT', severity: 'ALARM', source: 'server',
      parameter: key, target: 'pack', actual: null, unit: '', threshold: null,
      currentFlowing: this.currentFlowing ?? null, acknowledged: false, uncertain: false, note: null, endNote: null,
      ...fields
    };
    this.events.push(ev);
    this.activeEvents[key] = ev;
    this.opened.push(ev);
    return ev;
  }

  _close(key, endNote = null) {
    const ev = this.activeEvents[key];
    if (!ev) return;
    ev.tEnd = new Date(this.now).toISOString();
    ev.endNote = endNote;
    this.closed.push(ev);
    delete this.activeEvents[key];
  }

  /**
   * Gangguan dengan debounce buka dan tutup.
   * @param {boolean|null} active  null = tidak dapat dinilai, keadaan dipertahankan
   */
  _fault(key, active, fields = {}, { immediate = false } = {}) {
    const c = this.faultCounters[key] ??= { on: 0, off: 0 };
    if (active === null) { c.on = c.off = 0; return; }
    if (active) {
      c.off = 0;
      if (++c.on >= (immediate ? 1 : this.debounce) && !this.activeEvents[key]) this._open(key, { type: 'FAULT', ...fields });
    } else {
      c.on = 0;
      if (this.activeEvents[key] && ++c.off >= (immediate ? 1 : this.clearDebounce)) this._close(key);
    }
  }

  /** Menutup semua event aktif, mis. saat sesi baru dimulai atau server berhenti. */
  closeAll(endNote, now = Date.now()) {
    this.now = now;
    this.opened = [];
    this.closed = [];
    for (const key of Object.keys(this.activeEvents)) this._close(key, endNote);
    return this.closed;
  }

  // -- Ambang ----------------------------------------------------------------------

  /** Nilai terburuk beserta sel atau sensornya untuk tiap parameter. */
  _measure(d) {
    const currents = [d.pack.current, d.bms.current, d.current?.compensated, d.current?.raw].filter(Number.isFinite).map(Math.abs);
    const sensor = d.temp.alarmSensor ?? d.temp.maxSensor ?? null;
    return {
      ov: { actual: d.voltage.max, target: d.voltage.maxCell ? `sel${d.voltage.maxCell}` : null },
      uv: { actual: d.voltage.min, target: d.voltage.minCell ? `sel${d.voltage.minCell}` : null },
      oc: { actual: currents.length ? Math.max(...currents) : null, target: 'pack' },
      ot: { actual: d.temp.alarmMax ?? d.temp.max ?? null, target: sensor ? `sensor${sensor}` : null, uncertain: d.temp.alarmUncertain === true }
    };
  }

  /** Jarak ke ambang dalam persen agar operator dapat mengantisipasi. */
  _margin(param, actual) {
    if (actual === null) return null;
    const { cellOverVoltage: ov, cellUnderVoltage: uv } = this.th;
    if (param === 'uv') return Math.max(0, ((actual - uv) / (ov - uv)) * 100);
    const limit = this.th[LEVEL_KEY[param]];
    return Math.max(0, ((limit - actual) / limit) * 100);
  }

  /** Alarm hanya pulih bila data yang memicunya benar-benar dapat dinilai lagi. */
  _clearable(param, d) {
    if (param === 'ov' || param === 'uv') return d.cells.every((c) => c.voltageValid);
    if (param !== 'ot') return true;
    const index = Number(/\d+$/.exec(this.activeEvents.ot?.target ?? '')?.[0]);
    const cell = d.cells.find((c) => c.index === index);
    return cell ? cell.temperatureValid || cell.faultLatched === true : true;
  }

  _evaluateParameter(p, m, d) {
    const limit = this.th[LEVEL_KEY[p]];
    const hysteresis = this.cfg.alarms.levels[LEVEL_KEY[p]].hysteresis;
    const low = p === 'uv';
    const actual = m.actual ?? null;
    const exceeded = actual !== null && (low ? actual <= limit : actual >= limit);

    if (actual === null) {
      this.counters[p] = this.clearCounters[p] = 0;
      if (this.state[p] !== 'ALARM') this.state[p] = 'UNKNOWN';
    } else if (exceeded) {
      this.clearCounters[p] = 0;
      this.counters[p]++;
      if (this.counters[p] >= (p === 'ot' ? 1 : this.debounce) && this.state[p] !== 'ALARM') {
        this.state[p] = 'ALARM';
        this._open(p, {
          target: m.target, actual, unit: UNITS[p], threshold: limit, uncertain: m.uncertain === true,
          note: m.uncertain
            ? 'Pembacaan tidak wajar, tetapi melampaui batas suhu. Periksa suhu sel dan sensornya.'
            : `Terdeteksi ${this.counters[p]} sampel berturut-turut.`
        });
      }
    } else {
      this.counters[p] = 0;
      if (this.state[p] === 'ALARM') {
        const inside = low ? actual >= limit + hysteresis : actual <= limit - hysteresis;
        this.clearCounters[p] = inside && this._clearable(p, d) ? this.clearCounters[p] + 1 : 0;
        if (this.clearCounters[p] >= this.clearDebounce) {
          const index = Number(/\d+$/.exec(this.activeEvents[p]?.target ?? '')?.[0]);
          const latched = p === 'ot' && d.cells.find((c) => c.index === index)?.faultLatched === true;
          this.state[p] = 'NORMAL';
          this._close(p, latched ? `Sensor ${index} dinyatakan gangguan. Suhu sel ${index} tidak dapat dipastikan.` : null);
        }
      }
      if (this.state[p] !== 'ALARM') {
        this.state[p] = (low ? actual <= this.warning[p] : actual >= this.warning[p]) ? 'WARNING' : 'NORMAL';
      }
    }
    return {
      label: PARAM_LABEL[p],
      state: this.state[p],
      // false = kanal tidak valid atau tidak terkirim. UI tidak boleh menampilkannya sebagai NORMAL.
      hasData: actual !== null,
      actual, target: m.target, threshold: limit, warning: this.warning[p],
      uncertain: m.uncertain === true,
      marginPct: this._margin(p, actual),
      // Status yang dilaporkan firmware serial lama, untuk pembanding silang.
      arduinoFlag: typeof d.arduinoAlarms?.[p] === 'boolean' ? d.arduinoAlarms[p] : null
    };
  }

  /** Selisih tegangan sel hanya dinilai setelah istirahat; di bawah beban selisihnya didominasi resistansi. */
  _evaluateImbalance(d) {
    const level = this.cfg.alarms.levels.cellImbalance;
    const i = d.pack.current;
    if (!Number.isFinite(i) || Math.abs(i) > this.cfg.load.activeCurrentThresholdA) this.restSince = null;
    else this.restSince ??= this.now;
    const rested = this.restSince !== null && this.now - this.restSince >= level.restSeconds * 1000;
    const delta = d.voltage.delta;
    if (!rested || delta === null || !d.cells.every((c) => c.voltageValid)) return;
    const severity = delta >= level.alarm ? 'ALARM' : delta >= level.warning ? 'WARNING' : null;
    const active = this.activeEvents.cell_imbalance;
    if (active && (delta < level.warning - level.hysteresis || (severity && severity !== active.severity))) this._close('cell_imbalance');
    if (severity && !this.activeEvents.cell_imbalance) {
      this._open('cell_imbalance', {
        type: 'FAULT', category: 'CELL', severity, actual: delta, unit: 'V',
        threshold: severity === 'ALARM' ? level.alarm : level.warning,
        target: `sel${d.voltage.minCell}`,
        note: `Selisih ${comma(delta * 1000, 0)} mV saat istirahat. Sel ${d.voltage.minCell} terendah, sel ${d.voltage.maxCell} tertinggi.`
      });
    }
  }

  _evaluateSensors(d) {
    const can = d.canConnected !== false;
    const sensor = (key, active, target, note, immediate) =>
      this._fault(key, can ? active : null, { category: 'SENSOR', severity: 'WARNING', target, note }, { immediate });

    this._fault('can_offline', d.canConnected === false,
      { category: 'COMMUNICATION', severity: 'WARNING', target: 'can', note: 'CAN antara Mega dan ESP32-S3 terputus. Seluruh kanal tidak tersedia.' }, { immediate: true });
    const bmsOffline = can && !d.bms.online && d.flags?.bmsCurrentValid === false && d.flags?.alarmValid === false;
    this._fault('bms_offline', can ? bmsOffline : null,
      { category: 'COMMUNICATION', severity: 'WARNING', target: 'bms', note: 'Data JK BMS tidak tersedia. Periksa RS485 dan daya BMS.' });

    const inaOk = d.pack.inaPackValid ?? (d.pack.voltage !== null && d.pack.current !== null);
    sensor('ina_pack', !inaOk, 'ina226', 'Tegangan atau arus INA226 tidak valid.');
    const missing = d.cells.filter((c) => !c.voltageValid).map((c) => `VT0${c.index}`);
    sensor('cell_voltage', bmsOffline ? null : missing.length > 0, missing.join(' '), `Tegangan ${missing.join(', ')} tidak valid.`);
    for (const c of d.cells) {
      const fault = c.temperatureStatus === undefined ? c.temperatureValid === false : c.temperatureStatus === 'SENSOR_FAULT';
      const reasons = (c.temperatureReasons || []).map((r) => REASON_TEXT[r]).filter(Boolean);
      sensor(`ntc${c.index}`, fault ? true : c.temperatureValid ? false : null, `TT0${c.index}`,
        `TT0${c.index}: ${reasons.join(', ') || 'tidak valid'}. Suhu sel ${c.index} tidak terpantau.`, c.faultLatched === true);
    }

    const i = d.current;
    if (i && i.polarityMismatch !== undefined) {
      const min = this.cfg.current.comparisonMinCurrentA;
      const judged = [i.compensated ?? i.raw, i.bms].every((x) => Number.isFinite(x) && Math.abs(x) >= min);
      sensor('polarity_mismatch', i.polarityMismatch ? true : judged ? false : null, 'ina226',
        'Arah arus INA226 dan JK BMS berlawanan. Kanal INA226 tidak diintegrasikan. Periksa kabel sense shunt dan current.polarity di config/system.json.');
    }

    // Kode alarm JK dibaca apa adanya; perubahan kombinasi bit menjadi event baru.
    if (d.alarmValid) {
      const bits = d.alarmBits;
      if (this.activeEvents.bms_alarm && this.activeEvents.bms_alarm.actual !== bits) this._close('bms_alarm');
      if (bits && !this.activeEvents.bms_alarm) {
        this._open('bms_alarm', { category: 'BMS', source: 'jkbms', target: 'bms', actual: bits, unit: 'bit', note: this.describeAlarmBits(bits) });
      }
    }
    return { bmsOffline };
  }

  describeAlarmBits(bits) {
    const names = this.cfg.alarms.bmsAlarmBits || {};
    const list = [];
    for (let k = 0; k < 32; k++) if ((bits >>> k) & 1) list.push(names[k] || `bit ${k}`);
    return list.length ? `Alarm JK BMS: ${list.join(', ')}.` : 'Tidak ada alarm JK BMS.';
  }

  /** Riwayat singkat sebelum arus putus, dicatat sebagai bukti pada event trip. */
  _evidence() {
    const e = this.lastLoaded;
    if (!e) return '';
    const near = e.minCellV !== null && e.minCellV <= this.cfg.alarms.tripInference.nearCutoffCellV;
    return ` Sebelumnya ${comma(e.currentA, 1)} A selama ${Math.round(e.seconds)} s` +
      (e.minCellV === null ? '.' : `, sel terendah ${comma(e.minCellV, 3)} V${near ? ' (dekat batas bawah)' : ''}.`);
  }

  _evaluateTrip(d) {
    const rule = this.cfg.alarms.tripInference;
    const ina = d.current?.ina;
    const jk = d.current?.bms !== undefined ? d.current.bms : d.bms.current === null ? null : -d.bms.current;
    const hasCurrent = Number.isFinite(ina) && Number.isFinite(jk) && d.canConnected === true && d.bms.online;
    const inferenceActive = this.cfg.protection.tripInferenceEnabled && rule.enabled && this.loadRequested;
    const confirmed = d.bms.tripConfirmed === true && d.bms.online && d.canConnected === true;
    let tripped = false;
    let source = null;
    if (confirmed) {
      tripped = true;
      source = 'jkbms';
    } else if (!inferenceActive || !hasCurrent) {
      this.interruptTrip();
    } else if (ina >= rule.activeCurrentA && jk >= rule.activeCurrentA) {
      this.runStart ??= this.now;
      const seconds = (this.now - this.runStart) / 1000;
      this.armed = seconds >= rule.minActiveSeconds;
      this.tripCounter = 0;
      this.lastLoaded = { currentA: ina, seconds, minCellV: d.voltage.min };
    } else if (this.armed && Math.abs(ina) <= rule.dropCurrentA && Math.abs(jk) <= rule.dropCurrentA) {
      if (++this.tripCounter >= this.debounce) {
        tripped = true;
        source = 'inferred';
      }
    } else if (!this.armed || ina > rule.dropCurrentA && jk > rule.dropCurrentA) {
      // Penurunan yang belum serempak pada kedua sensor tidak menghapus riwayat beban.
      this.runStart = null;
      this.armed = false;
      this.tripCounter = 0;
    }

    if (tripped && this.tripState !== 'BMS_TRIP') {
      this.tripState = 'BMS_TRIP';
      this._open('trip', {
        type: 'BMS_TRIP', category: 'BMS', source, actual: d.pack.current, unit: 'A',
        threshold: this.cfg.protection.tripCurrentDeadband, currentFlowing: false,
        note: (source === 'inferred'
          ? 'Kedua sensor arus turun bersamaan sementara permintaan beban masih aktif. Belum dikonfirmasi JK BMS.'
          : 'Status pemutusan dikirim oleh JK BMS.') + this._evidence()
      });
    } else if (!tripped && this.tripState === 'BMS_TRIP') {
      this.tripState = 'NORMAL';
      this._close('trip');
    }
    return { tripped, source, confirmed, detection: confirmed ? 'jkbms' : inferenceActive ? 'inferred' : 'unavailable' };
  }

  evaluate(d) {
    this.now = d.tServerMs ?? Date.now();
    this.opened = [];
    this.closed = [];
    if (this.previousTime !== null && (this.now - this.previousTime > this.cfg.integration.maxGapMs ||
        this.now < this.previousTime)) this.interrupt();
    this.previousTime = this.now;
    const flow = d.pack.current ?? d.current?.magnitude ?? null;
    this.currentFlowing = flow === null ? null : Math.abs(flow) >= this.cfg.protection.tripCurrentDeadband;

    const measures = this._measure(d);
    const parameters = {};
    const margins = {};
    for (const p of PARAMETERS) {
      parameters[p] = this._evaluateParameter(p, measures[p], d);
      margins[p] = parameters[p].marginPct;
    }
    const trip = this._evaluateTrip(d);
    const { bmsOffline } = this._evaluateSensors(d);
    this._evaluateImbalance(d);

    // -- Status keseluruhan --------------------------------------------------------
    const any = (s) => PARAMETERS.some((p) => this.state[p] === s);
    const active = Object.values(this.activeEvents);
    const alarm = any('ALARM') || Boolean(this.activeEvents.bms_alarm);
    const unusable = d.canConnected === false || !d.pack.valid || d.cells.some((c) => !c.voltageValid || !c.temperatureValid);
    const fault = unusable || active.some((e) => e.category === 'SENSOR');
    const overall = this.tripState === 'BMS_TRIP' ? 'BMS_TRIP' : alarm ? 'ALARM'
      : fault || bmsOffline || active.some((e) => e.type === 'FAULT') || any('WARNING') ? 'WARNING' : 'NORMAL';
    const unknown = !d.bms.online || !d.alarmValid || d.canConnected == null || any('UNKNOWN');
    const state = trip.tripped ? (trip.confirmed ? 'BMS_TRIP_CONFIRMED' : 'BMS_TRIP_INFERRED')
      : alarm ? 'ALARM' : d.canConnected === false ? 'CAN_OFFLINE' : bmsOffline ? 'BMS_OFFLINE'
        : fault ? 'SENSOR_FAULT' : overall === 'WARNING' ? 'WARNING' : unknown ? 'UNKNOWN' : 'NORMAL';

    return {
      state, overall,
      currentFlowing: this.currentFlowing === true,
      parameters, margins,
      bmsTripped: trip.tripped, tripSource: trip.source, tripDetection: trip.detection,
      newEvents: this.opened, closedEvents: this.closed,
      activeCount: active.length,
      active: active.map(({ id, tStart, type, category, severity, parameter, target, actual, unit, threshold, acknowledged, uncertain, note }) =>
        ({ id, tStart, type, category, severity, parameter, target, actual, unit, threshold, acknowledged, uncertain, note }))
    };
  }

  /** Dipanggil berkala, juga saat tidak ada sampel yang masuk. */
  communication(link, now = Date.now()) {
    this.now = now;
    this.opened = [];
    this.closed = [];
    this.currentFlowing = null;
    const offline = link.transport === 'mqtt' && link.connected === false;
    const state = offline ? 'MQTT_OFFLINE' : link.stale ? 'DATA_STALE' : null;
    const details = {
      MQTT_OFFLINE: 'Koneksi ke broker MQTT terputus.',
      DATA_STALE: 'Tidak ada sampel baru dari perangkat. Nilai di layar adalah nilai terakhir.'
    };
    for (const [name, note] of Object.entries(details)) {
      this._fault(name, state === name, { category: 'COMMUNICATION', severity: 'WARNING', target: 'link', note }, { immediate: true });
    }
    return { state, newEvents: this.opened, closedEvents: this.closed };
  }

  getEvents() {
    return this.events.map((e) => ({ ...e }));
  }

  acknowledge(id) {
    const ev = this.events.find((e) => e.id === id);
    if (ev) ev.acknowledged = true;
    return Boolean(ev);
  }

  /**
   * Sesi baru memulai daftar event dari kosong. Event yang masih aktif ditutup
   * dan dikembalikan agar tersimpan; gangguan yang masih ada akan dibuka lagi
   * sebagai event sesi tersebut.
   */
  resetSession(now = Date.now()) {
    const closed = this.closeAll('Ditutup karena sesi baru dimulai.', now);
    this.setLoadRequested(false);
    this.events = [];
    this.activeEvents = {};
    this.eventCounter = 0;
    this._resetState();
    return closed;
  }
}

module.exports = { ProtectionEngine, PARAMETERS, PARAM_LABEL };
