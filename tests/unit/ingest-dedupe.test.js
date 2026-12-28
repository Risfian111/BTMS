'use strict';

/**
 * Uji dedupe, out-of-order, reboot (bootId), dan celah seq pada adapter MQTT.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../config').get();
const { MqttAdapter } = require('../../server/ingest/mqtt-adapter');
const { Deduplicator } = require('../../server/ingest/dedupe');

const BASE_RECV = 1_800_000_000_000;

function payload(seq, uptimeMs, over = {}) {
  return JSON.stringify({
    device_id: 'BTMS_ESP32S3',
    seq,
    source: 'esp32_can',
    cell_voltages: [3.3, 3.3, 3.3, 3.3, 3.3, 3.3],
    cell_voltage_valid: true,
    pack_voltage_v: 19.8,
    pack_current_a: -8.6,
    pack_power_w: -170,
    shunt_voltage_mv: -6.45,
    ina_pack_valid: true,
    ina_shunt_valid: true,
    bms_current_a: -13.5,
    bms_current_valid: true,
    alarm_bits: 0,
    alarm_valid: true,
    can_connected: true,
    ...(uptimeMs === null ? {} : { uptime_ms: uptimeMs }),
    temperatures_c: [25, 25, 25, 25, 25, 25],
    temperature_valid: [true, true, true, true, true, true],
    ntc_valid_mask: 63,
    ...over
  });
}

/** Kirim (seq, uptime, recv) berurutan; kembalikan hasil ingest. */
function feed(adapter, list) {
  return list.map(([seq, up, recv, over]) => adapter.ingest(payload(seq, up, over), recv));
}

const codes = (res) => res.sample.warnings.map((w) => w.code);

test('Deduplicator: kunci dalam jendela = duplikat, di luar jendela bukan', () => {
  const d = new Deduplicator({ windowMs: 10000 });
  const k = Deduplicator.key('dev', 0, 5, 1000);
  assert.equal(k, 'dev|0|5|1000');
  assert.equal(Deduplicator.key(null, 1, 5, null), '|1|5|-');
  assert.equal(d.check(k, 0), false);
  assert.equal(d.check(k, 9999), true);
  assert.equal(d.duplicates, 1);
  // Kunci lain (bootId berbeda) bukan duplikat.
  assert.equal(d.check(Deduplicator.key('dev', 1, 5, 1000), 5000), false);
  // Setelah jendela lewat, catatan dipangkas.
  d.check(Deduplicator.key('dev', 0, 6, 2000), 25000);
  assert.equal(d.isDuplicate(k, 25000), false);
  assert.ok(d.size <= 2);
  assert.throws(() => new Deduplicator({ windowMs: 0 }), RangeError);
});

test('payload identik dibuang sebagai duplikat (di dalam jendela dan sama dengan sampel terakhir)', () => {
  const adapter = new MqttAdapter({ config });
  const [a, b] = feed(adapter, [[10, 10000, BASE_RECV], [10, 10000, BASE_RECV + 300]]);
  assert.ok(a.sample);
  assert.equal(b.sample, null);
  assert.equal(b.duplicate, true);
  assert.equal(b.rejected, null);
  // Duplikat paket lama yang datang setelah paket lebih baru (dalam jendela) tetap duplikat.
  const [d, e] = feed(adapter, [[11, 11000, BASE_RECV + 1000], [10, 10000, BASE_RECV + 1100]]);
  assert.ok(d.sample);
  assert.equal(e.duplicate, true);
  // Di luar jendela 10 s tetapi (seq, uptime) sama dengan sampel terakhir: tetap snapshot yang sama.
  const [c] = feed(adapter, [[11, 11000, BASE_RECV + 30000]]);
  assert.equal(c.duplicate, true);
  assert.equal(adapter.getStats().duplicates, 3);
  assert.equal(adapter.getStats().outOfOrder, 0);
});

test('out-of-order: seq mundur + uptime lebih kecil tanpa reboot -> outOfOrder, tetap diteruskan', () => {
  const adapter = new MqttAdapter({ config });
  const res = feed(adapter, [
    [10, 10000, BASE_RECV + 10000],
    [11, 11000, BASE_RECV + 11000],
    [13, 13000, BASE_RECV + 13000],
    [12, 12000, BASE_RECV + 13050],   // terlambat 1 posisi
    [14, 14000, BASE_RECV + 14000],
    [15, 15000, BASE_RECV + 15000],
    [16, 16000, BASE_RECV + 16000],
    [13, 13000, BASE_RECV + 16100]    // sudah pernah diterima -> duplikat, bukan OOO
  ]);
  const late = res[3].sample;
  assert.equal(late.flags.outOfOrder, true);
  assert.equal(late.deviceRebooted, false);
  assert.equal(late.bootId, 0);
  assert.ok(codes(res[3]).includes('out_of_order'));
  assert.ok(late.tMs < res[2].sample.tMs, 'waktu sampel terlambat berada di masa lalu');
  assert.equal(late.flags.seqGap, null);
  // Seq 13 sebelumnya sudah membawa celah 1 (seq 12 belum tiba saat itu).
  assert.equal(res[2].sample.flags.seqGap, 1);
  // Sampel terlambat tidak mengubah acuan urutan: seq 14 berurutan terhadap 13.
  assert.equal(res[4].sample.flags.seqGap, 0);
  assert.equal(res[4].sample.flags.outOfOrder, false);
  assert.equal(res[7].duplicate, true);
  // Mundur lebih dari satu posisi tetapi masih segar (terlambat <= clockMaxOffsetJumpMs).
  const [x] = feed(adapter, [[14, 14000, BASE_RECV + 16500]]);
  assert.equal(x.duplicate, true, '(seq 14, uptime 14000) sudah ada dalam jendela');
  const [y] = feed(adapter, [[13, 12950, BASE_RECV + 16600]]);
  assert.equal(y.sample.flags.outOfOrder, true, 'seq mundur 3 posisi, uptime lebih kecil 3,05 s');
  const st = adapter.getStats();
  assert.equal(st.outOfOrder, 2);
  assert.equal(st.reboots, 0);
});

