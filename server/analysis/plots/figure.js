'use strict';

/**
 * Tata letak grafik: FigureSpec -> Scene (daftar primitif gambar) yang
 * dipakai bersama renderer SVG dan PDF sehingga keduanya identik.
 *
 * FigureSpec:
 * {
 *   id, title, subtitle, notes: [string],
 *   x: { label, unit, min?, max?, nice? }, y: { label, unit, min?, max?, includeZero? },
 *   series: [{ key, label, slot?:0..6, color?:'muted'|'neutral', dash?:index, width?, kind:'line'|'scatter',
 *              points: Array<[x,y]|null> (null = putus/celah), opacity?, radius? }],
 *   hlines: [{ y, label, kind:'warning'|'critical'|'neutral' }],
 *   bands: [{ x0, x1, phase, label }],      // pita fase berwarna (berlabel)
 *   gaps: [{ x0, x1 }],                     // celah data (tidak dijembatani)
 *   empty: string|null                      // pesan bila tidak ada data
 * }
 *
 * Primitif Scene: rect, line, polyline, circles, text. Semua koordinat
 * dijamin berhingga (tidak ada NaN di keluaran).
 */

const { DASHES } = require('./theme');
const { niceScale, formatNumber } = require('./ticks');
const { PHASE_LABEL } = require('../phases');

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

const FONT = { title: 18, subtitle: 12, legend: 11, tick: 11, axis: 12, note: 10, band: 10, empty: 14 };
const CHAR_W = 0.56; // perkiraan lebar karakter rata-rata relatif ukuran font

function textWidth(text, size) {
  return String(text).length * size * CHAR_W;
}

