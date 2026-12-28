'use strict';
const path = require('node:path');
const root = path.resolve(__dirname, '..');

function runtime(config, env = process.env) {
  const sim = env.SIM === '1' || env.BTMS_MODE === 'simulator' || env.BTMS_SOURCE?.toLowerCase() === 'sim';
  const source = sim ? 'sim' : (env.BTMS_SOURCE || 'mqtt').toLowerCase();
  if (!['sim','mqtt','serial'].includes(source)) throw new Error('BTMS_SOURCE tidak dikenal');
  const data = path.resolve(root, env.BTMS_DATA_DIR || 'data');
  const base = sim ? path.join(data, 'sim') : data;
  const logging = { ...config.logging };
  for (const key of Object.keys(logging)) {
    if (key.endsWith('Dir') || key === 'sessionIndex') {
      logging[key] = path.resolve(base, logging[key].replace(/^data[/\\]/,''));
    }
  }
  if (!sim) {
    logging.legacyIndex = logging.sessionIndex;
    logging.archiveIndex = path.join(base,'research','archive.json');
    logging.sessionIndex = path.join(base,'research','sessions.json');
  }
  const livePath = path.resolve(root, env.BTMS_DB_PATH || path.join(data,path.basename(config.database.path)));
  const dbPath = sim ? path.resolve(root, env.BTMS_SIM_DB_PATH || path.join(base, path.basename(config.database.simulationPath))) : livePath;
  if (sim && [livePath, path.resolve(root,config.database.path)].some(p => p.toLowerCase() === dbPath.toLowerCase())) {
    throw new Error('Database simulasi dan hardware harus terpisah');
  }
  let url = env.MQTT_URL || config.mqtt.url;
  if (env.MQTT_TLS === '1' || env.MQTT_TLS === 'true') {
    const parsed = new URL(url);
    if (parsed.protocol === 'mqtt:') {
      parsed.protocol = 'mqtts:';
      if (parsed.port === '1883') parsed.port = '8883';
    }
    if (parsed.protocol !== 'mqtts:' && parsed.protocol !== 'wss:') throw new Error('MQTT_TLS memerlukan mqtts atau wss');
    url = parsed.href;
  }
  const mqtt = { ...config.mqtt, url, topic:env.MQTT_TOPIC || config.mqtt.topic,
    clientId:env.MQTT_CLIENT_ID, username:env.MQTT_USERNAME, password:env.MQTT_PASSWORD };
  return { config:{...config, server:{...config.server,host:env.BTMS_HOST || config.server.host}, logging}, source, dbPath, mqtt };
}
module.exports = { runtime };
