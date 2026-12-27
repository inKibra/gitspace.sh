import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { auditOutbox, browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';
import { actAs } from './principals.js';

const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
async function call(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<string> {
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  if (stepUp) headers.set(STEP_UP_HEADER, stepUp);
  return (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
}
async function value(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<unknown> {
  const text = await call(from, path, input, stepUp), answer = Answer.parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const machines: string[] = [];
afterEach(async () => { for (const id of machines.splice(0)) await catalog().removeMachine(id); });
async function computer(owner: string | null): Promise<string> {
  const id = `desk-${crypto.randomUUID()}`;
  machines.push(id);
  await catalog().putMachine({ id, label: 'Maya’s desk', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
  if (owner !== null) await catalog().setMachineOwner(id, owner);
  return id;
}
async function project(name: string): Promise<string> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  return projectId;
}
async function allow(from: TestBrowser, use: { machineId: string; projectId: string; login: string }): Promise<unknown> {
  const input = { ...use, allowed: true }, stepUp = procedureStepUp('machine.setLogin', input);
  if (!stepUp) throw new Error('Letting a login in takes a step-up');
  return value(from, 'machine.setLogin', input, await recoveryProof(from, stepUp.action));
}
const rows = async (machineId: string) => (await auditOutbox()).filter((row) => typeof row.action === 'string' && row.action.startsWith('machine-login.') && row.detail.machineId === machineId);

it('a person lets a project use a login of their own computer with their passkey, until they take it back', async () => {
  const maya = await browser(), machineId = await computer(env.ACCOUNT_ID), projectId = await project('Oven timers');
  const use = { machineId, projectId, login: 'aws' };
  expect(await call(maya, 'machine.setLogin', { ...use, allowed: true })).toContain('to confirm this');
  expect(await allow(maya, use)).toMatchObject({ logins: [{ projectId, login: 'aws' }], projects: expect.arrayContaining([{ projectId, name: 'Oven timers', alone: true }]) });
  // Nobody chose a sandbox setting, and letting a login in chooses none: the machine's own default stays.
  expect(await catalog().machineCommands(machineId)).toStrictEqual({ logins: [{ projectId, login: 'aws' }] });
  expect(await value(maya, 'machine.setLogin', { ...use, allowed: false })).toMatchObject({ logins: [] });
  expect((await rows(machineId)).map((row) => [row.action, row.actor, row.detail.login])).toEqual([['machine-login.allow', env.ACCOUNT_ID, 'AWS'], ['machine-login.end', env.ACCOUNT_ID, 'AWS']]);
});

it('no login is let into a team machine, by anyone but its person, or into a project with somebody else in it', async () => {
  const maya = await browser(), other = await browser(), mina = `p-mina-${crypto.randomUUID()}`;
  await actAs(other.deviceId, mina, 'member');
  const projectId = await project('Storefront'), own = await computer(env.ACCOUNT_ID), team = await computer(null), minas = await computer(mina);
  await expect(allow(maya, { machineId: team, projectId, login: 'aws' })).rejects.toThrow('only on somebody’s own computer');
  await expect(allow(maya, { machineId: minas, projectId, login: 'aws' })).rejects.toThrow('Only the person whose computer');
  await expect(allow(other, { machineId: own, projectId, login: 'aws' })).rejects.toThrow('Machine does not exist');
  await index().putProjectMember({ projectId, principalId: mina, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await expect(allow(maya, { machineId: own, projectId, login: 'aws' })).rejects.toThrow('approved script');
  // On Mina's own computer too: the team's Owner is in every project.
  await expect(allow(other, { machineId: minas, projectId, login: 'aws' })).rejects.toThrow('approved script');
  expect(await value(maya, 'machine.commandSettings', { machineId: own })).toMatchObject({ projects: expect.arrayContaining([{ projectId, name: 'Storefront', alone: false }]) });
  expect(await value(maya, 'machine.commandSettings', { machineId: minas })).toEqual({ logins: [], projects: [] });
});

it('a login ends for good once somebody joins the project, and once the computer changes hands', async () => {
  const maya = await browser(), mina = `p-mina-${crypto.randomUUID()}`;
  await actAs((await browser()).deviceId, mina, 'member');
  const machineId = await computer(env.ACCOUNT_ID), [joined, given] = [await project('Shelves'), await project('Recipes')];
  for (const projectId of [joined, given]) await allow(maya, { machineId, projectId, login: 'pulumi' });
  await value(maya, 'projects.members.add', { projectId: joined, principalId: mina, roleId: 'viewer' });
  expect((await catalog().machineCommands(machineId)).logins).toEqual([{ projectId: given, login: 'pulumi' }]);
  await value(maya, 'projects.members.remove', { projectId: joined, principalId: mina });
  expect((await catalog().machineCommands(machineId)).logins).toHaveLength(1);
  await value(maya, 'machine.setOwner', { machineId, owner: null });
  expect((await catalog().machineCommands(machineId)).logins).toEqual([]);
  expect((await rows(machineId)).filter((row) => row.action === 'machine-login.end').map((row) => row.detail.why)).toEqual(['somebody else is in the project', 'the computer is no longer that person’s']);
});

it('a machine’s record holds only what an earlier release knows, and a field a later one left in it is not passed on', async () => {
  const maya = await browser(), machineId = await computer(env.ACCOUNT_ID), projectId = await project('Ledger');
  const known = Object.keys((await catalog().getMachine(machineId)) ?? {}).sort();
  await value(maya, 'machine.updateCommandSandbox', { machineId, commandSandbox: 'off' });
  await value(maya, 'machine.endEarlierPrograms', { machineId });
  await allow(maya, { machineId, projectId, login: 'wrangler' });
  expect(await catalog().machineCommands(machineId)).toEqual({ commandSandbox: 'off', endEarlierAt: expect.any(String), logins: [{ projectId, login: 'wrangler' }] });
  const stored = () => runInDurableObject(catalog(), (_object, state) => String(state.storage.sql.exec('SELECT definition_json FROM fleet_machines WHERE machine_id=?', machineId).one().definition_json));
  expect(Object.keys(JSON.parse(await stored())).sort()).toEqual(known);
  await runInDurableObject(catalog(), (_object, state) => { state.storage.sql.exec("UPDATE fleet_machines SET definition_json=json_set(definition_json,'$.laterField','x') WHERE machine_id=?", machineId); });
  expect(Object.keys((await catalog().getMachine(machineId)) ?? {}).sort()).toEqual(known);
  expect(await value(maya, 'machines', {})).toEqual(expect.arrayContaining([expect.objectContaining({ id: machineId })]));
});
