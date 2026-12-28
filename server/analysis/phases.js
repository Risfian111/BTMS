'use strict';

/**
 * Fase pengujian dan langkah beban.
 *
 * 1. Bila kolom `phase` tersimpan (baris V2 dari processor), nilai itu dipakai.
 * 2. Untuk baris lama (phase NULL) fase dihitung ulang dari arus terukur
 *    dengan aturan berikut (lihat docs/DATA_PROCESSING_METHOD.md):
 *      - arus deteksi = current_selected ?? INA cal ?? INA raw ?? BMS cal ?? BMS raw
 *        (hanya untuk mendeteksi beban, bukan untuk pengukuran);
 *      - beban TERSAMBUNG bila I <= -load.activeCurrentThresholdA selama
 *        load.activeDebounceSamples sampel berturut-turut. Sampel pertama
 *        run tersebut = LOAD_CONNECTED, sisanya ACTIVE_DISCHARGE;
 *      - beban TERLEPAS bila I > -load.inactiveCurrentThresholdA (histeresis)
 *        selama activeDebounceSamples sampel; run tersebut = LOAD_DISCONNECTED,
 *        sampel diam berikutnya = RECOVERY (relaksasi) sampai beban berikutnya;
 *      - sebelum beban pertama = REST_BEFORE; arus tidak tersedia = INVALID;
 *        arus charge >= ambang aktif pada uji discharge = INVALID (alasan
 *        'charge_current'), karena beban resistif tidak dapat mengisi baterai.
 * 3. Langkah beban (mis. S04/S05: N~2 -> N~4 -> N~6 dalam satu sesi)
 *    dideteksi dari resistansi semu R = V/|I| yang konstan per langkah.
 *    N efektif = R_nominal / R_semu dilaporkan per kanal sebagai ESTIMASI
 *    berlabel; jumlah wirewound sesi TIDAK pernah ditetapkan otomatis.
 */

const statistics = require('../domain/statistics');

const PHASES = Object.freeze({
  REST_BEFORE: 'REST_BEFORE',
  LOAD_CONNECTED: 'LOAD_CONNECTED',
  ACTIVE_DISCHARGE: 'ACTIVE_DISCHARGE',
  LOAD_DISCONNECTED: 'LOAD_DISCONNECTED',
  RECOVERY: 'RECOVERY',
  INVALID: 'INVALID'
});

const PHASE_LIST = Object.freeze(Object.values(PHASES));

const PHASE_LABEL = Object.freeze({
  REST_BEFORE: 'Diam sebelum beban',
  LOAD_CONNECTED: 'Beban tersambung (transisi)',
  ACTIVE_DISCHARGE: 'Discharge aktif',
  LOAD_DISCONNECTED: 'Beban dilepas (transisi)',
  RECOVERY: 'Pemulihan (diam setelah beban)',
  INVALID: 'Data tidak valid'
});

const LOADED = new Set([PHASES.LOAD_CONNECTED, PHASES.ACTIVE_DISCHARGE]);
const RESTING = new Set([PHASES.REST_BEFORE, PHASES.RECOVERY]);

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

/** Parameter dari konfigurasi (dengan nilai bawaan aman bila kunci tidak ada). */
function phaseParams(config = {}) {
  const load = config.load || {};
  const an = config.analysis || {};
  const integ = config.integration || {};
  const step = an.loadStep || {};
  const steady = an.steadyWindow || {};
  return {
    activeA: isNum(load.activeCurrentThresholdA) ? load.activeCurrentThresholdA : 0.5,
    inactiveA: isNum(load.inactiveCurrentThresholdA) ? load.inactiveCurrentThresholdA : 0.3,
    debounce: Math.max(1, Number.isInteger(load.activeDebounceSamples) ? load.activeDebounceSamples : 2),
    restA: isNum(an.restCurrentA) ? an.restCurrentA : 0.3,
    recoveryWindowS: isNum(an.recoveryWindowS) ? an.recoveryWindowS : 600,
    maxGapMs: isNum(integ.maxGapMs) ? integ.maxGapMs : 5000,
    // Deteksi langkah beban (bawaan analisis; usulan kunci config.analysis.loadStep).
    stepMinRelativeChange: isNum(step.minRelativeChange) ? step.minRelativeChange : 0.1,
    stepConfirmSamples: Number.isInteger(step.confirmSamples) ? step.confirmSamples : 2,
    stepMinSamples: Number.isInteger(step.minSamples) ? step.minSamples
      : (Number.isInteger(steady.minSamples) ? steady.minSamples : 5),
    stepMinCurrentA: isNum(step.minCurrentA) ? step.minCurrentA
      : (isNum(config.current && config.current.comparisonMinCurrentA) ? config.current.comparisonMinCurrentA : 1)
  };
}

