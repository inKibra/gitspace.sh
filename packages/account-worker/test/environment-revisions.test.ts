import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability, type ProjectRepository } from '@gitspace/protocol';
import { EnvironmentRevisionsViewSchema, type EnvironmentSnapshot } from '@gitspace/protocol/environment-revisions';
import { parse, stringify } from 'devalue';
import { artifactsProjectRepository, ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';
import { ENVIRONMENT_REVISION_STATE, ProjectAuthorityDO } from '../src/project-authority.js';

const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write'];

interface Caller { deviceId: string; principalId: string; request(path: string, input: unknown): Request }

/** A browser enrolled by the root key, signing `/rpc` calls; the account's Owner until `actAs` maps it to a person. */
async function browser(): Promise<Omit<Caller, 'principalId'>> {
  const userId = env.ACCOUNT_ID;
  const key = crypto.getRandomValues(new Uint8Array(32));
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  const request = (path: string, input: unknown) => {
    const body = stringify({ v: 1, path, input });
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
    return new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } });
  };
  return { deviceId: binding.deviceId, request };
}

/** A project; `repositories`, its list, the first being its repository reference. */
async function project(repositories?: readonly ProjectRepository[]) {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId}`, repositoryReference: repositories?.[0]?.url ?? null, baseBranch: 'main', ...repositories ? { repositories } : {}, createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  return { projectId, name: `Crumb ${projectId}`, authority };
}

/** A person of the account (a Member unless `accountRole` says) holding `roleId` in `projectId`, or no role when null. */
async function person(projectId: string, roleId: string | null, accountRole: 'admin' | 'member' = 'member'): Promise<Caller> {
  const fixture = await browser();
  const principalId = `p-${crypto.randomUUID()}`;
  await actAs(fixture.deviceId, principalId, accountRole);
  if (roleId !== null) await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return { ...fixture, principalId };
}

const call = async (caller: Caller, path: string, input: unknown) => {
  const response = await SELF.fetch(caller.request(path, input));
  return { status: response.status, text: await response.text() };
};
const Answered = z.object({ status: z.literal('ok'), value: EnvironmentRevisionsViewSchema });
const view = async (caller: Caller, path: string, input: unknown) => {
  const { text } = await call(caller, path, input);
  const parsed = Answered.safeParse(parse(text));
  if (!parsed.success) throw new Error(`${path}: ${text}`);
  return parsed.data.value;
};
const snapshot = (instructions: string, profiles: string[] = []): EnvironmentSnapshot => ({ instructions, profiles, browser: { origins: [] } });
const setImportState = (authority: DurableObjectStub, state: string) => runInDurableObject(authority, (_instance, storage) => {
  storage.storage.sql.exec(`UPDATE ${ENVIRONMENT_REVISION_STATE} SET import_state=? WHERE id=1`, state);
});

describe('environment revisions', () => {
  it('starts on a project object that still holds the legacy per-workspace environment_state table, and leaves its rows readable', async () => {
    const { projectId, authority } = await project();
    const lead = await person(projectId, 'lead');
    const legacy = JSON.stringify({ revision: 3, spaceId: `${projectId}-legacy` });
    const exported = await runInDurableObject(authority, async (_instance, state) => {
      // The object as an earlier release left it: no revision tables, and the workspace environment it still holds.
      state.storage.sql.exec(`
        DROP TABLE environment_revisions;
        DROP TABLE ${ENVIRONMENT_REVISION_STATE};
        CREATE TABLE environment_state(space_id TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE lifecycle_runs(id TEXT PRIMARY KEY,space_id TEXT NOT NULL,scope TEXT NOT NULL,data TEXT NOT NULL);
      `);
      state.storage.sql.exec('INSERT INTO environment_state(space_id,data) VALUES(?,?)', `${projectId}-legacy`, legacy);
      const restarted = new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      return restarted.exportEnvironment(`${projectId}-legacy`);
    });
    expect(exported.state).toBe(legacy);
    expect(await view(lead, 'environment.revisions.list', { projectId })).toEqual({ current: null, revisions: [], importState: 'pending', lifecycleRetiredAt: null });
  });

  it('lets a Lead save the next revision, refuses a stale one, and refuses others with the action they lack', async () => {
    const { projectId, name } = await project();
    const [lead, engineer, outsider] = await Promise.all([person(projectId, 'lead'), person(projectId, 'engineer'), person(projectId, null)]);
    const first = await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: snapshot('# Crumb'), summary: 'First' });
    expect(first.current).toMatchObject({ n: 1, state: 'saved', source: 'lead', by: lead.principalId, snapshot: snapshot('# Crumb') });
    const second = await view(lead, 'environment.revisions.save', { projectId, expected: 1, snapshot: snapshot('# Crumb\nRun bun test.'), summary: 'Tests' });
    expect(second.revisions.map((revision) => revision.n)).toEqual([2, 1]);
    expect(second.current?.n).toBe(2);
    expect((await call(lead, 'environment.revisions.save', { projectId, expected: 1, snapshot: snapshot('# Crumb\nOther.'), summary: 'Stale' })).text).toContain('Revision 2 was saved since');

    expect(await call(engineer, 'environment.revisions.save', { projectId, expected: 2, snapshot: snapshot('# Crumb\nMine.'), summary: 'Mine' }))
      .toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in ${name} (Engineer) can't edit project settings` } }) });
    expect((await view(engineer, 'environment.revisions.list', { projectId })).current?.n).toBe(2);
    const read = await call(outsider, 'environment.revisions.list', { projectId });
    expect(read.text).toContain('Project does not belong to this team');
    expect(read.text).not.toContain('Run bun test.');
    expect((await call(outsider, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb\nHi.'), summary: 'Hi' })).text).toContain('Project does not belong to this team');
  });

  it('rolls back by saving the old snapshot as a new revision and keeps the history', async () => {
    const { projectId } = await project();
    const lead = await person(projectId, 'lead');
    await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: snapshot('# One', ['node']), summary: 'One' });
    await view(lead, 'environment.revisions.save', { projectId, expected: 1, snapshot: snapshot('# Two'), summary: 'Two' });
    const rolled = await view(lead, 'environment.revisions.rollBack', { projectId, n: 1, expected: 2 });
    expect(rolled.current).toMatchObject({ n: 3, source: 'rollback', snapshot: snapshot('# One', ['node']) });
    expect(rolled.revisions.map((revision) => [revision.n, revision.snapshot.instructions])).toEqual([[3, '# One'], [2, '# Two'], [1, '# One']]);
  });

  it('retires the repository lifecycle at the first saved revision only when no import proposal is open', async () => {
    const pending = await project();
    const lead = await person(pending.projectId, 'lead');
    expect((await view(lead, 'environment.revisions.list', { projectId: pending.projectId })).lifecycleRetiredAt).toBeNull();
    expect((await view(lead, 'environment.revisions.save', { projectId: pending.projectId, expected: null, snapshot: snapshot('# A'), summary: 'A' })).lifecycleRetiredAt).toEqual(expect.any(Number));

    const importing = await project();
    const other = await person(importing.projectId, 'lead');
    await setImportState(importing.authority, 'proposed');
    expect((await view(other, 'environment.revisions.save', { projectId: importing.projectId, expected: null, snapshot: snapshot('# A'), summary: 'A' })).lifecycleRetiredAt).toBeNull();
    await setImportState(importing.authority, 'done');
    expect((await view(other, 'environment.revisions.save', { projectId: importing.projectId, expected: 1, snapshot: snapshot('# B'), summary: 'B' })).lifecycleRetiredAt).toEqual(expect.any(Number));
  });

  it('takes proposals from any role, re-applies them on approval by a Lead, and refuses one whose lines are gone', async () => {
    const { projectId, name } = await project();
    const [lead, viewer] = await Promise.all([person(projectId, 'lead'), person(projectId, 'viewer')]);
    await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: snapshot('# Crumb\nTests: bun test.\nDeploy: Fridays.'), summary: 'Base' });
    const proposed = await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb\nTests: bun run test.\nDeploy: Fridays.'), summary: 'Tests' });
    expect(proposed.revisions[0]).toMatchObject({ n: 2, state: 'proposed', baseN: 1, source: 'member', by: viewer.principalId });
    expect(proposed.current?.n).toBe(1);
    const clash = await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb\nTests: bun test.\nDeploy: Mondays.'), summary: 'Deploy' });
    expect(clash.revisions[0]?.n).toBe(3);
    await view(lead, 'environment.revisions.save', { projectId, expected: 1, snapshot: snapshot('# Crumb\nIntro.\nTests: bun test.\nDeploy: Tuesdays.'), summary: 'Lead edit' });

    expect(await call(viewer, 'environment.revisions.approve', { projectId, n: 2 }))
      .toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in ${name} (Viewer) can't edit project settings` } }) });
    const approved = await view(lead, 'environment.revisions.approve', { projectId, n: 2 });
    expect(approved.current).toMatchObject({ n: 5, state: 'saved', decidedBy: lead.principalId, snapshot: snapshot('# Crumb\nIntro.\nTests: bun run test.\nDeploy: Tuesdays.') });
    expect((await call(lead, 'environment.revisions.approve', { projectId, n: 3 })).text).toContain('Revision 5 changed the lines this proposal edits');
    expect((await call(lead, 'environment.revisions.decline', { projectId, n: 3, reason: ' ' })).text).toContain('Say why');
    const declined = await view(lead, 'environment.revisions.decline', { projectId, n: 3, reason: 'Deploys moved to Tuesdays' });
    expect(declined.revisions.find((revision) => revision.n === 3)).toMatchObject({ state: 'declined', declineReason: 'Deploys moved to Tuesdays' });
  });

  it('saves variants, keeps them when a page from before variants saves without them, and clears them on an empty set', async () => {
    const { projectId } = await project();
    const lead = await person(projectId, 'lead');
    const variants = { project: 'Triage the board first.', phases: { ship: 'Tag the release.' } };
    const saved = await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: { ...snapshot('# Crumb'), variants: { ...variants, workspace: '' } }, summary: 'Variants' });
    expect(saved.current?.snapshot).toEqual({ ...snapshot('# Crumb'), variants });
    const oldTab = await view(lead, 'environment.revisions.save', { projectId, expected: 1, snapshot: snapshot('# Crumb\nRun bun test.'), summary: 'Old tab' });
    expect(oldTab.current?.snapshot).toEqual({ ...snapshot('# Crumb\nRun bun test.'), variants });
    const cleared = await view(lead, 'environment.revisions.save', { projectId, expected: 2, snapshot: { ...snapshot('# Crumb\nRun bun test.'), variants: {} }, summary: 'Clear' });
    expect(cleared.current?.snapshot).toEqual(snapshot('# Crumb\nRun bun test.'));
    expect(cleared.current?.snapshot.variants).toBeUndefined();
  });

  it('re-applies a proposal’s variant change against a newer revision on approval', async () => {
    const { projectId } = await project();
    const [lead, viewer] = await Promise.all([person(projectId, 'lead'), person(projectId, 'viewer')]);
    await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: { ...snapshot('# Crumb'), variants: { workspace: 'Tests: bun test.\nDeploy: Fridays.' } }, summary: 'Base' });
    const proposed = await view(viewer, 'environment.revisions.propose', { projectId, snapshot: { ...snapshot('# Crumb'), variants: { workspace: 'Tests: bun run test.\nDeploy: Fridays.', phases: { review: 'Read the diff twice.' } } }, summary: 'Tests' });
    expect(proposed.revisions[0]?.snapshot.variants).toEqual({ workspace: 'Tests: bun run test.\nDeploy: Fridays.', phases: { review: 'Read the diff twice.' } });
    await view(lead, 'environment.revisions.save', { projectId, expected: 1, snapshot: { ...snapshot('# Crumb\nIntro.'), variants: { workspace: 'Tests: bun test.\nDeploy: Tuesdays.' } }, summary: 'Lead edit' });
    const approved = await view(lead, 'environment.revisions.approve', { projectId, n: 2 });
    expect(approved.current?.snapshot).toEqual({ ...snapshot('# Crumb\nIntro.'), variants: { workspace: 'Tests: bun run test.\nDeploy: Tuesdays.', phases: { review: 'Read the diff twice.' } } });
  });

  it('records every write in the audit log', async () => {
    const { projectId } = await project();
    const [lead, engineer] = await Promise.all([person(projectId, 'lead'), person(projectId, 'engineer')]);
    const from = new Date().toISOString();
    await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: snapshot('# A'), summary: 'A' });
    await view(lead, 'environment.revisions.save', { projectId, expected: 1, snapshot: snapshot('# B'), summary: 'B' });
    await view(lead, 'environment.revisions.rollBack', { projectId, n: 1, expected: 2 });
    await view(engineer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# C'), summary: 'C' });
    await view(engineer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# D'), summary: 'D' });
    await view(lead, 'environment.revisions.approve', { projectId, n: 4 });
    await view(lead, 'environment.revisions.decline', { projectId, n: 5, reason: 'No' });
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
    const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
    expect(page.rows.filter((row) => row.projectId === projectId).toReversed().map((row) => [row.action, row.actor, row.detail])).toEqual([
      ['environment.revision.save', lead.principalId, { n: '1', summary: 'A' }],
      ['environment.revision.save', lead.principalId, { n: '2', summary: 'B' }],
      ['environment.revision.rollback', lead.principalId, { n: '3', from: '1' }],
      ['environment.revision.propose', engineer.principalId, { n: '4', summary: 'C' }],
      ['environment.revision.propose', engineer.principalId, { n: '5', summary: 'D' }],
      ['environment.revision.approve', lead.principalId, { n: '4' }],
      ['environment.revision.decline', lead.principalId, { n: '5', reason: 'No' }],
    ]);
  });

  it('lets an Admin outside the project read, save, roll back and decide its Instructions, audited as them, and nothing else there', async () => {
    const { projectId, name, authority } = await project();
    const [admin, viewerAdmin, engineer, viewer] = await Promise.all([person(projectId, null, 'admin'), person(projectId, 'viewer', 'admin'), person(projectId, 'engineer'), person(projectId, 'viewer')]);
    const from = new Date().toISOString();
    expect(await view(admin, 'environment.revisions.list', { projectId })).toMatchObject({ current: null, revisions: [] });
    expect((await view(admin, 'environment.revisions.save', { projectId, expected: null, snapshot: snapshot('# A'), summary: 'A' })).current).toMatchObject({ n: 1, by: admin.principalId });
    await view(admin, 'environment.revisions.save', { projectId, expected: 1, snapshot: snapshot('# B'), summary: 'B' });
    expect((await view(admin, 'environment.revisions.rollBack', { projectId, n: 1, expected: 2 })).current).toMatchObject({ n: 3, snapshot: snapshot('# A') });
    await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# C'), summary: 'C' });
    await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# D'), summary: 'D' });
    expect((await view(admin, 'environment.revisions.approve', { projectId, n: 4 })).current).toMatchObject({ n: 4, decidedBy: admin.principalId });
    await view(admin, 'environment.revisions.decline', { projectId, n: 5, reason: 'No' });

    // An Admin in the project passes whatever their project role there.
    expect((await view(viewerAdmin, 'environment.revisions.save', { projectId, expected: 4, snapshot: snapshot('# G'), summary: 'G' })).current).toMatchObject({ n: 6, by: viewerAdmin.principalId });
    // A Member who isn't a Lead keeps today's rule: refused, and proposes instead.
    expect(await call(engineer, 'environment.revisions.save', { projectId, expected: 6, snapshot: snapshot('# E'), summary: 'E' }))
      .toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in ${name} (Engineer) can't edit project settings` } }) });

    // Nothing else in the project opens to the Admin: not proposing, and not claiming a workspace.
    expect((await call(admin, 'environment.revisions.propose', { projectId, snapshot: snapshot('# F'), summary: 'F' })).text).toContain(`You’re not a member of ${name}: join it first`);
    const workspaceId = `space-${crypto.randomUUID()}`;
    await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Review', branch: 'review', phase: 'review', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(workspaceId, projectId);
    expect((await call(admin, 'workspace.handle.claim', { workspaceId })).text).toContain(`You’re not a member of ${name}: join it first`);

    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
    const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
    expect(page.rows.filter((row) => row.projectId === projectId && row.actor === admin.principalId).toReversed().map((row) => [row.action, row.detail])).toEqual([
      ['environment.revision.save', { n: '1', summary: 'A' }],
      ['environment.revision.save', { n: '2', summary: 'B' }],
      ['environment.revision.rollback', { n: '3', from: '1' }],
      ['environment.revision.approve', { n: '4' }],
      ['environment.revision.decline', { n: '5', reason: 'No' }],
    ]);
  });
});

