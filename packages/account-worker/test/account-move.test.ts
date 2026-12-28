import { HttpResponse, http } from 'msw';
import { domainsFromSettings, hostedServiceSuffix } from '@gitspace/protocol-environment/domains';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import type { ExportedWorkspaceContext } from '@gitspace/runtime-core';
import { Install, type InstallOptions } from '../../deployment/src/move/install.js';
import { Mover, type RepositoryCarrier } from '../../deployment/src/move/mover.js';
import { spaceContextNames } from '../src/account-objects.js';
import { ASLEEP, asleepRefusal, closeWhileAsleep } from '../src/asleep.js';
import worker from '../src/index.js';
import { encodeMoved } from '../src/moved-value.js';
import { automationValue } from '../src/project-automations.js';
import type { SecretUser } from '../src/project-secrets.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { spaceContext } from '../src/space-context-move.js';
import type { BudgetedDurableObject } from '../src/storage-quarantine.js';
import { workspaceDrive } from '../src/workspace-drive.js';
import { NEW_INSTALL, newInstall, newInstallEnv } from './account-move-worker.js';
import { bakery } from './bakery.js';
import { network } from './network.js';
import { ssecBucket } from './tenant-store-fixture.js';

/** The private half of the operator key `vitest.config.ts` deploys both installs with. */
const operatorKey = Uint8Array.from({ length: 32 }, (_, index) => 200 - index);
const DAY = 24 * 60 * 60_000;
const commit = (digit: string) => digit.repeat(40);
const LONG_PROJECT = `gitspace-source-${'3f'.repeat(16)}`, LONG_WORKSPACE = 'proofing-schedule-for-the-overnight-batches-4f1c2a9b';

/** The account's own store encrypts as R2 does; the new install's takes no key, as Cell. */
const data = ssecBucket(env.DATA);
const old: Env = { ...env, DATA: data, BLOBS: data };
const now = newInstallEnv(env);
const noRepositories: Artifacts = { ...env.ARTIFACTS, list: async () => ({ repos: [], total: 0 }) };

interface Changes { from?: Partial<InstallOptions>; to?: Partial<InstallOptions> }
function installs(change: Changes = {}) {
  const wait = async () => {};
  return {
    from: new Install({ url: env.ACCOUNT_URL, operatorKey, wait, fetch: request => worker.fetch(request, { ...old, ARTIFACTS: noRepositories }), ...change.from }),
    to: new Install({ url: NEW_INSTALL.url, operatorKey, wait, fetch: request => worker.fetch(request, { ...now, ACCOUNT_ASLEEP: newInstall.asleep ? 'true' : undefined, ARTIFACTS: noRepositories }), ...change.to }),
  };
}
const git: RepositoryCarrier = { carry: async () => 'same', difference: async () => null };
function mover(change: Changes = {}) {
  const said: string[] = [];
  return { said, mover: new Mover({ ...installs(change), git, say: line => said.push(line) }) };
}
const move = (moving: Mover) => moving.move({ stopRunning: false, leaveUnsaved: false });

function isNamespace(value: unknown): value is DurableObjectNamespace<BudgetedDurableObject> { return typeof value === 'object' && value !== null && 'idFromName' in value; }
/** An object of the second install, by its binding there. */
function arrivedObject(binding: string, name: string): DurableObjectStub<BudgetedDurableObject> {
  const namespace: unknown = Reflect.get(now, binding);
  if (!isNamespace(namespace)) throw new Error(`${binding} is no namespace`);
  return namespace.get(namespace.idFromName(name));
}

/** Has the second install run as if it were deployed again. */
async function deploy(asleep: boolean): Promise<void> {
  newInstall.asleep = asleep;
  for (const { binding, as } of await installs().from.objects(await installs().to.facts())) {
    await runInDurableObject(arrivedObject(binding, as), (_instance, state) => { state.abort('Deployed again'); }).catch(() => undefined);
  }
}

const reader: SecretUser = {
  actor: { principalId: 'p-owner', kind: 'person', accountRole: 'owner', projectRole: 'lead', holding: false, device: 'machine' },
  name: 'Maya', roleIds: ['lead'], projectName: 'Riverbend', roleNames: { lead: 'Lead' },
};
const secretOf = async (at: Env, projectId: string) => (await at.PROJECT_SECRETS.getByName(at.ACCOUNT_ID).materialize({ projectId, names: ['OVEN_TOKEN'], workspaceId: null, user: reader, channel: 'script' })).map(({ value }) => value);

