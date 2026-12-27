// An answer runs as whoever gave it while they hold the workspace, by every way in: the turn it starts has their rights,
// their GitHub and their secrets, and the audit log names them. Somebody without the handle decides that one thing: the
// turn is that of the person whose turn asked, while they hold it, else nobody's. Maya is an Engineer whose turns get the
// project's secret, Theo a Designer whose turns do not; both hold the workspace. Mina, a Lead, does not.
import { env, runInDurableObject } from 'cloudflare:test';
import { createAssistantMessageEventStream, createModels, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { questionState, RuntimeGitCheckpointSchema, RuntimeIdentitySchema, type RuntimeBrowserCapture, type RuntimeSecureInputQuestion } from '@gitspace/protocol-runtime';
import type { CommentAnchor } from '@gitspace/protocol-runtime/comments';
import type { RuntimeSessionCommand } from '@gitspace/protocol-runtime/session-controls';
import { shellDelivery } from '@gitspace/protocol/secret-rules';
import { postQuestion, postScriptApproval, QuestionsDoc, StagedCommentsDoc } from '@gitspace/runtime-core';
import { createWorkspaceRuntime, type WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { afterEach, expect, test, vi } from 'vitest';
import type { z } from 'zod';
import { actingFor } from '../src/acting-person.js';
import { CredentialVaultDO } from '../src/application.js';
import { secretUser } from '../src/secret-delivery.js';
import { autofillSecret } from '../src/secure-input.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { connectionUser, recordPrompt, turnCommitCredits, type TurnActor } from '../src/turn-starters.js';
import { commandShells, offTold, othersWords } from '../src/turn-words.js';
import { workspaceAdmissions } from './admissions.js';
import { writeWorkspaceComment } from '../src/browser-comments.js';
import { workspaceDrive } from '../src/workspace-drive.js';
import { actAs } from './principals.js';

afterEach(() => { vi.restoreAllMocks(); });

const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
/** A reply that asks "Merge anyway?" on a required card. */
const ASK = `\`\`\`gitspace-ui\n${JSON.stringify({ root: 'merge', state: { answer: '', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] }, elements: { merge: { type: 'AskCard', id: 'merge', ask: { required: true, prompt: 'Merge anyway?' }, props: { questionId: 'merge', question: 'Merge anyway?', prompt: 'Merge anyway?', options: { $state: '/options' }, value: { $bindState: '/answer' }, answered: { $state: '/answered' } }, children: [] } } })}\n\`\`\``;

/** Whom a model request ran as: the person and the client they used, whose GitHub its commands use, and what it got when
 * it asked for the project's secret. */
interface Ran { principalId: string; via: string | null; github: string | null; secret: string }

/** Riverbend Bakery's workspace "Oven timers" with its real object, admissions and turn records and a scripted model that
 * answers each request once its rights are read, in a project of its own. Maya and Theo hold it, Mina does not. */
async function bakery() {
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(19)) });
  const projectId = `bakery-${crypto.randomUUID()}`, workspaceId = `${projectId}-ovens`, other = `${projectId}-menu`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`), index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID), secrets = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
  const project = await authority.bootstrap({ id: projectId, name: `Riverbend Bakery ${projectId.slice(7, 15)}`, repositoryReference: null, baseBranch: 'main', createdBy: 'test' });
  await index.put(await authority.setProjectLifecycle(project.revision, 'active'));
  for (const [id, name, branch] of [[workspaceId, 'Oven timers', 'oven-timers'], [other, 'Menu', 'menu']] as const) {
    await authority.putWorkspace({ id, projectId, kind: 'worktree', name, branch, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await index.putWorkspaceLocation(id, projectId);
  }
  const person = async (name: string, roleId: string): Promise<TurnActor> => {
    const principalId = `p-${name}-${crypto.randomUUID()}`, deviceId = `device-${principalId}`;
    await actAs(deviceId, principalId, 'member');
    await index.putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    return { principalId, via: null, deviceId };
  };
  const maya = await person('maya', 'engineer'), theo = await person('theo', 'designer'), mina = await person('mina', 'lead');
  // Each call has its own stub: a test calls them from inside the workspace's object too.
  const claimed = { hold: async (who: TurnActor) => { await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).assignHandle({ workspaceId, principalId: who.principalId, by: env.ACCOUNT_ID }); },
    letGo: async (who: TurnActor) => { await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).releaseHandle({ workspaceId, principalId: who.principalId }); } };
  await claimed.hold(maya);
  await claimed.hold(theo);
  await secrets.bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(72)) });
  await secrets.put({ projectId, name: 'OVEN_PASSWORD', value: 'warm-bread', updatedBy: env.ACCOUNT_ID });
  await secrets.setRule({ target: { scope: 'project', projectId, name: 'OVEN_PASSWORD' }, roleIds: (await index.projectRoles()).map(role => role.roleId), updatedBy: env.ACCOUNT_ID,
    rule: { accountRoles: [], projectRoles: [{ projectId, roles: ['engineer'] }], whileHolding: false, delivery: { kind: 'autofill', origins: ['ovens.example'] }, shellForbidden: false } });
  return { identity: RuntimeIdentitySchema.parse({ projectId, workspaceId }), other, maya, theo, mina, index, secrets, ...claimed };
}

type Identity = z.infer<typeof RuntimeIdentitySchema>;
/** The workspace's runtime with its scripted model. `ran`: what each request ran as, with the text of its newest message;
 * `script`: the replies to come ("Done." without one), each held until its `gate`; `nextRequest`: the next request. */
interface Opened {
  runtime: WorkspaceRuntime; conversationId: string; ran: (Ran & { heard: string })[]; script: { text: string; gate?: Promise<void> }[];
  idle(): Promise<void>;
  session(by: TurnActor | undefined, command: RuntimeSessionCommand): Promise<Response>;
  /** `by`'s turn that ends with a card; its question's id. */
  askedIn(by: TurnActor): Promise<string>;
  /** What request `count` ran as, once the conversation is idle after it. */
  after(count: number): Promise<Ran & { heard: string }>;
  nextRequest(): Promise<void>;
  close(): Promise<void>;
}
async function opened(instance: SpaceAuthorityDO, ctx: DurableObjectState, identity: Identity): Promise<Opened> {
  const { inference } = await workspaceAdmissions(ctx, identity);
  const ran: Opened['ran'] = [];
  const script: Opened['script'] = [];
  let asked = Promise.withResolvers<void>();
  // A held reply goes when the workspace closes, so a failed test ends at once.
  const closing = Promise.withResolvers<void>();
  const readRights = async (): Promise<Ran> => {
    const actor = await actingFor(ctx.storage, conversationId);
    const secret = await autofillSecret(env, { actor, ...identity, name: 'OVEN_PASSWORD', origin: 'https://ovens.example' }).then(found => found.value, () => 'refused');
    return { principalId: actor.principalId, via: actor.via, github: (await turnCommitCredits(env, ctx.storage, actor)).principal?.principalId ?? null, secret };
  };
  const stream = (_model: unknown, context: Context) => {
    const user = context.messages.findLast(message => message.role === 'user');
    const heard = typeof user?.content === 'string' ? user.content : (user?.content ?? []).flatMap(part => part.type === 'text' ? [part.text] : []).join('');
    const next = script.shift() ?? { text: 'Done.' };
    const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: next.text }], api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: 'stop', timestamp: Date.now(), usage };
    const events = createAssistantMessageEventStream();
    void (async () => {
      ran.push({ ...await readRights(), heard });
      const done = asked; asked = Promise.withResolvers(); done.resolve();
      await Promise.race([next.gate, closing.promise]);
      events.push({ type: 'done', reason: 'stop', message }); events.end(message);
    })();
    return events;
  };
  const models = createModels();
  models.setProvider({ id: 'fixture', name: 'Fixture', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture' } }) } }, getModels: () => [{ id: 'fixture', name: 'Fixture', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 200000, maxTokens: 1024 }], stream, streamSimple: stream });
  const failures: unknown[] = [];
  const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/checkpoints', headCommit: 'a'.repeat(40), branch: 'main', indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'c'.repeat(40), indexTree: 'd'.repeat(40), worktreeTree: 'e'.repeat(40) });
  const runtime = await createWorkspaceRuntime({
    storage: ctx.storage, identity, models, model: { provider: 'fixture', modelId: 'fixture' },
    tools: { images: { store: async image => image, load: async image => image }, invoke: unsupported, prepareBrowser: unsupported, takeoverTab: unsupported, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {} },
    operations: { execute: unsupported, reconcile: async () => null, cancel: unsupported, jobScope: () => identity, controlJob: unsupported, observeProcess: unsupported, stopProcess: unsupported, wakeAt: async () => {} },
    code: { readFile: async () => null, listSnapshotPaths: async () => [], changedSnapshotPaths: unsupported, mergeSnapshot: unsupported, writeSnapshot: unsupported, reader: () => ({ readTree: async () => [], readBlob: async () => null, close: async () => {} }) },
    initialCheckpoint: async () => checkpoint, lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {}, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    async admitInference(input) { const { spokenBy } = await inference.admitInference(input); return { provider: 'fixture', modelId: 'fixture', ...(spokenBy === undefined ? {} : { spokenBy }) }; },
    bindInferenceConversation: inference.bindInferenceConversation, refuseRequest: () => {}, words: othersWords(env, ctx.storage, identity),
    session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported },
    attachments: { seal: async value => value, open: async value => value, dispatch: unsupported },
    onReport: error => { failures.push(error); }, waitUntil: promise => { ctx.waitUntil(promise); }, schedule: async () => {},
  });
  const root = await runtime.harness.root(BACKGROUND_CONTEXT), conversationId = String(root.id);
  await ctx.storage.put('runtime.identity', identity);
  Reflect.set(instance, 'runtime', Promise.resolve(runtime));
  const idle = async () => {
    await root.waitForIdle(withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT));
    if (failures.length) throw new AggregateError(failures, 'The runtime reported failures');
  };
  const session = (by: TurnActor | undefined, command: RuntimeSessionCommand) => instance.runtimeSession({ ...identity, command }, { canApprove: true, ...(by ? { by } : {}) });
  /** The one open question, once it is posted. */
  const question = async () => {
    const found = await vi.waitFor(async () => {
      const open = (await runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.find(item => questionState(item) === 'open');
      if (!open) throw new Error('No question is open');
      return open;
    }, { timeout: 10_000 });
    return found.id;
  };
  /** `by`'s turn that ends with a card. */
  const askedIn = async (by: TurnActor) => {
    script.push({ text: ASK });
    await session(by, { type: 'prompt', text: 'Merge the timers.', requestId: `ask-${crypto.randomUUID()}` });
    await idle();
    return question();
  };
  /** Waits for the turn an answer starts, then answers what it ran as. */
  const after = async (count: number) => {
    await vi.waitFor(() => { expect(ran.length).toBeGreaterThanOrEqual(count); }, { timeout: 10_000 });
    await idle();
    const last = ran[count - 1];
    if (!last) throw new Error('No turn ran');
    return last;
  };
  return { runtime, conversationId, ran, script, idle, session, askedIn, after, nextRequest: () => asked.promise, close: async () => { closing.resolve(); await runtime.harness.close(BACKGROUND_CONTEXT); } };
}
/** Runs `use` in the workspace's own object. */
async function inWorkspace(place: { identity: Identity }, use: (f: Opened, instance: SpaceAuthorityDO, ctx: DurableObjectState) => Promise<void>): Promise<void> {
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.identity.workspaceId}`), async (instance: SpaceAuthorityDO, ctx) => {
    const f = await opened(instance, ctx, place.identity);
    try { await use(f, instance, ctx); } finally { await f.close(); }
  });
}

