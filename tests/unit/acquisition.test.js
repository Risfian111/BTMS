'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const config = require('../../config');
const cfg = config.get();
const { MqttTelemetryAdapter } = require('../../server/mqtt/telemetry');
const { ProtectionEngine } = require('../../server/pipeline/protect');
const { SessionSummary } = require('../../server/session/summary');
const { SessionEnergy } = require('../../server/domain/session-energy');
const { metadata, loadSnapshot } = require('../../server/domain/discharge');
const { TelemetryDatabase } = require('../../server/storage/database');
const { runtime } = require('../../server/runtime');
const { createMqttSink } = require('../../server/sim/mqtt-sink');

const near = (a,b,tolerance=1e-9) => assert.ok(Number.isFinite(a) && Math.abs(a-b)<tolerance, a+' != '+b);
const frame = (k,more={}) => ({
  device_id:'BTMS_ESP32S3',source:'esp32_can',uptime_ms:k*1000,seq:k%256,
  can_connected:true,cell_voltage_valid:true,cell_voltages:[3.22,3.18,3.2,3.2,3.2,3.2],
  ina_pack_valid:true,pack_voltage_v:19.2,pack_current_a:6.23,pack_power_w:120,
  ina_shunt_valid:true,shunt_voltage_mv:4.67,bms_current_a:-9.84647,bms_current_valid:true,
  temperatures_c:[33,33,34,35,36,37],temperature_valid:Array(6).fill(true),
  ntc_valid_mask:63,alarm_valid:true,alarm_bits:0,...more
});
const one = (more, c=cfg) => new MqttTelemetryAdapter(c).adapt(frame(1,more),1000);
const est = mv => (mv/0.75+0.0054175)*1.579030;
const RAW = config.validateOverrides({current:{inaHeadline:'raw'}});
const baseMeta = {wirewoundCount:2,cellSpacingMm:19,workingFluid:'ASE',repetition:1};

for (const amps of [10,8.8,0,-10]) {
  test('3601 titik inklusif pada 1 Hz, I = '+amps+' A',()=>{
    const e = new SessionEnergy(cfg);
    e.startSession();
    for(let k=0;k<=3600;k++) e.update(k*1000,{raw:amps,selected:amps,compensated:amps,bms:amps},19.2,19.2,'INA_RAW');
    const s = e.stopSession();
    near(s.ahNet,amps);
    near(s.whNet,19.2*amps);
    near(s.ahDischarge,Math.max(0,amps));
    near(s.ahCharge,Math.max(0,-amps));
    near(s.bms.whDischarge,19.2*Math.max(0,amps));
    near(s.quality.coveragePct,100);
    assert.equal(s.quality.integratedDurationS,3600);
    assert.equal(e.update(3601000,{selected:100},19.2,19.2,'INA_RAW'),s);
    e.startSession();
    assert.equal(e.snapshot().ahDischarge,null);
  });
}

test('REV7 memakai shunt mV untuk EST dan memisahkan dua tanda asli',()=>{
  const t=one();
  assert.equal(t.current.raw,6.23);
  assert.equal(t.bms.current,-9.84647);
  assert.equal(t.current.bms,9.84647);
  near(t.current.compensated,(4.67/0.75+0.0054175)*1.579030);
  assert.equal(t.current.calibration.status,'UNVERIFIED');
  assert.equal(t.current.calibration.source,'SHUNT_MV');
  // Kartu utama = INA226 EST, sama dengan AC01 di HMI, tetap berlabel belum terverifikasi.
  assert.equal(t.current.method,'INA_EST');
  near(t.pack.current,est(4.67));
  near(t.current.cRate,est(4.67)/22);
  near(t.current.rawPowerW,6.23*19.2);
  const raw=one({},RAW);
  assert.equal(raw.current.method,'INA_RAW');
  assert.equal(raw.pack.current,6.23);
  near(raw.current.compensated,est(4.67));
  assert.equal(t.validMask.current,7);
  assert.equal(t.current.direction,'DISCHARGING');
  assert.equal(one({pack_current_a:-1,bms_current_a:1,shunt_voltage_mv:-0.75}).current.direction,'CHARGING');
  const zero=one({pack_current_a:0,bms_current_a:0,shunt_voltage_mv:0});
  assert.equal(zero.current.direction,'IDLE');
  assert.equal(zero.current.deviationPct,null);
  assert.equal(zero.validity.valid_ina_current,true);
  assert.equal(one({bms_current_a:-3}).current.compensated,t.current.compensated);
});

