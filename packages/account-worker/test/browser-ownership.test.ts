import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { BROWSER_COMMENT_PATH, BROWSER_EXTENSION_PROTOCOL, BROWSER_WORKSPACES_PATH, browserBase64, type RuntimeBrowserCommentAuthor, type RuntimeBrowserCommentThread, type RuntimeProjectBrowserSettings } from '@gitspace/protocol-runtime';
import type { CredentialVaultDO } from '../src/application.js';
import { AccountBrowserRelay, type BrowserRelayAnswer, type BrowserWorkspaces } from '../src/browser-relay.js';
import { browserShareAccount } from '../src/browser-share.js';
import { browserSignedText } from '../src/browser-upload.js';
import { workspaceDrive } from '../src/workspace-drive.js';
import { browserTeam, type BrowserPerson, type BrowserTeam, type BrowserUse, type BrowserViewer } from '../src/browser-owners.js';

// Paired Chromes are a person's or the team's (TEAMS-DESIGN §4, §5, §7; `browser-owners.ts`).
const brad: BrowserViewer = { principalId: 'brad', accountRole: 'member' };
const theo: BrowserViewer = { principalId: 'theo', accountRole: 'member' };
const ada: BrowserViewer = { principalId: 'ada', accountRole: 'admin' };
const PEOPLE: readonly BrowserPerson[] = [
  { principalId: 'brad', name: 'Brad', bot: false, accountRole: 'member' }, { principalId: 'theo', name: 'Theo', bot: false, accountRole: 'member' }, { principalId: 'ada', name: 'Ada', bot: false, accountRole: 'admin' },
  { principalId: 'helper', name: 'Helper', bot: true, accountRole: 'member' },
];
type Identity = { key: CryptoKeyPair; publicKey: string };
async function keys(): Promise<Identity> { const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']); return { key, publicKey: browserBase64(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey))) }; }
function frame(socket: WebSocket) {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  socket.addEventListener('message', event => resolve(JSON.parse(String(event.data))), { once: true });
  return promise;
}
function hex(bytes: ArrayBuffer | Uint8Array) { return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join(''); }
type Paired = { pairingId: string; identity: Identity; generation: number };
/** A request `pairing`'s Chrome signs with its pairing key under `label`, as its extension sends `body` to `pathname`. */
async function signed(pairing: Paired, label: 'comment' | 'workspace', pathname: string, body: object) {
  const bodySha256 = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)))), issuedAt = Date.now(), nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const signature = browserBase64(new Uint8Array(await crypto.subtle.sign('Ed25519', pairing.identity.key.privateKey, new TextEncoder().encode(browserSignedText(label, { pairingId: pairing.pairingId, generation: pairing.generation, method: 'POST', pathname, bodySha256, issuedAt, nonce })))));
  return { method: 'POST', pathname, header: btoa(JSON.stringify({ pairingId: pairing.pairingId, generation: pairing.generation, issuedAt, nonce, signature })), bodySha256 };
}

type Fixture = {
  relay: AccountBrowserRelay; state: DurableObjectState; notices: number[]; written: RuntimeBrowserCommentAuthor[];
  /** A Chrome paired for `owner` (null: the team's), connected, and confirmed by `confirmer`. */
  chrome(owner: string | null, confirmer: BrowserViewer): Promise<Paired>;
  /** `viewer` approves `pairingIds` in project `projectId`, as Settings › Browsers does. */
  approve(projectId: string, viewer: BrowserViewer, projectManager: boolean, pairingIds: string[]): Promise<BrowserRelayAnswer<RuntimeProjectBrowserSettings>>;
};
/** A relay over a fresh relay object's storage, with `team` (by default the people above, `notices` recording each
 * unpaired notice); `written` records who each comment from a Chrome is by. Extension sockets reach the relay object
 * that accepted them, which shares this storage; each says in its hello that its popup adds tabs to workspaces. */
