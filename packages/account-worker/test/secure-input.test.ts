import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, encodeStepUpProof, passkeyChallengePayload, signDeviceInvite, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { env, exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { browserBase64, RuntimeAskSecureInputArgumentsSchema, RuntimeFillSecretArgumentsSchema, SECURE_INPUT_API_PATH, SECURE_INPUT_ID, signRuntimeAccountBrowserAuthorization, signRuntimeBrowserAuthorityCertificate, type RuntimeBrowserHolder, type RuntimeProjectBrowserSettings, type RuntimeSecureFillResult, type RuntimeSecureInputQuestion } from '@gitspace/protocol-runtime';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { BrowserChannel } from '../src/browser-cdp.js';
import { CdpBrowserShim } from '../src/browser-shim.js';
import { BrowserSessionDO } from '../src/browser-session.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { BROWSER_GROUP_ROWS, createRuntimeBrowserAuthority, type RuntimeBrowserAuthorityOptions } from '../src/runtime-browser.js';
import { autofillSecret, type SecureInputRecord } from '../src/secure-input.js';
import type { ActingPerson } from '../src/acting-person.js';
import { hostedBrowserRelay } from './fixtures/hosted-browser-relay.js';
import { browser, enrollPasskey, passkeyChallenge, passkeyProof, type TestBrowser } from './fixtures/passkeys.js';
import { softwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { CredentialVaultDO } from '../src/application.js';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';

afterEach(() => { vi.restoreAllMocks(); });

/** The value a person types: no answer, record, log, frame or command but the fill itself may carry it. */
const TYPED = 'hunter2-correct-horse-battery';
const pairingId = '00000000-0000-4000-8000-0000000000c1', groupId = '00000000-0000-4000-8000-0000000000c2', cloudGroupId = '00000000-0000-4000-8000-0000000000c3';
const unused = async (): Promise<never> => { throw new Error('Unexpected call'); };

// ── Asking: the request the account records for the agent's call ──

/** The browser authority ask_secure_input asks: one Chrome ("Studio desktop", `chrome`), the workspace's group there
 * with a GitHub sign-in tab, the cloud browser's tabs, GitHub approved, and the vault's records. */
async function asking(chrome: Partial<RuntimeProjectBrowserSettings['browsers'][number]> = {}) {
  const data = new Map<string, unknown>();
  const storage: RuntimeBrowserAuthorityOptions['storage'] = {
    async get(key) { return data.get(key); }, async put(key, value) { data.set(key, value); }, async delete(key) { return data.delete(key); },
    async list({ prefix }) { return new Map([...data].filter(([key]) => key.startsWith(prefix))); },
    async transaction(change) { return change(storage); },
  };
  await storage.put(`${BROWSER_GROUP_ROWS}${groupId}`, { pairingId, browser: 'Studio desktop', groupId, groupName: 'Workspace', origins: ['github.com'], expiresAt: '2026-12-25T12:00:00.000Z', reportedAt: '2026-11-19T10:00:00.000Z',
    tabs: [{ targetId: 'sign-in', url: 'https://github.com/login', title: 'Sign in to GitHub', addedBy: 'agent', site: null, usable: true }, { targetId: 'gitlab', url: 'https://gitlab.com/users/sign_in', title: 'GitLab', addedBy: 'you', site: 'gitlab.com', usable: true }], held: [] });
  await storage.put('runtime.browser.account.group:cloud', cloudGroupId);
  const settings: RuntimeProjectBrowserSettings = { projectId: 'project', revision: 1, defaultPairingId: pairingId, browsers: [{ pairingId, generation: 1, name: 'Studio desktop', note: '', connected: true, approved: true, takeover: true, powers: [], powersSupported: true, secureInput: true, owner: null, yours: false, canApprove: false, unavailable: null, ...chrome }] };
  const recorded: Omit<SecureInputRecord, 'state'>[] = [];
  const held: RuntimeBrowserHolder[] = [];
  const authority = createRuntimeBrowserAuthority({ storage, identity: { projectId: 'project', workspaceId: 'workspace' }, selectExecution: unused, siteApprovers: async () => null, sitesInChrome: async (_owner, sites) => [...sites], approvedSites: async () => ({ sites: [{ pattern: 'github.com', level: 'full' }], source: { kind: 'repository', commit: null } }), groupName: async () => 'Workspace', drive: () => { throw new Error('No drive'); }, fromMachine: unused, services: async () => [], testPeople: async () => [], comments: { personName: unused, announce: unused }, skillCommit: unused, secret: unused,
    env: {
      ACCOUNT_ID: 'account', ACCOUNT_URL: 'https://account.example', RELAY_NAME: 'relay',
      CREDENTIALS: { getByName: () => ({ secureInputRecord(record: Omit<SecureInputRecord, 'state'>) { recorded.push(record); } }) },
      ACCOUNT_STATE: { getByName: () => ({ certifyBrowserAuthority: unused }) },
      FLEET_CATALOG: { getByName: () => ({ getMachine: async () => null }) },
      RELAY: { getByName: () => ({ browserRelayPlacement: unused, browserRelayExecute: unused, browserRelaySecureFill: unused, browserRelayProjectSettings: async () => settings, browserCaptureShares: unused, browserCaptureShareCreate: unused, browserCaptureShareRevoke: unused, browserRelayPowers: unused, browserRelayEverything: unused, browserRelayOwnerRefusal: async () => null, browserShareMadeBy: unused }) },
      BROWSER_SESSION: { getByName: () => ({ execute: unused, preview: unused, closeTab: unused, captureStart: unused, captureStop: unused, holders: async () => held, takeOver: unused, resume: unused, secureFill: unused,
        async overview() { return { tabs: [{ targetId: 'login', url: 'https://accounts.example.com/login?next=1', title: 'Log in' }], running: 0, held }; } }) },
    },
    runtime: () => ({ harness: { snapshot: unused }, browserConversation: async () => ({ id: 'main', root: true, tools: null }), browserEvent: unused, attachments: { list: () => [], execute: unused } }), use: async () => ({ actor: 'account', holders: [] }) });
  const ask = (args: object) => authority.secureInput({ conversationId: 'main', questionId: 'question-1', callId: 'call-1', args: RuntimeAskSecureInputArgumentsSchema.parse({ kind: 'password', purpose: 'Sign in to GitHub as octocat', selector: '#password', ...args }) });
  return { ask, recorded };
}

test('a request names the tab and its origin, is recorded for its question with a random id, and links only that id', async () => {
  const f = await asking();
  const request = await f.ask({ source: 'relay', targetId: 'sign-in', origin: 'https://github.com' });
  expect(request).toMatchObject({ source: 'chrome', pairingId, browser: 'Chrome "Studio desktop"', groupId, targetId: 'sign-in', title: 'Sign in to GitHub', workspace: 'Workspace', origin: 'https://github.com', selector: '#password', kind: 'password', purpose: 'Sign in to GitHub as octocat', callId: 'call-1' });
  expect(request.requestId).toMatch(SECURE_INPUT_ID);
  expect(request.url).toBe(`https://account.example/secure-input/${request.requestId}`);
  expect(Date.parse(request.expiresAt) - Date.parse(request.askedAt)).toBe(15 * 60_000);
  expect(f.recorded).toEqual([{ id: request.requestId, projectId: 'project', workspaceId: 'workspace', conversationId: 'main', questionId: 'question-1', request }]);
  // Each request gets its own id.
  expect((await f.ask({ source: 'relay', targetId: 'sign-in', origin: 'https://github.com' })).requestId).not.toBe(request.requestId);
  // The cloud browser's tab, by the origin it shows now.
  expect(await f.ask({ source: 'headless', targetId: 'login', origin: 'https://accounts.example.com' })).toMatchObject({ source: 'cloud', pairingId: null, browser: 'Cloud browser', groupId: cloudGroupId, title: 'Log in' });
});

test('a tab elsewhere than the origin, a site the workspace has not approved, or an extension that cannot fill is refused before anything is recorded', async () => {
  const f = await asking();
  await expect(f.ask({ source: 'relay', targetId: 'sign-in', origin: 'https://github.com:8443' })).rejects.toThrow('Tab sign-in shows https://github.com, not https://github.com:8443');
  await expect(f.ask({ source: 'relay', targetId: 'gitlab', origin: 'https://gitlab.com' })).rejects.toThrow('gitlab.com is not open to you on Chrome');
  await expect((await asking({ secureInput: false })).ask({ source: 'relay', targetId: 'sign-in', origin: 'https://github.com' })).rejects.toThrow('update the extension (5.14 or later)');
  await expect((await asking({ connected: false })).ask({ source: 'relay', targetId: 'sign-in', origin: 'https://github.com' })).rejects.toThrow('is offline');
  expect(f.recorded).toEqual([]);
});

// ── Autofill: fill_secret fills a stored secret under its rule, and no one is asked ──

/** The value GitSpace stores: nothing but the fill itself may carry it. */
const STORED = 'stored-github-password-7f3a9c';
/** A project ("Crumb") and its workspace with a cloud tab on GitHub's sign-in and one on GitLab's; a project secret
 * GITHUB_PASSWORD whose rule fills it by browser autofill on github.com for Leads and Engineers, only while holding; an
 * Engineer who holds the workspace (`holder`), an Engineer who does not (`away`) and a Designer. `fill(actor, args)`
 * is fill_secret as the workspace runs it for a conversation acting as `actor`; `filled` the values the cloud browser
 * was given. */
async function autofilling() {
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  const projectId = `project-${crypto.randomUUID()}`, workspaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const project = await authority.bootstrap({ id: projectId, name: 'Crumb', repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  await index.put(await authority.setProjectLifecycle(project.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [workspaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Sign-in', branch: kind === 'base' ? 'main' : 'sign-in', phase: kind === 'base' ? null : 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await index.putWorkspaceLocation(id, projectId);
  }
  const people = { holder: `p-engineer-${crypto.randomUUID()}`, away: `p-engineer-${crypto.randomUUID()}`, designer: `p-designer-${crypto.randomUUID()}` };
  await runInDurableObject(vault, (_instance, state) => {
    for (const principalId of Object.values(people)) state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES (?, 'person', ?, ?, 'member', 'active')", principalId, principalId, Date.now());
  });
  for (const [principalId, roleId] of [[people.holder, 'engineer'], [people.away, 'engineer'], [people.designer, 'designer']]) await index.putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await index.claimHandle({ workspaceId, principalId: people.holder, via: 'claim' });
  const secrets = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
  await secrets.bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(72)) });
  await secrets.put({ projectId, name: 'GITHUB_PASSWORD', value: STORED, updatedBy: env.ACCOUNT_ID });
  const roleIds = (await index.projectRoles()).map((role) => role.roleId);
  await secrets.setRule({ target: { scope: 'project', projectId, name: 'GITHUB_PASSWORD' }, roleIds, updatedBy: env.ACCOUNT_ID,
    rule: { accountRoles: [], projectRoles: [{ projectId, roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'autofill', origins: ['github.com'] }, shellForbidden: false } });
  const data = new Map<string, unknown>([['runtime.browser.account.group:cloud', cloudGroupId]]);
  const storage: RuntimeBrowserAuthorityOptions['storage'] = {
    async get(key) { return data.get(key); }, async put(key, value) { data.set(key, value); }, async delete(key) { return data.delete(key); },
    async list({ prefix }) { return new Map([...data].filter(([key]) => key.startsWith(prefix))); },
    async transaction(change) { return change(storage); },
  };
  const tabs = [{ targetId: 'sign-in', url: 'https://github.com/login', title: 'Sign in to GitHub' }, { targetId: 'gitlab', url: 'https://gitlab.com/users/sign_in', title: 'GitLab' }];
  const filled: unknown[] = [];
  /** What the cloud browser answers each fill (`answer` changes it). */
  let browserAnswer: RuntimeSecureFillResult = { filled: true };
  let actor: ActingPerson = { principalId: SYSTEM_ACTOR, via: null, deviceId: null, turnId: null, system: true };
  const browser = createRuntimeBrowserAuthority({ storage, identity: { projectId, workspaceId }, selectExecution: unused, siteApprovers: async () => null, sitesInChrome: async (_owner, sites) => [...sites], approvedSites: async () => ({ sites: [], source: { kind: 'repository', commit: null } }), groupName: async () => 'Sign-in', drive: () => { throw new Error('No drive'); }, fromMachine: unused, services: async () => [], testPeople: async () => [], comments: { personName: unused, announce: unused }, skillCommit: unused,
    secret: (input) => autofillSecret(env, { actor, projectId, workspaceId, name: input.name, origin: input.origin }),
    env: {
      ACCOUNT_ID: env.ACCOUNT_ID, ACCOUNT_URL: env.ACCOUNT_URL, RELAY_NAME: 'relay',
      ACCOUNT_STATE: { getByName: () => ({ certifyBrowserAuthority: unused }) },
      FLEET_CATALOG: { getByName: () => ({ getMachine: async () => null }) },
      BROWSER_SESSION: { getByName: () => ({ execute: unused, preview: unused, closeTab: unused, captureStart: unused, captureStop: unused, holders: async () => [], takeOver: unused, resume: unused,
        async overview() { return { tabs, running: 0, held: [] }; },
        async secureFill(input) { filled.push(input); return browserAnswer; } }) },
    },
    runtime: () => ({ harness: { snapshot: unused }, browserConversation: async () => ({ id: 'main', root: true, tools: null }), browserEvent: unused, attachments: { list: () => [], execute: unused } }), use: async () => ({ actor: env.ACCOUNT_ID, holders: [] }) });
  const fill = (as: ActingPerson, args: object = {}) => {
    actor = as;
    return browser.fillSecret({ conversationId: 'main', args: RuntimeFillSecretArgumentsSchema.parse({ secret: 'GITHUB_PASSWORD', source: 'headless', targetId: 'sign-in', origin: 'https://github.com', selector: '#password', ...args }) });
  };
  /** The account audit log's rows since `from`. */
  const audited = async (from: string) => {
    await vault.forwardAudit();
    return (await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 })).rows;
  };
  return { projectId, workspaceId, people, filled, fill, audited, secrets, roleIds, answer: (next: RuntimeSecureFillResult) => { browserAnswer = next; } };
}
/** A person's turn, started in GitSpace or through their MCP client (`via`). */
function turnOf(principalId: string, via: string | null = null): ActingPerson {
  return { principalId, via, deviceId: via === null ? null : 'client-device', turnId: 'turn', system: false };
}

test('fill_secret fills a stored secret with no passkey when its rule fills it by browser autofill on the tab\'s site; a person\'s MCP client acts as them; the value is in no result, log or audit row', async () => {
  const f = await autofilling();
  const stepUp = vi.spyOn(CredentialVaultDO.prototype, 'consumeStepUp');
  const lines: unknown[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args); });
  const from = new Date().toISOString();
  const result = await f.fill(turnOf(f.people.holder, 'Claude Code'));
  expect(result).toEqual({ secret: 'GITHUB_PASSWORD', origin: 'https://github.com' });
  expect(f.filled).toEqual([{ projectId: f.projectId, workspaceId: f.workspaceId, targetId: 'sign-in', origin: 'https://github.com', field: { selector: '#password' }, value: STORED }]);
  expect(stepUp).not.toHaveBeenCalled();
  const rows = await f.audited(from);
  expect(rows.map(({ action, actor, via, viaDevice, projectId, workspaceId, detail }) => ({ action, actor, via, viaDevice, projectId, workspaceId, detail }))).toEqual([{
    action: 'secret.use', actor: f.people.holder, via: 'Claude Code', viaDevice: 'client-device', projectId: f.projectId, workspaceId: f.workspaceId,
    detail: { name: 'GITHUB_PASSWORD', scope: 'project', channel: 'autofill', autofill: 'https://github.com' },
  }]);
  expect(JSON.stringify([result, rows, lines])).not.toContain(STORED);
});

