import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability } from '@gitspace/protocol';
import { personalCredentialsId } from '@gitspace/protocol/inference';
import { parse, stringify } from 'devalue';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { NeedsReader } from '../src/needs-you/reader.js';
import { settingsNeeds } from '../src/needs-you/settings-needs.js';

const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write'];
interface Person { deviceId: string; principalId: string; request(envelope: unknown): Request }

/** A new browser of the account: the Owner's, or, with `as`, a person's with that account role. */
async function browser(as?: { name: string; accountRole: 'admin' | 'member' }): Promise<Person> {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  const request = (envelope: unknown) => {
    const body = stringify(envelope);
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
    return new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } });
  };
  if (!as) return { deviceId: binding.deviceId, principalId: userId, request };
  const principalId = `p-${as.name.toLowerCase()}-${crypto.randomUUID()}`;
  await actAs(binding.deviceId, principalId, as.accountRole);
  await runInDurableObject(vault, (_instance, state) => { state.storage.sql.exec('UPDATE principals SET display_name=? WHERE principal_id=?', as.name, principalId); });
  return { deviceId: binding.deviceId, principalId, request };
}
async function project(): Promise<string> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  return projectId;
}
const join = (projectId: string, person: Person, roleId: string) =>
  env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: person.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });

const NeedsYou = z.object({
  items: z.array(z.object({ id: z.string(), projectId: z.string(), count: z.number(), automation: z.object({ name: z.string(), runId: z.string(), enabledBy: z.object({ principalId: z.string(), name: z.string() }).nullable() }) })),
  notices: z.array(z.object({ id: z.number(), kind: z.string() })),
});
async function call(person: Person, path: string, input: unknown): Promise<unknown> {
  const text = await (await SELF.fetch(person.request({ v: 1, path, input }))).text();
  const parsed = z.object({ status: z.literal('ok'), value: z.unknown() }).safeParse(parse(text));
  if (!parsed.success) throw new Error(`${path}: ${text}`);
  return parsed.data.value;
}
const needsYou = async (person: Person) => NeedsYou.parse(await call(person, 'needsYou.list', {}));
/** The names of the automations whose rows `person` sees in `projectId`. */
const rowsIn = async (person: Person, projectId: string) => (await needsYou(person)).items.filter(item => item.projectId === projectId).map(item => item.automation.name);

/** Raises a failing automation's row as the automations object does. */
async function failing(projectId: string, name: string, runId: string, enabledBy: string | null): Promise<void> {
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).raiseAttention({
    kind: 'automation', projectId, subjectKey: `automation:${projectId}:${name}`,
    automation: { automationId: name, name, runId, outcome: `Failed: ${name} broke`, enabledBy },
    audience: { staff: true, leadsOf: projectId, principals: enabledBy === null ? [] : [enabledBy] },
  });
}

