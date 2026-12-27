// Approvals map V6 on the account: an approved script's run asks a person. A declared prompt pauses the run and goes to
// the people the run acts for (a holder prompt to the workspace's holders, a bot's sponsor in its place; a scope prompt
// to the project's members); its page takes the answer once (a code or password with a passkey) and the relay carries
// it to the run's machine alone. The account keeps who answered and when, never the answer. A decline or the deadline
// fails the run with why, and a machine from before prompts is refused with an update message.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { createModels, createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Result } from 'better-result';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  createRelayAuthorization, credentialProtocolBase64, decodeTunnelChunk, encodeTunnelChunk, RELAY_PROTOCOL_VERSION, signRpcRequest, STEP_UP_HEADER, tunnelRequestMessageSchema, type StepUpPurpose,
} from '@gitspace/protocol';
import { signCredentialAuthorityGrant } from '@gitspace/protocol/credential-vault';
import {
  RuntimeAttachInputSchema, RuntimeGitCheckpointSchema, RuntimeIdentitySchema, RuntimeScriptDispatchArgumentsSchema, RuntimeScriptInputSchema, RuntimeToolDispatchSchema,
  SECURE_INPUT_API_PATH, signInLink, type RuntimeScriptInput, type RuntimeToolDispatch,
} from '@gitspace/protocol-runtime';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { AttachmentStore, createWorkspaceRuntime, type WorkspaceRuntime, type WorkspaceRuntimeOptions } from '@gitspace/runtime-workspace-do';
import { WorkspaceDoc } from '@gitspace/runtime-core';
import { parse, stringify } from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createRuntimeServices } from '../src/runtime-services.js';
import { inferenceKey } from '../src/acting-person.js';
import { ScriptLibrary } from '../src/approved-scripts.js';
import { askScriptPrompt, endScriptPromptStep } from '../src/script-prompts.js';
import { deliverShellSecrets, shellsReaching, unlockFromScript } from '../src/secret-delivery.js';
import type { WorkspaceEnvironment } from '../src/space-environment.js';
import { actAs } from './principals.js';
import { browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';
import { tenantRootPrivateKey } from './setup.js';

const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'owner' | 'member' | 'admin' = 'member'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
async function call(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<unknown> {
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  if (stepUp) headers.set(STEP_UP_HEADER, stepUp);
  const text = await (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
  const answer = z.object({ status: z.string(), value: z.unknown().optional() }).parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}
/** One request from a prompt's page, signed by `from`, with a step-up when given: its status and JSON answer. */
async function page(from: TestBrowser, body: object, stepUp: string | null = null) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const headers: Record<string, string> = { origin: new URL(env.ACCOUNT_URL).origin, 'content-type': 'application/json' };
  headers['x-gitspace-device'] = signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: SECURE_INPUT_API_PATH, body: bytes });
  if (stepUp) headers[STEP_UP_HEADER] = stepUp;
  const response = await exports.default.fetch(new Request(new URL(SECURE_INPUT_API_PATH, env.ACCOUNT_URL), { method: 'POST', body: bytes, headers }));
  return { status: response.status, json: z.looseObject({}).parse(await response.json()) };
}
/** The caller's script-prompt rows in Needs you. */
const PromptRows = z.object({ items: z.array(z.looseObject({ kind: z.string() })) }).transform(read => read.items.flatMap(item => {
  const row = z.object({ kind: z.literal('script-prompt'), scriptPrompt: z.object({ runId: z.string(), step: z.number(), prompt: z.string(), url: z.string(), workspaceId: z.string() }) }).safeParse(item);
  return row.success ? [row.data.scriptPrompt] : [];
}));
const promptRows = async (viewer: TestBrowser) => PromptRows.parse(await call(viewer, 'needsYou.list', {}));
const requestIdOf = (url: string): string => /\/secure-input\/([A-Za-z0-9_-]{43})\/prompt$/u.exec(url)?.[1] ?? '';

const secrets = () => env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
/** A project named Crumb plus a short id, with a workspace named Menu; `members` join with the given project roles. */
async function project(members: readonly (readonly [Caller, string])[] = []): Promise<{ projectId: string; workspaceId: string; name: string }> {
  const projectId = `project-${crypto.randomUUID()}`;
  const name = `Crumb ${projectId.slice(8, 16)}`;
  const workspaceId = `${projectId}-ws`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Menu', branch: 'menu', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index().putWorkspaceLocation(workspaceId, projectId);
  for (const [member, roleId] of members) await index().putProjectMember({ projectId, principalId: member.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await secrets().bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(5)) });
  return { projectId, workspaceId, name };
}