test('fill_secret is refused before anything is filled or delivered: on another site, for another role, for an Engineer who does not hold the workspace, and in a turn no person started', async () => {
  const f = await autofilling();
  const from = new Date().toISOString();
  await expect(f.fill(turnOf(f.people.holder), { targetId: 'gitlab', origin: 'https://gitlab.com' })).rejects.toThrow('GITHUB_PASSWORD’s rule fills it only on github.com, not gitlab.com');
  await expect(f.fill(turnOf(f.people.designer))).rejects.toThrow(`${f.people.designer}’s project role in Crumb (Designer) can’t use GITHUB_PASSWORD`);
  await expect(f.fill(turnOf(f.people.away))).rejects.toThrow(`GITHUB_PASSWORD’s rule allows it only while holding the workspace, and ${f.people.away} doesn’t hold it`);
  await expect(f.fill({ principalId: SYSTEM_ACTOR, via: null, deviceId: null, turnId: null, system: true })).rejects.toThrow('No person started this turn, so GitSpace fills no secret in it');
  expect(f.filled).toEqual([]);
  expect((await f.audited(from)).filter((row) => row.action === 'secret.use')).toEqual([]);
});

test('fill_secret whose fill the browser refuses fails saying why, returns no value and writes no secret.use row', async () => {
  const f = await autofilling();
  f.answer({ refused: 'The tab shows https://evil.example, not https://github.com' });
  const from = new Date().toISOString();
  const failed = await f.fill(turnOf(f.people.holder)).then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error));
  expect(failed).toBe('GitSpace did not fill GITHUB_PASSWORD: The tab shows https://evil.example, not https://github.com');
  expect(f.filled).toHaveLength(1);
  expect((await f.audited(from)).filter((row) => row.action === 'secret.use')).toEqual([]);
});

