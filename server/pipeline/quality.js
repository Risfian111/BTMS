'use strict';

/**
 * Kualitas data per sampel: daftar flag + level.
 *
 *   BAD       arus terpilih null ATAU tegangan pack terpilih null
 *             (Ah/Wh, daya, dan model beban tidak dapat dihitung)
 *   DEGRADED  tidak BAD, tetapi ada flag ber-severity 'warning'
 *   GOOD      selain itu (flag 'info' tidak menurunkan kualitas)
 *
 * Katalog flag = peringatan adapter (server/ingest/errors.js WARNING_CODES)
 * + flag processor (PROCESSOR_FLAGS di bawah). Seluruh kode didokumentasikan
 * di docs/pipeline.md dan dapat dibaca program lewat FLAG_CATALOG.
 */

const { WARNING_CODES } = require('../ingest/errors');

const PROCESSOR_FLAGS = Object.freeze({
  current_selected_unavailable: {
    severity: 'bad',
    label: 'Arus terpilih tidak tersedia (null); sampel tidak dapat diintegrasikan.'
  },
  pack_voltage_unavailable: {
    severity: 'bad',
    label: 'Tegangan pack terpilih tidak tersedia (INA tidak sah dan jumlah sel tidak lengkap).'
  },
  pack_voltage_from_cells: {
    severity: 'warning',
    label: 'Tegangan pack terpilih = jumlah tegangan sel JK BMS karena INA226 tidak sah.'
  },
  current_fallback_active: {
    severity: 'warning',
    label: 'Sumber arus cadangan aktif (fallback otomatis) karena sumber utama tidak valid.'
  },
  current_ina_unavailable: {
    severity: 'info',
    label: 'Arus INA226 tidak tersedia pada sampel ini (perbandingan INA/BMS tidak mungkin).'
  },
  current_bms_unavailable: {
    severity: 'info',
    label: 'Arus JK BMS tidak tersedia pada sampel ini (perbandingan INA/BMS tidak mungkin).'
  },
  temp_suspect: {
    severity: 'warning',
    label: 'Ada kanal suhu suspect (laju/outlier saat diam); tidak ikut statistik dan tidak memicu OT.'
  },
  temp_excluded: {
    severity: 'info',
    label: 'Ada kanal suhu yang dikecualikan operator/konfigurasi.'
  },
  thermal_partial: {
    severity: 'info',
    label: 'Statistik suhu hanya dari sebagian kanal.'
  },
  thermal_unavailable: {
    severity: 'warning',
    label: 'Tidak ada kanal suhu yang memenuhi syarat statistik.'
  },
  integration_gap: {
    severity: 'warning',
    label: 'Selang sejak sampel sebelumnya > integration.maxGapMs; tidak dijembatani (durasi missing).'
  },
  integration_resumed: {
    severity: 'info',
    label: 'Integrasi dimulai ulang setelah jeda/putus (selang sebelumnya tidak diintegrasikan).'
  },
  session_paused: {
    severity: 'info',
    label: 'Sesi dijeda; sampel disimpan tetapi tidak diintegrasikan (durasi excluded).'
  },
  load_model_unavailable: {
    severity: 'info',
    label: 'Beban aktif tetapi model beban (R_eq) tidak tersedia; nilai teoritis null.'
  },
  soc_out_of_range: {
    severity: 'warning',
    label: 'SoC coulomb counting di luar 0..100 % (SoC awal kemungkinan keliru).'
  }
});

const FLAG_CATALOG = Object.freeze({ ...WARNING_CODES, ...PROCESSOR_FLAGS });

function severityOf(code) {
  const entry = FLAG_CATALOG[code];
  return entry ? entry.severity : 'warning';
}

/**
 * @param {object} p
 * @param {string[]} p.flags            kode flag (boleh berulang; urutan dipertahankan)
 * @param {number|null} p.currentSelected
 * @param {number|null} p.packSelected
 * @returns {{level:'GOOD'|'DEGRADED'|'BAD', flags:string[]}}
 */
function evaluateQuality({ flags, currentSelected, packSelected }) {
  const out = [];
  const seen = new Set();
  const push = (code) => {
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  };
  for (const code of flags) push(code);
  if (currentSelected === null || currentSelected === undefined) push('current_selected_unavailable');
  if (packSelected === null || packSelected === undefined) push('pack_voltage_unavailable');

  let level = 'GOOD';
  if (seen.has('current_selected_unavailable') || seen.has('pack_voltage_unavailable')) level = 'BAD';
  else if (out.some((c) => severityOf(c) !== 'info')) level = 'DEGRADED';
  return { level, flags: out };
}

module.exports = { PROCESSOR_FLAGS, FLAG_CATALOG, severityOf, evaluateQuality };
