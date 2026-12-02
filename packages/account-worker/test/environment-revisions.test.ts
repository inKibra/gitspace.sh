import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability } from '@gitspace/protocol';
import { EnvironmentRevisionsViewSchema, type EnvironmentSnapshot } from '@gitspace/protocol/environment-revisions';
import { parse, stringify } from 'devalue';
import { describe, expect, it } from 'vitest';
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

async function project() {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  return { projectId, name: `Crumb ${projectId}`, authority };
}

/** A Member of the account holding `roleId` in `projectId`, or no role when null. */
async function person(projectId: string, roleId: string | null): Promise<Caller> {
  const fixture = await browser();
  const principalId = `p-${crypto.randomUUID()}`;
  await actAs(fixture.deviceId, principalId, 'member');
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
    expect(read.text).toContain('Project does not belong to this account');
    expect(read.text).not.toContain('Run bun test.');
    expect((await call(outsider, 'environment.revisions.propose', { projectId, snapshot: snapshot('# Crumb\nHi.'), summary: 'Hi' })).text).toContain('Project does not belong to this account');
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
});