const COMMIT = 'c'.repeat(40);

/** GitSpace's cloud copy of the project's repository (`artifactsProjectRepository`): `files` at `COMMIT`, the head of
 * `main`; a tree's id is `tree:<prefix>`, a blob's `blob:<path>`. `opened` lists every repository a reader was opened on. */
function cloudCopy(projectId: string, files: Readonly<Record<string, string>>) {
  const repository = artifactsProjectRepository(projectId);
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  const opened: string[] = [];
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockImplementation(async (name, ref) => name === repository && ref === 'refs/heads/main' ? COMMIT : null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'reader').mockImplementation((name) => {
    opened.push(name);
    return {
      readCommit: async (hash) => name === repository && hash === COMMIT ? { hash, treeHash: 'tree:', message: 'main', author: identity, committer: identity, parents: [], authoredAt: 1, committedAt: 1 } : null,
      readTree: async (oid) => {
        if (name !== repository || !oid.startsWith('tree:')) return null;
        const prefix = oid.slice('tree:'.length);
        const entries = new Map<string, ArtifactsTreeEntry>();
        for (const path of Object.keys(files)) {
          if (!path.startsWith(prefix)) continue;
          const [entry = '', ...nested] = path.slice(prefix.length).split('/');
          entries.set(entry, nested.length ? { name: entry, hash: `tree:${prefix}${entry}/`, mode: '40000', type: 'tree' } : { name: entry, hash: `blob:${path}`, mode: '100644', type: 'blob' });
        }
        return [...entries.values()];
      },
      readBlob: async (oid) => {
        const text = name === repository && oid.startsWith('blob:') ? files[oid.slice('blob:'.length)] : undefined;
        return text === undefined ? null : new Blob([text]);
      },
      log: async () => [],
      close: async () => {},
    };
  });
  return { repository, opened };
}

