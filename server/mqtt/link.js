'use strict';

const EventEmitter = require('events');
const { randomUUID } = require('crypto');
const mqtt = require('mqtt');
const log = require('../util/logger');

const TLS_PROTOCOLS = new Set(['mqtts:', 'wss:', 'ssl:', 'tls:']);

/**
 * URL broker untuk ditampilkan/dikirim ke browser: kredensial yang mungkin
 * ditulis di URL (mqtt://user:pass@host) dibuang, query string juga.
 */
function publicBrokerUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return 'URL broker tidak valid';
  }
}

function urlHasUsername(url) {
  try {
    return Boolean(new URL(url).username);
  } catch {
    return false;
  }
}

function usesTls(url) {
  try {
    return TLS_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

class MqttLink extends EventEmitter {
  constructor(config) {
    super();
    this.cfg = config.mqtt;
    this.state = 'SEARCHING';
    this.client = null;
    this.lastMessageAt = null;
    this.lastValidAt = null;
    this.messageTimes = [];
    this.lastSeq = null;
    this.lostPackets = 0;
    this.stopped = false;
    this.simulated = false;
  }

  start() {
    this.stopped = false;
    this._setState('CONNECTING');
    this.client = mqtt.connect(this.cfg.url, {
      // Broker memutus klien lama bila ID yang sama tersambung lagi, jadi ID bawaan dibuat unik.
      clientId: this.cfg.clientId || `${this.cfg.clientIdPrefix || 'btms-dashboard'}-${randomUUID().slice(0, 8)}`,
      clean: true,
      connectTimeout: this.cfg.connectTimeoutMs,
      reconnectPeriod: this.cfg.reconnectPeriodMs,
      ...(this.cfg.username ? { username: this.cfg.username } : {}),
      ...(this.cfg.password ? { password: this.cfg.password } : {})
    });

    this.client.on('connect', () => {
      this.client.subscribe(this.cfg.topic, { qos: 0 }, (error) => {
        if (error) {
          log.error('mqtt', `gagal subscribe ${this.cfg.topic}: ${error.message}`);
          this._setState('WAITING');
          return;
        }
        log.info('mqtt', `subscribe ${this.cfg.topic} @ ${publicBrokerUrl(this.cfg.url)}`);
        this._setState('WAITING');
      });
    });
    this.client.on('reconnect', () => this._setState('CONNECTING'));
    this.client.on('close', () => { if (!this.stopped) this._setState('WAITING'); });
    this.client.on('offline', () => this._setState('WAITING'));
    this.client.on('error', (error) => {
      log.warn('mqtt', error.code || 'koneksi gagal');
      this._setState('WAITING');
    });
    this.client.on('message', (topic, message, packet) => {
      if (packet?.retain) return;
      if (topic !== this.cfg.topic) return;
      const receivedAt = Date.now();
      this.lastMessageAt = receivedAt;
      this.messageTimes.push(receivedAt);
      if (this.messageTimes.length > 20) this.messageTimes.shift();
      this.emit('message', message, receivedAt);
    });
  }

  noteSequence(sequence) {
    this.lastValidAt = this.lastMessageAt;
    this._setState('ONLINE');
    if (this.lastSeq !== null) {
      const delta = (sequence - this.lastSeq + 256) % 256;
      if (delta > 1 && delta < 128) this.lostPackets += delta - 1;
    }
    this.lastSeq = sequence;
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.emit('state', this.getStatus());
  }

  getRateHz() {
    if (this.messageTimes.length < 2) return null;
    const span = this.messageTimes[this.messageTimes.length - 1] - this.messageTimes[0];
    return span > 0 ? (this.messageTimes.length - 1) / (span / 1000) : null;
  }

  getStatus() {
    const stale = this.lastValidAt !== null &&
      Date.now() - this.lastValidAt > this.cfg.staleAfterMs;
    return {
      state: stale && this.state === 'ONLINE' ? 'WAITING' : this.state,
      transport: 'mqtt',
      connected: this.client?.connected === true,
      broker: publicBrokerUrl(this.cfg.url),
      tls: usesTls(this.cfg.url),
      authenticated: Boolean(this.cfg.username) || urlHasUsername(this.cfg.url),
      topic: this.cfg.topic,
      simulated: this.simulated,
      rateHz: this.getRateHz(),
      lastFrameAt: this.lastValidAt,
      lastReceivedAt: this.lastMessageAt,
      stale,
      lostPackets: this.lostPackets,
      checksumErrors: 0,
      malformed: 0
    };
  }

  stop() {
    this.stopped = true;
    if (this.client) {
      this.client.end(true);
      this.client = null;
    }
    this._setState('SEARCHING');
  }
}

module.exports = { MqttLink, publicBrokerUrl, usesTls };