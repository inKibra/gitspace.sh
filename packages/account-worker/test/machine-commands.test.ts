import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { machineCommandsReadSchema } from '@gitspace/protocol/machine-commands';
import { parse, stringify } from 'devalue';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { softwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { browser, enrollPasskey, passkeyProof, type TestBrowser } from './fixtures/passkeys.js';

const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
async function value(from: TestBrowser, path: string, input: unknown, proof: string | null = null): Promise<unknown> {
  const body = stringify({ v: 1, path, input });
  const headers = {
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID, ...(proof === null ? {} : { [STEP_UP_HEADER]: proof }),
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  };
  const response = await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }));
  const text = await response.text();
  // A missing or wrong step-up is refused before the call, in plain JSON.
  if (!response.ok) throw new Error(`${path}: ${text}`);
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

it('a project’s programs may set up a sandbox only after someone confirmed it, and only machines that hold the project read so', async () => {
  const maya = await browser(), projectId = `crumb-${crypto.randomUUID().slice(0, 8)}`, other = `oven-${crypto.randomUUID().slice(0, 8)}`;
  const yubikey = await softwareAuthenticator();
  expect((await enrollPasskey(maya, yubikey)).status).toBe(200);
  await catalog().putMachine({ id: machineId, label: 'Maya’s desk', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
  const path = 'project.commands.setOwnSandboxes', purpose = 'project.own-sandboxes.set';
  expect(await value(maya, 'project.commands.settings', { projectId })).toEqual({ ownSandboxes: false });
  await expect(value(maya, path, { projectId, allowed: true })).rejects.toThrow('STEP_UP');
  // A proof for turning it off, or for another project, confirms nothing here.
  for (const targets of [[projectId, 'forbid'], [other, 'allow']]) await expect(value(maya, path, { projectId, allowed: true }, await passkeyProof(maya, yubikey, { purpose, targets }))).rejects.toThrow('STEP_UP');
  expect(await catalog().projectCommands(projectId)).toEqual({});
  for (const project of [projectId, other]) expect(await value(maya, path, { projectId: project, allowed: true }, await passkeyProof(maya, yubikey, { purpose, targets: [project, 'allow'] }))).toEqual({ ownSandboxes: true });

  expect(await catalog().machineCommandsRead(machineId)).toEqual({ ownSandboxProjects: [] });
  await runInDurableObject(catalog(), (_object, state) => { state.storage.sql.exec('INSERT INTO machine_workspaces(machine_id,workspace_id,project_id) VALUES(?,?,?)', machineId, `${projectId}-w`, projectId); });
  expect(await catalog().machineCommandsRead(machineId)).toEqual({ ownSandboxProjects: [projectId] });
  // An account on an earlier release names none.
  expect(machineCommandsReadSchema.parse({ commandSandbox: 'on' })).toEqual({ commandSandbox: 'on', ownSandboxProjects: [] });

  expect(await value(maya, path, { projectId, allowed: false }, await passkeyProof(maya, yubikey, { purpose, targets: [projectId, 'forbid'] }))).toEqual({ ownSandboxes: false });
  expect(await catalog().machineCommandsRead(machineId)).toEqual({ ownSandboxProjects: [] });
});