function goalOf(title: string) {
  return { id: 'goal-a', title, summary: 'No loaf waits for an oven.', phase: 'review' as const, updatedBy: 'maya', requirements: [{ id: 'ovens', title: 'Ovens', description: '', required: true, status: 'missing' as const, workflowNodeId: null, criterionId: null, evidence: [] }] };
}

/** Riverbend Bakery: two projects, one of them with ids past Cell's key limit, and something in every kind of store. */
async function fillAccount(): Promise<Filled> {
  const account = env.ACCOUNT_ID, vaultKey = credentialProtocolBase64.encode(new Uint8Array(32).fill(71));
  await env.CREDENTIALS.getByName(account).bootstrap({ userId: account, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey });
  await env.PROJECT_SECRETS.getByName(account).bootstrap({ userId: account, vaultKey });
  await env.USER_SETTINGS.getByName(account).setHandle('bootstrap', 0, env.TENANT_ID);
  await env.USER_STORAGE.getByName(account).beginProvisioning({ userId: account, gitBucketName: env.STORAGE_BUCKET });
  await env.USER_STORAGE.getByName(account).markReady({ userId: account, gitBucketName: env.STORAGE_BUCKET });
  const { projectId, spaceId } = await bakery();
  const long = env.PROJECT_AUTHORITY.getByName(`${account}:${LONG_PROJECT}`);
  const created = await long.bootstrap({ id: LONG_PROJECT, name: 'Overnight', repositoryReference: null, baseBranch: 'main', createdBy: 'maya' });
  await env.USER_PROJECTS.getByName(account).put(await long.setProjectLifecycle(created.revision, 'active'));
  await long.putWorkspace({ id: LONG_WORKSPACE, projectId: LONG_PROJECT, kind: 'worktree', name: 'Proofing', branch: 'proofing', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await env.USER_PROJECTS.getByName(account).putWorkspaceLocation(LONG_WORKSPACE, LONG_PROJECT);

  const conversation: ExportedWorkspaceContext = {
    kind: 'clone', sourceWorkspaceId: 'ws-source', sourceWorkspaceName: 'Oven schedule', sourceConversationId: '1', untilEntryId: 9, compactionEntryId: null, system: { sections: {}, tools: [] },
    entries: [{ sourceEntryId: 8, kind: 'user', model: [{ role: 'user', content: 'Bake the sourdough at 220 for 25 minutes.', timestamp: 4 }] }], addenda: { told: {}, at: {} }, model: null, truncated: false,
  };
  await env.SPACE_AUTHORITY.getByName(`${account}:${spaceId}`).runtimeImportContext({ projectId, workspaceId: spaceId }, JSON.stringify(conversation));

  for (const identity of [{ projectId, spaceId }, { projectId: LONG_PROJECT, spaceId: LONG_WORKSPACE }]) {
    const context = spaceContext(env, account, identity.projectId, identity.spaceId);
    await context.putGoal({ ...identity, expectedRevision: 0, goal: goalOf(`Goal of ${identity.spaceId}`) });
    await context.appendJournalEntry({ ...identity, id: 'first', kind: 'decision', phase: 'review', title: 'Two ovens', body: 'Because.', outcome: null, decisions: ['Two ovens.'], evidence: [], createdBy: 'theo' });
    await runInDurableObject(env.SPACE_CONTEXT.getByName(spaceContextNames(account, identity.projectId, identity.spaceId).old), (_context, { storage }) => {
      const at = '2026-12-27T12:00:00.000Z';
      storage.sql.exec("INSERT INTO inspector_review_threads (thread_id, revision, anchor_json, decision, resolved, created_at, updated_at) VALUES ('thread-a', 1, ?, 'pending', 0, ?, ?)", JSON.stringify({ kind: 'workspace' }), at, at);
      storage.sql.exec("INSERT INTO inspector_review_messages (message_id, thread_id, sequence, value_json) VALUES ('message-a', 'thread-a', 1, ?)", JSON.stringify({ id: 'message-a', authorId: 'mina', body: 'Which oven?', createdAt: at }));
    });
  }
  await env.PROJECT_SECRETS.getByName(account).put({ projectId, name: 'OVEN_TOKEN', value: 'warm-oven', updatedBy: 'maya' });
  await workspaceDrive(old, { projectId, workspaceId: spaceId }).write('notes/menu.txt', 'text/plain', new TextEncoder().encode('Rye, sourdough\n'));
  await data.put(`mail/${spaceId}/m-1/raw.eml`, 'Subject: Flour', { httpMetadata: { contentType: 'message/rfc822' } });
  await data.put(`users/${account}/releases/worker.mjs`, 'a release');
  const automations = env.PROJECT_AUTOMATIONS.getByName(`${account}:${projectId}`);
  const automation = automationValue(await automations.create({ projectId, draft: { name: 'Nightly audit', trigger: { kind: 'schedule', cron: '0 6 * * *' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId: spaceId, instruction: 'Audit the ovens.' }, enabled: true }, by: { principalId: 'p-maya', name: 'Maya' } }));
  await env.FLEET_CATALOG.getByName(account).putMachine({ id: 'counter-laptop', label: 'Counter laptop', state: 'offline', rpcEndpoint: `${env.RELAY_URL}/tunnel/counter-laptop/rpc`, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null });
  // A service URL as its registry and its project keep it.
  const hostname = `menu--ovens${hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID)}`, pointer = JSON.stringify({ hostname, machineId: 'counter-laptop' });
  await runInDurableObject(env.PROJECT_AUTHORITY.getByName(`${account}:${projectId}`), (_project, { storage }) => { storage.sql.exec('INSERT INTO hosted_pointers(hostname, workspace_id, pointer_json) VALUES (?, ?, ?)', hostname, spaceId, pointer); });
  await runInDurableObject(env.HOSTED_ROUTES.getByName(hostname), (_registry, { storage }) => { storage.sql.exec('INSERT INTO pointer(id, tenant, project_id, pointer_json) VALUES (1, ?, ?, ?)', account, projectId, pointer); });
  return { account, projectId, spaceId, automationId: automation.id };
}
interface Filled { account: string; projectId: string; spaceId: string; automationId: string }

/** What people see of the account, read as its pages read it. */
async function readAccount(at: Env, { account, projectId, spaceId }: Filled) {
  const contexts = [{ projectId, spaceId }, { projectId: LONG_PROJECT, spaceId: LONG_WORKSPACE }];
  const transcript = await at.SPACE_AUTHORITY.getByName(`${account}:${spaceId}`).runtimeTranscript({ projectId, workspaceId: spaceId });
  return {
    projects: (await at.USER_PROJECTS.getByName(account).list()).map(({ id, name }) => [id, name]),
    workspaces: await Promise.all([projectId, LONG_PROJECT].map(async id => (await at.PROJECT_AUTHORITY.getByName(`${account}:${id}`).listWorkspaces()).map(({ id: workspaceId, name, branch }) => [workspaceId, name, branch]))),
    conversation: await transcript.text(),
    goals: await Promise.all(contexts.map(async identity => (await spaceContext(at, account, identity.projectId, identity.spaceId).getGoal(identity))?.title)),
    journals: await Promise.all(contexts.map(async identity => (await spaceContext(at, account, identity.projectId, identity.spaceId).listJournal(identity)).map(({ sequence, id }) => [sequence, id]))),
    reviews: await Promise.all(contexts.map(async identity => (await spaceContext(at, account, identity.projectId, identity.spaceId).listReviewThreads(identity)).map(({ messages }) => messages.map(({ body }) => body)))),
    secret: await secretOf(at, projectId),
    drive: new TextDecoder().decode(await workspaceDrive(at, { projectId, workspaceId: spaceId }).read('notes/menu.txt') ?? new Uint8Array()),
    automations: (await at.PROJECT_AUTOMATIONS.getByName(`${account}:${projectId}`).list(projectId)).automations.map(({ id, name, enabled, nextRunAt }) => [id, name, enabled, nextRunAt?.getTime()]),
  };
}

const alarmOf = (stub: DurableObjectStub<BudgetedDurableObject>) => runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
/** The alarm the platform holds for an object, read past everything the object puts before its storage. */
function platformAlarm(stub: DurableObjectStub<BudgetedDurableObject>): Promise<number | null> {
  return runInDurableObject(stub, (_instance, { storage }): Promise<number | null> => Reflect.apply(Reflect.get(Object.getPrototypeOf(storage), 'getAlarm'), storage, []));
}

/** Everything an object stores, its runtime's own tables and the move's record left out. */
function contentsOf(stub: DurableObjectStub<BudgetedDurableObject>): Promise<unknown> {
  return runInDurableObject(stub, async (_instance, { storage }) => ({
    tables: Object.fromEntries(storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> '_account_move' ORDER BY name").toArray()
      .map(({ name }) => [name, storage.sql.exec(`SELECT * FROM "${name}"`).toArray()])),
    entries: [...await storage.list()], alarm: await storage.getAlarm(),
  }));
}
const automationsOf = (at: Env, { account, projectId }: Filled) => at.PROJECT_AUTOMATIONS.getByName(`${account}:${projectId}`);

let outbound: string[] = [];
beforeEach(() => {
  newInstall.asleep = true;
  outbound = [];
  const checkpoint = (workspaceId: string, branch: string) => ({ checkpointRef: `refs/gitspace/spaces/${workspaceId}/checkpoints`, headCommit: commit('1'), branch, indexCommit: commit('1'), trackedWorktreeCommit: commit('1'), worktreeCommit: commit('1'), indexTree: commit('9'), worktreeTree: commit('9') });
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockImplementation(async (_name, workspaceId, branch) => checkpoint(workspaceId, branch));
  vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation(() => ({ readTree: async () => [], readBlob: async () => null, readCommit: async () => null, log: async () => [], close: async () => {} }));
  const info = { id: 'r', name: 'r', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/r.git' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(info);
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(info);
  network.use(http.all('*', ({ request }) => { outbound.push(request.url); return new HttpResponse(null, { status: 599 }); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('moving an account to another install', { timeout: 60_000 }, () => {
  it('brings everything: read there through the normal calls, it is what it was here', async () => {
    const filled = await fillAccount(), before = await readAccount(old, filled);
    expect(before.conversation).toContain('Bake the sourdough at 220');
    const { mover: moving, said } = mover();
    await move(moving);
    expect(said.filter(line => line.startsWith('Differs'))).toEqual([]);
    expect(said).toContainEqual(expect.stringMatching(/^The same at both addresses: \d+ objects, \d+ files/u));
    expect(said.at(-1)).toContain('still asleep');
    const after = await readAccount(now, filled);
    expect(after).toEqual(before);
    // The long-named workspace's context arrived under the name a Cell install calls it by, and no other.
    const names = spaceContextNames(filled.account, LONG_PROJECT, LONG_WORKSPACE);
    expect(names.compact).not.toBe(names.old);
    expect(await runInDurableObject(now.SPACE_CONTEXT.getByName(names.compact), (_context, { storage }) => storage.sql.exec('SELECT COUNT(*) AS n FROM inspector_goals').one().n)).toBe(1);
    // What names the address names the new one.
    expect((await now.USER_SETTINGS.getByName(filled.account).get('reader')).profile.handle).toBe(NEW_INSTALL.handle);
    expect((await now.USER_STORAGE.getByName(filled.account).get())?.gitBucketName).toBe(NEW_INSTALL.bucket);
    expect((await now.FLEET_CATALOG.getByName(filled.account).getMachine('counter-laptop'))?.rpcEndpoint).toBe(`${NEW_INSTALL.relayUrl}/tunnel/counter-laptop/rpc`);
    const url = `menu--ovens${NEW_INSTALL.serviceSuffix}`;
    expect(await runInDurableObject(now.HOSTED_ROUTES.getByName(url), (_registry, { storage }) => storage.sql.exec('SELECT pointer_json FROM pointer').one().pointer_json)).toBe(JSON.stringify({ hostname: url, machineId: 'counter-laptop' }));
    expect(await runInDurableObject(now.PROJECT_AUTHORITY.getByName(`${filled.account}:${filled.projectId}`), (_project, { storage }) => storage.sql.exec('SELECT hostname FROM hosted_pointers').toArray())).toEqual([{ hostname: url }]);
    // Files are readable without a key, with what they said of themselves; the old release's own stayed.
    expect(await (await now.DATA.get(`mail/${filled.spaceId}/m-1/raw.eml`))?.text()).toBe('Subject: Flour');
    expect((await now.DATA.head(`mail/${filled.spaceId}/m-1/raw.eml`))?.httpMetadata?.contentType).toBe('message/rfc822');
    expect(await now.DATA.head(`users/${filled.account}/releases/worker.mjs`)).toBeNull();
  });

  it('carries every kind of table and entry, and what an id counter has given out', async () => {
    const filled = await fillAccount(), storageObject = (at: Env) => at.USER_STORAGE.getByName(filled.account);
    await runInDurableObject(storageObject(env), async (_instance, { storage }) => {
      storage.sql.exec(`CREATE TABLE trays(shelf TEXT NOT NULL, place INTEGER NOT NULL, photo BLOB, weight REAL, note, PRIMARY KEY(shelf, place)) WITHOUT ROWID;
        CREATE TABLE loaf_of(id TEXT PRIMARY KEY, batch TEXT REFERENCES batches(id));
        CREATE TABLE batches(id TEXT PRIMARY KEY);
        CREATE TABLE tickets(id INTEGER PRIMARY KEY AUTOINCREMENT, "for" TEXT);
        CREATE INDEX trays_weight ON trays(weight);
        CREATE TABLE baked(n INTEGER);
        CREATE TRIGGER ticket_made AFTER INSERT ON tickets BEGIN INSERT INTO baked VALUES (new.id); END`);
      for (let place = 0; place < 2_345; place++) storage.sql.exec('INSERT INTO trays VALUES (?, ?, ?, ?, ?)', `shelf ${place % 7}`, place, new Uint8Array([place % 256, 0, 255]), place / 3, place % 2 ? null : 'rye "é" end');
      storage.sql.exec("INSERT INTO batches VALUES ('b-1'); INSERT INTO loaf_of VALUES ('l-1', 'b-1'); DELETE FROM loaf_of; INSERT INTO loaf_of(rowid, id, batch) VALUES (77, 'l-2', 'b-1')");
      storage.sql.exec("INSERT INTO tickets(\"for\") VALUES ('Maya'), ('Theo'), ('Mina'); DELETE FROM tickets WHERE id > 1");
      await storage.put({ map: new Map([['rye', new Date(5)]]), set: new Set([1, 2n]), bytes: new Uint8Array([1, 2]), odd: [undefined, NaN, -Infinity], tag: { $moved: 'Date', value: 3 } });
      await storage.put(Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`many:${String(index).padStart(3, '0')}`, { index }])));
    });
    const before = await contentsOf(storageObject(env));
    await move(mover().mover);
    const after = await contentsOf(storageObject(now));
    // The bucket's name is the new install's; all else is the same, a bigint and a NaN too.
    expect(JSON.stringify(encodeMoved(after))).toBe(JSON.stringify(encodeMoved(before)).replaceAll(env.STORAGE_BUCKET, NEW_INSTALL.bucket));
    await runInDurableObject(storageObject(now), (_instance, { storage }) => {
      expect(storage.sql.exec('SELECT rowid AS at FROM loaf_of').one().at).toBe(77);
      expect(storage.sql.exec("SELECT name FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name").toArray()).toEqual([{ name: 'ticket_made' }, { name: 'trays_weight' }]);
      // Ids 2 and 3 were given out once; nobody gets them again. The trigger did not run for rows that arrived.
      expect(storage.sql.exec("INSERT INTO tickets(\"for\") VALUES ('Sam') RETURNING id").one().id).toBe(4);
      expect(storage.sql.exec('SELECT n FROM baked').toArray().map(({ n }) => n)).toEqual([1, 2, 3, 4]);
    });
  });

  it('a copy that breaks off goes on, and an object cut off half way empties itself and starts again', async () => {
    const filled = await fillAccount(), before = await readAccount(old, filled);
    let left = 90;
    const cut = mover({ to: { fetch: async request => { if (left-- <= 0) throw new Error('The line is cut'); return worker.fetch(request, { ...now, ACCOUNT_ASLEEP: 'true', ARTIFACTS: noRepositories }); } } });
    await expect(move(cut.mover)).rejects.toThrow('Run `move` again to go on');
    // An object that was arriving when its runtime went down: what was there is gone, and it answers nothing.
    const vault = installs().from.object('CREDENTIALS', filled.account), copy = crypto.randomUUID();
    const outline = await vault.outline(NEW_INSTALL.url), target = installs().to.object('USER_SKILLS', 'half-way'), table = outline.tables.find(({ name }) => name === 'vault_config');
    if (!table) throw new Error('The vault has no configuration');
    await target.begin(copy, 'move', { ...outline, tables: [table], schema: [] });
    const page = await vault.rows('vault_config', null);
    await target.loadRows(copy, 'vault_config', null, page.text ?? '', page.digest);
    await runInDurableObject(now.USER_SKILLS.getByName('half-way'), (_instance, state) => { state.abort('Moved to another node'); }).catch(() => undefined);
    expect(await target.status()).toMatchObject({ state: 'broken' });
    expect((await target.outline(null)).tables.some(({ name }) => name === 'vault_config')).toBe(false);
    await expect(target.loadRows(copy, 'vault_config', null, page.text ?? '', page.digest)).rejects.toThrow('starts again');
    await expect(now.USER_SKILLS.getByName('half-way').writtenText('rye')).rejects.toThrow('still arriving');

    const { mover: again, said } = mover();
    await move(again).catch(error => { throw new Error(said.join('\n'), { cause: error }); });
    expect(said[0]).toContain('has stopped already');
    expect(said).toContainEqual(expect.stringMatching(/^\d+ objects copied, [1-9]\d* there already\.$/u));
    // Once more changes nothing.
    const third = mover();
    await move(third.mover);
    expect(third.said).toContainEqual(expect.stringMatching(/^0 objects copied/u));
    expect(await readAccount(now, filled)).toEqual(before);
    // Opening a workspace there wrote its runtime's marks and its status, which a comparison then names; nothing else differs.
    const looked = mover();
    expect(await looked.mover.check()).toBe(false);
    expect(looked.said.filter(line => line.startsWith('Differs')).map(line => line.replace(/^Differs: (\w+) \S+: .*$/u, '$1'))).toEqual(['SPACE_AUTHORITY', 'USER_PROJECTS']);
    expect(looked.said.at(-1)).toContain('which writes that it was');
  });

  it('a rehearsal runs nothing, reaches nobody and leaves the source as it was', async () => {
    const filled = await fillAccount(), before = await readAccount(old, filled);
    const objects = [env.CREDENTIALS.getByName(filled.account), automationsOf(env, filled), env.SPACE_AUTHORITY.getByName(`${filled.account}:${filled.spaceId}`), env.USER_PROJECTS.getByName(filled.account)];
    const stored = await Promise.all(objects.map(contentsOf)), next = await alarmOf(automationsOf(env, filled));
    expect(next).toBeGreaterThan(Date.now());
    outbound = [];
    const { mover: moving, said } = mover();
    await moving.rehearse({ again: false });
    expect(said.at(-1)).toContain('was not changed');
    expect(await Promise.all(objects.map(contentsOf))).toEqual(stored);
    expect(await alarmOf(automationsOf(env, filled))).toBe(next);
    expect(await readAccount(now, filled)).toEqual(before);

    // Nothing is due there: no object of the copy has an alarm, whatever its own code sets.
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit');
    for (const { binding, as } of await installs().from.objects(await installs().to.facts())) expect([binding, as, await platformAlarm(arrivedObject(binding, as))]).toEqual([binding, as, null]);
    const automations = automationsOf(now, filled);
    await runInDurableObject(automations, async (instance, { storage }) => {
      await storage.setAlarm(Date.now() + 5);
      storage.sql.exec('UPDATE automations SET next_run_at = 1');
      await instance.alarm();
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM automation_runs').one().n).toBe(0);
    });
    expect(await platformAlarm(automations)).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    // Nobody is reached, no model is asked and no login refreshed; its own repositories can be read.
    await expect(fetch('https://api.anthropic.com/v1/oauth/token', { method: 'POST' })).rejects.toThrow(ASLEEP);
    await expect(fetch(`${NEW_INSTALL.url}/git/ns/ovens.git/git-receive-pack`, { method: 'POST' })).rejects.toThrow(ASLEEP);
    expect(() => new WebSocket('wss://chatgpt.com/backend-api/codex/responses')).toThrow(ASLEEP);
    const bindings = { ...now };
    closeWhileAsleep(bindings);
    expect(() => bindings.CODEMODE_LOADER.get('x', () => { throw new Error('never loaded'); })).toThrow(ASLEEP);
    expect(outbound).toEqual([]);
    await fetch(`${NEW_INSTALL.url}/git/ns/ovens.git/info/refs?service=git-upload-pack`);
    expect(outbound).toHaveLength(1);
    // Its pages open; nothing can be changed or begun from outside.
    for (const [method, path, answers] of [['GET', '/', true], ['POST', '/rpc', true], ['POST', '/v1/accounts/recover', true], ['POST', '/github/webhook', false], ['POST', '/slack/events', false], ['GET', '/ws?role=machine&id=m', false], ['POST', '/v1/control', false], ['POST', `/api/projects/${filled.projectId}/webhooks/a`, false], ['POST', '/v1/accounts/bootstrap', false]] as const) {
      expect([path, asleepRefusal(new Request(new URL(path, NEW_INSTALL.url), { method }), { ...now, ACCOUNT_ASLEEP: 'true' })?.status ?? null]).toEqual([path, answers ? null : 503]);
    }

    // A rehearsal is never the account: awake, it refuses everything.
    await deploy(false);
    await expect(automationsOf(now, filled).list(filled.projectId)).rejects.toThrow('rehearsal copy');
    await expect(move(mover().mover)).rejects.toThrow('has not arrived there');
    expect(await platformAlarm(automationsOf(now, filled))).toBeNull();
  });

  it('a source that moved says where to, takes no write, has no alarm, and works again after `return`', async () => {
    const filled = await fillAccount(), before = await readAccount(old, filled), next = await alarmOf(automationsOf(env, filled));
    await move(mover().mover);
    // As the account's code does, each call takes its own stub: one held from before an object started again stays broken.
    const context = () => spaceContext(env, filled.account, filled.projectId, filled.spaceId), identity = { projectId: filled.projectId, spaceId: filled.spaceId };
    const where = `This GitSpace account moved to ${NEW_INSTALL.url}. Open it there.`;
    await expect(context().putGoal({ ...identity, expectedRevision: 1, goal: goalOf('Three ovens') })).rejects.toThrow(where);
    await expect(env.USER_PROJECTS.getByName(filled.account).list()).rejects.toThrow(where);
    await expect(env.CREDENTIALS.getByName(filled.account).scopeKey('space:new')).rejects.toThrow(where);
    const relayed = await env.RELAY.getByName(env.RELAY_NAME).fetch('https://relay.internal/health');
    expect([relayed.status, await relayed.text()]).toEqual([503, expect.stringContaining(where)]);
    expect(await platformAlarm(automationsOf(env, filled))).toBeNull();
    // Work that was under way stores nothing more either.
    await expect(runInDurableObject(automationsOf(env, filled), (_instance, { storage }) => storage.sql.exec('DELETE FROM automations'))).rejects.toThrow(where);

    const { mover: back, said } = mover();
    await back.return();
    expect(said.at(-1)).toContain('again');
    expect(await readAccount(old, filled)).toEqual(before);
    await vi.waitFor(async () => expect(await alarmOf(automationsOf(env, filled))).toBe(next));
    // Moved again later, it arrives anew with what changed meanwhile.
    await context().putGoal({ ...identity, expectedRevision: 1, goal: goalOf('Three ovens') });
    await move(mover().mover);
    expect((await spaceContext(now, filled.account, filled.projectId, filled.spaceId).getGoal(identity))?.title).toBe('Three ovens');
  });

  it('wakes with its alarms: a schedule missed during the standstill runs once, and the indexes fill themselves', async () => {
    const filled = await fillAccount();
    await move(mover().mover);
    // Three nights pass while it stands still.
    await runInDurableObject(automationsOf(now, filled), (_instance, { storage }) => { storage.sql.exec('UPDATE automations SET next_run_at = ?', Date.now() - 3 * DAY); });
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { from } = installs();
    await deploy(false);
    const { mover: moving, said } = mover();
    await move(moving);
    expect(said).toEqual([expect.stringContaining(`The account works at ${NEW_INSTALL.url}.`), expect.stringContaining(`"relayUrl": "${NEW_INSTALL.relayUrl}", "handle": "work"`)]);
    const automations = automationsOf(now, filled);
    await runInDurableObject(automations, async instance => { await instance.alarm(); });
    const runs = await runInDurableObject(automations, (_instance, { storage }) => storage.sql.exec('SELECT automation_id FROM automation_runs').toArray());
    expect(runs).toEqual([{ automation_id: filled.automationId }]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(await alarmOf(automations)).toBeGreaterThan(Date.now());
    // History search has built its index anew from the transcript.
    const space = now.SPACE_AUTHORITY.getByName(`${filled.account}:${filled.spaceId}`), identity = { projectId: filled.projectId, workspaceId: filled.spaceId };
    const found = await space.runtimeHistorySearch(identity, { query: 'sourdough', offset: 0, limit: 5 });
    expect(found.hits.length).toBeGreaterThan(0);
    await vi.waitFor(async () => { await runDurableObjectAlarm(space); expect(await runInDurableObject(space, (_instance, { storage }) => storage.sql.exec('SELECT built_at FROM history_search_state').one().built_at)).not.toBeNull(); });
    // The old address stays stopped, and there is no way back past this point.
    await expect(mover().mover.return()).rejects.toThrow('is awake');
    expect(await from.object('USER_PROJECTS', filled.account).status()).toMatchObject({ state: 'moved' });
  });

  it('answers only the operator key of this move, and only while it is deployed', async () => {
    const { account } = await fillAccount(), ask = (at: Env, options: Partial<InstallOptions> = {}) => new Install({ url: env.ACCOUNT_URL, operatorKey, wait: async () => {}, fetch: request => worker.fetch(request, at), ...options });
    await expect(ask({ ...old, ACCOUNT_MOVE_KEY: undefined }).facts()).rejects.toMatchObject({ code: 'MOVE_NOT_DEPLOYED' });
    await expect(ask(old, { operatorKey: new Uint8Array(32).fill(9) }).object('CREDENTIALS', account).rows('vault_config', null)).rejects.toMatchObject({ code: 'MOVE_UNAUTHORIZED' });
    const unsigned = await worker.fetch(new Request(`${env.ACCOUNT_URL}/v1/account-move`, { method: 'POST', body: JSON.stringify({ op: 'object', binding: 'CREDENTIALS', name: account, step: { step: 'rows', table: 'vault_config', after: null, digestOnly: false, change: [] } }) }), old);
    expect([unsigned.status, await unsigned.text()]).toEqual([401, expect.not.stringContaining('vault_key')]);
    // Signed for one request, it opens no other.
    let signed = '';
    await ask(old, { fetch: request => { signed = request.headers.get('authorization') ?? ''; return worker.fetch(request, old); } }).facts();
    const reused = await worker.fetch(new Request(`${env.ACCOUNT_URL}/v1/account-move`, { method: 'POST', headers: { authorization: signed }, body: JSON.stringify({ op: 'repositories' }) }), old);
    expect(reused.status).toBe(401);
    // An object refuses by itself too, should a path to it forget to ask.
    await runInDurableObject(env.CREDENTIALS.getByName(account), async instance => {
      Object.defineProperty(instance, 'env', { value: { ...env, ACCOUNT_MOVE_KEY: undefined } });
      await expect(instance.accountMove(JSON.stringify({ step: 'outline', stop: null }))).rejects.toThrow('is not being moved');
    });
    // Nothing is written over an account that works.
    const outline = await ask(old).object('USER_SKILLS', account).outline(null);
    await expect(ask(old).object('USER_SKILLS', account).begin(crypto.randomUUID(), 'rehearsal', outline)).rejects.toMatchObject({ code: 'INSTALL_AWAKE' });
    await expect(ask(old).makeRepository({ name: 'r', description: null, defaultBranch: 'main', readOnly: false })).rejects.toMatchObject({ code: 'INSTALL_AWAKE' });
  });

  it('stops nothing while something runs, a computer holds unsaved work, or a repository cannot come whole', async () => {
    const filled = await fillAccount(), works = async () => (await env.USER_PROJECTS.getByName(filled.account).list()).length;
    const machines = (raw: unknown) => JSON.stringify(raw).includes(filled.spaceId) ? [{ machineId: 'counter-laptop', online: true }] : [];
    const work = vi.spyOn(SpaceAuthorityDO.prototype, 'moveWork').mockImplementation(async raw => ({
      turns: machines(raw).length, programs: machines(raw).map(({ machineId }) => ({ machineId, name: 'bun-test' })), machines: machines(raw), unread: [],
    }));
    await expect(move(mover().mover)).rejects.toThrow(/Something still runs, so nothing was stopped:\n {2}Ovens: 1 agent working\n {2}Ovens: bun-test on counter-laptop/u);
    expect(await works()).toBe(2);

    const stopped = vi.spyOn(SpaceAuthorityDO.prototype, 'moveStopWork').mockImplementation(async () => {
      work.mockImplementation(async raw => ({ turns: 0, programs: [], machines: machines(raw), unread: [] }));
    });
    vi.spyOn(SpaceAuthorityDO.prototype, 'moveSave').mockResolvedValue({ machineId: 'counter-laptop', saved: false, unsaved: ['big.bin'], reason: null });
    const unsaved = mover();
    await expect(unsaved.mover.move({ stopRunning: true, leaveUnsaved: false })).rejects.toThrow('only on a computer');
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(unsaved.said).toContain('Not saved: Ovens on counter-laptop: big.bin');
    expect(await works()).toBe(2);

    const repositories: RepositoryCarrier = { carry: async () => { throw new Error('refs/heads/rye: 80 MiB in one file'); }, difference: async () => null };
    const one: Artifacts = { ...env.ARTIFACTS, list: async () => ({ repos: [{ id: 'r', name: 'workspace-ovens', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false }], total: 1 }) };
    const moving = new Mover({ ...installs({ from: { fetch: request => worker.fetch(request, { ...old, ARTIFACTS: one }) } }), git: repositories, say: () => {} });
    await expect(moving.move({ stopRunning: false, leaveUnsaved: true })).rejects.toThrow('did not arrive whole:\n  workspace-ovens: refs/heads/rye: 80 MiB in one file');
    expect(await works()).toBe(2);
  });
});
