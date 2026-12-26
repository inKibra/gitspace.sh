// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ListedAccountSecret, ListedProjectSecret, PersonalSecret, PersonalSecretAsked, SecretAsk, SecretAskPeople, SecretAskTold, SecretUses, SecretUseView } from '@gitspace/protocol/rpc-contract';
import type { SecretRule } from '@gitspace/protocol/secret-rules';
import { DEFAULT_PROJECT_ROLES, type AccountRole } from '@gitspace/protocol/teams';
import type * as LiveNotices from '../live-notices.js';
import { SecretsPage } from './secrets.js';

const rpc = vi.hoisted(() => ({
  roles: vi.fn(), team: vi.fn(), putTeam: vi.fn(), dropTeam: vi.fn(), grant: vi.fn(), revoke: vi.fn(), project: vi.fn(), put: vi.fn(), drop: vi.fn(), rule: vi.fn(), uses: vi.fn(),
  asks: vi.fn(), setAsk: vi.fn(), dropAsk: vi.fn(), askRule: vi.fn(), people: vi.fn(), waiting: vi.fn(), answer: vi.fn(),
  mine: vi.fn(), asked: vi.fn(), setMine: vi.fn(), dropMine: vi.fn(), limitMine: vi.fn(), decline: vi.fn(), values: vi.fn(), putValue: vi.fn(), dropValue: vi.fn(),
}));
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    projectRoles: { list: rpc.roles }, configuration: { values: { get: rpc.values, put: rpc.putValue, delete: rpc.dropValue } },
    secrets: {
      account: { list: rpc.team, put: rpc.putTeam, delete: rpc.dropTeam, grant: rpc.grant, revoke: rpc.revoke }, list: rpc.project, put: rpc.put, delete: rpc.drop, rule: { set: rpc.rule }, uses: rpc.uses,
      asks: { list: rpc.asks, set: rpc.setAsk, delete: rpc.dropAsk, rule: { set: rpc.askRule }, people: rpc.people, waiting: rpc.waiting, answer: rpc.answer },
      personal: { list: rpc.mine, asked: rpc.asked, set: rpc.setMine, delete: rpc.dropMine, rule: { set: rpc.limitMine }, decline: rpc.decline },
    },
  },
  stepUpRpcClient: vi.fn(),
}));
vi.mock('../live-notices.js', async (original) => ({ ...await original<typeof LiveNotices>(), useLiveChanges: () => 0 }));

const projects = [{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'storefront', name: 'Storefront' }];
/** Who looks, and their role in each project. */
interface Viewer { principalId: string; accountRole: AccountRole; roles: Readonly<Record<string, 'lead' | 'engineer' | 'contributor' | 'viewer'>> }
const maya: Viewer = { principalId: 'maya', accountRole: 'owner', roles: {} };
const theo: Viewer = { principalId: 'theo', accountRole: 'member', roles: { riverbend: 'lead' } };
const mina: Viewer = { principalId: 'mina', accountRole: 'member', roles: { riverbend: 'engineer', storefront: 'viewer' } };
const session = vi.hoisted(() => {
  const state: { viewer: { principalId: string; accountRole: string }; projects: { id: string; viewerRole?: { id: string; name: string; allowed: readonly string[] } }[] } = { viewer: { principalId: 'maya', accountRole: 'owner' }, projects: [] };
  return state;
});
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => ({ ...session.viewer, owner: { principalId: 'maya', name: 'Maya' } }),
  useAccountDirectorySnapshot: () => ({ value: { projects: session.projects } }),
}));

const stamp = '2026-11-20T09:00:00.000Z';
const ok = <T,>(value: T) => ({ status: 'ok', value });
const rule = (projectRoles: SecretRule['projectRoles'], accountRoles: SecretRule['accountRoles'] = []): SecretRule => ({ accountRoles, projectRoles, whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false });
const use = (id: string, name: string, owner: SecretUseView['owner'] = null): SecretUseView => ({ kind: 'script', id, name, projectId: null, owner, ranAt: null });