test('an ask whose rule a Lead set to browser autofill is offered as Save as secret on its site; the value saved there is the holder\'s own, and fill_secret fills it for them alone', async () => {
  const f = await autofilling();
  const person = await signedIn();
  await actAs(person.deviceId, f.people.holder, 'member');
  // The member has no passkey of their own: the account's recovery key confirms each step.
  const post = async (body: PageBody) => {
    const view = await passkeyChallenge(person.phone, body.op === 'view' ? 'secure-input.open' : 'secure-input.answer', [body.id]);
    if (!view.required) throw new Error('Step-up expected');
    return page(body, person.phone, encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: credentialProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), tenantRootPrivateKey)) } }));
  };
  const spaces = workspace();
  await f.secrets.setAsk({ projectId: f.projectId, name: 'GITHUB_TOKEN', description: 'Your GitHub token', holderRoles: ['lead', 'engineer'], updatedBy: env.ACCOUNT_ID });
  await f.secrets.setAsk({ projectId: f.projectId, name: 'FIGMA_TOKEN', description: 'Your Figma token', holderRoles: ['lead', 'engineer'], updatedBy: env.ACCOUNT_ID });
  await f.secrets.setAskRule({ projectId: f.projectId, name: 'GITHUB_TOKEN', roleIds: f.roleIds, updatedBy: env.ACCOUNT_ID,
    rule: { accountRoles: [], projectRoles: [{ projectId: f.projectId, roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'autofill', origins: ['github.com'] }, shellForbidden: false } });
  const asked = await request(person.vault, 'https://github.com', 15 * 60_000, { projectId: f.projectId, workspaceId: f.workspaceId });
  // Only the ask that autofills on github.com is offered; FIGMA_TOKEN keeps its starting rule (a shell).
  expect((await post({ op: 'view', id: asked.id })).json).toMatchObject({ value: { asks: [{ name: 'GITHUB_TOKEN', description: 'Your GitHub token' }] } });
  expect(await post({ op: 'submit', id: asked.id, value: TYPED, save: false, saveAs: 'FIGMA_TOKEN' })).toMatchObject({ status: 400, json: { error: { code: 'SECURE_INPUT_SAVE_AS_UNKNOWN' } } });
  expect(spaces.fill).not.toHaveBeenCalled();
  const submitted = await post({ op: 'submit', id: asked.id, value: TYPED, save: false, saveAs: 'GITHUB_TOKEN' });
  expect(submitted.json).toEqual({ status: 'ok', value: { outcome: 'provided', saved: false, savedAs: 'GITHUB_TOKEN' } });
  expect(await f.secrets.listPersonal(f.people.holder, [f.projectId])).toMatchObject([{ name: 'FIGMA_TOKEN', value: null }, { name: 'GITHUB_TOKEN', value: { revision: 1 } }]);
  expect(JSON.stringify(await person.vault.siteCredentialAudit())).not.toContain(TYPED);
  // The holder's next turn fills their own value with no passkey; the other Engineer has none of their own.
  expect(await f.fill(turnOf(f.people.holder), { secret: 'GITHUB_TOKEN' })).toEqual({ secret: 'GITHUB_TOKEN', origin: 'https://github.com' });
  expect(f.filled.map((fill) => z.object({ value: z.string() }).parse(fill).value)).toEqual([TYPED]);
  await expect(f.fill(turnOf(f.people.away), { secret: 'GITHUB_TOKEN' })).rejects.toThrow('No secret GITHUB_TOKEN reaches this workspace');
});