async function fixture(run: (fixture: Fixture) => Promise<void>, team?: BrowserTeam) {
  await runInDurableObject(env.RELAY.getByName(crypto.randomUUID()), async (_instance, state) => {
    const notices: number[] = [], written: RuntimeBrowserCommentAuthor[] = [], sockets: WebSocket[] = [], root = await keys();
    const workspaces: BrowserWorkspaces = { getByName: () => ({
      browserGroupReported: async () => {}, browserComments: async () => [], captureReplayAsked: async () => {}, browserEverythingChanged: async () => {},
      browserTabGroup: async () => { throw new Error('No tabs are added here'); },
      browserCommentWrite: async (_identity, write, by): Promise<RuntimeBrowserCommentThread> => {
        written.push(by);
        const threadId = write.op === 'comment' ? crypto.randomUUID() : write.threadId;
        return { root: { id: threadId, threadId, parentId: null, source: { kind: 'share', shareId: crypto.randomUUID() }, page: { url: 'https://example.com/', title: 'Example' }, anchor: null, by, text: 'A comment', createdAt: new Date().toISOString(), resolved: null }, replies: [] };
      },
    }) };
    const relay = new AccountBrowserRelay(state, { ACCOUNT_ID: env.ACCOUNT_ID, SPACE_AUTHORITY: workspaces, USER_PROJECTS: env.USER_PROJECTS }, identity => workspaceDrive(env, identity), browserShareAccount(env), async () => {}, async () => true,
      team ?? { people: async () => PEOPLE, chromesUnpaired: async count => { notices.push(count); }, chromeUnpaired: async () => {}, chromeWaits: async () => {} });
    const chrome: Fixture['chrome'] = async (owner, confirmer) => {
      const code = await relay.pair({ algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: root.publicKey }, owner);
      const redeemed = await relay.redeemPairingCode(code.code, '198.51.100.1', 'wss://account.test/api/browser-relay/extension');
      if (!redeemed.ok) throw new Error(redeemed.message);
      const response = await relay.fetch(new Request('https://account.test/api/browser-relay/extension', { headers: { upgrade: 'websocket', origin: `chrome-extension://${'a'.repeat(32)}`, 'cf-connecting-ip': `192.0.2.${sockets.length + 1}` } }));
      const socket = response.webSocket;
      if (!socket) throw new Error('Missing extension socket');
      sockets.push(socket);
      const challenge = frame(socket); socket.accept();
      const { serverNonce } = z.object({ serverNonce: z.string() }).parse(await challenge), identity = await keys(), clientNonce = 'b'.repeat(64);
      const proof = browserBase64(new Uint8Array(await crypto.subtle.sign('Ed25519', identity.key.privateKey, new TextEncoder().encode(`gitspace-browser-relay-v2:client:${serverNonce}:${clientNonce}`))));
      const paired = frame(socket); socket.send(JSON.stringify({ pairing: 'client', pairingId: redeemed.value.pairingId, clientNonce, publicKey: identity.publicKey, proof, code: redeemed.value.code })); await paired;
      const ready = frame(socket); socket.send(JSON.stringify({ hello: true, Browser: 'Chrome/141.0.0.0', protocol: BROWSER_EXTENSION_PROTOCOL, addTab: true })); await ready;
      const pending = (await relay.status(confirmer)).pairings.find(item => item.pairingId === redeemed.value.pairingId);
      if (pending?.state !== 'pending-confirmation') throw new Error('Missing pending pairing');
      const confirmed = await relay.confirm(confirmer, pending.pairingId, pending.pairedKeyFingerprint);
      if (!confirmed.ok) throw new Error(confirmed.message);
      return { pairingId: pending.pairingId, identity, generation: redeemed.value.generation };
    };
    const approve: Fixture['approve'] = async (projectId, viewer, projectManager, pairingIds) => {
      const current = await relay.projectSettingsFor(projectId, viewer, projectManager);
      const approvals = [...current.browsers.filter(browser => browser.approved && !pairingIds.includes(browser.pairingId)).map(browser => ({ pairingId: browser.pairingId, powers: browser.powers })), ...pairingIds.map(pairingId => ({ pairingId, powers: [] }))];
      return relay.setProjectSettings(projectId, current.revision, { defaultPairingId: current.defaultPairingId, approvals }, viewer, projectManager);
    };
    try { await run({ relay, state, notices, written, chrome, approve }); } finally { for (const socket of sockets) socket.close(); }
  });
}