test('what Maya unlocked is in her turns while every word there is hers: agents, automations and comments wait for them to end, and whoever else speaks switches it off until her next message', async () => {
  const place = await bakery(), { identity, maya, theo, mina, index, secrets, hold, letGo } = place, { projectId } = identity;
  await secrets.put({ projectId, name: 'DEPLOY_TOKEN', value: 'fresh-rolls', updatedBy: env.ACCOUNT_ID });
  await secrets.setRule({ target: { scope: 'project', projectId, name: 'DEPLOY_TOKEN' }, roleIds: (await index.projectRoles()).map(role => role.roleId), updatedBy: env.ACCOUNT_ID,
    rule: { accountRoles: [], projectRoles: [{ projectId, roles: ['engineer'] }], whileHolding: true, delivery: shellDelivery(720), shellForbidden: false } });
  const user = await secretUser(env, env.ACCOUNT_ID, { principalId: maya.principalId, ...identity });
  const [unlock] = await secrets.unlock({ ...identity, names: ['DEPLOY_TOKEN'], minutes: 720, confirmedWith: 'passkey', user: { ...user, actor: { ...user.actor, device: 'browser' } } });
  if (!unlock) throw new Error('Nothing was unlocked');
  const off = (who: string) => ({ ids: [], off: `[${who}, so ${maya.principalId}’s DEPLOY_TOKEN is off until ${maya.principalId}’s next message.]` }), here = { ids: [unlock.id], off: null };
  await inWorkspace(place, async (f, instance, ctx) => {
    /** What a command of the newest request gets of what Maya unlocked. */
    const command = async () => commandShells(env, ctx.storage, identity, await actingFor(ctx.storage, f.conversationId), 'team-mac');
    /** Maya's turn, running until its `end` is called; `said` tells what a line of the transcript holds. */
    const turn = async (text = 'Deploy the timers.') => {
      const held = Promise.withResolvers<void>(), running = f.nextRequest();
      f.script.push({ text: 'Looking.', gate: held.promise });
      await f.session(maya, { type: 'prompt', text });
      await running;
      return held.resolve;
    };
    const automation = (text: string) => instance.runtimeAutomationSubmit({ ...identity, requestId: `automation:${crypto.randomUUID()}`, text });
    /** Ends the turn; the text and person of each request after it, and what its commands got. */
    const rest = async (end: () => void, count: number) => {
      const before = f.ran.length, seen: unknown[] = [];
      for (let request = 1; request <= count; request++) {
        const held = Promise.withResolvers<void>(), next = f.nextRequest();
        f.script.push({ text: 'Done.', gate: held.promise });
        end();
        await next;
        seen.push([f.ran[before + request - 1]?.heard, f.ran[before + request - 1]?.principalId, await command()]);
        end = held.resolve;
      }
      end();
      await f.idle();
      expect(f.ran).toHaveLength(before + count);
      return seen;
    };
    // Her own message, steered in, is hers.
    let end = await turn();
    expect(await command()).toEqual(here);
    await f.session(maya, { type: 'prompt', text: 'Staging first.', streamingBehavior: 'steer' });
    expect(await rest(end, 1)).toEqual([['Staging first.', maya.principalId, here]]);
    // Theo holds the workspace too and steers.
    end = await turn();
    await f.session(theo, { type: 'prompt', text: 'Mind the crust.', streamingBehavior: 'steer' });
    expect(await command()).toEqual(here);
    expect(await rest(end, 1)).toEqual([['Mind the crust.', maya.principalId, off(`${theo.principalId} wrote`)]]);
    // Her next message has it again. An automation's message and another agent's wait for that turn to end, and so do a
    // comment and a line that starts no turn.
    end = await turn();
    expect(await command()).toEqual(here);
    await automation('A review asks for changes.');
    await instance.runtimeStartFromProject(identity, { name: 'Oven timers', from: projectId, requestId: `start:${crypto.randomUUID()}`, text: 'Instruction from the project agent', whenBusy: 'steer', onDone: 'quiet', actor: maya });
    await expect(f.session(maya, { type: 'promoteQueuedMessage', index: 0 })).rejects.toThrow('An automation or another agent wrote this message');
    await f.runtime.browserEvent({ kind: 'page-comment', requestId: 'page-comment:1', sender: { id: 'thread', name: 'Sam (guest)' }, text: 'Sam commented: make it blue', payload: null });
    await instance.runtimeAutomationNotice({ ...identity, requestId: 'automation:line', text: 'A comment on the pull request.' });
    const lines = async () => (await (await f.runtime.transcript(f.conversationId)).text()).includes('A comment on the pull request.');
    expect([await command(), await lines()]).toEqual([here, false]);
    expect(await rest(end, 3)).toEqual([
      ['A review asks for changes.', 'system', { ids: [], off: null }],
      ['Instruction from the project agent', maya.principalId, off('An automation or another agent wrote')],
      [expect.stringContaining('make it blue'), maya.principalId, off('An automation or another agent wrote')],
    ]);
    expect(await lines()).toBe(true);
    // Alone, the comment starts a turn that goes on as hers, without it.
    await (await turn())();
    await f.idle();
    const commented = f.nextRequest();
    await f.runtime.browserEvent({ kind: 'page-comment', requestId: 'page-comment:2', sender: { id: 'thread', name: 'Sam (guest)' }, text: 'Sam commented: make it green', payload: null });
    await commented;
    expect(await command()).toEqual(off('Sam (guest) commented'));
    await f.idle();
    // Mina, who doesn't hold the workspace, answers the card: the turn goes on as Maya's, and says so once.
    const id = await f.askedIn(maya), answered = f.nextRequest();
    await instance.runtimeAnswer({ ...identity, questionId: id, answer: yes(id) }, { principalId: mina.principalId, via: null, deviceId: mina.deviceId ?? '', kind: 'browser', canApprove: true, lifecycleControl: false, automationsRefusal: null });
    await answered;
    expect(await command()).toEqual(off(`${mina.principalId} answered`));
    offTold(ctx.storage, (await actingFor(ctx.storage, f.conversationId)).turnId ?? '');
    expect(await command()).toEqual({ ids: [], off: null });
    await f.idle();
    // A saved capture. Asked for from her own Chrome while her turn runs, a replay is her word; from Theo's, or from a
    // team Chrome, it waits for a turn of its own.
    const drive = workspaceDrive(env, identity), captured = async () => {
      const captureId = crypto.randomUUID();
      const capture: RuntimeBrowserCapture = { version: 2, captureId, name: 'Order a cake', by: 'you', source: 'relay', browser: 'Counter', page: { url: 'https://storefront.example/cakes', title: 'Cakes' }, target: null, startedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:00:14.000Z', state: 'saved', reason: null, tracks: { steps: { path: 'steps.json', count: 1 } } };
      await drive.write(`browser/captures/${captureId}/capture.json`, 'application/json', new TextEncoder().encode(JSON.stringify(capture)));
      return captureId;
    };
    const replay = (captureId: string, owner?: string | null) => instance.captureReplayAsked(identity, { captureId, pairingId: 'counter', browser: 'Counter', ...(owner === undefined ? {} : { owner }) });
    const comment = (captureId: string, by: { principalId?: string; name: string; guest: boolean }) => writeWorkspaceComment(ctx.storage, { op: 'comment', source: { kind: 'capture', captureId, atMs: 0 }, page: { url: 'https://storefront.example/cakes', title: 'Cakes' }, anchor: { role: 'heading', name: 'Cakes', selector: 'h1', box: { x: 0, y: 0, w: 0.5, h: 0.1 } }, text: 'Make it bigger' }, { kind: 'person', ...by });
    const plain = await captured();
    end = await turn();
    await replay(plain, maya.principalId);
    expect(await rest(end, 1)).toEqual([[expect.stringContaining('Order a cake'), maya.principalId, here]]);
    for (const [owner, name] of [[theo.principalId, theo.principalId], [null, 'Somebody at Chrome "Counter"'], [undefined, 'Somebody at Chrome "Counter"']] as const) {
      end = await turn();
      await replay(plain, owner);
      expect(await command()).toEqual(here);
      expect(await rest(end, 1)).toEqual([[expect.stringContaining('Order a cake'), maya.principalId, off(`${name} asked for a replay`)]]);
    }
    // What she commented on it is hers; what others did is theirs, though she asks, or names it in her message.
    await comment(plain, { principalId: maya.principalId, name: 'Maya', guest: false });
    end = await turn();
    await replay(plain, maya.principalId);
    expect(await rest(end, 1)).toEqual([[expect.stringContaining('Order a cake'), maya.principalId, here]]);
    end = await turn(`Do capture://${plain} again.`);
    expect(await command()).toEqual(here);
    end();
    await f.idle();
    const discussed = await captured();
    await comment(discussed, { name: 'Sam', guest: true });
    end = await turn();
    await replay(discussed, maya.principalId);
    expect(await rest(end, 1)).toEqual([[expect.stringContaining('Order a cake'), maya.principalId, off('Sam (guest) commented')]]);
    end = await turn(`Do capture://${discussed} again.`);
    expect(await command()).toEqual(off('Sam (guest) commented'));
    end();
    await f.idle();
    end = await turn();
    expect(await command()).toEqual(here);
    end();
    await f.idle();
    // What stood in her message box when she sent it is hers: a note of Mina's on a line of the repository, and a comment
    // Theo put there.
    const line = (start: number): CommentAnchor => ({ document: { kind: 'repo', path: 'src/oven.ts', commit: 'c'.repeat(40) }, target: { kind: 'lines', exhibit: 'repo', side: 'head', start, end: start, blobId: 'd'.repeat(40), text: { above: null, lines: 'bake(rye);', below: null } }, quote: 'bake(rye);' });
    const note = await instance.workspaceNoteAdd(identity, { author: mina.principalId, via: null, text: 'Rye needs longer', anchor: line(8) });
    await instance.workspaceNoteInclude(identity, { noteId: note.noteId, by: maya.principalId, holders: [], include: true });
    await f.session(theo, { type: 'stageComment', anchor: line(9), note: 'And cooler' });
    const [theirs] = (await f.runtime.harness.snapshot(StagedCommentsDoc, BACKGROUND_CONTEXT))?.items ?? [];
    if (!theirs) throw new Error('Nothing is staged');
    const sending = f.nextRequest(), held = Promise.withResolvers<void>();
    f.script.push({ text: 'Looking.', gate: held.promise });
    await f.session(maya, { type: 'prompt', text: 'Do these.', notes: [{ noteId: note.noteId, text: 'Rye needs longer' }], comments: [{ id: theirs.id, note: theirs.note }] });
    await sending;
    expect(f.ran.at(-1)?.heard).toContain('Rye needs longer');
    expect(f.ran.at(-1)?.heard).toContain('And cooler');
    expect(await command()).toEqual(here);
    held.resolve();
    await f.idle();
    // She lets go while her turn runs, and takes it back.
    end = await turn();
    await letGo(maya);
    expect(await command()).toEqual({ ids: [], off: null });
    await hold(maya);
    expect(await command()).toEqual(here);
    end();
    await f.idle();
    // Once it is ended, an automation steers her turn as it always did.
    expect(await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).dropShell({ projectId, principalId: maya.principalId, id: unlock.id })).not.toBeNull();
    end = await turn();
    await automation('A check failed.');
    expect(await rest(end, 1)).toEqual([['A check failed.', maya.principalId, { ids: [], off: null }]]);
  });
}, 60_000);
const asMaya = (maya: TurnActor, via: string | null = null) => ({ principalId: maya.principalId, via, github: maya.principalId, secret: 'warm-bread' });
const asTheo = (theo: TurnActor, via: string | null = null) => ({ principalId: theo.principalId, via, github: theo.principalId, secret: 'refused' });
const asNobody = { principalId: 'system', via: null, github: null, secret: 'refused' };
const yes = (id: string) => [{ id, selectedOptions: ['Yes'], customInput: null }];

