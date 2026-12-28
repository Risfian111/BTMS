'use strict';

/**
 * Renderer SVG murni (tanpa dependensi) untuk Scene dari figure.js.
 * Keluaran memiliki width/height eksplisit dan latar penuh sehingga dapat
 * dirasterisasi browser ke PNG (drawImage ke canvas) tanpa transparansi.
 */

const { FONT_FAMILY } = require('./theme');

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function f(v) {
  return String(Math.round(v * 100) / 100);
}

function dashAttr(dash) {
  return Array.isArray(dash) && dash.length ? ` stroke-dasharray="${dash.map(f).join(' ')}"` : '';
}

function opacityAttr(name, o) {
  return o !== undefined && o !== 1 ? ` ${name}="${f(o)}"` : '';
}

function renderItem(p) {
  switch (p.type) {
    case 'rect':
      return `<rect x="${f(p.x)}" y="${f(p.y)}" width="${f(p.w)}" height="${f(p.h)}" fill="${p.fill}"${opacityAttr('fill-opacity', p.opacity)}` +
        (p.stroke ? ` stroke="${p.stroke}" stroke-width="${f(p.strokeWidth || 1)}"` : '') + '/>';
    case 'line':
      return `<line x1="${f(p.x1)}" y1="${f(p.y1)}" x2="${f(p.x2)}" y2="${f(p.y2)}" stroke="${p.stroke}" stroke-width="${f(p.width || 1)}"` +
        `${dashAttr(p.dash)}${opacityAttr('stroke-opacity', p.opacity)}/>`;
    case 'polyline': {
      const d = p.points.map((q, i) => `${i ? 'L' : 'M'}${f(q[0])} ${f(q[1])}`).join('');
      return `<path d="${d}" fill="none" stroke="${p.stroke}" stroke-width="${f(p.width || 1.5)}" stroke-linejoin="round" stroke-linecap="round"` +
        `${dashAttr(p.dash)}${opacityAttr('stroke-opacity', p.opacity)}/>`;
    }
    case 'circles': {
      if (p.points.length === 1) {
        return `<circle cx="${f(p.points[0][0])}" cy="${f(p.points[0][1])}" r="${f(p.r)}" fill="${p.fill}"${opacityAttr('fill-opacity', p.opacity)}/>`;
      }
      // Banyak titik: satu <path> berisi lingkaran kecil (ukuran berkas jauh lebih kecil).
      const r = p.r;
      const d = p.points.map((q) => `M${f(q[0] - r)} ${f(q[1])}a${f(r)} ${f(r)} 0 1 0 ${f(2 * r)} 0a${f(r)} ${f(r)} 0 1 0 ${f(-2 * r)} 0`).join('');
      return `<path d="${d}" fill="${p.fill}"${opacityAttr('fill-opacity', p.opacity)}/>`;
    }
    case 'text': {
      const anchor = p.anchor === 'middle' ? 'middle' : (p.anchor === 'end' ? 'end' : 'start');
      const rot = p.rotate ? ` transform="rotate(${f(p.rotate)} ${f(p.x)} ${f(p.y)})"` : '';
      return `<text x="${f(p.x)}" y="${f(p.y)}" font-size="${f(p.size)}"${p.weight === 'bold' ? ' font-weight="700"' : ''} fill="${p.fill}" text-anchor="${anchor}"${rot}>${esc(p.text)}</text>`;
    }
    default:
      return '';
  }
}

/**
 * @param {object} scene  hasil layoutFigure
 * @param {object} [opts] { id }  id unik untuk clipPath (bila beberapa SVG digabung dalam satu halaman)
 * @returns {string}
 */
function renderSvg(scene, opts = {}) {
  const id = String(opts.id || 'plot').replace(/[^a-zA-Z0-9_-]/g, '_');
  const clipId = `clip-${id}`;
  const c = scene.clip;
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${scene.width}" height="${scene.height}" viewBox="0 0 ${scene.width} ${scene.height}" ` +
    `font-family="${esc(FONT_FAMILY)}" role="img" aria-labelledby="${id}-title ${id}-desc">`);
  out.push(`<title id="${id}-title">${esc(scene.title)}</title>`);
  out.push(`<desc id="${id}-desc">${esc(scene.desc || '')}</desc>`);
  out.push(`<defs><clipPath id="${clipId}"><rect x="${f(c.x)}" y="${f(c.y)}" width="${f(c.w)}" height="${f(c.h)}"/></clipPath></defs>`);
  out.push(`<rect x="0" y="0" width="${scene.width}" height="${scene.height}" fill="${scene.background}"/>`);
  let inClip = false;
  for (const p of scene.items) {
    if (p.clip && !inClip) { out.push(`<g clip-path="url(#${clipId})">`); inClip = true; }
    if (!p.clip && inClip) { out.push('</g>'); inClip = false; }
    out.push(renderItem(p));
  }
  if (inClip) out.push('</g>');
  out.push('</svg>');
  return out.join('\n');
}

module.exports = { renderSvg, esc };