// The fake machine `machine` on the account's relay: it reports itself online and answers each `/runtime/script-input`
// it is sent with 200, keeping the bodies it received.
const machineKey = Uint8Array.from({ length: 32 }, (_, index) => 150 + index);
const machineGrant = signCredentialAuthorityGrant({
  version: 1, userId: env.ACCOUNT_ID, machineId: 'machine', signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)),
  exchangePublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)), capabilities: ['storage.access', 'space.control'], generation: 1,
}, tenantRootPrivateKey);
async function relayMachine() {
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).registerDevice(machineGrant);
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({ id: 'machine', label: 'Studio', kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: null, notes: '', lifecycleRevision: 1, operationId: null, error: null });
  const target = '/ws?role=machine&id=machine';
  const response = await exports.default.fetch(new Request(`https://relay.test${target}`, { headers: {
    upgrade: 'websocket', authorization: createRelayAuthorization(machineKey, target),
    'x-gitspace-machine-grant': btoa(JSON.stringify(machineGrant)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, ''),
  } }));
  if (!response.webSocket) throw new Error('Expected the relay socket');
  const socket = response.webSocket;
  socket.accept();
  const received: Array<{ path: string; body: RuntimeScriptInput }> = [];
  const parts = new Map<string, Uint8Array[]>();
  const paths = new Map<string, string>();
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return;
    const message = tunnelRequestMessageSchema.parse(JSON.parse(event.data));
    if (message.type === 'tunnel.request.start') { paths.set(message.requestId, message.path); parts.set(message.requestId, []); }
    else if (message.type === 'tunnel.request.chunk') parts.get(message.requestId)?.push(decodeTunnelChunk(message.data));
    else if (message.type === 'tunnel.request.end') {
      const body = RuntimeScriptInputSchema.parse(JSON.parse(new TextDecoder().decode(Uint8Array.from((parts.get(message.requestId) ?? []).flatMap(part => [...part])))));
      received.push({ path: paths.get(message.requestId) ?? '', body });
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.start', requestId: message.requestId, status: 200, headers: [['content-type', 'application/json']] }));
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.chunk', requestId: message.requestId, data: encodeTunnelChunk(new TextEncoder().encode('{"delivered":true}')) }));
      socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, type: 'tunnel.response.end', requestId: message.requestId }));
    }
  });
  /** The answer the machine receives after its first `count`: an answer arrives in the socket's context, so a run
   * waiting in a workspace object reads `received` rather than awaiting it. */
  const after = (count: number) => eventually(async () => received[count]?.body);
  return { received, after };
}
afterEach(async () => {
  await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async (_instance, state) => {
    for (const socket of state.getWebSockets()) socket.close(1000, 'test complete');
    await state.storage.deleteAlarm();
  });
  vi.restoreAllMocks();
});

/** A workspace runtime on the real services whose machine is a fake: a `script` dispatch runs `hooks.onScript`, which
 * answers the machine's result. `machine(capabilities)` attaches it ready. `script(as, args)` calls the script tool as
 * `as`, answering its text or the error it failed with. */