test('a Member can neither confirm, rename, unpair nor approve another person’s Chrome, and an Admin can unpair it', () => fixture(async ({ relay, chrome, approve }) => {
  const code = await relay.pair({ algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: (await keys()).publicKey }, 'brad');
  // Theo sees no Chrome of Brad's, so he can do nothing with one, not even confirm it while it waits.
  expect((await relay.status(theo)).pairings.map(pairing => pairing.pairingId)).not.toContain(code.pairingId);
  expect(await relay.confirm(theo, code.pairingId, 'a'.repeat(64))).toMatchObject({ ok: false, status: 404 });
  const { pairingId } = await chrome('brad', brad);
  expect(await relay.setChrome(theo, pairingId, { name: 'Mine now' })).toMatchObject({ ok: false, status: 404 });
  expect(await relay.unpair(theo, pairingId)).toMatchObject({ ok: false, status: 404 });
  expect(await approve('project', theo, true, [pairingId])).toMatchObject({ ok: false, status: 404, code: 'PAIRING_NOT_FOUND', message: 'Unknown browser pairing' });
  expect((await relay.projectSettingsFor('project', brad, false)).browsers).toContainEqual(expect.objectContaining({ pairingId, approved: false }));
  // Ada, an Admin, sees it as Brad's and may unpair it, but not rename it.
  const seen = (await relay.status(ada)).pairings.find(pairing => pairing.pairingId === pairingId);
  expect(seen).toMatchObject({ owner: { principalId: 'brad', name: 'Brad' }, yours: false, canManage: false, canUnpair: true });
  expect(await relay.setChrome(ada, pairingId, { name: 'Ada’s' })).toMatchObject({ ok: false, status: 403, message: expect.stringContaining('Only Brad') });
  expect(await relay.unpair(ada, pairingId)).toMatchObject({ ok: true });
  expect((await relay.status(brad)).pairings.map(pairing => pairing.pairingId)).not.toContain(pairingId);
}));

test('only its owner approves a person’s Chrome for a project or changes its powers; a team Chrome’s are the project’s Leads, Owners and Admins', () => fixture(async ({ relay, chrome, approve }) => {
  const own = await chrome('brad', brad), team = await chrome(null, ada);
  // Ada, an Admin who manages the project, may not approve Brad's Chrome; Brad may, without managing the project.
  expect(await approve('project', ada, true, [own.pairingId])).toMatchObject({ ok: false, status: 403, message: expect.stringContaining('Only Brad approves') });
  expect(await approve('project', brad, false, [own.pairingId])).toMatchObject({ ok: true });
  const settings = await relay.projectSettingsFor('project', ada, true);
  expect(await relay.setProjectSettings('project', settings.revision, { defaultPairingId: settings.defaultPairingId, approvals: [{ pairingId: own.pairingId, powers: ['debug'] }] }, ada, true)).toMatchObject({ ok: false, status: 403 });
  // Theo, who manages no project, may not approve the team's Chrome; Ada may, and Brad's approval stays.
  expect(await approve('project', theo, false, [team.pairingId])).toMatchObject({ ok: false, status: 403, message: expect.stringContaining('Leads, an Owner or an Admin') });
  expect(await approve('project', ada, true, [team.pairingId])).toMatchObject({ ok: true });
  expect((await relay.projectSettingsFor('project', brad, false)).browsers.filter(browser => browser.approved).map(browser => browser.pairingId).toSorted()).toEqual([own.pairingId, team.pairingId].toSorted());
}));

test('unpairing a Chrome drops every project’s approvals of it and the default naming it, and keeps the other Chromes’ approvals', () => fixture(async ({ relay, state, chrome, approve }) => {
  const gone = await chrome(null, ada), kept = await chrome(null, ada);
  expect(await approve('first', ada, true, [gone.pairingId, kept.pairingId])).toMatchObject({ ok: true });
  expect(await approve('second', ada, true, [gone.pairingId])).toMatchObject({ ok: true });
  const first = await relay.projectSettingsFor('first', ada, true);
  expect(await relay.setProjectSettings('first', first.revision, { defaultPairingId: gone.pairingId, approvals: first.browsers.filter(browser => browser.approved).map(browser => ({ pairingId: browser.pairingId, powers: browser.powers })) }, ada, true)).toMatchObject({ ok: true, value: { defaultPairingId: gone.pairingId } });
  expect(await relay.unpair(ada, gone.pairingId)).toMatchObject({ ok: true });
  const Stored = z.object({ revision: z.number(), defaultPairingId: z.string().nullable(), approvals: z.array(z.object({ pairingId: z.string() })) });
  const stored = async (projectId: string) => Stored.parse(await state.storage.get(`browser.relay.project:${projectId}`));
  const kept1 = await stored('first');
  expect(kept1.defaultPairingId).toBeNull();
  expect(kept1.approvals.map(item => item.pairingId)).toEqual([kept.pairingId]);
  expect(await stored('second')).toMatchObject({ defaultPairingId: null, approvals: [] });
}));

