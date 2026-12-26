'use strict';

/**
 * Processor V2: NormalizedSample -> ProcessedSample (kontrak V2_DESIGN.md §3).
 *
 * Urutan per sampel (deterministik, hanya memakai waktu sampel; tidak ada
 * Date.now() di dalam rantai sehingga hasil live = hasil replay raw_frames):
 *   1. kanal arus (domain/current.buildChannels + kalibrasi aktif) dan
 *      pemilihan sumber (CurrentSelector; fallback otomatis opsional)
 *   2. tegangan pack terpilih (INA226, fallback jumlah sel JK BMS) + statistik sel
 *   3. status beban (load-state.js) dari arus terpilih
 *   4. model beban wirewound (domain/load-model) -> arus/daya teoritis saat ACTIVE
 *   5. daya terpilih = V_pack_terpilih x I_terpilih
 *   6. energi: tiga EnergyIntegrator (terpilih, INA, BMS) selama sesi aktif
 *   7. SoC coulomb counting (domain/soc) per kanal
 *   8. termal (thermal.js), 9. fase (phase.js), 10. komunikasi, 11. kualitas (quality.js)
 *
 * Aturan inti:
 *   - Arus teoritis TIDAK PERNAH menjadi arus terpilih; INA226 dan JK BMS tidak
 *     dirata-rata; nilai sensor tidak diubah (selain kalibrasi aktif yang
 *     disetujui operator, versinya dicatat).
 *   - Tanpa sesi: seluruh energi/SoC-CC/teoritis = null (BUKAN 0).
 *   - Sampel out-of-order tidak diintegrasikan dan tidak mengubah state
 *     (debounce beban, termal, fase, pemilih arus).
 */

const { buildChannels, measuredValue, CurrentSelector, SOURCES } = require('../domain/current');
const { EnergyIntegrator } = require('../domain/energy');
const loadModel = require('../domain/load-model');
const socDomain = require('../domain/soc');
const { LoadStateDetector, loadStateOptions } = require('./load-state');
const { ThermalTracker, thermalOptions } = require('./thermal');
const { PhaseTracker, phaseOptions } = require('./phase');
const { evaluateQuality } = require('./quality');

const STATE_VERSION = 1;
const ENERGY_CHANNELS = Object.freeze(['selected', 'ina', 'bms']);
// R semu V/|I| hanya bermakna saat arus cukup besar (beban tersambung).
const APPARENT_R_MIN_CURRENT_A = 0.5;

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function finite(x) {
  return isFiniteNumber(x) ? x : null;
}

function positive(x) {
  return isFiniteNumber(x) && x > 0 ? x : null;
}

function round6(x) {
  return x === null ? null : Math.round(x * 1e6) / 1e6;
}

function normalizeCalibration(c) {
  if (!c || typeof c !== 'object') return { gain: 1, offset: 0, version: null, id: null };
  return {
    gain: isFiniteNumber(c.gain) ? c.gain : 1,
    offset: isFiniteNumber(c.offset) ? c.offset : 0,
    version: c.version ?? null,
    id: c.id ?? null
  };
}

function normalizeCalibrations(cals) {
  const c = cals && typeof cals === 'object' ? cals : {};
  return { ina: normalizeCalibration(c.ina), bms: normalizeCalibration(c.bms) };
}

/**
 * Model beban sesi dari metadata (resistansi terukur menang atas nominal).
 * @returns {object} { wirewoundCount, resistorNominalOhm, resistorOhmUsed, equivalentOhm,
 *                     equivalentBasis, nominalEquivalentOhm, deviationFromNominalPct, note }
 */
function deriveLoadModel(metadata, derived, config) {
  const md = metadata || {};
  const count = Number.isInteger(md.wirewoundCount) && md.wirewoundCount >= 1 ? md.wirewoundCount : null;
  const nominalOhm = positive(md.resistorNominalOhm) ?? positive(config.load && config.load.resistorNominalOhm);
  const empty = {
    wirewoundCount: count,
    resistorNominalOhm: nominalOhm,
    resistorOhmUsed: null,
    equivalentOhm: null,
    equivalentBasis: null,
    nominalEquivalentOhm: null,
    deviationFromNominalPct: null,
    note: null
  };
  if (derived && positive(derived.equivalentOhm) !== null) {
    return {
      ...empty,
      resistorOhmUsed: count !== null ? derived.equivalentOhm * count : null,
      equivalentOhm: derived.equivalentOhm,
      equivalentBasis: derived.equivalentBasis || 'provided',
      nominalEquivalentOhm: count !== null && nominalOhm !== null ? nominalOhm / count : null,
      note: 'R_eq dari data turunan sesi.'
    };
  }
  if (count === null || nominalOhm === null) {
    return { ...empty, note: 'Jumlah wirewound/resistansi tidak diisi; model beban tidak tersedia.' };
  }
  try {
    const eq = loadModel.equivalentResistance({
      count,
      nominalOhm,
      measuredOhm: md.resistorMeasuredOhm ?? null,
      measuredEquivalentOhm: md.measuredEquivalentOhm ?? null
    });
    return {
      wirewoundCount: count,
      resistorNominalOhm: eq.nominalOhm,
      // Resistansi per resistor yang dipakai perhitungan (terukur bila ada).
      resistorOhmUsed: eq.equivalentOhm * count,
      equivalentOhm: eq.equivalentOhm,
      equivalentBasis: eq.basis,
      nominalEquivalentOhm: eq.nominalEquivalentOhm,
      deviationFromNominalPct: eq.deviationFromNominalPct,
      note: null
    };
  } catch (err) {
    return { ...empty, note: `Model beban tidak dapat dihitung: ${err.message}` };
  }
}