describe('Needs you', () => {
  it('reads who a row is for at read time: the Owner, an Admin, the project’s Leads and the enabler; a new Lead sees it and a demoted Admin stops', async () => {
    const projectId = await project();
    const [owner, admin, maya, jules, rina] = await Promise.all([
      browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Maya', accountRole: 'member' }), browser({ name: 'Jules', accountRole: 'member' }), browser({ name: 'Rina', accountRole: 'member' }),
    ]);
    await Promise.all([join(projectId, maya, 'engineer'), join(projectId, jules, 'lead')]);
    await failing(projectId, 'Nightly triage', 'run-1', rina.principalId);

    expect(await rowsIn(owner, projectId)).toEqual(['Nightly triage']);
    expect(await rowsIn(admin, projectId)).toEqual(['Nightly triage']);
    expect(await rowsIn(jules, projectId)).toEqual(['Nightly triage']);
    // Rina enabled it without being in the project; Maya is in the project but not a Lead.
    expect((await needsYou(rina)).items.find(item => item.projectId === projectId)?.automation).toEqual({ name: 'Nightly triage', runId: 'run-1', enabledBy: { principalId: rina.principalId, name: 'Rina' } });
    expect(await rowsIn(maya, projectId)).toEqual([]);

    await join(projectId, maya, 'lead');
    expect(await rowsIn(maya, projectId)).toEqual(['Nightly triage']);
    await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET account_role='member' WHERE principal_id=?", admin.principalId); });
    invalidateDeviceAuthority();
    expect(await rowsIn(admin, projectId)).toEqual([]);
  });

  it('keeps one row per subject: a second raise updates it, a resolve closes it, and a raise after opens it again', async () => {
    const projectId = await project();
    const owner = await browser();
    await failing(projectId, 'Nightly triage', 'run-1', null);
    await failing(projectId, 'Nightly triage', 'run-2', null);
    const raised = (await needsYou(owner)).items.filter(item => item.projectId === projectId);
    expect(raised.map(item => [item.automation.runId, item.count, item.automation.enabledBy])).toEqual([['run-2', 2, null]]);

    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const subjectKey = `automation:${projectId}:Nightly triage`;
    expect(await vault.resolveAttention({ subjectKey, by: 'automation-run:run-3', resolution: 'finished' })).toBe(true);
    expect(await vault.resolveAttention({ subjectKey, by: 'automation-run:run-4', resolution: 'finished' })).toBe(false);
    expect(await rowsIn(owner, projectId)).toEqual([]);

    await failing(projectId, 'Nightly triage', 'run-5', null);
    const reopened = (await needsYou(owner)).items.filter(item => item.projectId === projectId);
    expect(reopened.map(item => [item.automation.runId, item.count])).toEqual([['run-5', 1]]);
    expect(reopened[0]?.id).toBe(raised[0]?.id);
  });

  it('lists a person’s notices until they clear them, clears only their own, and keeps them on the People list', async () => {
    const [maya, jules] = await Promise.all([browser({ name: 'Maya', accountRole: 'member' }), browser({ name: 'Jules', accountRole: 'member' })]);
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const workspace = { workspaceId: 'space-slot-holds', name: 'Slot holds', projectId: 'project-crumb' };
    await vault.leaveHandleNotices({ to: [maya.principalId, jules.principalId], actor: env.ACCOUNT_ID, notice: { kind: 'handle.taken-over', workspace } });
    const [mayas] = (await needsYou(maya)).notices;
    const [juless] = (await needsYou(jules)).notices;
    expect([mayas?.kind, juless?.kind]).toEqual(['handle.taken-over', 'handle.taken-over']);

    expect(await call(maya, 'needsYou.clear', { noticeIds: [mayas!.id, juless!.id] })).toEqual({ cleared: 1 });
    expect(await call(maya, 'needsYou.clear', { noticeIds: [mayas!.id] })).toEqual({ cleared: 0 });
    expect((await needsYou(maya)).notices).toEqual([]);
    expect((await needsYou(jules)).notices.map(notice => notice.id)).toEqual([juless!.id]);
    expect(z.array(z.object({ id: z.number() })).parse(await call(maya, 'people.notices', {})).map(notice => notice.id)).toEqual([mayas!.id]);
  });

  it('tells the Owners and Admins, not Members, that a bot is blocked when its sponsor leaves, until one takes it over', async () => {
    const [owner, admin, rina, maya] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Rina', accountRole: 'admin' }), browser({ name: 'Maya', accountRole: 'member' })]);
    const bot = `bot-${crypto.randomUUID()}`;
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    await vault.createBot({ principalId: bot, name: 'Release bot', handle: `r${crypto.randomUUID().slice(0, 8)}-bot`, description: '', sponsorId: admin.principalId, projects: [], actor: owner.principalId, confirmation: null });
    await call(owner, 'people.remove', { principalId: admin.principalId });
    const Blocked = z.object({ items: z.array(z.object({ kind: z.string() }).loose()) });
    const rows = async (person: Person) => Blocked.parse(await call(person, 'needsYou.list', {})).items.filter(item => item.kind === 'bot');
    expect(await rows(rina)).toEqual([{
      id: expect.any(String), kind: 'bot', since: expect.any(String), updatedAt: expect.any(String), count: 1,
      bot: { principalId: bot, name: 'Release bot', formerSponsor: { principalId: admin.principalId, name: 'Ada' }, reason: 'left', blockedAt: expect.any(String), expiresAt: expect.any(String), stage: 'blocked' },
    }]);
    expect(await rows(owner)).toHaveLength(1);
    expect(await rows(maya)).toEqual([]);
    await call(rina, 'bots.reassign', { principalId: bot, sponsorId: rina.principalId });
    expect(await rows(owner)).toEqual([]);
  });
});

const Settings = z.object({
  settings: z.array(z.object({ id: z.string(), page: z.string(), item: z.string().nullable(), projectIds: z.array(z.string()).nullable(), title: z.string(), text: z.string(), note: z.string().nullable(), action: z.object({ does: z.string() }), more: z.object({ does: z.string() }).nullable(), waitsFor: z.string().nullable() })),
  unread: z.array(z.string()),
});
/** What waits for `person` in Settings about `item`, as "page: title" and whom it waits for when it isn't them. */
async function inSettings(person: Person, item: string): Promise<string[]> {
  const { settings, unread } = Settings.parse(await call(person, 'needsYou.list', {}));
  expect(unread).toEqual([]);
  return settings.filter((row) => row.item?.endsWith(item)).map((row) => `${row.page}: ${row.title}${row.waitsFor === null ? '' : ` (waits for ${row.waitsFor})`}`);
}

