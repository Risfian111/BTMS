// Halaman Analisis: progres matriks rencana uji (resistor × jarak sel × fluida)
// dan perbandingan hingga 3 sesi dalam satu grafik, sumbu x = menit sejak mulai.

import { state } from "../store.js";
import { num, duration } from "../format.js";
import { makeChart, lineDataset, seriesColor } from "../charts/factory.js";
import { $, bindSeg, setText, toast, escapeHtml, configText } from "../ui.js";

const MAX_COMPARE = 3; // hanya 3 slot warna pertama yang aman dibedakan semua pasangannya
const METRICS = {
  tmax: { label: "Suhu maks", unit: "°C", digits: 1 },
  dt: { label: "ΔT antar sel", unit: "°C", digits: 2 },
  v: { label: "Tegangan pack", unit: "V", digits: 2 },
  i: { label: "Arus kanal utama", unit: "A", digits: 3 },
  dv: { label: "ΔV antar sel", unit: "mV", digits: 0 }
};

let chart = null;
let metric = "tmax";
const selected = new Map(); // id sesi -> slot warna (0..2), tetap selama dipilih
const cache = new Map();    // id sesi -> respons /series

const sameConfig = (s, count, spacing, fluid) =>
  s.metadata?.wirewoundCount === count && Number(s.metadata?.cellSpacingMm) === spacing && s.metadata?.workingFluid === fluid;

/**
 * Ulangan dihitung selesai bila berasal dari hardware, tersimpan utuh, dihentikan
 * normal, memuat Ah, dan mencapai target durasi bila target ditetapkan.
 */
function isCompleted(s, plan) {
  const target = s.metadata?.targetDurationMin;
  return !s.simulated && !s.storageErrors?.length && s.stopReason === "MANUAL" && s.ah > 0 &&
    s.metadata.repetition <= plan.repetitions && (!Number.isFinite(target) || s.durationSec >= 0.95 * 60 * target);
}

export function initAnalysis() {
  bindSeg($("cmpMetricSeg"), ({ metric: m }) => { metric = m; drawChart(); });

  $("cmpPicker").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-id]");
    if (btn) toggleSession(btn.dataset.id);
  });

  $("planMatrix").addEventListener("click", (e) => {
    const cell = e.target.closest("button[data-cfg]");
    if (!cell) return;
    const [count, spacing, fluid] = JSON.parse(cell.dataset.cfg);
    const ids = state.sessions.filter((s) => sameConfig(s, count, spacing, fluid)).map((s) => s.id).slice(-MAX_COMPARE);
    if (!ids.length) return;
    selected.clear();
    ids.forEach((id) => toggleSession(id, true));
    if (ids.length) toast(`${ids.length} sesi ${count} WR · ${spacing} mm · ${fluid} dipilih`);
  });
}

/** Dipanggil saat halaman Analisis dibuka. */
export async function showAnalysis() {
  try {
    const response = await fetch("/api/sessions");
    if (response.ok) state.sessions = await response.json();
  } catch { /* pakai daftar dari snapshot */ }
  renderMatrix();
  renderPicker();
  drawChart();
}

function renderMatrix() {
  const plan = state.config?.testPlan;
  const table = $("planMatrix");
  if (!plan) { table.innerHTML = ""; return; }
  let done = 0;
  const fluids = plan.workingFluids.filter(f => f.code !== "CUSTOM").map(f => f.label);
  const total = plan.loadVariantCounts.length * plan.cellSpacingMm.length * fluids.length * plan.repetitions;

  table.innerHTML = fluids.map((fluid) => {
    const head = `<thead><tr><th>${escapeHtml(fluid)}</th>${plan.loadVariantCounts.map((r) => `<th>${r} WR</th>`).join("")}</tr></thead>`;
    const body = plan.cellSpacingMm.map((spacing) => {
      const cells = plan.loadVariantCounts.map((r) => {
        const runs = state.sessions.filter((s) => sameConfig(s, r, spacing, fluid));
        const reps = new Set(runs.filter((s) => isCompleted(s, plan)).map((s) => Number(s.metadata.repetition)));
        done += Math.min(reps.size, plan.repetitions);
        const cls = reps.size >= plan.repetitions ? "done" : reps.size ? "partial" : runs.length ? "sim" : "none";
        const dots = Array.from({ length: plan.repetitions }, (_, i) => `<i class="${reps.has(i + 1) ? "on" : ""}"></i>`).join("");
        const label = runs.length && !reps.size ? `${runs.length} catatan` : `${reps.size}/${plan.repetitions}`;
        return `<td class="plan"><button class="plan-cell ${cls}" data-cfg='${escapeHtml(JSON.stringify([r, spacing, fluid]))}' ${runs.length ? "" : "disabled"} title="${runs.length} sesi tercatat"><span>${label}</span><span class="plan-dots">${dots}</span></button></td>`;
      }).join("");
      return `<tr><td>${spacing} mm</td>${cells}</tr>`;
    }).join("");
    return `<table class="table matrix">${head}<tbody>${body}</tbody></table>`;
  }).join("");
  setText("planProgress", `· ${done}/${total} ulangan hardware selesai, berisi Ah, dan mencapai target durasi`);
}