test('an answer by an MCP client, from a browser or as a dismissal runs as whoever gave it, either way round, and the audit log names them', async () => {
  const place = await bakery(), { identity, maya, theo } = place;
  const audited = vi.spyOn(CredentialVaultDO.prototype, 'appendAccountAudit');
  await inWorkspace(place, async (f, instance) => {
    const answer = async (by: TurnActor, id: string) => { await instance.runtimeAnswer({ ...identity, questionId: id, answer: yes(id) }, { principalId: by.principalId, via: by.via, deviceId: by.deviceId ?? '', kind: 'client', canApprove: false, lifecycleControl: false, automationsRefusal: null }); };
    await answer({ ...theo, via: 'Theo’s Codex' }, await f.askedIn(maya));
    expect(f.ran[0]).toMatchObject(asMaya(maya));
    expect(await f.after(2)).toMatchObject(asTheo(theo, 'Theo’s Codex'));
    await answer({ ...maya, via: 'Maya’s Codex' }, await f.askedIn(theo));
    expect(f.ran[2]).toMatchObject(asTheo(theo));
    expect(await f.after(4)).toMatchObject(asMaya(maya, 'Maya’s Codex'));
    // The same through the session: an MCP client's answer, a browser's, and a dismissal.
    let id = await f.askedIn(maya);
    await f.session({ ...theo, via: 'Theo’s Codex' }, { type: 'answerAsk', id, answers: yes(id), answeredBy: 'mcp-client' });
    expect(await f.after(6)).toMatchObject(asTheo(theo, 'Theo’s Codex'));
    id = await f.askedIn(theo);
    await f.session(maya, { type: 'answerAsk', id, answers: yes(id) });
    expect(await f.after(8)).toMatchObject(asMaya(maya));
    await f.session(theo, { type: 'dismissQuestion', id: await f.askedIn(maya) });
    expect(await f.after(10)).toMatchObject(asTheo(theo));
    // Answers staged into a message go with it, as before: as its sender.
    id = await f.askedIn(theo);
    await f.session(maya, { type: 'stageAnswer', questionId: id, answer: yes(id) });
    await f.session(maya, { type: 'prompt', text: 'Go on.', answers: [{ questionId: id, answer: yes(id) }] });
    expect(await f.after(12)).toMatchObject(asMaya(maya));
  });
  await vi.waitFor(() => expect(audited.mock.calls.map(([change]) => change).filter(change => change.action === 'prompt.answer').map(change => [change.actor, change.via, change.viaDevice, change.workspaceId, change.detail.workspace])).toEqual([
    [theo.principalId, 'Theo’s Codex', theo.deviceId, identity.workspaceId, 'Oven timers'], [maya.principalId, 'Maya’s Codex', maya.deviceId, identity.workspaceId, 'Oven timers'],
    [theo.principalId, 'Theo’s Codex', theo.deviceId, identity.workspaceId, 'Oven timers'], [maya.principalId, null, maya.deviceId, identity.workspaceId, 'Oven timers'], [theo.principalId, null, theo.deviceId, identity.workspaceId, 'Oven timers'],
  ]));
}, 60_000);

