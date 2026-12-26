#!/usr/bin/env node
'use strict';

/**
 * sim-publisher — kirim payload SIMULASI format ESP32 ke broker MQTT.
 *
 * Contoh:
 *   node tools/sim-publisher.js --scenario normal --ww 4 --duration 600
 *   node tools/sim-publisher.js --scenario packet_loss --params "{\"lossPct\":20}" --count 300
 *   node tools/sim-publisher.js --dry-run --count 5            (cetak JSON Lines, tanpa broker)
 *
 * Setiap payload SELALU bertanda "simulated": true dan device_id
 * "BTMS_SIM". Default topic = config.mqtt.simTopic. Topic telemetry
 * produksi (config.mqtt.topic) DITOLAK kecuali --allow-production-topic:
 * server V1 yang sedang berjalan berlangganan topic itu dan tidak
 * menyaring payload simulasi, sehingga data simulasi dapat tercampur ke
 * database eksperimen.
 */

const crypto = require('crypto');
const configModule = require('../config');
const { SimulatorRunner } = require('../server/sim/runner');
const { createMqttSink } = require('../server/sim/mqtt-sink');

class CliError extends Error {}

const HELP = `Pemakaian: node tools/sim-publisher.js [opsi]

Mengirim payload SIMULASI format ESP32 ("simulated": true, device_id BTMS_SIM)
ke broker MQTT secara waktu nyata (satu siklus per interval).

Opsi:
  --url <mqtt-url>        URL broker (default: config mqtt.url)
  --topic <topic>         topic publish (default: config mqtt.simTopic)
  --scenario <kode>       skenario simulator (default: config simulator.defaultScenario)
  --params <json>         parameter skenario, objek JSON (mis. {"lossPct":20})
  --ww <N>                jumlah wirewound paralel 1..maxResistors (default: config)
  --interval <ms>         interval siklus 100..60000 ms (default: config simulator.publishIntervalMs)
  --duration <detik>      berhenti setelah durasi ini
  --count <siklus>        berhenti setelah sejumlah siklus perangkat
  --initial-soc <persen>  SoC awal baterai simulasi 0..100 (default: config)
  --load-after <detik>    sambungkan beban setelah sekian detik (default: 3)
  --no-load               jangan pernah menyambungkan beban
  --seed <angka>          seed bilangan acak (hasil dapat diulang)
  --state-file <path>     simpan/pulihkan state simulator
  --dry-run               cetak payload ke stdout (JSON Lines), tanpa broker
  --allow-production-topic  izinkan publish ke topic telemetry produksi (BERBAHAYA)
  -h, --help              tampilkan bantuan ini
`;

const VALUE_OPTIONS = {
  '--url': 'url',
  '--topic': 'topic',
  '--scenario': 'scenario',
  '--params': 'params',
  '--ww': 'ww',
  '--interval': 'interval',
  '--duration': 'duration',
  '--count': 'count',
  '--initial-soc': 'initialSoc',
  '--load-after': 'loadAfter',
  '--seed': 'seed',
  '--state-file': 'stateFile'
};
const FLAG_OPTIONS = {
  '--dry-run': 'dryRun',
  '--no-load': 'noLoad',
  '--allow-production-topic': 'allowProductionTopic',
  '--help': 'help',
  '-h': 'help'
};

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    let token = argv[i];
    let inline = null;
    const eq = token.indexOf('=');
    if (token.startsWith('--') && eq > 2) {
      inline = token.slice(eq + 1);
      token = token.slice(0, eq);
    }
    if (FLAG_OPTIONS[token]) {
      if (inline !== null) throw new CliError(`opsi ${token} tidak menerima nilai`);
      args[FLAG_OPTIONS[token]] = true;
      continue;
    }
    const key = VALUE_OPTIONS[token];
    if (!key) throw new CliError(`opsi tidak dikenal: ${token}`);
    const value = inline !== null ? inline : argv[++i];
    if (value === undefined || (inline === null && value.startsWith('--'))) throw new CliError(`opsi ${token} membutuhkan nilai`);
    args[key] = value;
  }
  return args;
}

function toNumber(name, raw, { integer = false, min = -Infinity, max = Infinity } = {}) {
  const v = Number(raw);
  if (raw === undefined || raw === null || String(raw).trim() === '' || !Number.isFinite(v)) throw new CliError(`${name} harus angka`);
  if (integer && !Number.isInteger(v)) throw new CliError(`${name} harus bilangan bulat`);
  if (v < min || v > max) throw new CliError(`${name} harus ${min}..${max}`);
  return v;
}

function publicUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return '(URL tidak valid)';
  }
}

const PUBLIC_BROKERS = ['broker.hivemq.com', 'broker.emqx.io', 'test.mosquitto.org', 'broker.nogogeni.io'];

