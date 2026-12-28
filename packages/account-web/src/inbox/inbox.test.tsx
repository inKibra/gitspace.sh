// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES, type ProjectRole } from '@gitspace/protocol/teams';
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { ChatterTopic } from '@gitspace/protocol/chatter-contract';
import type { SettingsNeed } from '@gitspace/protocol/needs-you';
import { emptyWorkspaceStatus, type WaitingItem, type WorkspacePhase } from '@gitspace/protocol-workspace';
import type { LinkedPullRequest } from '../sidebar/project-graph.js';
import { InboxSourcesContext } from './data.js';
import { AccountRow, ApprovalGroupCard, ReadRows, useReadRows, type OpenWorkspace } from './rows.js';
import { HeldActions, UNDO_MS } from './held.js';
import { inboxOf, type PullsOf } from './lines.js';
import { accountItems, approvalGroups, workspaceItems, type InboxSources, type Scope } from './model.js';

const rpc = vi.hoisted(() => ({
  answer: vi.fn(async (_input: unknown) => ({ status: 'ok', value: { accepted: true, cursor: 1 } })),
  approve: vi.fn(async (_input: unknown) => ({ status: 'ok', value: {} })),
  topicAct: vi.fn(async (_input: unknown) => ({ status: 'ok', value: {} })),
  clear: vi.fn(async (_input: unknown) => ({ status: 'ok', value: { cleared: 1 } })),
  retryRun: vi.fn(async (_input: unknown) => ({ status: 'ok', value: {} })),
  decide: vi.fn(async (_input: unknown) => ({ status: 'ok', value: {} })),
}));
// A script's code is read when its row opens.
vi.mock('result-rpc/react', async (original) => ({ ...await original<object>(), useResultQuery: () => ({ state: 'pending' }) }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { environment: { approve: rpc.approve }, runtime: { answer: rpc.answer }, chatter: { topicAct: rpc.topicAct }, needsYou: { clear: rpc.clear }, automations: { retryRun: rpc.retryRun }, bots: { secretRequests: { decide: rpc.decide } } }, stepUpRpcClient: () => ({}) }));