test('a machine\'s answer runs as nobody, and a bot\'s as the bot, whose agent hears that no person said it', async () => {
  const place = await bakery(), { identity, maya, index, hold } = place;
  const bot: TurnActor = { principalId: `p-bot-${crypto.randomUUID()}`, via: 'Release bot', deviceId: 'device-bot' };
  await actAs('device-bot', bot.principalId, 'member');
  await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET kind='bot' WHERE principal_id=?", bot.principalId); });
  await index.putProjectMember({ projectId: identity.projectId, principalId: bot.principalId, roleId: 'designer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await hold(bot);
  await inWorkspace(place, async (f, instance) => {
    let id = await f.askedIn(maya);
    await f.runtime.harness.commit(tx => postQuestion(tx, { id: 'other', conversationId: f.conversationId, kind: 'ask', prompt: 'Which oven?', choices: ['Left', 'Right'] }), BACKGROUND_CONTEXT);
    await instance.runtimeAnswer({ ...identity, questionId: id, answer: yes(id) }, { principalId: 'machine-1', via: null, deviceId: 'machine-1', kind: 'machine', canApprove: false, lifecycleControl: false, automationsRefusal: null });
    expect(await f.after(2)).toMatchObject(asNobody);
    // It replies to nothing else that was asked.
    expect((await f.runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.filter(item => questionState(item) === 'open').map(item => item.id)).toEqual(['other']);
    await f.session(maya, { type: 'dismissQuestion', id: 'other' });
    await f.after(3);
    id = await f.askedIn(maya);
    await f.session(bot, { type: 'answerAsk', id, answers: yes(id), answeredBy: 'mcp-client' });
    const ran = await f.after(5);
    expect(ran).toMatchObject({ principalId: bot.principalId, via: 'Release bot', github: bot.principalId, secret: 'refused' });
    expect(ran.heard).toContain('A bot answered your question');
    expect(ran.heard).toContain('It is not a person\'s yes');
    // A command nobody sent (a machine's) answers as nobody too.
    id = await f.askedIn(maya);
    await f.session(undefined, { type: 'answerAsk', id, answers: yes(id) });
    expect(await f.after(7)).toMatchObject(asNobody);
  });
}, 60_000);

test('an answer steered into somebody else\'s running turn neither borrows their rights nor loses its sender\'s: it gets the next turn, as its sender', async () => {
  const place = await bakery(), { identity, maya, theo } = place;
  await inWorkspace(place, async (f, instance) => {
    for (const [round, reply] of [
      // The message carries the answer, it only replies to the open card, or it comes through the plain submit.
      (id: string) => f.session(theo, { type: 'prompt', text: 'Go on.', answers: [{ questionId: id, answer: yes(id) }], streamingBehavior: 'steer' }),
      () => f.session(theo, { type: 'prompt', text: 'No, wait.', streamingBehavior: 'steer' }),
      () => instance.runtimeSubmit({ ...identity, requestId: `submit-${crypto.randomUUID()}`, text: 'No, wait.', whenBusy: 'steer' }, theo),
    ].entries()) {
      // Maya's turn runs on while a card waits.
      const held = Promise.withResolvers<void>(), id = `card-${round}`;
      f.script.push({ text: 'Looking.', gate: held.promise });
      const running = f.nextRequest();
      await f.session(maya, { type: 'prompt', text: 'Look at the timers.' });
      await running;
      await f.runtime.harness.commit(tx => postQuestion(tx, { id, conversationId: f.conversationId, kind: 'ask', prompt: 'Merge anyway?', choices: ['Yes', 'No'] }), BACKGROUND_CONTEXT);
      if (round === 0) await f.session(theo, { type: 'stageAnswer', questionId: id, answer: yes(id) });
      await reply(id);
      // Queued, it can't be moved into her turn either.
      await expect(f.session(theo, { type: 'promoteQueuedMessage', index: 0 })).rejects.toThrow('This message answers a question, so it gets a turn of its own');
      held.resolve();
      expect(await f.after(2 * round + 2)).toMatchObject(asTheo(theo));
      expect(f.ran[2 * round]).toMatchObject(asMaya(maya));
      expect(f.ran).toHaveLength(2 * round + 2);
    }
    // With no card open a message joins the running turn as it always did.
    const held = Promise.withResolvers<void>();
    f.script.push({ text: 'Looking.', gate: held.promise });
    const running = f.nextRequest();
    await f.session(maya, { type: 'prompt', text: 'Look again.' });
    await running;
    await f.session(theo, { type: 'prompt', text: 'Mind the crust.', streamingBehavior: 'steer' });
    held.resolve();
    const joined = await f.after(8);
    expect(joined).toMatchObject(asMaya(maya));
    expect(joined.heard).toContain('Mind the crust.');
  });
}, 60_000);

test('a card answered on its own page or decided elsewhere runs as whoever did: a secure input, a script\'s decision, or nobody when it was only replaced', async () => {
  const place = await bakery(), { identity, maya, theo } = place;
  await inWorkspace(place, async (f, instance) => {
    f.script.push({ text: 'Asked.' });
    await f.session(maya, { type: 'prompt', text: 'Sign in to the ovens.' });
    await f.idle();
    const now = Date.now(), requestId = 'r'.repeat(43);
    const request: RuntimeSecureInputQuestion = { requestId, url: `${env.ACCOUNT_URL}/secure-input/${requestId}`, source: 'cloud', pairingId: null, browser: 'Cloud browser', groupId: crypto.randomUUID(), targetId: 'form', title: 'Ovens', workspace: 'Oven timers', origin: 'https://ovens.example', selector: '#password', kind: 'password', purpose: 'Sign in to the ovens', expiresAt: new Date(now + 60_000).toISOString(), callId: 'call', askedAt: new Date(now).toISOString() };
    await f.runtime.harness.commit(tx => postQuestion(tx, { id: 'secure', conversationId: f.conversationId, kind: 'secure-input', prompt: 'Sign in to the ovens', choices: ['Decline'], secureInput: request }), BACKGROUND_CONTEXT);
    await instance.secureInputDeclined(identity, { id: requestId, ...identity, conversationId: f.conversationId, questionId: 'secure', request, state: 'open' }, 'Not today', { principalId: theo.principalId, via: null, deviceId: theo.deviceId });
    expect(await f.after(2)).toMatchObject(asTheo(theo));
    for (const [n, starter, expected] of [[1, { ...theo, deviceId: null }, asTheo(theo)], [2, { ...maya, deviceId: null }, asMaya(maya)], [3, null, asNobody]] as const) {
      await f.runtime.harness.commit(tx => postScriptApproval(tx, f.conversationId, { scriptId: 'warm-up', n, name: 'warm-up' }), BACKGROUND_CONTEXT);
      await instance.runtimeScriptDecided(identity, { scriptId: 'warm-up', n, outcome: 'approved', text: `warm-up v${n} was decided.`, starter });
      expect(await f.after(2 + n)).toMatchObject(expected);
    }
  });
}, 60_000);

test('a proposal decided on its page closes the card in the conversation that proposed it, and its agent hears it once, from whoever decided', async () => {
  const place = await bakery(), { identity, maya, theo } = place;
  await inWorkspace(place, async (f, instance) => {
    f.script.push({ text: 'Asked.' });
    await f.session(maya, { type: 'prompt', text: 'Watch the ovens.' });
    await f.idle();
    const cards = [['space-automation:checks:3:a', 'space-automation:checks:', true], ['space-api:sha256-1:b', 'space-api:', false]] as const;
    for (const [id] of cards) await f.runtime.harness.commit(tx => postQuestion(tx, { id, conversationId: f.conversationId, kind: 'approval', prompt: 'Approve?', choices: ['Approve', 'Reject'] }), BACKGROUND_CONTEXT);
    for (const [index, [id, card, approved]] of cards.entries()) {
      const decide = () => instance.runtimeProposalDecided(identity, { card, approved, text: `Decided ${index}.`, starter: { ...theo, deviceId: null } });
      await decide();
      const ran = await f.after(2 + index);
      expect(ran).toMatchObject(asTheo(theo));
      expect(ran.heard).toContain(`Decided ${index}.`);
      // Decided already, or never asked here: nothing more is said.
      await decide();
      await f.idle();
      expect(f.ran).toHaveLength(2 + index);
      const asked = (await f.runtime.snapshot()).questions.find(question => question.id === id);
      expect(asked && questionState(asked)).toBe('answered');
      expect(asked?.answer).toEqual({ approved });
    }
  });
}, 60_000);

test('answers a project agent proposes run, in the workspaces they go to, as the person who approved them, who has to be allowed to answer there', async () => {
  const place = await bakery(), { identity, other, maya, theo, hold, letGo } = place;
  const delivered = vi.spyOn(SpaceAuthorityDO.prototype, 'projectAnswer');
  await letGo(theo);
  await inWorkspace(place, async (f, instance) => {
    /** `by` approves a card that answers question `id` of workspace `workspaceId`; what the agent that proposed it hears. */
    const approve = async (by: TurnActor, workspaceId: string, id: string) => {
      const card = `card-${crypto.randomUUID()}`, before = f.ran.length;
      await f.runtime.harness.commit(tx => postQuestion(tx, { id: card, conversationId: f.conversationId, kind: 'approval', prompt: 'Answer for you?', choices: ['Approve', 'Reject'], tool: { name: 'space_workspace', args: { method: 'answer', by: { by: 'project-agent' }, answers: [{ workspaceId, workspace: 'Oven timers', questionId: id, question: 'Merge anyway?', answers: yes(id) }] } } }), BACKGROUND_CONTEXT);
      await instance.runtimeAnswer({ ...identity, questionId: card, answer: { approved: true, note: null } }, { principalId: by.principalId, via: by.via, deviceId: by.deviceId ?? '', kind: 'browser', canApprove: true, lifecycleControl: false, automationsRefusal: null });
      return before;
    };
    f.script.push({ text: 'Asked.' });
    await f.session(maya, { type: 'prompt', text: 'Answer the others.' });
    await f.idle();
    // Theo does not hold Maya's workspace: he may not answer there himself, so not through a project agent either.
    delivered.mockResolvedValue({ delivered: true });
    let before = await approve(theo, identity.workspaceId, 'q-1');
    let told = await f.after(before + 1);
    expect(told.heard).toContain(`failed: ${maya.principalId} holds Oven timers: ask for the handle`);
    // The agent that proposed them goes on as Maya, whose turn asked: Theo, who decided its card, holds nothing here.
    expect(told).toMatchObject(asMaya(maya));
    expect(delivered).not.toHaveBeenCalled();
    // A free workspace is claimed for whoever approved, as starting it is.
    before = await approve(theo, other, 'q-2');
    told = await f.after(before + 1);
    expect(told.heard).toContain('delivered');
    expect(delivered).toHaveBeenCalledWith({ projectId: identity.projectId, workspaceId: other }, expect.objectContaining({ questionId: 'q-2', starter: { principalId: theo.principalId, via: null, deviceId: theo.deviceId } }));
    expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).drivingHandle(other, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }))?.holders).toEqual([theo.principalId]);
    delivered.mockRestore();
    // Where it lands, the turn is the approver's.
    await hold(theo);
    const id = await f.askedIn(theo), count = f.ran.length;
    expect(await instance.projectAnswer(identity, { questionId: id, answers: yes(id), for: 'Maya', by: { by: 'project-agent' }, starter: maya })).toEqual({ delivered: true });
    expect(await f.after(count + 1)).toMatchObject(asMaya(maya));
  });
}, 60_000);

