// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import type { GitHubState } from '@gitspace/protocol/github';
import type { AccountRole } from '@gitspace/protocol/teams';
import type * as LiveNotices from '../live-notices.js';
import { GitHubPage } from './github.js';
import { button, dialog, line, press, refused, settle, type, usePageTests } from './page-test-kit.js';

const rpc = vi.hoisted(() => ({ state: vi.fn(), start: vi.fn(), rotate: vi.fn(), remove: vi.fn(), install: vi.fn(), cancel: vi.fn(), record: vi.fn(), confirm: vi.fn(), uninstall: vi.fn(), dismiss: vi.fn(), clear: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { github: {
  state: rpc.state, app: { start: rpc.start, rotateKey: rpc.rotate, remove: rpc.remove }, install: { start: rpc.install }, request: { cancel: rpc.cancel, record: rpc.record },
  installation: { confirm: rpc.confirm, uninstall: rpc.uninstall }, uninstalled: { dismiss: rpc.dismiss }, removed: { clear: rpc.clear },
} } }));
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'owner' };
  return state;
});
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'maya', accountRole: session.role, owner: { principalId: 'maya', name: 'Maya' } }), useEventRefresh: () => undefined }));
vi.mock('../live-notices.js', async (importOriginal) => ({ ...await importOriginal<typeof LiveNotices>(), useLiveChanges: () => 0 }));

const none: GitHubState = { app: null, installations: [], requests: [], unconfirmed: [], removed: [], uninstalled: [], deliveries: [] };
const state: GitHubState = {
  ...none,
  app: { id: 7, slug: 'gitspace-crumb', name: 'GitSpace Crumb', htmlUrl: 'https://github.com/apps/gitspace-crumb', owner: { kind: 'user', login: 'maya' }, createdAt: '2026-10-17T10:00:00.000Z', keyUpdatedAt: '2026-10-17T10:00:00.000Z' },
  installations: [{ id: 42, account: { kind: 'organization', login: 'crumbco' }, repositorySelection: 'selected', repositories: ['crumbco/orders', 'crumbco/site'], permissions: {}, installedAt: '2026-10-17T11:00:00.000Z', projects: [{ id: 'orders', name: 'Orders', repository: 'crumbco/orders' }] }],
  requests: [{ id: 'request-1', organization: 'riverbend', project: { id: 'ovens', name: 'Ovens' }, repository: 'riverbend/ovens', firstRequestedAt: '2026-10-17T12:00:00.000Z', lastRequestedAt: '2026-10-18T12:00:00.000Z', times: 2 }],
  unconfirmed: [{ id: 99, account: { kind: 'organization', login: 'flour-labs' }, installedBy: 'sam-mills', installedAt: '2026-10-18T13:00:00.000Z', removeAt: '2026-10-25T13:00:00.000Z', repositorySelection: 'all', repositories: [] }],
};
const team = { generation: 3, publicKey: 'ssh-ed25519 AAAAteam', fingerprint: 'SHA256:team', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'machine-a' };
const ok = (value: unknown = {}) => ({ status: 'ok', value });
const heading = { kicker: 'Team', title: 'GitHub' };

const { show, again } = usePageTests('/settings?page=github');
beforeEach(() => {
  for (const mock of Object.values(rpc)) mock.mockReset().mockResolvedValue(ok());
  session.role = 'owner';
});
async function open(next: GitHubState, identity: typeof team | (Omit<typeof team, 'publicKey'> & { publicKey: null }) | null = null) {
  rpc.state.mockResolvedValue(ok(next));
  await show(<GitHubPage heading={heading} teamGitIdentity={identity} />);
}
/** Opens the panel of the organization `name`. */
const row = (name: string) => press([...document.body.querySelectorAll('[data-item]')].find((entry) => entry.textContent?.includes(name)));
const text = () => document.body.textContent ?? '';