function nullEnergyChannel() {
  return {
    ahDischarge: null,
    ahCharge: null,
    ahNet: null,
    whDischarge: null,
    whCharge: null,
    whNet: null,
    coveragePct: null,
    missingDurationS: null,
    integratedDurationS: null,
    missingStatus: null,
    excludedDurationS: null,
    gapCount: null,
    estimatedMissingAhDischarge: null
  };
}

/**
 * Pandangan energi satu integrator. Ah = null sampai ada selang yang benar-benar
 * terintegrasi; Wh = null bila belum ada selang dengan tegangan valid.
 */
function energyView(integ) {
  const s = integ.snapshot();
  const q = s.quality;
  const hasAh = q.integratedDurationS > 0;
  const hasWh = q.integratedDurationS - q.energyMissingDurationS > 0;
  return {
    ahDischarge: hasAh ? s.ahDischarge : null,
    ahCharge: hasAh ? s.ahCharge : null,
    ahNet: hasAh ? s.ahNet : null,
    whDischarge: hasWh ? s.whDischarge : null,
    whCharge: hasWh ? s.whCharge : null,
    whNet: hasWh ? s.whNet : null,
    coveragePct: q.coveragePct,
    missingDurationS: q.missingDurationS,
    integratedDurationS: q.integratedDurationS,
    missingStatus: q.missingStatus,
    excludedDurationS: q.excludedDurationS,
    gapCount: q.gapCount,
    estimatedMissingAhDischarge: q.estimatedMissingAhDischarge
  };
}

function cellStatistics(cells) {
  let min = null; let minCell = null; let max = null; let maxCell = null;
  let sum = 0; let count = 0;
  for (const c of cells) {
    if (!c || !c.valid || !isFiniteNumber(c.voltage)) continue;
    count++;
    sum += c.voltage;
    if (min === null || c.voltage < min) { min = c.voltage; minCell = c.index; }
    if (max === null || c.voltage > max) { max = c.voltage; maxCell = c.index; }
  }
  return {
    cellSum: count === cells.length && count > 0 ? round6(sum) : null,
    cellMin: min,
    cellMax: max,
    cellAvg: count ? round6(sum / count) : null,
    cellDeltaMv: min !== null && max !== null ? Math.round((max - min) * 1e6) / 1e3 : null,
    minCell,
    maxCell,
    validCount: count
  };
}

class Processor {
  /**
   * @param {object} opts
   * @param {object} opts.config        konfigurasi efektif (config.get())
   * @param {object} [opts.calibrations] { ina:{gain,offset,version}, bms:{gain,offset,version} }
   */
  constructor({ config, calibrations = null } = {}) {
    if (!config || typeof config !== 'object') throw new TypeError('Processor: config wajib diisi');
    this.config = config;
    this.calibrations = normalizeCalibrations(calibrations);
    this.selector = this._selectorFromConfig();
    this.loadState = new LoadStateDetector(loadStateOptions(config));
    this.thermal = new ThermalTracker(thermalOptions(config));
    this.phase = new PhaseTracker(phaseOptions(config));
    this.session = null;
    this.integrators = null;
    this.socState = null;
    this.sampleIndex = 0;
    this.lostPackets = 0;
    this.lastTMs = null;
    this.lastBasis = null;
    this.initialVoltage = null;
  }

  _selectorFromConfig(overrides = {}) {
    const cur = this.config.current || {};
    return new CurrentSelector({
      primary: overrides.primary ?? cur.primarySource ?? 'ina',
      autoFallback: overrides.autoFallback ?? cur.autoFallback ?? false,
      fallbackOrder: cur.fallbackOrder || ['ina', 'bms'],
      invalidSamplesBeforeFallback: cur.invalidSamplesBeforeFallback ?? 3,
      validSamplesBeforeReturn: cur.validSamplesBeforeReturn ?? 5
    });
  }

  _integrationOptions() {
    const integ = this.config.integration || {};
    return {
      maxGapMs: integ.maxGapMs > 0 ? integ.maxGapMs : 5000,
      deadbandA: integ.deadbandA >= 0 ? integ.deadbandA : 0.1
    };
  }