test('a take-over card ends as whoever handed the tab back, and an ordinary handback stays the running turn\'s', async () => {
  const place = await bakery(), { maya, theo } = place;
  await inWorkspace(place, async (f) => {
    f.script.push({ text: 'Asked.' });
    await f.session(maya, { type: 'prompt', text: 'Open the ovens page.' });
    await f.idle();
    const at = new Date().toISOString(), groupId = crypto.randomUUID();
    const handback = (requestId: string, targetId: string) => f.runtime.browserEvent({ kind: 'browser-handback', requestId, sender: { id: groupId, name: 'Cloud browser' }, text: 'The user handed the tab back.', payload: { groupId, targetId, source: 'cloud', pairingId: null, at, by: 'gitspace' }, starter: theo });
    // No card asked for this tab, so nobody answered anything: it goes on as the turn before it.
    await handback('handback-1', 'other-tab');
    expect(await f.after(2)).toMatchObject(asMaya(maya));
    await f.runtime.harness.commit(tx => postQuestion(tx, { id: 'takeover', conversationId: f.conversationId, kind: 'takeover', prompt: 'Sign in for me', choices: ['Take over', 'Not now'], takeover: { source: 'cloud', groupId, targetId: 'tab', pairingId: null, browser: 'Cloud browser', title: 'Ovens', url: 'https://ovens.example', holder: 'you', callId: 'call', askedAt: at } }), BACKGROUND_CONTEXT);
    await handback('handback-2', 'tab');
    expect(await f.after(3)).toMatchObject(asTheo(theo));
  });
}, 60_000);

