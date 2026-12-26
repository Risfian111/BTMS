'use strict';

/**
 * Mesin alarm BTMS V2 (kontrak V2_DESIGN.md §4).
 *
 * PEMBAGIAN PERAN
 *   Dashboard (mesin ini) = monitoring & annunciation. Mendeteksi, TIDAK memutus.
 *   JK BMS               = proteksi fisik (MOSFET discharge/charge).
 *
 * Tingkatan: WARNING → ALARM → TRIP_SUSPECTED (inferensi) → TRIP_CONFIRMED
 * (bit proteksi JK BMS) → proteksi fisik JK BMS (di luar software).
 * Ditambah FAULT (sensor/komunikasi/database) dan INFO (marker, perpindahan
 * sumber arus, restart, reboot perangkat, celah data).
 *
 * Prinsip data jujur:
 *   - waktu event = waktu SAMPEL (processed.time.tMs), bukan jam dinding;
 *   - nilai null tidak pernah dianggap pulih (alarm aktif ditahan);
 *   - overcurrent dievaluasi PER KANAL TERUKUR (INA226, JK BMS), tanpa rata-rata;
 *   - arus teoritis tidak pernah dipakai untuk alarm maupun inferensi trip;
 *   - kanal suhu diragukan/dikecualikan tidak memicu overtemperature;
 *   - trip hasil inferensi selalu berlabel "diduga" (source 'inferred').
 */

const configLoader = require('../../config');
const { DebouncedPoint, thresholdTest } = require('./point');
const { observe, isNum } = require('./observe');
const { TripInference } = require('./trip');
const jkBits = require('./jk-bits');
const E = require('./events');
const F = require('./format');

const STATE_VERSION = 1;
const MAX_HISTORY = 500;
const DEFAULT_EVIDENCE_WINDOW_S = 5;

/** Parameter ambang: kunci config.alarms.levels → parameter event. */
const LEVEL_PARAMS = Object.freeze([
  Object.freeze({ key: 'cellOverVoltage', parameter: 'cell_ov' }),
  Object.freeze({ key: 'cellUnderVoltage', parameter: 'cell_uv' }),
  Object.freeze({ key: 'overCurrent', parameter: 'overcurrent' }),
  Object.freeze({ key: 'overTemperature', parameter: 'overtemperature' }),
  Object.freeze({ key: 'cellImbalance', parameter: 'cell_imbalance' })
]);
const LEVELS = Object.freeze(['WARNING', 'ALARM']);
const LEVEL_RANK = Object.freeze({ NORMAL: 0, WARNING: 1, ALARM: 2 });
const STATE_TEXT = Object.freeze({ NORMAL: 'Normal', WARNING: 'Peringatan', ALARM: 'Alarm' });

const KEY_TRIP_CONFIRMED = 'bms_trip:TRIP_CONFIRMED:pack';
const KEY_TRIP_SUSPECTED = 'bms_trip:TRIP_SUSPECTED:pack';

function posInt(x, fallback) {
  return Number.isInteger(x) && x >= 1 ? x : fallback;
}

function clone(x) {
  return x === undefined ? undefined : structuredClone(x);
}

function sanitizeSessionId(sid) {
  return typeof sid === 'string' && sid ? sid.replace(/[^A-Za-z0-9_]/g, '_') : null;
}

function normalizeMarker(state) {
  if (state === 'connected' || state === 'load_connected') return 'connected';
  if (state === 'disconnected' || state === 'load_disconnected') return 'disconnected';
  return null;
}

const INFO_DEFAULT_TARGET = Object.freeze({
  current_source_switch: 'system',
  load_marker: 'pack',
  server_restart: 'system',
  device_reboot: 'system',
  data_gap: 'link'
});

function defaultInfoMessage(parameter, data) {
  const d = data && typeof data === 'object' ? data : {};
  switch (parameter) {
    case 'current_source_switch':
      return `Sumber arus terpilih berpindah dari ${F.sourceLabel(d.from)} ke ${F.sourceLabel(d.to)}` +
        (d.reason ? ` (alasan: ${d.reason})` : '') + '.';
    case 'load_marker':
      return d.state === 'disconnected'
        ? `Operator menandai beban DILEPAS${d.by ? ` (${d.by})` : ''}.`
        : `Operator menandai beban TERSAMBUNG${d.by ? ` (${d.by})` : ''}.`;
    case 'server_restart':
      return 'Server dimulai ulang; durasi server mati dicatat sebagai data hilang.';
    case 'device_reboot':
      return 'Perangkat ESP32 terdeteksi reboot (uptime turun).';
    case 'data_gap': {
      const s = isNum(d.durationS) ? d.durationS : isNum(d.gapMs) ? d.gapMs / 1000 : null;
      return s !== null ? `Celah data ${F.fmt(s, 1)} s tanpa sampel.` : 'Celah data tanpa sampel.';
    }
    default:
      return parameter;
  }
}

class AlarmEngine {
  /**
   * @param {object} [opts]
   * @param {object} [opts.config] konfigurasi efektif (default config/index.js get())
   * @param {(sessionId:string|null)=>string} [opts.idGenerator] pembuat ID event (default
   *        penghitung lokal 'EV-<sid|NS>-000001'); core menyuntikkan penghitung database.
   * @param {()=>number} [opts.now] jam (ms) untuk waktu acknowledge & fallback; untuk uji.
   */
  constructor({ config, idGenerator, now } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    this._idGenerator = typeof idGenerator === 'function' ? idGenerator : null;
    this.idCounter = 0;
    this.sessionId = null;
    this.events = new Map();
    this.order = [];
    this.points = new Map();
    this.trip = new TripInference();
    this.loadMarker = { state: null, by: null, atMs: null, sampleMs: null, note: null };
    this.lastSampleMs = null;
    this.lastObs = null;
    this.lastCtx = null;
    this.lastStatus = null;
    this.setConfig(config || configLoader.get());
  }

  /** Terapkan konfigurasi (mis. setelah perubahan Pengaturan). Berlaku mulai sampel berikutnya. */
  setConfig(config) {
    if (!config || typeof config !== 'object') throw new TypeError('AlarmEngine: config wajib berupa objek');
    const a = config.alarms || {};
    const ti = a.tripInference || {};
    const plaus = (config.temperature && config.temperature.plausibility) || {};
    const flow = isNum(ti.dropCurrentA) ? ti.dropCurrentA
      : (config.protection && isNum(config.protection.tripCurrentDeadband) ? config.protection.tripCurrentDeadband : null);
    this.config = config;
    this.p = {
      raise: posInt(a.debounceSamples, 3),
      clear: posInt(a.clearDebounceSamples, 3),
      latch: a.latchAlarms === true,
      provisional: a.provisional === true,
      staleAfterMs: isNum(a.staleAfterMs) && a.staleAfterMs > 0 ? a.staleAfterMs : 5000,
      levels: a.levels && typeof a.levels === 'object' ? a.levels : {},
      flowThresholdA: flow,
      outlierDeltaC: isNum(plaus.outlierDeltaC) ? plaus.outlierDeltaC : null,
      trip: {
        enabled: ti.enabled === true &&
          isNum(ti.minActiveSeconds) && isNum(ti.activeCurrentA) && isNum(ti.dropCurrentA) && isNum(ti.nearCutoffCellV),
        minActiveMs: isNum(ti.minActiveSeconds) ? ti.minActiveSeconds * 1000 : null,
        activeCurrentA: isNum(ti.activeCurrentA) ? ti.activeCurrentA : null,
        dropCurrentA: isNum(ti.dropCurrentA) ? ti.dropCurrentA : null,
        nearCutoffCellV: isNum(ti.nearCutoffCellV) ? ti.nearCutoffCellV : null,
        windowMs: (isNum(ti.evidenceWindowS) && ti.evidenceWindowS > 0 ? ti.evidenceWindowS : DEFAULT_EVIDENCE_WINDOW_S) * 1000
      }
    };
  }

