import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { signRpcRequest } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { browser, type TestBrowser } from './fixtures/passkeys.js';

const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
async function value(from: TestBrowser, path: string, input: unknown): Promise<unknown> {
  const body = stringify({ v: 1, path, input });
  const headers = {
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  };
  const text = await (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
  const answer = Answer.parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const machineId = `desk-${crypto.randomUUID()}`;
afterEach(async () => { await catalog().removeMachine(machineId); });

it('a machine’s record holds only what an earlier release knows, and a field a later one left in it is not passed on', async () => {
  const maya = await browser();
  await catalog().putMachine({ id: machineId, label: 'Maya’s desk', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
  await catalog().setMachineOwner(machineId, env.ACCOUNT_ID);
  const known = Object.keys((await catalog().getMachine(machineId)) ?? {}).sort();
  await value(maya, 'machine.updateCommandSandbox', { machineId, commandSandbox: 'off' });
  await value(maya, 'machine.endEarlierPrograms', { machineId });
  expect(await catalog().machineCommands(machineId)).toEqual({ commandSandbox: 'off', endEarlierAt: expect.any(String) });
  const stored = () => runInDurableObject(catalog(), (_object, state) => String(state.storage.sql.exec('SELECT definition_json FROM fleet_machines WHERE machine_id=?', machineId).one().definition_json));
  expect(Object.keys(JSON.parse(await stored())).sort()).toEqual(known);
  await runInDurableObject(catalog(), (_object, state) => {
    state.storage.sql.exec("UPDATE fleet_machines SET definition_json=json_set(definition_json,'$.laterField','x') WHERE machine_id=?", machineId);
    state.storage.sql.exec("UPDATE machine_commands SET settings_json=json_set(settings_json,'$.laterField','x') WHERE machine_id=?", machineId);
  });
  expect(Object.keys((await catalog().getMachine(machineId)) ?? {}).sort()).toEqual(known);
  expect(await catalog().machineCommands(machineId)).toEqual({ commandSandbox: 'off', endEarlierAt: expect.any(String) });
  expect(await value(maya, 'machine.commandSettings', { machineId })).toEqual({ commandSandbox: 'off' });
  expect(await value(maya, 'machines', {})).toEqual(expect.arrayContaining([expect.objectContaining({ id: machineId })]));
});