test('a message steered into a turn that ended before taking it lends its turn\'s rights to no answer it runs with', async () => {
  const { identity, maya, theo } = await bakery();
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`late-steer:${crypto.randomUUID()}`), async (_instance, ctx) => {
    const { inference, run } = await workspaceAdmissions(ctx, identity);
    const running = { turn: async () => ({ state: 'running' as const }) };
    await recordPrompt(ctx.storage, running, { requestId: 'turn', text: 'Look', steer: false, actor: maya, ...identity }, () => run('main', 'turn'));
    await recordPrompt(ctx.storage, running, { requestId: 'late', text: 'And there', steer: true, actor: maya, ...identity }, () => inference.admitInference({ conversationId: 'main', requestId: 'late' }));
    await inference.admitInference({ conversationId: 'main', requestId: 'answer', starter: theo });
    const bind = async (requests: string[]) => { await inference.bindInferenceConversation('main', new AbortController().signal, [], requests, { fastMode: false }); return (await actingFor(ctx.storage, 'main')).principalId; };
    expect(await bind(['late', 'answer'])).toBe(theo.principalId);
    expect(await bind(['answer', 'late'])).toBe(theo.principalId);
    expect(await bind(['late'])).toBe(maya.principalId);
    expect(await bind(['turn', 'late'])).toBe(maya.principalId);
  });
});

