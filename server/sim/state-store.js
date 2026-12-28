'use strict';

/**
 * Persistensi state runner simulator ke file JSON.
 *
 * Penulisan atomik: tulis ke file sementara lalu rename, sehingga crash
 * di tengah penulisan tidak merusak state terakhir yang baik. Di Windows,
 * rename dapat gagal (EPERM/EBUSY) bila file target sedang dibuka proses
 * lain (mis. antivirus); fallback menulis langsung.
 */

const fs = require('fs');
const path = require('path');

function saveJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(obj);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.writeFileSync(file, text, 'utf8');
    try { fs.unlinkSync(tmp); } catch { /* sisa file sementara tidak kritis */ }
  }
  return text.length;
}

/**
 * @returns {{ok:true, data:object} | {ok:false, missing:boolean, error:(string|null)}}
 */
function loadJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, missing: err.code === 'ENOENT', error: err.code === 'ENOENT' ? null : err.message };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch (err) {
    return { ok: false, missing: false, error: `JSON rusak: ${err.message}` };
  }
}

/** Pindahkan file state yang rusak agar tidak dibaca ulang, tanpa menghapus bukti. */
function quarantine(file, nowMs = Date.now()) {
  const dest = `${file}.corrupt-${nowMs}`;
  try {
    fs.renameSync(file, dest);
    return dest;
  } catch {
    return null;
  }
}

module.exports = { saveJsonAtomic, loadJson, quarantine };
