// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GitHubState } from '@gitspace/protocol/github';
import { GitHubSettings } from './SettingsPage.js';

const unused = async (): Promise<never> => { throw new Error('Not used by this scenario'); };
const noApp: GitHubState = { app: null, installations: [], requests: [], unconfirmed: [], removed: [], uninstalled: [], deliveries: [] };
const installed: GitHubState = {
  app: { id: 7, slug: 'gitspace-brad', name: 'GitSpace brad', htmlUrl: 'https://github.com/apps/gitspace-brad', owner: { kind: 'user', login: 'brad' }, createdAt: '2026-10-17T10:00:00.000Z', keyUpdatedAt: '2026-10-17T10:00:00.000Z' },
  installations: [{
    id: 42,
    account: { kind: 'organization', login: 'inKibra' },
    repositorySelection: 'selected',
    repositories: ['inKibra/gitspace.sh', 'inKibra/site'],
    permissions: { metadata: 'read', contents: 'write' },
    installedAt: '2026-10-17T11:00:00.000Z',
    projects: [{ id: 'project-1', name: 'GitSpace', repository: 'inKibra/gitspace.sh' }],
  }],
  requests: [{ id: 'request-1', organization: 'Meadowlark', project: { id: 'portal', name: 'Garden Portal' }, repository: 'Meadowlark/garden-portal', firstRequestedAt: '2026-10-17T12:00:00.000Z', lastRequestedAt: '2026-10-18T12:00:00.000Z', times: 2 }],
  unconfirmed: [{ id: 99, account: { kind: 'organization', login: 'acme-labs' }, installedBy: 'octocat', installedAt: '2026-10-18T13:00:00.000Z', removeAt: '2026-10-25T13:00:00.000Z', repositorySelection: 'all', repositories: [] }],
  removed: [],
  uninstalled: [],
  deliveries: [{ id: 'delivery-1', event: 'installation_repositories', action: 'added', installationId: 42, repository: 'inKibra/site', receivedAt: '2026-10-17T11:05:00.000Z', outcome: 'recorded' }],
};

let container: HTMLDivElement;
let root: Root;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  window.history.replaceState(null, '', '/settings?section=github');
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  if (root) await act(() => root.unmount());
  container?.remove();
  for (const form of document.body.querySelectorAll('form')) form.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function render(overrides: Partial<ComponentProps<typeof GitHubSettings>> = {}) {
  const { machineViewer = null, ...rest } = overrides;
  return act(() => root.render(<GitHubSettings github={noApp} teamGitIdentity={null} machineViewer={machineViewer} onStartGitHubApp={unused} onStartGitHubInstall={unused} onRotateGitHubKey={unused} onGitHubAction={unused} {...rest} />));
}

// Members never reach this page (Settings hides it); an Admin sees it, with the App's actions, which are Owners', refused.
it('shows an Admin the App’s actions disabled with the reason, and an Owner them live', async () => {
  const reason = "Your team role (Admin) can't manage source, releases and the GitHub App";
  const action = (label: string) => [...document.body.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label);
  await render({ github: installed, machineViewer: { principalId: 'p-mia', accountRole: 'admin' } });
  expect(document.body.querySelector('[data-github-refusal]')?.textContent).toContain(reason);
  for (const label of ['Install on GitHub', 'Replace private key', 'Uninstall…', "Yes, it's mine", 'Not mine: uninstall', 'Cancel request']) {
    expect(action(label)?.disabled, label).toBe(true);
    expect(action(label)?.closest('[data-refused]')?.getAttribute('data-refused'), label).toBe(reason);
  }
  await render({ github: installed, machineViewer: { principalId: 'p-ada', accountRole: 'owner' } });
  expect(document.body.querySelector('[data-github-refusal]')).toBeNull();
  for (const label of ['Install on GitHub', 'Replace private key', 'Uninstall…']) {
    expect(action(label)?.disabled, label).toBe(false);
    expect(action(label)?.closest('[data-refused]'), label).toBeNull();
  }
  await render({ github: noApp, machineViewer: { principalId: 'p-mia', accountRole: 'admin' } });
  expect(action('Create GitHub App')?.disabled).toBe(true);
});
async function click(label: string) {
  const target = [...document.body.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label);
  if (!target) throw new Error(`Missing button: ${label}`);
  await act(async () => { target.click(); });
}

it('shows the team machines’ read-only SSH key: its public key to those who manage team machines, its fingerprint to everyone else', async () => {
  const team = { generation: 3, publicKey: 'ssh-ed25519 AAAAteam', fingerprint: 'SHA256:team', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'machine-a' };
  await render({ github: installed, teamGitIdentity: team });
  const key = document.body.querySelector('[data-team-ssh-key="SHA256:team"]');
  expect(key?.textContent).toContain('SHA256:team');
  expect(key?.textContent).toContain('Team');
  expect(key?.textContent).toContain('ssh-ed25519 AAAAteam');
  expect(document.body.textContent).toContain('Team machines’ SSH key');
  // Read-only: it fetches, a push goes as the workspace's holder, and it is registered as a read-only deploy key.
  expect(key?.textContent).toContain('Read-only');
  expect(key?.textContent).toContain('Team machines fetch with this key and never push with it');
  expect(key?.querySelector('a[href*="managing-deploy-keys"]')?.textContent).toBe('deploy key');
  expect(key?.textContent).toContain('Never add it to a person’s GitHub account.');
  // A Member's settings send the fingerprint only.
  await render({ github: installed, teamGitIdentity: { ...team, publicKey: null } });
  expect(document.body.querySelector('[data-team-ssh-key="SHA256:team"]')?.textContent).toContain('Owners and Admins see its public key');
  expect(document.body.textContent).not.toContain('ssh-ed25519 AAAAteam');
  await render({ teamGitIdentity: null });
  expect(document.body.textContent).toContain('No team SSH key yet');
});

