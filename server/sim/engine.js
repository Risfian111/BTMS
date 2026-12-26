'use strict';

/**
 * SimulationEngine — inti simulator BTMS V2 (tanpa timer, tanpa I/O).
 *
 * Satu panggilan tick() = satu siklus Mega (default 1 s):
 *   1. majukan fisika selama interval dengan arus awal interval;
 *   2. jalankan linimasa skenario (pelepasan beban otomatis, reboot ESP32);
 *   3. selesaikan rangkaian (I = V_terminal / R_eq bersama model sel);
 *   4. evaluasi proteksi JK BMS (dapat membuka MOSFET → I = 0);
 *   5. baca sensor tiruan (INA226, JK BMS, NTC) dan kodekan seperti firmware;
 *   6. bentuk payload ESP32 (all-or-nothing) lalu terapkan efek jaringan.
 *
 * Engine deterministik untuk seed yang sama dan seluruh state-nya dapat
 * diserialisasi (toState/fromState) untuk persistensi lintas restart server.
 * Semua data yang dihasilkan adalah DATA SIMULASI ("simulated": true).
 */

const { PackModel, LoadBank, ocvFromSoc } = require('./battery-model');
const { Ina226Sim, NtcArraySim } = require('./sensors');
const { JkBmsSim, defaultProtection } = require('./jk-bms');
const { ScenarioCatalog, ScenarioError, inWindow } = require('./scenarios');
const { SeededRandom } = require('./random');
const payloadLib = require('./payload');

const STATE_VERSION = 1;
const MAX_EVENTS = 50;
const ACTIVE_CURRENT_A = 0.5;
/** Uptime ESP32 saat snapshot pertama setelah boot (forensik: ±3.624 ms). */
const BOOT_UPTIME_MS = 3624;

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round = (x, d) => (isNum(x) ? Math.round(x * 10 ** d) / 10 ** d : null);

function emptyCounters() {
  return {
    ticks: 0,
    generated: 0,
    dropped: 0,
    duplicated: 0,
    reordered: 0,
    invalid: 0,
    heartbeats: 0,
    suppressed: { mqtt: 0, can: 0, reboot: 0 },
    fastForwardTicks: 0
  };
}

class SimulationEngine {
  /**
   * @param {object} p
   * @param {object} p.config                 konfigurasi V2 (config/index.js get())
   * @param {number|string} [p.seed=1]
   * @param {string} [p.deviceId='BTMS_SIM']
   * @param {string} [p.scenario]             default config.simulator.defaultScenario
   * @param {object} [p.params]
   * @param {number} [p.wirewoundCount]       default config.simulator.defaultWirewoundCount
   * @param {number} [p.initialSocPct]        default config.simulator.initialSocPct
   */
  constructor({ config, seed = 1, deviceId = payloadLib.SIM_DEVICE_ID, scenario, params, wirewoundCount, initialSocPct } = {}) {
    if (!config) throw new Error('config wajib');
    this.config = config;
    this.n = config.battery.cellCount;
    this.intervalMs = config.simulator.publishIntervalMs;
    this.dtS = this.intervalMs / 1000;
    this.deviceId = deviceId;
    this.catalog = new ScenarioCatalog(config);
    this.rng = new SeededRandom(seed);
    this.counters = emptyCounters();
    this.events = [];
    this.sessionInitialSocPct = isNum(initialSocPct) ? initialSocPct : null;
    this.truth = { dischargedAh: 0, dischargedWh: 0 };
    this.lastCurrentA = 0;
    this.lastPackV = null;
    this.last = null;
    this.device = {
      simMs: 0,
      seq: 0,
      espBootSimMs: this.intervalMs - BOOT_UPTIME_MS,
      rebootUntilSimMs: null,
      nextRebootAtS: Infinity,
      postBootZeroRemaining: 0,
      lastPublishedSeq: null,
      bootCount: 0,
      lastUptimeMs: null
    };
    this.transport = { held: null, cycle: 0, kindIndex: 0 };
    this.loadRuntime = { conductingS: 0, autoDone: false, unloading: null, lastChange: null };
    this.load = new LoadBank({
      count: isNum(wirewoundCount) ? wirewoundCount : config.simulator.defaultWirewoundCount,
      resistorOhm: config.load.resistorNominalOhm,
      maxCount: config.load.maxResistors
    });
    this.bms = new JkBmsSim({ config });
    this.pack = null;
    this.setScenario(scenario || config.simulator.defaultScenario, params || {}, { forcePackRebuild: true });
  }

