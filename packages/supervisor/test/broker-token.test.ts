import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { brokerToken, DaemonBrokerClient } from '../src/client.js';

test('a client asks for the secret of the broker it reached, one that started meanwhile included', async () => {
  const root = mkdtempSync(join(homedir(), '.gitspace-token-'));
  // Reading this file waits until the broker, once connected to, writes it.
  expect(Bun.spawnSync(['mkfifo', join(root, 'token')]).exitCode).toBe(0);
  const server = createServer(async socket => {
    await writeFile(join(root, 'token'), 'made-at-start');
    const [asked] = await once(socket, 'data');
    socket.end(JSON.stringify(JSON.parse(String(asked)).token === 'made-at-start' ? { ok: true, value: { op: 'list', daemons: [] } } : { ok: false, error: 'refused', code: 'SUPERVISOR_FAILURE' }) + '\n');
  });
  try {
    server.listen(join(root, 'broker.sock'));
    await once(server, 'listening');
    expect(await new DaemonBrokerClient(root).request({ op: 'list' })).toEqual({ op: 'list', daemons: [] });
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a broker’s secret is one for all who start it, and is never read half made', async () => {
  const root = mkdtempSync(join(homedir(), '.gitspace-token-'));
  const folders = Array.from({ length: 200 }, (_, index) => mkdtempSync(join(root, `${index}-`)));
  // Another thread reads each file from before it is there.
  const reader = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { readFileSync } = require('node:fs');
    parentPort.postMessage('reading');
    parentPort.postMessage(workerData.map(file => { for (;;) { try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; } } }));
  `, { eval: true, workerData: folders.map(folder => join(folder, 'token')) });
  try {
    await once(reader, 'message');
    const read = once(reader, 'message');
    const made: string[] = [];
    for (const folder of folders) {
      const [one = '', two] = await Promise.all([brokerToken(folder), brokerToken(folder)]);
      expect(two).toBe(one);
      expect(one).toHaveLength(43);
      made.push(one);
    }
    expect((await read)[0]).toEqual(made);
    expect(folders.flatMap(folder => readdirSync(folder))).toEqual(folders.map(() => 'token'));
  } finally { await reader.terminate(); rmSync(root, { recursive: true, force: true }); }
});