async function fixture(environment: WorkspaceEnvironment, ctx: DurableObjectState, identity: { projectId: string; workspaceId: string }) {
  const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/checkpoints', headCommit: 'a'.repeat(40), branch: 'main', indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'c'.repeat(40), indexTree: 'd'.repeat(40), worktreeTree: 'e'.repeat(40) });
  const code: WorkspaceRuntimeOptions['code'] = {
    readFile: async () => null, listSnapshotPaths: async () => [], changedSnapshotPaths: async () => [],
    reader: () => ({ readTree: async () => null, readBlob: async () => null, close: async () => {} }),
    mergeSnapshot: unsupported, async writeSnapshot() { return Result.ok(checkpoint); },
  };
  let runtime: WorkspaceRuntime | undefined;
  const runtimeIdentity = RuntimeIdentitySchema.parse(identity);
  const services = createRuntimeServices({ ctx, env, identity: runtimeIdentity, environment, images: { store: async image => image, load: async image => image }, runtime: () => { if (!runtime) throw new Error('Runtime not initialized'); return runtime; }, schedule: async () => {}, model: unsupported, generateImage: unsupported, webSearch: unsupported, decide: unsupported, judge: unsupported, profileId: async () => 'conversation-profile', instructionLoader: { read: unsupported, loadInstructions: async () => '', rootFileChanges: async () => [], directory: unsupported }, requestAttachment: unsupported, documentMarkdown: async () => null });
  const reports: unknown[] = [];
  const models = createModels();
  const stream = () => {
    const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Complete.' }], api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: 'stop', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = createAssistantMessageEventStream();
    events.push({ type: 'done', reason: 'stop', message });
    events.end(message);
    return events;
  };
  models.setProvider({ id: 'fixture', name: 'Fixture', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture' } }) } }, getModels: () => [{ id: 'fixture', name: 'Fixture', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 200000, maxTokens: 1024 }], stream, streamSimple: stream });
  const dispatches: RuntimeToolDispatch[] = [];
  const hooks = { onScript: async (_dispatch: RuntimeToolDispatch): Promise<object> => ({ status: 'completed', content: [{ type: 'text', text: 'Exit code: 0' }] }) };
  const attachments: WorkspaceRuntimeOptions['attachments'] = {
    seal: async value => value, open: async value => value,
    dispatch: async ({ body }) => {
      const dispatch = RuntimeToolDispatchSchema.parse(JSON.parse(body));
      dispatches.push(dispatch);
      return Response.json({ requestId: dispatch.requestId, attemptId: dispatch.attemptId, ...await hooks.onScript(dispatch) });
    },
  };
  runtime = await createWorkspaceRuntime({ ...services, onReport: error => { reports.push(error); }, storage: ctx.storage, identity: runtimeIdentity, code, initialCheckpoint: async () => checkpoint, models, model: { provider: 'fixture', modelId: 'fixture' }, lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {}, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit', admitInference: unsupported, bindInferenceConversation: async () => undefined, refuseRequest: () => {}, session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported }, attachments, waitUntil: value => ctx.waitUntil(value), schedule: async () => {} });
  await runtime.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'code'; }, BACKGROUND_CONTEXT);
  const root = await runtime.harness.root(BACKGROUND_CONTEXT);
  const conversationId = String(root.id);
  const machine = async (capabilities: string[]) => {
    const stored = ctx.storage.sql.exec<{ id: string; record: string }>('SELECT id, record FROM runtime_attachments').toArray()[0];
    if (stored) {
      ctx.storage.sql.exec('UPDATE runtime_attachments SET record = ? WHERE id = ?', JSON.stringify({ ...z.looseObject({}).parse(JSON.parse(stored.record)), capabilities }), stored.id);
      return;
    }
    const { attachment } = await new AttachmentStore(ctx.storage, attachments).attach(RuntimeAttachInputSchema.parse({ ...identity, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities }), true);
    ctx.storage.sql.exec('UPDATE runtime_attachments SET record = ? WHERE id = ?', JSON.stringify({ ...attachment, state: 'ready' }), attachment.attachmentId);
  };
  const script = async (as: string, args: Record<string, unknown>): Promise<string> => {
    await ctx.storage.put(inferenceKey('active', conversationId), { actor: { principalId: as, via: null, deviceId: null, turnId: `turn-${as}` } });
    const id = crypto.randomUUID();
    try {
      const result = await services.tools.invoke({ tool: 'script', args: z.record(z.string(), z.json()).parse(args), conversationId, taskId: id, requestId: id, attemptId: id, replay: 'unsafe' });
      const text = result.content.map(item => item.type === 'text' ? item.text : '').join('');
      return result.status === 'failed' ? result.error.message : text;
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  };
  const close = async () => {
    await runtime?.harness.close(BACKGROUND_CONTEXT);
    if (reports.length) throw new AggregateError(reports, 'Runtime fixture reported errors');
  };
  return { machine, script, hooks, dispatches, close };
}

const Submitted = z.object({ scriptId: z.string(), n: z.number() });
/** A script that asks a holder for a six-digit code from their authenticator. */
const deploy = {
  method: 'submit', name: 'deploy-preview', description: 'Deploys the preview', body: 'CODE=$(gitspace prompt OTP)\necho "deploying with a code"', scope: 'project',
  prompts: [{ name: 'OTP', label: 'Code from your authenticator', kind: 'code', pattern: '[0-9]{6}', answeredBy: 'holder' }],
};
async function approve(by: Caller, scriptId: string, n: number, projectId: string): Promise<void> {
  const versionHash = (await secrets().script(scriptId))?.versions.find(version => version.n === n)?.versionHash ?? '';
  const input = { scriptId, n, versionHash, scope: 'project', revokeOld: true, projectId };
  const stepUp = procedureStepUp('scripts.approve', input);
  if (!stepUp) throw new Error('scripts.approve takes a step-up');
  await call(by, 'scripts.approve', input, await recoveryProof(by, stepUp.action));
}
const room = () => env.SPACE_AUTHORITY.getByName(`script-prompts:${crypto.randomUUID()}`);
/** Waits until `read` answers something, reading again each turn of the event loop for up to five seconds. */
async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (const started = Date.now(); Date.now() - started < 5_000;) {
    const value = await read();
    if (value !== undefined) return value;
    await scheduler.wait(20);
  }
  throw new Error('It never happened');
}
/** Every row of every table of `stub`'s storage, as text. */
const storageText = (stub: DurableObjectStub) => runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray()
  .map(({ name }) => JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray())).join('\n'));