  // ---------------------------------------------------------------- utilitas

  _point(key) {
    let p = this.points.get(key);
    if (!p) {
      p = new DebouncedPoint();
      this.points.set(key, p);
    }
    return p;
  }

  _pointActive(key) {
    const p = this.points.get(key);
    return Boolean(p && p.active);
  }

  _begin() {
    return { created: new Set(), updated: new Set(), cleared: new Set() };
  }

  _end(tx) {
    const get = (id) => this.events.get(id);
    return {
      newEvents: [...tx.created].map(get).filter(Boolean).map(clone),
      updatedEvents: [...tx.updated].filter((id) => !tx.created.has(id)).map(get).filter(Boolean).map(clone),
      clearedEvents: [...tx.cleared].filter((id) => !tx.created.has(id)).map(get).filter(Boolean).map(clone)
    };
  }

  _nextId(sessionId) {
    if (this._idGenerator) {
      const id = this._idGenerator(sessionId ?? null);
      if (typeof id === 'string' && id && !this.events.has(id)) return { id, fallback: false };
    }
    const sid = sanitizeSessionId(sessionId) || 'NS';
    let id;
    do {
      this.idCounter++;
      id = `EV-${sid}-${String(this.idCounter).padStart(6, '0')}`;
    } while (this.events.has(id));
    return { id, fallback: Boolean(this._idGenerator) };
  }

  _store(e) {
    this.events.set(e.id, e);
    this.order.push(e.id);
    if (this.order.length > MAX_HISTORY * 1.2) this._trimHistory();
  }

  _trimHistory() {
    const closed = this.order.filter((id) => {
      const e = this.events.get(id);
      return e && !E.isOpen(e);
    });
    const drop = new Set(closed.slice(0, Math.max(0, closed.length - MAX_HISTORY)));
    for (const id of drop) this.events.delete(id);
    this.order = this.order.filter((id) => this.events.has(id));
  }

  _raise(spec, pt, tx) {
    const { id, fallback } = this._nextId(spec.sessionId);
    const data = { ...(spec.data || {}) };
    if (pt && pt.lastEventId) data.previousId = pt.lastEventId;
    if (fallback) data.idGeneratorFallback = true;
    const latched = this.p.latch && (spec.type === 'ALARM' || E.isTrip(spec.type));
    const e = E.createEvent({
      id,
      sessionId: spec.sessionId,
      type: spec.type,
      parameter: spec.parameter,
      target: spec.target,
      actual: spec.actual,
      threshold: spec.threshold,
      unit: spec.unit,
      message: spec.message,
      source: spec.source,
      tMs: spec.tMs,
      latched,
      data: Object.keys(data).length ? data : null
    });
    this._store(e);
    if (pt) {
      pt.eventId = id;
      pt.peak = isNum(spec.actual) ? spec.actual : null;
    }
    tx.created.add(id);
    return e;
  }

  _clearPointEvent(pt, tMs, reason, tx, extraData) {
    const id = pt.eventId;
    if (!id) return null;
    pt.lastEventId = id;
    pt.eventId = null;
    const peak = pt.peak;
    pt.peak = null;
    const e = this.events.get(id);
    if (!e) return null;
    const data = { ...(extraData || {}) };
    if (peak !== null) data.peak = peak;
    if (pt.lastValue !== null) data.lastValue = pt.lastValue;
    if (E.clearEvent(e, { tMs, reason, data })) {
      tx.updated.add(id);
      tx.cleared.add(id);
    }
    return e;
  }

  _normCtx(processed, ctx) {
    const c = ctx && typeof ctx === 'object' ? ctx : {};
    let sid;
    if (c.sessionId !== undefined) sid = c.sessionId;
    else if (processed && processed.sessionId !== undefined) sid = processed.sessionId;
    else sid = this.sessionId;
    sid = typeof sid === 'string' && sid ? sid : null;
    return {
      sessionId: sid,
      sessionActive: typeof c.sessionActive === 'boolean' ? c.sessionActive : sid !== null,
      linkStale: typeof c.linkStale === 'boolean' ? c.linkStale : undefined,
      mqttConnected: typeof c.mqttConnected === 'boolean' ? c.mqttConnected : undefined,
      loadMarker: normalizeMarker(c.loadMarker),
      dbOk: typeof c.dbOk === 'boolean' ? c.dbOk : undefined
    };
  }

  _activity(o) {
    const vals = [o.currents.ina, o.currents.bms].filter(isNum).map(Math.abs);
    return vals.length ? Math.max(...vals) : null;
  }

  _currentFlowing(o) {
    const a = this._activity(o);
    return a !== null && this.p.flowThresholdA !== null && a >= this.p.flowThresholdA;
  }

  // ---------------------------------------------------------------- FAULT

  _faultStep({ parameter, target, obs, raiseSamples, message, actual, threshold, unit, data, clearReason }, ctx, tMs, tx) {
    const pt = this._point(`${parameter}:FAULT:${target}`);
    const r = pt.update(obs, raiseSamples, this.p.clear);
    if (r === 'raise') {
      this._raise({
        type: 'FAULT',
        parameter,
        target,
        actual,
        threshold,
        unit: unit ?? null,
        message: typeof message === 'function' ? message() : message,
        source: 'system',
        sessionId: ctx.sessionId,
        tMs,
        data
      }, pt, tx);
    } else if (r === 'clear') {
      this._clearPointEvent(pt, tMs, clearReason || E.CLEAR_REASONS.recovered, tx);
    }
    return r;
  }