test('skema 2 memprioritaskan nilai eksplisit berversi, tanpa koreksi ganda',()=>{
  const fields={schema_version:2,calibration_mode:'COMPENSATED',ina_raw_valid:true,ina_current_raw_a:6.23,
    ina_compensated_valid:true,ina_current_compensated_a:9.69,calibration_version:'R100-REV4',
    calibration_gain:1.57903,calibration_offset_a:-0.0054175,pack_current_a:9.69};
  const t=one(fields);
  assert.equal(t.current.compensated,9.69);
  assert.equal(t.current.calibration.source,'FIRMWARE');
  assert.equal(t.current.raw,6.23);
  // Nilai kompensasi tanpa versi kalibrasi tidak dipakai dan mode tidak ditebak dari besarnya.
  const missing={...fields,ina_current_raw_a:null,calibration_version:null};
  const invalid=one({...missing,ina_shunt_valid:false});
  assert.equal(invalid.current.compensated,null);
  assert.equal(invalid.current.raw,null);
  assert.equal(invalid.current.calibration.status,'INVALID');
  const unknown=one({...missing,ina_shunt_valid:undefined,shunt_voltage_mv:undefined});
  assert.equal(unknown.current.compensated,null);
  assert.equal(unknown.current.raw,null);
  assert.equal(unknown.current.calibration.status,'UNKNOWN');
  assert.equal(unknown.pack.current,null);
  const raw=one(fields,config.validateOverrides({current:{r100:{mode:'RAW'}}}));
  assert.equal(raw.current.compensated,null);
  assert.equal(raw.pack.current,6.23);
  assert.equal(raw.current.calibration.source,'DISABLED');
  const verified=config.validateOverrides({current:{r100:{mode:'COMPENSATED',verified:true,rangeA:[-10,10]}}});
  near(one({...fields,calibration_verified:true},verified).pack.current,9.69);
  const outside=one({...fields,calibration_verified:true,ina_current_compensated_a:15},verified);
  assert.equal(outside.current.calibration.status,'OUT_OF_CALIBRATION_RANGE');
  assert.equal(outside.pack.current,null);
  assert.throws(()=>config.validateOverrides({current:{r100:{mode:'COMPENSATED'}}}));
});

test('rentang shunt, int16, kanal tambahan 0x108 dan mask parsial',()=>{
  assert.equal(one({shunt_voltage_mv:76}).pack.shuntVoltageMv,null);
  assert.equal(one({pack_current_a:32.768,ina_shunt_valid:false}).current.raw,null);
  assert.equal(one({pack_current_a:-32.768,ina_shunt_valid:false,bms_current_a:50}).current.raw,-32.768);
  assert.equal(one({pack_current_a:-32.769,ina_shunt_valid:false}).current.raw,null);
  // Shunt 0x104 tetap sah saat 0x103 di luar int16, sehingga arus tidak dipotong maupun dinolkan.
  const over=one({ina_pack_valid:false,pack_current_a:0,shunt_voltage_mv:26.18,bms_current_a:-55});
  assert.equal(over.current.overflow,true);
  near(over.current.raw,26.18/0.75);
  near(over.current.compensated,est(26.18));
  const wide=one({schema_version:2,pack_current_a:null,ina_pack_valid:false,pack_voltage_valid:true,
    ina_current_raw_a:34.909,ina_raw_valid:true,can_current_out_of_range:true,shunt_voltage_mv:26.18,
    cell_voltage_valid:false,cell_voltage_valid_mask:7});
  assert.equal(wide.current.raw,34.909);
  near(wide.pack.power,est(26.18)*19.2);
  assert.equal(wide.validMask.cell,7);
  assert.equal(wide.pack.cellSumBms,null);
  assert.ok(wide.warnings.some(w=>w.code==='can_current_out_of_range'));
  const bad=one({can_bus_off:true,ina_current_raw_a:14,ina_raw_valid:true});
  assert.equal(bad.validMask.current,0);
  assert.equal(bad.pack.voltage,null);
  assert.equal(bad.temp.max,null);
  assert.ok(bad.cells.every(c=>c.temperature===null && c.voltage===null));
});

