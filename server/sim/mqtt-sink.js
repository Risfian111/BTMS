'use strict';

/**
 * Sink MQTT untuk payload simulasi (dipakai tools/sim-publisher.js dan
 * dapat dipakai core untuk SIM_TRANSPORT=mqtt).
 *
 * QoS 0, tidak retained — sama dengan firmware ESP32. Payload yang
 * dikirim HARUS sudah bertanda "simulated": true; sink menolak payload
 * JSON valid tanpa tanda tersebut agar data simulasi tidak pernah tampak
 * seperti data perangkat nyata. (Payload rusak dari skenario
 * invalid_payload tetap dikirim apa adanya — memang itu tujuan ujinya.)
 */

function isUnlabelledTelemetry(payload) {
  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return false; // payload rusak sengaja (invalid_payload)
  }
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && obj.simulated !== true);
}

/**
 * @param {object} p
 * @param {{publish:function}} p.client   klien mqtt.js (atau tiruan dalam uji)
 * @param {string} p.topic
 * @param {number} [p.qos=0]
 * @param {boolean} [p.retain=false]
 * @param {function(Error):void} [p.onError]
 */
function createMqttSink({ client, topic, qos = 0, retain = false, onError }) {
  if (!client || typeof client.publish !== 'function') throw new TypeError('client MQTT tidak valid');
  if (typeof topic !== 'string' || topic.length === 0 || /[+#]/.test(topic)) {
    throw new TypeError('topic publish harus teks tanpa wildcard');
  }
  if ([require('../../config').get().mqtt.topic, process.env.MQTT_TOPIC].includes(topic)) {
    throw new Error('Pengiriman simulasi ke topic hardware dilarang.');
  }
  const stats = { published: 0, failed: 0, refused: 0 };
  const sink = (payload) => {
    if (isUnlabelledTelemetry(payload)) {
      stats.refused += 1;
      if (onError) onError(new Error('payload tanpa "simulated": true ditolak sink simulator'));
      return;
    }
    client.publish(topic, payload, { qos, retain }, (err) => {
      if (err) {
        stats.failed += 1;
        if (onError) onError(err);
      } else {
        stats.published += 1;
      }
    });
  };
  sink.stats = stats;
  return sink;
}

module.exports = { createMqttSink };