/** What the cloud holds, changed by the calls below. */
interface Cloud { team: ListedAccountSecret[]; projects: ListedProjectSecret[]; values: Record<string, string>; asks: SecretAsk[]; people: SecretAskPeople[]; uses: SecretUses[]; mine: PersonalSecret[]; asked: PersonalSecretAsked[]; told: SecretAskTold[] }
let cloud: Cloud;
const askRule = rule([{ projectId: 'riverbend', roles: ['lead', 'engineer'] }]);
function shared(name: string, on: readonly string[], who: SecretRule): ListedAccountSecret {
  return { name, revision: 3, updatedAt: stamp, updatedBy: 'maya', grants: on.map((projectId) => ({ projectId, projectSpaceEnabled: true, workspacesEnabled: true })), rule: { rule: who, stored: true, revision: 1 } };
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  cloud = {
    team: [shared('PAYMENTS_API_KEY', ['riverbend'], rule([{ projectId: 'riverbend', roles: ['lead'] }], ['owner', 'admin']))],
    projects: [{ name: 'OVEN_TOKEN', projectId: 'riverbend', revision: 1, updatedAt: stamp, updatedBy: 'theo', rule: { rule: rule([{ projectId: 'riverbend', roles: ['lead'] }]), stored: true, revision: 1 } }],
    values: { SUPPORT_EMAIL: 'help@crumbco.example' },
    asks: [{ projectId: 'riverbend', name: 'NPM_TOKEN', description: 'Your npm token, from npm’s settings', rule: askRule, filled: 1, updatedAt: stamp, updatedBy: 'theo' }],
    people: [{ name: 'NPM_TOKEN', askedBy: { principalId: 'theo', name: 'Theo' }, people: [
      { principalId: 'theo', name: 'Theo', state: 'set', note: '', answer: '' }, { principalId: 'mina', name: 'Mina', state: 'told', note: 'I have no npm account', answer: '' }, { principalId: 'sam', name: 'Sam', state: 'waiting', note: '', answer: '' },
    ] }],
    uses: [{ scope: 'team', projectId: null, name: 'PAYMENTS_API_KEY', uses: [use('s-deploy', 'deploy'), use('s-refund', 'refund')] }],
    mine: [], asked: [], told: [],
  };
  for (const mock of Object.values(rpc)) mock.mockReset().mockImplementation(async () => ok({}));
  rpc.roles.mockImplementation(async () => ok(Object.values(DEFAULT_PROJECT_ROLES).map(({ id, name }) => ({ roleId: id, name }))));
  rpc.team.mockImplementation(async () => ok(cloud.team));
  rpc.project.mockImplementation(async ({ projectId }: { projectId: string }) => ok(cloud.projects.filter((secret) => secret.projectId === projectId)));
  rpc.values.mockImplementation(async ({ projectId }: { projectId?: string }) => ok({ global: cloud.values, project: projectId === undefined ? undefined : {}, effective: cloud.values }));
  rpc.asks.mockImplementation(async ({ projectId }: { projectId: string }) => ok(cloud.asks.filter((ask) => ask.projectId === projectId)));
  rpc.people.mockImplementation(async ({ projectId }: { projectId: string }) => ok(projectId === 'riverbend' ? cloud.people : []));
  rpc.uses.mockImplementation(async () => ok(cloud.uses));
  rpc.waiting.mockImplementation(async () => ok(cloud.told));
  rpc.mine.mockImplementation(async () => ok(cloud.mine));
  rpc.asked.mockImplementation(async () => ok(cloud.asked));
  const setGrant = (name: string, projectId: string, switches: { projectSpaceEnabled: boolean; workspacesEnabled: boolean } | null) => {
    cloud.team = cloud.team.map((secret) => secret.name !== name ? secret : { ...secret, grants: [...secret.grants.filter((grant) => grant.projectId !== projectId), ...(switches ? [{ projectId, ...switches }] : [])] });
  };
  rpc.grant.mockImplementation(async ({ name, projectId, ...switches }: { name: string; projectId: string; projectSpaceEnabled: boolean; workspacesEnabled: boolean }) => { setGrant(name, projectId, switches); return ok({}); });
  rpc.revoke.mockImplementation(async ({ name, projectId }: { name: string; projectId: string }) => { setGrant(name, projectId, null); return ok({}); });
  rpc.dropTeam.mockImplementation(async ({ name }: { name: string }) => { cloud.team = cloud.team.filter((secret) => secret.name !== name); return ok({}); });
  rpc.putTeam.mockImplementation(async ({ name }: { name: string }) => { cloud.team = [...cloud.team, { ...shared(name, [], rule([])), revision: 1 }]; return ok({}); });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function show(viewer: Viewer, whose: 'yours' | 'team', address = '') {
  session.viewer = { principalId: viewer.principalId, accountRole: viewer.accountRole };
  session.projects = projects.flatMap(({ id }) => { const role = viewer.roles[id]; return role === undefined ? viewer.accountRole === 'owner' ? [{ id }] : [] : [{ id, viewerRole: { id: role, name: DEFAULT_PROJECT_ROLES[role].name, allowed: [...DEFAULT_PROJECT_ROLES[role].allowed] } }]; });
  window.history.replaceState(null, '', `/settings?page=${whose === 'team' ? 'secrets' : 'my-secrets'}${address}`);
  await act(() => root.render(<SecretsPage whose={whose} heading={{ kicker: 'Team · Crumb & Co', title: 'Secrets & values' }} projects={projects.filter(({ id }) => session.projects.some((project) => project.id === id))} />));
  await settle();
}
const listed = () => [...container.querySelectorAll('[data-item]')].map((row) => row.getAttribute('data-item'));
const panel = () => container.querySelector<HTMLElement>('[data-side-panel]');
const dialog = () => document.body.querySelector<HTMLElement>('[data-flow]');
const region = (label: string) => container.querySelector<HTMLElement>(`section[aria-label^="${label}"]`);
const button = (name: string, within: ParentNode = document.body) => [...within.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
const click = async (name: string) => { const found = button(name); if (!found) throw new Error(`No button ${name}`); await press(found); };
const open = (id: string) => press(container.querySelector<HTMLElement>(`[data-item="${id}"]`));
async function choose(menu: string, option: string) {
  await press(document.body.querySelector<HTMLElement>(`[role="combobox"][aria-label="${menu}"]`) ?? button(menu));
  await press([...document.body.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"]')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent) === option));
}
async function type(value: string, within: ParentNode | null = dialog(), nth = 0) {
  const input = [...within?.querySelectorAll<HTMLInputElement>('input:not([type="hidden"]):not([type="radio"])') ?? []][nth];
  if (!input) throw new Error('No field');
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}

it('lists the team’s and the projects’ secrets and values for an Owner, with where each is on, who can use it and what uses it', async () => {
  await show(maya, 'team');
  expect(listed()).toEqual(['secret:PAYMENTS_API_KEY', 'value:SUPPORT_EMAIL', 'ask:riverbend:NPM_TOKEN', 'secret:riverbend:OVEN_TOKEN']);
  const cells = (id: string) => [...container.querySelectorAll(`[data-item="${id}"] td`)].map((cell) => cell.textContent);
  expect(cells('secret:PAYMENTS_API_KEY')).toEqual(['PAYMENTS_API_KEYUsed by deploy +1', 'Riverbend Bakery', 'Owners, Admins, and Leads']);
  expect(cells('value:SUPPORT_EMAIL')).toEqual(['SUPPORT_EMAILPlain value · help@crumbco.example', 'All projects', 'Everyone']);
  expect(cells('secret:riverbend:OVEN_TOKEN')[0]).toBe('OVEN_TOKENNothing uses it yet');
  await open('secret:PAYMENTS_API_KEY');
  const links = [...panel()?.querySelectorAll('a[href*="item="]') ?? []];
  expect(links.map((link) => link.textContent)).toEqual(['deploy', 'refund']);
  expect(links[0]?.getAttribute('href')).toContain('page=approved-scripts');
  expect(panel()?.textContent).toContain('Engineers can start deploy and refund, but their runs fail');
});

it('names who still owes a value to a Lead, and never to an Engineer', async () => {
  await show(theo, 'yours');
  await open('ask:riverbend:NPM_TOKEN');
  const text = panel()?.textContent;
  expect(text).toContain('1 of 3: Theo');
  expect(text).toContain('Waiting forSam');
  expect(text).toContain('Has none: “I have no npm account”');
  expect(container.querySelector('[data-item="ask:riverbend:NPM_TOKEN"]')?.textContent).toContain('Set by 1 of 3 · waiting: Mina, Sam');

  rpc.people.mockClear();
  await show(mina, 'yours');
  expect(listed()).not.toContain('ask:riverbend:NPM_TOKEN');
  expect(rpc.asks).not.toHaveBeenCalledWith({ projectId: 'storefront' });
  expect(rpc.people).not.toHaveBeenCalled();
});

it('sends “I don’t have one” to who asked, with the note', async () => {
  cloud.mine = [{ projectId: 'riverbend', name: 'NPM_TOKEN', description: 'Your npm token', value: null, bound: askRule, narrowed: null }];
  cloud.asked = [{ projectId: 'riverbend', name: 'NPM_TOKEN', askedBy: { principalId: 'theo', name: 'Theo' }, wanted: true, told: null }];
  rpc.decline.mockResolvedValue(ok({}));
  await show(mina, 'yours', '&item=mine:riverbend:NPM_TOKEN&do=none');
  expect(rpc.decline).not.toHaveBeenCalled();
  await type('I have no npm account.');
  await click('Tell Theo');
  expect(rpc.decline).toHaveBeenCalledWith({ projectId: 'riverbend', name: 'NPM_TOKEN', note: 'I have no npm account.' });
});

it('adds the viewer’s own value from its row in Needs you, and never shows it again', async () => {
  cloud.mine = [{ projectId: 'riverbend', name: 'NPM_TOKEN', description: 'Your npm token', value: null, bound: askRule, narrowed: null }];
  cloud.asked = [{ projectId: 'riverbend', name: 'NPM_TOKEN', askedBy: null, wanted: true, told: null }];
  rpc.setMine.mockImplementation(async () => { cloud.mine = cloud.mine.map((entry) => ({ ...entry, value: { revision: 1, updatedAt: stamp } })); return ok({}); });
  await show(mina, 'yours', '&item=mine:riverbend:NPM_TOKEN&do=mine');
  expect(dialog()?.querySelector('input')?.type).toBe('password');
  await type('made-up-npm-value');
  await click('Save');
  expect(rpc.setMine).toHaveBeenCalledWith({ projectId: 'riverbend', name: 'NPM_TOKEN', value: 'made-up-npm-value' });
  expect(region('Your secrets')?.textContent).toContain('NPM_TOKEN');
  expect(document.body.innerHTML).not.toContain('made-up-npm-value');
});

it('lets whoever asked say where to get one, or that the person needs none', async () => {
  cloud.told = [{ projectId: 'riverbend', name: 'NPM_TOKEN', description: 'Your npm token', person: { principalId: 'mina', name: 'Mina' }, note: 'I have no npm account', at: stamp }];
  const asked = '&item=ask:riverbend:NPM_TOKEN&do=answer:mina';
  await show(theo, 'yours', asked);
  await click('Answer Mina');
  expect(dialog()?.textContent).toContain('Say where to get one.');
  expect(rpc.answer).not.toHaveBeenCalled();
  await type('Ask Sam to add you to the npm team');
  await click('Answer Mina');
  expect(rpc.answer).toHaveBeenLastCalledWith({ projectId: 'riverbend', name: 'NPM_TOKEN', principalId: 'mina', answer: { kind: 'where', text: 'Ask Sam to add you to the npm team' } });
  await act(() => root.unmount());
  root = createRoot(container);
  await show(theo, 'yours', asked);
  await press([...document.body.querySelectorAll<HTMLElement>('[data-choice="excused"]')][0]);
  await click('Answer Mina');
  expect(rpc.answer).toHaveBeenLastCalledWith({ projectId: 'riverbend', name: 'NPM_TOKEN', principalId: 'mina', answer: { kind: 'excused' } });
});

it('deletes a secret only once its name is typed, saying what stops working', async () => {
  await show(maya, 'team');
  await open('secret:PAYMENTS_API_KEY');
  await click('Delete…');
  expect(dialog()?.textContent).toContain('It is on in Riverbend Bakery.');
  expect(dialog()?.textContent).toContain('These stop working');
  expect(dialog()?.textContent).toContain('deploy, Team');
  expect(button('Delete secret')?.disabled).toBe(true);
  await type('PAYMENTS_API');
  expect(button('Delete secret')?.disabled).toBe(true);
  await type('PAYMENTS_API_KEY');
  await click('Delete secret');
  expect(rpc.dropTeam).toHaveBeenCalledExactlyOnceWith({ name: 'PAYMENTS_API_KEY' });
  expect(dialog()).toBeNull();
  expect(panel()).toBeNull();
  expect(listed()).not.toContain('secret:PAYMENTS_API_KEY');
});

it('adds a team secret that is on nowhere and then for everyone where it is turned on, and opens it', async () => {
  await show(maya, 'team');
  await choose('Add', 'Team secret…');
  expect(dialog()?.textContent).toContain('It is on in no project until you choose one. Everyone there can then use it, in approved scripts and plugins.');
  await type('mail key');
  await type('made-up-mail-value', dialog(), 1);
  await click('Save secret');
  expect(dialog()?.textContent).toContain('Use capitals, digits and underscores');
  await type('MAIL_KEY');
  await click('Save secret');
  expect(rpc.putTeam).toHaveBeenCalledWith({ name: 'MAIL_KEY', value: 'made-up-mail-value' });
  expect(panel()?.getAttribute('data-side-panel')).toBe('secret:MAIL_KEY');
  expect(panel()?.textContent).toContain('Not in use.');
  expect(panel()?.textContent).toContain('Everyone in its projects');
  expect(panel()?.textContent).toContain('Turned on in another project, everyone there can use it too.');
  expect(document.body.innerHTML).not.toContain('made-up-mail-value');
  // Undo takes it back while nobody replaced it.
  await click('Undo');
  expect(rpc.dropTeam).toHaveBeenCalledWith({ name: 'MAIL_KEY' });
});

it('limits a team secret nobody has limited from everyone, and says that it then stays limited', async () => {
  cloud.team = [shared('MAIL_KEY', [], rule([])), ...cloud.team];
  await show(maya, 'team', '&item=secret:MAIL_KEY');
  await click('Change who can use it…');
  const picked = () => [...dialog()?.querySelectorAll('[aria-label^="Project roles"] [aria-pressed="true"], [aria-label^="Project roles"] [aria-checked="true"]') ?? []].map((chip) => chip.textContent?.trim());
  expect(picked()).toEqual(['Lead', 'Engineer', 'Designer', 'Contributor', 'Viewer']);
  await click('Next');
  await click('Next');
  expect(dialog()?.textContent).toContain('Everyone in its projects→ Everyone in its projects');
  await click('Cancel');
  await open('secret:PAYMENTS_API_KEY');
  expect(panel()?.textContent).toContain('It stays limited like this in any other project it is turned on in.');
});

it('adds a project secret for everyone in the project', async () => {
  await show(theo, 'yours');
  await choose('Add', 'Project secret…');
  expect(dialog()?.textContent).toContain('Everyone in the project can use it, in approved scripts and plugins. You can limit that afterwards.');
});

it('says whom a new ask is for', async () => {
  await show(theo, 'yours');
  await choose('Add', 'Ask each person for their own…');
  expect(dialog()?.textContent).toContain('It asks everyone who can hold a workspace in the project. You can limit that afterwards.');
});

it('turns a team secret on for a project’s workspaces at once, and Undo turns it off again', async () => {
  await show(maya, 'team', '&item=secret:PAYMENTS_API_KEY');
  await choose('Storefront', 'Workspaces only');
  expect(rpc.grant).toHaveBeenCalledWith({ name: 'PAYMENTS_API_KEY', projectId: 'storefront', projectSpaceEnabled: false, workspacesEnabled: true });
  expect(container.textContent).toContain('PAYMENTS_API_KEY is on in Storefront, only for workspaces.');
  await click('Undo');
  expect(rpc.revoke).toHaveBeenCalledWith({ name: 'PAYMENTS_API_KEY', projectId: 'storefront' });
  // Turned off everywhere, Undo puts each project back as it was.
  await click('Turn off everywhere');
  expect(rpc.revoke).toHaveBeenLastCalledWith({ name: 'PAYMENTS_API_KEY', projectId: 'riverbend' });
  await click('Undo');
  expect(rpc.grant).toHaveBeenLastCalledWith({ name: 'PAYMENTS_API_KEY', projectId: 'riverbend', projectSpaceEnabled: true, workspacesEnabled: true });
});

it('offers each person only what they may do, and says when their agents can’t use a secret', async () => {
  const offered = () => [...panel()?.querySelectorAll('footer button') ?? []].map((entry) => entry.textContent);
  // An Engineer replaces and deletes a project's secret, and doesn't say who uses it.
  await show(mina, 'yours', '&item=secret:riverbend:OVEN_TOKEN');
  expect(offered()).toEqual(['Replace…', 'Delete…']);
  expect(panel()?.textContent).toContain('Your agents can’t use it.');
  expect(panel()?.textContent).toContain('Ask a Lead to change that.');
  // A Member changes nothing of the team's.
  await open('secret:PAYMENTS_API_KEY');
  expect(offered()).toEqual([]);
  expect(panel()?.querySelector('[role="combobox"]')).toBeNull();
  // A Lead also says who uses their project's.
  await show(theo, 'yours', '&item=secret:riverbend:OVEN_TOKEN');
  expect(offered()).toEqual(['Replace…', 'Change who can use it…', 'Delete…']);
  expect(panel()?.textContent).not.toContain('Your agents can’t use it.');
  await show(maya, 'team', '&item=secret:PAYMENTS_API_KEY');
  expect(offered()).toEqual(['Replace…', 'Change who can use it…', 'Turn off everywhere', 'Delete…']);
});

it('keeps an Owner’s own secrets on You and everything shared on Team', async () => {
  cloud.mine = [{ projectId: 'riverbend', name: 'NPM_TOKEN', description: 'Your npm token', value: { revision: 1, updatedAt: stamp }, bound: askRule, narrowed: null }];
  await show(maya, 'yours');
  expect(listed()).toEqual([]);
  expect(rpc.team).not.toHaveBeenCalled();
  expect(region('Your secrets')?.textContent).toContain('NPM_TOKEN');
  expect(button('Add')).toBeUndefined();
});

it('says what couldn’t be read, and keeps the rest', async () => {
  rpc.uses.mockImplementation(async () => ({ status: 'error', error: new Error('The scripts are not answering') }));
  await show(maya, 'team');
  expect(container.textContent).toContain('The scripts are not answering');
  expect(listed()).toContain('secret:PAYMENTS_API_KEY');
  await open('secret:PAYMENTS_API_KEY');
  expect(panel()?.textContent).toContain('GitSpace couldn’t read what uses it.');
});