/**
 * Lengkapi opsi CLI dengan default dari konfigurasi dan validasi.
 * @param {object} args     hasil parseArgs
 * @param {object} cfg      konfigurasi efektif (config/index.js get())
 */
function resolveOptions(args, cfg) {
  const url = args.url || cfg.mqtt.url;
  try {
    const u = new URL(url);
    if (!['mqtt:', 'mqtts:', 'ws:', 'wss:', 'tcp:', 'ssl:', 'tls:'].includes(u.protocol)) throw new Error('protokol');
  } catch {
    throw new CliError(`URL broker tidak valid: ${publicUrl(url)}`);
  }
  const topic = args.topic || cfg.mqtt.simTopic;
  if (/[+#]/.test(topic)) throw new CliError('topic publish tidak boleh berisi wildcard + atau #');
  if (topic === cfg.mqtt.topic && !args.allowProductionTopic) {
    throw new CliError(`topic "${topic}" adalah topic telemetry PRODUKSI; server live akan mencatat data simulasi. ` +
      'Gunakan topic simulasi (default config mqtt.simTopic) atau --allow-production-topic bila benar-benar disengaja.');
  }
  let params = {};
  if (args.params !== undefined) {
    try {
      params = JSON.parse(args.params);
    } catch (err) {
      throw new CliError(`--params bukan JSON valid: ${err.message}`);
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new CliError('--params harus objek JSON');
  }
  const opts = {
    url,
    topic,
    scenario: args.scenario || cfg.simulator.defaultScenario,
    params,
    wirewoundCount: args.ww === undefined ? cfg.simulator.defaultWirewoundCount
      : toNumber('--ww', args.ww, { integer: true, min: 1, max: cfg.load.maxResistors }),
    intervalMs: args.interval === undefined ? cfg.simulator.publishIntervalMs
      : toNumber('--interval', args.interval, { integer: true, min: 100, max: 60000 }),
    durationS: args.duration === undefined ? null : toNumber('--duration', args.duration, { min: 0.001 }),
    count: args.count === undefined ? null : toNumber('--count', args.count, { integer: true, min: 1 }),
    initialSocPct: args.initialSoc === undefined ? cfg.simulator.initialSocPct
      : toNumber('--initial-soc', args.initialSoc, { min: 0, max: 100 }),
    loadAfterS: args.noLoad ? null : (args.loadAfter === undefined ? 3 : toNumber('--load-after', args.loadAfter, { min: 0 })),
    seed: args.seed === undefined ? null : toNumber('--seed', args.seed, { integer: true, min: 0 }),
    stateFile: args.stateFile || null,
    dryRun: Boolean(args.dryRun),
    allowProductionTopic: Boolean(args.allowProductionTopic)
  };
  return opts;
}

/** Konfigurasi efektif dengan interval publish CLI (divalidasi config/index.js, tidak diterapkan global). */
function buildConfig(opts, cfgModule = configModule) {
  const base = cfgModule.get();
  if (opts.intervalMs === base.simulator.publishIntervalMs) return base;
  return cfgModule.validateOverrides({ simulator: { publishIntervalMs: opts.intervalMs } });
}

function banner(opts) {
  let host = '';
  try { host = new URL(opts.url).hostname; } catch { host = ''; }
  const isPublic = PUBLIC_BROKERS.includes(host);
  const lines = [
    '==================================================================',
    '  MODE SIMULASI — BTMS V2 sim-publisher',
    '  Payload ini DATA SIMULASI ("simulated": true, device_id BTMS_SIM),',
    '  BUKAN hasil pengukuran. Jangan dipakai sebagai data penelitian.',
    opts.dryRun ? '  Keluaran : stdout (JSON Lines, --dry-run; tidak ada koneksi broker)'
      : `  Broker   : ${publicUrl(opts.url)}${isPublic ? '  (broker PUBLIK: siapa pun dapat membaca)' : ''}`,
    opts.dryRun ? null : `  Topic    : ${opts.topic}`,
    `  Skenario : ${opts.scenario} | N=${opts.wirewoundCount} wirewound | interval ${opts.intervalMs} ms | SoC awal ${opts.initialSocPct} %`,
    `  Beban    : ${opts.loadAfterS === null ? 'tidak disambungkan (--no-load)' : `disambungkan setelah ${opts.loadAfterS} s`}`,
    opts.allowProductionTopic ? '  PERINGATAN: publish ke topic PRODUKSI diizinkan (--allow-production-topic)!' : null,
    '=================================================================='
  ];
  return lines.filter((l) => l !== null).join('\n');
}

function waitForConnect(client, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (client.connected) {
      resolve();
      return;
    }
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      client.removeListener('connect', onConnect);
      client.removeListener('error', onError);
    };
    function onConnect() { cleanup(); resolve(); }
    function onError(err) { cleanup(); reject(err); }
    timer = setTimeout(() => { cleanup(); reject(new Error(`tidak terhubung ke broker dalam ${timeoutMs} ms`)); }, timeoutMs);
    client.once('connect', onConnect);
    client.once('error', onError);
  });
}

