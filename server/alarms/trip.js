'use strict';

/**
 * Inferensi trip BMS (TRIP_SUSPECTED) — kontrak V2_DESIGN.md §4.
 *
 * Dugaan trip HANYA dinaikkan bila SEMUA syarat berikut terpenuhi:
 *   1. sesi aktif dan inferensi diaktifkan (alarms.tripInference.enabled);
 *   2. beban pernah aktif terus-menerus ≥ minActiveSeconds dengan
 *      |I| ≥ activeCurrentA (I = arus terukur terbesar di antara kanal
 *      INA226 dan JK BMS yang valid — arus teoritis TIDAK dipakai);
 *   3. lalu semua kanal arus yang valid < dropCurrentA selama
 *      alarms.debounceSamples sampel berturut-turut;
 *   4. setiap sampel tersebut segar & valid: minimal satu kanal arus valid,
 *      CAN tidak putus, link MQTT tidak stale/terputus, tanpa celah data;
 *   5. operator tidak menandai "beban dilepas" sejak beban mulai aktif;
 *   6. ada indikasi proteksi di JENDELA BUKTI (sampel terakhir sebelum dan
 *      selama penurunan): sel minimum ≤ nearCutoffCellV, arus ≥ ambang
 *      alarm overcurrent, atau word alarm JK valid dan tidak nol.
 *
 * Jendela bukti sengaja pendek (default 5 s sebelum sampel aktif terakhir):
 * tegangan sel naik kembali ketika arus diturunkan bertahap, sehingga
 * pelepasan beban bertahap oleh operator (S04: 8,96 → 6,29 → 0 A, sel min
 * 2,733 V; S05 pasca-stop: 8,59 → 6,04 → 3,18 → 0 A dengan sel min 3,03 V
 * pada anak tangga terakhir) tidak terbaca sebagai trip, sedangkan trip
 * UVP nyata (arus penuh → 0 pada satu sampel) tetap membawa tegangan sel
 * rendah di jendela itu. Tegangan sel JK BMS tertinggal 1–3 sampel dari INA,
 * jadi sampel selama penurunan ikut dalam jendela.
 *
 * Profil penurunan ('abrupt'/'stepwise') dicatat sebagai BUKTI saja (bukan
 * syarat), agar operator dapat menilai apakah itu pelepasan manual.
 * Penyebab tetap "diduga"; konfirmasi hanya dari bit proteksi JK BMS.
 */

const MAX_WINDOW_ENTRIES = 240;
const MAX_DECISIONS = 20;
const STEPWISE_RATIO = 0.8; // arus terakhir < 80 % puncak di jendela → profil 'stepwise' (bukti saja)

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

class TripInference {
  constructor() {
    this.suspected = false;
    this.resumeCount = 0;
    this.decisions = [];
    this._resetRun(true);
  }

  _resetRun(clearWindow) {
    this.runStartMs = null;
    this.lastActiveMs = null;
    this.dropCount = 0;
    this.firstDropMs = null;
    if (clearWindow) this.window = [];
  }

  /** Batas sesi: semua riwayat dibuang. */
  resetAll() {
    this.suspected = false;
    this.resumeCount = 0;
    this.decisions = [];
    this._resetRun(true);
  }

  markSuspected(flag) {
    this.suspected = flag === true;
    this.resumeCount = 0;
  }

  _decide(atMs, result, detail) {
    const d = { atMs: isNum(atMs) ? atMs : null, result, ...(detail || {}) };
    this.decisions.push(d);
    if (this.decisions.length > MAX_DECISIONS) this.decisions.shift();
    return d;
  }

  get lastDecision() {
    return this.decisions.length ? this.decisions[this.decisions.length - 1] : null;
  }

  _push(obs) {
    this.window.push({
      tMs: obs.tMs,
      activity: obs.activity,
      ina: obs.ina,
      bms: obs.bms,
      cellMin: obs.cellMin,
      cellMinTarget: obs.cellMinTarget,
      alarmValid: obs.alarmValid === true,
      alarmBits: obs.alarmValid === true && Number.isInteger(obs.alarmBits) ? obs.alarmBits : null
    });
    if (this.window.length > MAX_WINDOW_ENTRIES) this.window.splice(0, this.window.length - MAX_WINDOW_ENTRIES);
  }