it('creates the App by POSTing the returned manifest to GitHub in this tab', async () => {
  const submitted: HTMLFormElement[] = [];
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) { submitted.push(this); });
  const start = vi.fn(async () => ({ action: 'https://github.com/settings/apps/new?state=one-time', manifest: '{"name":"GitSpace brad"}' }));
  await render({ onStartGitHubApp: start });
  await click('Create GitHub App');
  expect(start).toHaveBeenCalledWith({ kind: 'user' });
  expect(submitted).toHaveLength(1);
  const form = submitted[0]!;
  expect(form.isConnected).toBe(true);
  expect(form.method).toBe('post');
  expect(form.action).toBe('https://github.com/settings/apps/new?state=one-time');
  expect(form.target).toBe('');
  const fields = [...form.querySelectorAll('input')];
  expect(fields.map((field) => [field.type, field.name, field.value])).toEqual([['hidden', 'manifest', '{"name":"GitSpace brad"}']]);
});

it('does not submit anything when GitHub App creation cannot start', async () => {
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
  await render({ onStartGitHubApp: async () => { throw new Error('This account already has a GitHub App'); } });
  await click('Create GitHub App');
  expect(submit).not.toHaveBeenCalled();
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('This account already has a GitHub App');
});

it('shows a callback outcome once and removes it from the address', async () => {
  window.history.replaceState(null, '', '/settings?section=github&github=requested');
  await render({ github: installed });
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('Install requested: an organization owner must approve it on GitHub');
  expect(window.location.pathname).toBe('/settings');
  expect(window.location.search).toBe('?section=github');
  await act(() => root.unmount());
  root = createRoot(container);
  await render({ github: installed });
  expect(document.body.textContent).not.toContain('Install requested: an organization owner');
});

it('shows a callback error with its message and drops both parameters', async () => {
  window.history.replaceState(null, '', `/settings?section=github&github=error&message=${encodeURIComponent('The install state expired')}`);
  await render({ github: installed });
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe('The install state expired');
  expect(window.location.search).toBe('?section=github');
});

it('records a request GitHub returned without state for the project this browser started it from, once', async () => {
  window.localStorage.setItem('gitspace.github.install', JSON.stringify({ projectId: 'portal', at: Date.now() }));
  window.history.replaceState(null, '', '/settings?section=github&github=request-unrecorded');
  const action = vi.fn(async () => undefined);
  await render({ github: installed, onGitHubAction: action });
  await act(async () => {});
  expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'record-request', projectId: 'portal' });
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('Install requested: an organization owner must approve it on GitHub');
  expect(window.location.search).toBe('?section=github');
  // The intent is spent: a later return records a request of unknown organization.
  window.history.replaceState(null, '', '/settings?section=github&github=request-unrecorded');
  await act(() => root.unmount());
  root = createRoot(container);
  await render({ github: installed, onGitHubAction: action });
  await act(async () => {});
  expect(action).toHaveBeenLastCalledWith({ kind: 'record-request', projectId: null });
});

it('shows each organization once, by what holds it up, and sends what the person decides', async () => {
  const action = vi.fn(async () => undefined);
  await render({ github: installed, onGitHubAction: action });
  const text = document.body.textContent ?? '';
  expect(text).toContain('inKibra/gitspace.sh, inKibra/site');
  expect(text).toContain('Waiting on an owner');
  expect(text).toContain('Garden Portal · Meadowlark/garden-portal');
  expect(text).toContain('2 requests, shown once');
  expect(text).toContain('Is this yours?');
  await click("Yes, it's mine");
  expect(action).toHaveBeenLastCalledWith({ kind: 'confirm', installationId: 99 });
  await click('Cancel request');
  await click('Forget request');
  expect(action).toHaveBeenLastCalledWith({ kind: 'cancel-request', requestId: 'request-1' });
  await click('Uninstall…');
  await click('Uninstall from inKibra');
  expect(action).toHaveBeenLastCalledWith({ kind: 'uninstall', installationId: 42 });
  expect(action).toHaveBeenCalledTimes(3);
});

it('reports a private key GitHub rejects and confirms one it accepts', async () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n';
  const rotate = vi.fn(async (privateKey: string) => { if (rotate.mock.calls.length === 1) throw new Error(`GitHub rejected ${privateKey.length} bytes`); });
  await render({ github: installed, onRotateGitHubKey: rotate });
  await click('Replace private key');
  const textarea = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Private key"]');
  if (!textarea) throw new Error('Missing private key input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, pem);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Replace key');
  expect(rotate).toHaveBeenLastCalledWith(pem);
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(`GitHub rejected ${pem.length} bytes`);
  expect(document.body.textContent).not.toContain('Private key replaced');
  await click('Replace key');
  expect(rotate).toHaveBeenCalledTimes(2);
  expect(document.body.querySelector('[role="status"]')?.textContent).toContain('Private key replaced');
});