/** Arus deteksi beban per sampel (bukan pengukuran pilihan). */
function detectionCurrent(ds, k) {
  const c = ds.cols;
  const order = [c.iSelected, c.iInaCal, c.iInaRaw, c.iBmsCal, c.iBmsRaw];
  for (const arr of order) {
    if (arr && isNum(arr[k])) return arr[k];
  }
  return null;
}

/**
 * Klasifikasi fase hitung ulang dari arus (offline, retroaktif dalam run debounce).
 * @param {number[]} current  arus deteksi per sampel (null = tidak ada)
 * @param {object} p          phaseParams
 * @returns {{ phase:string[], reasons:(string|null)[] }}
 */
function classifyFromCurrent(current, p) {
  const n = current.length;
  const phase = new Array(n).fill(null);
  const reasons = new Array(n).fill(null);
  let loaded = false;
  let everLoaded = false;
  let run = []; // indeks run kandidat (on saat unloaded, off saat loaded)

  for (let k = 0; k < n; k++) {
    const i = current[k];
    if (!isNum(i)) {
      phase[k] = PHASES.INVALID;
      reasons[k] = 'no_current';
      continue;
    }
    if (!loaded) {
      if (i >= p.activeA) {
        // Arus charge pada uji discharge resistif: tidak masuk fase discharge.
        phase[k] = PHASES.INVALID;
        reasons[k] = 'charge_current';
        run = [];
        continue;
      }
      phase[k] = everLoaded ? PHASES.RECOVERY : PHASES.REST_BEFORE;
      if (i <= -p.activeA) {
        run.push(k);
        if (run.length >= p.debounce) {
          const nConnected = Math.max(1, p.debounce - 1);
          run.forEach((idx, j) => {
            phase[idx] = j < nConnected ? PHASES.LOAD_CONNECTED : PHASES.ACTIVE_DISCHARGE;
          });
          if (run.length === 1) phase[run[0]] = PHASES.LOAD_CONNECTED;
          loaded = true;
          everLoaded = true;
          run = [];
        }
      } else {
        run = [];
      }
    } else {
      phase[k] = PHASES.ACTIVE_DISCHARGE;
      if (i > -p.inactiveA) {
        run.push(k);
        if (run.length >= p.debounce) {
          run.forEach((idx) => { phase[idx] = PHASES.LOAD_DISCONNECTED; });
          loaded = false;
          run = [];
        }
      } else {
        run = [];
      }
    }
  }
  return { phase, reasons };
}

/** Bagi deret fase menjadi segmen bersambung. */
function buildSegments(ds, phase) {
  const segs = [];
  const t = ds.t;
  let cur = null;
  for (let k = 0; k < phase.length; k++) {
    if (!cur || cur.phase !== phase[k]) {
      if (cur) segs.push(cur);
      cur = { phase: phase[k], startIdx: k, endIdx: k, startMs: t[k], endMs: t[k] };
    } else {
      cur.endIdx = k;
      cur.endMs = t[k];
    }
  }
  if (cur) segs.push(cur);
  for (const s of segs) {
    s.n = s.endIdx - s.startIdx + 1;
    s.label = PHASE_LABEL[s.phase] || s.phase;
  }
  return segs;
}

/**
 * Durasi per fase: interval t[k]..t[k+1] dihitung untuk fase sampel k,
 * kecuali interval > maxGapMs yang dicatat sebagai celah (tidak masuk fase).
 */
function phaseDurations(ds, phase, maxGapMs) {
  const per = {};
  for (const ph of PHASE_LIST) per[ph] = { n: 0, durationS: 0 };
  per.UNKNOWN = { n: 0, durationS: 0 };
  let gapS = 0;
  let gapCount = 0;
  const t = ds.t;
  for (let k = 0; k < phase.length; k++) {
    const key = per[phase[k]] ? phase[k] : 'UNKNOWN';
    per[key].n++;
    if (k + 1 < phase.length) {
      const dt = t[k + 1] - t[k];
      if (dt > maxGapMs) {
        gapS += dt / 1000;
        gapCount++;
      } else if (dt > 0) {
        per[key].durationS += dt / 1000;
      }
    }
  }
  return { perPhase: per, gapS, gapCount };
}

/**
 * Tentukan fase seluruh dataset.
 * @returns {{ phase:string[], computed:string[], reasons:(string|null)[], source:'stored'|'recomputed'|'mixed'|'none',
 *   storedCount:number, segments:object[], loadStartIdx:number|null, loadEndIdx:number|null,
 *   loadOffEvents:object[], atRest:boolean[], detection:number[], params:object, durations:object }}
 */