  // -------------------------------------------------------------------------
  // Skenario & konfigurasi
  // -------------------------------------------------------------------------

  scenarioElapsedS() {
    return (this.device.simMs - this.scenario.startedSimMs) / 1000;
  }

  _initialSocFor(effects) {
    if (effects && effects.pack && isNum(effects.pack.initialSocPct)) return effects.pack.initialSocPct;
    if (isNum(this.sessionInitialSocPct)) return this.sessionInitialSocPct;
    return this.config.simulator.initialSocPct;
  }

  _buildPack(effects) {
    const n = this.n;
    const b = this.config.battery;
    const packFx = effects.pack || {
      socOffsetPct: new Array(n).fill(0), capacityFactor: new Array(n).fill(1), r0Factor: new Array(n).fill(1)
    };
    const soc0 = this._initialSocFor(effects);
    const th = effects.thermal;
    const temp0 = isNum(th.initialTempC) ? th.initialTempC : th.ambientC;
    this.pack = new PackModel({
      cellCount: n,
      capacityAh: packFx.capacityFactor.map((f) => b.effectiveCapacityAh * f),
      socPct: packFx.socOffsetPct.map((o) => clamp(soc0 + o, 0, 100)),
      r0Mohm: packFx.r0Factor.map((f) => b.internalResistanceMohmPerCell * f),
      tempC: temp0,
      coolingWPerK: th.coolingWPerK,
      extraHeatW: th.extraHeatW,
      pathOhm: effects.circuit.pathOhm,
      ambientC: th.ambientC
    });
    // Baterai "baru": status proteksi JK direset.
    this.bms.trip = null;
    this.bms.dischargeOn = true;
    this.bms.timers = { uvS: 0, packUvS: 0, ocS: 0 };
    this.lastCurrentA = 0;
  }

  _applyEffects(effects, { rebuildPack }) {
    const m = effects.measurement;
    if (rebuildPack || !this.pack) {
      this._buildPack(effects);
    } else {
      this.pack.pathOhm = effects.circuit.pathOhm;
      this.pack.setThermal({
        ambientC: effects.thermal.ambientC,
        extraHeatW: effects.thermal.extraHeatW,
        coolingWPerK: effects.thermal.coolingWPerK,
        tempC: isNum(effects.thermal.initialTempC) ? effects.thermal.initialTempC : undefined
      });
    }
    this.load.configure({ cableOhm: effects.circuit.cableOhm });
    this.ina = new Ina226Sim({
      shuntOhm: this.config.current.inaShunt.resistanceOhm,
      gain: m.ina.gain,
      offsetA: m.ina.offsetA,
      noiseA: m.ina.noiseA
    });
    this.ntc = new NtcArraySim({ count: this.n, noiseC: m.ntcNoiseC });
    this.bms.setMeasurement(m.bms);
    this.bms.protection = { ...defaultProtection(this.config), ...effects.protection };
  }

  /**
   * Ganti skenario. Skenario fisik (punya blok pack) memasang pack baru
   * sesuai kondisi awalnya; skenario gangguan mempertahankan state baterai.
   * @returns {{code:string, params:object, packRebuilt:boolean}}
   */
  setScenario(code, params = {}, { forcePackRebuild = false } = {}) {
    const resolved = this.catalog.resolveParams(code, params);
    const effects = this.catalog.buildEffects(code, resolved);
    const rebuild = forcePackRebuild || Boolean(effects.pack);
    const prevCode = this.scenario ? this.scenario.code : null;
    this.scenario = { code, params: resolved, effects, startedSimMs: this.device.simMs };
    this._applyEffects(effects, { rebuildPack: rebuild });
    this.device.nextRebootAtS = effects.device.reboot ? effects.device.reboot.atS : Infinity;
    this.transport = { held: null, cycle: 0, kindIndex: 0 };
    this.loadRuntime = { ...this.loadRuntime, conductingS: 0, autoDone: false, unloading: null };
    const def = this.catalog.get(code);
    this._event('scenario_set', `Skenario simulator: ${def.label}${prevCode && prevCode !== code ? ` (sebelumnya ${prevCode})` : ''}${rebuild ? ' — pack baterai dipasang ulang' : ''}`);
    return { code, params: resolved, packRebuilt: rebuild };
  }