  /** Terapkan konfigurasi baru (ambang beban, plausibilitas suhu, fase). State dipertahankan. */
  setConfig(config) {
    if (!config || typeof config !== 'object') throw new TypeError('setConfig: config wajib diisi');
    this.config = config;
    this.loadState.configure(loadStateOptions(config));
    this.thermal.configure(thermalOptions(config));
    this.phase.configure(phaseOptions(config));
  }

  /** Kalibrasi aktif baru (hanya dipanggil setelah persetujuan operator). */
  setCalibrations(cals) {
    this.calibrations = normalizeCalibrations(cals);
    return this.getCalibrations();
  }

  getCalibrations() {
    return { ina: { ...this.calibrations.ina }, bms: { ...this.calibrations.bms } };
  }

  /**
   * Mulai sesi: reset integrator, model beban, SoC awal, pemilih arus, termal, fase.
   * @param {object} session { id, startedAtMs, metadata, derived? }
   */
  startSession(session) {
    if (!session || typeof session !== 'object') throw new TypeError('startSession: objek sesi wajib diisi');
    if (typeof session.id !== 'string' || session.id.trim() === '') throw new TypeError('startSession: id sesi wajib diisi');
    const md = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
    const primary = md.currentSourcePrimary ?? (this.config.current && this.config.current.primarySource) ?? 'ina';
    if (!SOURCES.includes(primary)) {
      throw new RangeError(`sumber arus utama tidak dikenal: ${primary} (ina|bms|reference)`);
    }
    const previousActive = this.selector.active;
    const autoFallback = typeof md.autoFallback === 'boolean' ? md.autoFallback
      : Boolean(this.config.current && this.config.current.autoFallback);
    this.selector = this._selectorFromConfig({ primary, autoFallback });

    const battery = this.config.battery || {};
    const capacityAh = positive(md.effectiveCapacityAh) ?? positive(battery.effectiveCapacityAh);
    const nominalCapacityAh = positive(md.nominalCapacityAh) ?? positive(battery.nominalCapacityAh);
    if (capacityAh === null) throw new RangeError('kapasitas efektif sesi harus > 0');

    this.session = {
      id: session.id,
      startedAtMs: finite(session.startedAtMs),
      metadata: { ...md },
      load: deriveLoadModel(md, session.derived, this.config),
      capacityAh,
      nominalCapacityAh,
      paused: false
    };
    const opts = this._integrationOptions();
    this.integrators = {};
    for (const label of ENERGY_CHANNELS) this.integrators[label] = new EnergyIntegrator({ ...opts, label });
    this.socState = {
      initial: socDomain.resolveInitialSoc({ manualPct: finite(md.initialSocPct) }),
      capacityAh
    };
    this.initialVoltage = positive(md.initialVoltageV) !== null
      ? { valueV: md.initialVoltageV, source: 'manual' }
      : { valueV: null, source: 'auto_first_sample' };
    this.thermal.resetSession({ excludedChannels: md.excludedTemperatureChannels || [] });
    this.phase.reset();
    this.sampleIndex = 0;
    this.lostPackets = 0;
    this.lastBasis = null;
    return {
      sessionId: this.session.id,
      load: { ...this.session.load },
      capacityAh,
      nominalCapacityAh,
      initialSoc: { ...this.socState.initial },
      currentSource: { primary, autoFallback },
      switchEvent: previousActive !== primary
        ? { from: previousActive, to: primary, reason: 'session_start', automatic: false, sessionId: this.session.id }
        : null
    };
  }

  /** Jeda sesi: integrasi diputus; selang jeda dicatat 'excluded'. */
  pauseSession() {
    if (!this.session) return false;
    for (const k of ENERGY_CHANNELS) this.integrators[k].markBreak('excluded');
    this.session.paused = true;
    return true;
  }

  resumeSession() {
    if (!this.session) return false;
    for (const k of ENERGY_CHANNELS) this.integrators[k].markBreak('excluded');
    this.session.paused = false;
    return true;
  }

  /** Akhiri sesi; mengembalikan ringkasan akhir (energi lengkap, SoC, termal, fase). */
  stopSession() {
    if (!this.session) return null;
    const summary = this.getSessionSummary();
    this.session = null;
    this.integrators = null;
    this.socState = null;
    this.initialVoltage = null;
    this.thermal.endSession();
    this.phase.reset();
    return summary;
  }

  /** Ringkasan sesi saat ini (snapshot integrator lengkap, tanpa mengubah state). */
  getSessionSummary() {
    if (!this.session) return null;
    const energy = {};
    for (const k of ENERGY_CHANNELS) energy[k] = this.integrators[k].snapshot();
    return {
      sessionId: this.session.id,
      startedAtMs: this.session.startedAtMs,
      paused: this.session.paused,
      samples: this.sampleIndex,
      lostPackets: this.lostPackets,
      load: { ...this.session.load },
      capacityAh: this.session.capacityAh,
      nominalCapacityAh: this.session.nominalCapacityAh,
      initialSoc: { ...this.socState.initial },
      initialVoltage: { ...this.initialVoltage },
      currentSource: { primary: this.selector.primary, active: this.selector.active, autoFallback: this.selector.autoFallback },
      calibrations: this.getCalibrations(),
      energy,
      thermal: this.thermal.summary(),
      phaseDurationsS: this.phase.durationsS()
    };
  }