function computePhases(ds, config) {
  const p = phaseParams(config);
  const n = ds.n;
  const detection = new Array(n);
  for (let k = 0; k < n; k++) detection[k] = detectionCurrent(ds, k);
  const { phase: computed, reasons } = classifyFromCurrent(detection, p);

  const stored = ds.cols.phaseStored || [];
  const phase = new Array(n);
  let storedCount = 0;
  for (let k = 0; k < n; k++) {
    const s = stored[k];
    if (typeof s === 'string' && PHASES[s]) {
      phase[k] = s;
      storedCount++;
    } else {
      phase[k] = computed[k];
    }
  }
  let source = 'none';
  if (n > 0) source = storedCount === n ? 'stored' : (storedCount === 0 ? 'recomputed' : 'mixed');

  const atRest = detection.map((i) => isNum(i) && Math.abs(i) < p.restA);

  let loadStartIdx = null;
  let loadEndIdx = null;
  for (let k = 0; k < n; k++) {
    if (LOADED.has(phase[k])) {
      if (loadStartIdx === null) loadStartIdx = k;
      loadEndIdx = k;
    }
  }

  // Peristiwa lepas beban: transisi dari fase berbeban ke LOAD_DISCONNECTED.
  const loadOffEvents = [];
  let lastLoaded = null;
  for (let k = 0; k < n; k++) {
    if (LOADED.has(phase[k])) lastLoaded = k;
    else if (phase[k] === PHASES.LOAD_DISCONNECTED && lastLoaded !== null &&
             (k === 0 || phase[k - 1] !== PHASES.LOAD_DISCONNECTED)) {
      loadOffEvents.push({ lastLoadedIdx: lastLoaded, firstOffIdx: k, tOffMs: ds.t[k], tLastLoadedMs: ds.t[lastLoaded] });
      lastLoaded = null;
    }
  }

  return {
    phase,
    computed,
    reasons,
    source,
    storedCount,
    segments: buildSegments(ds, phase),
    loadStartIdx,
    loadEndIdx,
    loadOffEvents,
    atRest,
    detection,
    params: p,
    durations: phaseDurations(ds, phase, p.maxGapMs)
  };
}

function median(values) {
  return statistics.median(values);
}

/**
 * Deteksi langkah beban di dalam fase berbeban berdasarkan resistansi semu
 * R = V / |I| (arus deteksi). Perubahan relatif > stepMinRelativeChange yang
 * bertahan >= stepConfirmSamples sampel memulai langkah baru; lonjakan satu
 * sampel ditolak sebagai transien.
 *
 * @param {object} ds
 * @param {object} phases   hasil computePhases
 * @param {object} opts     { steadyMask:boolean[], resistorNominalOhm:number, config }
 */