  /**
   * Terapkan metadata sesi (dipanggil core saat sesi dimulai).
   */
  applySession({ wirewoundCount, resistorNominalOhm, resistorMeasuredOhm, measuredEquivalentOhm, initialSocPct } = {}) {
    const notes = [];
    const loadPatch = {};
    if (wirewoundCount !== undefined && wirewoundCount !== null) loadPatch.count = wirewoundCount;
    if (resistorNominalOhm !== undefined && resistorNominalOhm !== null) loadPatch.resistorOhm = resistorNominalOhm;
    if (resistorMeasuredOhm !== undefined) loadPatch.measuredOhm = resistorMeasuredOhm;
    if (measuredEquivalentOhm !== undefined) loadPatch.measuredEquivalentOhm = measuredEquivalentOhm;
    if (Object.keys(loadPatch).length) {
      try {
        this.load.configure(loadPatch);
      } catch (err) {
        throw new ScenarioError(`metadata beban sesi tidak valid: ${err.message}`, 'INVALID_ARGUMENT');
      }
    }
    if (initialSocPct !== undefined && initialSocPct !== null) {
      if (!(isNum(initialSocPct) && initialSocPct >= 0 && initialSocPct <= 100)) {
        throw new ScenarioError('initialSocPct harus 0..100 %', 'INVALID_ARGUMENT');
      }
      this.sessionInitialSocPct = initialSocPct;
      const packFx = this.scenario.effects.pack;
      if (packFx && packFx.lockInitialSoc) {
        notes.push(`SoC awal dikunci skenario ${this.scenario.code} (${packFx.initialSocPct} %); nilai sesi ${initialSocPct} % tidak diterapkan ke baterai simulasi.`);
      } else {
        const offsets = packFx ? packFx.socOffsetPct : new Array(this.n).fill(0);
        this.pack.cells.forEach((c, i) => { c.soc = clamp(initialSocPct + offsets[i], 0, 100) / 100; });
        notes.push(`SoC baterai simulasi disetel ${initialSocPct} % sesuai sesi.`);
      }
    }
    this._event('session_applied', `Metadata sesi diterapkan: N=${this.load.count}, R=${this.load.resistorOhm} ohm`);
    return { load: this.load.describe(), notes };
  }

  // -------------------------------------------------------------------------
  // Kontrol operator
  // -------------------------------------------------------------------------