  /** Ganti sumber arus utama (manual). */
  setPrimarySource(source, reason = 'manual') {
    if (!SOURCES.includes(source)) throw new RangeError(`sumber arus tidak dikenal: ${source} (ina|bms|reference)`);
    const ev = this.selector.setPrimary(source, reason);
    return ev ? { ...ev, tMs: this.lastTMs, sessionId: this.session ? this.session.id : null } : null;
  }

  setAutoFallback(enabled) {
    const ev = this.selector.setAutoFallback(enabled);
    return ev ? { ...ev, tMs: this.lastTMs, sessionId: this.session ? this.session.id : null } : null;
  }

  /**
   * Marker operator beban. Dipakai fase pada sampel berikutnya dan dikembalikan
   * untuk dicatat pemanggil (session_events / mesin alarm).
   */
  markLoad(state, note = '') {
    if (state !== 'connected' && state !== 'disconnected') {
      throw new RangeError(`marker beban tidak dikenal: ${state} (connected|disconnected)`);
    }
    this.phase.mark(state);
    return {
      kind: state === 'connected' ? 'load_connected' : 'load_disconnected',
      note: typeof note === 'string' ? note : '',
      tMs: this.lastTMs,
      sampleIndex: this.session ? this.sampleIndex : null,
      sessionId: this.session ? this.session.id : null
    };
  }

  /** Cabut status suspect kanal suhu (keputusan operator, berlaku sampai sesi baru). */
  clearTemperatureSuspect(channel) {
    return this.thermal.clearSuspect(channel);
  }

