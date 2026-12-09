// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import type { GitHubPerson } from '@gitspace/protocol/github';
import { GitSettings } from './SettingsPage.js';

// `vi.mock` is hoisted above the imports, so the factory reaches `person` through `vi.hoisted`.
const { person, gitGet } = vi.hoisted(() => ({
  person: { get: vi.fn(), set: vi.fn(), signIn: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), token: { set: vi.fn() } },
  gitGet: vi.fn(),
}));
vi.mock('./rpc-client.js', () => ({ rpcClient: { github: { person }, settings: { git: { get: gitGet } } }, stepUpRpcClient: vi.fn() }));

const settings: UserSettings = { version: 1, revision: 2, onboardingComplete: true, profile: { displayName: 'Ada', handle: 'ada' }, git: { authorName: 'Ada Lane', authorEmail: 'ada@example.invalid' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: '2026-11-30T00:00:00.000Z', updatedBy: 'browser' };
const nothing: GitHubPerson = { login: null, source: null, tokens: [], appName: 'GitSpace acme' };
const signedIn: GitHubPerson = { login: 'ada-lane', source: 'settings', tokens: [{ kind: 'app-user', login: 'ada-lane', expiresAt: '2099-01-01T00:00:00.000Z', connectedAt: '2026-11-30T00:00:00.000Z' }], appName: 'GitSpace acme' };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  for (const call of [person.get, person.set, person.signIn, person.connect, person.disconnect, person.token.set, gitGet]) call.mockReset();
  person.get.mockResolvedValue({ status: 'ok', value: nothing });
  gitGet.mockResolvedValue({ status: 'ok', value: null });
  window.history.replaceState(null, '', '/settings?page=git');
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () => root.render(<GitSettings settings={settings} onChange={() => undefined} />));
}

it('shows the caller’s own SSH key, the one their own machines use, and says their first own machine makes it', async () => {
  gitGet.mockResolvedValue({ status: 'ok', value: { generation: 1, publicKey: 'ssh-ed25519 AAAAown', fingerprint: 'SHA256:own', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'desk' } });
  await render();
  const own = document.body.querySelector('[data-own-ssh-key="SHA256:own"]');
  expect(own?.textContent).toContain('Yours');
  expect(own?.textContent).toContain('ssh-ed25519 AAAAown');
  expect(gitGet).toHaveBeenCalledWith({});
  // The team machines' key is never on this page.
  expect(document.body.textContent).not.toContain('Team machines’ SSH key');
  // Your own key is your own machines'; on a team machine, holding a workspace pushes as your GitHub.
  expect(document.body.textContent).toContain('The key your own machines use to reach Git hosts.');
  expect(document.body.textContent).toContain('while you hold a workspace, its pushes from a team machine use your GitHub login or fine-grained token');
  await act(() => root.unmount());
  root = createRoot(container);
  gitGet.mockResolvedValue({ status: 'ok', value: null });
  await render();
  expect(document.body.querySelector('[data-own-ssh-key]')).toBeNull();
  expect(document.body.textContent).toContain('Your first own machine creates it');
});
function button(label: string, row: string): HTMLButtonElement {
  const rows = [...document.body.querySelectorAll('[data-slot="card"], section, div')].filter((candidate) => candidate.textContent?.includes(row));
  const found = rows.flatMap((candidate) => [...candidate.querySelectorAll('button')]).find((candidate) => candidate.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button: ${label} by ${row}`);
  return found;
}
async function type(label: string, value: string) {
  const field = document.body.querySelector<HTMLInputElement>(`input[placeholder="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('signs in with the account\'s App on GitHub, and disconnects a sign-in', async () => {
  person.get.mockResolvedValue({ status: 'ok', value: nothing });
  person.signIn.mockResolvedValue({ status: 'ok', value: { url: 'https://github.com/login/oauth/authorize?state=one' } });
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, href: window.location.href, assign });
  await render();
  expect(document.body.textContent).toContain('Through GitSpace acme, for the repositories it is installed on.');
  await act(async () => { button('Sign in with GitHub', 'Sign in with GitHub').click(); });
  expect(assign).toHaveBeenCalledWith('https://github.com/login/oauth/authorize?state=one');

  vi.unstubAllGlobals();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  person.get.mockResolvedValue({ status: 'ok', value: signedIn });
  person.disconnect.mockResolvedValue({ status: 'ok', value: nothing });
  await act(() => root.unmount());
  root = createRoot(container);
  await render();
  expect(document.body.textContent).toContain('@ada-lane · connected');
  await act(async () => { button('Disconnect', 'Sign in with GitHub').click(); });
  expect(person.disconnect).toHaveBeenCalledExactlyOnceWith({ kind: 'app-user' });
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('Sign-in disconnected');
});

it('finishes the sign-in GitHub returned with once, and drops it from the address', async () => {
  window.history.replaceState(null, '', '/settings?page=git&github-sign-in=state-7');
  person.connect.mockResolvedValue({ status: 'ok', value: signedIn });
  await render();
  expect(person.connect).toHaveBeenCalledExactlyOnceWith({ state: 'state-7' });
  expect(person.get).not.toHaveBeenCalled();
  expect(window.location.search).toBe('?page=git');
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('GitHub connected');
  expect(document.body.querySelector<HTMLInputElement>('input[placeholder="your-login"]')?.value).toBe('ada-lane');
});

it('saves a fine-grained token, and shows GitHub\'s refusal of a sign-in', async () => {
  window.history.replaceState(null, '', '/settings?page=git&github=error&message=GitHub+did+not+authorize+the+sign-in.');
  person.get.mockResolvedValue({ status: 'ok', value: nothing });
  person.token.set.mockResolvedValue({ status: 'ok', value: { ...nothing, tokens: [{ kind: 'fine-grained', login: 'ada-lane', expiresAt: null, connectedAt: '2026-11-30T00:00:00.000Z' }] } });
  await render();
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe('GitHub did not authorize the sign-in.');
  await type('github_pat_…', 'github_pat_example');
  await act(async () => { button('Save', 'Fine-grained token').click(); });
  expect(person.token.set).toHaveBeenCalledExactlyOnceWith({ token: 'github_pat_example' });
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe('Token connected');
  expect(document.body.querySelector('input[placeholder="github_pat_…"]')).toBeNull();
});