const NOW = Date.parse('2026-11-23T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const main = { id: '1', agent: null };
const hash = (letter: string) => `sha256:${letter.repeat(64)}`;

function row(projectId: string, workspaceId: string, items: WaitingItem[]): WorkspaceStatusRow {
  return { projectId, workspaceId, status: { ...emptyWorkspaceStatus, primaryColor: 'orange' }, preview: null, waiting: { items, more: 0 }, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since: null };
}
/** A row of Settings about nothing in particular; a test names what it is about. */
const NEED: SettingsNeed = { id: 'need', page: 'my-secrets', item: null, projectIds: null, since: null, title: 'Something waits', text: 'It waits.', note: null, action: { label: 'Open…', does: 'read' }, more: null, ask: null, waitsFor: null, workspace: null };
function sources(rows: WorkspaceStatusRow[], changes: Partial<Omit<InboxSources, 'needsYou'>> & { needsYou?: Partial<InboxSources['needsYou']> } = {}): InboxSources {
  const stamp = '2026-11-01T00:00:00.000Z';
  return {
    rows,
    directory: {
      projects: [{ id: 'crumb', name: 'Crumb', lifecycle: 'active', repositoryReference: null, baseBranch: 'develop', role: null, source: null, revision: 1, remote: null, archivedAt: null, updatedAt: stamp }],
      workspaces: [],
      placements: [],
      machines: [],
    },
    incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer: null, managesStorage: true, sponsors: new Map(), waits: null, reviews: [], ...changes, needsYou: { items: [], notices: [], settings: [], unread: [], ...changes.needsYou },
  };
}
function lifecycle(key: string, scripts: { hash: string; fileName: string }[]): WaitingItem {
  return { kind: 'lifecycle-approval', key, since: minutesAgo(9), title: 'Run workspace/materialize', characters: 25, conversation: main, phase: 'workspace/materialize', more: 0,
    scripts: scripts.map(script => ({ ...script, label: 'Materialize', phase: 'workspace/materialize' })) };
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(NOW);
  rpc.answer.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function render(value: InboxSources, node: React.ReactNode) {
  act(() => root.render(<InboxSourcesContext.Provider value={value}>{node}</InboxSourcesContext.Provider>));
}
function button(label: string | RegExp): HTMLElement {
  const found = [...document.body.querySelectorAll<HTMLElement>('button, [role="radio"], [role="checkbox"], [role="option"]')].find(element => typeof label === 'string' ? element.textContent?.trim() === label : label.test(element.textContent ?? ''));
  if (!found) throw new Error(`No button ${String(label)} in: ${document.body.textContent}`);
  return found;
}

/** Every row about no single workspace: what waits, then what is to know. */
function AccountRows({ scope, onOpen }: { scope: Scope; onOpen: OpenWorkspace }) {
  const value = useContext(InboxSourcesContext), read = useReadRows(scope);
  if (!value) return null;
  return <>
    {accountItems(value, scope, NOW).filter(item => !item.stale).map(item => <AccountRow key={item.key} item={item} onOpen={onOpen} />)}
    {approvalGroups(value, scope).map(group => <ApprovalGroupCard key={group.key} group={group} />)}
    <ReadRows rows={read} onOpen={onOpen} />
  </>;
}
const NO_PULLS: PullsOf = () => ({});
/** The Inbox of `value`, whose rows are of live workspaces. */
function inbox(value: InboxSources, scope: Scope = null, pulls = NO_PULLS) {
  const known = new Set(value.directory?.workspaces.map(({ id }) => id));
  const live = withWorkspaces(value, value.rows.map(({ workspaceId }) => workspaceId).filter(id => !known.has(id)));
  return inboxOf({ ...live, viewer: value.viewer ?? 'principal-me', directory: { ...live.directory!, workspaces: [...value.directory!.workspaces, ...live.directory!.workspaces.filter(({ id }) => !known.has(id))] } }, pulls, scope, NOW);
}

it('holds an approval until Undo runs out: taken back, nothing is sent and it shows again', async () => {
  render(sources([row('crumb', 'undone', [lifecycle('q-undone', [{ hash: hash('c'), fileName: 'scripts/undone.sh' }])])]), <AccountRows scope={null} onOpen={() => {}} />);
  act(() => button('Approve for the project').click());
  expect(container.textContent).toContain('Approved for Crumb');
  act(() => button(/^Undo/u).click());
  await act(async () => { vi.advanceTimersByTime(UNDO_MS * 2); });
  expect(rpc.answer).not.toHaveBeenCalled();
  expect(button('Approve for the project')).toBeTruthy();
});

it('sends a held approval at once when the page is hidden', async () => {
  render(sources([row('crumb', 'hidden', [lifecycle('q-hidden', [{ hash: hash('d'), fileName: 'scripts/hidden.sh' }])])]), <AccountRows scope={null} onOpen={() => {}} />);
  act(() => button('Approve for the project').click());
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  await act(async () => { window.dispatchEvent(new Event('visibilitychange')); });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  expect(rpc.answer).toHaveBeenCalledTimes(1);
});

it('shows what happens again after it was dealt with, and hides it until its source noticed the first time', async () => {
  const held = new HeldActions(), offline = new Set(['machine:oven']);
  held.hold('machine:oven', { label: 'Starting oven', about: 'Team', run: async () => {} });
  await act(async () => { held.flush(); });
  // The account still lists it, until the computer is back.
  held.settle(offline);
  expect(held.cleared('machine:oven')).toBe(true);
  held.settle(new Set());
  held.settle(offline);
  expect(held.cleared('machine:oven')).toBe(false);
});

it('Approve all approves every waiting workspace\'s card by content hash, each card once', async () => {
  const value = sources([
    row('crumb', 'kitchen', [lifecycle('q-kitchen', [{ hash: hash('a'), fileName: 'scripts/materialize.sh' }, { hash: hash('b'), fileName: 'scripts/seed.sh' }])]),
    row('crumb', 'slots', [lifecycle('q-slots', [{ hash: hash('a'), fileName: 'scripts/materialize.sh' }])]),
  ]);
  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  // One entry per content hash: materialize.sh once, though two workspaces wait on it, and it says which.
  expect(container.querySelectorAll('[data-approval]')).toHaveLength(2);
  expect(container.textContent).toContain('kitchen’s agent, slots’s agent wait for it.');
  act(() => button('Approve all 2…').click());
  act(() => button('Approve 2 for Crumb').click());
  expect(rpc.answer).not.toHaveBeenCalled();
  await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
  expect(rpc.answer.mock.calls.map(([input]) => input)).toEqual(expect.arrayContaining([
    expect.objectContaining({ projectId: 'crumb', workspaceId: 'kitchen', questionId: 'q-kitchen', answer: 'project' }),
    expect.objectContaining({ projectId: 'crumb', workspaceId: 'slots', questionId: 'q-slots', answer: 'project' }),
  ]));
  expect(rpc.answer).toHaveBeenCalledTimes(2);
});

it('lists an offline machine the account wants online, with the workspaces waiting on it', () => {
  const value = sources([], {});
  const machine = { id: 'm-ledger', label: 'ledger-cloud-2', state: 'offline' as const, rpcEndpoint: null, kind: 'sandbox' as const, notes: '', provider: 'cloudflare-sandbox' as const, desiredState: 'online' as const, lifecycleRevision: 1, operationId: null, error: null };
  render({ ...value, directory: { ...value.directory!, machines: [machine, { ...machine, id: 'm-off', label: 'switched-off', desiredState: 'offline' }], placements: [{ spaceId: 'bank-feed', projectId: 'crumb', kind: 'worktree', holderId: 'm-ledger', state: 'open', generation: 1, endpoint: null }] } },
    <AccountRows scope={null} onOpen={() => {}} />);
  expect(container.textContent).toContain('Machine ledger-cloud-2 is offline');
  expect(container.textContent).toContain('bank-feed runs on it and waits');
  expect(container.textContent).not.toContain('switched-off');
  expect(button('Start machine')).toBeTruthy();
});

it('makes one line of a workspace, however old its question, and one of an approval several wait for; issues make none', () => {
  const topic: ChatterTopic = { key: 'bun test hangs', display: 'bun test hangs', firstAt: new Date(NOW), lastAt: new Date(NOW), posts: 7, participants: [], state: 'open', stateBy: null, stateAt: null, fixedIn: null, repeats: 0, filed: null, marked: null, sameAs: null };
  const value = sources([
    row('crumb', 'a', [
      { kind: 'ask', key: 'fresh', since: minutesAgo(10), title: 'Fresh?', characters: 6, conversation: main, choices: [] },
      { kind: 'ask', key: 'old', since: minutesAgo(3 * 24 * 60), title: 'Old?', characters: 4, conversation: main, choices: [] },
      lifecycle('q-a', [{ hash: hash('a'), fileName: 'a.sh' }]),
    ]),
    row('crumb', 'b', [lifecycle('q-b', [{ hash: hash('a'), fileName: 'a.sh' }])]),
  ], { topics: new Map([['crumb', [topic]]]) });
  // The workspace with its two questions, and the one approval.
  expect(inbox(value).lines).toHaveLength(2);
  // Out of scope: nothing.
  expect(inbox(value, new Set(['ledger'])).lines).toHaveLength(0);
});

/** Crumb with the viewer's role in it, as the directory sends it. */
function asRole(value: InboxSources, viewer: string, role: ProjectRole): InboxSources {
  return { ...value, viewer, directory: { ...value.directory!, projects: value.directory!.projects.map(project => ({ ...project, viewerRole: { id: role.id, name: role.name, allowed: [...role.allowed] } })) } };
}
function heldRow(workspaceId: string, holders: string[] | undefined, title: string): WorkspaceStatusRow {
  return { ...row('crumb', workspaceId, [{ kind: 'ask', key: 'q', since: minutesAgo(5), title, characters: title.length, conversation: main, choices: [] }]), ...holders ? { holders } : {} };
}

it('an agent\'s question shows to its workspace\'s holders only, and on a free workspace to the roles that may assign; counts follow', () => {
  const rows = [heldRow('theirs', ['principal-rina'], 'Rina\'s?'), heldRow('mine', ['principal-me', 'principal-rina'], 'Ours?'), heldRow('free', undefined, 'Anyone?')];
  const asked = (value: InboxSources) => workspaceItems(value, null, NOW).map(entry => entry.item.title);
  const contributor = asRole(sources(rows), 'principal-me', DEFAULT_PROJECT_ROLES.contributor);
  expect(asked(contributor)).toEqual(['Ours?']);
  expect(inbox(contributor).lines).toHaveLength(1);
  expect(inbox(contributor).lines.map(({ key }) => key)).toEqual(['mine']);
  const lead = asRole(sources(rows), 'principal-me', DEFAULT_PROJECT_ROLES.lead);
  expect(asked(lead)).toEqual(['Ours?', 'Anyone?']);
  expect(inbox(lead).lines).toHaveLength(2);
  // No holders on any row and no role sent (a solo account, an older worker): every question shows, as before teams.
  expect(asked(sources([heldRow('a', undefined, 'One?'), heldRow('b', undefined, 'Two?')], { viewer: 'principal-me' }))).toEqual(['One?', 'Two?']);
});

it('a new holder inherits the open questions, and the holder who let go no longer sees them', () => {
  const before = [heldRow('handed', ['principal-rina'], 'Which slot length?')];
  const after = [heldRow('handed', ['principal-me'], 'Which slot length?')];
  const me = (rows: WorkspaceStatusRow[]) => asRole(sources(rows), 'principal-me', DEFAULT_PROJECT_ROLES.contributor);
  const rina = (rows: WorkspaceStatusRow[]) => asRole(sources(rows), 'principal-rina', DEFAULT_PROJECT_ROLES.contributor);
  expect(inbox(me(before)).lines).toHaveLength(0);
  expect(inbox(rina(before)).lines).toHaveLength(1);
  expect(workspaceItems(me(after), null, NOW).map(entry => entry.item.title)).toEqual(['Which slot length?']);
  expect(inbox(rina(after)).lines).toHaveLength(0);
});

function incident(objectId: string, kind: 'quarantine' | 'alert', at: string, name: string | null, reason = 'rows written'): InboxSources['incidents'][number] {
  return { objectId, className: 'SpaceAuthorityDO', name, kind, reason, at, resolvedAt: null };
}
function withWorkspaces(value: InboxSources, ids: string[]): InboxSources {
  const stamp = '2026-11-01T00:00:00.000Z';
  return { ...value, directory: { ...value.directory!, workspaces: ids.map(id => ({ id, projectId: 'crumb', name: id, branch: id, phase: 'code', kind: 'worktree', sourceKind: 'base', sourceRef: '', sourceCommit: null, lifecycle: 'active', goalId: null, revision: 1, remote: null, archivedAt: null, createdAt: stamp, updatedAt: stamp, cloudRuntime: true, relations: null })) } };
}

it('names the workspace a storage incident is about, and keeps one row per object with how many alerts it has', () => {
  const value = withWorkspaces(sources([], { incidents: [
    incident('obj-a', 'alert', minutesAgo(50), 'acct:slot-holds', '1.0M rows written'),
    incident('obj-a', 'alert', minutesAgo(5), null, '1.2M rows written'),
    incident('obj-b', 'alert', minutesAgo(20), JSON.stringify(['acct', 'crumb', 'loyalty'])),
  ] }), ['slot-holds', 'loyalty']);
  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  const rows = [...container.querySelectorAll('section')].map(card => card.textContent ?? '');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain('Storage alert: slot-holds');
  expect(rows[0]).toContain('2 alerts');
  expect(rows[0]).toContain('1.2M rows written');
  expect(rows[0]).toContain('SpaceAuthorityDO');
  expect(rows[1]).toContain('Storage alert: loyalty');
});

it('shows a storage incident\'s Inspect, Dismiss, Pause and Resume to Owners and Admins only', () => {
  const incidents = [incident('obj-a', 'alert', minutesAgo(5), 'acct:slot-holds'), incident('obj-b', 'quarantine', minutesAgo(9), 'acct:loyalty')];
  const controls = () => [...container.querySelectorAll('button')].map(element => element.textContent?.trim()).filter(label => label === 'Inspect' || label === 'Dismiss' || label === 'Pause' || label === 'Resume').sort();
  render(withWorkspaces(sources([], { incidents }), ['slot-holds', 'loyalty']), <AccountRows scope={null} onOpen={() => {}} />);
  expect(controls()).toEqual(['Dismiss', 'Inspect', 'Inspect', 'Pause', 'Resume']);
  render(withWorkspaces(sources([], { incidents, managesStorage: false }), ['slot-holds', 'loyalty']), <AccountRows scope={null} onOpen={() => {}} />);
  expect(container.textContent).toContain('Storage alert: slot-holds');
  expect(controls()).toEqual([]);
});

it('puts paused objects first, then fresh alerts newest first, and folds alerts older than two days into one uncounted line', () => {
  const value = withWorkspaces(sources([], { incidents: [
    incident('fresh-old', 'alert', minutesAgo(90), 'acct:a'),
    incident('paused-old', 'quarantine', minutesAgo(30 * 24 * 60), 'acct:b'),
    incident('fresh-new', 'alert', minutesAgo(10), 'acct:c'),
    incident('stale', 'alert', minutesAgo(27 * 24 * 60), 'acct:d'),
  ] }), ['a', 'b', 'c', 'd']);
  const machine = { id: 'm', label: 'cloud-2', state: 'offline' as const, rpcEndpoint: null, kind: 'sandbox' as const, notes: '', provider: 'cloudflare-sandbox' as const, desiredState: 'online' as const, lifecycleRevision: 1, operationId: null, error: null };
  render({ ...value, directory: { ...value.directory!, machines: [machine] } }, <AccountRows scope={null} onOpen={() => {}} />);
  const titles = () => [...container.querySelectorAll('section')].map(card => /(Paused|Storage alert): (\w)since/u.exec(card.textContent ?? '')?.[2] ?? (card.textContent?.includes('Machine cloud-2') ? 'machine' : undefined));
  expect(titles()).toEqual(['b', 'machine', 'c', 'a']);
  expect(container.textContent).toContain('Older alerts · 1');
  act(() => button(/^Older alerts/u).click());
  expect(titles()).toEqual(['b', 'machine', 'c', 'a', 'd']);
  // The paused object waits whatever its age; the stale alert does not.
  expect(inbox(value).lines).toHaveLength(3);
});

function issueTopic(key: string, posts: number, repeats: number, authors: { kind: 'workspace' | 'gitspace' | 'person'; id: string }[], minutes: number): ChatterTopic {
  return { key, display: key, firstAt: new Date(NOW - 600 * 60_000), lastAt: new Date(NOW - minutes * 60_000), posts, participants: authors.map(author => ({ ...author, name: author.id })), state: 'open', stateBy: null, stateAt: null, fixedIn: null, repeats, filed: null, marked: null, sameAs: null };
}

it('shows a failing automation with who enabled it and counts it; Run again runs its failed run again after Undo runs out', async () => {
  const failing = { id: 'row-1', kind: 'automation' as const, projectId: 'crumb', since: minutesAgo(40), updatedAt: minutesAgo(5), count: 2,
    automation: { automationId: 'nightly', name: 'Nightly triage', runId: 'run-9', outcome: 'Failed: the lockfile is out of date', enabledBy: { principalId: 'p-theo', name: 'Theo' } } };
  const unrecorded = { ...failing, id: 'row-2', automation: { ...failing.automation, automationId: 'old', name: 'Old sweep', enabledBy: null } };
  const value = sources([], { needsYou: { items: [failing, unrecorded], notices: [] } });
  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  const cards = [...container.querySelectorAll('[data-needs-you]')].map(card => card.textContent);
  expect(cards[0]).toContain('Nightly triage failed 2 times in a row');
  expect(cards[0]).toContain('Crumb · automation · Enabled by Theo · Failed: the lockfile is out of date');
  expect(cards[1]).toContain('Who enabled it is not recorded');
  expect(inbox(value).lines).toHaveLength(2);
  expect(inbox(value, new Set(['other'])).lines).toHaveLength(0);

  act(() => button('Run again').click());
  expect(container.textContent).toContain('Running again · Nightly triage');
  await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
  expect(rpc.retryRun).toHaveBeenCalledExactlyOnceWith({ projectId: 'crumb', runId: 'run-9' });
});

it('says that the agent answered a note of the viewer’s, uncounted, and Show leads to the note', () => {
  const value = sources([], { needsYou: { items: [], notices: [{ id: 4, at: minutesAgo(3), actor: 'Maya', kind: 'note.answered', workspace: { workspaceId: 'menu', name: 'Winter menu', projectId: 'crumb' }, excerpt: 'Larger date', noteId: 'note-1' }] } });
  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  expect(container.querySelector('[data-notice-row]')?.textContent).toContain('The agent in Winter menu answered your note: “Larger date”');
  expect(inbox(value).lines).toHaveLength(0);
  act(() => button('Show').click());
  expect(Object.fromEntries(new URLSearchParams(window.location.search))).toMatchObject({ project: 'crumb', workspace: 'menu', note: 'note-1' });
  // From the Inbox the workspace itself opens, with nothing of the Inbox in its address.
  window.history.replaceState(null, '', '/inbox?line=menu&note=old');
  act(() => button('Show').click());
  expect(window.location.pathname).toBe('/');
  expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({ project: 'crumb', workspace: 'menu', note: 'note-1' });
  window.history.replaceState(null, '', '/');
});

it('shows a bot’s request to use its own secret once, naming the workspace and the use, and Deny sends the reason', async () => {
  const ask = { requestId: 'req-1', bot: { principalId: 'b-release', name: 'Release bot' }, name: 'NPM_PUBLISH_TOKEN', workspaceId: 'ws-1', workspace: 'release-2026-11', use: { kind: 'script' as const, label: 'publish v2' }, expiresAt: '2026-11-23T12:50:00.000Z' };
  const value = sources([], { viewer: 'p-theo', needsYou: { items: [{ id: 'row-9', kind: 'bot-secret', projectId: 'crumb', since: minutesAgo(10), updatedAt: minutesAgo(10), count: 1, botSecret: ask }], notices: [] } });
  render(value, <AccountRows scope={new Set(['crumb'])} onOpen={() => {}} />);
  const card = container.querySelector('[data-needs-you="row-9"]')?.textContent;
  expect(card).toContain('Release bot asks to use NPM_PUBLISH_TOKEN');
  expect(card).toContain('Crumb · release-2026-11 · for script publish v2 · once, and it waits until you decide');
  expect(button('Approve with passkey')).toBeTruthy();
  render(value, <AccountRows scope={new Set(['other'])} onOpen={() => {}} />);
  expect(container.querySelector('[data-needs-you="row-9"]')).toBeNull();

  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  act(() => button('Deny').click());
  const reason = document.body.querySelector<HTMLInputElement>('input[placeholder="not for production"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(reason, 'not before the freeze lifts');
    reason.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const deny = [...document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')].find(element => element.textContent?.trim() === 'Deny');
  await act(async () => { deny?.click(); });
  expect(rpc.decide).toHaveBeenCalledExactlyOnceWith({ requestId: 'req-1', decision: 'denied', reason: 'not before the freeze lifts' });
  expect(document.body.textContent).toContain('Release bot’s next try of this use fails with your reason.');
});

it('shows what waits for the viewer in Settings, counted, in its project’s scope, and its button opens it there; what waits for others is not listed', () => {
  const told: SettingsNeed = { ...NEED, id: 'none:crumb:NPM_TOKEN:p-mina', page: 'secrets', item: 'ask:crumb:NPM_TOKEN', projectIds: ['crumb'], title: 'Mina has no NPM_TOKEN', note: '“I have no npm account”', action: { label: 'Answer…', does: 'answer:p-mina' } };
  const value = sources([], { viewer: 'p-theo', needsYou: { settings: [told, { ...NEED, id: 'mine:crumb:OVEN_TOKEN', title: 'Your OVEN_TOKEN', waitsFor: 'Maya' }] } });
  render(value, <AccountRows scope={new Set(['crumb'])} onOpen={() => {}} />);
  const cards = [...container.querySelectorAll('[data-account-row="settings"]')].map((card) => card.textContent);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toContain('Mina has no NPM_TOKENCrumb · Team secrets & values“I have no npm account”');
  expect(inbox(value).lines).toHaveLength(1);
  act(() => button('Answer…').click());
  expect(`${window.location.pathname}${window.location.search}`).toBe('/settings?page=secrets&item=ask%3Acrumb%3ANPM_TOKEN&do=answer%3Ap-mina');
  render(value, <AccountRows scope={new Set(['other'])} onOpen={() => {}} />);
  expect(container.querySelector('[data-account-row="settings"]')).toBeNull();
});

it('shows the legacy API clients revoked soon in every project’s scope, each with who it acts as, and opens them in Settings', () => {
  const row = { id: 'row-5', kind: 'api-clients' as const, since: minutesAgo(60), updatedAt: minutesAgo(60), count: 1, apiClients: { revokesAt: '2026-12-23T11:00:00.000Z', clients: [
    { deviceId: 'd-1', label: 'release-ci', holder: { principalId: 'p-theo', name: 'Theo' } }, { deviceId: 'd-2', label: 'nightly', holder: { principalId: 'p-maya', name: 'Maya' } },
  ] } };
  const value = sources([], { viewer: 'p-maya', needsYou: { items: [row], notices: [] } });
  render(value, <AccountRows scope={new Set(['crumb'])} onOpen={() => {}} />);
  const card = container.querySelector('[data-needs-you="row-5"]')?.textContent;
  expect(card).toContain('2 API clients are revoked Dec 23');
  expect(card).toContain('Team · API clients · release-ci (Theo), nightly (Maya) · GitSpace no longer makes API clients; make a bot for each');
  expect(inbox(value, new Set(['other'])).lines).toHaveLength(1);
  act(() => button('Open them').click());
  expect(new URLSearchParams(window.location.search).get('page')).toBe('passkeys');
});

it('lists a kind that Settings settles only as its Settings row, and not twice', () => {
  const row = { id: 'row-6', kind: 'slack-update' as const, since: minutesAgo(60), updatedAt: minutesAgo(60), count: 1, slackUpdate: { scopes: ['channels:history', 'im:history'] } };
  const need: SettingsNeed = { ...NEED, id: 'row-6', page: 'team-slack', title: 'Reinstall the Slack app', action: { label: 'Reinstall…', does: 'update' } };
  const value = sources([], { viewer: 'p-maya', needsYou: { items: [row], settings: [need] } });
  render(value, <AccountRows scope={new Set(['crumb'])} onOpen={() => {}} />);
  expect(container.querySelectorAll('[data-account-row="settings"]')).toHaveLength(1);
  expect(container.querySelector('[data-needs-you]')).toBeNull();
  expect(inbox(value, new Set(['other'])).lines).toHaveLength(1);
  act(() => button('Reinstall…').click());
  expect(`${window.location.pathname}${window.location.search}`).toBe('/settings?page=team-slack&do=update');
});

it('shows an Environment proposal in its project’s scope, naming the proposer, base and sections, and Review opens its diff', () => {
  const row = { id: 'row-8', kind: 'environment' as const, projectId: 'crumb', since: minutesAgo(20), updatedAt: minutesAgo(20), count: 1,
    environment: { n: 4, baseN: 3, summary: 'Tests use bun run test', by: { principalId: 'p-theo', name: 'Theo' }, sections: ['Base', 'Browser origins'] } };
  const value = sources([], { needsYou: { items: [row], notices: [] } });
  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  const card = container.querySelector('[data-needs-you="row-8"]')?.textContent;
  expect(card).toContain('Revision 4: Tests use bun run test');
  expect(card).toContain('Crumb · Environment proposal · Theo proposed it against revision 3 · changes Base, Browser origins');
  expect(inbox(value, new Set(['crumb'])).lines).toHaveLength(1);
  expect(inbox(value, new Set(['other'])).lines).toHaveLength(0);
  act(() => button('Review').click());
  const opened = new URLSearchParams(window.location.search);
  expect([opened.get('project'), opened.get('page'), opened.get('revision')]).toEqual(['crumb', 'environment', '4']);
});

it('counts a script waiting in a workspace once, as its approver’s row, and marks that workspace for them; its holder who can’t approve it gets no row', () => {
  const waiting: WaitingItem = { kind: 'script', key: 'script:script-1@2', since: minutesAgo(5), title: 'seed-staging-db v2 is waiting for approval to run by name.', characters: 57, conversation: main, scriptId: 'script-1', n: 2, name: 'seed-staging-db' };
  const approval = { id: 'row-9', kind: 'script' as const, projectId: 'crumb', since: minutesAgo(5), updatedAt: minutesAgo(5), count: 1,
    script: { scriptId: 'script-1', n: 2, name: 'seed-staging-db', description: 'Seeds the staging database', scope: 'project' as const, workspaceId: 'slot-holds', by: { principalId: 'p-theo', name: 'Theo' }, forwarded: false, refusal: null } };
  const held = { ...row('crumb', 'slot-holds', [waiting]), holders: ['p-maya'] };
  // The approver: one row (the approval's), and the workspace is among those that need them.
  const approver = sources([held], { viewer: 'p-sam', needsYou: { items: [approval], settings: [{ ...NEED, id: 'script:script-1@2', page: 'my-scripts', item: 'script-1', projectIds: ['crumb'], title: 'Approve seed-staging-db v2' }] } });
  expect(inbox(approver, new Set(['crumb'])).lines).toHaveLength(1);
  expect(inbox(approver).lines.map(({ key }) => key)).toEqual(['slot-holds']);
  // Its holder, who can't approve it: the workspace's open item is no row of theirs.
  const holder = sources([held], { viewer: 'p-maya' });
  expect(inbox(holder, new Set(['crumb'])).lines).toHaveLength(0);
  expect(inbox(holder).lines.map(({ key }) => key)).toEqual([]);
  // Before the viewer is known it is still no row.
  expect(workspaceItems(sources([held]), null, NOW)).toEqual([]);
});

it('lists a notice without counting it, and Got it clears it after Undo runs out', async () => {
  const notice = { id: 7, at: minutesAgo(30), actor: 'Maya', kind: 'handle.taken-over' as const, workspace: { workspaceId: 'slot-holds', name: 'Slot holds', projectId: 'crumb' } };
  const value = sources([], { needsYou: { items: [], notices: [notice] } });
  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  expect(container.querySelector('[data-notice-row="7"]')?.textContent).toContain('Maya took over Slot holds; you no longer hold it30m ago · not counted');
  expect(inbox(value).lines).toHaveLength(0);
  act(() => button('Got it').click());
  await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
  expect(rpc.clear).toHaveBeenCalledExactlyOnceWith({ noticeIds: [7] });
  expect(container.querySelector('[data-notice-row]')).toBeNull();
});

it('names an issue\'s project, its posts, repeats and the workspaces GitSpace posted for, and groups one issue open in several projects', async () => {
  const failure = 'gitspace.ProcessExit: machine unreachable';
  const value = withWorkspaces(sources([], { topics: new Map([
    ['crumb', [issueTopic(failure, 1, 13, [{ kind: 'gitspace', id: 'slot-holds' }], 5), issueTopic('menu prices off', 3, 0, [{ kind: 'workspace', id: 'a' }, { kind: 'workspace', id: 'b' }, { kind: 'person', id: 'maya' }, { kind: 'workspace', id: 'c' }], 50)]],
    ['ledger', [issueTopic(failure, 1, 6, [{ kind: 'gitspace', id: 'bank-feed' }], 30)]],
  ]) }), ['slot-holds', 'a', 'b', 'c']);
  value.directory!.projects.push({ ...value.directory!.projects[0]!, id: 'ledger', name: 'Ledger' });
  const opened: string[] = [];
  render(value, <AccountRows scope={null} onOpen={(projectId, workspaceId) => opened.push(`${projectId}/${workspaceId}`)} />);
  const rows = [...container.querySelectorAll('section')].map(card => card.textContent ?? '');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain('2 projects');
  expect(rows[0]).toContain('2 posts · 19 repeats from slot-holds and bank-feed · in Crumb, Ledger');
  expect(rows[1]).toContain('Crumb');
  expect(rows[1]).toContain('3 posts from 3 workspaces');
  // Open on a grouped issue picks the project first, then opens the workspace that posted there.
  act(() => [...container.querySelectorAll('button')].find(element => element.textContent === 'Open')!.click());
  expect(opened).toEqual([]);
  act(() => button(/^Ledger/u).click());
  expect(opened).toEqual(['ledger/bank-feed']);
  // Dismiss closes the topic in every project it is open in.
  act(() => [...container.querySelectorAll('section')][0]!.querySelectorAll('button').forEach(element => { if (element.textContent === 'Dismiss') element.click(); }));
  await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
  expect(rpc.topicAct.mock.calls.map(([input]) => input)).toEqual([
    { projectId: 'crumb', key: failure, action: { kind: 'state', state: 'dismissed', fixedIn: null } },
    { projectId: 'ledger', key: failure, action: { kind: 'state', state: 'dismissed', fixedIn: null } },
  ]);
});

it('an approval card shows only to a role that may approve environment requests, held workspace or not', () => {
  const rows = [row('crumb', 'parser', [lifecycle('q-run', [{ hash: hash('a'), fileName: 'bundle.json' }])])];
  const engineer = asRole(sources(rows), 'principal-me', DEFAULT_PROJECT_ROLES.engineer);
  const contributor = asRole(sources(rows), 'principal-me', DEFAULT_PROJECT_ROLES.contributor);
  expect(approvalGroups(engineer, null).flatMap(group => group.entries.map(entry => entry.hash))).toEqual([hash('a')]);
  expect(approvalGroups(contributor, null)).toEqual([]);
  expect(inbox(contributor).lines).toHaveLength(0);
});

it('a proposed plan shows to its holders only when their role may move into Work', () => {
  const plan: WaitingItem = { kind: 'plan', key: 'q-plan', since: minutesAgo(5), title: 'Plan: stamps', characters: 12, conversation: main, choices: [] };
  const rows = [{ ...row('crumb', 'mine', [plan]), holders: ['principal-me'] }];
  expect(workspaceItems(asRole(sources(rows), 'principal-me', DEFAULT_PROJECT_ROLES.contributor), null, NOW).map(entry => entry.item.key)).toEqual(['q-plan']);
  expect(workspaceItems(asRole(sources(rows), 'principal-me', DEFAULT_PROJECT_ROLES.designer), null, NOW)).toEqual([]);
});

it('in a workspace only bots hold, a question shows to the bot’s sponsor at once and to the Leads after 30 minutes, never to a non-member; a plan to any role that may move into Work', () => {
  const question = (minutes: number): WaitingItem => ({ kind: 'ask', key: 'q', since: minutesAgo(minutes), title: 'Which tag?', characters: 10, conversation: main, choices: [] });
  const plan: WaitingItem = { kind: 'plan', key: 'q-plan', since: minutesAgo(5), title: 'Plan: release', characters: 13, conversation: main, choices: [] };
  const sponsors = new Map([['bot-release', 'principal-rina']]);
  const held = (items: WaitingItem[], holders = ['bot-release']) => sources([{ ...row('crumb', 'release', items), holders }], { sponsors });
  const keys = (value: InboxSources) => workspaceItems(value, null, NOW).map(entry => entry.item.key);

  expect(keys(asRole(held([question(5)]), 'principal-rina', DEFAULT_PROJECT_ROLES.contributor))).toEqual(['q']);
  expect(keys(asRole(held([question(29)]), 'principal-me', DEFAULT_PROJECT_ROLES.lead))).toEqual([]);
  expect(keys(asRole(held([question(30)]), 'principal-me', DEFAULT_PROJECT_ROLES.lead))).toEqual(['q']);
  expect(inbox(asRole(held([question(30)]), 'principal-me', DEFAULT_PROJECT_ROLES.lead)).lines).toHaveLength(1);
  expect(keys(asRole(held([question(30)]), 'principal-theo', DEFAULT_PROJECT_ROLES.contributor))).toEqual([]);
  // A person holding it with the bot is asked instead, as in any held workspace.
  expect(keys(asRole(held([question(30)], ['bot-release', 'principal-theo']), 'principal-me', DEFAULT_PROJECT_ROLES.lead))).toEqual([]);
  // The sponsor not in the project: their directory does not list it.
  const outside = held([question(30)]);
  expect(keys({ ...outside, viewer: 'principal-rina', directory: { ...outside.directory!, projects: [] } })).toEqual([]);

  expect(keys(asRole(held([plan]), 'principal-theo', DEFAULT_PROJECT_ROLES.contributor))).toEqual(['q-plan']);
  expect(keys(asRole(held([plan]), 'principal-theo', DEFAULT_PROJECT_ROLES.designer))).toEqual([]);
});

const asked = (key: string, changes: Partial<WaitingItem & { kind: 'ask' }> = {}): WaitingItem => ({ kind: 'ask', key, since: minutesAgo(5), title: '**Which** tag?', characters: 14, conversation: main, choices: [], ...changes });
const idle = { ...emptyWorkspaceStatus, primaryColor: 'blue' as const };
const pull = (state: LinkedPullRequest['state'], checks: LinkedPullRequest['checks'] = 'passing'): LinkedPullRequest => ({ number: 7, title: 'Show the prices', url: null, state, checks });
/** A workspace of the viewer whose agent's turn ended, in a phase, with its pull requests. */
function finished(phase: WorkspacePhase, pulls: LinkedPullRequest[], changes: Partial<WorkspaceStatusRow> = {}, stackedOn: string | null = null) {
  const value = withWorkspaces(sources([{ ...row('crumb', 'shop', []), status: idle, holders: ['principal-me'], since: minutesAgo(60), ...changes }], { viewer: 'principal-me' }), ['shop', 'under']);
  value.directory!.workspaces = value.directory!.workspaces.map(workspace => ({ ...workspace, phase: workspace.id === 'shop' ? phase : 'code', relations: { dependsOn: [], relatedTo: [], stackedOn: workspace.id === 'shop' ? stackedOn : null } }));
  return inboxOf(value, () => ({ shop: pulls, under: [pull('open')] }), null, NOW);
}

it('names a workspace by the first thing that waits, and opens all of it, its script too', () => {
  const approval = { id: 'row-1', kind: 'script' as const, projectId: 'crumb', since: minutesAgo(3), updatedAt: minutesAgo(3), count: 1, script: { scriptId: 's', n: 1, name: 'read-till-sales', description: 'Reads the sales', scope: 'project' as const, workspaceId: 'till', by: { principalId: 'p', name: 'Theo' }, forwarded: false, refusal: null } };
  const { lines } = inbox(sources([{ ...row('crumb', 'till', [asked('q'), asked('q2')]), holders: ['principal-me'], asked: { by: 'principal-me', text: 'Read the sales' } }], { viewer: 'principal-me', needsYou: { items: [approval], settings: [{ ...NEED, id: 'script:s@1' }] } }));
  expect(lines).toMatchObject([{ key: 'till', kind: 'question', title: 'Which tag?', more: 2, about: 'You: “Read the sales”', bodies: [{ kind: 'workspace', part: 'message' }, { kind: 'script', scriptId: 's', n: 1 }] }]);
});

it('says of a browser and a sign-in what they want in a sentence, and of a failure what the provider said', () => {
  const one = (item: WaitingItem) => inbox(sources([{ ...row('crumb', 'a', [item]), holders: ['principal-me'] }])).lines[0];
  const base = { key: 'q', since: minutesAgo(5), characters: 9, conversation: main };
  expect(one({ ...base, kind: 'takeover', title: 'The cart is full. Please pay, then hand the tab back.' })).toMatchObject({ kind: 'question', label: 'Browser', title: 'The cart is full.' });
  expect(one({ ...base, kind: 'secure-input', title: 'Sign in to the till' })).toMatchObject({ kind: 'question', label: 'Sign-in', title: 'Sign in to the till' });
  expect(one({ ...base, kind: 'failed', title: '400: {"message":"The key has reached its limit.","code":400}' })).toMatchObject({ kind: 'stuck', title: 'The key has reached its limit.' });
});

it('has a line of its own for a sign-in and for what a running script asks, also in a workspace put off', () => {
  const at = { projectId: 'crumb', since: minutesAgo(1), updatedAt: minutesAgo(1), count: 1 }, expiresAt = new Date(NOW + 600_000).toISOString();
  const signIn = { person: { principalId: 'principal-me', name: 'Me' }, workspaceId: 'a', workspace: 'Menu', machine: 'Studio', conversationId: 'main', terminal: null, expiresAt, signsIn: true,
    ask: { id: '00000000-0000-4000-8000-000000000001', site: 'dash.cloudflare.example', way: 'address' as const, program: 'wrangler', command: 'npx wrangler login', why: null, opened: false } };
  const scriptPrompt = { runId: 'run', step: 0, script: 'aws-login', n: 1, prompt: 'AWS_CODE', label: 'The code from your phone', kind: 'code' as const, workspaceId: 'a', workspace: 'Menu', url: 'https://riverbend.example/secure-input/made-up/prompt', expiresAt };
  const items = [{ ...at, id: 'one', kind: 'sign-in' as const, signIn }, { ...at, id: 'two', kind: 'script-prompt' as const, scriptPrompt }, { ...at, id: 'theirs', kind: 'sign-in' as const, signIn: { ...signIn, ask: null } }];
  const { lines } = inbox(sources([], { viewer: 'principal-me', waits: { requests: [], later: [{ workspaceId: 'a', until: null, since: null, at: minutesAgo(5) }] }, needsYou: { items } }));
  expect(lines).toMatchObject([
    { kind: 'question', label: 'Sign-in', title: 'wrangler wants you to sign in at dash.cloudflare.example', about: 'Menu' },
    { kind: 'question', label: 'Sign-in', title: 'aws-login asks: The code from your phone', about: 'Menu' },
  ]);
});

it('asks for a review once only that is missing: an open pull request in any phase, or none in Review for a week', () => {
  expect(finished('plan', [pull('open')], { guide: 'People see the price' }).lines).toMatchObject([{ kind: 'review', title: 'People see the price', bodies: [{ kind: 'workspace', part: 'review' }] }]);
  expect(finished('code', [pull('open')]).lines).toMatchObject([{ title: 'Show the prices' }]);
  for (const [phase, pulls, changes, on] of [
    ['review', [pull('draft')]], ['review', [pull('open', 'failing')]], ['review', [pull('open', 'pending')]], ['code', []], ['review', [], { since: minutesAgo(8 * 24 * 60) }],
    ['review', [pull('open')], { status: { ...idle, primaryColor: 'green' } }], ['review', [pull('open')], { holders: ['principal-rina'] }], ['review', [pull('open')], {}, 'under'],
  ] satisfies [WorkspacePhase, LinkedPullRequest[], Partial<WorkspaceStatusRow>?, string?][]) expect(finished(phase, pulls, changes, on ?? null).lines).toEqual([]);
  expect(finished('review', []).lines).toHaveLength(1);
});

it('merged work asks nothing more, and archived work neither', () => {
  const question = { waiting: { items: [asked('q')], more: 0 }, status: { ...idle, primaryColor: 'orange' as const } };
  expect(finished('review', [pull('merged')], question)).toMatchObject({ lines: [], merged: [{ key: 'shop', archivable: true }] });
  // Work that goes on after a merge is in Work again, and asks.
  expect(finished('code', [pull('merged')], question).lines).toHaveLength(1);
  const value = withWorkspaces(sources([{ ...row('crumb', 'shop', [asked('q')]), holders: ['principal-me'] }]), ['shop']);
  value.directory!.workspaces = value.directory!.workspaces.map(workspace => ({ ...workspace, archivedAt: minutesAgo(1) }));
  expect(inbox(value).lines).toEqual([]);
});

it('a machine\u2019s setup that waits for a script asks no agent: its script is approved, and nobody can put it off with Not now', async () => {
  const setup: WaitingItem = { ...lifecycle('setup:oven:workspace/materialize', [{ hash: hash('e'), fileName: '10-printer.sh' }]), kind: 'lifecycle-approval', machineId: 'oven' } as WaitingItem;
  const value = sources([row('crumb', 'labels', [setup])]);
  expect(inbox(value).lines).toMatchObject([{ kind: 'approval', title: 'May it run 10-printer.sh?', about: 'The setup waits for it' }]);
  render(value, <AccountRows scope={null} onOpen={() => {}} />);
  expect(container.textContent).not.toContain('Not now');
  act(() => button('Approve for the project').click());
  await act(async () => { vi.advanceTimersByTime(UNDO_MS + 100); });
  expect(rpc.approve).toHaveBeenCalledExactlyOnceWith({ spaceId: 'labels', scope: 'project', executionHash: hash('e') });
  expect(rpc.answer).not.toHaveBeenCalled();
});