function wrapText(text, size, maxWidth) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (textWidth(cand, size) > maxWidth && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = cand;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function seriesColor(s, theme) {
  if (s.color === 'muted') return theme.muted;
  if (s.color === 'neutral') return theme.neutralLine;
  const idx = Number.isInteger(s.slot) ? s.slot : 0;
  return theme.series[idx % theme.series.length];
}

/** Rentang data dari seri (dan garis acuan). */
function extent(spec, axis) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of spec.series || []) {
    for (const p of s.points || []) {
      if (!p) continue;
      const v = axis === 'x' ? p[0] : p[1];
      if (isNum(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
  }
  if (axis === 'y') {
    for (const h of spec.hlines || []) if (isNum(h.y)) { if (h.y < lo) lo = h.y; if (h.y > hi) hi = h.y; }
  }
  return isNum(lo) && isNum(hi) ? [lo, hi] : null;
}

/** Desimasi min-maks per kolom piksel (bentuk kurva dan celah dipertahankan). */
function decimate(seg, maxPoints) {
  if (seg.length <= maxPoints) return seg;
  const buckets = new Map();
  const x0 = seg[0][0];
  const x1 = seg[seg.length - 1][0];
  const span = x1 - x0 || 1;
  const nb = Math.max(1, Math.floor(maxPoints / 4));
  seg.forEach((p, i) => {
    const b = Math.min(nb - 1, Math.floor(((p[0] - x0) / span) * nb));
    let e = buckets.get(b);
    if (!e) { e = { first: i, last: i, min: i, max: i }; buckets.set(b, e); }
    e.last = i;
    if (p[1] < seg[e.min][1]) e.min = i;
    if (p[1] > seg[e.max][1]) e.max = i;
  });
  const keep = new Set();
  for (const e of buckets.values()) { keep.add(e.first); keep.add(e.last); keep.add(e.min); keep.add(e.max); }
  return [...keep].sort((a, b) => a - b).map((i) => seg[i]);
}

/**
 * @param {object} spec    FigureSpec
 * @param {object} theme   tema (theme.js)
 * @param {object} [opts]  { width=1000, height=620, locale='id' }
 * @returns {object} scene { width, height, background, title, desc, clip, items }
 */
function layoutFigure(spec, theme, opts = {}) {
  const W = opts.width || 1000;
  const H = opts.height || 620;
  const locale = opts.locale || 'id';
  const items = [];
  const push = (p) => { items.push(p); return p; };
  const pad = 18;

  // Judul & subjudul.
  let y = pad + FONT.title;
  push({ type: 'text', x: pad, y, text: spec.title || '', size: FONT.title, weight: 'bold', fill: theme.text, anchor: 'start' });
  if (spec.subtitle) {
    const subLines = wrapText(spec.subtitle, FONT.subtitle, W - 2 * pad);
    for (const line of subLines.slice(0, 2)) {
      y += FONT.subtitle + 6;
      push({ type: 'text', x: pad, y, text: line, size: FONT.subtitle, weight: 'normal', fill: theme.textSecondary, anchor: 'start' });
    }
  }

  // Legenda (seri + fase yang tampil).
  const legendItems = (spec.series || []).filter((s) => s.label && s.legend !== false).map((s) => ({
    kind: s.kind === 'scatter' ? 'dot' : 'line', label: s.label, color: seriesColor(s, theme),
    dash: DASHES[(s.dash || 0) % DASHES.length], width: s.width || 2, opacity: s.legendOpacity || 1
  }));
  for (const h of spec.hlines || []) {
    if (!h.label) continue;
    const color = h.kind === 'warning' ? theme.status.warning : (h.kind === 'critical' ? theme.status.critical : theme.neutralLine);
    legendItems.push({ kind: 'line', label: h.label, color, dash: DASHES[h.dash === undefined ? 1 : h.dash], width: 1.5, opacity: 1 });
  }
  const phasesShown = [...new Set((spec.bands || []).map((b) => b.phase))];
  for (const ph of phasesShown) {
    legendItems.push({ kind: 'band', label: `Fase: ${PHASE_LABEL[ph] || ph}`, color: theme.phase[ph] || theme.muted, opacity: Math.min(1, theme.bandOpacity * 3) });
  }
  if ((spec.gaps || []).length) legendItems.push({ kind: 'gap', label: 'Celah data (tidak dijembatani)', color: theme.gapFill, opacity: 0.35 });

  y += 14;
  const legendTop = y;
  let lx = pad;
  let rowY = legendTop + FONT.legend;
  for (const it of legendItems) {
    const w = 26 + 6 + textWidth(it.label, FONT.legend) + 16;
    if (lx + w > W - pad && lx > pad) { lx = pad; rowY += FONT.legend + 8; }
    const cy = rowY - FONT.legend * 0.35;
    if (it.kind === 'line') {
      push({ type: 'line', x1: lx, y1: cy, x2: lx + 26, y2: cy, stroke: it.color, width: Math.max(2, it.width), dash: it.dash, opacity: it.opacity });
    } else if (it.kind === 'dot') {
      push({ type: 'circles', points: [[lx + 13, cy]], r: 3.5, fill: it.color, opacity: 1 });
    } else {
      push({ type: 'rect', x: lx, y: cy - 6, w: 26, h: 12, fill: it.color, opacity: it.opacity });
    }
    push({ type: 'text', x: lx + 32, y: rowY, text: it.label, size: FONT.legend, weight: 'normal', fill: theme.text, anchor: 'start' });
    lx += w;
  }
  const legendBottom = legendItems.length ? rowY + 6 : legendTop;

  // Catatan kaki.
  const noteLines = [];
  for (const note of spec.notes || []) noteLines.push(...wrapText(note, FONT.note, W - 2 * pad));
  const notesShown = noteLines.slice(0, 6);
  const notesHeight = notesShown.length ? notesShown.length * (FONT.note + 4) + 8 : 0;

  // Skala.
  const ex = extent(spec, 'x');
  const ey = extent(spec, 'y');
  let xmin = isNum(spec.x && spec.x.min) ? spec.x.min : (ex ? ex[0] : 0);
  let xmax = isNum(spec.x && spec.x.max) ? spec.x.max : (ex ? ex[1] : 1);
  for (const b of spec.bands || []) { if (isNum(b.x0) && !isNum(spec.x.min)) xmin = Math.min(xmin, b.x0); if (isNum(b.x1) && !isNum(spec.x.max)) xmax = Math.max(xmax, b.x1); }
  if (xmax === xmin) { xmax = xmin + 1; }
  let ymin = isNum(spec.y && spec.y.min) ? spec.y.min : (ey ? ey[0] : 0);
  let ymax = isNum(spec.y && spec.y.max) ? spec.y.max : (ey ? ey[1] : 1);
  if (spec.y && spec.y.includeZero) { ymin = Math.min(ymin, 0); ymax = Math.max(ymax, 0); }
  const ys = niceScale(ymin, ymax, 6);
  const yTicks = ys.ticks;
  ymin = isNum(spec.y && spec.y.min) ? spec.y.min : ys.min;
  ymax = isNum(spec.y && spec.y.max) ? spec.y.max : ys.max;
  const xs = niceScale(xmin, xmax, 8);
  if (spec.x && spec.x.nice) { xmin = xs.min; xmax = xs.max; }
  const xTicks = xs.ticks.filter((v) => v >= xmin - 1e-9 && v <= xmax + 1e-9);

  const yLabels = yTicks.map((v) => formatNumber(v, ys.decimals, locale));
  const maxTickW = Math.max(...yLabels.map((s) => textWidth(s, FONT.tick)), 20);
  const left = pad + FONT.axis + 10 + maxTickW + 8;
  const right = W - pad - 4;
  const top = legendBottom + 14;
  const bottom = H - notesHeight - (FONT.tick + 8 + FONT.axis + 14);
  const pw = right - left;
  const ph = Math.max(40, bottom - top);
  const sx = (v) => left + ((v - xmin) / (xmax - xmin)) * pw;
  const sy = (v) => top + (1 - (v - ymin) / (ymax - ymin)) * ph;
  const clip = { x: left, y: top, w: pw, h: ph };

  // Latar area plot.
  push({ type: 'rect', x: left, y: top, w: pw, h: ph, fill: theme.background, opacity: 1, stroke: theme.grid, strokeWidth: 1 });

  // Pita fase & celah.
  for (const b of spec.bands || []) {
    if (!isNum(b.x0) || !isNum(b.x1)) continue;
    const a = Math.max(left, sx(Math.min(b.x0, b.x1)));
    const c = Math.min(right, sx(Math.max(b.x0, b.x1)));
    if (c - a <= 0.2) continue;
    push({ type: 'rect', x: a, y: top, w: c - a, h: ph, fill: theme.phase[b.phase] || theme.muted, opacity: theme.bandOpacity, clip: true });
    const lbl = b.label || PHASE_LABEL[b.phase] || b.phase;
    if (c - a > textWidth(lbl, FONT.band) + 8) {
      push({ type: 'text', x: a + 4, y: top + FONT.band + 3, text: lbl, size: FONT.band, weight: 'normal', fill: theme.textSecondary, anchor: 'start', clip: true });
    }
  }
  for (const g of spec.gaps || []) {
    if (!isNum(g.x0) || !isNum(g.x1)) continue;
    const a = Math.max(left, sx(g.x0));
    const c = Math.min(right, sx(g.x1));
    if (c - a <= 0.2) continue;
    push({ type: 'rect', x: a, y: top, w: Math.max(1, c - a), h: ph, fill: theme.gapFill, opacity: 0.35, clip: true });
    if (c - a > textWidth('celah', FONT.band) + 6) {
      push({ type: 'text', x: (a + c) / 2, y: top + ph - 6, text: 'celah', size: FONT.band, weight: 'normal', fill: theme.textSecondary, anchor: 'middle', clip: true });
    }
  }

  // Grid & tick.
  for (let i = 0; i < yTicks.length; i++) {
    const v = yTicks[i];
    if (v < ymin - 1e-9 || v > ymax + 1e-9) continue;
    const py = sy(v);
    push({ type: 'line', x1: left, y1: py, x2: right, y2: py, stroke: theme.grid, width: 1 });
    push({ type: 'text', x: left - 6, y: py + FONT.tick * 0.35, text: yLabels[i], size: FONT.tick, weight: 'normal', fill: theme.textSecondary, anchor: 'end' });
  }
  for (const v of xTicks) {
    const px = sx(v);
    push({ type: 'line', x1: px, y1: top, x2: px, y2: bottom, stroke: theme.grid, width: 1 });
    push({ type: 'line', x1: px, y1: top + ph, x2: px, y2: top + ph + 4, stroke: theme.axis, width: 1 });
    push({ type: 'text', x: px, y: top + ph + 6 + FONT.tick, text: formatNumber(v, xs.decimals, locale), size: FONT.tick, weight: 'normal', fill: theme.textSecondary, anchor: 'middle' });
  }

  // Garis acuan (ambang) — label di legenda, teks memakai warna teks.
  for (const h of spec.hlines || []) {
    if (!isNum(h.y) || h.y < ymin || h.y > ymax) continue;
    const color = h.kind === 'warning' ? theme.status.warning : (h.kind === 'critical' ? theme.status.critical : theme.neutralLine);
    push({ type: 'line', x1: left, y1: sy(h.y), x2: right, y2: sy(h.y), stroke: color, width: 1.5, dash: DASHES[h.dash === undefined ? 1 : h.dash], clip: true });
    if (h.inlineLabel) {
      push({ type: 'text', x: right - 4, y: sy(h.y) - 4, text: h.inlineLabel, size: FONT.band, weight: 'normal', fill: theme.text, anchor: 'end', clip: true });
    }
  }

  // Seri data.
  const maxPts = Math.max(200, Math.round(pw * 2));
  for (const s of spec.series || []) {
    const color = seriesColor(s, theme);
    if (s.kind === 'scatter') {
      const pts = [];
      for (const p of s.points || []) if (p && isNum(p[0]) && isNum(p[1])) pts.push([sx(p[0]), sy(p[1])]);
      if (pts.length) push({ type: 'circles', points: pts, r: s.radius || 1.8, fill: color, opacity: s.opacity === undefined ? 0.55 : s.opacity, clip: true });
      continue;
    }
    // Garis: pecah di null (celah/tidak valid).
    let seg = [];
    const flush = () => {
      if (seg.length >= 2) {
        const d = decimate(seg, maxPts).map((p) => [sx(p[0]), sy(p[1])]);
        push({ type: 'polyline', points: d, stroke: color, width: s.width || 1.6, dash: DASHES[(s.dash || 0) % DASHES.length], opacity: s.opacity === undefined ? 1 : s.opacity, clip: true });
      } else if (seg.length === 1) {
        push({ type: 'circles', points: [[sx(seg[0][0]), sy(seg[0][1])]], r: 1.6, fill: color, opacity: s.opacity === undefined ? 1 : s.opacity, clip: true });
      }
      seg = [];
    };
    for (const p of s.points || []) {
      if (!p || !isNum(p[0]) || !isNum(p[1])) { flush(); continue; }
      seg.push(p);
    }
    flush();
  }

  // Sumbu & label.
  push({ type: 'line', x1: left, y1: top + ph, x2: right, y2: top + ph, stroke: theme.axis, width: 1 });
  push({ type: 'line', x1: left, y1: top, x2: left, y2: top + ph, stroke: theme.axis, width: 1 });
  const xLabel = spec.x && spec.x.label ? `${spec.x.label}${spec.x.unit ? ` (${spec.x.unit})` : ''}` : '';
  const yLabel = spec.y && spec.y.label ? `${spec.y.label}${spec.y.unit ? ` (${spec.y.unit})` : ''}` : '';
  push({ type: 'text', x: left + pw / 2, y: top + ph + 6 + FONT.tick + 8 + FONT.axis, text: xLabel, size: FONT.axis, weight: 'normal', fill: theme.text, anchor: 'middle' });
  push({ type: 'text', x: pad + FONT.axis, y: top + ph / 2, text: yLabel, size: FONT.axis, weight: 'normal', fill: theme.text, anchor: 'middle', rotate: -90 });

  if (spec.empty) {
    push({ type: 'text', x: left + pw / 2, y: top + ph / 2, text: spec.empty, size: FONT.empty, weight: 'normal', fill: theme.textSecondary, anchor: 'middle' });
  }

  // Catatan.
  let ny = H - notesHeight + FONT.note + 2;
  for (const line of notesShown) {
    push({ type: 'text', x: pad, y: ny, text: line, size: FONT.note, weight: 'normal', fill: theme.textSecondary, anchor: 'start' });
    ny += FONT.note + 4;
  }

  // Validasi: buang primitif dengan koordinat tidak berhingga.
  const finite = (p) => {
    const nums = [];
    for (const k of ['x', 'y', 'w', 'h', 'x1', 'y1', 'x2', 'y2', 'r', 'width', 'opacity']) if (p[k] !== undefined) nums.push(p[k]);
    if (p.points) for (const q of p.points) nums.push(q[0], q[1]);
    return nums.every(isNum);
  };
  return {
    width: W,
    height: H,
    background: theme.background,
    title: spec.title || '',
    desc: [spec.subtitle, ...(spec.notes || [])].filter(Boolean).join(' '),
    clip,
    items: items.filter(finite)
  };
}

module.exports = { layoutFigure, textWidth, wrapText, FONT };