  _evidence(nowMs, p) {
    const fromMs = Math.max(this.runStartMs, this.lastActiveMs - p.windowMs);
    const entries = this.window.filter((e) => e.tMs >= fromMs && e.tMs <= nowMs);
    let cellMinV = null;
    let cellMinTarget = null;
    let maxCurrentA = null;
    let maxCurrentChannel = null;
    let alarmWordOr = 0;
    let alarmValidSamples = 0;
    for (const e of entries) {
      if (isNum(e.cellMin) && (cellMinV === null || e.cellMin < cellMinV)) {
        cellMinV = e.cellMin;
        cellMinTarget = e.cellMinTarget;
      }
      for (const ch of ['ina', 'bms']) {
        if (isNum(e[ch]) && (maxCurrentA === null || Math.abs(e[ch]) > maxCurrentA)) {
          maxCurrentA = Math.abs(e[ch]);
          maxCurrentChannel = ch;
        }
      }
      if (e.alarmValid && e.alarmBits !== null) {
        alarmValidSamples++;
        alarmWordOr = (alarmWordOr | e.alarmBits) >>> 0;
      }
    }

    // Profil penurunan dari kanal cepat (INA) bila tersedia; BMS tertinggal 1–3 sampel.
    const profileChannel = entries.some((e) => isNum(e.ina)) ? 'ina' : 'bms';
    const loaded = entries
      .filter((e) => isNum(e[profileChannel]) && Math.abs(e[profileChannel]) >= p.activeCurrentA)
      .map((e) => Math.abs(e[profileChannel]));
    let dropProfile = 'unknown';
    if (loaded.length >= 2) {
      const peak = Math.max(...loaded);
      dropProfile = loaded[loaded.length - 1] < STEPWISE_RATIO * peak ? 'stepwise' : 'abrupt';
    } else if (loaded.length === 1) {
      dropProfile = 'abrupt';
    }

    const alarmWord = alarmValidSamples === 0 ? 'unavailable' : alarmWordOr !== 0 ? 'nonzero' : 'valid_zero';
    const indications = [];
    if (cellMinV !== null && cellMinV <= p.nearCutoffCellV) indications.push('near_cutoff');
    if (maxCurrentA !== null && isNum(p.ocAlarmA) && maxCurrentA >= p.ocAlarmA) indications.push('overcurrent');
    if (alarmWord === 'nonzero') indications.push('bms_alarm_bits');

    return {
      windowFromMs: fromMs,
      windowToMs: nowMs,
      windowSamples: entries.length,
      runStartMs: this.runStartMs,
      lastActiveMs: this.lastActiveMs,
      firstDropMs: this.firstDropMs,
      runDurationS: (this.lastActiveMs - this.runStartMs) / 1000,
      cellMinV,
      cellMinTarget,
      maxCurrentA,
      maxCurrentChannel,
      alarmWord,
      alarmBitsSeen: alarmWord === 'nonzero' ? alarmWordOr : null,
      dropProfile,
      profileChannel,
      loadedCurrentsA: loaded.slice(-8),
      thresholds: {
        nearCutoffCellV: p.nearCutoffCellV,
        overcurrentAlarmA: isNum(p.ocAlarmA) ? p.ocAlarmA : null,
        dropCurrentA: p.dropCurrentA,
        activeCurrentA: p.activeCurrentA,
        minActiveSeconds: p.minActiveMs / 1000
      },
      indications
    };
  }