test('a person’s Chrome runs a workspace’s steps only in a turn they alone wrote in while they hold it, and says why not otherwise', () => fixture(async ({ relay, chrome, approve }) => {
  const own = await chrome('brad', brad);
  expect(await approve('project', brad, false, [own.pairingId])).toMatchObject({ ok: true });
  const only = `"Chrome ${own.pairingId.slice(0, 8)}" is Brad’s Chrome, used only when Brad holds this workspace and asks for it`;
  // Theo holds it alone; Theo holds it with Brad; Brad asks in a workspace only Theo holds.
  for (const use of [{ actor: 'theo', holders: ['theo'] }, { actor: 'theo', holders: ['theo', 'brad'] }, { actor: 'brad', holders: ['theo'] }] satisfies BrowserUse[]) {
    await expect(relay.placement('project', own.pairingId, use)).rejects.toThrow(only);
    expect((await relay.projectSettings('project', use)).browsers).toContainEqual(expect.objectContaining({ pairingId: own.pairingId, owner: { principalId: 'brad', name: 'Brad' }, unavailable: only }));
  }
  const bradsTurn: BrowserUse = { actor: 'brad', holders: ['theo', 'brad'] };
  expect(await relay.placement('project', undefined, bradsTurn)).toMatchObject({ kind: 'account-relay', pairingId: own.pairingId });
  expect(await relay.placement('project', undefined, { actor: 'brad', holders: [] })).toMatchObject({ kind: 'account-relay', pairingId: own.pairingId });
  // Theo steers Brad's turn: it takes a new message of Brad's.
  await expect(relay.placement('project', own.pairingId, { ...bradsTurn, othersWrote: true })).rejects.toThrow('it takes a new message of Brad’s');
  // The Browser tab shows it as one the holders' turns can use, whoever holds longest.
  expect((await relay.projectSettings('project', { actor: 'theo', holders: ['theo', 'brad'], noTurn: true })).browsers).toContainEqual(expect.objectContaining({ pairingId: own.pairingId, unavailable: null }));
}));

test('an automation’s or a bot’s turn gets team Chromes only', () => fixture(async ({ relay, chrome, approve }) => {
  const own = await chrome('brad', brad), team = await chrome(null, ada);
  expect(await approve('project', brad, false, [own.pairingId])).toMatchObject({ ok: true });
  expect(await approve('project', ada, true, [team.pairingId])).toMatchObject({ ok: true });
  // Brad holds the workspace, but no person starts these turns.
  for (const use of [{ actor: null, holders: ['brad'] }, { actor: 'helper', holders: ['brad'] }] satisfies BrowserUse[]) {
    expect(await relay.placement('project', undefined, use)).toMatchObject({ pairingId: team.pairingId });
    await expect(relay.placement('project', own.pairingId, use)).rejects.toThrow(use.actor === null ? 'automations use team Chromes only' : 'a bot’s turns use team Chromes only');
    expect((await relay.projectSettings('project', use)).browsers.filter(browser => browser.unavailable === null).map(browser => browser.pairingId)).toEqual([team.pairingId]);
  }
}));

test('a comment made on a person’s Chrome is theirs, and one made on a team Chrome names the Chrome', () => fixture(async ({ relay, state, chrome, written }) => {
  const own = await chrome('brad', brad), team = await chrome(null, ada);
  async function comment(pairing: Paired) {
    const groupId = crypto.randomUUID(), expiresAt = new Date(Date.now() + 60_000).toISOString();
    await state.storage.put(`browser.account.group:${groupId}`, { projectId: 'project', workspaceId: 'workspace', placement: { kind: 'account-relay', accountId: env.ACCOUNT_ID, pairingId: pairing.pairingId, generation: pairing.generation }, groupId, groupName: 'Workspace', source: 'relay', stepsOnly: [], origins: ['example.com'], expiresAt });
    const body = { op: 'reply', groupId, threadId: crypto.randomUUID(), text: 'Looks right' };
    return relay.commentRequest(await signed(pairing, 'comment', BROWSER_COMMENT_PATH, body), body);
  }
  expect(await comment(own)).toMatchObject({ ok: true });
  expect(await comment(team)).toMatchObject({ ok: true });
  expect(written).toEqual([{ kind: 'person', name: 'Brad', guest: false, principalId: 'brad' }, { kind: 'person', name: `Chrome ${team.pairingId.slice(0, 8)}`, guest: false }]);
  expect(written.map(by => by.kind === 'person' ? by.principalId : undefined)).not.toContain(env.ACCOUNT_ID);
}));