test('reboot: uptime turun > rebootUptimeDropMs -> bootId naik, deviceRebooted, warning device_reboot', () => {
  const adapter = new MqttAdapter({ config });
  const res = feed(adapter, [
    [100, 600000, BASE_RECV + 600000],
    [101, 601000, BASE_RECV + 601000],
    [0, 3624, BASE_RECV + 640000],    // ESP32 + Mega mulai ulang
    [1, 4625, BASE_RECV + 641000]
  ]);
  const boot = res[2].sample;
  assert.equal(boot.deviceRebooted, true);
  assert.equal(boot.bootId, 1);
  assert.equal(boot.flags.outOfOrder, false);
  assert.equal(boot.flags.seqGap, null, 'celah lintas reboot tidak diketahui dari seq');
  assert.ok(codes(res[2]).includes('device_reboot'));
  assert.ok(boot.tMs > res[1].sample.tMs, 'waktu tetap monoton lintas reboot');
  close(boot.tMs, BASE_RECV + 640000);
  assert.equal(res[3].sample.bootId, 1);
  assert.equal(res[3].sample.deviceRebooted, false);
  assert.equal(res[3].sample.flags.seqGap, 0);
  assert.equal(adapter.getStats().reboots, 1);
});

function close(a, b, tol = 1e-6) {
  assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
}

test('tabrakan (seq, uptime) lintas reboot dalam jendela 10 s BUKAN duplikat', () => {
  const adapter = new MqttAdapter({ config });
  const res = feed(adapter, [
    [0, 3624, BASE_RECV + 0],
    [1, 4625, BASE_RECV + 1001],
    [2, 5626, BASE_RECV + 2002],
    // Reboot segera: boot baru mulai lagi pada seq 0 / uptime 3624 (±6 s kemudian).
    [0, 3624, BASE_RECV + 6000],
    [1, 4625, BASE_RECV + 7001]
  ]);
  assert.equal(res[3].duplicate, false);
  assert.ok(res[3].sample);
  assert.equal(res[3].sample.bootId, 1);
  assert.equal(res[3].sample.deviceRebooted, true);
  assert.equal(res[4].duplicate, false, '(seq 1, uptime 4625) boot baru bukan duplikat boot lama');
  assert.equal(res[4].sample.bootId, 1);
  assert.equal(adapter.getStats().duplicates, 0);
  assert.equal(adapter.getStats().reboots, 1);
});

test('celah seq: wrap uint8, celah panjang dari uptime, dan reset Mega', () => {
  const adapter = new MqttAdapter({ config });
  const res = feed(adapter, [
    [10, 10000, BASE_RECV + 10000],
    [13, 13000, BASE_RECV + 13000],        // 2 hilang
    [254, 254000, BASE_RECV + 254000],     // 240 hilang
    [1, 257000, BASE_RECV + 257000],       // wrap 254 -> 1: 2 hilang
    [45, 557000, BASE_RECV + 557000],      // 300 s (> 256 interval): ext = 300 -> 299 hilang
    [0, 558000, BASE_RECV + 558000]        // Mega reset: seq melompat, uptime +1 interval
  ]);
  assert.equal(res[1].sample.flags.seqGap, 2);
  assert.ok(codes(res[1]).includes('seq_gap'));
  assert.equal(res[2].sample.flags.seqGap, 240);
  assert.equal(res[3].sample.flags.seqGap, 2);
  assert.equal(res[4].sample.flags.seqGap, 299);
  assert.equal(res[5].sample.flags.seqGap, 0);
  assert.ok(codes(res[5]).includes('seq_discontinuity'));
  assert.equal(res[5].sample.flags.outOfOrder, false, 'seq mundur tetapi uptime maju = bukan out-of-order');
  assert.equal(adapter.getStats().lostPackets, 2 + 240 + 2 + 299);
});

test('tanpa uptime_ms: basis waktu server, celah dari seq', () => {
  const adapter = new MqttAdapter({ config });
  const res = feed(adapter, [
    [20, null, BASE_RECV + 1000],
    [21, null, BASE_RECV + 2100],
    [24, null, BASE_RECV + 5000]
  ]);
  assert.equal(res[0].sample.timeBasis, 'server');
  assert.equal(res[0].sample.uptimeMs, null);
  assert.equal(res[0].sample.tMs, BASE_RECV + 1000);
  assert.ok(codes(res[0]).includes('uptime_missing'));
  assert.equal(res[1].sample.flags.seqGap, 0);
  assert.equal(res[2].sample.flags.seqGap, 2);
  // Duplikat tanpa uptime: kunci (device, boot, seq, -) dalam jendela.
  const [dup] = feed(adapter, [[24, null, BASE_RECV + 5200]]);
  assert.equal(dup.duplicate, true);
});

test('perangkat berbeda punya state urutan sendiri', () => {
  const adapter = new MqttAdapter({ config });
  const a = adapter.ingest(payload(10, 10000), BASE_RECV);
  const b = adapter.ingest(payload(10, 10000, { device_id: 'LAIN' }), BASE_RECV + 10);
  assert.ok(a.sample && b.sample, 'device_id berbeda -> bukan duplikat');
  assert.equal(adapter.getStats().devices, 2);
  assert.equal(adapter.getStats().lastDeviceId, 'LAIN');
});
