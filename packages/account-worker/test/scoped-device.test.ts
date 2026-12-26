import { ed25519 } from '@noble/curves/ed25519.js';
import { env, SELF } from 'cloudflare:test';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability, type DeviceScope } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { actAs } from './principals.js';
import { vault } from './fixtures/passkeys.js';
import { tenantRootPrivateKey } from './setup.js';
import { answerConfirmedCall } from '../src/account-cloud-rpc.js';
import { runAssistantCalls } from '../src/assistant-caller.js';
import { teamSkills } from '../src/user-skills.js';
import { commentWindow, storedNote, storedNotes } from './fixtures/notes.js';

// A project-scoped device (a Member's MCP client, a bot's sign-in) reaches the account procedures `scoped-device.ts`
// admits, only for the projects and workspaces of its scope (TEAMS-DESIGN §8, §10).

const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);

/** An active project with one workspace, in the account's index. */
async function project(): Promise<{ projectId: string; workspaceId: string }> {
  const projectId = `project-${crypto.randomUUID()}`;
  const workspaceId = `${projectId}-ws`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId.slice(8, 16)}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Menu', branch: 'menu', phase: 'plan', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index().putWorkspaceLocation(workspaceId, projectId);
  return { projectId, workspaceId };
}

/** A client device the root enrolls with `scope`; it acts as the Owner until mapped to someone. */
async function client(scope: DeviceScope, capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write']) {
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(tenantRootPrivateKey)), vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(74)) });
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'Claude Code', scope, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Claude Code', boundAt: Date.now(), signingPrivateKey: key });
  expect(await vault().enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
  return { deviceId: binding.deviceId, key };
}

/** One signed `/rpc` envelope from `from`: the HTTP status and the answer (a transport refusal is JSON). */
async function send(from: { deviceId: string; key: Uint8Array }, envelope: unknown): Promise<{ status: number; answer: unknown }> {
  const body = stringify(envelope);
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  const response = await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }));
  const text = await response.text();
  return { status: response.status, answer: response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : parse(text) };
}
const single = (path: string, input: unknown) => ({ v: 1, path, input });
const Ok = z.object({ status: z.literal('ok'), value: z.unknown() });
const Refused = z.object({ error: z.object({ code: z.literal('RPC_FORBIDDEN') }).loose() }).loose();