// Members never reach this page (Settings hides it).
it('shows an Admin what only Owners may do, off and with the reason, and an Owner the same live', async () => {
  const reason = "Your team role (Admin) can't manage source, releases and the GitHub App";
  const actions: ReadonlyArray<readonly [string, readonly string[]]> = [['crumbco', ['Uninstall…']], ['flour-labs', ['Yes, it’s ours', 'Not ours: uninstall']], ['riverbend', ['Cancel request…']]];
  for (const role of ['admin', 'owner'] as const) {
    session.role = role;
    await again();
    await open(state);
    const expected = role === 'admin' ? reason : null;
    expect(document.body.querySelector('[data-github-refusal]')?.textContent.startsWith(reason) ?? null, role).toBe(role === 'admin' ? true : null);
    for (const label of ['Install on GitHub…', 'Replace private key…']) expect([label, refused(label), button(label)?.disabled]).toEqual([label, expected, role === 'admin']);
    for (const [name, labels] of actions) {
      await row(name);
      for (const label of labels) expect([label, refused(label), button(label)?.disabled]).toEqual([label, expected, role === 'admin']);
    }
  }
  session.role = 'admin';
  await again();
  await open(none);
  expect(refused('Create GitHub App')).toBe(reason);
});

it('lists every organization with what waits for an answer first, and sends the answer given', async () => {
  await open(state);
  const names = [...document.body.querySelectorAll('[data-item]')].map((entry) => entry.getAttribute('data-item'));
  expect(names).toEqual(['confirm-99', 'asked-request-1', 'installed-42']);
  await row('flour-labs');
  expect(text()).toContain('It is uninstalled on');
  rpc.state.mockResolvedValue(ok({ ...state, unconfirmed: [] }));
  await press(button('Yes, it’s ours'));
  expect(rpc.confirm).toHaveBeenCalledWith({ installationId: 99 });
  expect(line()).toContain('The install on flour-labs is kept.');
  expect(text()).not.toContain('Is this install yours?');
  await row('riverbend');
  expect(text()).toContain('Ovens · riverbend/ovens');
  await press(button('Cancel request…'));
  await press(button('Forget request'));
  expect(rpc.cancel).toHaveBeenCalledWith({ requestId: 'request-1' });
  await row('crumbco');
  await press(button('Uninstall…'));
  expect(dialog()?.textContent).toContain('What stops for Orders');
  expect(rpc.uninstall).not.toHaveBeenCalled();
  await press(button('Uninstall from crumbco'));
  expect(rpc.uninstall).toHaveBeenCalledWith({ installationId: 42 });
});

it('keeps a refused uninstall in its dialog, with GitHub’s reason', async () => {
  rpc.uninstall.mockResolvedValue({ status: 'error', error: new Error('GitHub is not answering') });
  await open(state);
  await row('crumbco');
  await press(button('Uninstall…'));
  await press(button('Uninstall from crumbco'));
  expect(dialog()?.textContent).toContain('GitHub is not answering');
  expect(text()).toContain('What it reaches');
});

it('creates the App by posting the manifest to GitHub in this tab, and posts nothing when it can’t start', async () => {
  const submitted: HTMLFormElement[] = [];
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) { submitted.push(this); });
  rpc.start.mockResolvedValueOnce({ status: 'error', error: new Error('This team already has a GitHub App') });
  await open(none);
  await press(button('Create GitHub App'));
  expect(submitted).toEqual([]);
  expect(text()).toContain('This team already has a GitHub App');
  rpc.start.mockResolvedValueOnce(ok({ action: 'https://github.com/settings/apps/new?state=one-time', manifest: '{"name":"GitSpace Crumb"}' }));
  await press(button('Create GitHub App'));
  expect(rpc.start).toHaveBeenLastCalledWith({ owner: { kind: 'user' } });
  const [form] = submitted;
  expect([form?.isConnected, form?.method, form?.action, form?.target]).toEqual([true, 'post', 'https://github.com/settings/apps/new?state=one-time', '']);
  expect([...(form?.querySelectorAll('input') ?? [])].map((field) => [field.type, field.name, field.value])).toEqual([['hidden', 'manifest', '{"name":"GitSpace Crumb"}']]);
});

