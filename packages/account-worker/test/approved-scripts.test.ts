import { ed25519 } from '@noble/curves/ed25519.js';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { ApprovedScriptViewSchema, ApproveScriptInputSchema, type ApprovedScriptView, type ScriptScopeKind } from '@gitspace/protocol/approved-scripts';
import type { SecretRule } from '@gitspace/protocol/secret-rules';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { actAs } from './principals.js';
import { auditOutbox, browser, recoveryProof, vault, type TestBrowser } from './fixtures/passkeys.js';
import { tenantRootPrivateKey } from './setup.js';
import { ProjectSecretsDO } from '../src/project-secrets.js';

type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'member'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
/** An MCP client of the whole account the root enrolls, granted deciding as its person, acting as `from`'s person: it
 * confirms nothing itself, so a passkey change it asks for waits on its person (`STEP_UP_CONFIRM`). */
async function clientOf(from: Caller, accountRole: 'admin' | 'member'): Promise<TestBrowser> {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'Claude Code', scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write', 'operator.decide'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Claude Code', boundAt: Date.now(), signingPrivateKey: key });
  expect(await vault().enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
  await actAs(binding.deviceId, from.principalId, accountRole);
  return { deviceId: binding.deviceId, key };
}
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
  const text = await call(from, path, input, stepUp);
  const answer = Answer.parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}
/** The recovery-key proof the approval card sends for `path` and `input`. */
async function proofFor(from: TestBrowser, path: 'scripts.approve' | 'scripts.revoke', input: unknown): Promise<string> {
  const stepUp = procedureStepUp(path, input);
  if (!stepUp) throw new Error(`${path} takes a step-up`);
  return recoveryProof(from, stepUp.action);
}

const secrets = () => env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
/** A project named Crumb and a short id (names are unique in an account), with a workspace in it; `members` join with
 * the given project roles. */