test('timestamp mundur, duplikat, stale, rollover, gap dan interval invalid',()=>{
  const a=new MqttTelemetryAdapter(cfg);
  a.startSession({metadata:{initialSocPct:80}});
  const tick=(k,more={})=>a.adapt(frame(k,more),k*1000);
  tick(254);
  tick(255);
  assert.equal(tick(255),null);
  const t=tick(256);
  near(t.energy.raw.ahDischarge,6.23*2/3600);
  near(t.energy.ahDischarge,est(4.67)*2/3600);
  assert.ok(t.pack.socIndicative < 80);
  assert.equal(tick(257,{measurement_timestamp:253000}),null);
  const bad=tick(258,{ina_pack_valid:false,ina_shunt_valid:false});
  assert.equal(bad.pack.current,null);
  assert.equal(tick(259,{measurement_timestamp:240000}),null);
  tick(260);
  tick(270);
  const end=tick(271);
  near(end.energy.quality.integratedDurationS,3);
  near(end.energy.quality.missingDurationS,14);
  // Satu celah 260 -> 270 s. Muatan yang hilang hanya perkiraan dan tidak ditambahkan.
  assert.equal(end.energy.quality.gapCount,1);
  near(end.energy.quality.estimatedMissingAhDischarge,est(4.67)*10/3600);
  assert.equal(end.energy.quality.complete,false);
  assert.ok(end.energy.quality.rejectedSamples>=4);
  assert.equal(a.stopSession().ahDischarge,end.energy.ahDischarge);
});

test('spike TT01 tetap terlihat dan alarm panas langsung, tanpa mengganti suhu',()=>{
  const a=new MqttTelemetryAdapter(cfg), p=new ProtectionEngine(cfg);
  const values=[33,58.25,46.44,17.19,-0.25,2.33,61.39,62.22,33,33.2];
  let t;
  values.forEach((x,k)=>{
    t=a.adapt(frame(k,{temperatures_c:[x,32,33,34,36,37]}),k*1000);
    const status=p.evaluate(t), c=t.cells[0];
    assert.equal(c.temperatureRaw,x);
    if(k===1) {
      assert.equal(c.temperature,null);
      assert.equal(c.temperatureFiltered,null);
      assert.equal(c.temperatureStatus,'TEMPERATURE_UNCERTAIN');
      assert.equal(status.parameters.ot.state,'ALARM');
      assert.equal(t.validity.valid_temperature_mask,62);
    }
    // Setelah lima pembacaan tidak wajar kanal terkunci sebagai gangguan sensor.
    if(k===5) {
      assert.equal(c.temperatureStatus,'SENSOR_FAULT');
      assert.ok(status.newEvents.some(e=>e.parameter==='ntc1' && e.type==='FAULT'));
    }
    assert.ok(t.cells.slice(1).every(x=>x.temperatureValid),'sensor lain tidak ikut ditolak');
  });
  // Dua pembacaan wajar belum cukup untuk memulihkan kanal yang terkunci.
  assert.equal(t.cells[0].temperature,null);
  for(let k=10;k<80;k++) t=a.adapt(frame(k,{temperatures_c:[33,32,33,34,36,37]}),k*1000);
  assert.equal(t.cells[0].temperature,33);
  assert.equal(t.cells[0].temperatureStatus,'NORMAL');
  assert.equal(one({ntc_adc_raw:[1023]}).cells[0].temperature,null);
  assert.equal(one({ntc_valid_mask:62}).cells[0].temperatureStatus,'SENSOR_FAULT');
});

test('tegangan individual, sag dan recovery di sisi pergantian beban',()=>{
  const a=new MqttTelemetryAdapter(cfg);
  const idle={pack_current_a:0,shunt_voltage_mv:0,bms_current_a:0};
  const first=a.adapt(frame(0,idle),0);
  const on=a.adapt(frame(1,{cell_voltages:Array(6).fill(3.1)}),1000);
  const off=a.adapt(frame(2,idle),2000);
  near(first.voltage.std,Math.sqrt(0.0008/6));
  near(first.pack.cellSumBms,19.2);
  near(first.voltage.delta,0.04);
  assert.equal(first.voltage.minCell,2);
  near(on.cells[0].sagV,0.12);
  near(off.cells[0].recoveryV,0.12);
});