/** A Member, an Engineer in both projects, whose client's scope is only `own`. */
async function memberClient(own: string, other: string) {
  const principalId = `p-member-${crypto.randomUUID()}`;
  const device = await client({ kind: 'project', projectId: own });
  await actAs(device.deviceId, principalId, 'member');
  for (const projectId of [own, other]) await index().putProjectMember({ projectId, principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return { ...device, principalId };
}

const Note = z.object({ noteId: z.string(), author: z.string(), text: z.string(), state: z.string(), replies: z.array(z.object({ author: z.string(), text: z.string() })) });

const createInput = (projectId: string) => ({ projectId, name: `Scoped ${crypto.randomUUID().slice(0, 6)}`, branch: `scoped-${crypto.randomUUID().slice(0, 6)}`, phase: 'plan', sourceKind: 'base', sourceRef: '' });

it('lets a project-scoped Member client create and view a workspace in its project', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await memberClient(own.projectId, other.projectId);
  const created = await send(device, single('workspace.create', createInput(own.projectId)));
  expect(created.status, JSON.stringify(created.answer)).toBe(200);
  const workspaceId = z.object({ workspace: z.object({ id: z.string() }) }).parse(Ok.parse(created.answer).value).workspace.id;
  const viewed = await send(device, single('space.view', { projectId: own.projectId, workspaceId }));
  expect(viewed.status).toBe(200);
  expect(z.object({ workspaces: z.array(z.object({ id: z.string() })) }).parse(Ok.parse(viewed.answer).value).workspaces.map((workspace) => workspace.id)).toContain(workspaceId);
  expect(Ok.parse((await send(device, single('workspace.handle.claim', { workspaceId: own.workspaceId }))).answer)).toMatchObject({ status: 'ok' });
});

it('refuses the same client another project’s project or workspace, alone or inside a batch, and a workspace nobody can place', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await memberClient(own.projectId, other.projectId);
  for (const [path, input] of [
    ['workspace.create', createInput(other.projectId)],
    ['space.view', { projectId: other.projectId, workspaceId: null }],
    ['space.view', { projectId: own.projectId, workspaceId: other.workspaceId }],
    ['workspace.handle.claim', { workspaceId: other.workspaceId }],
    ['project.operation', { projectId: other.projectId, operationId: 'op-1' }],
    ['workspace.handle.claim', { workspaceId: `missing-${crypto.randomUUID()}` }],
  ] as const) {
    const refused = await send(device, single(path, input));
    expect(refused.status, `${path} ${JSON.stringify(input)}`).toBe(403);
    expect(Refused.parse(refused.answer)).toBeTruthy();
  }
  const batch = await send(device, { v: 1, batch: [
    { v: 1, id: 'own', path: 'space.view', input: { projectId: own.projectId, workspaceId: null } },
    { v: 1, id: 'other', path: 'space.view', input: { projectId: other.projectId, workspaceId: null } },
  ] });
  expect(batch.status).toBe(403);
  expect(await index().workspaceHandle(other.workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' })).toMatchObject({ holders: [] });
});

it('lets a project-scoped client let go of a handle it holds in its project, and no handle procedure of another project', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await memberClient(own.projectId, other.projectId);
  expect(Ok.parse((await send(device, single('workspace.handle.claim', { workspaceId: own.workspaceId }))).answer)).toMatchObject({ status: 'ok' });
  const released = await send(device, single('workspace.handle.release', { workspaceId: own.workspaceId }));
  expect(released.status, JSON.stringify(released.answer)).toBe(200);
  expect(Ok.parse(released.answer)).toMatchObject({ value: { holders: [] } });
  expect(await holders(own.workspaceId)).toEqual([]);
  // Its person holds the other project's workspace too, through a sign-in that reaches it.
  await index().claimHandle({ workspaceId: other.workspaceId, principalId: device.principalId, via: 'claim' });
  for (const [path, input] of [
    ['workspace.handle.release', { workspaceId: other.workspaceId }],
    ['workspace.handle.ask', { workspaceId: other.workspaceId }],
    ['workspace.handle.takeOver', { workspaceId: other.workspaceId }],
    ['workspace.handle.decide', { workspaceId: other.workspaceId, requestId: 'r-1', mode: 'decline' }],
    // Giving the handle to someone is not holding it: refused in its own project too.
    ['workspace.handle.assign', { workspaceId: own.workspaceId, principalId: device.principalId }],
  ] as const) {
    const refused = await send(device, single(path, input));
    expect(refused.status, `${path} ${JSON.stringify(input)}`).toBe(403);
    expect(Refused.parse(refused.answer)).toBeTruthy();
  }
  expect((await holders(other.workspaceId))?.map((holder) => holder.principalId)).toEqual([device.principalId]);
});

it('lets a Member’s project-scoped client leave and answer a note in its project, and no notes procedure of another project', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  await Promise.all([commentWindow(own.workspaceId), commentWindow(other.workspaceId)]);
  const device = await memberClient(own.projectId, other.projectId);
  const added = await send(device, single('workspace.notes.add', { workspaceId: own.workspaceId, text: 'Proof the rye overnight' }));
  expect(added.status, JSON.stringify(added.answer)).toBe(200);
  const written = Note.parse(Ok.parse(added.answer).value);
  expect(written).toMatchObject({ author: device.principalId, text: 'Proof the rye overnight', state: 'open' });
  const replied = await send(device, single('workspace.notes.reply', { workspaceId: own.workspaceId, noteId: written.noteId, text: 'Eight hours at least' }));
  expect(replied.status, JSON.stringify(replied.answer)).toBe(200);
  expect(Note.parse(Ok.parse(replied.answer).value).replies).toEqual([{ author: device.principalId, text: 'Eight hours at least' }]);
  // Its person has a note in the other project too, written through a sign-in that reaches it.
  const elsewhere = await storedNote(other, device.principalId, 'Mind the oven timer');
  for (const [path, input] of [
    ['workspace.notes.list', { workspaceId: other.workspaceId }],
    ['workspace.notes.add', { workspaceId: other.workspaceId, text: 'From outside' }],
    ['workspace.notes.reply', { workspaceId: other.workspaceId, noteId: elsewhere.noteId, text: 'From outside' }],
    ['workspace.notes.edit', { workspaceId: other.workspaceId, noteId: elsewhere.noteId, text: 'From outside' }],
    ['workspace.notes.delete', { workspaceId: other.workspaceId, noteId: elsewhere.noteId }],
  ] as const) {
    const refused = await send(device, single(path, input));
    expect(refused.status, `${path} ${JSON.stringify(input)}`).toBe(403);
    expect(Refused.parse(refused.answer)).toBeTruthy();
  }
  expect((await storedNotes(other)).map((note) => [note.text, note.state, note.replies.length])).toEqual([['Mind the oven timer', 'open', 0]]);
});