async function project(members: readonly (readonly [Caller, string])[] = []): Promise<{ projectId: string; workspaceId: string; name: string }> {
  const projectId = `project-${crypto.randomUUID()}`;
  const name = `Crumb ${projectId.slice(8, 16)}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  for (const [member, roleId] of members) await index().putProjectMember({ projectId, principalId: member.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const workspaceId = `${projectId}-ws`;
  await index().putWorkspaceLocation(workspaceId, projectId);
  await secrets().bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(5)) });
  return { projectId, workspaceId, name };
}
/** A project secret `name` whose rule gives it to `roles` in the project and to `accountRoles`. */
async function secret(projectId: string, name: string, roles: readonly string[], accountRoles: SecretRule['accountRoles'] = []): Promise<void> {
  await secrets().put({ projectId, name, value: `value-of-${name.toLowerCase()}`, updatedBy: env.ACCOUNT_ID });
  const rule: SecretRule = { accountRoles, projectRoles: [{ projectId, roles: [...roles] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false };
  await secrets().setRule({ target: { scope: 'project', projectId, name }, rule, roleIds: ['lead', 'engineer', 'designer', 'contributor', 'viewer'], updatedBy: env.ACCOUNT_ID });
}
/** An agent's submission in the project's workspace, as `submittedBy`. */
async function submit(place: { projectId: string; workspaceId: string }, input: { name?: string; body?: string; secrets?: string[]; scope: ScriptScopeKind; submittedBy?: string }) {
  return secrets().submitScript({
    name: input.name ?? `seed-${crypto.randomUUID().slice(0, 8)}`, description: 'Seeds the staging database',
    declaration: { body: input.body ?? 'echo seeding', manifest: { secrets: input.secrets ?? [], inputs: [], prompts: [], network: [], profile: null } },
    scope: input.scope, submittedBy: input.submittedBy ?? env.ACCOUNT_ID, submittedVia: 'agent in seed', projectId: place.projectId, projectName: 'Crumb',
    workspaceId: place.workspaceId, conversationId: null,
  });
}
async function scriptOf(scriptId: string): Promise<ApprovedScriptView> {
  const script = await secrets().script(scriptId);
  if (script === null) throw new Error(`No script ${scriptId}`);
  return script;
}
/** What the approval card sends to approve a version. */
type ApproveInput = z.input<typeof ApproveScriptInputSchema>;
/** The approve input for version `n` as the card shows it. */
async function approval(scriptId: string, n: number, scope: ScriptScopeKind, projectId: string, revokeOld = true): Promise<ApproveInput> {
  const version = (await scriptOf(scriptId)).versions.find((entry) => entry.n === n);
  if (version === undefined) throw new Error(`No v${n}`);
  return { scriptId, n, versionHash: version.versionHash, scope, revokeOld, ...(scope === 'project' ? { projectId } : {}) };
}
async function approve(from: Caller, input: ApproveInput): Promise<string> {
  return call(from, 'scripts.approve', input, await proofFor(from, 'scripts.approve', input));
}
const states = (script: ApprovedScriptView) => script.versions.map((version) => [version.n, version.state]);

it('lets each scope be decided only by its deciders: a holder for themselves, a bot holder’s sponsor for the bot, a Lead or any Admin for the project, Owners and Admins for the team', async () => {
  const [lead, engineer, holder, admin] = await Promise.all([caller(), caller(), caller(), caller('admin')]);
  const place = await project([[lead, 'lead'], [engineer, 'engineer'], [holder, 'engineer']]);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: holder.principalId, via: 'claim' });

  const forTeam = await submit(place, { scope: 'team' });
  expect(await approve(lead, await approval(forTeam.scriptId, 1, 'team', place.projectId))).toContain('Your team role (Member) can\'t manage team secrets');
  expect(ApprovedScriptViewSchema.parse(parse(await approve(admin, await approval(forTeam.scriptId, 1, 'team', place.projectId))).value)).toMatchObject({ scope: 'team', versions: [{ n: 1, state: 'approved', decidedBy: admin.principalId }] });

  const forProject = await submit(place, { scope: 'project' });
  expect(await approve(engineer, await approval(forProject.scriptId, 1, 'project', place.projectId))).toContain('(Engineer) can\'t edit project settings');
  expect(await approve(lead, await approval(forProject.scriptId, 1, 'project', place.projectId))).toContain('"approved"');
  // An Admin outside the project decides for it too (`account.instructions`).
  const another = await submit(place, { scope: 'project' });
  // Without its project named, the refusal asks for it rather than saying it was submitted in another project, and
  // before any passkey: a browser sends no proof, and a client's call waits on no confirmation of its person.
  const unnamedInput: ApproveInput = { ...await approval(another.scriptId, 1, 'team', place.projectId), scope: 'project' };
  const nameIt = `Name ${(await scriptOf(another.scriptId)).name} v1’s project (projectId ${place.projectId}) to decide it for the project`;
  const unnamed = await call(admin, 'scripts.approve', unnamedInput);
  expect(unnamed).toContain(nameIt);
  expect(unnamed).not.toContain('another project');
  const fromClient = await call(await clientOf(admin, 'admin'), 'scripts.approve', unnamedInput);
  expect(fromClient).toContain(nameIt);
  expect(fromClient).not.toContain('STEP_UP_CONFIRM');
  expect(await approve(admin, await approval(another.scriptId, 1, 'project', place.projectId))).toContain('"approved"');

  const forMe = await submit(place, { scope: 'personal', submittedBy: holder.principalId });
  expect(await approve(lead, await approval(forMe.scriptId, 1, 'personal', place.projectId))).toContain('Only a holder of the workspace, or a bot holder’s sponsor, approves a script for themselves');
  expect(await approve(holder, await approval(forMe.scriptId, 1, 'personal', place.projectId))).toContain('"approved"');
  expect(await scriptOf(forMe.scriptId)).toMatchObject({ scope: 'personal', scopeId: holder.principalId });
  expect((await scriptOf(forTeam.scriptId)).versions[0]?.state).toBe('approved');
});

it('lets a bot’s sponsor approve “For <bot>” into the bot’s own library while it holds the workspace', async () => {
  const admin = await caller('admin');
  const handle = `s${crypto.randomUUID().slice(0, 8)}-bot`;
  const input = { name: 'Seed bot', handle, description: 'Seeds', sponsorId: admin.principalId, projects: [] };
  const stepUp = procedureStepUp('bots.create', input);
  if (!stepUp) throw new Error('bots.create takes a step-up');
  const bot = z.object({ principalId: z.string() }).parse(await value(admin, 'bots.create', input, await recoveryProof(admin, stepUp.action)));
  const place = await project();
  await index().putProjectMember({ projectId: place.projectId, principalId: bot.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: bot.principalId, via: 'claim' });
  const submitted = await submit(place, { scope: 'personal', submittedBy: bot.principalId });
  expect(await approve(admin, await approval(submitted.scriptId, 1, 'personal', place.projectId))).toContain('"approved"');
  expect(await scriptOf(submitted.scriptId)).toMatchObject({ scope: 'personal', scopeId: bot.principalId });
});

it('lists a personal script to its owner and their bot’s to its sponsor, never to another Member of the same project', async () => {
  const [holder, colleague, sponsor] = await Promise.all([caller(), caller(), caller('admin')]);
  const place = await project([[holder, 'lead'], [colleague, 'lead']]);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: holder.principalId, via: 'claim' });
  const mine = await submit(place, { scope: 'personal', submittedBy: holder.principalId });
  await approve(holder, await approval(mine.scriptId, 1, 'personal', place.projectId));
  const handle = `v${crypto.randomUUID().slice(0, 8)}-bot`;
  const input = { name: 'Release bot', handle, description: 'Cuts releases', sponsorId: sponsor.principalId, projects: [] };
  const stepUp = procedureStepUp('bots.create', input);
  if (!stepUp) throw new Error('bots.create takes a step-up');
  const bot = z.object({ principalId: z.string() }).parse(await value(sponsor, 'bots.create', input, await recoveryProof(sponsor, stepUp.action)));
  const other = await project();
  await index().putProjectMember({ projectId: other.projectId, principalId: bot.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await index().claimHandle({ workspaceId: other.workspaceId, principalId: bot.principalId, via: 'claim' });
  const bots = await submit(other, { scope: 'personal', submittedBy: bot.principalId });
  await approve(sponsor, await approval(bots.scriptId, 1, 'personal', other.projectId));

  const seen = async (from: Caller) => z.array(z.object({ id: z.string() })).parse(await value(from, 'scripts.list', {})).map((script) => script.id);
  expect(await seen(holder)).toContain(mine.scriptId);
  expect(await seen(colleague)).not.toContain(mine.scriptId);
  expect(await call(colleague, 'scripts.get', { scriptId: mine.scriptId })).toContain('No approved script you can see has that id');
  expect(await seen(sponsor)).toContain(bots.scriptId);
  expect(await seen(colleague)).not.toContain(bots.scriptId);
});

it('refuses a decider a needed secret’s rule refuses, naming the secret; they forward it to someone who can, and never to someone who can’t', async () => {
  const [designer, lead, engineer, admin] = await Promise.all([caller(), caller(), caller(), caller('admin')]);
  const place = await project([[designer, 'designer'], [lead, 'lead'], [engineer, 'engineer']]);
  await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: designer.principalId, via: 'claim' });

  const mine = await submit(place, { scope: 'personal', submittedBy: designer.principalId, secrets: ['DATABASE_URL'], body: 'psql "$DATABASE_URL" -c "call seed_menu()"' });
  expect(await approve(designer, await approval(mine.scriptId, 1, 'personal', place.projectId)))
    .toContain(`DATABASE_URL is for Owners and Admins, Engineers in ${place.name}; ${designer.principalId} is Designer in ${place.name}, so can’t approve a script that uses it`);

  const shared = await submit(place, { scope: 'project', secrets: ['DATABASE_URL'], body: 'psql "$DATABASE_URL" -c "call seed_menu()"' });
  expect(await approve(lead, await approval(shared.scriptId, 1, 'project', place.projectId))).toContain(`${lead.principalId} is Lead in ${place.name}, so can’t approve a script that uses it`);
  expect((await scriptOf(shared.scriptId)).versions[0]?.state).toBe('pending');

  const target = { scriptId: shared.scriptId, n: 1, scope: 'project', projectId: place.projectId };
  const approvers = z.array(z.object({ principalId: z.string() })).parse(await value(lead, 'scripts.approvers', target)).map((entry) => entry.principalId);
  expect(approvers).toContain(admin.principalId);
  expect(approvers).not.toContain(lead.principalId);
  expect(approvers).not.toContain(engineer.principalId);
  expect(await call(lead, 'scripts.forward', { ...target, to: [engineer.principalId] })).toContain(`${engineer.principalId} can’t approve`);
  // Someone whose role doesn't decide the project, and who doesn't hold the workspace, can't forward it.
  expect(await call(engineer, 'scripts.forward', { ...target, to: [admin.principalId] })).toContain('Only a holder of the workspace');
  expect(await value(lead, 'scripts.forward', { ...target, to: [admin.principalId] })).toMatchObject({ versions: [{ n: 1, state: 'pending', forwardedTo: [{ to: admin.principalId, by: lead.principalId }] }] });
  expect(await approve(admin, await approval(shared.scriptId, 1, 'project', place.projectId))).toContain('"approved"');
  expect((await auditOutbox()).filter((row) => row.detail.scriptId === shared.scriptId).map((row) => row.action)).toEqual(['script.forward', 'script.approve']);
});

it('reviews a version as its card shows it to each viewer: a Designer holding the workspace sees the secret refusing them by name and may forward, a Lead may decide only the project', async () => {
  const [designer, lead] = await Promise.all([caller(), caller()]);
  const place = await project([[designer, 'designer'], [lead, 'lead']]);
  await secret(place.projectId, 'DATABASE_URL', ['lead', 'engineer']);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: designer.principalId, via: 'claim' });
  const name = `seed-${crypto.randomUUID().slice(0, 8)}`;
  const first = await submit(place, { name, scope: 'project', secrets: ['DATABASE_URL'], body: 'psql "$DATABASE_URL" -c "call seed_menu()"' });
  expect(await approve(lead, await approval(first.scriptId, 1, 'project', place.projectId))).toContain('"approved"');
  await submit(place, { name, scope: 'project', secrets: ['DATABASE_URL'], body: 'psql "$DATABASE_URL" -c "call seed_menu()" -v ON_ERROR_STOP=1' });
  const target = { scriptId: first.scriptId, n: 2 };
  const refusal = `DATABASE_URL is for Leads and Engineers in ${place.name}; ${designer.principalId} is Designer in ${place.name}, so can’t approve a script that uses it`;

  expect(await value(designer, 'scripts.review', target)).toMatchObject({
    n: 2, projectName: place.name, workspaceName: place.workspaceId, previous: { n: 1, body: 'psql "$DATABASE_URL" -c "call seed_menu()"' }, canForward: true,
    scopes: [
      { scope: 'personal', refusal: `${name}’s scope is fixed once a version is approved: approve it for a wider scope, or revoke and resubmit for a narrower one`, secretBlock: false },
      { scope: 'project', refusal: `Only ${place.name}’s Leads, and Owners and Admins, approve for the project`, secretBlock: false },
      { scope: 'team', refusal: 'Only Owners and Admins approve for the team', secretBlock: false },
    ],
    secrets: [{ name: 'DATABASE_URL', refusal, rule: `Leads and Engineers in ${place.name} · whoever holds · only to approved scripts`, whose: 'project' }],
  });
  expect(await value(lead, 'scripts.review', target)).toMatchObject({
    canForward: false,
    scopes: [{ scope: 'personal', secretBlock: false }, { scope: 'project', refusal: null, secretBlock: false }, { scope: 'team', refusal: 'Only Owners and Admins approve for the team' }],
    secrets: [{ name: 'DATABASE_URL', refusal: null }],
  });
});

it('marks a scope refused only by a secret as secretBlock, naming the secret, while no version was ever approved', async () => {
  const designer = await caller();
  const place = await project([[designer, 'designer']]);
  await secret(place.projectId, 'DATABASE_URL', ['lead', 'engineer']);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: designer.principalId, via: 'claim' });
  const fresh = await submit(place, { scope: 'personal', submittedBy: designer.principalId, secrets: ['DATABASE_URL'], body: 'psql "$DATABASE_URL" -c "call seed_menu()"' });
  const refusal = `DATABASE_URL is for Leads and Engineers in ${place.name}; ${designer.principalId} is Designer in ${place.name}, so can’t approve a script that uses it`;
  expect(await value(designer, 'scripts.review', { scriptId: fresh.scriptId, n: 1 })).toMatchObject({
    previous: null, canForward: true, personalFor: { principalId: designer.principalId },
    scopes: [{ scope: 'personal', refusal, secretBlock: true }, { scope: 'project', secretBlock: false }, { scope: 'team', secretBlock: false }],
  });
});

it('keeps an old version approved while a new one waits, revokes it only when asked, and refuses a version changed since review', async () => {
  const lead = await caller();
  const place = await project([[lead, 'lead']]);
  const name = `seed-${crypto.randomUUID().slice(0, 8)}`;
  const first = await submit(place, { name, scope: 'project', body: 'echo one' });
  expect(await approve(lead, await approval(first.scriptId, 1, 'project', place.projectId))).toContain('"approved"');
  const resolved = async () => {
    const resolution = await secrets().resolveScript({ projectId: place.projectId, personalPrincipalId: null }, { name });
    return resolution.ok ? resolution.version.n : resolution.reason;
  };

  // The same content is already approved; an agent's new content waits as v2 while v1 runs.
  expect(await submit(place, { name, scope: 'project', body: 'echo one' })).toEqual({ scriptId: first.scriptId, n: 1, state: 'approved' });
  expect(await submit(place, { name, scope: 'project', body: 'echo two' })).toEqual({ scriptId: first.scriptId, n: 2, state: 'pending' });
  expect(states(await scriptOf(first.scriptId))).toEqual([[2, 'pending'], [1, 'approved']]);
  expect(await resolved()).toBe(1);
  // A pending version is replaced in place by an agent and by a person's edit.
  expect(await submit(place, { name, scope: 'project', body: 'echo two again' })).toMatchObject({ n: 2, state: 'pending' });
  const stale = await approval(first.scriptId, 2, 'project', place.projectId, false);
  expect(await value(lead, 'scripts.edit', { scriptId: first.scriptId, scope: 'project', projectId: place.projectId, body: 'echo two, edited' })).toMatchObject({ versions: [{ n: 2, state: 'pending', body: 'echo two, edited' }, { n: 1 }] });
  expect(await approve(lead, stale)).toContain(`${name} v2 changed since it was reviewed: review it again`);

  expect(await approve(lead, await approval(first.scriptId, 2, 'project', place.projectId, false))).toContain('"approved"');
  expect(states(await scriptOf(first.scriptId))).toEqual([[2, 'approved'], [1, 'approved']]);
  expect(await resolved()).toBe(2);
  // An edit of an approved version is the next one, and the approved ones stay.
  expect(await value(lead, 'scripts.edit', { scriptId: first.scriptId, scope: 'project', projectId: place.projectId, body: 'echo three' })).toMatchObject({ versions: [{ n: 3, state: 'pending' }, { n: 2, state: 'approved' }, { n: 1, state: 'approved' }] });
  expect(await approve(lead, await approval(first.scriptId, 3, 'project', place.projectId, true))).toContain('"approved"');
  expect(states(await scriptOf(first.scriptId))).toEqual([[3, 'approved'], [2, 'revoked'], [1, 'revoked']]);
  expect((await auditOutbox()).filter((row) => row.detail.scriptId === first.scriptId && row.action === 'script.approve').map((row) => row.detail.revokedOld)).toEqual([[], [], ['1', '2']]);
});

it('takes the passkey to approve, refuses a proof for another version, and records the passkey that confirmed it', async () => {
  const lead = await caller();
  const place = await project([[lead, 'lead']]);
  const submitted = await submit(place, { scope: 'project' });
  const input = await approval(submitted.scriptId, 1, 'project', place.projectId);
  expect(await call(lead, 'scripts.approve', input)).toContain('use your recovery key, to confirm this');
  expect(await call(lead, 'scripts.approve', input, await proofFor(lead, 'scripts.approve', { ...input, n: 2 }))).toContain('issued for another action');
  expect((await scriptOf(submitted.scriptId)).versions[0]?.state).toBe('pending');
  expect(await approve(lead, input)).toContain('"approved"');
  expect((await auditOutbox()).filter((row) => row.detail.scriptId === submitted.scriptId)).toEqual([
    { action: 'script.approve', actor: lead.principalId, subject: null, confirmedWith: 'root', detail: { script: (await scriptOf(submitted.scriptId)).name, scriptId: submitted.scriptId, n: '1', scope: 'project', revokedOld: [] } },
  ]);
});

it('revokes a whole script with a passkey, declining its pending version, and audits it', async () => {
  const lead = await caller();
  const place = await project([[lead, 'lead']]);
  const name = `seed-${crypto.randomUUID().slice(0, 8)}`;
  const submitted = await submit(place, { name, scope: 'project', body: 'echo one' });
  await approve(lead, await approval(submitted.scriptId, 1, 'project', place.projectId));
  await submit(place, { name, scope: 'project', body: 'echo two' });
  const input = { scriptId: submitted.scriptId, scope: 'project', projectId: place.projectId, reason: 'Replaced by the migration tool' };
  expect(await call(lead, 'scripts.revoke', input)).toContain('use your recovery key, to confirm this');
  expect(await value(lead, 'scripts.revoke', input, await proofFor(lead, 'scripts.revoke', input))).toMatchObject({ revokedBy: lead.principalId, versions: [{ n: 2, state: 'declined' }, { n: 1, state: 'revoked' }] });
  expect(await secrets().resolveScript({ projectId: place.projectId, personalPrincipalId: null }, { name })).toEqual({ ok: false, reason: `No approved script named ${name} is available here` });
  expect((await auditOutbox()).filter((row) => row.detail.scriptId === submitted.scriptId && row.action === 'script.revoke')).toEqual([
    { action: 'script.revoke', actor: lead.principalId, subject: null, confirmedWith: 'root', detail: { script: name, scriptId: submitted.scriptId, revoked: ['1'], reason: 'Replaced by the migration tool' } },
  ]);
});

it('resolves a name personal → project → team through the store, and shows a project’s scripts only to its members and to Admins', async () => {
  const [holder, outsider, admin] = await Promise.all([caller(), caller(), caller('admin')]);
  const place = await project([[holder, 'lead']]);
  const other = await project();
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: holder.principalId, via: 'claim' });
  const name = `deploy-${crypto.randomUUID().slice(0, 8)}`;
  const team = await submit(place, { name, scope: 'team', body: 'echo team' });
  const shared = await submit(place, { name, scope: 'project', body: 'echo project' });
  const mine = await submit(place, { name, scope: 'personal', body: 'echo mine', submittedBy: holder.principalId });
  await approve(admin, await approval(team.scriptId, 1, 'team', place.projectId));
  await approve(holder, await approval(shared.scriptId, 1, 'project', place.projectId));
  await approve(holder, await approval(mine.scriptId, 1, 'personal', place.projectId));
  const winner = async (projectId: string, personalPrincipalId: string | null) => {
    const resolution = await secrets().resolveScript({ projectId, personalPrincipalId }, { name });
    return resolution.ok ? resolution.script.id : resolution.reason;
  };
  expect(await winner(place.projectId, holder.principalId)).toBe(mine.scriptId);
  expect(await winner(place.projectId, null)).toBe(shared.scriptId);
  // Another project's run by someone else falls through to the team's; the holder's own goes wherever they hold.
  expect(await winner(other.projectId, null)).toBe(team.scriptId);
  expect(await winner(other.projectId, holder.principalId)).toBe(mine.scriptId);

  const seen = async (from: Caller) => z.array(z.object({ id: z.string() })).parse(await value(from, 'scripts.list', {})).map((script) => script.id);
  expect(await seen(holder)).toEqual(expect.arrayContaining([team.scriptId, shared.scriptId, mine.scriptId]));
  expect(await seen(outsider)).toContain(team.scriptId);
  expect(await seen(outsider)).not.toContain(shared.scriptId);
  expect(await seen(outsider)).not.toContain(mine.scriptId);
  expect(await call(outsider, 'scripts.get', { scriptId: shared.scriptId })).toContain('No approved script you can see has that id');
  expect(await seen(admin)).toContain(shared.scriptId);
  expect(await seen(admin)).not.toContain(mine.scriptId);
});

it('starts on a secrets object that holds only the tables from before the library, and keeps its secrets', async () => {
  const place = await project();
  await secret(place.projectId, 'API_TOKEN', ['lead']);
  const stub = secrets();
  const listed = await runInDurableObject(stub, async (_instance, state) => {
    // The object as the previous release left it: no library tables.
    state.storage.sql.exec('DROP TABLE approved_script_versions; DROP TABLE approved_scripts;');
    const restarted = new ProjectSecretsDO(state, env);
    await state.blockConcurrencyWhile(async () => {});
    return { secrets: restarted.list(place.projectId, ['lead']).map((entry) => entry.name), scripts: restarted.scriptList({ projects: null, principals: [] }) };
  });
  expect(listed).toEqual({ secrets: ['API_TOKEN'], scripts: [] });
  expect((await submit(place, { scope: 'team' })).state).toBe('pending');
});

it('starts on a secrets object that holds the library from before runs were recorded, keeps its scripts and reads no runs', async () => {
  const place = await project();
  const { scriptId } = await submit(place, { scope: 'team' });
  const stub = secrets();
  const after = await runInDurableObject(stub, async (_instance, state) => {
    // The object as the release before runs left it: the library, no runs table.
    state.storage.sql.exec('DROP TABLE approved_script_runs;');
    const restarted = new ProjectSecretsDO(state, env);
    await state.blockConcurrencyWhile(async () => {});
    return { kept: restarted.script(scriptId)?.id ?? null, runs: restarted.scriptRuns(scriptId, 10, null) };
  });
  expect(after).toEqual({ kept: scriptId, runs: [] });
});