it('says what GitHub came back with once, and takes it out of the address', async () => {
  window.history.replaceState(null, '', '/settings?page=github&github=requested');
  await open(state);
  expect(line()).toContain('One of them has to approve it there');
  expect(window.location.search).toBe('?page=github');
  await again();
  await open(state);
  expect(line()).toBeNull();
  await again();
  window.history.replaceState(null, '', `/settings?page=github&github=error&message=${encodeURIComponent('The install ran out of time')}`);
  await open(state);
  expect(line()).toContain('The install ran out of time');
  expect(window.location.search).toBe('?page=github');
});

it('records a request GitHub returned without its state for the project this browser started it from, once', async () => {
  window.localStorage.setItem('gitspace.github.install', JSON.stringify({ projectId: 'ovens', at: Date.now() }));
  window.history.replaceState(null, '', '/settings?page=github&github=request-unrecorded');
  await open(state);
  expect(rpc.record).toHaveBeenCalledExactlyOnceWith({ projectId: 'ovens' });
  await again();
  window.history.replaceState(null, '', '/settings?page=github&github=request-unrecorded');
  await open(state);
  expect(rpc.record).toHaveBeenLastCalledWith({});
});

it('replaces the private key, and keeps one GitHub refuses in its dialog', async () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n';
  rpc.rotate.mockResolvedValueOnce({ status: 'error', error: new Error('GitHub did not accept this key') });
  await open(state);
  await press(button('Replace private key…'));
  expect(button('Replace key')?.disabled).toBe(true);
  await type(document.body.querySelector('textarea[aria-label="Private key"]'), pem);
  await press(button('Replace key'));
  expect(rpc.rotate).toHaveBeenLastCalledWith({ privateKey: pem });
  expect(dialog()?.textContent).toContain('GitHub did not accept this key');
  await press(button('Replace key'));
  await settle();
  expect(dialog()).toBeNull();
  expect(line()).toContain('The private key is replaced.');
});

it('removes the App after asking, then links to deleting it on GitHub, names where it could not be uninstalled, and offers to create one', async () => {
  const deleteUrl = 'https://github.com/settings/apps/gitspace-crumb/advanced';
  rpc.remove.mockResolvedValueOnce({ status: 'error', error: new Error('GitHub is not answering') }).mockResolvedValueOnce(ok({ state: none, deleteUrl, left: ['flour-labs'], people: 2 }));
  session.role = 'admin';
  await open(state);
  expect(button('Remove the App…')?.disabled).toBe(true);
  await again();
  session.role = 'owner';
  await open(state);
  await press(button('Remove the App…'));
  expect(rpc.remove).not.toHaveBeenCalled();
  await press(button('Remove the App'));
  expect(dialog()?.textContent).toContain('GitHub is not answering');
  await press(button('Remove the App'));
  const link = dialog()?.querySelector('a');
  expect([link?.textContent, link?.getAttribute('href'), link?.target]).toEqual(['Delete it on GitHub', deleteUrl, '_blank']);
  expect(dialog()?.textContent).toContain('It could not be uninstalled from flour-labs.');
  expect(dialog()?.textContent).toContain('The GitHub sign-ins of 2 people ended.');
  await press(button('Close'));
  expect(dialog()).toBeNull();
  expect(button('Create GitHub App')).toBeDefined();
  expect(text()).not.toContain('GitSpace Crumb');
});

it('shows the team machines’ SSH key as read-only, and only its fingerprint where the server sends no more', async () => {
  await open(state, team);
  const key = () => document.body.querySelector('[data-team-ssh-key="SHA256:team"]')?.textContent ?? '';
  expect(key()).toContain('Read-only');
  expect(key()).toContain('ssh-ed25519 AAAAteam');
  expect(text()).toContain('Team machines read with this key and never push with it.');
  await open(state, { ...team, publicKey: null });
  expect(key()).toContain('Owners and Admins see its public key.');
  expect(text()).not.toContain('ssh-ed25519 AAAAteam');
  await open(state, null);
  expect(text()).toContain('No team SSH key yet');
});