  control({ action, ...args } = {}) {
    switch (action) {
      case 'load_connect':
        this.load.connected = true;
        this.loadRuntime = { conductingS: 0, autoDone: false, unloading: null, lastChange: { action, simMs: this.device.simMs } };
        this._event('load_connect', `Beban tersambung (N=${this.load.count})`);
        return { load: this.describeLoad() };
      case 'load_disconnect':
        this.load.connected = false;
        this.loadRuntime = { ...this.loadRuntime, unloading: null, lastChange: { action, simMs: this.device.simMs } };
        this._event('load_disconnect', 'Beban dilepas');
        return { load: this.describeLoad() };
      case 'set_wirewound': {
        const count = args.count !== undefined ? args.count : args.wirewoundCount;
        if (count === undefined || count === null) throw new ScenarioError('count (jumlah wirewound) wajib diisi', 'INVALID_ARGUMENT');
        const patch = { count };
        if (args.resistorOhm !== undefined) patch.resistorOhm = args.resistorOhm;
        try {
          this.load.configure(patch);
        } catch (err) {
          throw new ScenarioError(err.message, 'INVALID_ARGUMENT');
        }
        this._event('set_wirewound', `Jumlah wirewound = ${this.load.count}`);
        return { load: this.describeLoad() };
      }
      case 'set_soc': {
        const soc = args.socPct;
        const cell = args.cell === undefined || args.cell === null ? null : args.cell;
        if (cell !== null && !(Number.isInteger(cell) && cell >= 1 && cell <= this.n)) {
          throw new ScenarioError(`cell harus 1..${this.n}`, 'INVALID_ARGUMENT');
        }
        try {
          this.pack.setSocPct(soc, cell);
        } catch (err) {
          throw new ScenarioError(err.message, 'INVALID_ARGUMENT');
        }
        this._event('set_soc', `SoC ${cell === null ? 'semua sel' : `sel ${cell}`} = ${soc} %`);
        return { battery: this.describeBattery() };
      }
      case 'reset_battery':
        this._buildPack(this.scenario.effects);
        this._event('reset_battery', 'Baterai simulasi direset ke kondisi awal skenario');
        return { battery: this.describeBattery() };
      case 'reboot_device': {
        const durationS = args.durationS === undefined ? 4 : args.durationS;
        if (!(isNum(durationS) && durationS >= 1 && durationS <= 600)) throw new ScenarioError('durationS harus 1..600', 'INVALID_ARGUMENT');
        this._startReboot({ durationS, megaReset: Boolean(args.megaReset), postBootZeroCells: Number.isInteger(args.postBootZeroCells) ? args.postBootZeroCells : 0 });
        return { device: this.describeDevice() };
      }
      default:
        throw new ScenarioError(`aksi kontrol tidak dikenal: ${action}`, 'INVALID_ACTION');
    }
  }

  // -------------------------------------------------------------------------
  // Siklus
  // -------------------------------------------------------------------------