// ── The page: a signed-in GitSpace browser answers a request once, after a passkey step-up ──

/** The vault, and a browser device of this account enrolled as GitSpace's sign-in does. */
async function enrolledPhone(): Promise<{ vault: DurableObjectStub<CredentialVaultDO>; phone: TestBrowser }> {
  const signingPrivateKey = crypto.getRandomValues(new Uint8Array(32));
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(72)) });
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write'], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signingPrivateKey)), label: 'Phone', boundAt: Date.now(), signingPrivateKey });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  return { vault, phone: { deviceId: binding.deviceId, key: signingPrivateKey } };
}
/** A browser device of this account, enrolled as GitSpace's sign-in does, and the account's passkey (enrolled from a
 * full-access browser). `post` signs the page's requests with the device and confirms opening and answering with the
 * passkey; `bare` sends them with only the step-up given. */
async function signedIn() {
  const { vault, phone } = await enrolledPhone();
  const passkey = await softwareAuthenticator();
  expect((await enrollPasskey(await browser(), passkey)).status).toBe(200);
  return {
    vault, deviceId: phone.deviceId, phone, passkey,
    post: async (body: PageBody) => page(body, phone, body.op === 'decline' ? null : await passkeyProof(phone, passkey, { purpose: body.op === 'view' ? 'secure-input.open' : 'secure-input.answer', targets: [body.id] })),
    bare: (body: PageBody, stepUp: string | null) => page(body, phone, stepUp),
  };
}
type PageBody = Record<string, unknown> & { op: string; id: string };
/** One request from the secure-input page: its status and JSON answer, and the answer's text. */
async function page(body: object, signer: TestBrowser | null, stepUp: string | null = null) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const headers: Record<string, string> = { origin: new URL(env.ACCOUNT_URL).origin, 'content-type': 'application/json' };
  if (signer) headers['x-gitspace-device'] = signRpcRequest({ deviceId: signer.deviceId, signingPrivateKey: signer.key, method: 'POST', path: SECURE_INPUT_API_PATH, body: bytes });
  if (stepUp) headers[STEP_UP_HEADER] = stepUp;
  const response = await exports.default.fetch(new Request(new URL(SECURE_INPUT_API_PATH, env.ACCOUNT_URL), { method: 'POST', body: bytes, headers }));
  const text = await response.text();
  return { status: response.status, text, json: z.looseObject({}).parse(JSON.parse(text)) };
}
/** A request the agent made of tab `form` of the cloud browser, as the vault keeps it; `expiresIn` from now; in
 * `place`, by default a fresh workspace of project `project`. */