test('a plugin\'s call that goes on with an answer uses the connections of whoever gave it while they hold the workspace, else of whose turn asked, and the team\'s when nobody did', async () => {
  const { identity, maya, theo, mina, letGo } = await bakery();
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`connections:${crypto.randomUUID()}`), async (_instance, ctx) => {
    const { run } = await workspaceAdmissions(ctx, identity);
    const turn = (requestId: string, actor: TurnActor) => recordPrompt(ctx.storage, { turn: async () => null }, { requestId, text: 'Look', steer: false, actor, ...identity }, () => run('main', requestId));
    await turn('turn', maya);
    const call = { requestId: 'call', conversationId: 'main' }, askedAt = new Date().toISOString();
    const user = async (starter?: TurnActor | null) => { const found = await connectionUser(env, ctx.storage, identity, { ...call, ...(starter === undefined ? {} : { starter: starter && { ...starter, askedAt } }) }); return found.system ? null : found.principalId; };
    expect(await user()).toBe(maya.principalId);
    expect(await user(theo)).toBe(theo.principalId);
    expect(await user(null)).toBeNull();
    // Theo's turn runs a second later: the question is still Maya's.
    await turn('later', theo);
    ctx.storage.sql.exec('UPDATE conversation_turns SET at=at+1000 WHERE principal_id=?', theo.principalId);
    expect(await user(mina)).toBe(maya.principalId);
    await letGo(maya);
    expect(await user(mina)).toBeNull();
  });
});