  _evalLinkFaults(c, tMs, tx) {
    const mqttKnown = c.linkStale !== undefined || c.mqttConnected !== undefined;
    const mqttOn = c.linkStale === true || c.mqttConnected === false;
    // Status link sudah ber-debounce waktu di modul link (staleAfterMs), jadi naik seketika.
    this._faultStep({
      parameter: 'mqtt',
      target: 'link',
      obs: { known: mqttKnown, on: mqttOn, off: !mqttOn },
      raiseSamples: 1,
      message: () => (c.mqttConnected === false
        ? 'Koneksi MQTT ke broker terputus; sampel selama terputus tidak diterima.'
        : `Data MQTT basi (tidak ada sampel baru > ${F.fmt(this.p.staleAfterMs / 1000, 1)} s).`),
      data: { linkStale: c.linkStale ?? null, mqttConnected: c.mqttConnected ?? null }
    }, c, tMs, tx);

    const dbKnown = c.dbOk === true || c.dbOk === false;
    this._faultStep({
      parameter: 'database',
      target: 'db',
      obs: { known: dbKnown, on: c.dbOk === false, off: c.dbOk === true },
      raiseSamples: this.p.raise,
      message: 'Penulisan database gagal; sampel/event mungkin tidak tersimpan.'
    }, c, tMs, tx);
  }

  _evalComms(c, o, tMs, tx) {
    const canKnown = o.comms.can === 'OK' || o.comms.can === 'DISCONNECTED';
    this._faultStep({
      parameter: 'can',
      target: 'link',
      obs: { known: canKnown, on: o.comms.can === 'DISCONNECTED', off: o.comms.can === 'OK' },
      raiseSamples: this.p.raise,
      message: 'CAN Mega ↔ ESP32 terputus: semua kanal (sel, arus, suhu) tidak tersedia.'
    }, c, tMs, tx);
    this._evalLinkFaults(c, tMs, tx);
  }

  _evalSensors(c, o, tMs, tx) {
    // Sensor hanya dinilai bila jalur komunikasi sehat; bila CAN/MQTT putus,
    // semua kanal null karena tautannya, bukan karena sensornya (status ditahan).
    const linkOk = o.comms.can !== 'DISCONNECTED' && c.linkStale !== true && c.mqttConnected !== false;
    const unknown = { known: false, on: false, off: false };

    const inaInvalid = o.currents.ina === null || o.comms.ina === 'INVALID';
    this._faultStep({
      parameter: 'sensor_fault',
      target: 'ina',
      obs: linkOk ? { known: true, on: inaInvalid, off: !inaInvalid } : unknown,
      raiseSamples: this.p.raise,
      message: `Arus INA226 tidak valid ≥ ${this.p.raise} sampel berturut-turut.`
    }, c, tMs, tx);

    const bmsNoData = o.comms.bms === 'NO_DATA';
    this._faultStep({
      parameter: 'bms_comm',
      target: 'bms',
      obs: linkOk && o.comms.bms !== null ? { known: true, on: bmsNoData, off: o.comms.bms === 'OK' } : unknown,
      raiseSamples: this.p.raise,
      message: 'Data JK BMS tidak diterima (RS-485 Mega ↔ JK BMS).'
    }, c, tMs, tx);

    const bmsCurrentMissing = o.currents.bms === null;
    this._faultStep({
      parameter: 'sensor_fault',
      target: 'bms',
      obs: linkOk && !bmsNoData ? { known: true, on: bmsCurrentMissing, off: !bmsCurrentMissing } : unknown,
      raiseSamples: this.p.raise,
      message: `Arus JK BMS tidak tersedia/tidak valid ≥ ${this.p.raise} sampel berturut-turut.`
    }, c, tMs, tx);

    const noTemp = o.thermal.usableCount === 0;
    this._faultStep({
      parameter: 'sensor_fault',
      target: 'pack',
      obs: linkOk ? { known: true, on: noTemp, off: !noTemp } : unknown,
      raiseSamples: this.p.raise,
      message: 'Semua kanal suhu tidak valid/dikecualikan: overtemperature tidak dapat dipantau.'
    }, c, tMs, tx);
  }

  _evalThermalSuspect(c, o, tMs, tx) {
    for (const ch of o.thermal.channels) {
      let obs;
      let clearReason = E.CLEAR_REASONS.recovered;
      if (ch.excluded) {
        obs = { known: true, on: false, off: true };
        clearReason = E.CLEAR_REASONS.channelExcluded;
      } else if (!ch.valid) {
        obs = { known: false, on: false, off: false };
      } else {
        const bad = ch.suspect || Boolean(ch.outlier);
        obs = { known: true, on: bad, off: !bad };
      }
      const pt = this._point(`temp_suspect:FAULT:${ch.target}`);
      const r = pt.update(obs, this.p.raise, this.p.clear);
      if (r === 'raise') {
        const viaOutlier = !ch.suspect && ch.outlier;
        const valueText = F.withUnit(ch.rawValue, 'degC', 1);
        const message = viaOutlier
          ? `Sensor suhu ${ch.target} diragukan: ${valueText} menyimpang ${ch.outlier.deviationC >= 0 ? '+' : ''}` +
            `${F.fmt(ch.outlier.deviationC, 1)} °C dari median kanal lain (${F.fmt(ch.outlier.medianOthersC, 1)} °C) ` +
            'saat beban tidak aktif; kanal tidak dipakai untuk overtemperature.'
          : `Sensor suhu ${ch.target} ditandai diragukan oleh pemeriksaan plausibilitas (nilai ${valueText}); ` +
            'kanal tidak dipakai untuk overtemperature.';
        this._raise({
          type: 'FAULT',
          parameter: 'temp_suspect',
          target: ch.target,
          actual: ch.rawValue,
          threshold: viaOutlier ? this.p.outlierDeltaC : null,
          unit: 'degC',
          message,
          source: 'system',
          sessionId: c.sessionId,
          tMs,
          data: viaOutlier
            ? { reason: 'rest_outlier', ...ch.outlier, loadState: o.loadState }
            : { reason: 'processor_suspect', loadState: o.loadState }
        }, pt, tx);
      } else if (r === 'clear') {
        this._clearPointEvent(pt, tMs, clearReason, tx);
      }
    }
  }

  // ---------------------------------------------------------------- ambang

  _targetsFor(parameter, o, lv) {
    switch (parameter) {
      case 'cell_ov':
      case 'cell_uv':
        return o.cells.map((x) => ({ target: x.target, value: x.value, known: x.value !== null }));
      case 'overcurrent':
        return ['ina', 'bms'].map((ch) => {
          const raw = o.currents[ch];
          return { target: ch, value: raw === null ? null : Math.abs(raw), raw, known: raw !== null };
        });
      case 'overtemperature':
        return o.thermal.channels.map((ch) => {
          if (ch.reason === 'excluded') {
            return { target: ch.target, value: null, known: false, invalidation: E.CLEAR_REASONS.channelExcluded };
          }
          if (ch.reason === 'suspect' || ch.reason === 'rest_outlier') {
            return { target: ch.target, value: null, known: false, invalidation: E.CLEAR_REASONS.sensorSuspect, why: ch.reason };
          }
          return { target: ch.target, value: ch.eligible ? ch.value : null, known: ch.eligible };
        });
      case 'cell_imbalance': {
        const evaluable = lv.evaluateAtRestOnly === true ? o.loadState === 'INACTIVE' : true;
        const value = o.imbalance.value;
        return [{
          target: 'pack',
          value,
          known: evaluable && value !== null,
          // Pemulihan hanya diakui bila keenam sel valid (ΔV parsial bisa terlalu kecil).
          allowOff: o.imbalance.allCellsValid,
          suspended: evaluable ? null : (o.loadState === 'ACTIVE' ? 'load_active' : 'load_unknown')
        }];
      }
      default:
        return [];
    }
  }

