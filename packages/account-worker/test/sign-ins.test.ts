// A program in a workspace wants its person to sign in on a page (`src/sign-ins.ts`). The account finds the person from
// the turn or the terminal, shows them alone what to open, takes the address their browser came back to once, checks it
// against the page's own link, and hands it to that machine. The code in it is kept nowhere.
import { env, runInDurableObject } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import {
  createDeviceBinding, createRelayAuthorization, createSignedControlRequest, credentialProtocolBase64, decodeTunnelChunk, encodeTunnelChunk, RELAY_PROTOCOL_VERSION, signCredentialAuthorityGrant, signDeviceInvite,
  signRpcRequest, tunnelRequestMessageSchema,
} from '@gitspace/protocol';
import { MachineSignInReplySchema, MachineSignInSchema, RuntimeAttachInputSchema, RuntimeToolDispatchSchema, SIGN_IN_API_PATH, type MachineSignIn, type MachineSignInOutcome, type SignInSource } from '@gitspace/protocol-runtime';
import { ArtifactsCodeStore, AttachmentStore } from '@gitspace/runtime-workspace-do';
import { parse, stringify } from 'devalue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import worker from '../src/index.js';
import { lastWords, signInCommand } from '../src/sign-ins.js';
import { auditOutbox } from './fixtures/passkeys.js';
import { listComputers } from './machines.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';

// Riverbend Bakery's Storefront: Maya owns the team, Theo is an Engineer in the project, Sam is on the team and not in it.
const PROJECT = 'storefront', WORKSPACE = 'menu-ws', MACHINE = 'team-mac';
const CODE = 'code-worth-a-login';
const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const space = () => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${WORKSPACE}`);
const machineKey = new Uint8Array(32).fill(61);
const grant = signCredentialAuthorityGrant({
  version: 1, userId: env.ACCOUNT_ID, machineId: MACHINE, generation: 1, capabilities: ['space.control', 'storage.access', 'credential.access'],
  signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(machineKey)), exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(machineKey)),
}, tenantRootPrivateKey);
const PAGE = `https://login.example/authorize?${new URLSearchParams({ redirect_uri: 'http://127.0.0.1:8976/oauth/callback', state: 'state-1' })}`;
const BACK = `http://127.0.0.1:8976/oauth/callback?code=${CODE}&state=state-1`;

type Browser = { deviceId: string; post(body: object): Promise<{ status: number; value?: unknown; error?: { code: string; message: string } }>; rows(signIns?: boolean): Promise<z.infer<typeof RowSchema>[]> };
const RowSchema = z.object({ kind: z.literal('sign-in'), signIn: z.looseObject({ person: z.looseObject({ name: z.string() }), ask: z.looseObject({ id: z.string() }).nullable() }) });
const AnswerSchema = z.object({ value: z.unknown().optional(), error: z.object({ code: z.string(), message: z.string() }).optional() });

/** A signed-in browser of `principalId` (null: Maya's). */
async function browser(principalId: string | null, kind: 'browser' | 'client' = 'browser'): Promise<Browser> {
  const key = crypto.getRandomValues(new Uint8Array(32)), deviceId = crypto.randomUUID();
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind, label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://auth.test' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId, signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Laptop', boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault().enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  if (principalId !== null) await actAs(deviceId, principalId, 'member');
  const signed = (path: string, body: Uint8Array) => signRpcRequest({ deviceId, signingPrivateKey: key, method: 'POST', path, body });
  return {
    deviceId,
    async post(value) {
      const body = new TextEncoder().encode(JSON.stringify(value));
      const response = await worker.fetch(new Request(new URL(SIGN_IN_API_PATH, env.ACCOUNT_URL), { method: 'POST', body, headers: { origin: new URL(env.ACCOUNT_URL).origin, 'x-gitspace-device': signed(SIGN_IN_API_PATH, body) } }), env);
      return { status: response.status, ...AnswerSchema.parse(await response.json()) };
    },
    async rows(signIns = true) {
      const body = stringify({ v: 1, path: 'needsYou.list', input: { signIns } });
      const response = await worker.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID, 'x-gitspace-device': signed('/rpc', new TextEncoder().encode(body)) } }), env);
      const { value } = z.object({ value: z.object({ items: z.array(z.unknown()) }) }).parse(parse(await response.text()));
      return value.items.flatMap(item => RowSchema.safeParse(item).data ?? []);
    },
  };
}