  /**
   * Proses satu NormalizedSample.
   * @param {object} sample  NormalizedSample (v: 2)
   * @param {object} [ctx]   { linkStatus, dbOk }
   * @returns {{processed:object, switchEvent:(object|null), loadTransition:(object|null)}}
   */
  process(sample, ctx = {}) {
    if (!sample || typeof sample !== 'object' || sample.v !== 2) {
      throw new TypeError('Processor.process: NormalizedSample v2 wajib diisi');
    }
    const cfg = this.config;
    const session = this.session;
    const sFlags = sample.flags || {};
    const readOnly = sFlags.outOfOrder === true;
    const warnings = Array.isArray(sample.warnings) ? sample.warnings.slice() : [];
    const flags = warnings.map((w) => w.code);
    const legacy = sample.legacy || null;
    const tMs = sample.tMs;

    // 1. Arus -------------------------------------------------------------------
    const cur = sample.current || {};
    const channels = buildChannels({ ina: cur.inaRaw, bms: cur.bmsRaw, reference: cur.reference }, this.calibrations);
    let sel;
    if (readOnly) {
      const src = this.selector.active;
      sel = { value: measuredValue(channels, src), source: src, fallbackActive: src !== this.selector.primary, switchEvent: null };
    } else {
      sel = this.selector.select(channels);
    }
    const iSel = sel.value;
    if (sel.fallbackActive) flags.push('current_fallback_active');
    if (channels.inaCalibrated === null) flags.push('current_ina_unavailable');
    if (channels.bmsCalibrated === null) flags.push('current_bms_unavailable');

    // 2. Tegangan ---------------------------------------------------------------
    const packIna = finite(sample.pack && sample.pack.voltageIna);
    const packBms = finite(sample.pack && sample.pack.cellSumBms);
    let packSelected = null;
    let packSelectedSource = null;
    if (packIna !== null) {
      packSelected = packIna;
      packSelectedSource = 'ina';
    } else if (packBms !== null) {
      packSelected = packBms;
      packSelectedSource = 'bms_cell_sum';
      flags.push('pack_voltage_from_cells');
    }
    const cellsIn = Array.isArray(sample.cells) ? sample.cells : [];
    const cellStats = cellStatistics(cellsIn);

    // 3. Status beban -------------------------------------------------------------
    const load = readOnly ? this.loadState.peek(iSel) : this.loadState.update(iSel);
    const isRest = load.state === 'INACTIVE' || (load.state === 'UNKNOWN' && load.instant === 'INACTIVE');

    // 4. Model beban (teoritis hanya dengan sesi dan beban ACTIVE) -------------------
    const model = session ? session.load : null;
    const capacityAh = session ? session.capacityAh : positive(cfg.battery && cfg.battery.effectiveCapacityAh);
    let theoA = null;
    let theoW = null;
    let devA = null;
    let devPct = null;
    let cRateTheo = null;
    if (session && load.state === 'ACTIVE') {
      if (model.equivalentOhm !== null) {
        const th = loadModel.theoreticalAt(packSelected, model.equivalentOhm);
        if (th.currentA !== null) {
          theoA = -th.currentA;
          theoW = -th.powerW;
          const d = loadModel.deviation(iSel, theoA);
          devA = d.absolute;
          devPct = d.percent;
          cRateTheo = loadModel.cRate(theoA, capacityAh);
        }
      } else {
        flags.push('load_model_unavailable');
      }
    }
    const cRateActual = loadModel.cRate(iSel, capacityAh);
    const apparentOhmIna = loadModel.apparentResistance(packSelected, channels.inaCalibrated, APPARENT_R_MIN_CURRENT_A);
    const apparentOhmBms = loadModel.apparentResistance(packSelected, channels.bmsCalibrated, APPARENT_R_MIN_CURRENT_A);

    // 5. Daya ----------------------------------------------------------------------
    const selectedW = packSelected !== null && iSel !== null ? packSelected * iSel : null;

    // 6. Energi --------------------------------------------------------------------
    let energy = { selected: nullEnergyChannel(), ina: nullEnergyChannel(), bms: nullEnergyChannel() };
    let integrationStatus = null;
    let integrated = false;
    if (session) {
      if (!readOnly && !session.paused) {
        const basisChanged = this.lastBasis !== null && sample.timeBasis !== this.lastBasis;
        if (sample.deviceRebooted === true || basisChanged) {
          for (const k of ENERGY_CHANNELS) this.integrators[k].markBreak('missing');
        }
        const r = this.integrators.selected.update(tMs, iSel, packSelected);
        this.integrators.ina.update(tMs, channels.inaCalibrated, packSelected);
        this.integrators.bms.update(tMs, channels.bmsCalibrated, packSelected);
        integrationStatus = r.status;
        integrated = r.status === 'integrated';
        if (r.status === 'gap') flags.push('integration_gap');
        else if (r.status === 'after_break') flags.push('integration_resumed');
      } else if (session.paused) {
        flags.push('session_paused');
      }
      energy = {
        selected: energyView(this.integrators.selected),
        ina: energyView(this.integrators.ina),
        bms: energyView(this.integrators.bms)
      };
    }
    if (!readOnly) this.lastBasis = sample.timeBasis;

    // 7. SoC -------------------------------------------------------------------------
    const bmsSocPct = finite(sample.bms && sample.bms.socPct);
    let soc;
    if (session) {
      const st = this.socState;
      if (st.initial.method === 'unknown' && bmsSocPct !== null && !readOnly) {
        // SoC BMS dipakai sebagai SoC awal hanya bila belum ada muatan yang mengalir.
        const e = energy.selected;
        const flowed = e.ahDischarge !== null && (e.ahDischarge + e.ahCharge) > 1e-9;
        if (!flowed) st.initial = socDomain.resolveInitialSoc({ bmsPct: bmsSocPct });
      }
      const cc = (e) => (e.ahDischarge === null ? null : socDomain.coulombCountingSoc({
        initialSocPct: st.initial.pct, capacityAh: st.capacityAh, ahDischarge: e.ahDischarge, ahCharge: e.ahCharge
      }));
      const sSel = cc(energy.selected);
      const sIna = cc(energy.ina);
      const sBms = cc(energy.bms);
      soc = {
        bmsPct: bmsSocPct,
        ccSelectedPct: sSel ? sSel.socPct : null,
        ccInaPct: sIna ? sIna.socPct : null,
        ccBmsPct: sBms ? sBms.socPct : null,
        estimatedPct: sSel ? sSel.socPct : null,
        dodPct: sSel ? sSel.dodPct : null,
        sessionDodPct: sSel ? sSel.sessionDodPct : null,
        deltaSocPct: sSel ? sSel.deltaSocPct : null,
        remainingAh: sSel ? sSel.remainingAh : null,
        dischargedAh: sSel ? sSel.dischargedAh : null,
        initialPct: st.initial.pct,
        initialMethod: st.initial.method,
        basis: st.initial.pct === null ? 'relative' : 'absolute',
        outOfRange: sSel ? sSel.outOfRange : false,
        capacityAh: st.capacityAh
      };
      if (soc.outOfRange) flags.push('soc_out_of_range');
    } else {
      soc = {
        bmsPct: bmsSocPct,
        ccSelectedPct: null,
        ccInaPct: null,
        ccBmsPct: null,
        estimatedPct: null,
        dodPct: null,
        sessionDodPct: null,
        deltaSocPct: null,
        remainingAh: null,
        dischargedAh: null,
        initialPct: null,
        initialMethod: null,
        basis: null,
        outOfRange: null,
        capacityAh: null
      };
    }

    // 8. Termal ------------------------------------------------------------------------
    const thermal = this.thermal.update({ temperatures: sample.temperatures, tMs, isRest, readOnly });
    if (thermal.suspect.some(Boolean)) flags.push('temp_suspect');
    if (thermal.excluded.some(Boolean)) flags.push('temp_excluded');
    if (thermal.status === 'PARTIAL') flags.push('thermal_partial');
    else if (thermal.status === 'UNAVAILABLE') flags.push('thermal_unavailable');

    // 9. Fase ----------------------------------------------------------------------------
    const phase = session ? this.phase.update({ load, tMs, readOnly }) : null;

    // Penghitung sesi.
    let sampleIndex = null;
    let elapsedS = null;
    if (session) {
      sampleIndex = this.sampleIndex++;
      if (session.startedAtMs === null && isFiniteNumber(tMs)) session.startedAtMs = tMs;
      elapsedS = isFiniteNumber(tMs) && session.startedAtMs !== null ? (tMs - session.startedAtMs) / 1000 : null;
      if (!readOnly && sampleIndex > 0 && Number.isInteger(sFlags.seqGap) && sFlags.seqGap > 0) {
        this.lostPackets += sFlags.seqGap;
      }
      if (this.initialVoltage.valueV === null && packSelected !== null && !readOnly) {
        this.initialVoltage = {
          valueV: packSelected, source: 'auto_first_sample', sampleIndex, voltageSource: packSelectedSource
        };
      }
    }
    if (!readOnly && isFiniteNumber(tMs)) this.lastTMs = tMs;

    // 10. Komunikasi ------------------------------------------------------------------------
    const link = ctx && ctx.linkStatus ? ctx.linkStatus : null;
    let mqtt;
    if (link && link.transport && link.transport !== 'mqtt') mqtt = null;
    else if (link) mqtt = link.stale ? 'STALE' : link.state === 'ONLINE' ? 'OK' : 'DISCONNECTED';
    else mqtt = sample.source === 'serial' ? null : 'UNKNOWN';
    const bmsHasData = channels.bmsRaw !== null || (sample.bms && sample.bms.alarmValid === true) ||
      (sample.cellVoltageSource === 'bms' && cellStats.validCount > 0);
    const comms = {
      mqtt,
      can: sample.canConnected === true ? 'OK' : sample.canConnected === false ? 'DISCONNECTED' : 'UNKNOWN',
      bms: bmsHasData ? 'OK' : 'NO_DATA',
      ina: packIna !== null && channels.inaRaw !== null ? 'OK' : 'INVALID',
      db: ctx && ctx.dbOk === true ? 'OK' : ctx && ctx.dbOk === false ? 'ERROR' : null,
      packetRateHz: link && isFiniteNumber(link.rateHz) ? link.rateHz : null,
      freshnessMs: isFiniteNumber(sample.receivedMs) && isFiniteNumber(tMs) ? Math.max(0, sample.receivedMs - tMs) : null,
      lostPackets: session ? this.lostPackets : null
    };

    // 11. Kualitas -----------------------------------------------------------------------------
    const quality = evaluateQuality({ flags, currentSelected: iSel, packSelected });

    // ---- Rakit ProcessedSample ----------------------------------------------------------------
    const nodeUncertain = sample.cellVoltageSource === 'ina_nodes' && cfg.derived;
    const cells = cellsIn.map((c, i) => ({
      index: c.index,
      voltage: c.valid ? c.voltage : null,
      voltageValid: Boolean(c.valid),
      temperature: thermal.values[i] ?? null,
      temperatureValid: Boolean(thermal.valid[i] && !thermal.excluded[i]),
      temperatureSuspect: Boolean(thermal.suspect[i]),
      temperatureExcluded: Boolean(thermal.excluded[i]),
      nodeVoltage: legacy && legacy.nodeVoltage ? finite(legacy.nodeVoltage[i]) : null,
      channelCurrent: legacy && legacy.channelCurrent ? finite(legacy.channelCurrent[i]) : null,
      bmsVoltage: legacy && legacy.bmsVoltage ? finite(legacy.bmsVoltage[i]) : null,
      bmsDeviation: legacy && legacy.bmsDeviation ? finite(legacy.bmsDeviation[i]) : null
    }));
    const tempValidMask = thermal.valid.reduce((m, ok, i) => (ok ? m | (1 << i) : m), 0);

    let v1VoltageSource = null;
    if (packSelectedSource === 'ina') v1VoltageSource = sample.cellVoltageSource === 'ina_nodes' ? 'ina_nodes' : 'ina_pack';
    else if (packSelectedSource === 'bms_cell_sum') v1VoltageSource = 'cell_sum';

    const processed = {
      // --- kompatibel V1 ---
      seq: sample.seq ?? null,
      tArduino: sample.uptimeMs ?? null,
      tServerMs: tMs,
      source: sample.source,
      deviceId: sample.deviceId ?? null,
      cells,
      pack: {
        voltage: packSelected,
        voltageSource: v1VoltageSource,
        current: iSel,
        currentSpread: legacy ? finite(legacy.currentSpread) : null,
        power: selectedW,
        shuntVoltageMv: finite(sample.pack && sample.pack.shuntMv),
        shuntValid: finite(sample.pack && sample.pack.shuntMv) !== null,
        inaPackValid: packIna !== null && channels.inaRaw !== null,
        ahSession: energy.selected.ahDischarge,
        whSession: energy.selected.whDischarge,
        ahArduino: legacy ? finite(legacy.ahArduino) : null,
        whArduino: legacy ? finite(legacy.whArduino) : null,
        ahDeviationPct: null,
        socIndicative: soc.estimatedPct,
        valid: quality.level !== 'BAD'
      },
      voltage: {
        min: cellStats.cellMin,
        minCell: cellStats.minCell,
        max: cellStats.cellMax,
        maxCell: cellStats.maxCell,
        delta: cellStats.cellDeltaMv === null ? null : cellStats.cellDeltaMv / 1000,
        deltaUncertainty: nodeUncertain ? cfg.derived.deltaVUncertainty : null,
        cellUncertainty: nodeUncertain ? cfg.derived.cellVoltageUncertainty : null
      },
      temp: {
        min: thermal.min,
        minSensor: thermal.minSensor,
        max: thermal.max,
        maxSensor: thermal.maxSensor,
        avg: thermal.avg
      },
      bms: {
        online: bmsHasData && sample.canConnected !== false,
        soc: bmsSocPct,
        current: channels.bmsCalibrated,
        tmin: legacy ? finite(legacy.bmsTmin) : null,
        tmax: legacy ? finite(legacy.bmsTmax) : null,
        statusBits: null,
        alarmBits: sample.bms ? sample.bms.alarmBits ?? null : null,
        alarmValid: Boolean(sample.bms && sample.bms.alarmValid),
        maxDeviationV: legacy ? finite(legacy.maxDeviationV) : null
      },
      arduinoAlarms: legacy && legacy.arduinoAlarms ? { ...legacy.arduinoAlarms } : { ov: null, uv: null, oc: null, ot: null },
      validMask: legacy && legacy.validMask ? { ...legacy.validMask } : { node: 0, temp: tempValidMask, current: 0 },
      loopTimeMs: legacy ? finite(legacy.loopTimeMs) : null,
      warnings,

      // --- V2 ---
      v2: true,
      origin: sample.origin,
      sessionId: session ? session.id : null,
      sampleIndex,
      time: {
        tMs,
        receivedMs: sample.receivedMs,
        basis: sample.timeBasis,
        iso: isFiniteNumber(tMs) ? new Date(tMs).toISOString() : null,
        elapsedS
      },
      voltages: {
        packIna,
        packBms,
        packSelected,
        packSelectedSource,
        cellSum: cellStats.cellSum,
        cellMin: cellStats.cellMin,
        cellMax: cellStats.cellMax,
        cellAvg: cellStats.cellAvg,
        cellDeltaMv: cellStats.cellDeltaMv,
        minCell: cellStats.minCell,
        maxCell: cellStats.maxCell
      },
      current: {
        inaRaw: channels.inaRaw,
        inaCalibrated: channels.inaCalibrated,
        bmsRaw: channels.bmsRaw,
        bmsCalibrated: channels.bmsCalibrated,
        reference: channels.reference,
        theoretical: theoA,
        selected: iSel,
        source: sel.source,
        primarySource: this.selector.primary,
        fallbackActive: sel.fallbackActive,
        differenceInaBms: channels.inaMinusBms,
        deviationTheoreticalA: devA,
        deviationTheoreticalPct: devPct,
        calibrationVersion: { ina: this.calibrations.ina.version, bms: this.calibrations.bms.version },
        shuntMv: finite(sample.pack && sample.pack.shuntMv)
      },
      load: {
        state: load.state,
        instant: load.instant,
        wirewoundCount: model ? model.wirewoundCount : null,
        resistorNominalOhm: model ? model.resistorNominalOhm : null,
        resistorOhmUsed: model ? model.resistorOhmUsed : null,
        equivalentOhm: model ? model.equivalentOhm : null,
        equivalentBasis: model ? model.equivalentBasis : null,
        voltageBasis: loadModel.VOLTAGE_BASIS.PACK_TERMINAL,
        theoreticalCurrentA: theoA,
        theoreticalPowerW: theoW,
        cRateActual,
        cRateTheoretical: cRateTheo,
        apparentOhmIna,
        apparentOhmBms
      },
      power: {
        selectedW,
        inaReportedW: finite(sample.pack && sample.pack.powerInaReportedW),
        theoreticalW: theoW
      },
      energy,
      soc,
      thermal: {
        values: thermal.values,
        valid: thermal.valid,
        suspect: thermal.suspect,
        excluded: thermal.excluded,
        suspectReasons: thermal.suspectReasons,
        min: thermal.min,
        minSensor: thermal.minSensor,
        max: thermal.max,
        maxSensor: thermal.maxSensor,
        avg: thermal.avg,
        delta: thermal.delta,
        rise: session ? thermal.rise : null,
        risePerChannel: session ? thermal.risePerChannel : new Array(thermal.values.length).fill(null),
        maxRateCPerMin: thermal.maxRateCPerMin,
        availableCount: thermal.availableCount,
        status: thermal.status
      },
      alarms: null,
      comms,
      phase,
      quality,
      ingest: {
        bootId: Number.isInteger(sample.bootId) ? sample.bootId : null,
        seqGap: Number.isInteger(sFlags.seqGap) ? sFlags.seqGap : null,
        outOfOrder: readOnly,
        deviceRebooted: sample.deviceRebooted === true,
        cellVoltageSource: sample.cellVoltageSource ?? null
      },
      integration: {
        included: integrated,
        status: integrationStatus
      }
    };

    const switchEvent = sel.switchEvent
      ? { ...sel.switchEvent, tMs, sampleIndex, sessionId: session ? session.id : null }
      : null;
    const loadTransition = load.transition
      ? {
        ...load.transition,
        tMs,
        sampleIndex,
        sessionId: session ? session.id : null,
        currentA: iSel,
        currentSource: sel.source,
        reason: 'auto_detect'
      }
      : null;
    return { processed, switchEvent, loadTransition };
  }