async function request(vault: DurableObjectStub<CredentialVaultDO>, origin = 'https://accounts.example.com', expiresIn = 15 * 60_000, place = { projectId: 'project', workspaceId: `workspace-${crypto.randomUUID()}` }): Promise<SecureInputRecord> {
  const id = browserBase64(crypto.getRandomValues(new Uint8Array(32))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
  const now = Date.now();
  const asked: RuntimeSecureInputQuestion = { requestId: id, url: `${env.ACCOUNT_URL}/secure-input/${id}`, source: 'cloud', pairingId: null, browser: 'Cloud browser', groupId: cloudGroupId, targetId: 'form', title: 'Log in', workspace: 'Workspace', origin, selector: '#password', kind: 'password', purpose: 'Log in as octocat', expiresAt: new Date(now + expiresIn).toISOString(), callId: 'call', askedAt: new Date(now).toISOString() };
  const record = { id, ...place, conversationId: 'main', questionId: `question-${id.slice(0, 6)}`, request: asked };
  await vault.secureInputRecord(record);
  return { ...record, state: 'open' };
}
/** The workspace as the page reaches it: its question open (`open`), and what its fill did. */
function workspace(open = true, fill: { filled: true } | { refused: string } = { filled: true }) {
  return {
    open: vi.spyOn(SpaceAuthorityDO.prototype, 'secureInputOpen').mockResolvedValue(open),
    fill: vi.spyOn(SpaceAuthorityDO.prototype, 'secureInputFill').mockResolvedValue(fill),
    declined: vi.spyOn(SpaceAuthorityDO.prototype, 'secureInputDeclined').mockResolvedValue(undefined),
  };
}

test('the page needs a signed-in GitSpace browser of this account: unsigned or unknown devices read nothing', async () => {
  const person = await signedIn();
  const asked = await request(person.vault);
  const spaces = workspace();
  expect((await page({ op: 'view', id: asked.id }, null)).status).toBe(401);
  // A device another account enrolled is unknown here.
  expect((await page({ op: 'view', id: asked.id }, { deviceId: crypto.randomUUID(), key: crypto.getRandomValues(new Uint8Array(32)) })).status).toBe(401);
  expect((await page({ op: 'submit', id: asked.id, value: TYPED, save: false }, { deviceId: crypto.randomUUID(), key: crypto.getRandomValues(new Uint8Array(32)) })).status).toBe(401);
  expect(spaces.fill).not.toHaveBeenCalled();
  const viewed = await person.post({ op: 'view', id: asked.id });
  expect(viewed.status).toBe(200);
  expect(viewed.json).toEqual({ status: 'ok', value: { id: asked.id, state: 'open', workspace: 'Workspace', purpose: 'Log in as octocat', origin: 'https://accounts.example.com', kind: 'password', source: 'cloud', browser: 'Cloud browser', title: 'Log in', expiresAt: asked.request.expiresAt, saved: [], asks: [] } });
  expect((await person.post({ op: 'view', id: 'x'.repeat(43) })).status).toBe(404);
});

test('opening or answering a request takes a passkey step-up naming that request and action, once; declining takes none', async () => {
  const person = await signedIn();
  const asked = await request(person.vault);
  const other = await request(person.vault);
  const spaces = workspace();
  expect(await person.bare({ op: 'view', id: asked.id }, null)).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_REQUIRED' } } });
  expect(await person.bare({ op: 'submit', id: asked.id, value: TYPED, save: false }, null)).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_REQUIRED' } } });
  // A step-up for another request, or for opening when answering, confirms nothing.
  const openOther = await passkeyProof(person.phone, person.passkey, { purpose: 'secure-input.open', targets: [other.id] });
  expect(await person.bare({ op: 'view', id: asked.id }, openOther)).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_INVALID' } } });
  const open = await passkeyProof(person.phone, person.passkey, { purpose: 'secure-input.open', targets: [asked.id] });
  expect(await person.bare({ op: 'submit', id: asked.id, value: TYPED, save: false }, open)).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_INVALID' } } });
  expect(await person.bare({ op: 'view', id: asked.id }, open)).toMatchObject({ status: 200, json: { value: { state: 'open' } } });
  expect(await person.bare({ op: 'view', id: asked.id }, open)).toMatchObject({ status: 403, json: { error: { code: 'STEP_UP_USED' } } });
  expect(spaces.fill).not.toHaveBeenCalled();
  expect(await person.bare({ op: 'decline', id: asked.id }, null)).toMatchObject({ status: 200, json: { value: { outcome: 'declined' } } });
});

test('a submit fills once: a second answer, an expired request and a closed question are refused, and nothing the account keeps or answers holds the value', async () => {
  const person = await signedIn();
  const asked = await request(person.vault);
  const spaces = workspace();
  const submitted = await person.post({ op: 'submit', id: asked.id, value: TYPED, save: false });
  expect(submitted.json).toEqual({ status: 'ok', value: { outcome: 'provided', saved: false, savedAs: null } });
  expect(spaces.fill).toHaveBeenCalledOnce();
  expect(spaces.fill.mock.calls[0]?.[1]).toMatchObject({ id: asked.id, questionId: asked.questionId });
  expect(spaces.fill.mock.calls[0]?.[2]).toBe(TYPED);
  // Used: the second answer, and a view, say so.
  const again = await person.post({ op: 'submit', id: asked.id, value: TYPED, save: false });
  expect(again).toMatchObject({ status: 410, json: { error: { code: 'SECURE_INPUT_USED' } } });
  expect((await person.post({ op: 'view', id: asked.id })).json).toMatchObject({ value: { state: 'used' } });
  expect(spaces.fill).toHaveBeenCalledOnce();
  // Save was off: nothing is kept for the origin; the audit names the fill, never the value.
  expect(await person.vault.siteCredentials('https://accounts.example.com', 'password')).toEqual([]);
  const audit = await person.vault.siteCredentialAudit();
  expect(audit[0]).toMatchObject({ event: 'filled', origin: 'https://accounts.example.com', requestId: asked.id, deviceId: person.deviceId, principalId: env.ACCOUNT_ID, credentialId: null });
  expect(JSON.stringify(audit)).not.toContain(TYPED);
  expect(submitted.text + again.text).not.toContain(TYPED);
  // Past its expiry a request takes nothing, and the page says it expired.
  const expired = await request(person.vault, 'https://accounts.example.com', -1);
  expect(await person.post({ op: 'submit', id: expired.id, value: TYPED, save: false })).toMatchObject({ status: 410, json: { error: { code: 'SECURE_INPUT_EXPIRED' } } });
  expect((await person.post({ op: 'view', id: expired.id })).json).toMatchObject({ value: { state: 'expired', saved: [] } });
  // A question that ended another way (declined on its card, the conversation stopped) takes nothing.
  spaces.open.mockResolvedValue(false);
  const closed = await request(person.vault);
  expect(await person.post({ op: 'submit', id: closed.id, value: TYPED, save: false })).toMatchObject({ status: 410, json: { error: { code: 'SECURE_INPUT_CLOSED' } } });
  expect(spaces.fill).toHaveBeenCalledOnce();
});

test('someone who does not hold the workspace, or is not in its project, neither reads nor answers its request, a leaked link included; its holder answers as themselves', async () => {
  const f = await autofilling(), place = { projectId: f.projectId, workspaceId: f.workspaceId };
  const spaces = workspace();
  const barred = async (principalId: string) => {
    const { vault, phone } = await enrolledPhone();
    await actAs(phone.deviceId, principalId, 'member');
    const asked = await request(vault, undefined, undefined, place);
    return page({ op: 'decline', id: asked.id }, phone);
  };
  expect(await barred(f.people.away)).toMatchObject({ status: 403, json: { error: { code: 'SECURE_INPUT_NOT_YOURS', message: `${f.people.holder} holds Sign-in: ask for the handle` } } });
  expect(await barred(`p-elsewhere-${crypto.randomUUID()}`)).toMatchObject({ status: 403, json: { error: { code: 'SECURE_INPUT_NOT_YOURS' } } });
  expect(spaces.declined).not.toHaveBeenCalled();
  expect((await barred(f.people.holder)).status).toBe(200);
  expect(spaces.declined.mock.calls[0]?.[3]).toMatchObject({ principalId: f.people.holder });
  // While only a bot holds the workspace its sponsor answers for it; another Engineer still does not.
  const bot = `b-release-${crypto.randomUUID()}`, index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => {
    state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, handle, sponsor_principal) VALUES (?, 'bot', 'Release bot', ?, 'member', 'active', ?, ?)", bot, Date.now(), bot, f.people.away);
  });
  await index.putProjectMember({ projectId: f.projectId, principalId: bot, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await index.releaseHandle({ workspaceId: f.workspaceId, principalId: f.people.holder });
  await index.assignHandle({ workspaceId: f.workspaceId, principalId: bot, by: env.ACCOUNT_ID });
  expect((await barred(f.people.away)).status).toBe(200);
  expect(await barred(f.people.holder)).toMatchObject({ status: 403 });
}, 30_000);

test('the audit names the principal a team member\'s device acts as, beside the device; a fill, not a decline, reaches the account audit log', async () => {
  const f = await autofilling(), ines = f.people.holder, place = { projectId: f.projectId, workspaceId: f.workspaceId };
  const person = await signedIn();
  await actAs(person.deviceId, ines, 'member');
  workspace();
  const from = new Date().toISOString();
  const declined = await request(person.vault, undefined, undefined, place);
  expect((await person.post({ op: 'decline', id: declined.id })).status).toBe(200);
  expect((await person.vault.siteCredentialAudit())[0]).toMatchObject({ event: 'declined', requestId: declined.id, deviceId: person.deviceId, principalId: ines });
  // The member has no passkey of their own: the account's recovery key confirms the answer.
  const filled = await request(person.vault, undefined, undefined, place);
  const view = await passkeyChallenge(person.phone, 'secure-input.answer', [filled.id]);
  if (!view.required) throw new Error('Step-up expected');
  const proof = encodeStepUpProof({ challengeId: view.challengeId, proof: { kind: 'root', signature: credentialProtocolBase64.encode(ed25519.sign(passkeyChallengePayload(view.payload), tenantRootPrivateKey)) } });
  expect((await page({ op: 'submit', id: filled.id, value: TYPED, save: false }, person.phone, proof)).status).toBe(200);
  await person.vault.forwardAudit();
  const logged = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 });
  expect(logged.rows.filter(({ workspaceId }) => workspaceId === place.workspaceId).map(({ action, actor, viaDevice, projectId, workspaceId, detail }) => ({ action, actor, viaDevice, projectId, workspaceId, detail }))).toEqual([{
    action: 'site-credential.use', actor: ines, viaDevice: person.deviceId, projectId: filled.projectId, workspaceId: filled.workspaceId,
    detail: { event: 'filled', origin: 'https://accounts.example.com', requestId: filled.id, credentialId: null },
  }]);
  expect(JSON.stringify(logged)).not.toContain(TYPED);
});