let lease: { projectId: string; workspaceId: string; machineId: string; attachmentId: string; generation: number };
/** What the machine tells the account (`runtime.signIn`). */
async function tell(input: { event: 'ask'; source: SignInSource; url?: string; program?: null } | { event: 'ended'; source: SignInSource }) {
  const payload = { ...lease, ...input.event === 'ask' ? { url: PAGE, program: 'wrangler' } : {}, ...input };
  const response = await worker.fetch(new Request('https://auth.test/v1/control', { method: 'POST', body: JSON.stringify(createSignedControlRequest({ userId: env.ACCOUNT_ID, machineId: MACHINE, operation: 'runtime.signIn', payload, signingPrivateKey: machineKey })) }), env);
  return MachineSignInReplySchema.parse(z.object({ value: z.unknown() }).parse(await response.json()).value);
}
/** A command the workspace sent the machine for `principalId` (null: nobody's turn). */
async function sent(attemptId: string, principalId: string | null, more: Record<string, unknown> = {}): Promise<SignInSource> {
  await runInDurableObject(space(), (_instance, state) => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, ...lease, conversationId: 'conversation', conversationKind: 'main', taskId: 'task', requestId: attemptId, attemptId, ...principalId === null ? {} : { principal: { principalId, git: null } },
      tool: 'bash', args: { command: 'npx wrangler login' }, deadlineAt: '2099-01-01T00:00:00.000Z', replay: 'unsafe', ...more,
    });
    state.storage.sql.exec('INSERT INTO runtime_host_dispatch(id, dispatch, expires_at) VALUES (?, ?, ?)', attemptId, JSON.stringify(dispatch), Date.parse('2099-01-02T00:00:00.000Z'));
  });
  return { kind: 'command', attemptId };
}
/** The machine on the account's relay: what it was asked, and what it answers next. */
async function connected(answer: (ask: MachineSignIn) => MachineSignInOutcome) {
  const target = `/ws?role=machine&id=${MACHINE}`;
  const response = await worker.fetch(new Request(`https://relay.test${target}`, { headers: { upgrade: 'websocket', authorization: createRelayAuthorization(machineKey, target), 'x-gitspace-machine-grant': btoa(JSON.stringify(grant)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '') } }), env);
  const socket = response.webSocket;
  if (!socket) throw new Error('Expected the relay socket');
  socket.accept();
  const asked: MachineSignIn[] = [];
  const parts = new Map<string, Uint8Array[]>();
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return;
    const message = tunnelRequestMessageSchema.safeParse(JSON.parse(event.data)).data;
    if (message?.type === 'tunnel.request.start') { expect(message.path).toBe('/runtime/sign-in'); parts.set(message.requestId, []); }
    else if (message?.type === 'tunnel.request.chunk') parts.get(message.requestId)?.push(decodeTunnelChunk(message.data));
    else if (message?.type === 'tunnel.request.end') {
      const ask = MachineSignInSchema.parse(JSON.parse(new TextDecoder().decode(Uint8Array.from((parts.get(message.requestId) ?? []).flatMap(part => [...part])))));
      asked.push(ask);
      const { requestId } = message, reply = (body: object) => { socket.send(JSON.stringify({ version: RELAY_PROTOCOL_VERSION, requestId, ...body })); };
      reply({ type: 'tunnel.response.start', status: 200, headers: [['content-type', 'application/json']] });
      reply({ type: 'tunnel.response.chunk', data: encodeTunnelChunk(new TextEncoder().encode(JSON.stringify(answer(ask)))) });
      reply({ type: 'tunnel.response.end' });
    }
  });
  return { asked };
}
const waits = (ask: MachineSignIn): MachineSignInOutcome => ask.path === null ? { outcome: 'waiting' } : { outcome: 'taken', ok: true };
const idOf = async (who: Browser): Promise<string> => (await who.rows())[0]?.signIn.ask?.id ?? '';
/** Every row of every table of `stub`'s storage, as text; Cloudflare's own tables cannot be read. */
const storageText = (stub: DurableObjectStub) => runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*'").toArray()
  .map(({ name }) => JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray())).join('\n'));