  // ---- persistensi ------------------------------------------------------------------------------

  toState() {
    return {
      v: STATE_VERSION,
      processingVersion: (this.config.meta && this.config.meta.processingVersion) || null,
      session: this.session ? {
        id: this.session.id,
        startedAtMs: this.session.startedAtMs,
        metadata: this.session.metadata,
        load: this.session.load,
        capacityAh: this.session.capacityAh,
        nominalCapacityAh: this.session.nominalCapacityAh,
        paused: this.session.paused
      } : null,
      sampleIndex: this.sampleIndex,
      lostPackets: this.lostPackets,
      integrators: this.integrators
        ? Object.fromEntries(ENERGY_CHANNELS.map((k) => [k, this.integrators[k].toState()]))
        : null,
      selector: this.selector.toState(),
      loadState: this.loadState.toState(),
      phase: this.phase.toState(),
      thermal: this.thermal.toState(),
      soc: this.socState ? { initial: { ...this.socState.initial }, capacityAh: this.socState.capacityAh } : null,
      initialVoltage: this.initialVoltage ? { ...this.initialVoltage } : null,
      lastTMs: this.lastTMs,
      calibrationVersions: { ina: this.calibrations.ina.version, bms: this.calibrations.bms.version }
    };
  }

  /**
   * Pulihkan processor dari toState() (mis. setelah restart server).
   * Integrator dipulihkan dengan putus 'missing' sehingga durasi server mati
   * tercatat sebagai data hilang, bukan dijembatani.
   * @param {object} state
   * @param {object} deps  { config, calibrations, sampleIndex? (lanjutkan indeks dari DB) }
   */
  static fromState(state, deps = {}) {
    if (!state || typeof state !== 'object' || state.v !== STATE_VERSION) {
      throw new Error('Processor.fromState: versi state tidak dikenal');
    }
    const p = new Processor({ config: deps.config, calibrations: deps.calibrations });
    if (state.selector) p.selector = CurrentSelector.fromState(state.selector);
    p.loadState = LoadStateDetector.fromState(state.loadState, loadStateOptions(p.config));
    p.phase = PhaseTracker.fromState(state.phase, phaseOptions(p.config));
    p.thermal = ThermalTracker.fromState(state.thermal, thermalOptions(p.config));
    if (state.session) {
      p.session = { ...state.session, metadata: { ...(state.session.metadata || {}) } };
      p.integrators = {};
      for (const k of ENERGY_CHANNELS) {
        const s = state.integrators && state.integrators[k];
        p.integrators[k] = s ? EnergyIntegrator.fromState(s)
          : new EnergyIntegrator({ ...p._integrationOptions(), label: k });
      }
      p.socState = state.soc
        ? { initial: { ...state.soc.initial }, capacityAh: state.soc.capacityAh }
        : { initial: socDomain.resolveInitialSoc({}), capacityAh: p.session.capacityAh };
      p.initialVoltage = state.initialVoltage ? { ...state.initialVoltage } : { valueV: null, source: 'auto_first_sample' };
    }
    p.sampleIndex = Number.isInteger(deps.sampleIndex) && deps.sampleIndex >= 0 ? deps.sampleIndex
      : (Number.isInteger(state.sampleIndex) ? state.sampleIndex : 0);
    p.lostPackets = Number.isInteger(state.lostPackets) ? state.lostPackets : 0;
    p.lastTMs = finite(state.lastTMs);
    p.lastBasis = null;
    return p;
  }
}

module.exports = {
  Processor,
  STATE_VERSION,
  ENERGY_CHANNELS,
  APPARENT_R_MIN_CURRENT_A,
  deriveLoadModel,
  normalizeCalibrations,
  energyView
};