test('a relay holding Chromes paired before they had owners unpairs them once at its first start, keeps the rest of its data, and tells the Owners and Admins once', () => fixture(async ({ relay, state, notices }) => {
  const legacy = (state: string, publicKey: string | null) => ({ pairingId: crypto.randomUUID(), generation: 1, state, code: state === 'awaiting-key' ? 'code' : null, expiresAt: state === 'awaiting-key' ? new Date(Date.now() + 60_000).toISOString() : null, publicKey, trust: { algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: 'a'.repeat(43) }, name: 'Work Chrome', note: '' });
  const confirmed = [legacy('confirmed', 'b'.repeat(43)), legacy('confirmed', 'c'.repeat(43))], waiting = legacy('awaiting-key', null);
  const project = { revision: 4, defaultPairingId: confirmed[0]?.pairingId ?? null, approvals: confirmed.map(pairing => ({ pairingId: pairing.pairingId, generation: 1, approvalId: crypto.randomUUID(), powers: [] })) };
  await state.storage.put('browser.relay.pairings', { pairings: [...confirmed, waiting] });
  await state.storage.put('browser.relay.project:project', project);
  await state.storage.put('browser.relay.cloud', { session: Date.now() });
  await relay.start();
  expect(await state.storage.get('browser.relay.pairings')).toEqual({ pairings: [] });
  expect(await state.storage.get('browser.relay.project:project')).toEqual(project);
  expect((await relay.status(ada))).toMatchObject({ pairings: [], cloudWorkspaces: 1 });
  expect((await relay.projectSettingsFor('project', ada, true)).revision).toBe(4);
  await expect.poll(() => notices).toEqual([2]);
  await expect.poll(() => state.storage.get('browser.relay.unpaired-notice')).toBeUndefined();
  // A later start finds nothing to unpair and nothing waiting to be told, so it tells no one again.
  await relay.start();
  expect(await state.storage.get('browser.relay.unpaired-notice')).toBeUndefined();
  expect(notices).toEqual([2]);
}));

test('a notice the team could not be given at the first start is given at the next', () => fixture(async ({ state }) => {
  await state.storage.put('browser.relay.pairings', { pairings: [{ pairingId: crypto.randomUUID(), generation: 1, state: 'confirmed', code: null, expiresAt: null, publicKey: 'b'.repeat(43), trust: { algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: 'a'.repeat(43) }, note: '' }] });
  const told: number[] = [];
  let fails = true;
  const team: BrowserTeam = { people: async () => PEOPLE, chromesUnpaired: async (count: number) => { if (fails) throw new Error('The vault is down'); told.push(count); }, chromeUnpaired: async () => {}, chromeWaits: async () => {} };
  const relay = () => new AccountBrowserRelay(state, { ACCOUNT_ID: env.ACCOUNT_ID, SPACE_AUTHORITY: env.SPACE_AUTHORITY, USER_PROJECTS: env.USER_PROJECTS }, identity => workspaceDrive(env, identity), browserShareAccount(env), async () => {}, async () => true, team);
  await relay().start();
  await expect.poll(() => state.storage.get('browser.relay.unpaired-notice')).toBe(1);
  fails = false;
  await relay().start();
  await expect.poll(() => told).toEqual([1]);
  await expect.poll(() => state.storage.get('browser.relay.unpaired-notice')).toBeUndefined();
}));

test('a bot pairs no Chrome', () => fixture(async ({ relay }) => {
  await expect(relay.pair({ algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: (await keys()).publicKey }, 'helper')).rejects.toThrow('A bot can’t pair a Chrome');
}));

/** A fresh account vault whose people are Brad, a Member, and Ada, an Admin, and the team a relay reads from it. */
async function teamVault() {
  const accountId = crypto.randomUUID(), vault = env.CREDENTIALS.getByName(accountId);
  await vault.bootstrap({ userId: accountId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(91)) });
  await runInDurableObject(vault, (_instance, state) => {
    for (const [principalId, name, role] of [['brad', 'Brad', 'member'], ['ada', 'Ada', 'admin']]) state.storage.sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status) VALUES (?, 'person', ?, ?, ?, 'active')", principalId, name, Date.now(), role);
  });
  return { vault, team: browserTeam({ ...env, ACCOUNT_ID: accountId }) };
}
/** The vault's `chrome.unpair` audit rows, oldest first. */
async function unpairAudit(vault: DurableObjectStub<CredentialVaultDO>) {
  const rows = await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec<{ actor_principal: string; subject_principal: string | null; detail_json: string }>("SELECT actor_principal, subject_principal, detail_json FROM account_audit WHERE kind = 'chrome.unpair' ORDER BY id").toArray());
  return rows.map(row => ({ actor: row.actor_principal, subject: row.subject_principal, detail: z.record(z.string(), z.string()).parse(JSON.parse(row.detail_json)) }));
}

