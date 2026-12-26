'use strict';

// Salin hanya berkas sesi yang dirujuk oleh indeks. Tidak menyentuh SQLite
// atau konfigurasi instalasi lama, dan tidak memproses ulang pengukuran.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { runtime } = require('../server/runtime');
const { SessionManager } = require('../server/session/session');

function importHistory(source, config) {
  const old = path.resolve(source);
  const out = config.logging;
  if (!out.archiveIndex) throw Error('Gunakan direktori data penelitian, bukan simulasi');
  if (!fs.existsSync(path.join(old,'sessions.json'))) throw Error('Folder '+old+' tidak berisi sessions.json');
  const sessions = JSON.parse(fs.readFileSync(path.join(old,'sessions.json'),'utf8').replace(/^\uFEFF/,''));
  const local = new SessionManager(config).listSessions();
  const known = new Map(local.map(s=>[s.id,s]));
  const dirs = {data:['logs',out.logDir],events:['events',out.eventDir],validation:['validation',out.validationDir]};
  const files = [];
  for (const s of sessions) {
    assert.match(s.id,/^S\d+$/);
    const other = known.get(s.id);
    if (other && (s.startedAt !== other.startedAt || other.files?.data !== s.files?.data))
      throw Error('Konflik ID '+s.id+', gunakan direktori data terpisah');
    known.set(s.id,s);
    for (const [kind,[dir,dest]] of Object.entries(dirs)) {
      const file = s.files?.[kind];
      if (!file) continue;
      assert.match(file,/^[A-Za-z0-9._-]+\.csv$/);
      const from = path.join(old,dir,file), to = path.join(dest,file);
      if (!fs.lstatSync(from).isFile()) throw Error('Sumber bukan berkas biasa: '+file);
      if (fs.existsSync(to)) {
        // Git Windows mungkin mengubah CRLF di CSV event lama. Pertahankan kedua salinan.
        const sameEvent = kind === 'events' && fs.lstatSync(to).isFile() &&
          fs.readFileSync(from,'utf8').replace(/\r\n/g,'\n') === fs.readFileSync(to,'utf8').replace(/\r\n/g,'\n');
        if (!sameEvent && (!fs.lstatSync(to).isFile() || !fs.readFileSync(from).equals(fs.readFileSync(to))))
          throw Error('Konflik berkas. Sumber dan tujuan tidak diubah: '+file);
      } else files.push({from,to});
    }
  }
  const index = JSON.stringify(sessions,null,2);
  if (fs.existsSync(out.archiveIndex) && fs.readFileSync(out.archiveIndex,'utf8') !== index)
    throw Error('Indeks arsip sudah ada dan berbeda. Gunakan direktori data terpisah.');
  for (const {from,to} of files) {
    fs.mkdirSync(path.dirname(to),{recursive:true});
    fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL);
    if (!fs.readFileSync(from).equals(fs.readFileSync(to))) throw Error('Salinan tidak identik');
  }
  fs.mkdirSync(path.dirname(out.archiveIndex),{recursive:true});
  if (!fs.existsSync(out.archiveIndex)) fs.writeFileSync(out.archiveIndex,index,{flag:'wx'});
  return {sessions:sessions.length,filesCopied:files.length};
}

if (require.main === module) {
  try {
    if (!process.argv[2]) throw Error('Sebutkan folder data lama: npm run history:copy -- "..\\btms-dashboard\\data"');
    const r = importHistory(process.argv[2],runtime(require('../config').get()).config);
    console.log(`${r.sessions} sesi pada indeks, ${r.filesCopied} berkas disalin.`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
module.exports = { importHistory };