it('lists only the projects a scoped client reaches', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await memberClient(own.projectId, other.projectId);
  const listed = await send(device, single('project.list', { lifecycle: 'all' }));
  expect(listed.status).toBe(200);
  expect(z.array(z.object({ id: z.string() })).parse(Ok.parse(listed.answer).value).map((entry) => entry.id)).toEqual([own.projectId]);
});

it('gives a project-scoped client the skills offered to MCP clients that are on in its project, and their text, and no other', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await memberClient(own.projectId, other.projectId);
  const team = teamSkills(env, env.ACCOUNT_ID), off = { projectSpaceEnabled: false, workspacesEnabled: false }, on = { projectSpaceEnabled: false, workspacesEnabled: true };
  const write = async (label: string, projectId: string, offered: boolean) => {
    const id = `${label}-${crypto.randomUUID().slice(0, 8)}`, assignments = [{ projectId, ...on }];
    await team.create({ id, description: 'When pricing.', text: `The text of ${label}` }, { standard: off, assignments }, env.ACCOUNT_ID);
    if (offered) await team.configure(id, 1, { enabled: true, standard: off, assignments, offered });
    return id;
  };
  const [offered, kept, elsewhere] = [await write('offered', own.projectId, true), await write('kept', own.projectId, false), await write('elsewhere', other.projectId, true)];
  const listed = z.array(z.object({ id: z.string() })).parse(Ok.parse((await send(device, single('skills.library', { scope: 'team' }))).answer).value).map((skill) => skill.id);
  expect([offered, kept, elsewhere].filter((id) => listed.includes(id))).toEqual([offered]);
  const read = async (id: string) => (await send(device, single('skills.read', { scope: 'team', id }))).answer;
  expect(await read(offered)).toMatchObject({ status: 'ok', value: { text: 'The text of offered' } });
  for (const id of [kept, elsewhere]) expect(await read(id), id).toMatchObject({ status: 'error' });
  expect((await send(device, single('skills.create', { scope: 'personal', id: 'mine', description: 'x', text: 'x', standard: on, assignments: [] }))).status).toBe(403);
});

