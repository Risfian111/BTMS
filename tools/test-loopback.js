'use strict';

// Broker MQTT 3.1.1 minimal pada loopback. Tanpa internet atau perangkat.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');
const packets = require('mqtt-packet');
const Database = require('better-sqlite3');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}

async function until(condition, timeout = 12000) {
  const deadline = Date.now()+timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw Error('Timeout: ' + condition.toString());
    await delay(30);
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'btms-loopback-'));
  const probe = net.createServer();
  const port = await listen(probe);
  probe.close();
  await once(probe,'close');
  const topic = 'test/isolated/telemetry';
  let publisher, connections = 0;
  const sockets = new Set();
  const broker = net.createServer(client => {
    sockets.add(client);
    const parser = packets.parser();
    const send = pkt => client.write(packets.generate(pkt));
    client.on('data',chunk => parser.parse(chunk));
    client.on('error',()=>{});
    client.on('close',()=>sockets.delete(client));
    parser.on('packet', p => {
      if (p.cmd === 'connect') send({cmd:'connack',returnCode:0});
      if (p.cmd === 'subscribe') {
        assert.equal(p.subscriptions[0].topic,topic);
        send({cmd:'suback',messageId:p.messageId,granted:[0]});
        publisher = { client, publish(payload,retain=false) {
          send({cmd:'publish',topic,payload,retain,qos:0});
        } };
        connections++;
      }
      if (p.cmd === 'pingreq') send({cmd:'pingresp'});
    });
  });
  const brokerPort = await listen(broker);
  const databasePath = path.join(dir,'isolated.sqlite');
  const base = 'http://127.0.0.1:'+port;
  const child = spawn(process.execPath,['server/server.js'],{
    cwd:path.resolve(__dirname,'..'), windowsHide:true, stdio:'inherit',
    env:{ ...process.env, SIM:'0', BTMS_MODE:'live', BTMS_SOURCE:'mqtt', BTMS_DATA_DIR:dir, BTMS_DB_PATH:databasePath,
      BTMS_HOST:'127.0.0.1', BTMS_AUTH_ALL:'0', PORT:String(port), MQTT_TOPIC:topic,
      MQTT_USERNAME:'',MQTT_PASSWORD:'', MQTT_TLS:'0', MQTT_URL:'mqtt://127.0.0.1:'+brokerPort }
  });
  const client = io(base,{autoConnect:false,transports:['websocket']});
  const samples = [];
  client.on('telemetry',t=>samples.push(t));
  const action = (name,payload) => client.timeout(5000).emitWithAck(name,payload);
  const meta = {wirewoundCount:6,cellSpacingMm:19,workingFluid:'ASE',repetition:1};
  const frame = (seq,up) => JSON.stringify({device_id:'BTMS_ESP32S3',source:'esp32_can',seq,uptime_ms:up,
    can_connected:true,cell_voltages:Array(6).fill(3.2),cell_voltage_valid:true,
    ina_pack_valid:true,pack_voltage_v:19.2,pack_current_a:10,pack_power_w:192,
    ina_shunt_valid:true,shunt_voltage_mv:7.5,bms_current_valid:true,bms_current_a:-15.79,
    alarm_bits:0,alarm_valid:true,ntc_valid_mask:63,temperatures_c:[30,31,32,32,31,30]});
  try {
    await until(()=>connections===1);
    client.connect();
    await until(()=>client.connected);
    const response = await fetch(base+'/api/preflight',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(meta)});
    assert.ok((await response.json()).warnings.includes('CAN_103_RANGE'));
    const start = await action('session:start',meta);
    assert.equal(start.ok,true, start.error);
    assert.match(start.session.fileName,/^S01_6WR_3p3Ohm_19mm_ASE_R1_\d{8}_\d{6}\.csv$/);
    publisher.publish(frame(253,3000),true);
    publisher.publish(frame(254,4000));
    await until(()=>samples.length===1);
    await delay(260);
    publisher.publish(frame(255,4250));
    publisher.publish(frame(255,4250));
    await until(()=>samples.length===2);
    // Broker terputus. Perangkat tetap mengukur 9 detik, tetapi 8 pesan QoS 0 hilang.
    publisher.client.destroy();
    await until(()=>connections===2);
    publisher.publish(frame(255,4250));
    publisher.publish(frame(8,13250));
    await until(()=>samples.length===3);
    await delay(270);
    publisher.publish(frame(9,13500));
    await until(()=>samples.length===4);
    publisher.publish('{"seq":');
    assert.equal(samples[3].link.duplicates,2);
    assert.equal(samples[3].link.lostPackets,8);
    // Halaman web dari situs lain ditolak, klien tanpa Origin diterima.
    const status = (headers) => new Promise((resolve,reject) => http.get(base+'/api/health',{headers},res=>{res.resume();resolve(res.statusCode);}).on('error',reject));
    assert.equal(await status({}),200);
    assert.equal(await status({Origin:base}),200);
    assert.equal(await status({Origin:'http://situs-lain.example'}),403);
    const foreign = io(base,{transports:['websocket'],extraHeaders:{Origin:'http://situs-lain.example'},reconnection:false});
    await once(foreign,'connect_error');
    foreign.disconnect();
    const stop = await action('session:stop',{id:'S01'});
    assert.equal(stop.ok,true,stop.error);
    const energy = stop.summary.integration;
    // Celah 9 detik tidak dijembatani. Waktunya memakai uptime perangkat, bukan waktu terima.
    assert.equal(energy.quality.missingDurationS,9);
    assert.equal(energy.quality.integratedDurationS,0.5);
    assert.equal(energy.quality.gapCount,1);
    assert.equal(energy.quality.complete,false);
    assert.ok(Math.abs(energy.whDischarge-19.2*energy.ahDischarge)<1e-9);
    assert.ok(Math.abs(energy.raw.ahDischarge-10*0.5/3600)<1e-9);
    const db = new Database(databasePath,{readonly:true});
    try {
      const raw = db.prepare('SELECT payload FROM raw_frames ORDER BY sample_id').pluck().all();
      assert.deepEqual(raw,[frame(254,4000),frame(255,4250),frame(8,13250),frame(9,13500)]);
      assert.equal(db.prepare('SELECT COUNT(*) FROM v_measurements WHERE ina_est_norm_a IS NOT NULL').pluck().get(),4);
      assert.deepEqual(db.prepare('SELECT gap_count FROM measurement_samples ORDER BY sample_id').pluck().all(),[0,0,1,1]);
      // Duplikat cukup dihitung, payload rusak disimpan beserta alasannya.
      const rejects = db.prepare('SELECT code,payload,session_id FROM ingest_rejects').all();
      assert.equal(rejects.length,1);
      assert.equal(rejects[0].payload,'{"seq":');
      assert.equal(rejects[0].session_id,'S01');
      assert.equal(db.prepare('SELECT wh FROM test_sessions').pluck().get(),energy.whDischarge);
    } finally { db.close(); }
    const q = await (await fetch(base+'/api/sessions/S01/quality')).json();
    assert.equal(q.total,4);
    assert.ok(q.rows[0].validity.valid_ina_current);
    assert.equal((await (await fetch(base+'/api/sessions?wirewoundCount=2')).json()).length,0);
    const file = await fetch(base+'/api/sessions/S01/export.xlsx');
    assert.equal(file.status,200);
    assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0,2).toString(),'PK');
    console.log('OK MQTT loopback, reconnect, Socket.IO, CSV, SQLite, HTTP dan Excel');
  } finally {
    client.disconnect();
    if (child.exitCode === null) {
      const exited = once(child,'exit');
      child.kill();
      await exited;
    }
    for (const s of sockets) s.destroy();
    broker.close();
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}
main().catch(err=>{console.error(err);process.exitCode=1;});