test('a fill and save whose site-credential.use row cannot be written still succeed, kept in the vault\'s own audit, and the failure is logged', async () => {
  const person = await signedIn();
  const spaces = workspace();
  vi.spyOn(CredentialVaultDO.prototype, 'appendAccountAudit').mockImplementation(() => { throw new Error('audit outbox unavailable'); });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const origin = `https://${crypto.randomUUID()}.example`;
  const asked = await request(person.vault, origin);
  expect((await person.post({ op: 'submit', id: asked.id, value: TYPED, save: true })).json).toEqual({ status: 'ok', value: { outcome: 'provided', saved: true, savedAs: null } });
  expect(spaces.fill).toHaveBeenCalledOnce();
  expect(await person.vault.siteCredentials(origin, 'password')).toHaveLength(1);
  expect((await person.vault.siteCredentialAudit()).map(entry => entry.event).slice(0, 2)).toEqual(['saved', 'filled']);
  expect(logged.mock.calls.map(([line]) => String(line)).filter(line => line.includes('"event":"audit_append_failed","action":"site-credential.use"'))).toHaveLength(2);
});

test('a fill the browser refuses answers declined with why; Decline on the page declines the question', async () => {
  const person = await signedIn();
  const spaces = workspace(true, { refused: 'The tab shows https://evil.example, not https://accounts.example.com' });
  const refused = await request(person.vault);
  expect((await person.post({ op: 'submit', id: refused.id, value: TYPED, save: true })).json).toEqual({ status: 'ok', value: { outcome: 'declined', reason: 'The tab shows https://evil.example, not https://accounts.example.com' } });
  // A refused fill saves nothing, even when save was ticked.
  expect(await person.vault.siteCredentials('https://accounts.example.com', 'password')).toEqual([]);
  expect((await person.vault.siteCredentialAudit())[0]).toMatchObject({ event: 'refused', requestId: refused.id, detail: 'The tab shows https://evil.example, not https://accounts.example.com' });
  const declined = await request(person.vault);
  expect((await person.post({ op: 'decline', id: declined.id })).json).toEqual({ status: 'ok', value: { outcome: 'declined', reason: 'The person declined it on the secure-input page' } });
  expect(spaces.declined).toHaveBeenCalledWith({ projectId: 'project', workspaceId: declined.workspaceId }, expect.objectContaining({ id: declined.id }), 'The person declined it on the secure-input page', { principalId: env.ACCOUNT_ID, via: null, deviceId: person.deviceId });
  expect(await person.post({ op: 'submit', id: declined.id, value: TYPED, save: false })).toMatchObject({ status: 410 });
});

