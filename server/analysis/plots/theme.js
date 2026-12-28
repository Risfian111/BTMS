'use strict';

/**
 * Tema grafik ilmiah: light (cetak/A4) dan dark.
 *
 * Warna kategori memakai urutan slot tetap (tervalidasi aman buta warna
 * pada pasangan bersebelahan; mode gelap memakai langkah warna tersendiri,
 * bukan inversi otomatis). Identitas seri TIDAK hanya lewat warna: setiap
 * seri juga punya pola garis (dash) dan label legenda. Warna status
 * (peringatan/kritis) dicadangkan untuk garis ambang dan selalu berlabel.
 */

const THEMES = Object.freeze({
  light: {
    id: 'light',
    background: '#ffffff',
    text: '#191919',
    textSecondary: '#5c5c5c',
    grid: '#e3e3e3',
    axis: '#7a7a7a',
    neutralLine: '#4d4d4d',
    gapFill: '#9e9e9e',
    series: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2'],
    muted: '#9a9a9a',
    status: { warning: '#fbb315', critical: '#dc3c3d' },
    bandOpacity: 0.11,
    phase: {
      REST_BEFORE: '#8c8c8c',
      LOAD_CONNECTED: '#f2a600',
      ACTIVE_DISCHARGE: '#257de0',
      LOAD_DISCONNECTED: '#f47230',
      RECOVERY: '#00b894',
      INVALID: '#dc3c3d'
    }
  },
  dark: {
    id: 'dark',
    background: '#191919',
    text: '#efefef',
    textSecondary: '#a6a6a6',
    grid: '#333333',
    axis: '#7d7d7d',
    neutralLine: '#c4c4c4',
    gapFill: '#6b6b6b',
    series: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef'],
    muted: '#7d7d7d',
    status: { warning: '#fbb315', critical: '#dc3c3d' },
    bandOpacity: 0.16,
    phase: {
      REST_BEFORE: '#9c9c9c',
      LOAD_CONNECTED: '#d28e05',
      ACTIVE_DISCHARGE: '#338ced',
      LOAD_DISCONNECTED: '#e76624',
      RECOVERY: '#00a888',
      INVALID: '#eb6263'
    }
  }
});

/** Pola garis (dalam unit px gambar). '' = garis penuh. */
const DASHES = Object.freeze([
  [],
  [7, 3],
  [2, 3],
  [9, 3, 2, 3],
  [14, 4],
  [4, 2, 1, 2],
  [1, 2]
]);

const FONT_FAMILY = "Inter, 'Segoe UI', Arial, Helvetica, sans-serif";

function getTheme(id) {
  return THEMES[id] || null;
}

module.exports = { THEMES, DASHES, FONT_FAMILY, getTheme };