  /**
   * Satu langkah per sampel.
   * @param {object} obs { tMs, fresh, freshReason, activity, ina, bms, cellMin, cellMinTarget,
   *                       alarmValid, alarmBits, sessionActive, markerDisconnectedMs }
   * @param {object} p   { enabled, minActiveMs, activeCurrentA, dropCurrentA, nearCutoffCellV,
   *                       ocAlarmA, raiseSamples, clearSamples, windowMs, confirmedActive }
   * @returns {null|{type:'raise', evidence, decision}|{type:'clear', decision}}
   */
  step(obs, p) {
    if (!p.enabled || !obs.sessionActive) {
      this._resetRun(true);
      this.resumeCount = 0;
      return null;
    }
    if (!obs.fresh) {
      if (this.runStartMs !== null || this.dropCount > 0) {
        this._decide(obs.tMs, 'reset_not_fresh', { reason: obs.freshReason || null });
      }
      this._resetRun(true);
      this.resumeCount = 0;
      return null;
    }

    this._push(obs);
    const A = obs.activity;
    let result = null;

    if (this.suspected) {
      if (A >= p.activeCurrentA) {
        this.resumeCount++;
        if (this.resumeCount >= p.clearSamples) {
          this.suspected = false;
          this.resumeCount = 0;
          result = { type: 'clear', decision: this._decide(obs.tMs, 'current_resumed', { currentA: A }) };
        }
      } else {
        this.resumeCount = 0;
      }
    }

    if (A >= p.activeCurrentA) {
      if (this.runStartMs === null) this.runStartMs = obs.tMs;
      this.lastActiveMs = obs.tMs;
      this.dropCount = 0;
      this.firstDropMs = null;
      return result;
    }

    if (A < p.dropCurrentA) {
      if (this.runStartMs === null) {
        this.dropCount = 0;
        return result;
      }
      const runMs = this.lastActiveMs - this.runStartMs;
      if (runMs < p.minActiveMs) {
        this._decide(obs.tMs, 'drop_before_min_active', { runDurationS: runMs / 1000 });
        this._resetRun(false);
        return result;
      }
      this.dropCount++;
      if (this.dropCount === 1) this.firstDropMs = obs.tMs;
      if (this.dropCount < p.raiseSamples) return result;

      const evidence = this._evidence(obs.tMs, p);
      let decision;
      if (isNum(obs.markerDisconnectedMs) && obs.markerDisconnectedMs >= this.runStartMs) {
        decision = this._decide(obs.tMs, 'suppressed_operator_marker', { evidence });
      } else if (p.confirmedActive) {
        decision = this._decide(obs.tMs, 'explained_by_confirmed_trip', { evidence });
      } else if (this.suspected) {
        decision = this._decide(obs.tMs, 'already_suspected', { evidence });
      } else if (evidence.indications.length === 0) {
        decision = this._decide(obs.tMs, 'rejected_no_protection_indication', { evidence });
      } else {
        decision = this._decide(obs.tMs, 'raised', { evidence });
        this.suspected = true;
        this.resumeCount = 0;
        this._resetRun(false);
        return { type: 'raise', evidence, decision };
      }
      this._resetRun(false);
      return result;
    }

    // dropCurrentA ≤ A < activeCurrentA: pita antara (beban kecil/transisi).
    this.dropCount = 0;
    this.firstDropMs = null;
    if (this.runStartMs !== null && obs.tMs - this.lastActiveMs > p.windowMs) {
      this._decide(obs.tMs, 'gradual_decline', { currentA: A });
      this._resetRun(false);
    }
    return result;
  }

  /** Ringkasan untuk status/UI. */
  describe(nowMs, p, sessionActive) {
    let state;
    if (!p.enabled) state = 'DISABLED';
    else if (!sessionActive) state = 'NO_SESSION';
    else if (this.suspected) state = 'SUSPECTED';
    else if (this.runStartMs === null) state = 'IDLE';
    else if (this.dropCount > 0) state = 'DROP_PENDING';
    else if (this.lastActiveMs - this.runStartMs >= p.minActiveMs) state = 'ARMED';
    else state = 'LOADING';
    const last = this.lastDecision;
    return {
      enabled: Boolean(p.enabled),
      state,
      activeForS: this.runStartMs !== null && this.lastActiveMs !== null ? (this.lastActiveMs - this.runStartMs) / 1000 : null,
      lastDecision: last ? { atMs: last.atMs, result: last.result, indications: last.evidence ? last.evidence.indications : undefined } : null
    };
  }

  toState() {
    return {
      suspected: this.suspected,
      resumeCount: this.resumeCount,
      runStartMs: this.runStartMs,
      lastActiveMs: this.lastActiveMs,
      dropCount: this.dropCount,
      firstDropMs: this.firstDropMs,
      window: this.window.map((e) => ({ ...e })),
      decisions: this.decisions.map((d) => JSON.parse(JSON.stringify(d)))
    };
  }

  static fromState(s) {
    const t = new TripInference();
    if (!s || typeof s !== 'object') return t;
    t.suspected = s.suspected === true;
    t.resumeCount = Number.isInteger(s.resumeCount) && s.resumeCount >= 0 ? s.resumeCount : 0;
    t.runStartMs = isNum(s.runStartMs) ? s.runStartMs : null;
    t.lastActiveMs = isNum(s.lastActiveMs) ? s.lastActiveMs : null;
    if (t.runStartMs === null || t.lastActiveMs === null) { t.runStartMs = null; t.lastActiveMs = null; }
    t.dropCount = Number.isInteger(s.dropCount) && s.dropCount >= 0 ? s.dropCount : 0;
    t.firstDropMs = isNum(s.firstDropMs) ? s.firstDropMs : null;
    t.window = Array.isArray(s.window) ? s.window.filter((e) => e && isNum(e.tMs)).map((e) => ({ ...e })) : [];
    t.decisions = Array.isArray(s.decisions) ? s.decisions.slice(-MAX_DECISIONS) : [];
    return t;
  }
}

module.exports = { TripInference, STEPWISE_RATIO };
