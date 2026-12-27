import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability } from '@gitspace/protocol';
import { WORKSPACE_NOTES_PER_MINUTE, WORKSPACE_OPEN_NOTES_MAX } from '@gitspace/protocol/rpc-contract';
import { messageComments, noteCommentId, type CommentAnchor } from '@gitspace/protocol-runtime/comments';
import { parse, stringify } from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';
import { CredentialVaultDO } from '../src/application.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { giveBackAnsweredNote, takeAnsweredNotes } from '../src/workspace-notes.js';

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

const CONVERSATION = 'c-main';
const turn = (ordinal: number) => `pi:${CONVERSATION}:turn:${ordinal * 1024}`;
/** The workspace's runtime, standing in for the agent: its comment window (`window`, moved by a test as people send
 * messages) and the prompts it took. */
interface StubRuntime { window: string[]; sessions: Array<{ type: string; text?: string; notes?: unknown }> }

/** A project with one workspace, Slot holds, whose runtime is a stub. */
async function workspace() {
  const userId = env.ACCOUNT_ID, projectId = `project-${crypto.randomUUID()}`, spaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${userId}:${projectId}`);
  const project = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(userId).put(await authority.setProjectLifecycle(project.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [spaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Slot holds', branch: kind === 'base' ? 'main' : 'slot-holds', phase: kind === 'base' ? null : 'plan', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(userId).putWorkspaceLocation(id, projectId);
  }
  const placement = env.SPACE_AUTHORITY.getByName(`${userId}:${spaceId}`);
  const runtime: StubRuntime = { window: [turn(1)], sessions: [] };
  await runInDurableObject(placement, (instance) => { stub(instance, runtime); });
  return { projectId, spaceId, authority, placement, runtime, identity: { projectId, workspaceId: spaceId } };
}
/** Gives the object `runtime` in place of its own. */
function stub(instance: SpaceAuthorityDO, runtime: StubRuntime): void {
  Object.defineProperty(instance, 'getRuntime', {
    configurable: true,
    value: async () => ({
      turn: async () => null,
      commentTurns: async () => ({ conversationId: CONVERSATION, turns: [...runtime.window] }),
      session: async (_conversationId: string | undefined, command: { type: string; text?: string; notes?: unknown }) => {
        runtime.sessions.push(command);
        return {};
      },
    }),
  });
}

const call = async (caller: Caller, path: string, input: unknown) => {
  const response = await SELF.fetch(caller.request({ v: 1, path, input }));
  return { status: response.status, text: await response.text() };
};
const Note = z.object({
  noteId: z.string(), author: z.string(), text: z.string(), state: z.string(), decidedBy: z.string().nullable(), includedText: z.string().nullable(), editedAt: z.string().nullable(),
  turn: z.object({ conversationId: z.string(), turnId: z.string() }).nullable(), replies: z.array(z.object({ author: z.string(), text: z.string() })),
});
/** What a successful call answers. */
const ok = async <T extends z.ZodType>(caller: Caller, path: string, input: unknown, schema: T): Promise<z.infer<T>> => {
  const { text } = await call(caller, path, input);
  const parsed = z.object({ status: z.literal('ok'), value: z.unknown() }).safeParse(parse(text));
  if (!parsed.success) throw new Error(`${path}: ${text}`);
  return schema.parse(parsed.data.value);
};
const note = (caller: Caller, path: string, input: unknown) => ok(caller, path, input, Note);
/** The workspace's notes, or one turn's, as `[author, text, state, decidedBy]`, oldest first. */
const notes = async (caller: Caller, workspaceId: string, turnId?: string) =>
  (await ok(caller, 'workspace.notes.list', { workspaceId, ...(turnId === undefined ? {} : { turnId }) }, z.object({ notes: z.array(Note) }))).notes.map((row) => [row.author, row.text, row.state, row.decidedBy]);
const commentRows = async (workspaceId: string) => {
  const page = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { group: 'comment' }, scope: { kind: 'all' }, cursor: null, limit: 1_000 });
  return page.rows.filter((row) => row.workspaceId === workspaceId).map((row) => [row.action, row.actor, row.subject, row.detail.excerpt, row.detail.as ?? null]);
};
const claim = async (caller: Caller, workspaceId: string) => expect((await call(caller, 'workspace.handle.claim', { workspaceId })).status).toBe(200);
const anchorOn = (turnId: string, exact: string) => ({ document: { kind: 'turn', conversationId: CONVERSATION, turnId }, target: { kind: 'text', within: `message:${turnId}:message:1:0`, exact, prefix: '', suffix: '' }, quote: exact });

describe('workspace notes', () => {
  it('lets anyone without the handle write a note and anyone in the project reply; a holder writes none', async () => {
    const { projectId, spaceId } = await workspace();
    const quiet = await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).createProjectRole({ name: 'Quiet', description: 'Reads only', allowed: [] });
    const [jules, maya, ada, sam, outsider] = await Promise.all([
      member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya'), member(projectId, 'engineer', 'Ada'), member(projectId, quiet.roleId, 'Sam'), member((await workspace()).projectId, 'engineer', 'Rina'),
    ]);
    await claim(maya, spaceId);
    expect((await call(maya, 'workspace.notes.add', { workspaceId: spaceId, text: 'From the holder' })).text).toContain('You hold Slot holds: holders message the agent, and notes are for everyone else');
    const written = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: '  Mind the hold expiry  ' });
    expect(written).toMatchObject({ author: jules.principalId, text: 'Mind the hold expiry', state: 'open', editedAt: null, turn: { conversationId: CONVERSATION, turnId: turn(1) }, replies: [] });
    // Everyone in the project replies, the holder included; the thread shows to everyone.
    await note(ada, 'workspace.notes.reply', { workspaceId: spaceId, noteId: written.noteId, text: 'Agreed, 15 minutes' });
    const replied = await note(maya, 'workspace.notes.reply', { workspaceId: spaceId, noteId: written.noteId, text: 'Will do' });
    expect(replied.replies).toEqual([{ author: ada.principalId, text: 'Agreed, 15 minutes' }, { author: maya.principalId, text: 'Will do' }]);
    expect((await ok(jules, 'workspace.notes.list', { workspaceId: spaceId }, z.object({ notes: z.array(Note) }))).notes[0]?.replies.map((reply) => reply.text)).toEqual(['Agreed, 15 minutes', 'Will do']);
    // A role without Post neither writes nor replies; someone outside the project sees no workspace.
    expect((await call(sam, 'workspace.notes.add', { workspaceId: spaceId, text: 'Hi' })).text).toContain('(Quiet) can\'t post in Chatter');
    expect((await call(sam, 'workspace.notes.reply', { workspaceId: spaceId, noteId: written.noteId, text: 'Hi' })).text).toContain('(Quiet) can\'t post in Chatter');
    for (const [path, input] of [['workspace.notes.add', { workspaceId: spaceId, text: 'Hi' }], ['workspace.notes.list', { workspaceId: spaceId }], ['workspace.notes.reply', { workspaceId: spaceId, noteId: written.noteId, text: 'Hi' }]] as const) {
      expect((await call(outsider, path, input)).text, path).toContain('Project does not belong to this team');
    }
    expect((await call(jules, 'workspace.notes.add', { workspaceId: spaceId, text: '   ' })).text).toContain('Write something in the note');
    expect((await call(jules, 'workspace.notes.reply', { workspaceId: spaceId, noteId: written.noteId, text: ' ' })).text).toContain('Write something in the reply');
  });

  it('lets the writer edit and delete their own open note without a trace, and no one else who is not a holder or a Lead', async () => {
    const { projectId, spaceId } = await workspace();
    const [jules, theo, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'viewer', 'Theo'), member(projectId, 'designer', 'Maya')]);
    await claim(maya, spaceId);
    const written = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Mind the hold expiry' });
    expect((await call(theo, 'workspace.notes.edit', { workspaceId: spaceId, noteId: written.noteId, text: 'Mine now' })).text).toContain('Only its writer edits a note');
    expect((await call(maya, 'workspace.notes.edit', { workspaceId: spaceId, noteId: written.noteId, text: 'Mine now' })).text).toContain('Only its writer edits a note');
    expect((await call(theo, 'workspace.notes.delete', { workspaceId: spaceId, noteId: written.noteId })).text).toContain('(Viewer) can\'t delete others’ notes');
    // Neither a Viewer nor anyone else without the handle includes, dismisses or takes back a note.
    for (const path of ['workspace.notes.include', 'workspace.notes.dismiss']) {
      expect((await call(theo, path, { workspaceId: spaceId, noteId: written.noteId })).text, path).toContain('You don’t hold Slot holds: only its holders');
    }
    expect((await call(theo, 'workspace.notes.takeBack', { workspaceId: spaceId, noteId: written.noteId })).text).toContain('That note is not in your message');
    expect(await note(jules, 'workspace.notes.edit', { workspaceId: spaceId, noteId: written.noteId, text: 'Mind the 15-minute hold expiry' })).toMatchObject({ text: 'Mind the 15-minute hold expiry', editedAt: expect.any(String) });
    expect((await call(jules, 'workspace.notes.delete', { workspaceId: spaceId, noteId: written.noteId })).status).toBe(200);
    expect(await notes(theo, spaceId)).toEqual([]);
    expect(await commentRows(spaceId)).toEqual([]);
  });

  it('a holder includes, takes back, dismisses and deletes notes; dismissals and deletions are audited and the writer is told', async () => {
    const { projectId, spaceId } = await workspace();
    const [jules, maya, eli, owner] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya'), member(projectId, 'engineer', 'Eli'), ownerBrowser()]);
    await claim(maya, spaceId);
    expect((await call(owner, 'workspace.handle.assign', { workspaceId: spaceId, principalId: eli.principalId })).status).toBe(200);
    const first = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Try the cache first' });
    const second = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Rename the table' });
    expect(await ok(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: first.noteId }, z.object({ note: Note, writer: z.string() })))
      .toMatchObject({ writer: 'Jules', note: { state: 'included', decidedBy: maya.principalId, text: 'Try the cache first', includedText: null } });
    // Maya's edit of the note she included is kept with it until she sends or takes it back.
    expect((await ok(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: first.noteId, text: 'Try the KV cache first' }, z.object({ note: Note, writer: z.string() }))).note)
      .toMatchObject({ state: 'included', text: 'Try the cache first', includedText: 'Try the KV cache first' });
    expect(z.object({ status: z.literal('ok'), value: z.object({ notes: z.array(Note) }) }).parse(parse((await call(maya, 'workspace.notes.list', { workspaceId: spaceId })).text)).value.notes.find((each) => each.noteId === first.noteId))
      .toMatchObject({ includedText: 'Try the KV cache first' });
    expect((await call(eli, 'workspace.notes.include', { workspaceId: spaceId, noteId: first.noteId, text: 'Mine' })).text).toContain('Another holder included that note in their message');
    // Another holder neither includes nor dismisses a note Maya included; the writer can no longer edit or delete it.
    expect((await call(eli, 'workspace.notes.include', { workspaceId: spaceId, noteId: first.noteId })).text).toContain('Another holder included that note in their message');
    expect((await call(eli, 'workspace.notes.dismiss', { workspaceId: spaceId, noteId: first.noteId })).text).toContain('Another holder included that note in their message');
    expect((await call(jules, 'workspace.notes.edit', { workspaceId: spaceId, noteId: first.noteId, text: 'Again' })).text).toContain('That note is no longer open: it was included');
    expect(await note(maya, 'workspace.notes.takeBack', { workspaceId: spaceId, noteId: first.noteId })).toMatchObject({ state: 'open', decidedBy: null, includedText: null });
    expect(await note(eli, 'workspace.notes.dismiss', { workspaceId: spaceId, noteId: first.noteId })).toMatchObject({ state: 'dismissed', decidedBy: eli.principalId });
    expect((await call(jules, 'workspace.notes.delete', { workspaceId: spaceId, noteId: first.noteId })).text).toContain('your note is no longer open');
    expect((await call(maya, 'workspace.notes.delete', { workspaceId: spaceId, noteId: second.noteId })).status).toBe(200);
    expect(await notes(jules, spaceId)).toEqual([[jules.principalId, 'Try the cache first', 'dismissed', eli.principalId]]);
    expect((await commentRows(spaceId)).toSorted()).toEqual([
      ['note.delete', maya.principalId, jules.principalId, 'Rename the table', 'holder'],
      ['note.dismiss', eli.principalId, jules.principalId, 'Try the cache first', null],
    ].toSorted());
    const Notices = z.object({ status: z.literal('ok'), value: z.array(z.object({ kind: z.string(), actor: z.string(), workspace: z.object({ name: z.string() }).optional(), excerpt: z.string().optional(), noteId: z.string().optional() })) });
    expect(Notices.parse(parse((await call(jules, 'people.notices', {})).text)).value.filter((notice) => notice.kind === 'note.dismissed'))
      .toEqual([{ kind: 'note.dismissed', actor: 'Eli', workspace: { name: 'Slot holds' }, excerpt: 'Try the cache first' }]);
    // The notice that an agent answered a note is read before anything leaves one.
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).leaveHandleNotices({ to: [jules.principalId], actor: maya.principalId, notice: { kind: 'note.answered', workspace: { workspaceId: spaceId, name: 'Slot holds', projectId }, excerpt: 'Rename the table', noteId: second.noteId } });
    expect(Notices.parse(parse((await call(jules, 'people.notices', {})).text)).value.find((notice) => notice.kind === 'note.answered'))
      .toEqual({ kind: 'note.answered', actor: 'Maya', workspace: { name: 'Slot holds' }, excerpt: 'Rename the table', noteId: second.noteId });
  });

  it('a note left in the message of somebody who let go is the next holder\'s to include', async () => {
    const { projectId, spaceId } = await workspace();
    const [maya, lead] = await Promise.all([member(projectId, 'designer', 'Maya'), member(projectId, 'lead', 'Lena')]);
    await claim(maya, spaceId);
    const written = await note(lead, 'workspace.notes.add', { workspaceId: spaceId, text: 'Keep the sage button' });
    expect((await call(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: written.noteId, text: 'Keep the button' })).status).toBe(200);
    expect((await call(lead, 'workspace.handle.takeOver', { workspaceId: spaceId })).status).toBe(200);
    // As they wrote it, not as the holder before them changed it.
    expect((await ok(lead, 'workspace.notes.include', { workspaceId: spaceId, noteId: written.noteId }, z.object({ note: Note, writer: z.string() }))).note)
      .toMatchObject({ state: 'included', decidedBy: lead.principalId, includedText: null });
    expect((await call(maya, 'workspace.notes.takeBack', { workspaceId: spaceId, noteId: written.noteId })).text).toContain('That note is not in your message');
  });

  it('a Lead or Owner deletes anyone\'s note, recorded with its writer and an excerpt; no row, no deletion', async () => {
    const { projectId, spaceId } = await workspace();
    const [jules, lead, owner] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'lead', 'Lena'), ownerBrowser()]);
    const first = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'First thought' });
    const second = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Second thought' });
    await note(lead, 'workspace.notes.reply', { workspaceId: spaceId, noteId: first.noteId, text: 'Hm' });
    const append = vi.spyOn(CredentialVaultDO.prototype, 'appendAccountAudit').mockImplementation(() => { throw new Error('audit log unavailable'); });
    expect((await call(lead, 'workspace.notes.delete', { workspaceId: spaceId, noteId: first.noteId })).status).not.toBe(200);
    append.mockRestore();
    expect(await notes(jules, spaceId)).toHaveLength(2);
    expect((await call(lead, 'workspace.notes.delete', { workspaceId: spaceId, noteId: first.noteId })).status).toBe(200);
    expect((await call(owner, 'workspace.notes.delete', { workspaceId: spaceId, noteId: second.noteId })).status).toBe(200);
    expect(await notes(jules, spaceId)).toEqual([]);
    expect((await commentRows(spaceId)).toSorted()).toEqual([
      ['note.delete', lead.principalId, jules.principalId, 'First thought', 'lead'],
      ['note.delete', owner.principalId, jules.principalId, 'Second thought', 'lead'],
    ].toSorted());
  });

  it('keeps each note on the turn it was written on: the newest turn, or the turn its anchor is in while that is in the comment window', async () => {
    const { projectId, spaceId, runtime } = await workspace();
    const jules = await member(projectId, 'viewer', 'Jules');
    runtime.window = [turn(1), turn(2)];
    const anchored = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'On the first answer', anchor: anchorOn(turn(1), 'slot holds') });
    expect(anchored.turn).toEqual({ conversationId: CONVERSATION, turnId: turn(1) });
    expect((await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Unanchored' })).turn).toEqual({ conversationId: CONVERSATION, turnId: turn(2) });
    // A person's message moves the window on: the earlier notes stay on their turns.
    runtime.window = [turn(3)];
    await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'After the message' });
    expect((await call(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Late', anchor: anchorOn(turn(1), 'slot holds') })).text).toContain('Notes go on what the agent wrote since the last message');
    expect((await call(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Goal', anchor: { document: { kind: 'goal', revision: 1 }, target: { kind: 'entity', ref: 'requirement:r1' }, quote: 'R1' } })).text).toContain('A note goes on what the agent wrote in the chat or on a file, not on the Goal');
    expect(await notes(jules, spaceId, turn(1))).toEqual([[jules.principalId, 'On the first answer', 'open', null]]);
    expect(await notes(jules, spaceId, turn(2))).toEqual([[jules.principalId, 'Unanchored', 'open', null]]);
    expect(await notes(jules, spaceId, turn(3))).toEqual([[jules.principalId, 'After the message', 'open', null]]);
  });

  it('a holder\'s message carries their edit of each included note after "Note from <writer>", credits the writer and sends the note', async () => {
    const { projectId, spaceId, placement, runtime, identity } = await workspace();
    const [jules, ada, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'viewer', 'Ada'), member(projectId, 'designer', 'Maya')]);
    await claim(maya, spaceId);
    const quoted = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Use the slot holds table', anchor: anchorOn(turn(1), 'the bookings table') });
    const plain = await note(ada, 'workspace.notes.add', { workspaceId: spaceId, text: 'Add a test' });
    const open = await note(ada, 'workspace.notes.add', { workspaceId: spaceId, text: 'Not included' });
    for (const each of [quoted, plain]) await ok(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: each.noteId }, z.object({ note: Note, writer: z.string() }));
    const by = { principalId: maya.principalId, via: null, deviceId: maya.deviceId };
    // A note the holder did not include is refused, and nothing is sent.
    const refused = await placement.runtimeSession({ ...identity, command: { type: 'prompt', text: 'Go', notes: [{ noteId: open.noteId, text: 'Sneak' }] } }, { canApprove: false, by }).then(() => null, (error: unknown) => error);
    expect(String(refused)).toContain('A note in this message is no longer included in it');
    expect(runtime.sessions).toEqual([]);
    const response = await placement.runtimeSession({ ...identity, command: { type: 'prompt', requestId: 'with-notes', text: 'Go ahead', notes: [{ noteId: quoted.noteId, text: 'Use slot_holds, not bookings' }, { noteId: plain.noteId, text: 'Add a test' }] } }, { canApprove: false, by });
    expect(response.status).toBe(200);
    expect(runtime.sessions).toEqual([{ type: 'prompt', requestId: 'with-notes', text: 'Go ahead\n\nNote from Jules on “the bookings table”:\nUse slot_holds, not bookings\n\nNote from Ada:\nAdd a test' }]);
    expect(await notes(jules, spaceId)).toEqual([
      [jules.principalId, 'Use the slot holds table', 'sent', maya.principalId], [ada.principalId, 'Add a test', 'sent', maya.principalId], [ada.principalId, 'Not included', 'open', null],
    ]);
    await runInDurableObject(placement, (_instance, state) => {
      expect(state.storage.sql.exec('SELECT request_id, principal_id FROM turn_prompts').toArray()).toEqual([{ request_id: 'with-notes', principal_id: maya.principalId }]);
      expect(state.storage.sql.exec('SELECT request_id, note_id, author FROM turn_prompt_notes ORDER BY rowid').toArray()).toEqual([
        { request_id: 'with-notes', note_id: quoted.noteId, author: jules.principalId }, { request_id: 'with-notes', note_id: plain.noteId, author: ada.principalId },
      ]);
    });
    expect((await call(maya, 'workspace.notes.takeBack', { workspaceId: spaceId, noteId: quoted.noteId })).text).toContain('That note is not in your message');
  });

  it('a holder\'s comment is staged with their name, whatever name comes with it', async () => {
    const { projectId, spaceId, placement, runtime, identity } = await workspace();
    const maya = await member(projectId, 'designer', 'Maya');
    await claim(maya, spaceId);
    const anchor: CommentAnchor = { document: { kind: 'drive', path: 'drive://workspace/poster.jpg', hash: 'sha256:1' }, target: { kind: 'entity', ref: 'drive' }, quote: 'poster.jpg' };
    await placement.runtimeSession({ ...identity, command: { type: 'stageComment', anchor, note: 'Why?', by: 'Eli' } }, { canApprove: false, by: { principalId: maya.principalId, via: null, deviceId: maya.deviceId } });
    expect(runtime.sessions).toEqual([{ type: 'stageComment', anchor, note: 'Why?', by: 'Maya' }]);
  });

  it('takes a note on a drive file at any time, sends it on as its writer\'s comment, and finds it once when the agent has answered', async () => {
    const { projectId, spaceId, placement, runtime, identity } = await workspace();
    const [jules, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya')]);
    await claim(maya, spaceId);
    const anchor = { document: { kind: 'drive' as const, path: 'drive://workspace/poster.jpg', hash: 'sha256:1' }, target: { kind: 'area' as const, block: 'drive', area: { x: 0.5, y: 0.25, w: 0, h: 0 } }, quote: 'poster.jpg' };
    const written = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'The date is hard to read', anchor });
    expect(written.turn).toEqual({ conversationId: CONVERSATION, turnId: turn(1) });
    await ok(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: written.noteId }, z.object({ note: Note, writer: z.string() }));
    await placement.runtimeSession({ ...identity, command: { type: 'prompt', requestId: 'with-file-note', text: 'See this', notes: [{ noteId: written.noteId, text: 'The date is hard to read' }] } }, { canApprove: false, by: { principalId: maya.principalId, via: null, deviceId: maya.deviceId } });
    const id = noteCommentId(written.noteId);
    expect(messageComments(runtime.sessions[0]?.text ?? '')).toEqual([{ id, anchor, note: 'The date is hard to read', by: 'Jules' }]);
    await runInDurableObject(placement, (_instance, state) => {
      expect(takeAnsweredNotes(state.storage, new Set(['cm-000000000000']))).toEqual([]);
      const answered = [{ noteId: written.noteId, author: jules.principalId, text: 'The date is hard to read', sentBy: maya.principalId }];
      expect(takeAnsweredNotes(state.storage, new Set([id]))).toEqual(answered);
      expect(takeAnsweredNotes(state.storage, new Set([id]))).toEqual([]);
      // When its writer could not be told, the next answer finds it again.
      giveBackAnsweredNote(state.storage, written.noteId);
      expect(takeAnsweredNotes(state.storage, new Set([id]))).toEqual(answered);
    });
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
    expect((await call(jules, 'workspace.notes.reply', { workspaceId: spaceId, noteId: kept.noteId, text: 'Reply' })).text).toContain('Archived runtime state is read-only');
  });

  it('starts on an object holding notes from before turns and threads, and moves them onto the newest turn once', async () => {
    const { projectId, spaceId, placement, runtime, identity } = await workspace();
    const [jules, maya] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'designer', 'Maya')]);
    runtime.window = [turn(4), turn(5)];
    const anchor = JSON.stringify(anchorOn(turn(2), 'old quote'));
    const migrated = await runInDurableObject(placement, async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE turn_notes; DROP TABLE turn_note_replies');
      state.storage.sql.exec(`CREATE TABLE workspace_notes(note_id TEXT PRIMARY KEY, author TEXT NOT NULL, via TEXT, text TEXT NOT NULL, anchor_json TEXT, created_at INTEGER NOT NULL, edited_at INTEGER,
        state TEXT NOT NULL CHECK (state IN ('open','sent','dismissed','closed')), decided_by TEXT, decided_at INTEGER, sent_request_id TEXT)`);
      state.storage.sql.exec("INSERT INTO workspace_notes VALUES ('note-open', ?, NULL, 'Still open', ?, 1, NULL, 'open', NULL, NULL, NULL)", jules.principalId, anchor);
      state.storage.sql.exec("INSERT INTO workspace_notes VALUES ('note-sent', ?, 'Claude', 'Was sent', NULL, 2, 3, 'sent', ?, 4, 'req-old')", jules.principalId, maya.principalId);
      state.storage.sql.exec("INSERT INTO workspace_notes VALUES ('note-dismissed', ?, NULL, 'Was dismissed', NULL, 5, NULL, 'dismissed', ?, 6, NULL)", jules.principalId, maya.principalId);
      // An object of the earlier release also kept a sent note's writer on its prompt's row.
      state.storage.sql.exec('ALTER TABLE turn_prompts ADD COLUMN via_note TEXT; ALTER TABLE turn_prompts ADD COLUMN note_author TEXT');
      state.storage.sql.exec("INSERT INTO turn_prompts(request_id, turn_id, principal_id, at, via_note, note_author) VALUES ('req-old', 'req-old', ?, 3, 'note-sent', ?)", maya.principalId, jules.principalId);
      await state.storage.put('runtime.identity', identity);
      const restarted = new SpaceAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      stub(restarted, runtime);
      const listed = await restarted.workspaceNotes(identity);
      return {
        listed: listed.map((row) => [row.noteId, row.text, row.state, row.decidedBy, row.turn?.turnId ?? null, row.anchor?.quote ?? null, row.via, row.editedAt !== null]),
        legacy: state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name='workspace_notes'").toArray().length,
        credits: state.storage.sql.exec('SELECT request_id, note_id, author FROM turn_prompt_notes').toArray(),
        promptColumns: state.storage.sql.exec<{ name: string }>('PRAGMA table_info(turn_prompts)').toArray().map((column) => column.name),
      };
    });
    expect(migrated.listed).toEqual([
      ['note-open', 'Still open', 'open', null, turn(5), 'old quote', null, false],
      ['note-sent', 'Was sent', 'sent', maya.principalId, turn(5), null, 'Claude', true],
      ['note-dismissed', 'Was dismissed', 'dismissed', maya.principalId, turn(5), null, null, false],
    ]);
    expect(migrated.legacy).toBe(0);
    expect(migrated.credits).toEqual([{ request_id: 'req-old', note_id: 'note-sent', author: jules.principalId }]);
    expect(migrated.promptColumns).not.toContain('note_author');
    // The migrated notes act as notes: the open one takes a reply and a holder's include.
    await claim(maya, spaceId);
    await runInDurableObject(placement, (instance) => { stub(instance, runtime); });
    expect((await note(jules, 'workspace.notes.reply', { workspaceId: spaceId, noteId: 'note-open', text: 'Still relevant' })).replies).toHaveLength(1);
    expect((await ok(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: 'note-open' }, z.object({ note: Note, writer: z.string() }))).note.state).toBe('included');
  });

  it(`takes ${WORKSPACE_NOTES_PER_MINUTE} notes and replies a minute from one writer and ${WORKSPACE_OPEN_NOTES_MAX} open at once`, async () => {
    const { projectId, spaceId, placement } = await workspace();
    const [jules, theo] = await Promise.all([member(projectId, 'viewer', 'Jules'), member(projectId, 'viewer', 'Theo')]);
    const first = await note(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'Note 0' });
    for (let index = 1; index < WORKSPACE_NOTES_PER_MINUTE; index++) await note(jules, 'workspace.notes.reply', { workspaceId: spaceId, noteId: first.noteId, text: `Reply ${index}` });
    expect((await call(jules, 'workspace.notes.add', { workspaceId: spaceId, text: 'One more' })).text).toContain(`You wrote ${WORKSPACE_NOTES_PER_MINUTE} notes and replies here in the last minute`);
    expect(await note(theo, 'workspace.notes.add', { workspaceId: spaceId, text: 'Another writer' })).toMatchObject({ state: 'open' });
    await runInDurableObject(placement, (_instance, state) => {
      for (let index = 0; index < WORKSPACE_OPEN_NOTES_MAX; index++) {
        state.storage.sql.exec("INSERT INTO turn_notes(note_id, author, text, created_at, state) VALUES (?, 'p-earlier', 'Earlier', 1, 'open')", `note-earlier-${index}`);
      }
    });
    expect((await call(theo, 'workspace.notes.add', { workspaceId: spaceId, text: 'Over the cap' })).text).toContain(`This workspace has ${WORKSPACE_OPEN_NOTES_MAX} open notes`);
    expect((await call(theo, 'workspace.notes.reply', { workspaceId: spaceId, noteId: first.noteId, text: 'x'.repeat(4001) })).text).toContain('Keep the reply to 4000 characters');
  });
});

describe('a person’s own profile', () => {
  const Profile = z.object({ displayName: z.string(), handle: z.string().nullable() });
  const Settings = z.object({ revision: z.number(), onboardingComplete: z.boolean(), profile: Profile, git: z.object({ authorName: z.string(), authorEmail: z.string() }), defaults: z.unknown() });
  const State = z.object({ user: Settings, owner: Profile, accountId: z.string(), principalId: z.string() });
  const People = z.array(z.object({ principalId: z.string(), displayName: z.string().nullable(), email: z.string().nullable() }));
  const Audit = z.object({ entries: z.array(z.object({ action: z.string(), subject: z.string().nullable(), text: z.string() })) });

  it('lets a Member name themself in their own settings, which people, note writers, messages and the audit log then show, and keeps the account handle and the Owner’s profile the Owner’s', async () => {
    const { projectId, spaceId, placement, runtime, identity } = await workspace();
    const owner = await ownerBrowser();
    const ownerSettings = env.USER_SETTINGS.getByName(env.ACCOUNT_ID);
    const before = await ownerSettings.get('fixture');
    expect((await ownerSettings.update('fixture', { expectedRevision: before.revision, onboardingComplete: true, profile: { ...before.profile, displayName: 'RC Tester' }, git: before.git, defaults: before.defaults })).status).toBe('ok');
    const ownerProfile = { displayName: 'RC Tester', handle: env.TENANT_ID };
    // Mina joined by invitation: the people directory has her email and no name yet.
    const [mina, maya] = await Promise.all([member(projectId, 'viewer', 'unnamed'), member(projectId, 'designer', 'Maya')]);
    await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => {
      state.storage.sql.exec('UPDATE principals SET display_name = NULL, email = ? WHERE principal_id = ?', 'mina@riverbend-bakery.example', mina.principalId);
    });
    const minaPerson = async () => (await ok(owner, 'people.list', {}, People)).find((person) => person.principalId === mina.principalId);

    // Her settings are her own, empty, beside the Owner's profile with the account handle; the Owner's are unchanged.
    expect(await ok(mina, 'settings.state', {}, State)).toMatchObject({ user: { profile: { displayName: '', handle: null } }, owner: ownerProfile, accountId: env.ACCOUNT_ID, principalId: mina.principalId });
    expect(await ok(owner, 'settings.state', {}, State)).toMatchObject({ user: { profile: ownerProfile }, owner: ownerProfile, principalId: env.ACCOUNT_ID });
    const written = await note(mina, 'workspace.notes.add', { workspaceId: spaceId, text: 'Mind the hold expiry' });
    await claim(maya, spaceId);
    const Included = z.object({ note: Note, writer: z.string() });
    expect(await ok(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: written.noteId }, Included)).toMatchObject({ writer: 'mina@riverbend-bakery.example' });

    // The account handle is not hers to set: not through her settings, nor by reserving it, which an Admin's role allows
    // and the handle refuses.
    const own = (await ok(mina, 'settings.state', {}, State)).user;
    expect((await call(mina, 'settings.update', { expectedRevision: own.revision, onboardingComplete: true, profile: { displayName: 'Mina Park', handle: env.TENANT_ID }, git: own.git, defaults: own.defaults })).text).toContain('Handle changes require settings.reserveHandle');
    expect(await call(mina, 'settings.reserveHandle', { expectedRevision: own.revision, handle: env.TENANT_ID })).toMatchObject({ status: 403, text: expect.stringContaining('ACCOUNT_ROLE_FORBIDDEN') });
    const admin = await ownerBrowser();
    await actAs(admin.deviceId, `p-admin-${crypto.randomUUID()}`, 'admin');
    const adminOwn = (await ok(admin, 'settings.state', {}, State)).user;
    expect((await call(admin, 'settings.reserveHandle', { expectedRevision: adminOwn.revision, handle: env.TENANT_ID })).text).toContain('The team handle is the team’s: only its Owner sets it');
    expect((await ok(admin, 'settings.state', {}, State)).user.profile.handle).toBeNull();

    // She names herself: her settings, the people directory, the note's writer, the message that carries it and the
    // audit log name her; the Owner's profile stays theirs.
    expect(await ok(mina, 'settings.update', { expectedRevision: own.revision, onboardingComplete: true, profile: { displayName: 'Mina Park', handle: null }, git: own.git, defaults: own.defaults }, Settings)).toMatchObject({ profile: { displayName: 'Mina Park', handle: null } });
    expect(await ok(mina, 'settings.state', {}, State)).toMatchObject({ user: { profile: { displayName: 'Mina Park', handle: null } }, owner: ownerProfile });
    expect((await ownerSettings.get('fixture')).profile).toEqual(ownerProfile);
    expect(await minaPerson()).toMatchObject({ displayName: 'Mina Park', email: 'mina@riverbend-bakery.example' });
    expect(await ok(maya, 'workspace.notes.include', { workspaceId: spaceId, noteId: written.noteId }, Included)).toMatchObject({ writer: 'Mina Park' });
    await placement.runtimeSession({ ...identity, command: { type: 'prompt', requestId: 'named', text: 'Go', notes: [{ noteId: written.noteId, text: 'Mind the hold expiry' }] } }, { canApprove: false, by: { principalId: maya.principalId, via: null, deviceId: maya.deviceId } });
    expect(runtime.sessions).toEqual([{ type: 'prompt', requestId: 'named', text: 'Go\n\nNote from Mina Park:\nMind the hold expiry' }]);
    // The audit log names her as the writer of a note a holder dismissed.
    const dismissed = await note(mina, 'workspace.notes.add', { workspaceId: spaceId, text: 'Not this one' });
    await note(maya, 'workspace.notes.dismiss', { workspaceId: spaceId, noteId: dismissed.noteId });
    const rows = (await ok(owner, 'audit.list', { filter: { group: 'comment' } }, Audit)).entries.filter((row) => row.subject === mina.principalId);
    expect(rows.map((row) => [row.action, row.text])).toEqual([['note.dismiss', expect.stringContaining('Dismissed Mina Park’s note in')]]);
  });
});