test('an Admin unpairing a person’s Chrome is audited naming the Admin, its owner and the Chrome, and its owner is told who unpaired it', async () => {
  const { vault, team } = await teamVault();
  let pairingId = '';
  await fixture(async ({ relay, chrome }) => {
    ({ pairingId } = await chrome('brad', brad));
    expect(await relay.unpair(ada, pairingId)).toMatchObject({ ok: true });
  }, team);
  const name = `Chrome ${pairingId.slice(0, 8)}`;
  expect(await unpairAudit(vault)).toEqual([{ actor: 'ada', subject: 'brad', detail: { name, pairingId } }]);
  expect((await vault.principalNotices('brad')).filter(notice => notice.kind === 'chrome.unpaired')).toEqual([{ id: expect.any(Number), at: expect.any(String), actor: 'Ada', kind: 'chrome.unpaired', name }]);
  expect((await vault.principalNotices('ada')).filter(notice => notice.kind === 'chrome.unpaired')).toEqual([]);
});

test('a person unpairing their own Chrome, or an Admin the team’s, is audited and tells no one', async () => {
  const { vault, team } = await teamVault();
  const unpaired: string[] = [];
  await fixture(async ({ relay, chrome }) => {
    const own = await chrome('brad', brad), shared = await chrome(null, ada);
    expect(await relay.unpair(brad, own.pairingId)).toMatchObject({ ok: true });
    expect(await relay.unpair(ada, shared.pairingId)).toMatchObject({ ok: true });
    unpaired.push(own.pairingId, shared.pairingId);
  }, team);
  const [own = '', shared = ''] = unpaired;
  expect(await unpairAudit(vault)).toEqual([
    { actor: 'brad', subject: 'brad', detail: { name: `Chrome ${own.slice(0, 8)}`, pairingId: own } },
    { actor: 'ada', subject: null, detail: { name: `Chrome ${shared.slice(0, 8)}`, pairingId: shared } },
  ]);
  for (const principalId of ['brad', 'ada']) expect((await vault.principalNotices(principalId)).filter(notice => notice.kind === 'chrome.unpaired')).toEqual([]);
});

test('a Chrome whose unpairing cannot be audited stays paired, and the caller is told to try again', () => fixture(async ({ relay, chrome }) => {
  const { pairingId } = await chrome('brad', brad);
  expect(await relay.unpair(ada, pairingId)).toMatchObject({ ok: false, status: 503, code: 'UNPAIR_UNRECORDED', message: expect.stringContaining('is still paired') });
  expect((await relay.status(brad)).pairings.map(pairing => pairing.pairingId)).toContain(pairingId);
}, { people: async () => PEOPLE, chromesUnpaired: async () => {}, chromeUnpaired: async () => { throw new Error('The vault is down'); }, chromeWaits: async () => {} }));