/** Hands the workspace to `principalId`, from whoever holds it. */
async function held(principalId: string): Promise<void> {
  for (const holder of [env.ACCOUNT_ID, 'p-theo']) await index().releaseHandle({ workspaceId: WORKSPACE, principalId: holder });
  await index().claimHandle({ workspaceId: WORKSPACE, principalId, via: 'claim' });
}
let maya: Browser, theo: Browser, sam: Browser;
beforeEach(async () => {
  const repository = { id: 'repo', name: 'repo', description: null, defaultBranch: 'main', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.test/repo.git' };
  vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
  vi.spyOn(ArtifactsCodeStore.prototype, 'resolveRef').mockResolvedValue(null);
  vi.spyOn(ArtifactsCodeStore.prototype, 'initialCheckpoint').mockResolvedValue(null);
  await vault().bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
  await vault().registerDevice(grant);
  [maya, theo, sam] = [await browser(null), await browser('p-theo'), await browser('p-sam')];
  for (const [principalId, name] of [[env.ACCOUNT_ID, 'Maya'], ['p-theo', 'Theo'], ['p-sam', 'Sam']] as const) await vault().setPersonName(principalId, name);
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${PROJECT}`);
  const created = await authority.bootstrap({ id: PROJECT, name: 'Storefront', repositoryReference: null, baseBranch: 'main', createdBy: MACHINE });
  await index().put(created);
  await authority.setProjectLifecycle(created.revision, 'active');
  await authority.putWorkspace({ id: WORKSPACE, projectId: PROJECT, kind: 'worktree', name: 'Menu', branch: 'main', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index().putWorkspaceLocation(WORKSPACE, PROJECT);
  await index().putProjectMember({ projectId: PROJECT, principalId: 'p-theo', roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await held('p-theo');
  await listComputers([MACHINE]);
  const place = { projectId: PROJECT, workspaceId: WORKSPACE };
  await space().runtimeSnapshot(place);
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).attachMachineWorkspace(MACHINE, place);
  await runInDurableObject(space(), async (_instance, state) => {
    const unused = async (): Promise<never> => { throw new Error('Nothing is dispatched here'); };
    await new AttachmentStore(state.storage, { seal: async () => 'sealed', open: unused, dispatch: unused }).attach(RuntimeAttachInputSchema.parse({ ...place, machineId: MACHINE, generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities: [] }), true);
  });
  const attachment = (await space().runtimeAttachmentRecords(place)).find(item => item.machineId === MACHINE);
  if (!attachment) throw new Error('The fixture attached no checkout');
  lease = { ...place, machineId: MACHINE, attachmentId: attachment.attachmentId, generation: attachment.generation };
  invalidateDeviceAuthority();
});
afterEach(async () => {
  await runInDurableObject(env.RELAY.getByName(env.RELAY_NAME), async (_instance, state) => {
    for (const socket of state.getWebSockets()) socket.close(1000, 'test complete');
    await state.storage.deleteAlarm();
  });
  vi.restoreAllMocks();
});

describe('signing in from a workspace', () => {
  it('asks the turn’s person alone, opens the page, and hands the address they came back to over once; the code is kept nowhere', async () => {
    const logged: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')); });
    const relay = await connected(waits);
    const source = await sent('attempt-1', 'p-theo');
    expect(await tell({ event: 'ask', source })).toEqual({ asked: true });
    const [row] = await theo.rows();
    expect(row?.signIn).toEqual({
      person: { principalId: 'p-theo', name: 'Theo' }, workspaceId: WORKSPACE, workspace: 'Menu', machine: MACHINE, conversationId: 'conversation', terminal: null, expiresAt: expect.any(String), signsIn: true,
      ask: { id: expect.any(String), site: 'login.example', way: 'address', program: 'wrangler', command: 'npx wrangler login', why: null, opened: false },
    });
    // Maya reads whom the workspace waits for, Sam, who isn't in the project, nothing, and a page from before these rows none.
    expect((await maya.rows()).map(({ signIn }) => [signIn.person.name, signIn.ask])).toEqual([['Theo', null]]);
    expect(await sam.rows()).toEqual([]);
    expect(await theo.rows(false)).toEqual([]);
    const id = await idOf(theo);
    for (const other of [maya, sam]) for (const op of [{ op: 'open', id }, { op: 'answer', id, address: BACK }, { op: 'decline', id }]) expect(await other.post(op)).toMatchObject({ status: 404 });
    expect(relay.asked).toEqual([]);

    expect(await theo.post({ op: 'open', id })).toMatchObject({ status: 200, value: { outcome: 'open', url: PAGE } });
    expect((await theo.rows())[0]?.signIn.ask).toMatchObject({ id, opened: true });
    // Any part of the address that isn't this sign-in's is refused, and the sign-in waits on.
    for (const wrong of [BACK.replace('8976', '8977'), BACK.replace('127.0.0.1', 'localhost'), BACK.replace('/oauth/callback', '/oauth'), BACK.replace('state-1', 'state-2'), 'http://127.0.0.1:8976/oauth/callback', 'hello']) expect(await theo.post({ op: 'answer', id, address: wrong })).toMatchObject({ status: 400, error: { code: 'SIGN_IN_WRONG_ADDRESS' } });
    // Sent twice at once, it goes over once.
    const both = await Promise.all([theo.post({ op: 'answer', id, address: BACK }), theo.post({ op: 'answer', id, address: BACK })]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 410]);
    expect(both.find(({ status }) => status === 200)?.value).toEqual({ outcome: 'sent', ok: true });
    const place = { projectId: PROJECT, workspaceId: WORKSPACE, principalId: 'p-theo', address: { host: '127.0.0.1', port: 8976, path: '/oauth/callback' } };
    const asked: unknown[] = relay.asked;
    expect(asked).toEqual([{ ...place, path: null, form: null }, { ...place, path: `/oauth/callback?code=${CODE}&state=state-1`, form: null }]);
    expect(await theo.rows()).toEqual([]);
    expect(await tell({ event: 'ended', source })).toEqual({ ended: ['Sign-in at login.example: Theo sent the answer'] });

    expect((await auditOutbox()).filter(({ action }) => action.startsWith('sign-in.'))).toEqual([{ action: 'sign-in.send', actor: 'p-theo', subject: null, detail: { site: 'login.example', program: 'wrangler' }, confirmedWith: null }]);
    for (const stub of [vault(), space(), index()]) expect(await storageText(stub)).not.toContain(CODE);
    expect(logged.join('\n')).not.toContain(CODE);
  }, 60_000);

  it('asks for a terminal the person whose device opened it, and nobody for a device that isn’t the team’s', async () => {
    await connected(waits);
    expect(await tell({ event: 'ask', source: { kind: 'terminal', name: 'shell-1', deviceId: theo.deviceId } })).toEqual({ asked: true });
    expect((await theo.rows())[0]?.signIn).toMatchObject({ terminal: 'shell-1', conversationId: null, ask: { command: null, why: null } });
    // Its person closes the card after they opened the page: the terminal doesn't say when its program is done.
    const id = await idOf(theo);
    await theo.post({ op: 'open', id });
    expect(await theo.post({ op: 'decline', id })).toMatchObject({ status: 200 });
    expect(await theo.rows()).toEqual([]);
    expect((await auditOutbox()).filter(({ action }) => action.startsWith('sign-in.'))).toEqual([]);
    expect(await tell({ event: 'ask', source: { kind: 'terminal', name: 'shell-2', deviceId: sam.deviceId } })).toEqual({ refused: 'whoever opened this terminal doesn’t hold the workspace now; open a new one' });
    expect(await tell({ event: 'ask', source: { kind: 'terminal', name: 'shell-3', deviceId: 'unknown' } })).toEqual({ refused: 'nobody started this, so there is nobody to ask' });
    // Someone's own computer names no other person's device.
    await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).setMachineOwner(MACHINE, env.ACCOUNT_ID);
    expect(await tell({ event: 'ask', source: { kind: 'terminal', name: 'shell-4', deviceId: theo.deviceId } })).toEqual({ refused: 'nobody started this, so there is nobody to ask' });
  }, 60_000);

  it('takes nobody’s account into a workspace somebody else holds, neither when it asks nor after the handle went on', async () => {
    const relay = await connected(waits);
    await tell({ event: 'ask', source: await sent('attempt-1', 'p-theo') });
    const id = await idOf(theo);
    await held(env.ACCOUNT_ID);
    for (const op of [{ op: 'open', id }, { op: 'answer', id, address: BACK }]) expect(await theo.post(op)).toMatchObject({ status: 403, error: { code: 'SIGN_IN_NOT_HELD' } });
    expect(relay.asked).toEqual([]);
    expect(await tell({ event: 'ask', source: await sent('attempt-2', 'p-theo') })).toEqual({ refused: 'whoever started this doesn’t hold the workspace now' });
    // Taken back while the card waits, it goes on.
    await held('p-theo');
    expect(await theo.post({ op: 'open', id })).toMatchObject({ status: 200 });
    expect(await theo.post({ op: 'answer', id, address: BACK })).toMatchObject({ status: 200, value: { outcome: 'sent' } });
  }, 60_000);

  it('asks nobody for a turn nobody or a bot started, for a command that is over, or for a page that isn’t https', async () => {
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, sponsor_principal) VALUES ('p-bot', 'bot', 'Crumb bot', ?, 'member', 'active', ?)", Date.now(), env.ACCOUNT_ID); });
    expect(await tell({ event: 'ask', source: await sent('nightly', null) })).toEqual({ refused: 'nobody started this, so there is nobody to ask' });
    expect(await tell({ event: 'ask', source: await sent('bot', 'p-bot') })).toEqual({ refused: 'a bot started this, and a bot opens no pages' });
    expect(await tell({ event: 'ask', source: await sent('late', 'p-theo', { deadlineAt: '2026-01-01T00:00:00.000Z' }) })).toEqual({ refused: 'the command that asks is over' });
    expect(await tell({ event: 'ask', source: await sent('plain', 'p-theo'), url: 'http://login.example/' })).toEqual({ refused: 'it opens https pages only' });
    // A process outlives the call that started it.
    expect(await tell({ event: 'ask', source: await sent('process', 'p-theo', { tool: 'proc', args: { op: 'start', spec: { name: 'dev', application: 'wrangler', args: ['dev'], env: {}, pty: false, restart: 'no', persist: false, detached: false } }, deadlineAt: '2026-01-01T00:00:00.000Z' }) })).toEqual({ asked: true });
    expect((await theo.rows()).map(({ signIn }) => signIn.ask?.command)).toEqual(['wrangler dev']);
  }, 60_000);

  it('a command’s next page takes the place of its last, the same page keeps its card, and a no is for the whole command', async () => {
    await connected(waits);
    const source = await sent('attempt-1', 'p-theo');
    await tell({ event: 'ask', source });
    const first = await idOf(theo);
    // An approved script's `prompt-link` asks for it too, and doesn't know the program.
    await tell({ event: 'ask', source, program: null });
    expect((await theo.rows())[0]?.signIn.ask).toMatchObject({ id: first, program: 'wrangler' });
    await tell({ event: 'ask', source, url: `${PAGE}&again=1` });
    const second = await idOf(theo);
    expect(second).not.toBe(first);
    expect(await theo.rows()).toHaveLength(1);
    expect(await theo.post({ op: 'answer', id: first, address: BACK })).toMatchObject({ status: 404 });
    expect(await theo.post({ op: 'decline', id: second })).toMatchObject({ status: 200, value: { outcome: 'declined' } });
    expect(await tell({ event: 'ask', source })).toEqual({ refused: 'its person said no to a page of this command' });
    expect(await tell({ event: 'ended', source })).toEqual({ ended: ['Not signed in at login.example: Theo declined'] });
    expect(await tell({ event: 'ask', source: await sent('attempt-2', 'p-theo') })).toEqual({ asked: true });
  }, 60_000);

  it('ends when its command ends or after ten minutes, and takes nothing then', async () => {
    const relay = await connected(waits);
    const source = await sent('attempt-1', 'p-theo');
    await tell({ event: 'ask', source });
    const id = await idOf(theo);
    expect(await tell({ event: 'ended', source })).toEqual({ ended: ['Not signed in at login.example: Theo did not open the page before the command ended'] });
    expect(await theo.rows()).toEqual([]);
    expect(await theo.post({ op: 'answer', id, address: BACK })).toMatchObject({ status: 410, error: { code: 'SIGN_IN_OVER' } });
    await tell({ event: 'ask', source: await sent('attempt-2', 'p-theo') });
    const late = await idOf(theo);
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE attention SET detail_json = json_set(detail_json, '$.expiresAt', '2026-01-01T00:00:00.000Z') WHERE kind = 'sign-in'"); });
    expect(await theo.rows()).toEqual([]);
    for (const op of [{ op: 'open', id: late }, { op: 'answer', id: late, address: BACK }]) expect(await theo.post(op)).toMatchObject({ status: 410, error: { code: 'SIGN_IN_EXPIRED' } });
    expect(relay.asked).toEqual([]);
  }, 60_000);

  it('opens no page once the program stopped waiting or another holds its port, and says what to do', async () => {
    let now: MachineSignInOutcome = { outcome: 'gone' };
    await connected(() => now);
    for (const [outcome, code] of [['gone', 'SIGN_IN_STOPPED'], ['elsewhere', 'SIGN_IN_ELSEWHERE'], ['restart', 'SIGN_IN_RESTART']] as const) {
      now = { outcome };
      await tell({ event: 'ask', source: await sent(`attempt-${outcome}`, 'p-theo') });
      expect(await theo.post({ op: 'open', id: await idOf(theo) })).toMatchObject({ error: { code } });
      expect(await theo.rows()).toEqual([]);
    }
    now = { outcome: 'taken', ok: false };
    const source = await sent('attempt-no', 'p-theo');
    await tell({ event: 'ask', source });
    expect(await theo.post({ op: 'answer', id: await idOf(theo), address: BACK })).toMatchObject({ status: 200, value: { outcome: 'sent', ok: false } });
    expect(await tell({ event: 'ended', source })).toEqual({ ended: ['Not signed in at login.example: the program did not accept the answer'] });
  }, 60_000);

  it('keeps the sign-in open while its machine can’t be reached', async () => {
    await tell({ event: 'ask', source: await sent('attempt-1', 'p-theo') });
    const id = await idOf(theo);
    expect(await theo.post({ op: 'answer', id, address: BACK })).toMatchObject({ status: 502, error: { code: 'SIGN_IN_UNREACHABLE' } });
    await connected(waits);
    expect(await theo.post({ op: 'answer', id, address: BACK })).toMatchObject({ status: 200, value: { outcome: 'sent' } });
  }, 60_000);

  it('ends once the program has the answer, also when the audit can’t be written', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await connected(waits);
    const source = await sent('attempt-1', 'p-theo');
    await tell({ event: 'ask', source });
    const id = await idOf(theo);
    await runInDurableObject(vault(), instance => { Object.assign(instance, { appendAccountAudit: () => { throw new Error('The audit log is full'); } }); });
    expect(await theo.post({ op: 'answer', id, address: BACK })).toMatchObject({ status: 200, value: { outcome: 'sent', ok: true } });
    expect(await theo.rows()).toEqual([]);
    expect(await tell({ event: 'ended', source })).toEqual({ ended: ['Sign-in at login.example: Theo sent the answer'] });
    expect(logged.mock.calls.flat().join('\n')).toContain('audit_append_failed');
  }, 60_000);

  it('a page that doesn’t answer the program is a page to open: its card outlives the command, and opening it signs nobody in', async () => {
    const source = await sent('attempt-1', 'p-theo'), url = 'https://github.example/storefront/pull/7';
    await tell({ event: 'ask', source, url });
    const id = await idOf(theo);
    expect((await theo.rows())[0]?.signIn).toMatchObject({ signsIn: false, ask: { way: 'none' } });
    // `gh pr view --web` is over as soon as it asked.
    expect(await tell({ event: 'ended', source })).toEqual({ ended: ['Page at github.example: Theo has not opened it yet; the card stays for ten minutes'] });
    expect(await theo.post({ op: 'open', id })).toMatchObject({ value: { outcome: 'open', url } });
    expect(await theo.post({ op: 'answer', id, address: BACK })).toMatchObject({ status: 400, error: { code: 'SIGN_IN_NO_ANSWER' } });
    expect(await theo.post({ op: 'decline', id })).toMatchObject({ status: 200 });
    expect(await theo.rows()).toEqual([]);
    // One that still runs reads how it went, as after a no.
    for (const [attempt, ops, line] of [['attempt-2', ['open', 'decline'], 'Theo opened it'], ['attempt-3', ['decline'], 'Theo did not want to open it']] as const) {
      const running = await sent(attempt, 'p-theo');
      await tell({ event: 'ask', source: running, url });
      const asked = await idOf(theo);
      for (const op of ops) await theo.post({ op, id: asked });
      expect(await tell({ event: 'ended', source: running })).toEqual({ ended: [`Page at github.example: ${line}`] });
    }
    expect((await auditOutbox()).filter(({ action }) => action.startsWith('sign-in.'))).toEqual([]);
  }, 60_000);

  it('hands over an answer the page posts as a form, with the form’s own state', async () => {
    const relay = await connected(waits), source = await sent('attempt-1', 'p-theo'), address = 'http://localhost:8400/';
    await tell({ event: 'ask', source, url: `https://login.example/authorize?${new URLSearchParams({ redirect_uri: address, response_mode: 'form_post', state: 'state-1' })}` });
    const id = await idOf(theo);
    expect((await theo.rows())[0]?.signIn.ask).toMatchObject({ way: 'form' });
    expect(await theo.post({ op: 'open', id })).toMatchObject({ status: 200 });
    for (const wrong of [{ address }, { address, form: `code=${CODE}&state=state-2` }, { address: 'http://localhost:8401/', form: `code=${CODE}&state=state-1` }]) expect(await theo.post({ op: 'answer', id, ...wrong })).toMatchObject({ status: 400, error: { code: 'SIGN_IN_WRONG_ADDRESS' } });
    expect(await theo.post({ op: 'answer', id, address, form: `code=${CODE}&state=state-1` })).toMatchObject({ status: 200, value: { outcome: 'sent', ok: true } });
    expect(relay.asked.at(-1)).toMatchObject({ path: '/', form: `code=${CODE}&state=state-1` });
    expect(await storageText(vault())).not.toContain(CODE);
  }, 60_000);

  it('takes nothing from an API client, another site, or a browser with no signature', async () => {
    await held(env.ACCOUNT_ID);
    await tell({ event: 'ask', source: await sent('attempt-1', null, { principal: { principalId: env.ACCOUNT_ID, git: null } }) });
    const id = await idOf(maya), client = await browser(null, 'client');
    invalidateDeviceAuthority();
    expect((await client.post({ op: 'open', id })).status).toBe(403);
    const body = JSON.stringify({ op: 'open', id });
    const post = (headers: Record<string, string>) => worker.fetch(new Request(new URL(SIGN_IN_API_PATH, env.ACCOUNT_URL), { method: 'POST', body, headers }), env);
    expect((await post({ origin: 'https://login.example' })).status).toBe(403);
    expect((await post({ origin: new URL(env.ACCOUNT_URL).origin })).status).toBe(401);
  }, 60_000);
});

describe('what the card says an agent did', () => {
  it('names the command, script or process', () => {
    expect(signInCommand({ tool: 'bash', args: { command: 'aws sso login' } })).toBe('aws sso login');
    expect(signInCommand({ tool: 'proc', args: { op: 'restart', name: 'dev' } })).toBe('dev');
    expect(signInCommand({ tool: 'read', args: { path: 'README.md' } })).toBeNull();
  });
  it('quotes the agent’s last words of this turn, one paragraph on one line', () => {
    const say = (role: 'user' | 'assistant', text: string) => ({ id: crypto.randomUUID(), role, content: [{ type: 'text' as const, text }], createdAt: '2026-12-26T00:00:00.000Z' });
    expect(lastWords([say('user', 'Deploy it'), say('assistant', 'The build passed.\n\nTo deploy the menu,\nI need you to sign in to Cloudflare.')])).toBe('To deploy the menu, I need you to sign in to Cloudflare.');
    expect(lastWords([say('assistant', 'An earlier turn.'), say('user', 'Deploy it')])).toBeNull();
    expect(lastWords([say('assistant', 'a'.repeat(400))])).toHaveLength(280);
  });
});