const EnvironmentRows = z.object({ status: z.literal('ok'), value: z.object({ items: z.array(z.object({ kind: z.string() }).passthrough()) }) });
const EnvironmentRow = z.object({
  kind: z.literal('environment'), projectId: z.string(),
  environment: z.object({ n: z.number(), baseN: z.number().nullable(), summary: z.string(), by: z.object({ principalId: z.string(), name: z.string() }), sections: z.array(z.string()) }),
});
/** The Environment proposal rows of `projectId` in `caller`'s Needs you. */
const proposalRows = async (caller: Caller, projectId: string) => {
  const { text } = await call(caller, 'needsYou.list', {});
  const parsed = EnvironmentRows.safeParse(parse(text));
  if (!parsed.success) throw new Error(`needsYou.list: ${text}`);
  return parsed.data.value.items.flatMap((item) => {
    const row = EnvironmentRow.safeParse(item);
    return row.success && row.data.projectId === projectId ? [row.data.environment] : [];
  });
};

describe('Environment proposals in Needs you', () => {
  it('raise a row for the Leads and an Admin outside the project, not an Engineer, naming the proposer, base and sections', async () => {
    const { projectId } = await project();
    const [lead, admin, engineer, viewer] = await Promise.all([person(projectId, 'lead'), person(projectId, null, 'admin'), person(projectId, 'engineer'), person(projectId, 'viewer')]);
    await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: snapshot('# Crumb'), summary: 'Base' });
    await view(viewer, 'environment.revisions.propose', { projectId, snapshot: { instructions: '# Crumb\nTests: bun test.', profiles: [], browser: { origins: ['example.com'] } }, summary: 'Tests' });
    const row = { n: 2, baseN: 1, summary: 'Tests', by: { principalId: viewer.principalId, name: viewer.principalId }, sections: ['Base', 'Browser origins'] };
    expect(await proposalRows(lead, projectId)).toEqual([row]);
    expect(await proposalRows(admin, projectId)).toEqual([row]);
    expect(await proposalRows(engineer, projectId)).toEqual([]);
    expect(await proposalRows(viewer, projectId)).toEqual([]);
  });

  it('resolve the row when the proposal is approved or declined, and keep one that no longer applies until it is declined', async () => {
    const { projectId } = await project();
    const [lead, viewer] = await Promise.all([person(projectId, 'lead'), person(projectId, 'viewer')]);
    await view(lead, 'environment.revisions.save', { projectId, expected: null, snapshot: snapshot('# Crumb\nTests: bun test.\nDeploy: Fridays.'), summary: 'Base' });
    await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb\nTests: bun run test.\nDeploy: Fridays.'), summary: 'Tests' });
    await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb\nTests: bun test.\nDeploy: Mondays.'), summary: 'Deploy' });
    await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb\nTests: bun test.\nDeploy: Fridays.\nLint: biome.'), summary: 'Lint' });
    expect((await proposalRows(lead, projectId)).map((row) => row.n)).toEqual([2, 3, 4]);

    await view(lead, 'environment.revisions.approve', { projectId, n: 2 });
    expect((await proposalRows(lead, projectId)).map((row) => row.n)).toEqual([3, 4]);
    await view(lead, 'environment.revisions.save', { projectId, expected: 2, snapshot: snapshot('# Crumb\nTests: bun run test.\nDeploy: Tuesdays.'), summary: 'Lead edit' });
    expect((await call(lead, 'environment.revisions.approve', { projectId, n: 3 })).text).toContain('no longer applies');
    expect((await proposalRows(lead, projectId)).map((row) => row.n)).toEqual([3, 4]);
    await view(lead, 'environment.revisions.decline', { projectId, n: 3, reason: 'Deploys moved to Tuesdays' });
    expect((await proposalRows(lead, projectId)).map((row) => row.n)).toEqual([4]);
  });

  it('resolve the rows of a deleted project', async () => {
    const { projectId, authority } = await project();
    const [lead, admin, viewer] = await Promise.all([person(projectId, 'lead'), person(projectId, null, 'admin'), person(projectId, 'viewer')]);
    await view(viewer, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb'), summary: 'First' });
    expect((await proposalRows(lead, projectId)).map((row) => row.n)).toEqual([1]);
    await authority.deleteProject((await authority.getProject())!.revision);
    expect(await proposalRows(admin, projectId)).toEqual([]);
  });
});

