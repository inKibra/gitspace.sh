import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability } from '@gitspace/protocol';
import { WORKSPACE_NOTES_PER_MINUTE, WORKSPACE_OPEN_NOTES_MAX } from '@gitspace/protocol/rpc-contract';
import { parse, stringify } from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';
import { CredentialVaultDO } from '../src/application.js';

afterEach(() => vi.restoreAllMocks());

const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write'];
interface Caller { deviceId: string; request(envelope: unknown): Request }
type Person = Caller & { principalId: string };

/** A browser of the account's Owner. */
async function ownerBrowser(): Promise<Person> {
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
    return new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signature } });
  };
  return { deviceId: binding.deviceId, request, principalId: userId };
}
/** A browser of a Member named `name` with `roleId` in `projectId`. */
async function member(projectId: string, roleId: string, name: string): Promise<Person> {
  const browser = await ownerBrowser();
  const principalId = `p-${roleId}-${crypto.randomUUID()}`;
  await actAs(browser.deviceId, principalId, 'member');
  await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => {
    state.storage.sql.exec('UPDATE principals SET display_name=? WHERE principal_id=?', name, principalId);
  });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return { ...browser, principalId };
}
/** A project with one workspace, Slot holds. */
async function workspace() {
  const userId = env.ACCOUNT_ID, projectId = `project-${crypto.randomUUID()}`, spaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  const project = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(userId).put(await authority.setProjectLifecycle(project.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [spaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Slot holds', branch: kind === 'base' ? 'main' : 'slot-holds', phase: kind === 'base' ? null : 'plan', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(userId).putWorkspaceLocation(id, projectId);
  }
  return { projectId, spaceId, authority, placement: env.SPACE_AUTHORITY.getByName(`${userId}:${spaceId}`) };
}

const call = async (caller: Caller, path: string, input: unknown) => {
  const response = await SELF.fetch(caller.request({ v: 1, path, input }));
  return { status: response.status, text: await response.text() };
};
const Note = z.object({ noteId: z.string(), author: z.string(), text: z.string(), state: z.string(), decidedBy: z.string().nullable(), editedAt: z.string().nullable() });
/** The note a successful call answers. */
const note = async (caller: Caller, path: string, input: unknown) => {
  const { text } = await call(caller, path, input);
  const parsed = z.object({ status: z.literal('ok'), value: Note }).safeParse(parse(text));
  if (!parsed.success) throw new Error(`${path}: ${text}`);
  return parsed.data.value;
};
/** The workspace's notes as `[author, text, state, decidedBy]`, oldest first. */
const notes = async (caller: Caller, workspaceId: string) => {
  const { text } = await call(caller, 'workspace.notes.list', { workspaceId });
  const parsed = z.object({ status: z.literal('ok'), value: z.object({ notes: z.array(Note) }) }).safeParse(parse(text));
  if (!parsed.success) throw new Error(`workspace.notes.list: ${text}`);
  return parsed.data.value.notes.map((row) => [row.author, row.text, row.state, row.decidedBy]);
};
const commentRows = async (workspaceId: string) => {
  const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { group: 'comment' }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
  return page.rows.filter((row) => row.workspaceId === workspaceId).map((row) => [row.action, row.actor, row.subject, row.detail.excerpt]);
};
const claim = async (caller: Caller, workspaceId: string) => expect((await call(caller, 'workspace.handle.claim', { workspaceId })).status).toBe(200);

describe('workspace notes', () => {
  it('lets the writer edit and delete their own open note without a trace, and no one else', async () => {
    const { projectId, spaceId } = await workspace();
    const [jules, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya')]);
    const written = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: '  Mind the hold expiry  ' });
    expect(written).toMatchObject({ author: jules.principalId, text: 'Mind the hold expiry', state: 'open', editedAt: null });
    expect((await call(maya, 'workspace.notes.edit', { workspaceId: spaceId, noteId: written.noteId, text: 'Mine now' })).text).toContain('Only its writer edits a note');
    expect((await call(maya, 'workspace.notes.delete', { workspaceId: spaceId, noteId: written.noteId })).text).toContain('(Designer) can\'t delete others’ notes');
    expect(await note(jules, 'workspace.notes.edit', { workspaceId: spaceId, noteId: written.noteId, text: 'Mind the 15-minute hold expiry' })).toMatchObject({ text: 'Mind the 15-minute hold expiry', editedAt: expect.any(String) });
    expect(await notes(maya, spaceId)).toEqual([[jules.principalId, 'Mind the 15-minute hold expiry', 'open', null]]);
    expect((await call(jules, 'workspace.notes.delete', { workspaceId: spaceId, noteId: written.noteId })).status).toBe(200);
    expect(await notes(maya, spaceId)).toEqual([]);
    expect(await commentRows(spaceId)).toEqual([]);
  });

  it('refuses writing to a role without Post, to someone outside the project, and an empty note', async () => {
    const { projectId, spaceId } = await workspace();
    const quiet = await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).createProjectRole({ name: 'Quiet', description: 'Reads only', allowed: [] });
    const [outsider, sam, jules] = await Promise.all([member((await workspace()).projectId, 'engineer', 'Rina'), member(projectId, quiet.roleId, 'Sam'), member(projectId, 'viewer', 'Jules')]);
    expect((await call(sam, 'workspace.notes.add', { workspaceId: spaceId, text: 'Hi' })).text).toContain('(Quiet) can\'t post in Chatter');
    for (const [path, input] of [['workspace.notes.add', { workspaceId: spaceId, text: 'Hi' }], ['workspace.notes.list', { workspaceId: spaceId }]] as const) {
      expect((await call(outsider, path, input)).text, path).toContain('workspace-not-found');
    }
    expect((await call(jules, 'workspace.notes.add', { workspaceId: spaceId, text: '   ' })).text).toContain('Write something in the note');
    expect(await notes(sam, spaceId)).toEqual([]);
  });

  it('a holder dismisses a note: it stays under Past notes as dismissed by them, and its writer is told', async () => {
    const { projectId, spaceId } = await workspace();
    const [jules, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya')]);
    await claim(maya, spaceId);
    const written = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Try the cache first' });
    expect((await call(jules, 'workspace.notes.dismiss', { workspaceId: spaceId, noteId: written.noteId })).text).toContain('You don’t hold Slot holds: only its holders dismiss notes');
    expect(await note(maya, 'workspace.notes.dismiss', { workspaceId: spaceId, noteId: written.noteId })).toMatchObject({ state: 'dismissed', decidedBy: maya.principalId });
    expect(await notes(jules, spaceId)).toEqual([[jules.principalId, 'Try the cache first', 'dismissed', maya.principalId]]);
    // A dismissed note is no longer its writer's to edit or delete.
    expect((await call(jules, 'workspace.notes.edit', { workspaceId: spaceId, noteId: written.noteId, text: 'Again' })).text).toContain('That note is no longer open: it was dismissed');
    expect((await call(jules, 'workspace.notes.delete', { workspaceId: spaceId, noteId: written.noteId })).text).toContain('your note is no longer open');
    const Notices = z.object({ status: z.literal('ok'), value: z.array(z.object({ kind: z.string(), actor: z.string(), workspace: z.object({ name: z.string() }).optional(), excerpt: z.string().optional() })) });
    expect(Notices.parse(parse((await call(jules, 'people.notices', {})).text)).value.filter((notice) => notice.kind === 'note.dismissed'))
      .toEqual([{ kind: 'note.dismissed', actor: 'Maya', workspace: { name: 'Slot holds' }, excerpt: 'Try the cache first' }]);
  });

  it('a holder sends a note: it becomes their prompt, labelled with its writer, recorded with the note and its writer', async () => {
    const { projectId, spaceId, placement } = await workspace();
    // The workspace's runtime, standing in for the agent: it takes or refuses each prompt.
    const submitted: Array<{ requestId: string; text: string; whenBusy?: string }> = [];
    let refuse = true;
    const runtime = {
      turn: async () => null,
      submit: async (input: { requestId: string; text: string; whenBusy?: string }) => {
        if (refuse) throw new Error('The agent is not running');
        submitted.push({ requestId: input.requestId, text: input.text, whenBusy: input.whenBusy });
        return { accepted: true };
      },
    };
    await runInDurableObject(placement, (instance) => { Object.defineProperty(instance, 'getRuntime', { value: async () => runtime }); });
    const [jules, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya')]);
    await claim(maya, spaceId);
    const written = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Use the slot holds table' });
    expect((await call(jules, 'workspace.notes.send', { workspaceId: spaceId, noteId: written.noteId, requestId: 'note-send-1' })).text).toContain('only its holders send notes');
    // A refused prompt leaves the note open and records nothing.
    expect((await call(maya, 'workspace.notes.send', { workspaceId: spaceId, noteId: written.noteId, requestId: 'note-send-0' })).text).toContain('The agent is not running');
    expect(await notes(maya, spaceId)).toEqual([[jules.principalId, 'Use the slot holds table', 'open', null]]);
    refuse = false;
    expect(await note(maya, 'workspace.notes.send', { workspaceId: spaceId, noteId: written.noteId, requestId: 'note-send-1' })).toMatchObject({ state: 'sent', decidedBy: maya.principalId });
    expect((await call(maya, 'workspace.notes.send', { workspaceId: spaceId, noteId: written.noteId, requestId: 'note-send-2' })).text).toContain('That note is no longer open: it was sent');
    expect(submitted).toEqual([{ requestId: 'note-send-1', text: '(note from Jules, sent by Maya)\n\nUse the slot holds table', whenBusy: 'followUp' }]);
    await runInDurableObject(placement, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT request_id, turn_id, principal_id, via_note, note_author FROM turn_prompts').toArray()).toEqual([
        { request_id: 'note-send-1', turn_id: 'note-send-1', principal_id: maya.principalId, via_note: written.noteId, note_author: jules.principalId },
      ]);
      expect(state.storage.sql.exec('SELECT request_id, principal_id FROM turn_starters').toArray()).toEqual([{ request_id: 'note-send-1', principal_id: maya.principalId }]);
    });
    expect(await notes(jules, spaceId)).toEqual([[jules.principalId, 'Use the slot holds table', 'sent', maya.principalId]]);
  });

  it('a Lead or Owner deletes anyone\'s note, recorded with its writer and an excerpt; no row, no deletion', async () => {
    const { projectId, spaceId } = await workspace();
    const [jules, lead, owner] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'lead', 'Lena'), ownerBrowser()]);
    const first = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'First thought' });
    const second = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Second thought' });
    const append = vi.spyOn(CredentialVaultDO.prototype, 'appendAccountAudit').mockImplementation(() => { throw new Error('audit log unavailable'); });
    expect((await call(lead, 'workspace.notes.delete', { workspaceId: spaceId, noteId: first.noteId })).status).not.toBe(200);
    append.mockRestore();
    expect(await notes(jules, spaceId)).toHaveLength(2);
    expect((await call(lead, 'workspace.notes.delete', { workspaceId: spaceId, noteId: first.noteId })).status).toBe(200);
    expect((await call(owner, 'workspace.notes.delete', { workspaceId: spaceId, noteId: second.noteId })).status).toBe(200);
    expect(await notes(jules, spaceId)).toEqual([]);
    expect((await commentRows(spaceId)).toSorted()).toEqual([
      ['note.delete', lead.principalId, jules.principalId, 'First thought'],
      ['note.delete', owner.principalId, jules.principalId, 'Second thought'],
    ].toSorted());
  });

  it('keeps notes through phase moves and handle changes, and archiving closes the open ones', async () => {
    const { projectId, spaceId, authority, placement } = await workspace();
    const [jules, maya, eli] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya'), member(projectId, 'engineer', 'Eli')]);
    await claim(maya, spaceId);
    const kept = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Keep me' });
    const dismissed = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Not this one' });
    await note(maya, 'workspace.notes.dismiss', { workspaceId: spaceId, noteId: dismissed.noteId });
    expect((await call(maya, 'workspace.handle.release', { workspaceId: spaceId })).status).toBe(200);
    await claim(eli, spaceId);
    await placement.setWorkspacePhase({ projectId, workspaceId: spaceId }, 'code');
    expect(await notes(eli, spaceId)).toEqual([[jules.principalId, 'Keep me', 'open', null], [jules.principalId, 'Not this one', 'dismissed', maya.principalId]]);
    const definition = await authority.getWorkspace(spaceId);
    if (!definition) throw new Error('No workspace');
    await placement.archiveWorkspace(definition);
    expect(await notes(eli, spaceId)).toEqual([[jules.principalId, 'Keep me', 'closed', null], [jules.principalId, 'Not this one', 'dismissed', maya.principalId]]);
    expect((await call(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Too late' })).text).toContain('Archived runtime state is read-only');
    expect((await call(jules, 'workspace.notes.edit', { workspaceId: spaceId, noteId: kept.noteId, text: 'Edit' })).text).toContain('Archived runtime state is read-only');
  });

  it(`takes ${WORKSPACE_NOTES_PER_MINUTE} notes a minute from one writer and ${WORKSPACE_OPEN_NOTES_MAX} open at once`, async () => {
    const { projectId, spaceId, placement } = await workspace();
    const [jules, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya')]);
    for (let index = 0; index < WORKSPACE_NOTES_PER_MINUTE; index++) await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: `Note ${index}` });
    expect((await call(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'One more' })).text).toContain(`You left ${WORKSPACE_NOTES_PER_MINUTE} notes here in the last minute`);
    expect(await note(maya, 'workspace.notes.add', { workspaceId: spaceId, text: 'Another writer' })).toMatchObject({ state: 'open' });
    await runInDurableObject(placement, (_instance, state) => {
      for (let index = 0; index < WORKSPACE_OPEN_NOTES_MAX; index++) {
        state.storage.sql.exec("INSERT INTO workspace_notes(note_id, author, text, created_at, state) VALUES (?, 'p-earlier', 'Earlier', 1, 'open')", `note-earlier-${index}`);
      }
    });
    expect((await call(maya, 'workspace.notes.add', { workspaceId: spaceId, text: 'Over the cap' })).text).toContain(`This workspace has ${WORKSPACE_OPEN_NOTES_MAX} open notes`);
    const letter = (text: string) => call(jules, 'workspace.notes.add', { workspaceId: spaceId, text });
    expect((await letter('x'.repeat(4001))).text).toContain('Keep the note to 4000 characters');
  });
});