test('jumlah trip dihitung per transisi dan durasi hanya antar sampel',()=>{
  const s=new SessionSummary(cfg);
  for (const [i,bmsTripped] of [false,true,true,true,false,true].entries())
    s.update({...one(),tServerMs:i*1000},{bmsTripped});
  assert.equal(s.bms.tripCount,2);
  assert.equal(s.bms.tripSamples,4);
  assert.equal(s.bms.tripDurationS,3);
});

test('2/4/6 wirewound, kapasitas berbeda, preflight tanpa mengubah ambang',()=>{
  for(const n of [2,4,6]){
    const m=metadata({...baseMeta,wirewoundCount:n},cfg);
    const l=loadSnapshot(cfg,m);
    near(l.equivalentOhm,3.3/n);
    near(l.theoreticalCurrentA,19.2*n/3.3);
    near(l.powerPerResistorW,111.70909,0.0001);
    assert.equal(l.actualCurrentA,null);
    assert.equal(l.warnings.includes('OVER_SYSTEM_CURRENT'),n>=4);
    assert.equal(l.warnings.includes('CAN_103_RANGE'),n===6);
    for (const w of ['RESISTOR_OVER_RATING','SAFETY_UNVERIFIED','TEMPERATURE_UNAVAILABLE','BMS_INVALID'])
      assert.ok(l.warnings.includes(w));
  }
  const custom=config.validateOverrides({battery:{effectiveCapacityAh:25}});
  near(one({},custom).current.cRate,est(4.67)/25);
  assert.equal(custom.battery.nominalCapacityAh,30);
  assert.throws(()=>metadata({...baseMeta,wirewoundCount:7},cfg));
});

test('isolasi path simulator, larangan publish ke hardware, tanpa HMI',()=>{
  const live=runtime(cfg,{});
  const sim=runtime(cfg,{BTMS_SOURCE:'SIM',BTMS_DB_PATH:live.dbPath});
  assert.notEqual(sim.dbPath,live.dbPath);
  assert.notEqual(sim.config.logging.sessionIndex,live.config.logging.sessionIndex);
  assert.throws(()=>runtime(cfg,{SIM:'1',BTMS_SIM_DB_PATH:live.dbPath}));
  assert.throws(()=>createMqttSink({client:{publish(){}},topic:cfg.mqtt.topic}));
  assert.throws(()=>one({simulated:true}));
  near(one().pack.current,est(4.67));
});

test('migrasi v2, cadangan, pemulihan setelah crash, dan pelestarian payload mentah',t=>{
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'btms-migration-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const file=path.join(dir,'local.sqlite');
  const old=new Database(file);
  old.exec(fs.readFileSync(path.join(__dirname,'../../server/storage/schema.sql'),'utf8'));
  old.pragma('user_version=2');
  old.exec("INSERT INTO devices VALUES ('a','mqtt',1,1); INSERT INTO telemetry_samples (sample_id,ts_ms,device_id) VALUES (1,1,'a'); INSERT INTO raw_frames VALUES (1,'{  }')");
  old.close();
  let d=new TelemetryDatabase(file);
  assert.ok(fs.existsSync(d.backupPath));
  assert.equal(d.db.prepare('SELECT payload FROM raw_frames').pluck().get(),'{  }');
  d.startSession({id:'S01',metadata:baseMeta,startedAt:new Date(0).toISOString(),fileName:'S01.csv'});
  const raw=JSON.stringify(frame(1),null,2);
  d.recordTelemetry(raw,one(),'S01');
  d.recordTelemetry(raw,one(),'S01');
  d.db.exec('UPDATE research_sessions SET owner_pid=NULL');
  d.close();
  d=new TelemetryDatabase(file);
  assert.equal(d.backupPath,undefined);
  assert.equal(d.recoverInterrupted()[0].stopReason,'INTERRUPTED');
  assert.equal(d.recoverInterrupted().length,0);
  assert.equal(d.listTelemetry(10,'S01').length,1);
  assert.equal(d.db.prepare('SELECT payload FROM raw_frames WHERE sample_id=2').pluck().get(),raw);
  assert.deepEqual(d.db.pragma('foreign_key_check'),[]);
  d.close();
});