const riverbend: ProjectRepository = { id: 'origin', url: 'https://github.com/acme/riverbend', path: 'riverbend', baseBranch: 'main' };
const northwind: ProjectRepository = { id: 'lib', url: 'https://github.com/acme/northwind', path: 'northwind', baseBranch: 'main' };

describe('the Environment import through the RPC', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lets a role holder import once, from the first repository’s files, and refuses a caller without the role', async () => {
    const { projectId, name } = await project([riverbend, northwind]);
    const { repository, opened } = cloudCopy(projectId, { 'AGENTS.md': 'Run `bun test`.\n', 'README.md': 'Riverbend' });
    const [engineer, viewer, outsider] = await Promise.all([person(projectId, 'engineer'), person(projectId, 'viewer'), person(projectId, null)]);

    // No role in the project: refused before anything is read.
    expect((await call(outsider, 'environment.revisions.import', { projectId })).text).toContain('Project does not belong to this team');
    expect(opened).toEqual([]);

    const imported = await view(engineer, 'environment.revisions.import', { projectId });
    expect(opened).toEqual([repository]);
    expect(imported.importState).toBe('proposed');
    expect(imported.current).toBeNull();
    expect(imported.revisions).toMatchObject([{
      n: 1, state: 'proposed', source: 'import', by: engineer.principalId, summary: 'Imported from https://github.com/acme/riverbend, the first of its 2 repositories',
      imported: { repository: 'https://github.com/acme/riverbend', branch: 'main', commit: COMMIT, files: ['AGENTS.md'], skipped: [{ what: 'https://github.com/acme/northwind', why: 'Only the first repository is imported' }] },
    }]);
    expect(imported.revisions[0]?.snapshot.instructions).toContain('## From AGENTS.md in https://github.com/acme/riverbend\n\nRun `bun test`.');

    // The automatic import runs once: a second reads nothing and proposes nothing.
    const again = await view(engineer, 'environment.revisions.import', { projectId });
    expect(opened).toEqual([repository]);
    expect(again.revisions.map((revision) => revision.n)).toEqual([1]);

    // Importing again on demand is a Lead's.
    expect(await call(viewer, 'environment.revisions.reimport', { projectId }))
      .toEqual({ status: 403, text: JSON.stringify({ error: { code: 'PROJECT_ROLE_FORBIDDEN', message: `Your project role in ${name} (Viewer) can't edit project settings` } }) });
    expect(opened).toEqual([repository]);
  });

  it('refuses a Lead’s re-import while the import’s proposal is open, and re-imports once it is declined', async () => {
    const { projectId } = await project([riverbend]);
    cloudCopy(projectId, { 'AGENTS.md': 'Run `bun test`.' });
    const lead = await person(projectId, 'lead');
    expect((await view(lead, 'environment.revisions.import', { projectId })).revisions).toMatchObject([{ n: 1, state: 'proposed', source: 'import' }]);
    expect((await call(lead, 'environment.revisions.reimport', { projectId })).text).toContain('Approve or decline the import’s proposal, revision 1, first');
    expect((await view(lead, 'environment.revisions.list', { projectId })).revisions.map((revision) => revision.n)).toEqual([1]);
    await view(lead, 'environment.revisions.decline', { projectId, n: 1, reason: 'Not yet' });
    expect((await view(lead, 'environment.revisions.reimport', { projectId })).revisions).toMatchObject([{ n: 2, state: 'proposed', source: 'import' }, { n: 1, state: 'declined' }]);
  });

  it('refuses an import whose text holds a secret value, naming its line, and leaves the import pending', async () => {
    const { projectId } = await project([riverbend]);
    // Built at runtime so secret scanners don't read the fixture as a real key.
    cloudCopy(projectId, { 'AGENTS.md': `Deploy with the key below.\nKEY=AKIA${'Q'.repeat(16)}` });
    const lead = await person(projectId, 'lead');
    // Line 8 of the proposal: its title, the import note and the AGENTS.md heading come first.
    expect((await call(lead, 'environment.revisions.import', { projectId })).text).toContain('Line 8 looks like a secret value');
    expect(await view(lead, 'environment.revisions.list', { projectId })).toMatchObject({ revisions: [], importState: 'pending' });
  });
});