describe('Needs you in Settings', () => {
  it('asks a person for their own secret, tells whoever asked when they have none, and follows a Lead who loses the role', async () => {
    const projectId = await project();
    const [owner, jules, mina, rina, outsider] = await Promise.all([browser(), ...['Jules', 'Mina', 'Rina', 'Omar'].map((name) => browser({ name, accountRole: 'member' }))]);
    if (!jules || !mina || !rina || !outsider) throw new Error('Nobody enrolled');
    await Promise.all([join(projectId, jules, 'lead'), join(projectId, mina, 'engineer'), join(projectId, rina, 'engineer')]);
    await call(jules, 'secrets.asks.set', { projectId, name: 'OVEN_TOKEN', description: 'Opens the oven.' });
    const about = `${projectId}:OVEN_TOKEN`;
    expect(await inSettings(mina, about)).toEqual(['my-secrets: Add your OVEN_TOKEN']);
    expect(await inSettings(outsider, about)).toEqual([]);

    await call(mina, 'secrets.personal.decline', { projectId, name: 'OVEN_TOKEN', note: 'Where do I get one?' });
    expect(await inSettings(mina, about)).toEqual(['my-secrets: Your OVEN_TOKEN (waits for Jules)']);
    // Jules asked, so only Jules is told; another engineer never hears of it.
    expect(await inSettings(jules, about)).toEqual(['my-secrets: Add your OVEN_TOKEN', 'my-secrets: Mina has no OVEN_TOKEN']);
    expect(await inSettings(rina, about)).toEqual(['my-secrets: Add your OVEN_TOKEN']);
    expect(await inSettings(owner, about)).toEqual(['my-secrets: Add your OVEN_TOKEN']);
    // Jules no longer leads the project, so everyone who does is told, on the page they manage its secrets on.
    await join(projectId, jules, 'engineer');
    expect(await inSettings(jules, about)).toEqual(['my-secrets: Add your OVEN_TOKEN']);
    expect(await inSettings(owner, about)).toEqual(['my-secrets: Add your OVEN_TOKEN', 'secrets: Mina has no OVEN_TOKEN']);

    await call(owner, 'secrets.asks.answer', { projectId, name: 'OVEN_TOKEN', principalId: mina.principalId, answer: { kind: 'where', text: 'On the oven’s side.' } });
    expect(await inSettings(owner, about)).toEqual(['my-secrets: Add your OVEN_TOKEN']);
    const back = Settings.parse(await call(mina, 'needsYou.list', {})).settings.find((row) => row.item?.endsWith(about));
    expect(back).toMatchObject({ title: 'Add your OVEN_TOKEN', waitsFor: null });
    expect(back?.note).toContain('answered: “On the oven’s side.”');
    env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
    await call(mina, 'secrets.personal.set', { projectId, name: 'OVEN_TOKEN', value: 'invented' });
    expect(await inSettings(mina, about)).toEqual([]);
  });

  it('gives a blocked cloud machine to the Owners and Admins, and a computer’s own to who it belongs to', async () => {
    const [owner, admin, mina] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Mina', accountRole: 'member' })]);
    const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    const id = `sandbox-${crypto.randomUUID()}`, image = `registry.example/crumb/oven@sha256:${'a'.repeat(64)}`;
    await catalog.putMachine({ id, label: 'Crumb cloud', kind: 'sandbox', provider: 'cloudflare-sandbox', state: 'online', desiredState: 'online', rpcEndpoint: '/rpc', notes: '', lifecycleRevision: 1, operationId: null, error: null });
    const operation = { id: crypto.randomUUID(), phase: 'replacing' as const, barrier: true, startedAt: Date.now(), updatedAt: Date.now(), error: null, resumeSpaceIds: [] };
    const state = { machineId: id, currentImage: null, desiredImage: image, selection: { kind: 'custom' as const, image } };
    await catalog.saveCloudImage({ ...state, operation });
    expect(await inSettings(owner, id)).toEqual([]);
    await catalog.saveCloudImage({ ...state, operation: { ...operation, error: 'The image has no shell' } });
    expect(await inSettings(owner, id)).toEqual(['machines: Crumb cloud is blocked']);
    expect(await inSettings(admin, id)).toEqual(['machines: Crumb cloud is blocked']);
    expect(await inSettings(mina, id)).toEqual([]);
    await catalog.saveCloudImage({ ...state, operation: { ...operation, phase: 'complete' } });
    expect(await inSettings(owner, id)).toEqual([]);

    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID), laptop = `laptop-${crypto.randomUUID()}`;
    await catalog.putMachine({ id: laptop, label: 'Mina’s laptop', kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: '/rpc', notes: '', lifecycleRevision: 1, operationId: null, error: null, owner: mina.principalId });
    await vault.raiseProfileMachine({ machineId: laptop, machine: 'Mina’s laptop', profileId: 'ovens', name: 'Ovens', n: 2, hash: 'b'.repeat(64), owner: mina.principalId });
    expect(await inSettings(mina, laptop)).toEqual(['my-machines: Ovens setup v2 wants to run on Mina’s laptop']);
    expect(await inSettings(owner, laptop)).toEqual([]);
    // Once the computer is removed there is nowhere to run it, so nothing waits.
    await catalog.removeMachine(laptop);
    expect(await inSettings(mina, laptop)).toEqual([]);
    expect((await vault.openAttention()).filter(({ subjectKey }) => subjectKey.includes(laptop))).toEqual([]);
  });

  it('gives a cloud machine that can’t go to sleep to who holds the workspace whose work is on it, else to the Owners and Admins', async () => {
    const projectId = await project(), workspaceId = `menu-${crypto.randomUUID()}`, id = `sandbox-${crypto.randomUUID()}`;
    const [owner, mina, theo] = await Promise.all([browser(), browser({ name: 'Mina', accountRole: 'member' }), browser({ name: 'Theo', accountRole: 'member' })]);
    await Promise.all([join(projectId, mina, 'engineer'), join(projectId, theo, 'engineer')]);
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`), index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID), catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Menu', branch: 'menu', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await expect.poll(async () => (await index.namedWorkspaces([workspaceId])).map(({ name }) => name)).toEqual(['Menu']);
    await index.claimHandle({ workspaceId, principalId: mina.principalId, via: 'claim' });
    await catalog.putMachine({ id, label: 'Crumb cloud', kind: 'sandbox', provider: 'cloudflare-sandbox', state: 'online', desiredState: 'online', rpcEndpoint: '/rpc', notes: '', lifecycleRevision: 1, operationId: null, error: null });
    const what = 'large files in it are in no commit: art/sign.psd';
    const holds = (work: object[]) => runInDurableObject(catalog, (_instance, state) => { state.storage.sql.exec('INSERT OR REPLACE INTO machine_awake(machine_id,since,work_json,told) VALUES(?,?,?,1)', id, Date.now(), JSON.stringify(work)); });
    await holds([{ projectId, workspaceId, what }]);
    const row = async (person: Person) => Settings.parse(await call(person, 'needsYou.list', {})).settings.find(({ item }) => item === id);
    expect(await row(mina)).toMatchObject({
      page: 'my-machines', projectIds: [projectId], title: 'Crumb cloud can’t go to sleep', note: `Menu: ${what}`, action: { does: 'workspace' }, more: null,
      text: 'This work is nowhere else, so the machine keeps running and costs money. Attach Crumb cloud to Menu and commit it or delete it there, or ask an Owner or Admin to destroy the machine and lose it.',
    });
    expect([await row(owner), await row(theo)]).toEqual([undefined, undefined]);
    await index.releaseHandle({ workspaceId, principalId: mina.principalId });
    expect(await row(mina)).toBeUndefined();
    expect(await row(owner)).toMatchObject({ page: 'machines', action: { does: 'workspace' }, more: { does: 'destroy' }, text: expect.stringContaining('or destroy the machine and lose it.') });
    // The workspace is deleted: nothing is left to open.
    await holds([{ projectId, workspaceId: 'gone', what }]);
    expect(await row(owner)).toMatchObject({ note: `A deleted workspace: ${what}`, action: { does: 'destroy' }, more: null });
    await runInDurableObject(catalog, (_instance, state) => { state.storage.sql.exec('DELETE FROM machine_awake WHERE machine_id=?', id); });
  });

  it('asks who signs a plugin in, once a project uses it: a person for their own, an Owner or Admin for the team’s', async () => {
    const projectId = await project();
    const [owner, admin, mina] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Mina', accountRole: 'member' })]);
    await Promise.all([join(projectId, mina, 'lead'), join(projectId, admin, 'engineer')]);
    const plugin = async (person: Person, scope: 'team' | 'personal') => {
      const id = `p${crypto.randomUUID().slice(0, 8)}`;
      await call(person, 'mcp.connections.create', { scope, connection: { id, label: 'Ledger', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://ledger.example/mcp', headers: [] }, timeoutMs: 5_000 } });
      const holder = scope === 'team' ? env.ACCOUNT_ID : person.principalId;
      const saved = await env.USER_MCP_CONNECTIONS.getByName(holder).recordStatus({ principalId: holder, connectionId: id, observedRevision: 1, status: 'sign-in-required' });
      return { id, revision: saved.revision };
    };
    const [teams, minas] = [await plugin(owner, 'team'), await plugin(mina, 'personal')];
    expect(await inSettings(owner, teams.id)).toEqual([]);
    const on = { projectId, enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0 };
    await call(owner, 'mcp.grants.put', { ...on, connectionId: teams.id });
    await call(mina, 'mcp.grants.put', { ...on, connectionId: minas.id });
    expect([await inSettings(owner, teams.id), await inSettings(admin, teams.id), await inSettings(mina, teams.id)]).toEqual([['plugins: Sign in to Ledger'], ['plugins: Sign in to Ledger'], []]);
    expect([await inSettings(owner, minas.id), await inSettings(mina, minas.id)]).toEqual([[], ['my-plugins: Sign in to Ledger']]);
    await env.USER_MCP_CONNECTIONS.getByName(mina.principalId).recordStatus({ principalId: mina.principalId, connectionId: minas.id, observedRevision: minas.revision, status: 'ready' });
    expect(await inSettings(mina, minas.id)).toEqual([]);
  });

  it('asks only those who manage where the code comes from whether an install is theirs', async () => {
    const [owner, admin, mina] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Mina', accountRole: 'member' })]);
    await runInDurableObject(env.GITHUB_APP.getByName(env.ACCOUNT_ID), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO unclaimed_installations(installation_id,deadline,confirm,account_login,account_kind,installed_by,installed_at,repository_selection,repositories_json) VALUES(4401,?,1,'riverbend-bakery','organization','theo-lind',?,'all','[]')", Date.now() + 86_400_000, Date.now());
    });
    const seen = await Promise.all([owner, admin, mina].map((person) => inSettings(person, 'confirm-4401')));
    expect(seen).toEqual([['github: Is the GitHub install on riverbend-bakery yours?'], [], []]);
  });

  it('tells the Owners and Admins what waits about people, and each project’s own what paused when somebody left it', async () => {
    const projectId = await project();
    const [owner, admin, lead, engineer] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Theo', accountRole: 'member' }), browser({ name: 'Mina', accountRole: 'member' })]);
    await Promise.all([join(projectId, lead, 'lead'), join(projectId, engineer, 'viewer')]);
    const summary = { projectId, total: 1, on: 0, proposed: 0, working: 0, queued: 0, failedToday: 0 };
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID), automationId = `a-${crypto.randomUUID()}`;
    await index.setAutomationSummary({ summary, day: 0, runs: [], paused: [{ automationId, name: 'Morning list', principalId: 'p-nora', by: 'Nora Bell' }] });
    expect(await inSettings(lead, automationId)).toEqual(['my-people: Morning list is paused']);
    expect(await inSettings(owner, automationId)).toEqual(['people: Morning list is paused']);
    // An Admin who isn't in the project, and somebody who can't turn automations on there, have nothing to decide.
    expect([await inSettings(admin, automationId), await inSettings(engineer, automationId)]).toEqual([[], []]);
    await index.setAutomationSummary({ summary, day: 0, runs: [], paused: [] });
    expect(await inSettings(lead, automationId)).toEqual([]);

    const bot = `bot-${crypto.randomUUID()}`, sponsor = await browser({ name: 'Rina', accountRole: 'admin' });
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).createBot({ principalId: bot, name: 'Release bot', handle: `r${crypto.randomUUID().slice(0, 8)}-bot`, description: '', sponsorId: sponsor.principalId, projects: [], actor: owner.principalId, confirmation: null });
    expect(await inSettings(owner, bot)).toEqual([]);
    await call(owner, 'people.remove', { principalId: sponsor.principalId });
    expect([await inSettings(owner, bot), await inSettings(admin, bot), await inSettings(lead, bot)]).toEqual([['people: Release bot is blocked'], ['people: Release bot is blocked'], []]);
  });

  it('asks a person to connect what their work needs or fix their own account, and the Owners and Admins to fix the team’s profile', async () => {
    const projectId = await project(), vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const [owner, mina, omar] = await Promise.all([browser(), browser({ name: 'Mina', accountRole: 'member' }), browser({ name: 'Omar', accountRole: 'member' })]);
    await join(projectId, mina, 'engineer');
    const about = async (person: Person) => Settings.parse(await call(person, 'needsYou.list', {})).settings.filter((row) => row.projectIds?.includes(projectId) || row.id.startsWith('account:')).map((row) => `${row.page}: ${row.title}`);
    const form = (model: string, main = model) => ({ settings: { enabledModels: [model], modelRoles: { default: main } }, roleNotes: {}, ownModels: true });
    const { profileId } = await vault.createProfile({ name: 'Kitchen', form: form('openai/gpt-6'), projectIds: [projectId] });
    expect([await about(owner), await about(mina), await about(omar)]).toEqual([['inference: Connect OpenAI API'], ['my-inference: Connect OpenAI API'], []]);

    const own = personalCredentialsId(mina.principalId);
    await vault.cloudSetApiKey({ profileId: own, providerId: 'openai', key: 'an-invented-key' });
    expect([await about(owner), await about(mina)]).toEqual([['inference: Connect OpenAI API'], []]);
    const [account] = await vault.cloudCredentialAccounts(own);
    await vault.cloudCredentialFailure({ profileId: own, credentialId: account?.id ?? '', kind: 'signIn', reason: 'HTTP 401' });
    // Nobody else hears of it.
    expect([await about(owner), await about(mina)]).toEqual([['inference: Connect OpenAI API'], ['my-inference: Replace your OpenAI API key']]);

    await vault.cloudSetApiKey({ profileId, providerId: 'openai', key: 'another-invented-key' });
    expect(await about(owner)).toEqual([]);
    const [team] = await vault.cloudCredentialAccounts(profileId);
    await vault.cloudCredentialFailure({ profileId, credentialId: team?.id ?? '', kind: 'signIn', reason: 'HTTP 401' });
    expect([await about(owner), await about(mina)]).toEqual([['inference: The team’s OpenAI API is out in Kitchen'], ['my-inference: Replace your OpenAI API key']]);

    const revision = (await vault.teamInference()).profiles.find(({ id }) => id === profileId)?.revision ?? 0;
    await vault.saveProfile({ profileId, expectedRevision: revision, name: 'Kitchen', form: form('google/gemini-3', 'openai/gpt-6') });
    expect((await about(owner))[0]).toMatch(/^inference: .*isn’t allowed any more in Kitchen$/u);
  });

  it('asks whoever manages a Chrome to check it or update its extension, and repeats nothing an unchecked one says', async () => {
    const [owner, admin, mina] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Mina', accountRole: 'member' })]);
    const trust = { algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: env.AUTH_PUBLIC_KEY }, [unchecked, old] = [crypto.randomUUID(), crypto.randomUUID()];
    const key = credentialProtocolBase64.encode(new Uint8Array(32).fill(9)), extension = { version: '1.0.0', protocol: 1, updateRequired: true };
    await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), (_instance, state) => state.storage.put('browser.relay.pairings', { pairings: [
      { pairingId: unchecked, generation: 1, trust, name: 'Trust me', note: '', ownerPrincipal: null, state: 'pending-confirmation', code: null, expiresAt: null, publicKey: key },
      { pairingId: old, generation: 1, trust, extension, name: 'Counter Chrome', note: '', ownerPrincipal: mina.principalId, state: 'confirmed', code: null, expiresAt: null, publicKey: key },
    ] }));
    expect([await inSettings(owner, unchecked), await inSettings(admin, unchecked), await inSettings(mina, unchecked)]).toEqual([['browsers: Check a Chrome for the team'], ['browsers: Check a Chrome for the team'], []]);
    expect([await inSettings(owner, old), await inSettings(mina, old)]).toEqual([[], ['my-browsers: Update the extension in Counter Chrome']]);
  });

  it('leaves out the rows of a part that fails or takes too long, names it, and lists the others', async () => {
    const reader = new NeedsReader(env, env.ACCOUNT_ID, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }, []);
    const row = { id: 'one', page: 'secrets', title: 'Add yours', text: 'It waits.', action: { label: 'Save', does: 'mine' } } as const;
    const read = await settingsNeeds(reader, [
      { part: 'machines', read: async () => { throw new Error('The object is resetting'); } },
      { part: 'plugins', read: () => new Promise(() => undefined) },
      { part: 'secrets', read: async () => [row] },
    ], 20);
    expect(read.unread).toEqual(['machines', 'plugins']);
    expect(read.settings).toEqual([{ ...row, item: null, projectIds: null, since: null, note: null, more: null, ask: null, waitsFor: null, workspace: null }]);
  });
});

describe('First steps', () => {
  const Steps = z.object({ code: z.boolean(), machine: z.string().nullable(), steps: z.array(z.object({ id: z.string(), whose: z.string(), done: z.boolean(), optional: z.boolean(), about: z.string().nullable() })) }).nullable();
  const steps = async (person: Person) => Steps.parse(await call(person, 'settings.steps.get', {}));
  const change = async (person: Person, input: unknown) => Steps.parse(await call(person, 'settings.steps.set', input));
  const ids = (view: z.infer<typeof Steps>, whose: string) => view?.steps.filter((step) => step.whose === whose).map(({ id }) => id);
  const done = (view: z.infer<typeof Steps>) => view?.steps.filter((step) => step.done).map(({ id }) => id);

  it('gives the team’s first Owner the team’s steps and their own, only once they begin, and nobody a list who was here before', async () => {
    const [owner, admin] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' })]);
    expect([await steps(owner), await steps(admin)]).toEqual([null, null]);
    const began = await change(owner, { kind: 'begin' });
    expect(ids(began, 'team')).toEqual(['name', 'github', 'inference', 'machine', 'invite']);
    expect(ids(began, 'yours')).toEqual(expect.arrayContaining(['git', 'passkey', 'skill', 'plugin', 'chrome']));
    expect((await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).get('test')).onboardingComplete).toBe(true);
    expect(ids(await change(admin, { kind: 'begin' }), 'team')).toEqual([]);
  });

  it('ticks a step from what it is about, takes only the commit author on the person’s word, and goes for good once dismissed', async () => {
    const mina = await browser({ name: 'Mina', accountRole: 'member' }), projectId = await project();
    await join(projectId, mina, 'engineer');
    expect(done(await change(mina, { kind: 'begin' }))).toEqual([]);
    await call(mina, 'mcp.connections.create', { scope: 'personal', connection: { id: `p${crypto.randomUUID().slice(0, 8)}`, label: 'Ledger', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://ledger.example/mcp', headers: [] }, timeoutMs: 5_000 } });
    expect(done(await steps(mina))).toEqual(['plugin']);
    expect(done(await change(mina, { kind: 'keep', step: 'git' }))).toEqual(['git', 'plugin']);
    expect(await change(mina, { kind: 'dismiss' })).toBeNull();
    // Beginning again is what a second tab does.
    expect(await change(mina, { kind: 'begin' })).toBeNull();
  });

  it('leaves out commits and the own Chrome for somebody who doesn’t work in the code', async () => {
    const jules = await browser({ name: 'Jules', accountRole: 'member' }), projectId = await project();
    await join(projectId, jules, 'viewer');
    const view = await change(jules, { kind: 'begin' });
    expect(view?.code).toBe(false);
    expect(ids(view, 'yours')?.filter((id) => ['git', 'passkey', 'skill', 'plugin', 'chrome'].includes(id))).toEqual(['passkey', 'skill', 'plugin']);
  });
});

describe('The square', () => {
  const Square = z.object({ steps: z.array(z.object({ id: z.string(), done: z.boolean(), about: z.array(z.string()) })), newsSince: z.string().nullable(), hidden: z.boolean() });
  const square = async (person: Person) => Square.parse(await call(person, 'settings.square.get', {}));
  const ids = ({ steps }: z.infer<typeof Square>) => steps.map(({ id }) => id);
  const step = ({ steps }: z.infer<typeof Square>, id: string) => steps.find((entry) => entry.id === id);

  it('has the team’s steps for an Owner and an Admin, a person’s own for a Member, and nothing a Viewer can’t do', async () => {
    const [owner, mina, jules] = await Promise.all([browser(), browser({ name: 'Mina', accountRole: 'member' }), browser({ name: 'Jules', accountRole: 'member' })]), projectId = await project();
    await Promise.all([join(projectId, mina, 'engineer'), join(projectId, jules, 'viewer')]);
    expect(ids(await square(owner))).toEqual(expect.arrayContaining(['inference', 'team-github', 'machine', 'mcp', 'plugin', 'team-slack', 'invite']));
    expect(ids(await square(mina))).toEqual(['inference', 'mcp', 'plugin', 'chrome', 'skill']);
    expect(ids(await square(jules))).toEqual(['mcp']);
  });

  it('asks only somebody new for a first answer and a first workspace, and ticks each once for good', async () => {
    const mina = await browser({ name: 'Mina', accountRole: 'member' }), projectId = await project();
    await join(projectId, mina, 'engineer');
    const settings = env.USER_SETTINGS.getByName(mina.principalId);
    await settings.beginFirstSteps();
    const before = await square(mina);
    expect([step(before, 'answer')?.done, step(before, 'start')?.done]).toEqual([false, false]);
    // What's new is new from when they joined.
    expect(before.newsSince).not.toBeNull();
    const audit = env.AUDIT_LOG.getByName(env.ACCOUNT_ID);
    await audit.append([{ uid: `square:${projectId}`, at: Date.now(), actor: mina.principalId, via: null, viaDevice: null, group: 'setting', action: 'workspace.create', projectId, workspaceId: null, subject: null, confirmedWith: null, sponsor: null, detail: {} }]);
    const after = await square(mina);
    expect([step(after, 'answer')?.done, step(after, 'start')?.done]).toEqual([false, true]);
    expect((await settings.square()).done).toEqual(['start']);
  });

  it('names what is connected, stays closed until news is seen, and never takes seen news back', async () => {
    const mina = await browser({ name: 'Mina', accountRole: 'member' }), projectId = await project();
    await join(projectId, mina, 'engineer');
    await call(mina, 'mcp.connections.create', { scope: 'personal', connection: { id: `p${crypto.randomUUID().slice(0, 8)}`, label: 'Ledger', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://ledger.example/mcp', headers: [] }, timeoutMs: 5_000 } });
    expect(step(await square(mina), 'plugin')).toEqual({ id: 'plugin', done: true, about: ['Ledger'] });
    await call(mina, 'settings.square.set', { kind: 'hide' });
    expect((await square(mina)).hidden).toBe(true);
    await call(mina, 'settings.square.set', { kind: 'news', at: '2026-12-27T00:00:00.000Z' });
    await call(mina, 'settings.square.set', { kind: 'news', at: '2026-12-01T00:00:00.000Z' });
    expect(await square(mina)).toMatchObject({ hidden: false, newsSince: '2026-12-27T00:00:00.000Z' });
  });
});

describe('What somebody new goes through', () => {
  const Joining = z.object({ pages: z.array(z.object({ id: z.string(), must: z.boolean(), done: z.boolean() })), at: z.string(), asked: z.boolean(), works: z.boolean(), starts: z.boolean() }).nullable();
  const joining = async (person: Person) => Joining.parse(await call(person, 'settings.joining.get', {}));
  const pages = (view: z.infer<typeof Joining>) => view?.pages.map(({ id }) => id);
  const change = (person: Person, input: unknown) => call(person, 'team.onboarding.set', input);
  const step = (id: string, whom: unknown) => ({ kind: 'save', entry: { id, kind: 'step', title: 'Read our style guide', text: '', link: 'https://riverbend.example/style', for: whom } });
  const newcomer = async (roleId: string) => {
    const person = await browser({ name: 'Mina', accountRole: 'member' }), projectId = await project();
    await join(projectId, person, roleId);
    await env.USER_SETTINGS.getByName(person.principalId).beginJoining(null);
    return { person, projectId };
  };

  it('gives somebody who joined only the pages they have something to do on, once, and nobody else any', async () => {
    const [{ person: mina }, { person: jules }, old] = await Promise.all([newcomer('engineer'), newcomer('viewer'), browser({ name: 'Ada', accountRole: 'admin' })]);
    expect(await joining(old)).toBeNull();
    expect(pages(await joining(mina))).toEqual(['you', 'github', 'inference', 'mcp', 'ready']);
    expect(pages(await joining(jules))).toEqual(['you', 'mcp', 'ready']);
    await call(mina, 'settings.joining.set', { kind: 'at', page: 'mcp' });
    expect((await joining(mina))?.at).toBe('mcp');
    const state = z.object({ joining: z.boolean().optional() });
    expect(state.parse(await call(mina, 'settings.state', {})).joining).toBe(true);
    await call(mina, 'settings.joining.set', { kind: 'finish' });
    expect([await joining(mina), state.parse(await call(mina, 'settings.state', {})).joining]).toEqual([null, undefined]);
  });

  it('asks the Owners and Admins once for a login, which is all somebody without one must do', async () => {
    const [{ person: mina }, ada] = await Promise.all([newcomer('engineer'), browser({ name: 'Ada', accountRole: 'admin' })]);
    const login = async () => (await joining(mina))?.pages.find(({ id }) => id === 'inference');
    expect(await login()).toMatchObject({ must: true, done: false });
    await call(mina, 'settings.joining.set', { kind: 'ask' });
    await call(mina, 'settings.joining.set', { kind: 'ask' });
    expect(await login()).toMatchObject({ done: true });
    const notices = z.object({ notices: z.array(z.object({ kind: z.string() })) });
    expect(notices.parse(await call(ada, 'needsYou.list', { onboarding: true })).notices.map(({ kind }) => kind)).toEqual(['inference.asked']);
    // A page from before these can't read them.
    expect(notices.parse(await call(ada, 'needsYou.list', {})).notices).toEqual([]);
  });

  it('lets an Owner or Admin change all of it, and a Lead only what is for a project they lead', async () => {
    const [{ person: mina, projectId }, ada, theo] = await Promise.all([newcomer('engineer'), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Theo', accountRole: 'member' })]);
    await join(projectId, theo, 'lead');
    const style = `own-${crypto.randomUUID()}`, other = await project();
    await change(theo, step(style, { kind: 'project', projectId }));
    await expect(change(theo, step('own-all', { kind: 'everybody' }))).rejects.toThrow('Only an Owner or Admin');
    await expect(change(theo, step(style, { kind: 'project', projectId: other }))).rejects.toThrow('Only an Owner or Admin');
    await expect(change(theo, { kind: 'level', id: 'mcp', level: 'off' })).rejects.toThrow('Only an Owner or Admin');
    await expect(change(mina, step('own-mina', { kind: 'project', projectId }))).rejects.toThrow('Only an Owner or Admin');
    expect(await joining(mina)).toMatchObject({ pages: [{ id: 'you' }, { id: 'github' }, { id: 'inference' }, { id: 'mcp' }, { id: style, must: true, done: false }, { id: 'ready' }] });
    await change(ada, { kind: 'move', id: style, before: 'github' });
    await change(ada, { kind: 'level', id: 'mcp', level: 'off' });
    expect(pages(await joining(mina))).toEqual(['you', style, 'github', 'inference', 'ready']);
    await call(mina, 'settings.joining.set', { kind: 'tick', id: style, done: true });
    const square = z.object({ steps: z.array(z.object({ id: z.string() })), own: z.array(z.object({ entry: z.object({ id: z.string() }), done: z.boolean() })) }).parse(await call(mina, 'settings.square.get', {}));
    expect(square.own).toEqual([{ entry: { id: style }, done: true }]);
    expect(square.steps.map(({ id }) => id)).not.toContain('mcp');
    await change(ada, { kind: 'remove', id: style });
    await change(ada, { kind: 'standard' });
  });

  it('tells who still has something to do, to a Lead for their projects, and reminds them', async () => {
    const [{ person: mina, projectId }, ada, theo, vera] = await Promise.all([newcomer('engineer'), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Theo', accountRole: 'member' }), browser({ name: 'Vera', accountRole: 'member' })]);
    await Promise.all([join(projectId, theo, 'lead'), join(projectId, vera, 'viewer')]);
    const list = async (person: Person) => z.array(z.object({ principalId: z.string(), musts: z.array(z.object({ id: z.string(), done: z.boolean() })) })).parse(await call(person, 'team.onboarding.people', {}));
    expect((await list(ada)).find(({ principalId }) => principalId === mina.principalId)?.musts.map(({ id }) => id)).toEqual(['you', 'inference', 'answer', 'start']);
    expect((await list(theo)).map(({ principalId }) => principalId)).toEqual([mina.principalId]);
    expect(await list(vera)).toEqual([]);
    await call(theo, 'team.onboarding.remind', { principalId: mina.principalId });
    expect(z.object({ notices: z.array(z.object({ kind: z.string(), actor: z.string() })) }).parse(await call(mina, 'needsYou.list', { onboarding: true })).notices).toEqual([expect.objectContaining({ kind: 'onboarding.reminded', actor: 'Theo' })]);
    await expect(call(vera, 'team.onboarding.remind', { principalId: mina.principalId })).rejects.toThrow('nothing left');
  });
});