test('a Lead without the handle decides a script, a secure input and a take-over, and Maya\'s agent goes on as Maya, with her own secret and script', async () => {
  const place = await bakery(), { identity, maya, theo, mina, secrets } = place;
  const audited = vi.spyOn(CredentialVaultDO.prototype, 'appendAccountAudit');
  await secrets.setAsk({ projectId: identity.projectId, name: 'OVEN_PIN', description: 'Your own oven PIN', holderRoles: ['lead', 'engineer', 'designer'], updatedBy: env.ACCOUNT_ID });
  await secrets.putPersonal({ owner: maya.principalId, projectId: identity.projectId, name: 'OVEN_PIN', value: 'mayas-own' });
  const { scriptId } = await secrets.submitScript({ name: 'warm-up', description: 'Warms the ovens', scope: 'personal', submittedBy: maya.principalId, submittedVia: 'agent in Oven timers', projectId: identity.projectId, projectName: 'Riverbend Bakery', workspaceId: identity.workspaceId, conversationId: null,
    declaration: { body: 'warm-ovens', manifest: { secrets: [], inputs: [], prompts: [], network: [], profile: null } } });
  await runInDurableObject(secrets, (_instance, state) => { state.storage.sql.exec("UPDATE approved_script_versions SET state='approved' WHERE script_id=?", scriptId); });
  await inWorkspace(place, async (f, instance, ctx) => {
    const groupId = crypto.randomUUID(), at = new Date().toISOString(), requestId = 's'.repeat(43);
    const request: RuntimeSecureInputQuestion = { requestId, url: `${env.ACCOUNT_URL}/secure-input/${requestId}`, source: 'cloud', pairingId: null, browser: 'Cloud browser', groupId, targetId: 'form', title: 'Ovens', workspace: 'Oven timers', origin: 'https://ovens.example', selector: '#password', kind: 'password', purpose: 'Sign in to the ovens', expiresAt: new Date(Date.now() + 60_000).toISOString(), callId: 'call', askedAt: at };
    const by = { principalId: mina.principalId, via: null, deviceId: mina.deviceId };
    const ways: { ask: Parameters<typeof f.runtime.harness.commit>[0]; decide(): Promise<unknown>; heard: string }[] = [
      { ask: tx => postScriptApproval(tx, f.conversationId, { scriptId, n: 1, name: 'warm-up' }), heard: 'warm-up v1 was approved.',
        decide: () => instance.runtimeScriptDecided(identity, { scriptId, n: 1, outcome: 'approved', text: 'warm-up v1 was approved.', starter: by }) },
      { ask: tx => postQuestion(tx, { id: 'secure', conversationId: f.conversationId, kind: 'secure-input', prompt: 'Sign in to the ovens', choices: ['Decline'], secureInput: request }), heard: 'Not today',
        decide: () => instance.secureInputDeclined(identity, { id: requestId, ...identity, conversationId: f.conversationId, questionId: 'secure', request, state: 'open' }, 'Not today', by) },
      { ask: tx => postQuestion(tx, { id: 'takeover', conversationId: f.conversationId, kind: 'takeover', prompt: 'Sign in for me', choices: ['Take over', 'Not now'], takeover: { source: 'cloud', groupId, targetId: 'tab', pairingId: null, browser: 'Cloud browser', title: 'Ovens', url: 'https://ovens.example', holder: 'you', callId: 'call', askedAt: at } }), heard: 'The user handed the tab back.',
        decide: () => f.runtime.browserEvent({ kind: 'browser-handback', requestId: 'handback', sender: { id: groupId, name: 'Cloud browser' }, text: 'The user handed the tab back.', payload: { groupId, targetId: 'tab', source: 'cloud', pairingId: null, at, by: 'gitspace' }, starter: by }) },
    ];
    // Maya's turn asks all three; Theo's runs a second later, and leaves them open.
    f.script.push({ text: 'Asked.' });
    await f.session(maya, { type: 'prompt', text: 'Warm the ovens.' });
    await f.idle();
    for (const way of ways) await f.runtime.harness.commit(way.ask, BACKGROUND_CONTEXT);
    const { run } = await workspaceAdmissions(ctx, identity);
    await recordPrompt(ctx.storage, { turn: async () => null }, { requestId: 'theos', text: 'Look', steer: false, actor: theo, ...identity }, () => run(f.conversationId, 'theos'));
    ctx.storage.sql.exec('UPDATE conversation_turns SET at=at+1000 WHERE principal_id=?', theo.principalId);
    expect((await actingFor(ctx.storage, f.conversationId)).principalId).toBe(theo.principalId);
    for (const [index, way] of ways.entries()) {
      await way.decide();
      const ran = await f.after(2 + index);
      expect(ran).toMatchObject(asMaya(maya));
      expect(ran.heard).toContain(way.heard);
      expect(ran.heard).toContain(`Answered by ${mina.principalId}, who does not hold this workspace: the answer is theirs, and this turn does not have their rights.`);
    }
    // Her own PIN and the script approved for her alone still reach that turn.
    const { principalId } = await actingFor(ctx.storage, f.conversationId), store = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
    expect(await store.materialize({ projectId: identity.projectId, names: ['OVEN_PIN'], workspaceId: identity.workspaceId, user: await secretUser(env, env.ACCOUNT_ID, { principalId, ...identity }), channel: 'script' })).toMatchObject([{ value: 'mayas-own' }]);
    expect(await store.resolveScript({ projectId: identity.projectId, personalPrincipalId: principalId }, { name: 'warm-up' })).toMatchObject({ script: { id: scriptId } });
  });
  await vi.waitFor(() => expect(audited.mock.calls.map(([change]) => change).filter(change => change.action === 'prompt.answer').map(change => change.actor)).toEqual([mina.principalId, mina.principalId, mina.principalId]));
}, 60_000);

test('a decision by somebody without the handle runs as nobody once whoever asked let go, or when nobody\'s turn asked', async () => {
  const place = await bakery(), { identity, maya, mina, hold, letGo } = place;
  await inWorkspace(place, async (f, instance) => {
    const decided = async (n: number, count: number) => {
      await f.runtime.harness.commit(tx => postScriptApproval(tx, f.conversationId, { scriptId: 'warm-up', n, name: 'warm-up' }), BACKGROUND_CONTEXT);
      if (n === 1) await letGo(maya);
      await instance.runtimeScriptDecided(identity, { scriptId: 'warm-up', n, outcome: 'approved', text: `warm-up v${n} was approved.`, starter: { principalId: mina.principalId, via: null, deviceId: null } });
      return f.after(count);
    };
    f.script.push({ text: 'Asked.' });
    await f.session(maya, { type: 'prompt', text: 'Warm the ovens.' });
    await f.idle();
    expect(f.ran[0]).toMatchObject(asMaya(maya));
    expect(await decided(1, 2)).toMatchObject(asNobody);
    // The turn that asks now is nobody's, and Maya holds the workspace again: she is not whose turn asked.
    await hold(maya);
    expect(await decided(2, 3)).toMatchObject(asNobody);
  });
}, 60_000);

test('whoever lets go between their answer and the start of its turn counts as not holding: an answer goes on as whose turn asked, a queued message as nobody', async () => {
  const place = await bakery(), { maya, theo, hold, letGo } = place;
  await inWorkspace(place, async (f) => {
    for (const [round, answered] of [
      (id: string) => f.session(theo, { type: 'answerAsk', id, answers: yes(id) }),
      (id: string) => f.session(theo, { type: 'prompt', text: 'Go on.', answers: [{ questionId: id, answer: yes(id) }] }),
    ].entries()) {
      const held = Promise.withResolvers<void>(), id = `card-${round}`;
      f.script.push({ text: 'Looking.', gate: held.promise });
      const running = f.nextRequest();
      await f.session(maya, { type: 'prompt', text: 'Look at the timers.' });
      await running;
      await f.runtime.harness.commit(tx => postQuestion(tx, { id, conversationId: f.conversationId, kind: 'ask', prompt: 'Merge anyway?', choices: ['Yes', 'No'] }), BACKGROUND_CONTEXT);
      if (round === 1) await f.session(theo, { type: 'stageAnswer', questionId: id, answer: yes(id) });
      await answered(id);
      await letGo(theo);
      held.resolve();
      expect(await f.after(2 * round + 2)).toMatchObject(round === 0 ? asMaya(maya) : asNobody);
      await hold(theo);
    }
  });
}, 60_000);