function renderPicker() {
  const picker = $("cmpPicker");
  if (!state.sessions.length) {
    picker.innerHTML = `<span class="muted">Belum ada sesi tercatat</span>`;
    return;
  }
  const full = selected.size >= MAX_COMPARE;
  picker.innerHTML = state.sessions.slice().reverse().map((s) => {
    const slot = selected.get(s.id);
    const on = slot !== undefined;
    const color = on ? seriesColor(slot) : "";
    return `<button class="pick${on ? " on" : ""}" data-id="${escapeHtml(s.id)}" ${!on && full ? "disabled" : ""} style="${on ? `color:${color}` : ""}">
      <i style="${on ? `background:${color}` : ""}"></i><span style="color:var(--text)">${escapeHtml(s.id)}</span>
      <small>${escapeHtml(configText(s.metadata))}${s.simulated ? " · sim" : ""}</small>
    </button>`;
  }).join("");
}

async function toggleSession(id, forceOn = false) {
  if (selected.has(id) && !forceOn) {
    selected.delete(id);
  } else if (!selected.has(id)) {
    if (selected.size >= MAX_COMPARE) { toast(`Maksimal ${MAX_COMPARE} sesi`); return; }
    // Slot warna terkecil yang masih kosong: warna melekat ke sesi, bukan urutan.
    const used = new Set(selected.values());
    const slot = [0, 1, 2].find((i) => !used.has(i));
    selected.set(id, slot);
    if (!cache.has(id)) {
      try {
        const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/series`);
        if (!res.ok) throw new Error((await res.json()).error || res.status);
        cache.set(id, await res.json());
      } catch (err) {
        selected.delete(id);
        toast(`Gagal memuat ${id}: ${err.message}`);
      }
    }
  }
  renderPicker();
  drawChart();
}

function drawChart() {
  const m = METRICS[metric];
  const entries = [...selected.entries()].filter(([id]) => cache.has(id));
  $("cmpLegend").innerHTML = entries.map(([id, slot]) =>
    `<span><i style="background:var(--s${slot + 1})"></i>${escapeHtml(id)} · ${escapeHtml(configText(cache.get(id).metadata))}</span>`).join("");
  const legacy = entries.filter(([id]) => cache.get(id).research?.status === "LEGACY_UNVERIFIED").map(([id]) => id);
  setText("cmpNote", legacy.length ? `${legacy.join(", ")} direkam versi lama: arus memakai nilai mentah dengan tanda asli sensor, dan suhunya belum disaring. ` +
    "Bandingkan setelah sesi itu diolah ulang." : "");
  $("cmpEmpty").hidden = entries.length > 0;
  const lastMinute = Math.max(0, ...entries.map(([id]) => (cache.get(id).points.at(-1)?.t ?? 0) / 60));
  const tickDigits = lastMinute < 2 ? 2 : lastMinute < 20 ? 1 : 0;
  chart?.destroy();
  chart = makeChart($("cmpChart"), entries.map(([id, slot]) => {
    const s = cache.get(id);
    const ds = lineDataset(`${id} · ${s.metadata.workingFluid} ${s.metadata.cellSpacingMm} mm`, seriesColor(slot), { fill: false, colorSlot: slot, decimals: m.digits });
    ds.data = s.points.map((p) => ({ x: p.t / 60, y: Number.isFinite(p[metric]) ? p[metric] : null }));
    return ds;
  }), {
    yTitle: m.unit,
    unit: m.unit,
    options: {
      scales: { x: { min: 0, max: lastMinute || undefined, ticks: { callback: (v) => `${+v.toFixed(tickDigits)} mnt` } } },
      plugins: { tooltip: { callbacks: { title: (items) => `Menit ke-${items[0].parsed.x.toFixed(1)}` } } }
    }
  });

  const card = $("cmpStatsCard");
  card.hidden = !entries.length;
  $("cmpStats").innerHTML = entries.map(([id, slot]) => {
    const s = cache.get(id);
    const st = s.stats;
    return `<tr>
      <td><span class="swatch" style="background:${seriesColor(slot)}"></span><b>${escapeHtml(id)}</b>${s.simulated ? ' <span class="badge neutral">Sim</span>' : ""}</td>
      <td>${escapeHtml(configText(s.metadata))}</td>
      <td class="num">${duration(st.durationSec)}</td>
      <td class="num">${num(st.tMax, 1)} °C</td>
      <td class="num">${st.tRise === null ? "--" : `${st.tRise > 0 ? "+" : ""}${num(st.tRise, 1)} °C`}</td>
      <td class="num">${num(st.dtMax, 2)} °C</td>
      <td class="num">${num(st.dvMax, 0)} mV</td>
      <td class="num">${num(st.wh, 1)} Wh</td>
    </tr>`;
  }).join("");
}
