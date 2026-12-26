'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const Database = require('better-sqlite3');

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function waitForSimulator(port, child) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) {
        const health = await response.json();
        if (health.database?.telemetrySamples > 0) return health;
      }
    } catch (error) {
      if (error.name !== 'TypeError') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('simulator telemetry was not written to SQLite within 10 seconds');
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btms-simulator-db-'));
  const databasePath = path.join(dir, 'simulator.sqlite');
  const port = await unusedPort();
  const child = spawn(process.execPath, ['server/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      SIM: '1',
      PORT: String(port),
      BTMS_SIM_DB_PATH: databasePath, BTMS_DATA_DIR: dir
    },
    stdio: 'ignore'
  });

  try {
    const health = await waitForSimulator(port, child);
    assert.equal(health.source, 'sim');
    assert.ok(health.database.telemetrySamples > 0);

    const database = new Database(databasePath, { readonly: true });
    const row = database.prepare(`
      SELECT COUNT(*) AS count, d.source AS source,
             SUM(s.status IS NOT NULL) AS withStatus,
             (SELECT COUNT(*) FROM cell_readings) AS cells
      FROM telemetry_samples s JOIN devices d ON d.device_id = s.device_id
    `).get();
    database.close();

    assert.ok(row.count > 0);
    assert.equal(row.source, 'simulator');
    assert.equal(row.withStatus, row.count, 'status proteksi tersimpan per sampel');
    assert.ok(row.cells >= row.count * 6, 'pembacaan per sel tersimpan');
    console.log(`Simulator SQLite persistence: OK (${row.count} sample(s))`);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});