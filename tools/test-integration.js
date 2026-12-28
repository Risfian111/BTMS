'use strict';
/**
 * Uji integrasi headless: simulator -> pipeline -> sesi -> CSV -> ringkasan.
 * Menguji seluruh rakitan backend kecuali transport Socket.IO.
 * Jalankan: node tools/test-integration.js
 */
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'btms-serial-'));
const {config} = require('../server/runtime').runtime(require('../config').get(),{SIM:'1',BTMS_DATA_DIR:dir});
const assert = require('node:assert/strict');
const { SerialSimulator } = require('../server/serial/simulator');
const { parseFrame } = require('../server/pipeline/parse');
const { Validator } = require('../server/pipeline/validate');
const { Deriver } = require('../server/pipeline/derive');
const { ProtectionEngine } = require('../server/pipeline/protect');
const { SampleBuffer } = require('../server/realtime/buffer');
const { SessionManager } = require('../server/session/session');


const SAMPLES = Number(process.argv[2]) || 400;
const START_DOD = Number(process.argv[3]) || 0;

const validator = new Validator(config);
const deriver = new Deriver(config);
const protection = new ProtectionEngine(config);
const buffer = new SampleBuffer(config);
const sessions = new SessionManager(config);
const sim = new SerialSimulator(config, { current: 8.8, startDod: START_DOD });

// Waktu virtual dipasang SEBELUM sesi dibuat agar durasi konsisten.
let n = 0;
const realNow = Date.now;
const t0 = realNow();
Date.now = () => t0 + n * 1000;

const s = sessions.start({ cRate: '0.4C', cellSpacingMm: 18, workingFluid: 'Metanol',
  repetition: 2, operator: 'Cahyo', notes: 'uji integrasi' }, { simulated: true });
deriver.startSession();
protection.setExpectedCurrent(s.metadata.currentSetpoint);
console.log('SESI  :', s.id, '->', s.fileName);

try { sessions.start({ cRate: '1.0C', cellSpacingMm: 17, workingFluid: 'Air', repetition: 9 }); }
catch (e) { console.log('TOLAK :', e.code); }

sim.on('frame', (payload) => {
  const d = deriver.derive(validator.validate(parseFrame(payload, 6), t0 + n * 1000));
  const st = protection.evaluate(d);
  buffer.push(d);
  sessions.record(d, st);
  if (n % Math.round(SAMPLES / 4) === 0)
    console.log(`  n=${String(n).padStart(4)} pack=${d.pack.voltage}V I=${d.pack.current}A ` +
      `dV=${d.voltage.delta} Tmax=${d.temp.max}C SoC=${d.pack.socIndicative}% ${st.overall}`);
});

for (n = 1; n <= SAMPLES; n++) sim.tick();

const sum = sessions.stop(protection.getEvents(), sim.getStatus());
Date.now = realNow;

console.log('\nRINGKASAN');
console.log('  durasi        :', sum.durationSec, 's | selesai', sum.completionPct, '% dari target');
console.log('  sampel        :', sum.samples.received, '/', sum.samples.expected,
  '| hilang', sum.samples.lossPct, '%');
console.log('  arus          : avg', sum.current.avg, 'A (setpoint', sum.current.setpoint + ')',
  '| sebaran max', sum.current.spreadMax, 'A');
console.log('  pack V        :', sum.voltage.packStart, '->', sum.voltage.packEnd);
console.log('  sel min/max   :', sum.voltage.cellMin, '(sel' + sum.voltage.cellMinCell + ')', '/',
  sum.voltage.cellMax, '| dVmax', sum.voltage.deltaMax, '+/-', sum.voltage.deltaUncertainty);
console.log('  temperatur    : max', sum.temperature.max, '(sensor' + sum.temperature.maxSensor + ')',
  '| naik', sum.temperature.riseTotal, 'C');
console.log('  energi        :', sum.energy.ah, 'Ah |', sum.energy.wh, 'Wh |',
  sum.energy.capacityUsedPct, '% kapasitas | dev thd Arduino', sum.energy.deviationPct, '%');
console.log('  event         :', sum.eventCount,
  sum.events.length ? '-> ' + sum.events.map(e => `${e.type}/${e.parameter}@${e.target}`).join(', ') : '');
console.log('  simulasi      :', sum.simulated);

sessions.whenFlushed().then(() => {
  const csv = fs.readFileSync(path.join(config.logging.logDir,sum.files.data), 'utf8').trim().split('\n');
  const meta = csv.filter(l => l.startsWith('#'));
  console.log('\nCSV   : ' + meta.length + ' baris metadata + ' + (csv.length - meta.length - 1) + ' baris data');
  console.log(meta.filter(l => /session_id|c_rate|cell_spacing|voltage_method|current_method|simulated/.test(l))
    .map(l => '  ' + l.trim()).join('\n'));
  console.log('  kolom : ' + csv[meta.length].split(',').length);
  console.log('  baris : ' + csv[meta.length + 1].slice(0, 88) + ' ...');

  assert.equal(sum.samples.received,SAMPLES);
  assert.equal(sessions.listSessions().length,1);
  assert.equal(sum.simulated,true);
  assert.ok(sum.energy.ah > 0 && sum.energy.wh > 0);
  const live = buffer.liveSnapshot();
  const full = buffer.fullSnapshot();
  console.log('\nBUFFER: ' + buffer.size() + ' sampel | jendela live ' + live.series.pv.length +
    ' titik | sesi penuh ' + full.series.pv.length + ' titik setelah LTTB');
  console.log('INDEKS: ' + sessions.listSessions().length + ' sesi tercatat di sessions.json');
});