  _event(code, message) {
    this.events.push({ simMs: this.device.simMs, code, message });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  _effectiveLoadOhm() {
    const fx = this.scenario.effects.load;
    if (!this.load.connected || fx.blocked || !this.bms.dischargeOn) return null;
    return isNum(fx.equivalentOhmOverride) ? fx.equivalentOhmOverride : this.load.totalOhm();
  }

  _solve() {
    return this.pack.solve(this._effectiveLoadOhm());
  }

  _startReboot({ durationS, megaReset, postBootZeroCells }) {
    const d = this.device;
    d.rebootUntilSimMs = d.simMs + Math.round(durationS * 1000);
    d.espBootSimMs = d.simMs;
    d.postBootZeroRemaining = postBootZeroCells;
    d.bootCount += 1;
    if (megaReset) {
      d.seq = 0;
      this.bms.resetLink();
    }
    this._event('device_reboot', `ESP32 reboot${megaReset ? ' (Mega ikut reset, seq mulai 0)' : ''}: senyap ${durationS} s`);
  }

  _deviceTimeline(t) {
    const d = this.device;
    const rb = this.scenario.effects.device.reboot;
    if (rb && d.rebootUntilSimMs === null && t >= d.nextRebootAtS) {
      this._startReboot(rb);
      d.nextRebootAtS = rb.repeatEveryS > 0 ? d.nextRebootAtS + rb.repeatEveryS : Infinity;
    }
    if (d.rebootUntilSimMs !== null && d.simMs >= d.rebootUntilSimMs) {
      d.rebootUntilSimMs = null;
      this._event('device_boot', 'ESP32 aktif kembali (uptime mulai ulang)');
    }
  }

  _loadAutomation() {
    const fx = this.scenario.effects.load;
    const rt = this.loadRuntime;
    if (!this.load.connected) return;
    if (rt.unloading) {
      if (this.device.simMs >= rt.unloading.nextAtSimMs) {
        const step = rt.unloading.steps.shift();
        if (step === undefined) {
          this.load.connected = false;
          rt.unloading = null;
          rt.lastChange = { action: 'scenario_auto_disconnect', simMs: this.device.simMs };
          this._event('load_auto_disconnect', 'Skenario melepas beban (meniru operator mencabut resistor)');
        } else {
          this.load.configure({ count: step });
          rt.unloading.nextAtSimMs = this.device.simMs + Math.round(fx.stepIntervalS * 1000);
          this._event('load_step', `Skenario mengurangi beban: N=${step}`);
        }
      }
      return;
    }
    if (isNum(fx.autoDisconnectAfterS) && !rt.autoDone && rt.conductingS >= fx.autoDisconnectAfterS) {
      rt.autoDone = true;
      const steps = (fx.unloadSteps || []).filter((c) => c < this.load.count);
      rt.unloading = { steps, nextAtSimMs: this.device.simMs };
      this._loadAutomation();
    }
  }

  _faultState(t) {
    const fx = this.scenario.effects;
    return {
      ina: fx.inaFault && inWindow(t, fx.inaFault.window) ? fx.inaFault.mode : null,
      bmsComm: Boolean(fx.bmsCommFault && inWindow(t, fx.bmsCommFault.window)),
      can: Boolean(fx.canFault && inWindow(t, fx.canFault.window)),
      mqtt: Boolean(fx.mqttOutage && inWindow(t, fx.mqttOutage.window))
    };
  }

  /**
   * Satu siklus Mega.
   * @param {object} [opts]
   * @param {boolean} [opts.emit=true]  false = fast-forward (tanpa sensor/payload)
   * @returns {{messages:Array<{payload:string, kind:string, seq:(number|null)}>, link:string, snapshot:object}}
   */
  tick({ emit = true } = {}) {
    const dt = this.dtS;
    // 1. fisika selama interval [t-1, t] dengan arus awal interval
    this.pack.integrate(dt, this.lastCurrentA);
    if (this.lastCurrentA > 0) {
      this.truth.dischargedAh += (this.lastCurrentA * dt) / 3600;
      if (isNum(this.lastPackV)) this.truth.dischargedWh += (this.lastPackV * this.lastCurrentA * dt) / 3600;
    }
    if (this.lastCurrentA >= ACTIVE_CURRENT_A) this.loadRuntime.conductingS += dt;
    this.device.simMs += this.intervalMs;
    const t = this.scenarioElapsedS();

    // 2. linimasa skenario
    this._loadAutomation();
    this._deviceTimeline(t);

    // 3–4. rangkaian + proteksi JK
    let sol = this._solve();
    const prot = this.bms.evaluateProtection({
      cellV: sol.cellV, currentA: sol.currentA, loadConnected: this.load.connected, dtS: dt, simMs: this.device.simMs
    });
    if (prot) {
      this._event(prot.type === 'trip' ? 'bms_trip' : 'bms_release', prot.message);
      sol = this._solve();
    }
    this.lastCurrentA = sol.currentA;
    this.lastPackV = sol.packV;
    this.bms.record({ currentSignedA: -sol.currentA, cellV: sol.cellV });

    const seq = this.device.seq;
    this.device.seq = (seq + 1) & 0xff;
    const faults = this._faultState(t);
    this.last = { sol, faults, seq, simMs: this.device.simMs };

    if (!emit) {
      this.counters.fastForwardTicks += 1;
      return { messages: [], link: faults.mqtt ? 'disconnected' : 'connected', snapshot: null };
    }
    this.counters.ticks += 1;

    // 5. sensor
    const bmsRead = this.bms.read({
      commOk: !faults.bmsComm,
      simMs: this.device.simMs,
      staleHoldS: this.scenario.effects.bmsCommFault ? this.scenario.effects.bmsCommFault.staleHoldS : 5,
      rng: this.rng
    });
    const inaRead = this.ina.measure({ currentSignedA: -sol.currentA, packV: sol.packV, fault: faults.ina, rng: this.rng });
    const ntcRead = this.ntc.measure({ tempsC: this.pack.cells.map((c) => c.tempC), faults: this.scenario.effects.ntc, rng: this.rng });
    const jitter = this.rng.int(0, this.scenario.effects.device.uptimeJitterMs);
    const uptimeMs = Math.max(0, this.device.simMs - this.device.espBootSimMs + jitter);
    this.device.lastUptimeMs = uptimeMs;
    this.last.readings = { bms: bmsRead, ina: inaRead, ntc: ntcRead, uptimeMs };

    // 6. payload (all-or-nothing) + jaringan
    const messages = [];
    const link = faults.mqtt ? 'disconnected' : 'connected';
    if (this.device.rebootUntilSimMs !== null) {
      this.counters.suppressed.reboot += 1;
      this._dropHeld();
      return { messages, link, snapshot: this.last };
    }
    if (faults.can) {
      if (this.scenario.effects.canFault.heartbeat && !faults.mqtt) {
        const hb = payloadLib.buildHeartbeatObject({
          seq: this.device.lastPublishedSeq === null ? seq : this.device.lastPublishedSeq,
          uptimeMs,
          cellCount: this.n,
          deviceId: this.deviceId
        });
        this.counters.heartbeats += 1;
        messages.push({ payload: payloadLib.serializePayload(hb), kind: 'heartbeat', seq: hb.seq });
      } else {
        this.counters.suppressed[faults.mqtt ? 'mqtt' : 'can'] += 1;
      }
      return { messages, link, snapshot: this.last };
    }

    let cellsMv = bmsRead.cellsMv;
    let cellValid = bmsRead.cellValid;
    if (this.device.postBootZeroRemaining > 0) {
      // Anomali lapangan: sel 0 V setelah boot tetapi bertanda valid.
      cellsMv = new Array(this.n).fill(0);
      cellValid = true;
      this.device.postBootZeroRemaining -= 1;
    }
    const obj = payloadLib.buildPayloadObject({
      seq,
      uptimeMs,
      cellsMv,
      cellValid,
      bmsCurrentMa: bmsRead.currentMa,
      bmsCurrentValid: bmsRead.currentValid,
      packMv: inaRead.packMv,
      packCurrentMa: inaRead.packCurrentMa,
      packPowerW: inaRead.packPowerW,
      inaPackValid: inaRead.inaPackValid,
      shuntCentiMv: inaRead.shuntCentiMv,
      inaShuntValid: inaRead.inaShuntValid,
      alarmBits: bmsRead.alarmBits,
      alarmValid: bmsRead.alarmValid,
      ntcCentiC: ntcRead.centiC,
      ntcMask: ntcRead.mask
    }, { deviceId: this.deviceId });
    this.counters.generated += 1;
    this.device.lastPublishedSeq = seq;

    if (faults.mqtt) {
      this.counters.suppressed.mqtt += 1;
      this._dropHeld();
      return { messages, link, snapshot: this.last };
    }
    this._network(obj, messages);
    return { messages, link, snapshot: this.last };
  }

  _dropHeld() {
    if (this.transport.held) {
      this.counters.dropped += 1;
      this.transport.held = null;
    }
  }

  /** Efek jaringan: invalid, hilang, tertukar, ganda. */
  _network(obj, out) {
    const tr = this.scenario.effects.transport;
    let current = { payload: payloadLib.serializePayload(obj), kind: 'telemetry', seq: obj.seq };
    if (tr.invalid) {
      this.transport.cycle += 1;
      if (this.transport.cycle % tr.invalid.everyN === 0) {
        const kinds = tr.invalid.kinds;
        const kind = kinds[this.transport.kindIndex % kinds.length];
        this.transport.kindIndex += 1;
        this.counters.invalid += 1;
        out.push({ payload: payloadLib.corruptPayload(kind, obj), kind: 'invalid', invalidKind: kind, seq: null });
        if (tr.invalid.mode === 'replace') current = null;
      }
    }
    if (current && this.rng.chance(tr.lossPct / 100)) {
      this.counters.dropped += 1;
      current = null;
    }
    if (this.transport.held) {
      if (current) {
        out.push(current);
        this.counters.reordered += 1;
      }
      out.push({ ...this.transport.held, kind: current ? 'reordered' : 'delayed' });
      this.transport.held = null;
    } else if (current && this.rng.chance(tr.reorderPct / 100)) {
      this.transport.held = current;
      current = null;
    } else if (current) {
      out.push(current);
    }
    if (current && this.rng.chance(tr.duplicatePct / 100)) {
      const idx = out.indexOf(current);
      out.splice(idx + 1, 0, { payload: current.payload, kind: 'duplicate', seq: current.seq });
      this.counters.duplicated += 1;
    }
  }

  /** Majukan fisika n siklus TANPA emisi (downtime server / laptop tidur). */
  fastForward(nTicks) {
    const n = Math.max(0, Math.floor(nTicks));
    for (let i = 0; i < n; i++) this.tick({ emit: false });
    if (n > 0) this._event('fast_forward', `Fisika dimajukan ${n} siklus (${(n * this.dtS).toFixed(0)} s) tanpa emisi`);
    return n;
  }

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  describeLoad() {
    const fx = this.scenario.effects.load;
    const d = this.load.describe();
    const override = isNum(fx.equivalentOhmOverride) ? fx.equivalentOhmOverride : null;
    return {
      ...d,
      equivalentOhm: override !== null ? override : d.equivalentOhm,
      equivalentBasis: override !== null ? 'scenario_override' : d.equivalentBasis,
      scenarioOverrideOhm: override,
      blocked: Boolean(fx.blocked),
      conducting: this._effectiveLoadOhm() !== null,
      conductingS: this.loadRuntime.conductingS,
      autoDisconnectAfterS: isNum(fx.autoDisconnectAfterS) ? fx.autoDisconnectAfterS : null,
      lastChange: this.loadRuntime.lastChange
    };
  }

  describeBattery() {
    const sol = this._solve();
    const cells = this.pack.cells.map((c, i) => ({
      index: c.index,
      socPct: round(c.soc * 100, 3),
      ocvV: round(ocvFromSoc(c.soc), 4),
      voltageV: round(sol.cellV[i], 4),
      tempC: round(c.tempC, 3),
      capacityAh: round(c.capacityAh, 4),
      r0Mohm: round(c.r0Ohm * 1000, 3)
    }));
    const socs = this.pack.cells.map((c) => c.soc * 100);
    return {
      cells,
      socPctAvg: round(socs.reduce((a, b) => a + b, 0) / socs.length, 3),
      socPctMin: round(Math.min(...socs), 3),
      packOcvV: round(this.pack.ocvSum(), 4),
      cellSumV: round(sol.cellSumV, 4),
      packTerminalV: round(sol.packV, 4),
      currentA: round(-sol.currentA, 4),
      powerW: round(-sol.currentA * sol.packV, 3),
      pathOhm: this.pack.pathOhm,
      ambientC: this.pack.ambientC,
      truthDischargedAh: round(this.truth.dischargedAh, 6),
      truthDischargedWh: round(this.truth.dischargedWh, 5)
    };
  }

  describeDevice() {
    const d = this.device;
    return {
      deviceId: this.deviceId,
      nextSeq: d.seq,
      lastPublishedSeq: d.lastPublishedSeq,
      lastUptimeMs: d.lastUptimeMs,
      rebooting: d.rebootUntilSimMs !== null,
      bootCount: d.bootCount,
      simTimeS: d.simMs / 1000
    };
  }

  getStatus() {
    const def = this.catalog.get(this.scenario.code);
    const t = this.scenarioElapsedS();
    const faults = this._faultState(t);
    return {
      simulated: true,
      illustrativeNote: this.config.simulator.ocvNote,
      scenario: { code: def.code, label: def.label, params: this.scenario.params, elapsedS: t },
      load: this.describeLoad(),
      battery: this.describeBattery(),
      bms: {
        dischargeOn: this.bms.dischargeOn,
        alarmBits: this.bms.alarmBits(),
        trip: this.bms.trip ? { ...this.bms.trip } : null,
        protection: { ...this.bms.protection }
      },
      device: this.describeDevice(),
      faults: {
        ina: faults.ina,
        bmsComm: faults.bmsComm,
        can: faults.can,
        mqtt: faults.mqtt,
        ntcInvalidChannels: this.scenario.effects.ntc.invalidChannels.slice(),
        ntcStuck: this.scenario.effects.ntc.stuck
      },
      link: faults.mqtt ? 'disconnected' : 'connected',
      counters: JSON.parse(JSON.stringify(this.counters)),
      events: this.events.slice(-20)
    };
  }

  // -------------------------------------------------------------------------
  // Persistensi
  // -------------------------------------------------------------------------

  toState() {
    return {
      v: STATE_VERSION,
      cellCount: this.n,
      intervalMs: this.intervalMs,
      deviceId: this.deviceId,
      rng: this.rng.toState(),
      scenario: { code: this.scenario.code, params: this.scenario.params, startedSimMs: this.scenario.startedSimMs },
      pack: this.pack.toState(),
      load: this.load.toState(),
      loadRuntime: this.loadRuntime,
      bms: this.bms.toState(),
      device: { ...this.device, nextRebootAtS: Number.isFinite(this.device.nextRebootAtS) ? this.device.nextRebootAtS : null },
      transport: this.transport,
      counters: this.counters,
      events: this.events,
      truth: this.truth,
      lastCurrentA: this.lastCurrentA,
      lastPackV: this.lastPackV,
      sessionInitialSocPct: this.sessionInitialSocPct
    };
  }

  /**
   * Pulihkan engine dari state. Melempar Error bila state tidak cocok dengan
   * konfigurasi aktif (jumlah sel / interval) atau rusak.
   */
  static fromState(state, { config }) {
    if (!state || state.v !== STATE_VERSION) throw new Error('versi state simulator tidak dikenal');
    if (state.cellCount !== config.battery.cellCount) throw new Error('jumlah sel pada state berbeda dengan konfigurasi');
    if (state.intervalMs !== config.simulator.publishIntervalMs) throw new Error('interval publish pada state berbeda dengan konfigurasi');
    const e = Object.create(SimulationEngine.prototype);
    e.config = config;
    e.n = config.battery.cellCount;
    e.intervalMs = config.simulator.publishIntervalMs;
    e.dtS = e.intervalMs / 1000;
    e.deviceId = state.deviceId || payloadLib.SIM_DEVICE_ID;
    e.catalog = new ScenarioCatalog(config);
    e.rng = SeededRandom.fromState(state.rng);
    e.counters = { ...emptyCounters(), ...state.counters, suppressed: { ...emptyCounters().suppressed, ...(state.counters && state.counters.suppressed) } };
    e.events = Array.isArray(state.events) ? state.events.slice(-MAX_EVENTS) : [];
    e.sessionInitialSocPct = isNum(state.sessionInitialSocPct) ? state.sessionInitialSocPct : null;
    e.truth = { dischargedAh: 0, dischargedWh: 0, ...state.truth };
    e.lastCurrentA = isNum(state.lastCurrentA) ? state.lastCurrentA : 0;
    e.lastPackV = isNum(state.lastPackV) ? state.lastPackV : null;
    e.last = null;
    e.device = { ...state.device, nextRebootAtS: isNum(state.device.nextRebootAtS) ? state.device.nextRebootAtS : Infinity };
    e.transport = { held: null, cycle: 0, kindIndex: 0, ...state.transport };
    e.loadRuntime = { conductingS: 0, autoDone: false, unloading: null, lastChange: null, ...state.loadRuntime };
    e.load = LoadBank.fromState(state.load);
    e.bms = JkBmsSim.fromState(state.bms, config);
    e.pack = PackModel.fromState(state.pack);
    const resolved = e.catalog.resolveParams(state.scenario.code, state.scenario.params);
    const effects = e.catalog.buildEffects(state.scenario.code, resolved);
    e.scenario = { code: state.scenario.code, params: resolved, effects, startedSimMs: state.scenario.startedSimMs };
    // Sensor dibangun ulang dari effects (tanpa state internal selain RNG).
    const m = effects.measurement;
    e.ina = new Ina226Sim({ shuntOhm: config.current.inaShunt.resistanceOhm, gain: m.ina.gain, offsetA: m.ina.offsetA, noiseA: m.ina.noiseA });
    e.ntc = new NtcArraySim({ count: e.n, noiseC: m.ntcNoiseC });
    return e;
  }
}

module.exports = { SimulationEngine, STATE_VERSION, BOOT_UPTIME_MS, ACTIVE_CURRENT_A };
