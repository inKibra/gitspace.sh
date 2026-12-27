import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { credentialAuthorityGrantPayload, credentialProtocolBase64, signedCredentialAuthorityGrantSchema, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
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
const FULL = ['command-sandbox:full', 'login:aws', 'login:wrangler', 'login:pulumi'];
/** A computer that reports `features`. `id`: one that was paired. */
async function computer(owner: string | null, features = FULL, id = `desk-${crypto.randomUUID()}`): Promise<string> {
  machines.push(id);
  await catalog().putMachine({ id, label: 'Maya’s desk', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
  if (owner !== null) await catalog().setMachineOwner(id, owner);
  await env.TENANT_RELEASES.getByName(env.ACCOUNT_ID).machineProtocol(id, { version: null, platform: 'linux-x64', features });
  return id;
}
const Pairing = z.object({ value: z.object({ pairingId: z.string(), token: z.string() }) });
const Inspected = z.object({ value: signedCredentialAuthorityGrantSchema.pick({ grant: true, issuerChain: true }) });
/** Pairs a new computer from `from`'s browser, as Add a computer does, and answers its machine id. */
async function paired(from: TestBrowser): Promise<string> {
  const post = async (operation: string, payload: object, deviceId = from.deviceId, key = from.key): Promise<unknown> => {
    const path = `/v1/machine-pairings/${operation}`, body = new TextEncoder().encode(JSON.stringify({ userId: env.ACCOUNT_ID, ...payload }));
    const answer = await SELF.fetch(new URL(path, env.ACCOUNT_URL), { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-gitspace-device': signRpcRequest({ deviceId, signingPrivateKey: key, method: 'POST', path, body }) } });
    if (answer.status !== 200) throw new Error(`${operation}: ${await answer.text()}`);
    return answer.json();
  };
  const machineKey = ed25519.utils.randomSecretKey(), machineId = `desk-${crypto.randomUUID()}`;
  const { value: { pairingId, token } } = Pairing.parse(await post('create', { owner: 'team' }));
  await post('claim', { pairingId, token, machineId, label: 'Desk', signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(x25519.utils.randomSecretKey())) }, pairingId, machineKey);
  const { value: { grant, issuerChain } } = Inspected.parse(await post('inspect', { pairingId }));
  await post('approve', { pairingId, grant: { grant, issuerChain, signature: credentialProtocolBase64.encode(ed25519.sign(credentialAuthorityGrantPayload(grant), from.key)) } });
  invalidateDeviceAuthority();
  return machineId;
}
async function project(name: string): Promise<string> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  return projectId;
}
async function allow(from: TestBrowser, use: { machineId: string; projectId: string; login: string; mine?: boolean }): Promise<unknown> {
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

it('no login is let in by anyone but the computer’s person, or into a project with somebody else in it', async () => {
  const maya = await browser(), other = await browser(), mina = `p-mina-${crypto.randomUUID()}`;
  await actAs(other.deviceId, mina, 'member');
  const projectId = await project('Storefront'), own = await computer(env.ACCOUNT_ID), team = await computer(null), minas = await computer(mina);
  await expect(allow(maya, { machineId: team, projectId, login: 'aws' })).rejects.toThrow('GitSpace doesn’t know who connected');
  await expect(allow(maya, { machineId: minas, projectId, login: 'aws' })).rejects.toThrow('Only the person whose computer');
  await expect(allow(other, { machineId: own, projectId, login: 'aws' })).rejects.toThrow('Machine does not exist');
  await index().putProjectMember({ projectId, principalId: mina, roleId: 'viewer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await expect(allow(maya, { machineId: own, projectId, login: 'aws' })).rejects.toThrow('approved script');
  // On Mina's own computer too: the team's Owner is in every project.
  await expect(allow(other, { machineId: minas, projectId, login: 'aws' })).rejects.toThrow('approved script');
  expect(await value(maya, 'machine.commandSettings', { machineId: own })).toMatchObject({ projects: expect.arrayContaining([{ projectId, name: 'Storefront', alone: false }]) });
  expect(await value(maya, 'machine.commandSettings', { machineId: minas })).toEqual({ decider: 'no', found: [], logins: [], projects: [] });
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
  expect((await rows(machineId)).filter((row) => row.action === 'machine-login.end').map((row) => row.detail.why)).toEqual(['somebody else is in the project', 'the computer changed hands']);
});

it('the team’s only Owner lets one in on a team machine they connected, nobody else does, and nobody once there is a second Owner', async () => {
  const maya = await browser(), admin = await browser(), mina = `p-mina-${crypto.randomUUID()}`, ada = `p-ada-${crypto.randomUUID()}`;
  await actAs((await browser()).deviceId, mina, 'member');
  await actAs(admin.deviceId, ada, 'admin');
  const projectId = await project('Storefront'), machineId = await computer(null, FULL, await paired(maya)), use = { machineId, projectId, login: 'aws' };
  expect(await value(maya, 'machine.commandSettings', { machineId })).toMatchObject({ decider: 'you', found: ['aws', 'wrangler', 'pulumi'], projects: expect.arrayContaining([{ projectId, name: 'Storefront', alone: true }]) });
  expect(await value(admin, 'machine.commandSettings', { machineId })).toEqual({ decider: 'no', found: [], logins: [], projects: [] });
  await expect(allow(admin, use)).rejects.toThrow('Only the team’s Owner');
  expect(await allow(maya, use)).toMatchObject({ logins: [{ projectId, login: 'aws' }] });
  await value(maya, 'people.setAccountRole', { principalId: mina, accountRole: 'owner' }, await recoveryProof(maya, { purpose: 'team.account-role.set', targets: [mina, 'owner'] }));
  expect((await catalog().machineCommands(machineId)).logins).toEqual([]);
  expect(await value(maya, 'machine.commandSettings', { machineId })).toMatchObject({ decider: 'several-owners', found: [] });
  await expect(allow(maya, use)).rejects.toThrow('several Owners');
  await value(maya, 'people.setAccountRole', { principalId: mina, accountRole: 'member' }, await recoveryProof(maya, { purpose: 'team.account-role.set', targets: [mina, 'member'] }));
  // It is allowed again only by being allowed again, and giving the computer to the same person ends it too.
  expect(await value(maya, 'machine.commandSettings', { machineId })).toMatchObject({ decider: 'you', logins: [] });
  await allow(maya, use);
  await value(maya, 'machine.setOwner', { machineId, owner: env.ACCOUNT_ID });
  expect((await catalog().machineCommands(machineId)).logins).toEqual([]);
});

it('nobody lets one in on a team machine somebody else connected, whatever they say', async () => {
  const maya = await browser(), other = await browser();
  await actAs(other.deviceId, `p-ada-${crypto.randomUUID()}`, 'admin');
  const projectId = await project('Ledger'), machineId = await computer(null, FULL, await paired(other)), use = { machineId, projectId, login: 'aws' };
  expect(await value(maya, 'machine.commandSettings', { machineId })).toEqual({ decider: 'connected-by-other', found: [], logins: [], projects: [] });
  for (const mine of [false, true]) await expect(allow(maya, { ...use, mine })).rejects.toThrow('Somebody else connected');
});

it('where nobody knows who connected a team machine, its only Owner says that its logins are theirs, until it changes hands or somebody else is an Owner', async () => {
  const maya = await browser(), admin = await browser(), mina = `p-mina-${crypto.randomUUID()}`;
  await actAs((await browser()).deviceId, mina, 'member');
  await actAs(admin.deviceId, `p-ada-${crypto.randomUUID()}`, 'admin');
  const [projectId, second] = [await project('Ledger'), await project('Menu')], machineId = await computer(null), use = { machineId, projectId, login: 'aws' };
  const decider = async () => z.object({ decider: z.string() }).parse(await value(maya, 'machine.commandSettings', { machineId })).decider;
  expect(await value(maya, 'machine.commandSettings', { machineId })).toMatchObject({ decider: 'connection-unknown', found: ['aws', 'wrangler', 'pulumi'] });
  expect(await value(admin, 'machine.commandSettings', { machineId })).toEqual({ decider: 'no', found: [], logins: [], projects: [] });
  await expect(allow(maya, use)).rejects.toThrow('doesn’t know who connected');
  await expect(allow(admin, { ...use, mine: true })).rejects.toThrow('Only the team’s Owner');
  // The passkey confirms the statement too: one for the login alone doesn't carry it.
  const alone = procedureStepUp('machine.setLogin', { ...use, allowed: true });
  if (!alone) throw new Error('Letting a login in takes a step-up');
  expect(await call(maya, 'machine.setLogin', { ...use, allowed: true, mine: true }, await recoveryProof(maya, alone.action))).not.toContain('"ok"');
  expect(await decider()).toBe('connection-unknown');

  expect(await allow(maya, { ...use, mine: true })).toMatchObject({ decider: 'you', logins: [{ projectId, login: 'aws' }] });
  // It is said once for a machine.
  expect(await allow(maya, { ...use, projectId: second })).toMatchObject({ decider: 'you' });
  expect((await rows(machineId)).map((row) => row.detail.mine)).toEqual(['yes', undefined]);
  for (const used of [projectId, second]) await value(maya, 'machine.setLogin', { ...use, projectId: used, allowed: false });
  expect(await decider()).toBe('you');

  await value(maya, 'people.setAccountRole', { principalId: mina, accountRole: 'owner' }, await recoveryProof(maya, { purpose: 'team.account-role.set', targets: [mina, 'owner'] }));
  expect(await decider()).toBe('several-owners');
  await value(maya, 'people.setAccountRole', { principalId: mina, accountRole: 'member' }, await recoveryProof(maya, { purpose: 'team.account-role.set', targets: [mina, 'member'] }));
  expect(await decider()).toBe('connection-unknown');

  await allow(maya, { ...use, mine: true });
  await value(maya, 'machine.setOwner', { machineId, owner: env.ACCOUNT_ID });
  await value(maya, 'machine.setOwner', { machineId, owner: null });
  expect(await decider()).toBe('connection-unknown');
});

it('one is let in only where the sandbox is Full and the login is there, and what a computer has is for whoever decides', async () => {
  const maya = await browser(), projectId = await project('Menu');
  for (const sandbox of ['restart', 'partial', 'off']) {
    const machineId = await computer(env.ACCOUNT_ID, [`command-sandbox:${sandbox}`, 'login:aws']);
    await expect(allow(maya, { machineId, projectId, login: 'aws' })).rejects.toThrow('only while the command sandbox');
  }
  const machineId = await computer(env.ACCOUNT_ID);
  await expect(allow(maya, { machineId, projectId, login: 'pscale' })).rejects.toThrow('found no PlanetScale');
  expect((await env.TENANT_RELEASES.getByName(env.ACCOUNT_ID).machineReports())[machineId]?.features).toEqual(['command-sandbox:full']);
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