test('save is off unless ticked; a saved value is sealed for its origin and kind only, and a later request fills it without typing', async () => {
  const person = await signedIn();
  const origin = `https://${crypto.randomUUID()}.example`;
  const spaces = workspace();
  const first = await request(person.vault, origin);
  expect((await person.post({ op: 'submit', id: first.id, value: TYPED, save: true })).json).toEqual({ status: 'ok', value: { outcome: 'provided', saved: true, savedAs: null } });
  const saved = await person.vault.siteCredentials(origin, 'password');
  expect(saved).toHaveLength(1);
  const credentialId = saved[0]?.credentialId ?? '';
  expect(await person.vault.siteCredentials(origin, 'otp')).toEqual([]);
  expect(await person.vault.siteCredentials('https://other.example', 'password')).toEqual([]);
  expect(await person.vault.openSiteCredential(credentialId, 'https://other.example', 'password')).toBeNull();
  expect((await person.vault.siteCredentialAudit()).map(entry => entry.event).slice(0, 2)).toEqual(['saved', 'filled']);
  // The next request for the origin offers it, and using it fills the saved value.
  const second = await request(person.vault, origin);
  expect((await person.post({ op: 'view', id: second.id })).json).toMatchObject({ value: { saved: [{ credentialId }] } });
  expect((await person.post({ op: 'useSaved', id: second.id, credentialId })).json).toEqual({ status: 'ok', value: { outcome: 'provided', saved: false, savedAs: null } });
  expect(spaces.fill.mock.calls.at(-1)?.[2]).toBe(TYPED);
  expect((await person.vault.siteCredentialAudit())[0]).toMatchObject({ event: 'filled', credentialId });
  // A value saved for another origin is not offered, and naming it fills nothing.
  const elsewhere = await request(person.vault);
  expect(await person.post({ op: 'useSaved', id: elsewhere.id, credentialId })).toMatchObject({ status: 404, json: { error: { code: 'SECURE_INPUT_SAVED_UNKNOWN' } } });
  expect((await person.post({ op: 'view', id: elsewhere.id })).json).toMatchObject({ value: { state: 'open' } });
});

// ── The fill: the workspace answers the question with what the browser did ──

/** The workspace object with its runtime replaced: whether the question is open, and the answers it records. */
function runtimeOf(instance: SpaceAuthorityDO, open: boolean) {
  const settled: unknown[] = [];
  const runtime = { secureInputOpen: async () => open, async secureInputSettled(...answer: unknown[]) { settled.push(answer); } };
  Reflect.set(instance, 'getRuntime', async () => runtime);
  return settled;
}