it('lets a project-scoped Member client call Inspector and workspace reads in its project, and refuses them for another project', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await memberClient(own.projectId, other.projectId);
  const ownView = await send(device, single('inspector.view', { projectId: own.projectId, workspaceId: own.workspaceId }));
  expect(ownView.status, JSON.stringify(ownView.answer)).toBe(200);
  const ownOverview = await send(device, single('inspector.overview', { spaceId: own.workspaceId, expectedGeneration: 0 }));
  expect(ownOverview.status, JSON.stringify(ownOverview.answer)).toBe(200);
  const ownJournal = await send(device, single('inspector.journal.list', { spaceId: own.workspaceId, expectedGeneration: 0 }));
  expect(ownJournal.status, JSON.stringify(ownJournal.answer)).toBe(200);
  const ownMembers = await send(device, single('projects.members.list', { projectId: own.projectId }));
  expect(ownMembers.status, JSON.stringify(ownMembers.answer)).toBe(200);
  const shareHost = (workspaceId: string) => `web--${workspaceId.slice(0, 20)}--${env.TENANT_ID}-srv.gssh.dev`;
  const ownShares = await send(device, single('environment.serviceShares', { spaceId: own.workspaceId, hostname: shareHost(own.workspaceId) }));
  expect(ownShares.status, JSON.stringify(ownShares.answer)).toBe(200);
  for (const [path, input] of [
    ['inspector.view', { projectId: other.projectId, workspaceId: other.workspaceId }],
    ['inspector.view', { projectId: own.projectId, workspaceId: other.workspaceId }],
    ['inspector.overview', { spaceId: other.workspaceId, expectedGeneration: 0 }],
    ['inspector.journal.list', { spaceId: other.workspaceId, expectedGeneration: 0 }],
    ['projects.members.list', { projectId: other.projectId }],
    ['automations.list', { projectId: other.projectId }],
    ['environment.serviceShares', { spaceId: other.workspaceId, hostname: shareHost(other.workspaceId) }],
  ] as const) {
    const refused = await send(device, single(path, input));
    expect(refused.status, `${path} ${JSON.stringify(input)}`).toBe(403);
    expect(Refused.parse(refused.answer)).toBeTruthy();
  }
});

it('keeps every other account procedure refused to a scoped client, an Owner’s included', async () => {
  const own = await project();
  const owners = await client({ kind: 'project', projectId: own.projectId }, ['rpc.read', 'rpc.write']);
  for (const [path, input] of [['audit.list', { filter: {} }], ['settings.get', {}], ['project.create', { name: 'Elsewhere', baseBranch: null, repositoryUrl: null }]] as const) {
    expect((await send(owners, single(path, input))).status, path).toBe(403);
  }
  // A workspace-scoped client reaches none of the admitted procedures either.
  const pinned = await client({ kind: 'workspace', workspaceId: own.workspaceId });
  expect((await send(pinned, single('space.view', { projectId: own.projectId, workspaceId: own.workspaceId }))).status).toBe(403);
});

// The guard and the handler read one envelope (`rpc-envelope.ts`). result-rpc reads a body that is not a valid single
// call as a batch: a decoy `path` whose `input` its wire codec refuses (a boxed string) once hid a `batch` the guard
// never checked.
const hidden = (decoy: string, batch: readonly { id: string; path: string; input: unknown }[]) => ({ v: 1, path: decoy, input: new String('x'), batch: batch.map((item) => ({ v: 1, ...item })) });
const holders = async (workspaceId: string) => (await index().workspaceHandle(workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }))?.holders;