/** A project of the account with one active workspace, as the account's directory lists it. */
async function project(name: string, workspace: string) {
  const projectId = crypto.randomUUID(), authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`), index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  const summary = await authority.setProjectLifecycle((await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'user' })).revision, 'active');
  await index.put(summary);
  const definition = await authority.putWorkspace({ id: crypto.randomUUID(), projectId, kind: 'worktree', name: workspace, branch: 'branch-0', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index.publishDirectory({ source: 'project', cursor: 1_000_000, project: summary, workspaces: [{ ...definition, lifecycle: 'active', updatedAt: new Date().toISOString() }], operations: [], relations: {} });
  return { projectId, workspaceId: definition.id };
}
const Listed = z.object({ workspaces: z.array(z.object({ workspaceId: z.string() })) });

test('a Member’s Chrome offers in its popup only the workspaces of projects they are in, and a team Chrome only those of projects that approved it', async () => {
  const seen = await project('Storefront', 'Checkout'), hidden = await project('Payroll', 'Salaries');
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId: seen.projectId, principalId: 'brad', roleId: 'contributor', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await fixture(async ({ relay, chrome, approve }) => {
    const own = await chrome('brad', brad), team = await chrome(null, ada);
    const ask = async (pairing: Paired, body: object) => relay.workspaceRequest(await signed(pairing, 'workspace', BROWSER_WORKSPACES_PATH, body), body);
    const listed = async (pairing: Paired) => {
      const answer = await ask(pairing, { op: 'list' });
      if (!answer.ok) throw new Error(answer.message);
      return Listed.parse(answer.value).workspaces.map(workspace => workspace.workspaceId);
    };
    const ownList = await listed(own);
    expect(ownList).toContain(seen.workspaceId);
    expect(ownList).not.toContain(hidden.workspaceId);
    const refusedOwn = await ask(own, { op: 'add', projectId: hidden.projectId, workspaceId: hidden.workspaceId, targetId: 'your-tab' });
    expect(refusedOwn).toMatchObject({ ok: false, status: 403, code: 'WORKSPACE_CHROME_REFUSED', message: 'This Chrome is Brad’s, used only in the projects Brad is in, and that workspace’s project is not one of them' });
    // Approved in Storefront only, the team's Chrome offers Storefront's workspace and refuses Payroll's.
    expect(await approve(seen.projectId, ada, true, [team.pairingId])).toMatchObject({ ok: true });
    expect(await listed(team)).toEqual([seen.workspaceId]);
    expect(await ask(team, { op: 'add', projectId: hidden.projectId, workspaceId: hidden.workspaceId, targetId: 'your-tab' })).toMatchObject({ ok: false, status: 403, code: 'WORKSPACE_CHROME_REFUSED' });
  });
});

test('a person makes one of their own Chromes their default and clears it; another person’s Chrome or a team Chrome is refused', () => fixture(async ({ relay, chrome }) => {
  const own = await chrome('brad', brad), theirs = await chrome('theo', theo), team = await chrome(null, ada);
  const mine = async (viewer: BrowserViewer) => (await relay.status(viewer)).pairings.filter(pairing => pairing.yourDefault).map(pairing => pairing.pairingId);
  expect(await relay.setPersonDefault(brad, own.pairingId)).toMatchObject({ ok: true });
  expect(await mine(brad)).toEqual([own.pairingId]);
  // Theo's Chrome is unknown to Brad; Ada, an Admin, sees Brad's but it is not hers; the team's is no one's own.
  expect(await relay.setPersonDefault(brad, theirs.pairingId)).toMatchObject({ ok: false, status: 404, code: 'PAIRING_NOT_FOUND' });
  expect(await relay.setPersonDefault(ada, own.pairingId)).toMatchObject({ ok: false, status: 403, message: `"Chrome ${own.pairingId.slice(0, 8)}" is Brad’s Chrome, and your default is one of your own Chromes` });
  expect(await relay.setPersonDefault(brad, team.pairingId)).toMatchObject({ ok: false, status: 403, message: expect.stringContaining('is the team’s Chrome, and your default is one of your own Chromes') });
  expect(await mine(brad)).toEqual([own.pairingId]);
  expect(await mine(ada)).toEqual([]);
  expect(await relay.setPersonDefault(brad, null)).toMatchObject({ ok: true });
  expect(await mine(brad)).toEqual([]);
}));

test('a project’s default is a team Chrome: making a person’s Chrome the project default is refused, saying where its owner makes it theirs', () => fixture(async ({ relay, chrome, approve }) => {
  const own = await chrome('brad', brad), team = await chrome(null, ada);
  expect(await approve('project', brad, false, [own.pairingId])).toMatchObject({ ok: true });
  expect(await approve('project', ada, true, [team.pairingId])).toMatchObject({ ok: true });
  const settings = await relay.projectSettingsFor('project', brad, true);
  const approvals = settings.browsers.filter(browser => browser.approved).map(browser => ({ pairingId: browser.pairingId, powers: browser.powers }));
  expect(await relay.setProjectSettings('project', settings.revision, { defaultPairingId: own.pairingId, approvals }, brad, true)).toMatchObject({ ok: false, status: 409, message: expect.stringContaining('Brad makes it their own default in Settings › You › Browsers') });
  expect(await relay.setProjectSettings('project', settings.revision, { defaultPairingId: team.pairingId, approvals }, ada, true)).toMatchObject({ ok: true, value: { defaultPairingId: team.pairingId } });
}));

test('a call naming no Chrome uses the default of the person its turn acts for where it is approved and available, else the project default, else the only approved Chrome, else says what to do', () => fixture(async ({ relay, chrome, approve }) => {
  const own = await chrome('brad', brad), first = await chrome(null, ada), second = await chrome(null, ada);
  expect(await approve('project', brad, false, [own.pairingId])).toMatchObject({ ok: true });
  expect(await approve('project', ada, true, [first.pairingId, second.pairingId])).toMatchObject({ ok: true });
  const bradsTurn: BrowserUse = { actor: 'brad', holders: [] };
  // No default: the agent is told how to name one or have one made.
  await expect(relay.placement('project', undefined, bradsTurn)).rejects.toThrow('Pass the pairingId of the one to use, or ask the user to make one of their Chromes their default in Settings › You › Browsers, or a project Lead, Owner or Admin to make a team Chrome the project default.');
  const settings = await relay.projectSettingsFor('project', ada, true);
  expect(await relay.setProjectSettings('project', settings.revision, { defaultPairingId: first.pairingId, approvals: settings.browsers.filter(browser => browser.approved).map(browser => ({ pairingId: browser.pairingId, powers: browser.powers })) }, ada, true)).toMatchObject({ ok: true });
  expect(await relay.placement('project', undefined, bradsTurn)).toMatchObject({ pairingId: first.pairingId });
  expect(await relay.setPersonDefault(brad, own.pairingId)).toMatchObject({ ok: true });
  expect(await relay.placement('project', undefined, bradsTurn)).toMatchObject({ pairingId: own.pairingId });
  expect(await relay.projectSettings('project', bradsTurn)).toMatchObject({ defaultPairingId: first.pairingId, personDefaultPairingId: own.pairingId });
  // Theo's turn, and a bot's in a workspace Brad holds, cannot use Brad's Chrome: the project default answers.
  expect(await relay.placement('project', undefined, { actor: 'theo', holders: ['theo'] })).toMatchObject({ pairingId: first.pairingId });
  expect(await relay.placement('project', undefined, { actor: 'helper', holders: ['brad'] })).toMatchObject({ pairingId: first.pairingId });
  // Where Brad's Chrome is not approved, the project's only approved Chrome answers.
  expect(await approve('other', ada, true, [second.pairingId])).toMatchObject({ ok: true });
  expect(await relay.placement('other', undefined, bradsTurn)).toMatchObject({ pairingId: second.pairingId });
}));

test('a project default stored before it had to be a team Chrome, naming a person’s Chrome, becomes its owner’s default unless they have one, and leaves the project with none', () => fixture(async ({ relay, state, chrome }) => {
  const own = await chrome('brad', brad), other = await chrome('brad', brad), team = await chrome(null, ada);
  const approval = (pairing: Paired) => ({ pairingId: pairing.pairingId, generation: pairing.generation, approvalId: crypto.randomUUID(), powers: [] });
  // As the release before stored them: Brad's Chrome the default of two projects, a team Chrome the default of a third.
  await state.storage.put('browser.relay.project:first', { revision: 3, defaultPairingId: own.pairingId, approvals: [approval(own), approval(team)] });
  await state.storage.put('browser.relay.project:second', { revision: 5, defaultPairingId: other.pairingId, approvals: [approval(other)] });
  await state.storage.put('browser.relay.project:team', { revision: 2, defaultPairingId: team.pairingId, approvals: [approval(team)] });
  const Stored = z.object({ revision: z.number(), defaultPairingId: z.string().nullable() });
  const stored = async (projectId: string) => Stored.parse(await state.storage.get(`browser.relay.project:${projectId}`));
  const bradsTurn: BrowserUse = { actor: 'brad', holders: [] };
  expect(await relay.placement('first', undefined, bradsTurn)).toMatchObject({ pairingId: own.pairingId });
  expect(await stored('first')).toEqual({ revision: 4, defaultPairingId: null });
  expect((await relay.status(brad)).pairings.filter(pairing => pairing.yourDefault).map(pairing => pairing.pairingId)).toEqual([own.pairingId]);
  // Brad already has a default: the second project's is cleared and his own stays.
  expect(await relay.projectSettings('second', bradsTurn)).toMatchObject({ defaultPairingId: null, personDefaultPairingId: own.pairingId });
  expect(await stored('second')).toEqual({ revision: 6, defaultPairingId: null });
  // A team default stays as it was.
  expect(await relay.projectSettings('team', bradsTurn)).toMatchObject({ revision: 2, defaultPairingId: team.pairingId });
  expect(await stored('team')).toEqual({ revision: 2, defaultPairingId: team.pairingId });
  // Unpairing a person's default Chrome leaves them none.
  expect(await relay.unpair(brad, own.pairingId)).toMatchObject({ ok: true });
  expect(await state.storage.get('browser.relay.person-default:brad')).toBeUndefined();
}));