describe('script prompts', () => {
  it('a holder prompt pauses the run and goes to the holder; the page takes a code that fits once, with a passkey, and the relay carries it to the run’s machine alone; nothing keeps it', async () => {
    const owner = await caller('owner');
    const place = await project();
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: owner.principalId, via: 'claim' });
    const relay = await relayMachine();
    const code = String(100_000 + Math.floor(Math.random() * 900_000));
    const logged: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')); });
    const from = new Date().toISOString();
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(owner.principalId, deploy)));
        await approve(owner, scriptId, 1, place.projectId);
        await f.machine(['approved-scripts', 'script-prompts']);
        // The machine's run asks OTP, as its `gitspace prompt OTP` would, and waits for the answer the relay brings.
        f.hooks.onScript = async dispatch => {
          const args = RuntimeScriptDispatchArgumentsSchema.parse(dispatch.args);
          expect(args.prompts).toEqual([{ name: 'OTP', kind: 'code' }]);
          const before = relay.received.length;
          await askScriptPrompt(env, { runId: args.runId, attemptId: dispatch.attemptId, machineId: 'machine', projectId: place.projectId, workspaceId: place.workspaceId, step: 0, name: 'OTP', link: null, token: 't'.repeat(43) });
          const answer = await relay.after(before);
          return { status: 'completed', content: [{ type: 'text', text: `Ran deploy-preview v1\nExit code: 0\nanswered ${'value' in answer.answer ? answer.answer.value.length : 0} characters` }] };
        };
        const running = f.script(owner.principalId, { method: 'run', name: 'deploy-preview', inputs: {} });
        const [row] = await eventually(async () => { const rows = await promptRows(owner); return rows.length > 0 ? rows : undefined; });
        expect(row).toMatchObject({ step: 0, prompt: 'OTP', workspaceId: place.workspaceId });
        const id = requestIdOf(row?.url ?? '');
        // Paused while it waits: its usage row says so.
        expect(await secrets().scriptRuns(scriptId, 10, null)).toEqual([expect.objectContaining({ state: 'paused' })]);
        expect((await page(owner, { op: 'promptView', id })).json).toMatchObject({ status: 'ok', value: { state: 'open', script: 'deploy-preview', n: 1, machine: 'Studio', prompt: { name: 'OTP', label: 'Code from your authenticator', kind: 'code' }, passkey: true } });
        // A code that doesn't fit its pattern is refused; a code without a passkey is refused.
        const answerStepUp: { purpose: StepUpPurpose; targets: string[] } = { purpose: 'secure-input.answer', targets: [id] };
        expect(await page(owner, { op: 'answer', id, value: 'not-a-code' }, await recoveryProof(owner, answerStepUp))).toMatchObject({ status: 400, json: { error: { code: 'SCRIPT_PROMPT_INVALID', message: 'OTP doesn’t have the form it asks for' } } });
        expect((await page(owner, { op: 'answer', id, value: code })).status).toBe(403);
        expect(relay.received).toEqual([]);
        expect((await page(owner, { op: 'answer', id, value: code }, await recoveryProof(owner, answerStepUp))).json).toEqual({ status: 'ok', value: { outcome: 'sent' } });
        // Single use: the page takes no second answer.
        expect((await page(owner, { op: 'answer', id, value: code }, await recoveryProof(owner, answerStepUp))).json).toMatchObject({ status: 'error', error: { code: 'SECURE_INPUT_USED' } });
        const ran = await running;
        expect(ran).toBe('Ran deploy-preview v1\nExit code: 0\nanswered 6 characters');
        // The answer went to the run's machine once, with the step's token, and nowhere else.
        expect(relay.received).toEqual([{ path: '/runtime/script-input', body: { runId: expect.any(String), step: 0, token: 't'.repeat(43), answer: { value: code } } }]);
        expect(await secrets().scriptRuns(scriptId, 10, null)).toEqual([expect.objectContaining({ state: 'ended', exitCode: 0 })]);
        expect(await promptRows(owner)).toEqual([]);
        // The agent's view: the run's result and the dispatch the workspace keeps.
        expect(ran).not.toContain(code);
        expect(JSON.stringify(f.dispatches)).not.toContain(code);
      } finally { await f.close(); }
    });
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
    const { rows } = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 });
    const mine = rows.filter(entry => entry.projectId === place.projectId);
    expect(mine.filter(entry => entry.action === 'script.prompt.answer').map(entry => ({ actor: entry.actor, confirmedWith: entry.confirmedWith, detail: entry.detail }))).toEqual([
      { actor: owner.principalId, confirmedWith: 'root', detail: { script: 'deploy-preview', n: '1', runId: expect.any(String), prompt: 'OTP', kind: 'code' } },
    ]);
    // Never stored, audited or logged.
    expect(JSON.stringify(rows)).not.toContain(code);
    expect(await storageText(secrets())).not.toContain(code);
    expect(await storageText(env.CREDENTIALS.getByName(env.ACCOUNT_ID))).not.toContain(code);
    expect(logged.join('\n')).not.toContain(code);
  }, 60_000);

  it('a holder prompt goes to a bot holder’s sponsor; a scope prompt to the project’s members and not to an Admin outside it; a prompt the version doesn’t declare is refused', async () => {
    const [sponsor, engineer, admin, owner] = await Promise.all([caller(), caller(), caller('admin'), caller('owner')]);
    const place = await project([[engineer, 'engineer'], [sponsor, 'lead']]);
    const bot = `p-bot-${crypto.randomUUID()}`;
    await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, sponsor_principal) VALUES (?, 'bot', 'Crumb bot', ?, 'member', 'active', ?)", bot, Date.now(), sponsor.principalId);
    });
    await index().putProjectMember({ projectId: place.projectId, principalId: bot, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: bot, via: 'claim' });
    const asking = { ...deploy, prompts: [deploy.prompts[0], { name: 'TARGET', label: 'Which preview?', kind: 'choice', choices: ['staging', 'preview'], answeredBy: 'scope' }] };
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(owner.principalId, { ...asking, body: `${deploy.body}\nT=$(gitspace prompt TARGET)` })));
        await approve(owner, scriptId, 1, place.projectId);
        const { run } = await secrets().startScriptRun({ scriptId, n: 1, inputs: {}, attemptId: 'attempt-1', projectId: place.projectId, workspaceId: place.workspaceId, principalId: owner.principalId, machineId: 'machine' });
        const ask = (step: number, name: string) => askScriptPrompt(env, { runId: run.runId, attemptId: 'attempt-1', machineId: 'machine', projectId: place.projectId, workspaceId: place.workspaceId, step, name, link: null, token: 'u'.repeat(43) });
        await ask(0, 'OTP');
        await ask(1, 'TARGET');
        const seen = async (viewer: Caller) => (await promptRows(viewer)).filter(row => row.runId === run.runId).map(row => row.prompt);
        expect(await seen(sponsor)).toEqual(['OTP', 'TARGET']);
        expect(await seen(engineer)).toEqual(['TARGET']);
        expect(await seen(owner)).toEqual(['TARGET']);
        expect(await seen(admin)).toEqual([]);
        // The Admin outside the project can't read the page either.
        const [target] = (await promptRows(engineer)).filter(row => row.runId === run.runId);
        expect((await page(admin, { op: 'promptView', id: requestIdOf(target?.url ?? '') })).status).toBe(403);
        await expect(ask(2, 'DEPLOY_KEY')).rejects.toThrow('DEPLOY_KEY is not a prompt deploy-preview v1 declares');
      } finally { await f.close(); }
    });
  }, 60_000);

  it('a declined prompt and an unanswered one each fail the run with why; a machine from before prompts is refused with an update message', async () => {
    const owner = await caller('owner');
    const place = await project();
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: owner.principalId, via: 'claim' });
    const relay = await relayMachine();
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(owner.principalId, deploy)));
        await approve(owner, scriptId, 1, place.projectId);
        await f.machine(['approved-scripts']);
        expect(await f.script(owner.principalId, { method: 'run', name: 'deploy-preview', inputs: {} }))
          .toBe('Studio needs a machine release to run scripts that ask a person while they run: update GitSpace on it, then run deploy-preview again');
        expect(f.dispatches).toEqual([]);
        await f.machine(['approved-scripts', 'script-prompts']);
        // Declined on the page: the machine hears why and stops the run, as its run would.
        f.hooks.onScript = async dispatch => {
          const args = RuntimeScriptDispatchArgumentsSchema.parse(dispatch.args);
          const before = relay.received.length;
          await askScriptPrompt(env, { runId: args.runId, attemptId: dispatch.attemptId, machineId: 'machine', projectId: place.projectId, workspaceId: place.workspaceId, step: 0, name: 'OTP', link: null, token: 'v'.repeat(43) });
          const answer = await relay.after(before);
          return { status: 'failed', content: [], error: { code: 'EXECUTION_FAILED', message: `deploy-preview v1 stopped: OTP: ${'declined' in answer.answer ? answer.answer.declined : ''}` } };
        };
        const declined = f.script(owner.principalId, { method: 'run', name: 'deploy-preview', inputs: {} });
        const [row] = await eventually(async () => { const rows = await promptRows(owner); return rows.length > 0 ? rows : undefined; });
        expect((await page(owner, { op: 'decline', id: requestIdOf(row?.url ?? '') })).json).toEqual({ status: 'ok', value: { outcome: 'declined', reason: `declined by ${owner.principalId}` } });
        expect(await declined).toBe(`deploy-preview v1 stopped: OTP: declined by ${owner.principalId}`);
        // Nobody answers: the machine's deadline passes, it reports the step expired and the run ends failed, even
        // with exit code 0.
        f.hooks.onScript = async dispatch => {
          const args = RuntimeScriptDispatchArgumentsSchema.parse(dispatch.args);
          await askScriptPrompt(env, { runId: args.runId, attemptId: dispatch.attemptId, machineId: 'machine', projectId: place.projectId, workspaceId: place.workspaceId, step: 0, name: 'OTP', link: null, token: 'w'.repeat(43) });
          await endScriptPromptStep(env, { runId: args.runId, step: 0, event: 'expired' });
          return { status: 'completed', content: [{ type: 'text', text: 'Ran deploy-preview v1\nExit code: 0' }] };
        };
        await f.script(owner.principalId, { method: 'run', name: 'deploy-preview', inputs: {} });
        expect(await secrets().scriptRuns(scriptId, 10, null)).toEqual([
          expect.objectContaining({ state: 'failed', exitCode: null }),
          expect.objectContaining({ state: 'failed', exitCode: null }),
        ]);
        expect(await promptRows(owner)).toEqual([]);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('a script unlocks a login for the person whose turn runs it, once they themselves answered in that run: nobody else gets the field, no answer or somebody’s unopened page unlocks nothing, and it ends with the script', async () => {
    const [owner, maya, theo] = await Promise.all([caller('owner'), caller(), caller()]);
    const place = await project([[maya, 'engineer'], [theo, 'engineer']]);
    for (const holder of [maya, theo]) await index().assignHandle({ workspaceId: place.workspaceId, principalId: holder.principalId, by: env.ACCOUNT_ID });
    const relay = await relayMachine();
    const aws = { name: 'AWS', variables: ['AWS_ACCESS_KEY_ID', 'AWS_SESSION_TOKEN'], until: 'AWS_CREDENTIAL_EXPIRATION' };
    const login = { ...deploy, name: 'aws-login', description: 'Signs in to AWS', body: 'CODE=$(gitspace prompt OTP)\naws-values "$CODE" | gitspace unlock AWS', unlocks: [aws], prompts: [...deploy.prompts, { name: 'PAGE', label: 'Sign in to AWS', kind: 'link', answeredBy: 'scope' }] };
    const values = { AWS_ACCESS_KEY_ID: 'made-up-key-id', AWS_SESSION_TOKEN: 'made-up-session-token' };
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const run = (as: string) => f.script(as, { method: 'run', name: 'aws-login', inputs: {} });
        expect(await f.script(maya.principalId, { ...login, prompts: [], body: 'aws-values | gitspace unlock AWS' })).toBe('aws-login unlocks AWS but asks nobody. Add a prompt the person answers.');
        expect(await f.script(maya.principalId, { ...login, unlocks: [{ ...aws, variables: ['NODE_OPTIONS'] }] })).toContain('changes what every command runs, so no script unlocks it');
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(maya.principalId, login)));
        // What it unlocks is kept beside the manifest, which the release before reads.
        expect(await runInDurableObject(secrets(), (_library, state) => state.storage.sql.exec<{ manifest_json: string }>('SELECT manifest_json FROM approved_script_versions WHERE script_id = ?', scriptId).one().manifest_json)).not.toContain('unlocks');
        await approve(owner, scriptId, 1, place.projectId);
        await f.machine(['approved-scripts', 'script-prompts']);
        expect(await run(maya.principalId)).toBe('Studio needs a machine release to run scripts that unlock a login: update GitSpace on it, then run aws-login again');
        await f.machine(['approved-scripts', 'script-prompts', 'script-unlock']);
        expect(await run('p-nobody')).toBe('aws-login unlocks AWS for the person whose turn runs it, who holds this workspace. This turn is no such person’s, so it did not run');
        expect(f.dispatches).toEqual([]);

        const reach = async (who: Caller) => shellsReaching(env, { principalId: who.principalId, ...place, machineId: 'machine' });
        /** Maya's run: it asks prompt `name` as step 0, `meanwhile` happens, and it answers what `unlock` with `more` said. */
        const unlocking = async (name: 'OTP' | 'PAGE', meanwhile: (id: string, runId: string) => Promise<void>, more: { name?: string; values?: Record<string, string>; expiresAt?: string; machineOwner?: string } = {}) => {
          f.hooks.onScript = async dispatch => {
            const { runId, unlocks } = RuntimeScriptDispatchArgumentsSchema.parse(dispatch.args);
            expect(unlocks).toEqual([aws]);
            await askScriptPrompt(env, { runId, attemptId: dispatch.attemptId, machineId: 'machine', ...place, step: 0, name, link: name === 'PAGE' ? { url: 'https://aws.example/device', code: null } : null, token: 'u'.repeat(43) });
            const [row] = await promptRows(maya);
            expect(await promptRows(theo)).toEqual([]);
            await meanwhile(requestIdOf(row?.url ?? ''), runId);
            const said = await unlockFromScript(env, env.ACCOUNT_ID, { runId, principalId: maya.principalId, machineId: 'machine', machineOwner: null, ...place, attemptId: dispatch.attemptId, name: 'AWS', values, expiresAt: tomorrow, ...more })
              .then(({ person, expiresAt }) => `unlocked for ${person} until ${expiresAt}`, (error: unknown) => error instanceof Error ? error.message : String(error));
            return { status: 'completed', content: [{ type: 'text', text: `Exit code: 0\n${said}` }] };
          };
          return (await run(maya.principalId)).split('\n').at(-1) ?? '';
        };
        const answer = async (id: string) => {
          expect(await page(maya, { op: 'answer', id, value: '123456' }, await recoveryProof(maya, { purpose: 'secure-input.answer', targets: [id] }))).toMatchObject({ status: 200 });
        };
        // Theo holds the workspace too, and reads whom it waits for. Once Maya answers, it is hers, for 12 hours at most.
        const waits = { status: 403, json: { error: { message: `This waits for ${maya.principalId}. It unlocks AWS for the person who answers, so only ${maya.principalId} can` } } };
        const said = await unlocking('OTP', async id => {
          expect(await page(theo, { op: 'promptView', id })).toMatchObject(waits);
          expect(await page(theo, { op: 'answer', id, value: '123456' }, await recoveryProof(theo, { purpose: 'secure-input.answer', targets: [id] }))).toMatchObject(waits);
          expect((await page(maya, { op: 'promptView', id })).json).toMatchObject({ value: { unlocks: ['AWS'] } });
          await answer(id);
        });
        expect(said).toContain(`unlocked for ${maya.principalId} until `);
        expect(Math.round((Date.parse(said.split(' until ')[1] ?? '') - Date.now()) / 60_000)).toBe(720);
        const [first] = await reach(maya);
        expect([first, await reach(theo)]).toEqual([{ id: expect.any(String), name: 'AWS', refused: null }, []]);
        const deliver = (who: Caller, machineOwner: string | null = null) => deliverShellSecrets(env, env.ACCOUNT_ID, { principalId: who.principalId, machineId: 'machine', machineOwner, ...place, ids: [first?.id ?? ''], attemptId: 'attempt-command' });
        expect([await deliver(maya), await deliver(theo), await deliver(maya, theo.principalId)]).toEqual([values, {}, {}]);
        // Sealed where it is kept; the audit names the login and the script.
        expect(await storageText(secrets())).not.toContain('made-up-session-token');
        await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
        const { rows } = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { actor: maya.principalId }, scope: { kind: 'all' }, cursor: null, limit: 100 });
        expect(rows.filter(row => row.action.startsWith('secret.')).map(row => [row.action, row.detail]).reverse()).toEqual([
          ['secret.shell.open', { name: 'AWS', scope: 'script', minutes: '720', script: 'aws-login' }], ['secret.use', { name: 'AWS', scope: 'script', channel: 'shell', shell: 'attempt-command' }],
        ]);
        expect(JSON.stringify(rows)).not.toContain('made-up');

        // Nothing she did in that run, nothing unlocked; what she had stays.
        const nothing = `AWS isn’t unlocked: ${maya.principalId} answered nothing in this run, and only their own answer unlocks it`;
        expect(await unlocking('PAGE', async (_id, runId) => { await endScriptPromptStep(env, { runId, step: 0, event: 'done' }); })).toBe(nothing);
        // She opened the page the run asked for, and its command finished by itself: that is hers, in place of the one before.
        expect(await unlocking('PAGE', async (id, runId) => {
          expect((await page(maya, { op: 'promptView', id })).status).toBe(200);
          await endScriptPromptStep(env, { runId, step: 0, event: 'done' });
        })).toContain('unlocked for ');
        const [second, ...others] = await reach(maya);
        expect([second?.id === first?.id, others]).toEqual([false, []]);
        // A page her command's own sign-in card opened: hers once she opened it and its answer reached the command.
        const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
        const signingIn = (principalId: string, opened: boolean) => async (_id: string, runId: string) => {
          await endScriptPromptStep(env, { runId, step: 0, event: 'done' });
          const id = crypto.randomUUID(), link = signInLink('https://aws.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8400%2Fcallback');
          if (link === null) throw new Error('No sign-in link');
          await vault.signInAsk({ projectId: place.projectId, detail: { id, source: { kind: 'command', attemptId: f.dispatches.at(-1)?.attemptId ?? '' }, principalId, link, program: 'aws', command: 'aws sso login', why: null, conversationId: null, workspaceId: place.workspaceId, workspace: 'Menu', machineId: 'machine', machine: 'Studio', opened: false, expiresAt: new Date(Date.now() + 600_000).toISOString() } });
          if (opened) await vault.signInOpened(id);
          expect(await vault.signInTake(id, principalId)).toBe(true);
          await vault.signInEnd(id, principalId, 'sent');
        };
        expect(await unlocking('PAGE', signingIn(theo.principalId, true))).toBe(nothing);
        expect(await unlocking('PAGE', signingIn(maya.principalId, false))).toBe(nothing);
        expect(await unlocking('PAGE', signingIn(maya.principalId, true))).toContain('unlocked for ');
        // What it declares and no more, until a time still to come, and never from somebody else's computer.
        expect(await unlocking('OTP', answer, { values: { ...values, AWS_REGION: 'eu-west-1' } })).toBe('aws-login v1 unlocks AWS with AWS_ACCESS_KEY_ID, AWS_SESSION_TOKEN, no more and no less');
        expect(await unlocking('OTP', answer, { name: 'CLOUDFLARE' })).toBe('aws-login v1 doesn’t say it unlocks CLOUDFLARE');
        expect(await unlocking('OTP', answer, { expiresAt: '2026-01-01T00:00:00.000Z' })).toBe('AWS has ended already');
        expect(await unlocking('OTP', answer, { machineOwner: theo.principalId })).toBe(`AWS would be ${maya.principalId}’s own, so it isn’t unlocked from ${theo.principalId}’s computer`);
        // She ends it herself: its values go at once, and a command that had it can still learn how it comes back.
        const [own] = await reach(maya);
        expect(await secrets().dropShell({ projectId: place.projectId, principalId: maya.principalId, id: own?.id ?? '' })).toMatchObject({ name: 'AWS', scope: 'script', script: 'aws-login' });
        expect(await runInDurableObject(secrets(), (_library, state) => state.storage.sql.exec('SELECT sealed_values FROM script_unlocks WHERE id = ?', own?.id ?? '').one())).toEqual({ sealed_values: '' });
        expect(await secrets().endedShells({ projectId: place.projectId, principalId: maya.principalId, ids: [own?.id ?? ''] })).toEqual({ live: [], ended: [{ id: own?.id, name: 'AWS', endedAt: expect.any(String), script: 'aws-login' }] });
        expect(await unlocking('OTP', answer)).toContain('unlocked for ');
        // It ends when she leaves the project too, or the script is stopped.
        const [last] = await reach(maya);
        const revoke = { scriptId, scope: 'project', projectId: place.projectId, reason: 'Not needed' }, stepUp = procedureStepUp('scripts.revoke', revoke);
        await call(owner, 'scripts.revoke', revoke, stepUp === null ? null : await recoveryProof(owner, stepUp.action));
        expect(await reach(maya)).toEqual([{ id: last?.id, name: 'AWS', refused: 'aws-login v1, which unlocked it, was stopped' }]);
        expect(await deliver(maya)).toEqual({});
        expect(await secrets().closeShells({ principalId: maya.principalId, projectId: place.projectId })).toMatchObject([{ name: 'AWS', scope: 'script' }]);
        expect(await reach(maya)).toEqual([]);
      } finally { await f.close(); }
    });
    expect(relay.received.length).toBeGreaterThan(0);
  }, 90_000);

  it('an object holding the library’s tables from before prompts starts, and its runs take prompts', async () => {
    await runInDurableObject(room(), (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TABLE approved_scripts(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, scope TEXT NOT NULL, scope_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT, revoke_reason TEXT, UNIQUE(scope, scope_id, name));
        CREATE TABLE approved_script_runs(id TEXT PRIMARY KEY, script_id TEXT NOT NULL, n INTEGER NOT NULL, content_hash TEXT NOT NULL, project_id TEXT NOT NULL, workspace_id TEXT NOT NULL, attempt_id TEXT NOT NULL UNIQUE, principal_id TEXT NOT NULL, machine_id TEXT, inputs_json TEXT NOT NULL, state TEXT NOT NULL, exit_code INTEGER, started_at INTEGER NOT NULL, ended_at INTEGER);
      `);
      state.storage.sql.exec("INSERT INTO approved_script_runs VALUES ('run-old', 'script-old', 1, 'sha256:x', 'project', 'workspace', 'attempt-old', 'p-rina', 'machine', '{}', 'running', NULL, 1, NULL)");
      const library = new ScriptLibrary(state.storage);
      expect(library.prompt('run-old', 0)).toBeNull();
      expect(library.closePrompts('run-old')).toEqual([]);
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'approved_script_prompts'").toArray()).toHaveLength(1);
    });
  });
});