/**
 * Jalankan publisher hingga --count/--duration tercapai atau finish() dipanggil.
 * @param {object} opts   hasil resolveOptions
 * @param {object} [deps] { config, mqttConnect, stdout, stderr, clock, scheduler, onRunner }
 * @returns {Promise<{ticks:number, sent:number, packets:object}>}
 */
async function run(opts, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const cfg = deps.config || buildConfig(opts);
  const scheduler = deps.scheduler || { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) };
  stderr.write(`${banner(opts)}\n`);

  let client = null;
  let sink;
  if (opts.dryRun) {
    sink = (payload) => stdout.write(`${payload}\n`);
  } else {
    // eslint-disable-next-line global-require
    const connect = deps.mqttConnect || require('mqtt').connect;
    client = connect(opts.url, {
      clientId: `${cfg.mqtt.clientIdPrefix}-simpub-${crypto.randomBytes(4).toString('hex')}`,
      clean: true,
      connectTimeout: cfg.mqtt.connectTimeoutMs,
      reconnectPeriod: cfg.mqtt.reconnectMinMs
    });
    try {
      await waitForConnect(client, cfg.mqtt.connectTimeoutMs);
    } catch (err) {
      try { client.end(true); } catch { /* abaikan */ }
      throw new Error(`gagal terhubung ke ${publicUrl(opts.url)}: ${err.message}`);
    }
    sink = createMqttSink({
      client,
      topic: opts.topic,
      onError: (err) => stderr.write(`[sim-publisher] gagal publish: ${err.message}\n`)
    });
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    const timers = [];
    let runner = null;
    const finish = () => {
      if (finished || !runner) return;
      finished = true;
      timers.forEach((t) => scheduler.clearTimeout(t));
      const status = runner.stop();
      const result = { ticks: status.counters.ticks, sent: status.packets.sent, packets: status.packets };
      if (client) client.end(false, {}, () => resolve(result));
      else resolve(result);
    };
    try {
      runner = new SimulatorRunner({
        config: cfg,
        onPayload: sink,
        onTick: (info) => {
          if (opts.count && info.ticks >= opts.count) finish();
        },
        log: {
          info: (...a) => stderr.write(`${a.filter((x) => x !== 'sim').join(' ')}\n`),
          warn: (...a) => stderr.write(`${a.filter((x) => x !== 'sim').join(' ')}\n`),
          error: (...a) => stderr.write(`${a.filter((x) => x !== 'sim').join(' ')}\n`)
        },
        stateFile: opts.stateFile,
        clock: deps.clock,
        scheduler,
        seed: opts.seed === null ? undefined : opts.seed,
        transportLabel: opts.dryRun ? 'stdout' : 'mqtt'
      });
      runner.applySession({ wirewoundCount: opts.wirewoundCount, initialSocPct: opts.initialSocPct });
      runner.setScenario(opts.scenario, opts.params);
      runner.start();
      if (opts.loadAfterS !== null) {
        timers.push(scheduler.setTimeout(() => {
          if (!finished) runner.control({ action: 'load_connect' });
        }, opts.loadAfterS * 1000));
      }
      if (opts.durationS) timers.push(scheduler.setTimeout(finish, opts.durationS * 1000));
      if (typeof deps.onRunner === 'function') deps.onRunner(runner, finish);
    } catch (err) {
      if (runner) runner.stop();
      if (client) {
        try { client.end(true); } catch { /* abaikan */ }
      }
      reject(err);
    }
  });
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    const args = parseArgs(argv);
    if (args.help) {
      process.stdout.write(HELP);
      return 0;
    }
    opts = resolveOptions(args, configModule.get());
  } catch (err) {
    process.stderr.write(`[sim-publisher] ${err.message}\n\n${HELP}`);
    return 2;
  }
  let stop = null;
  const onSignal = () => {
    process.stderr.write('\n[sim-publisher] dihentikan pengguna\n');
    if (stop) stop();
    else process.exit(130);
  };
  process.on('SIGINT', onSignal);
  try {
    const r = await run(opts, { onRunner: (_runner, finish) => { stop = finish; } });
    process.stderr.write(`[sim-publisher] selesai: ${r.ticks} siklus, ${r.sent} pesan terkirim, ${r.packets.dropped} dibuang\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`[sim-publisher] ${err.message}\n`);
    return 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { parseArgs, resolveOptions, buildConfig, banner, run, main, CliError, HELP };