test('the workspace fills an open question\'s cloud tab and answers it provided, or declined with the browser\'s reason; a closed one fills nothing', async () => {
  const person = await signedIn();
  const asked = await request(person.vault);
  const fill = vi.spyOn(BrowserSessionDO.prototype, 'secureFill').mockResolvedValue({ filled: true });
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${asked.workspaceId}`), async (instance: SpaceAuthorityDO) => {
    const identity = { projectId: 'project', workspaceId: asked.workspaceId };
    const settled = runtimeOf(instance, true);
    const by = { principalId: 'p-maya', via: null, deviceId: 'maya-browser' };
    expect(await instance.secureInputFill(identity, asked, TYPED, by)).toEqual({ filled: true });
    expect(fill).toHaveBeenCalledWith({ ...identity, targetId: 'form', origin: 'https://accounts.example.com', field: { selector: '#password' }, value: TYPED });
    fill.mockResolvedValue({ refused: 'The tab is closed' });
    expect(await instance.secureInputFill(identity, asked, TYPED, by)).toEqual({ refused: 'The tab is closed' });
    expect(settled).toEqual([[asked.questionId, asked.id, { outcome: 'provided' }, by], [asked.questionId, asked.id, { outcome: 'declined', reason: 'GitSpace did not fill it: The tab is closed' }, by]]);
    expect(JSON.stringify(settled)).not.toContain(TYPED);
    const closed = runtimeOf(instance, false);
    fill.mockClear();
    expect(await instance.secureInputFill(identity, asked, TYPED, by)).toMatchObject({ refused: expect.stringContaining('no longer open') });
    expect(fill).not.toHaveBeenCalled();
    expect(closed).toEqual([]);
    await expect(instance.secureInputFill({ projectId: 'project', workspaceId: 'another' }, asked, TYPED, by)).rejects.toThrow();
  });
});

/** The cloud browser as Browser Run answers a fill: one sign-in page whose field takes text; `origin` is what its page
 * reports. Every command is recorded. */
function signInPage(origin: string) {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const upstream: BrowserChannel = {
    async send(method, params = {}) {
      sent.push({ method, params });
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'form', type: 'page', url: `${origin}/login`, title: 'Log in', attached: false }] };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-form' };
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 7 };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 42 } };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'field' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: String(params.functionDeclaration).includes('fillable') ? { connected: true, top: true, fillable: true, password: false, origin } : origin } };
      return {};
    },
    subscribe() { return () => {}; },
    async close() {},
  };
  return { upstream, sent };
}

test('the cloud browser fills the field only while its page shows the origin; the value goes in one insert and nowhere else', async () => {
  const workspaceId = `secure-${crypto.randomUUID()}`;
  await runInDurableObject(env.BROWSER_SESSION.getByName(`${env.ACCOUNT_ID}:project:${workspaceId}`), async (session: BrowserSessionDO) => {
    const right = signInPage('https://accounts.example.com');
    session['browser'] = CdpBrowserShim.open(right.upstream);
    const input = { projectId: 'project', workspaceId, targetId: 'form', origin: 'https://accounts.example.com', field: { selector: '#password' }, value: TYPED };
    expect(await session.secureFill(input)).toEqual({ filled: true });
    const inserts = right.sent.filter(command => JSON.stringify(command).includes(TYPED));
    expect(inserts).toEqual([{ method: 'Input.insertText', params: { text: TYPED } }]);
    // The field is masked as it is filled: it is not a password field.
    expect(right.sent.find(command => String(command.params.functionDeclaration ?? '').includes('-webkit-text-security'))?.params.arguments).toEqual([{ value: true }]);
    const wrong = signInPage('https://evil.example');
    session['browser'] = CdpBrowserShim.open(wrong.upstream);
    expect(await session.secureFill(input)).toEqual({ refused: 'The tab shows https://evil.example, not https://accounts.example.com' });
    expect(wrong.sent.some(command => command.method === 'Input.insertText' || JSON.stringify(command).includes(TYPED))).toBe(false);
    expect(await session.secureFill({ ...input, targetId: 'gone' })).toEqual({ refused: 'The tab is closed' });
  });
});

// ── Your Chrome: a signed command, then the value, to an extension that fills ──

const sockets: WebSocket[] = [];
async function keys() { const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']); return { key, publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey))) }; }
function frame(socket: WebSocket): Promise<unknown> {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), { once: true });
  return promise;
}

test('your Chrome gets the signed fill and the value in one frame, only when its extension says it fills; the agent never signs a value', async () => {
  await runInDurableObject(env.RELAY.getByName(crypto.randomUUID()), async instance => { try {
    const relay = hostedBrowserRelay(instance);
    const root = await keys(), workspace = await keys();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const authority = await signRuntimeBrowserAuthorityCertificate({ accountId: env.ACCOUNT_ID, projectId: 'project', workspaceId: 'workspace', publicKey: workspace.publicKey, issuedAt: new Date().toISOString(), expiresAt }, root.key.privateKey);
    const chrome = async (ip: string, hello: object) => {
      const pairing = await relay.pair({ algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: root.publicKey }, 'wss://account.test/api/browser-relay/extension');
      const response = await relay.fetch(new Request('https://account.test/api/browser-relay/extension', { headers: { upgrade: 'websocket', origin: `chrome-extension://${'a'.repeat(32)}`, 'cf-connecting-ip': ip } }));
      const socket = response.webSocket;
      if (!socket) throw new Error('Missing Worker WebSocket');
      const challenge = frame(socket); socket.accept(); sockets.push(socket);
      const { serverNonce } = z.object({ serverNonce: z.string() }).parse(await challenge);
      const identity = await keys(), clientNonce = 'b'.repeat(64);
      const proof = browserBase64(new Uint8Array(await crypto.subtle.sign('Ed25519', identity.key.privateKey, new TextEncoder().encode(`gitspace-browser-relay-v2:client:${serverNonce}:${clientNonce}`))));
      const acknowledged = frame(socket);
      socket.send(JSON.stringify({ pairing: 'client', pairingId: pairing.pairingId, clientNonce, publicKey: identity.publicKey, proof, code: pairing.code }));
      await acknowledged;
      const ready = frame(socket);
      socket.send(JSON.stringify({ hello: true, Browser: 'Chrome/141.0.7390.54', platform: 'Linux', protocol: 6, extension: '5.14.0', chromeInfo: true, controls: true, siteLevels: true, takeover: true, ...hello }));
      await ready;
      const status = (await relay.status()).pairings.find(item => item.pairingId === pairing.pairingId);
      if (!status || status.state !== 'pending-confirmation') throw new Error('Expected unconfirmed identity');
      await relay.confirm(pairing.pairingId, status.pairedKeyFingerprint);
      const settings = await relay.projectSettings('project');
      await relay.setProjectSettings('project', settings.revision, { defaultPairingId: settings.defaultPairingId, approvals: [...settings.browsers.filter(browser => browser.approved).map(browser => ({ pairingId: browser.pairingId, powers: [] })), { pairingId: pairing.pairingId, powers: [] }] });
      const placement = await relay.placement('project', pairing.pairingId);
      const frames: string[] = [];
      socket.addEventListener('message', event => {
        const text = String(event.data);
        frames.push(text);
        const message = z.object({ id: z.number().optional(), operation: z.string().optional() }).loose().parse(JSON.parse(text));
        if (message.id !== undefined) socket.send(JSON.stringify({ id: message.id, result: message.operation === 'secureFill' ? { filled: true } : {} }));
      });
      const fill = async () => {
        const attemptId = crypto.randomUUID();
        const authorization = await signRuntimeAccountBrowserAuthorization({ scope: { projectId: 'project', workspaceId: 'workspace', placement, conversationId: 'main', conversationKind: 'main', taskId: attemptId, requestId: attemptId, attemptId }, issuedAt: new Date().toISOString(), expiresAt, dispatch: { version: 1, tool: 'browser_control', deadlineAt: expiresAt, replay: 'unsafe' },
          command: { type: 'manage', action: 'secureFill', groupId, targetId: 'sign-in', origin: 'https://github.com', selector: '#password', fillKind: 'password', secureInputId: 'r'.repeat(43) } }, workspace.key.privateKey, authority);
        return relay.secureFill(authorization, TYPED);
      };
      return { frames, fill };
    };
    const current = await chrome('192.0.2.70', { secureInput: true });
    expect(await current.fill()).toEqual({ filled: true });
    const carrying = current.frames.filter(text => text.includes(TYPED));
    expect(carrying.map(text => z.looseObject({ operation: z.string() }).parse(JSON.parse(text)))).toEqual([{ id: expect.any(Number), operation: 'secureFill', groupId, targetId: 'sign-in', origin: 'https://github.com', selector: '#password', kind: 'password', secureInputId: 'r'.repeat(43), value: TYPED }]);
    // The signed command the extension checks came first and names the field, never the value.
    expect(current.frames.some(text => text.includes('"operation":"authorize"') && text.includes('"action":"secureFill"'))).toBe(true);
    const old = await chrome('192.0.2.71', {});
    expect(await old.fill()).toEqual({ refused: expect.stringContaining('update it to 5.14 or later') });
    expect(old.frames.some(text => text.includes(TYPED) || text.includes('secureFill'))).toBe(false);
  } finally { for (const socket of sockets.splice(0)) socket.close(); } });
});