function detectLoadSteps(ds, phases, opts = {}) {
  const p = phases.params;
  const n = ds.n;
  const v = ds.derived.loadVoltage;
  const det = phases.detection;
  const r = new Array(n).fill(null);
  for (let k = 0; k < n; k++) {
    if (!LOADED.has(phases.phase[k])) continue;
    const i = det[k];
    if (isNum(v[k]) && isNum(i) && Math.abs(i) >= p.stepMinCurrentA && v[k] > 0) r[k] = v[k] / Math.abs(i);
  }

  const steps = [];
  let cur = null;
  let cand = [];
  let prevLoadedIdx = null;

  const closeStep = () => {
    if (cur) steps.push(cur);
    cur = null;
  };
  const openStep = (startIdx, recent) => {
    cur = { startIdx, endIdx: startIdx, recent: recent.slice(-5), rejected: [] };
  };

  for (let k = 0; k < n; k++) {
    if (!LOADED.has(phases.phase[k])) {
      // Fase lain memutus langkah (beban dilepas).
      if (phases.phase[k] !== PHASES.INVALID) {
        if (cur) { cur.rejected.push(...cand.map((c) => c.k)); }
        cand = [];
        closeStep();
      }
      continue;
    }
    // Celah waktu besar juga memutus langkah.
    if (prevLoadedIdx !== null && ds.t[k] - ds.t[prevLoadedIdx] > p.maxGapMs && cur) {
      cand = [];
      closeStep();
    }
    prevLoadedIdx = k;
    const rk = r[k];
    if (!isNum(rk)) {
      if (cur) cur.endIdx = k;
      continue;
    }
    if (!cur) {
      openStep(k, [rk]);
      continue;
    }
    const ref = median(cur.recent);
    const rel = Math.abs(rk - ref) / ref;
    if (rel > p.stepMinRelativeChange) {
      if (cand.length && Math.abs(rk - cand[0].r) / cand[0].r > p.stepMinRelativeChange) {
        // Kandidat tidak konsisten satu sama lain: mulai ulang kandidat.
        cur.rejected.push(...cand.map((c) => c.k));
        cand = [];
      }
      cand.push({ k, r: rk });
      if (cand.length >= p.stepConfirmSamples) {
        cur.endIdx = cand[0].k - 1;
        closeStep();
        openStep(cand[0].k, cand.map((c) => c.r));
        cur.endIdx = k;
        cand = [];
      }
    } else {
      if (cand.length) cur.rejected.push(...cand.map((c) => c.k));
      cand = [];
      cur.recent.push(rk);
      if (cur.recent.length > 5) cur.recent.shift();
      cur.endIdx = k;
    }
  }
  if (cur && cand.length) cur.rejected.push(...cand.map((c) => c.k));
  closeStep();

  const rNom = opts.resistorNominalOhm;
  const steady = opts.steadyMask || [];
  const c = ds.cols;
  const out = steps.map((s, idx) => {
    const rejected = new Set(s.rejected);
    const idxs = [];
    for (let k = s.startIdx; k <= s.endIdx; k++) if (LOADED.has(phases.phase[k]) && !rejected.has(k)) idxs.push(k);
    let used = idxs.filter((k) => steady[k]);
    const steadyBasis = used.length > 0;
    if (!steadyBasis) used = idxs;
    const rIna = [];
    const rBms = [];
    const ratio = [];
    const vv = [];
    const iIna = [];
    const iBms = [];
    for (const k of used) {
      const ina = isNum(c.iInaCal[k]) ? c.iInaCal[k] : c.iInaRaw[k];
      const bms = isNum(c.iBmsCal[k]) ? c.iBmsCal[k] : c.iBmsRaw[k];
      const vk = v[k];
      if (isNum(vk)) vv.push(vk);
      if (isNum(ina)) iIna.push(ina);
      if (isNum(bms)) iBms.push(bms);
      if (isNum(vk) && isNum(ina) && Math.abs(ina) >= p.stepMinCurrentA) rIna.push(vk / Math.abs(ina));
      if (isNum(vk) && isNum(bms) && Math.abs(bms) >= p.stepMinCurrentA) rBms.push(vk / Math.abs(bms));
      if (isNum(ina) && isNum(bms) && Math.abs(ina) >= p.stepMinCurrentA) ratio.push(bms / ina);
    }
    const rInaMed = median(rIna);
    const rBmsMed = median(rBms);
    return {
      index: idx + 1,
      startIdx: s.startIdx,
      endIdx: s.endIdx,
      startMs: ds.t[s.startIdx],
      endMs: ds.t[s.endIdx],
      startElapsedS: ds.elapsedS[s.startIdx],
      endElapsedS: ds.elapsedS[s.endIdx],
      durationS: (ds.t[s.endIdx] - ds.t[s.startIdx]) / 1000,
      nSamples: idxs.length,
      nUsed: used.length,
      basis: steadyBasis ? 'steady' : 'all_loaded_samples',
      short: idxs.length < p.stepMinSamples,
      transientsRejected: rejected.size,
      voltageMedianV: median(vv),
      currentInaMedianA: median(iIna),
      currentBmsMedianA: median(iBms),
      apparentOhmIna: rInaMed,
      apparentOhmBms: rBmsMed,
      ratioBmsOverIna: median(ratio),
      estimatedNIna: isNum(rNom) && isNum(rInaMed) && rInaMed > 0 ? rNom / rInaMed : null,
      estimatedNBms: isNum(rNom) && isNum(rBmsMed) && rBmsMed > 0 ? rNom / rBmsMed : null
    };
  });

  // Rasio konduktansi antarlangkah (1/R) relatif langkah pertama, per kanal.
  const first = out.find((s) => !s.short) || out[0];
  for (const s of out) {
    s.conductanceRatioIna = first && isNum(first.apparentOhmIna) && isNum(s.apparentOhmIna)
      ? first.apparentOhmIna / s.apparentOhmIna : null;
    s.conductanceRatioBms = first && isNum(first.apparentOhmBms) && isNum(s.apparentOhmBms)
      ? first.apparentOhmBms / s.apparentOhmBms : null;
  }
  return { steps: out, apparentOhm: r, resistorNominalOhm: isNum(rNom) ? rNom : null };
}

module.exports = {
  PHASES,
  PHASE_LIST,
  PHASE_LABEL,
  LOADED,
  RESTING,
  phaseParams,
  detectionCurrent,
  classifyFromCurrent,
  computePhases,
  detectLoadSteps
};