  _thresholdMessage(parameter, level, t, threshold, dir) {
    const info = F.PARAM_INFO[parameter];
    const word = level === 'WARNING' ? 'Peringatan' : 'Alarm';
    const cmp = dir === 'low' ? '≤' : '≥';
    const n = `${this.p.raise} sampel berturut-turut`;
    switch (parameter) {
      case 'overcurrent':
        return `${word} arus lebih pada ${F.targetLabel(t.target)}: |I| = ${F.withUnit(t.value, 'A', 2)} ` +
          `(terukur ${F.fmt(t.raw, 3)} A) ${cmp} ${F.withUnit(threshold, 'A', 1)} (${n}; per kanal, tanpa rata-rata).`;
      case 'cell_imbalance':
        return `${word} ketidakseimbangan sel: ΔV = ${F.fmt(t.value * 1000, 0)} mV ${cmp} ` +
          `${F.fmt(threshold * 1000, 0)} mV saat beban tidak aktif (${n}).`;
      default:
        return `${word} ${info.label.toLowerCase()} pada ${F.targetLabel(t.target)}: ` +
          `${F.withUnit(t.value, info.unit, info.digits)} ${cmp} ${F.withUnit(threshold, info.unit, info.digits)} (${n}).`;
    }
  }

  _evalThresholds(c, o, tMs, tx) {
    const currentFlowing = this._currentFlowing(o);
    for (const { key, parameter } of LEVEL_PARAMS) {
      const lv = this.p.levels[key];
      if (!lv || !isNum(lv.warning) || !isNum(lv.alarm)) continue;
      const dir = lv.direction === 'low' ? 'low' : 'high';
      const info = F.PARAM_INFO[parameter];
      for (const t of this._targetsFor(parameter, o, lv)) {
        for (const level of LEVELS) {
          const threshold = level === 'WARNING' ? lv.warning : lv.alarm;
          const pt = this._point(`${parameter}:${level}:${t.target}`);
          if (t.invalidation) {
            if (pt.invalidate(this.p.clear) === 'invalidate') {
              this._clearPointEvent(pt, tMs, t.invalidation, tx, { invalidatedBy: t.why || t.invalidation });
            }
            continue;
          }
          if (!t.known) {
            pt.update({ known: false }, this.p.raise, this.p.clear);
            continue;
          }
          const test = thresholdTest(t.value, threshold, lv.hysteresis, dir);
          if (t.allowOff === false) test.off = false;
          pt.trackValue(t.value, dir);
          const r = pt.update(test, this.p.raise, this.p.clear);
          if (r === 'raise') {
            const data = {
              level,
              direction: dir,
              hysteresis: isNum(lv.hysteresis) ? lv.hysteresis : 0,
              warningThreshold: lv.warning,
              alarmThreshold: lv.alarm,
              debounceSamples: this.p.raise,
              currentFlowing,
              loadState: o.loadState,
              provisional: this.p.provisional
            };
            if (parameter === 'overcurrent') data.signedCurrentA = t.raw;
            if (parameter === 'cell_imbalance') data.evaluatedAtRestOnly = lv.evaluateAtRestOnly === true;
            let warnEvent = null;
            if (level === 'ALARM') {
              const wpt = this.points.get(`${parameter}:WARNING:${t.target}`);
              warnEvent = wpt && wpt.active && wpt.eventId ? this.events.get(wpt.eventId) : null;
              if (warnEvent) data.escalatedFrom = warnEvent.id;
            }
            const e = this._raise({
              type: level,
              parameter,
              target: t.target,
              actual: t.value,
              threshold,
              unit: lv.unit || info.unit,
              message: this._thresholdMessage(parameter, level, t, threshold, dir),
              source: 'dashboard',
              sessionId: c.sessionId,
              tMs,
              data
            }, pt, tx);
            if (warnEvent && E.isOpen(warnEvent)) {
              E.mergeData(warnEvent, { escalatedTo: e.id });
              tx.updated.add(warnEvent.id);
            }
          } else if (r === 'clear') {
            this._clearPointEvent(pt, tMs, E.CLEAR_REASONS.recovered, tx);
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------- trip

  _evalTripConfirmed(c, o, tMs, tx) {
    const a = o.bmsAlarm;
    const pt = this._point(KEY_TRIP_CONFIRMED);
    const obs = a.valid
      ? { known: true, on: a.decoded.protectionActive, off: !a.decoded.protectionActive }
      : { known: false, on: false, off: false };
    // Bit JK adalah laporan digital BMS (sudah melewati delay proteksi BMS
    // sendiri dan CRC Modbus/CAN): dinaikkan pada sampel pertama.
    const r = pt.update(obs, 1, this.p.clear);
    if (r === 'raise') {
      const d = a.decoded;
      const spt = this.points.get(KEY_TRIP_SUSPECTED);
      const suspectedEvent = spt && spt.active && spt.eventId ? this.events.get(spt.eventId) : null;
      const e = this._raise({
        type: 'TRIP_CONFIRMED',
        parameter: 'bms_trip',
        target: 'pack',
        actual: d.raw,
        threshold: null,
        unit: 'bitmask',
        message: `Trip JK BMS terkonfirmasi oleh word alarm ${d.hex}: ${jkBits.describe(d)}. ${jkBits.MAP_NOTE}`,
        source: 'bms',
        sessionId: c.sessionId,
        tMs,
        data: {
          alarmBits: d.raw,
          alarmHex: d.hex,
          protectionBits: d.protection.map((b) => ({ bit: b.bit, code: b.code, name: b.name })),
          otherBits: d.otherBits,
          mapValidated: jkBits.MAP_VALIDATED,
          currentA: { ina: o.currents.ina, bms: o.currents.bms },
          cellMinV: o.cellMin,
          cellMinTarget: o.cellMinTarget,
          currentFlowing: this._currentFlowing(o),
          ...(suspectedEvent ? { relatedId: suspectedEvent.id } : {})
        }
      }, pt, tx);
      if (suspectedEvent) {
        spt.active = false;
        this._clearPointEvent(spt, tMs, E.CLEAR_REASONS.supersededByConfirmed, tx, { confirmedBy: e.id });
        this.trip.markSuspected(false);
      }
    } else if (r === 'clear') {
      this._clearPointEvent(pt, tMs, E.CLEAR_REASONS.bmsBitsCleared, tx);
    } else if (pt.active && a.valid && a.decoded.protectionActive && pt.eventId) {
      const e = this.events.get(pt.eventId);
      const current = e && e.data ? (isNum(e.data.latestAlarmBits) ? e.data.latestAlarmBits : e.data.alarmBits) : null;
      if (e && e.data && current !== a.decoded.raw) {
        const seen = new Set((e.data.protectionBitsSeen || e.data.protectionBits.map((b) => b.bit)));
        for (const b of a.decoded.protection) seen.add(b.bit);
        E.mergeData(e, {
          latestAlarmBits: a.decoded.raw,
          latestAlarmHex: a.decoded.hex,
          protectionBitsSeen: [...seen].sort((x, y) => x - y)
        });
        tx.updated.add(e.id);
      }
    }
  }

  _evalTripInference(c, o, tMs, gap, tx) {
    const tp = this.p.trip;
    const activity = this._activity(o);
    let freshReason = null;
    if (activity === null) freshReason = 'current_unavailable';
    else if (o.comms.can === 'DISCONNECTED') freshReason = 'can_disconnected';
    else if (c.linkStale === true) freshReason = 'link_stale';
    else if (c.mqttConnected === false) freshReason = 'mqtt_disconnected';
    else if (gap) freshReason = 'data_gap';

    const markerMs = this.loadMarker.state === 'disconnected'
      ? (isNum(this.loadMarker.sampleMs) ? this.loadMarker.sampleMs : this.loadMarker.atMs)
      : null;
    const ocLevel = this.p.levels.overCurrent;
    const r = this.trip.step({
      tMs,
      fresh: freshReason === null,
      freshReason,
      activity,
      ina: o.currents.ina,
      bms: o.currents.bms,
      cellMin: o.cellMin,
      cellMinTarget: o.cellMinTarget,
      alarmValid: o.bmsAlarm.valid,
      alarmBits: o.bmsAlarm.bits,
      sessionActive: c.sessionActive,
      markerDisconnectedMs: markerMs
    }, {
      ...tp,
      ocAlarmA: ocLevel && isNum(ocLevel.alarm) ? ocLevel.alarm : null,
      raiseSamples: this.p.raise,
      clearSamples: this.p.clear,
      confirmedActive: this._pointActive(KEY_TRIP_CONFIRMED)
    });
    if (!r) return;
    const pt = this._point(KEY_TRIP_SUSPECTED);
    if (r.type === 'raise') {
      pt.active = true;
      this._raise({
        type: 'TRIP_SUSPECTED',
        parameter: 'bms_trip',
        target: 'pack',
        actual: activity,
        threshold: tp.dropCurrentA,
        unit: 'A',
        message: this._suspectedMessage(r.evidence),
        source: 'inferred',
        sessionId: c.sessionId,
        tMs,
        data: {
          inferred: true,
          cause: 'tidak diketahui (BMS atau operator)',
          evidence: r.evidence,
          mapValidated: jkBits.MAP_VALIDATED,
          currentFlowing: false
        }
      }, pt, tx);
    } else if (r.type === 'clear' && pt.active) {
      pt.active = false;
      this._clearPointEvent(pt, tMs, E.CLEAR_REASONS.currentResumed, tx, { resumedCurrentA: activity });
    }
  }

  _suspectedMessage(ev) {
    const parts = [];
    for (const ind of ev.indications) {
      if (ind === 'near_cutoff') {
        parts.push(`sel minimum ${F.withUnit(ev.cellMinV, 'V', 3)} (${F.targetLabel(ev.cellMinTarget)}) ≤ ` +
          `${F.withUnit(ev.thresholds.nearCutoffCellV, 'V', 2)}`);
      } else if (ind === 'overcurrent') {
        parts.push(`arus ${F.withUnit(ev.maxCurrentA, 'A', 2)} (${F.targetLabel(ev.maxCurrentChannel)}) ≥ ambang alarm ` +
          `${F.withUnit(ev.thresholds.overcurrentAlarmA, 'A', 1)}`);
      } else if (ind === 'bms_alarm_bits') {
        parts.push(`word alarm JK ${jkBits.toHex32(ev.alarmBitsSeen)} aktif (${jkBits.describe(jkBits.decode(ev.alarmBitsSeen))})`);
      }
    }
    const word = ev.alarmWord === 'valid_zero'
      ? 'Word alarm JK valid = 0 (tidak mengonfirmasi trip; peta bit belum tervalidasi).'
      : ev.alarmWord === 'unavailable' ? 'Word alarm JK tidak tersedia.' : '';
    const profile = ev.dropProfile === 'stepwise'
      ? 'bertahap (bisa jadi pelepasan beban manual)'
      : ev.dropProfile === 'abrupt' ? 'mendadak (konsisten dengan pemutusan MOSFET)' : 'tidak diketahui';
    return `Diduga trip BMS (inferensi dari arus, BUKAN dibaca dari JK BMS): semua kanal arus < ` +
      `${F.withUnit(ev.thresholds.dropCurrentA, 'A', 2)} setelah beban aktif ${F.fmt(ev.runDurationS, 0)} s. ` +
      `Indikasi proteksi: ${parts.join('; ')}. Profil penurunan: ${profile}.` + (word ? ` ${word}` : '');
  }

  // ---------------------------------------------------------------- API

  /**
   * Evaluasi satu ProcessedSample.
   * @param {object} processed ProcessedSample (kontrak §3)
   * @param {object} [ctx] { sessionId, sessionActive, linkStale, mqttConnected, loadMarker, dbOk }
   * @returns {{status:object, newEvents:object[], updatedEvents:object[], clearedEvents:object[]}}
   */
  evaluate(processed, ctx = {}) {
    if (!processed || typeof processed !== 'object') {
      throw new TypeError('AlarmEngine.evaluate: processed wajib berupa objek ProcessedSample');
    }
    const tx = this._begin();
    const c = this._normCtx(processed, ctx);
    const o = observe(processed, this.config);
    const tMs = isNum(o.tMs) ? o.tMs : this.now();
    const gap = this.lastSampleMs !== null &&
      (tMs - this.lastSampleMs > this.p.staleAfterMs || tMs < this.lastSampleMs);
    if (gap) for (const pt of this.points.values()) pt.breakClearStreak();
    this.lastSampleMs = tMs;

    if (c.loadMarker && c.loadMarker !== this.loadMarker.state) {
      this.loadMarker = { state: c.loadMarker, by: 'ctx', atMs: this.now(), sampleMs: tMs, note: null };
    }

    this._evalComms(c, o, tMs, tx);
    this._evalSensors(c, o, tMs, tx);
    this._evalThresholds(c, o, tMs, tx);
    this._evalThermalSuspect(c, o, tMs, tx);
    this._evalTripConfirmed(c, o, tMs, tx);
    this._evalTripInference(c, o, tMs, gap, tx);

    this.lastObs = o;
    this.lastCtx = c;
    const out = this._end(tx);
    const status = this._buildStatus(o, c, tMs, out);
    this.lastStatus = status;
    return { status: clone(status), ...out };
  }

  /**
   * Evaluasi FAULT tautan/database tanpa sampel (dipanggil berkala oleh core,
   * mis. setiap pemeriksaan link): FAULT mqtt dapat naik justru saat tidak ada sampel.
   * @param {object} [ctx] { sessionId, linkStale, mqttConnected, dbOk, tMs }
   */
  tick(ctx = {}) {
    const tx = this._begin();
    const c = this._normCtx(null, ctx);
    const tMs = isNum(ctx.tMs) ? ctx.tMs : this.now();
    this._evalLinkFaults(c, tMs, tx);
    const out = this._end(tx);
    const o = this.lastObs || observe({}, this.config);
    const base = this.lastCtx ? { ...this.lastCtx, ...c } : c;
    const status = this._buildStatus(o, base, tMs, out);
    this.lastStatus = status;
    return { status: clone(status), ...out };
  }

  /** Acknowledge satu event. Mengembalikan salinan event, atau null bila ID tidak dikenal. */
  acknowledge(id, by) {
    const e = this.events.get(id);
    if (!e) return null;
    E.ackEvent(e, { by, atMs: this.now() });
    return clone(e);
  }

  /** Acknowledge semua event yang menunggu ack. Mengembalikan salinan event yang berubah. */
  acknowledgeAll(by) {
    const atMs = this.now();
    const changed = [];
    for (const id of this.order) {
      const e = this.events.get(id);
      if (e && E.needsAck(e) && E.ackEvent(e, { by, atMs })) changed.push(clone(e));
    }
    return changed;
  }

  /** Event belum CLOSED (ACTIVE_UNACK, ACTIVE_ACK, CLEARED_UNACK), prioritas tinggi & terbaru dulu. */
  getActive() {
    return [...this.events.values()].filter(E.isOpen).sort(E.compareForDisplay).map(clone);
  }

  /**
   * Event terbaru (semua state), terbaru dulu.
   * @param {number} [n=50]
   * @param {{sessionId?:string|null, includeInfo?:boolean}} [opts]
   */
  getRecent(n = 50, opts = {}) {
    const limit = Number.isInteger(n) && n > 0 ? n : 50;
    const out = [];
    for (let i = this.order.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.events.get(this.order[i]);
      if (!e) continue;
      if (opts.sessionId !== undefined && e.sessionId !== opts.sessionId) continue;
      if (opts.includeInfo === false && e.type === 'INFO') continue;
      out.push(clone(e));
    }
    return out;
  }

  getEvent(id) {
    const e = this.events.get(id);
    return e ? clone(e) : null;
  }

  /** Status terakhir (salinan) atau null bila belum ada evaluasi. */
  getStatus() {
    return this.lastStatus ? clone(this.lastStatus) : null;
  }

  /**
   * Buat event INFO (seketika CLOSED, tidak perlu ack).
   * @param {{parameter:string, message?:string, data?:object, sessionId?:string|null, tMs?:number, target?:string}} spec
   * @returns {object} salinan event
   */
  raiseInfo(spec = {}) {
    const tx = this._begin();
    const e = this._raiseInfoInternal(spec, tx);
    return clone(e);
  }

  _raiseInfoInternal(spec, tx) {
    const parameter = spec && spec.parameter;
    if (!E.INFO_PARAMETERS.includes(parameter)) {
      throw new Error(`Parameter INFO tidak dikenal: ${parameter}. Pilihan: ${E.INFO_PARAMETERS.join(', ')}`);
    }
    const tMs = isNum(spec.tMs) ? spec.tMs : (this.lastSampleMs !== null ? this.lastSampleMs : this.now());
    const sessionId = spec.sessionId !== undefined ? spec.sessionId : this.sessionId;
    const data = spec.data && typeof spec.data === 'object' ? clone(spec.data) : null;
    let target = spec.target || INFO_DEFAULT_TARGET[parameter];
    if (parameter === 'current_source_switch' && !spec.target && data && (data.to === 'ina' || data.to === 'bms')) target = data.to;
    const e = this._raise({
      type: 'INFO',
      parameter,
      target,
      actual: null,
      threshold: null,
      unit: null,
      message: typeof spec.message === 'string' && spec.message ? spec.message : defaultInfoMessage(parameter, data),
      source: parameter === 'load_marker' ? 'dashboard' : 'system',
      sessionId: sessionId ?? null,
      tMs,
      data
    }, null, tx);
    e.state = 'CLOSED';
    e.clearedMs = e.raisedMs;
    e.clearedAt = e.raisedAt;
    e.durationS = 0;
    e.recovery = null;
    return e;
  }

  /**
   * Marker operator beban tersambung/dilepas. Menyimpan marker (dipakai
   * inferensi trip) dan membuat INFO load_marker. Marker 'disconnected'
   * menutup dugaan trip yang aktif (clearReason 'load_marker_disconnected').
   * @param {'connected'|'disconnected'|'load_connected'|'load_disconnected'} state
   * @param {string} [by]
   * @param {{note?:string, tMs?:number, sessionId?:string|null}} [opts]
   */
  markLoad(state, by, opts = {}) {
    const norm = normalizeMarker(state);
    if (!norm) throw new Error(`Status marker beban tidak dikenal: ${state}. Pilihan: connected, disconnected`);
    const tx = this._begin();
    const atMs = this.now();
    const sampleMs = isNum(opts.tMs) ? opts.tMs : (this.lastSampleMs !== null ? this.lastSampleMs : atMs);
    const who = typeof by === 'string' && by.trim() ? by.trim() : 'operator';
    this.loadMarker = { state: norm, by: who, atMs, sampleMs, note: typeof opts.note === 'string' ? opts.note : null };
    const info = this._raiseInfoInternal({
      parameter: 'load_marker',
      sessionId: opts.sessionId !== undefined ? opts.sessionId : this.sessionId,
      tMs: sampleMs,
      data: { state: norm, by: who, note: this.loadMarker.note }
    }, tx);
    if (norm === 'disconnected') {
      const pt = this.points.get(KEY_TRIP_SUSPECTED);
      if (pt && pt.active) {
        pt.active = false;
        this._clearPointEvent(pt, sampleMs, E.CLEAR_REASONS.loadMarkerDisconnected, tx, { markerBy: who });
        this.trip.markSuspected(false);
      }
    }
    const out = this._end(tx);
    return { marker: { ...this.loadMarker }, event: clone(info), ...out };
  }

  /**
   * Batas sesi (mulai/stop). Semua event yang belum CLOSED DITUTUP
   * (clearReason 'session_boundary') dan dilaporkan di updatedEvents.
   * State titik alarm, inferensi trip, dan marker beban diulang.
   * @param {string|null} sessionId sesi berikutnya (null = tanpa sesi)
   * @param {{tMs?:number}} [opts] waktu batas (default: waktu sampel terakhir)
   */
  resetSession(sessionId = null, opts = {}) {
    const tx = this._begin();
    const tMs = isNum(opts.tMs) ? opts.tMs : (this.lastSampleMs !== null ? this.lastSampleMs : this.now());
    for (const id of this.order) {
      const e = this.events.get(id);
      if (!e || !E.isOpen(e)) continue;
      const wasActive = E.isConditionActive(e);
      if (E.closeAtBoundary(e, tMs)) {
        tx.updated.add(id);
        if (wasActive) tx.cleared.add(id);
      }
    }
    this.points.clear();
    this.trip.resetAll();
    this.loadMarker = { state: null, by: null, atMs: null, sampleMs: null, note: null };
    this.sessionId = typeof sessionId === 'string' && sessionId ? sessionId : null;
    this.lastSampleMs = null;
    const out = this._end(tx);
    if (this.lastObs) {
      this.lastStatus = this._buildStatus(this.lastObs, { ...(this.lastCtx || {}), sessionId: this.sessionId }, tMs, out);
    }
    return out;
  }

  // ---------------------------------------------------------------- status

  _levelOf(parameter, target) {
    if (this._pointActive(`${parameter}:ALARM:${target}`)) return 'ALARM';
    if (this._pointActive(`${parameter}:WARNING:${target}`)) return 'WARNING';
    return 'NORMAL';
  }

  _paramStatus(parameter, targets, worst, lv, label) {
    let state = 'NORMAL';
    let stateTarget = null;
    for (const t of targets) {
      const l = this._levelOf(parameter, t.target);
      if (LEVEL_RANK[l] > LEVEL_RANK[state]) {
        state = l;
        stateTarget = t;
      }
    }
    let worstT = null;
    for (const t of targets) {
      if (!isNum(t.value)) continue;
      if (!worstT || (worst === 'min' ? t.value < worstT.value : t.value > worstT.value)) worstT = t;
    }
    const chosen = state !== 'NORMAL' ? stateTarget : worstT;
    const actual = chosen && isNum(chosen.value) ? chosen.value : null;
    const withData = targets.filter((t) => isNum(t.value)).length;
    let dataStatus;
    if (actual === null) dataStatus = 'NO_DATA';
    else if (withData < targets.length) dataStatus = 'PARTIAL';
    else dataStatus = 'OK';
    const statusText = dataStatus === 'NO_DATA'
      ? (state === 'NORMAL' ? 'Data tidak tersedia' : `${STATE_TEXT[state]} ditahan (data tidak tersedia)`)
      : STATE_TEXT[state];
    return {
      label,
      state,
      hasData: actual !== null,
      actual,
      target: chosen ? F.legacyTarget(chosen.target) : null,
      targetV2: chosen ? chosen.target : null,
      threshold: lv && isNum(lv.alarm) ? lv.alarm : null,
      warningThreshold: lv && isNum(lv.warning) ? lv.warning : null,
      marginPct: null,
      arduinoFlag: null,
      dataStatus,
      statusText
    };
  }

  _margin(key, actual) {
    if (!isNum(actual)) return null;
    const L = this.p.levels;
    const ov = L.cellOverVoltage && L.cellOverVoltage.alarm;
    const uv = L.cellUnderVoltage && L.cellUnderVoltage.alarm;
    if (key === 'uv' || key === 'ov') {
      if (!isNum(ov) || !isNum(uv) || ov <= uv) return null;
      const span = ov - uv;
      return key === 'uv' ? Math.max(0, ((actual - uv) / span) * 100) : Math.max(0, ((ov - actual) / ov) * 100);
    }
    const lv = key === 'oc' ? L.overCurrent : L.overTemperature;
    const limit = lv && lv.alarm;
    if (!isNum(limit) || limit === 0) return null;
    return Math.max(0, ((limit - actual) / limit) * 100);
  }

  _buildStatus(o, c, tMs, out) {
    const L = this.p.levels;
    const cellTargets = o.cells.map((x) => ({ target: x.target, value: x.value }));
    const ocTargets = ['ina', 'bms'].map((ch) => ({
      target: ch,
      value: isNum(o.currents[ch]) ? Math.abs(o.currents[ch]) : null
    }));
    const otTargets = o.thermal.channels.map((ch) => ({ target: ch.target, value: ch.eligible ? ch.value : null }));

    const parameters = {
      ov: this._paramStatus('cell_ov', cellTargets, 'max', L.cellOverVoltage, F.V1_LABEL.ov),
      uv: this._paramStatus('cell_uv', cellTargets, 'min', L.cellUnderVoltage, F.V1_LABEL.uv),
      oc: this._paramStatus('overcurrent', ocTargets, 'max', L.overCurrent, F.V1_LABEL.oc),
      ot: this._paramStatus('overtemperature', otTargets, 'max', L.overTemperature, F.V1_LABEL.ot)
    };
    for (const k of Object.keys(parameters)) parameters[k].marginPct = this._margin(k, parameters[k].actual);

    const imbLv = L.cellImbalance;
    const imbalance = this._paramStatus('cell_imbalance', [{ target: 'pack', value: o.imbalance.value }], 'max',
      imbLv, F.PARAM_INFO.cell_imbalance.label);
    const imbEvaluated = imbLv ? (imbLv.evaluateAtRestOnly === true ? o.loadState === 'INACTIVE' : true) : false;
    imbalance.evaluated = imbEvaluated && o.imbalance.value !== null;
    if (imbLv && imbLv.evaluateAtRestOnly === true && o.loadState !== 'INACTIVE') {
      imbalance.statusText = o.loadState === 'ACTIVE'
        ? `${STATE_TEXT[imbalance.state]} — tidak dievaluasi saat beban aktif (ΔV didominasi resistansi)`
        : `${STATE_TEXT[imbalance.state]} — tidak dievaluasi (status beban tidak diketahui)`;
    }

    const open = [...this.events.values()].filter(E.isOpen);
    const condActive = open.filter(E.isConditionActive);
    const has = (type) => condActive.some((e) => e.type === type);
    const alarmActive = (param) => condActive.some((e) => e.type === 'ALARM' && e.parameter === param);
    const level = has('TRIP_CONFIRMED') || has('TRIP_SUSPECTED') ? 'TRIP'
      : has('ALARM') ? 'ALARM' : has('WARNING') ? 'WARNING' : 'NORMAL';
    const bmsTrip = has('TRIP_CONFIRMED') ? 'CONFIRMED' : has('TRIP_SUSPECTED') ? 'SUSPECTED' : 'NONE';
    const overall = level === 'TRIP' ? 'BMS_TRIP' : level;
    const tp = this.p.trip;
    const tripDetection = o.bmsAlarm.valid ? 'jkbms' : (tp.enabled && c.sessionActive ? 'inferred' : 'unavailable');

    const detail = {
      cell_ov: cellTargets.map((t) => ({ target: t.target, value: t.value, state: this._levelOf('cell_ov', t.target) })),
      cell_uv: cellTargets.map((t) => ({ target: t.target, value: t.value, state: this._levelOf('cell_uv', t.target) })),
      overcurrent: ocTargets.map((t) => ({ target: t.target, value: t.value, state: this._levelOf('overcurrent', t.target) })),
      overtemperature: o.thermal.channels.map((ch) => ({
        target: ch.target,
        value: ch.rawValue,
        eligible: ch.eligible,
        reason: ch.reason,
        state: this._levelOf('overtemperature', ch.target)
      }))
    };

    return {
      overall,
      parameters,
      margins: {
        ov: parameters.ov.marginPct,
        uv: parameters.uv.marginPct,
        oc: parameters.oc.marginPct,
        ot: parameters.ot.marginPct
      },
      bmsTripped: bmsTrip === 'CONFIRMED',
      tripSuspected: bmsTrip === 'SUSPECTED',
      tripSource: bmsTrip === 'CONFIRMED' ? 'jkbms' : bmsTrip === 'SUSPECTED' ? 'inferred' : null,
      tripDetection,
      currentFlowing: this._currentFlowing(o),
      activeCount: condActive.length,
      unackedCount: open.filter(E.needsAck).length,
      latchedCount: open.filter((e) => e.state === 'CLEARED_UNACK').length,
      faultCount: condActive.filter((e) => e.type === 'FAULT').length,
      newEvents: out.newEvents.map(E.toLegacyEvent),
      closedEvents: out.clearedEvents.map(E.toLegacyEvent),
      events: open.sort(E.compareForDisplay).map((e) => E.toLegacyEvent(clone(e))),
      level,
      flags: {
        overvoltage: alarmActive('cell_ov'),
        undervoltage: alarmActive('cell_uv'),
        overcurrent: alarmActive('overcurrent'),
        overtemperature: alarmActive('overtemperature'),
        imbalance: alarmActive('cell_imbalance')
      },
      bmsTrip,
      bmsTripSource: bmsTrip === 'CONFIRMED' ? 'bms_alarm_bits' : bmsTrip === 'SUSPECTED' ? 'inferred' : 'none',
      imbalance,
      detail,
      faults: condActive.filter((e) => e.type === 'FAULT')
        .map((e) => ({ id: e.id, parameter: e.parameter, target: e.target, message: e.message })),
      bmsAlarm: {
        valid: o.bmsAlarm.valid,
        raw: o.bmsAlarm.bits,
        hex: o.bmsAlarm.valid ? o.bmsAlarm.decoded.hex : null,
        protectionBits: o.bmsAlarm.valid ? o.bmsAlarm.decoded.protection.map((b) => b.name) : [],
        otherBits: o.bmsAlarm.valid ? o.bmsAlarm.decoded.otherBits : [],
        mapValidated: jkBits.MAP_VALIDATED
      },
      tripInference: this.trip.describe(tMs, tp, c.sessionActive),
      loadMarker: this.loadMarker.state,
      provisional: this.p.provisional,
      sessionId: c.sessionId,
      evaluatedMs: tMs
    };
  }

  // ---------------------------------------------------------------- persistensi

  /** State lengkap yang dapat di-serialisasi (JSON) untuk pemulihan setelah restart. */
  toState() {
    return {
      version: STATE_VERSION,
      savedMs: this.now(),
      sessionId: this.sessionId,
      idCounter: this.idCounter,
      lastSampleMs: this.lastSampleMs,
      loadMarker: { ...this.loadMarker },
      events: this.order.map((id) => this.events.get(id)).filter(Boolean).map(clone),
      points: Object.fromEntries([...this.points].map(([k, p]) => [k, p.toState()])),
      trip: this.trip.toState()
    };
  }

  /** Pulihkan state ke instance ini. */
  fromState(state) {
    if (!state || typeof state !== 'object' || state.version !== STATE_VERSION) {
      throw new Error(`State mesin alarm tidak dikenal (versi ${state && state.version}); diharapkan versi ${STATE_VERSION}`);
    }
    this.sessionId = typeof state.sessionId === 'string' && state.sessionId ? state.sessionId : null;
    this.idCounter = Number.isInteger(state.idCounter) && state.idCounter >= 0 ? state.idCounter : 0;
    this.lastSampleMs = isNum(state.lastSampleMs) ? state.lastSampleMs : null;
    const m = state.loadMarker || {};
    this.loadMarker = {
      state: normalizeMarker(m.state),
      by: typeof m.by === 'string' ? m.by : null,
      atMs: isNum(m.atMs) ? m.atMs : null,
      sampleMs: isNum(m.sampleMs) ? m.sampleMs : null,
      note: typeof m.note === 'string' ? m.note : null
    };
    this.events = new Map();
    this.order = [];
    for (const e of Array.isArray(state.events) ? state.events : []) {
      if (!e || typeof e.id !== 'string' || !E.TYPES.includes(e.type) || !E.STATES.includes(e.state)) continue;
      if (this.events.has(e.id)) continue;
      this.events.set(e.id, clone(e));
      this.order.push(e.id);
    }
    this.points = new Map();
    for (const [k, s] of Object.entries(state.points || {})) {
      const p = DebouncedPoint.fromState(s);
      if (p.eventId && !(this.events.has(p.eventId) && E.isOpen(this.events.get(p.eventId)))) p.eventId = null;
      this.points.set(k, p);
    }
    this.trip = TripInference.fromState(state.trip);
    this.trip.suspected = this._pointActive(KEY_TRIP_SUSPECTED);
    this.lastObs = null;
    this.lastCtx = null;
    this.lastStatus = null;
    return this;
  }

  static fromState(state, deps = {}) {
    return new AlarmEngine(deps).fromState(state);
  }
}

/** Blok `alarms` ProcessedSample (kontrak §3) dari status mesin alarm. */
function summaryForProcessed(status) {
  if (!status || typeof status !== 'object') {
    // Belum ada evaluasi: tidak diketahui (null), BUKAN "normal".
    return {
      level: null,
      activeCount: null,
      unackedCount: null,
      flags: { overvoltage: null, undervoltage: null, overcurrent: null, overtemperature: null, imbalance: null },
      bmsTrip: null,
      bmsTripSource: null
    };
  }
  const f = status.flags || {};
  return {
    level: status.level,
    activeCount: status.activeCount,
    unackedCount: status.unackedCount,
    flags: {
      overvoltage: f.overvoltage === true,
      undervoltage: f.undervoltage === true,
      overcurrent: f.overcurrent === true,
      overtemperature: f.overtemperature === true,
      imbalance: f.imbalance === true
    },
    bmsTrip: status.bmsTrip,
    bmsTripSource: status.bmsTripSource
  };
}

module.exports = {
  AlarmEngine,
  summaryForProcessed,
  toLegacyEvent: E.toLegacyEvent,
  STATE_VERSION,
  LEVEL_PARAMS,
  INFO_PARAMETERS: E.INFO_PARAMETERS,
  CLEAR_REASONS: E.CLEAR_REASONS,
  EVENT_TYPES: E.TYPES,
  EVENT_STATES: E.STATES,
  JK_PROTECTION_BITS: jkBits.PROTECTION_BITS,
  JK_MAP_VALIDATED: jkBits.MAP_VALIDATED
};