it('refuses a decoy call hiding a batch, from a project-scoped, a read-only and a Member’s client, and runs none of it', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const intoOther = [
    { id: '1', path: 'workspace.handle.claim', input: { workspaceId: other.workspaceId } },
    { id: '2', path: 'workspace.create', input: createInput(other.projectId) },
  ];
  const intoOwn = [
    { id: '1', path: 'workspace.handle.claim', input: { workspaceId: own.workspaceId } },
    { id: '2', path: 'workspace.create', input: createInput(own.projectId) },
  ];
  for (const [from, body] of [
    [await client({ kind: 'project', projectId: own.projectId }), hidden('project.list', intoOther)],
    [await client({ kind: 'user' }, ['rpc.read']), hidden('runtime.snapshot', intoOwn)],
    [await memberClient(own.projectId, other.projectId), hidden('project.list', intoOther)],
  ] as const) {
    const refused = await send(from, body);
    expect(refused.status, JSON.stringify(refused.answer)).toBe(400);
    expect(refused.answer).toMatchObject({ error: { code: 'RPC_ENVELOPE_INVALID' } });
  }
  for (const target of [own, other]) {
    expect(await holders(target.workspaceId)).toEqual([]);
    expect((await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${target.projectId}`).listWorkspaces()).map((workspace) => workspace.id)).toEqual([target.workspaceId]);
  }
});

it('refuses a body with both a path and a batch, and an input the wire codec refuses, before any call runs', async () => {
  const own = await project();
  const device = await client({ kind: 'user' });
  const claim = { workspaceId: own.workspaceId };
  for (const body of [
    { ...single('project.list', { lifecycle: 'all' }), batch: [{ v: 1, id: '1', path: 'workspace.handle.claim', input: claim }] },
    single('workspace.handle.claim', { workspaceId: new String(own.workspaceId) }),
    { v: 1, batch: [{ v: 1, id: '1', path: 'workspace.handle.claim', input: claim, extra: true }] },
  ]) {
    const refused = await send(device, body);
    expect(refused.status, JSON.stringify(body)).toBe(400);
    expect(refused.answer).toMatchObject({ error: { code: 'RPC_ENVELOPE_INVALID' } });
  }
  expect(await holders(own.workspaceId)).toEqual([]);
});

it('checks an honest batch call by call, so one call outside the scope refuses the batch before any runs', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await memberClient(own.projectId, other.projectId);
  const refused = await send(device, { v: 1, batch: [
    { v: 1, id: 'own', path: 'workspace.handle.claim', input: { workspaceId: own.workspaceId } },
    { v: 1, id: 'other', path: 'workspace.handle.claim', input: { workspaceId: other.workspaceId } },
  ] });
  expect(refused.status).toBe(403);
  expect(Refused.parse(refused.answer)).toBeTruthy();
  expect(await holders(own.workspaceId)).toEqual([]);
  expect(await holders(other.workspaceId)).toEqual([]);
});

it('admits the assistant’s calls and a confirmed call for a scoped client by the same rule as its signed calls', async () => {
  const [own, other] = await Promise.all([project(), project()]);
  const device = await client({ kind: 'project', projectId: own.projectId });
  const actor = { surface: 'mcp', deviceId: device.deviceId } as const;
  const ownView = { projectId: own.projectId, workspaceId: own.workspaceId };
  const otherView = { projectId: other.projectId, workspaceId: null };
  const answered = await runAssistantCalls(env, actor, [{ path: 'space.view', input: ownView }]);
  expect(answered.status === 'answered' ? answered.response.status : answered).toBe(200);
  expect(await runAssistantCalls(env, actor, [{ path: 'space.view', input: otherView }])).toMatchObject({ status: 'refused', code: 'RPC_FORBIDDEN', message: `space.view: project ${other.projectId} is outside this sign-in's projects` });
  expect(await runAssistantCalls(env, actor, [{ path: 'settings.get', input: {} }])).toMatchObject({ status: 'refused', code: 'RPC_FORBIDDEN', message: 'settings.get needs a sign-in for the whole team' });
  const confirmed = (body: unknown) => answerConfirmedCall(env, env.ACCOUNT_ID, { principalId: env.ACCOUNT_ID, procedure: 'space.view', deviceId: device.deviceId, body: stringify(body), contentType: 'application/result-rpc+devalue; sv=1', confirmedWith: 'passkey' });
  expect((await confirmed(single('space.view', ownView))).status).toBe(200);
  const outside = await confirmed(single('space.view', otherView));
  expect(outside.status).toBe(403);
  expect(await outside.json()).toMatchObject({ error: { code: 'RPC_FORBIDDEN' } });
  const smuggled = await confirmed(hidden('space.view', [{ id: '1', path: 'workspace.handle.claim', input: { workspaceId: other.workspaceId } }]));
  expect(smuggled.status).toBe(400);
  expect(await holders(other.workspaceId)).toEqual([]);
});
