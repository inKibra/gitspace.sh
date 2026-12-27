// @vitest-environment happy-dom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserSettings } from '@gitspace/protocol';
import type { GitHubPerson } from '@gitspace/protocol/github';
import type { AccountRole } from '@gitspace/protocol/teams';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { ProfilePage } from './profile.js';

const rpc = vi.hoisted(() => ({
  person: { get: vi.fn(), set: vi.fn(), email: vi.fn(), signIn: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), token: { set: vi.fn() } },
  gitGet: vi.fn(), slackGet: vi.fn(),
}));
vi.mock('../rpc-client.js', () => ({
  rpcClient: { github: { person: rpc.person }, settings: { git: { get: rpc.gitGet } }, slack: { get: rpc.slackGet, links: { get: async () => ({ status: 'ok', value: { links: [] } }) } } },
  stepUpRpcClient: vi.fn(),
}));
const session = vi.hoisted(() => {
  const state: { role: AccountRole } = { role: 'member' };
  return state;
});
vi.mock('../SynchronizationProvider.js', () => ({ useSynchronizedResource: () => ({ value: null, refetch: async () => undefined }), useViewer: () => ({ principalId: 'p-mina', accountRole: session.role, owner: { principalId: 'maya', name: 'Maya Park' } }) }));

const stamp = '2026-11-30T00:00:00.000Z';
const settings: UserSettings = { version: 1, revision: 2, onboardingComplete: true, profile: { displayName: 'Mina Okafor', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: 'studio', enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' };
const nothing: GitHubPerson = { login: null, source: null, tokens: [], appName: 'GitSpace Crumb & Co' };
const signedIn: GitHubPerson = { ...nothing, login: 'minaokafor', source: 'settings', tokens: [{ kind: 'app-user', login: 'minaokafor', expiresAt: null, connectedAt: stamp }] };
const ok = <T,>(value: T) => ({ status: 'ok', value });
const refused = (message: string) => ({ status: 'error', error: rpcErrors.operationFailed({ operation: 'x', message }) });

let root: Root;
let container: HTMLDivElement;
const onSave = vi.fn<(settings: UserSettings) => Promise<void>>();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  for (const mock of [rpc.person.get, rpc.person.set, rpc.person.email, rpc.person.signIn, rpc.person.connect, rpc.person.disconnect, rpc.person.token.set, rpc.gitGet, rpc.slackGet, onSave]) mock.mockReset();
  rpc.person.get.mockResolvedValue(ok(nothing));
  rpc.gitGet.mockResolvedValue(ok(null));
  rpc.slackGet.mockResolvedValue(ok({ app: null }));
  onSave.mockResolvedValue(undefined);
  session.role = 'member';
  window.history.replaceState(null, '', '/settings?page=profile');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  document.documentElement.className = '';
  vi.unstubAllGlobals();
});

/** The page over settings that keep what it saves, as the app does: each `onSave` saves over the revision it was made
 * with, and is refused once another was kept. */
function Kept({ start }: { start: UserSettings }) {
  const [kept, setKept] = useState(start);
  const revision = useRef(start.revision);
  return <ProfilePage heading={{ kicker: 'You', title: 'Profile' }} settings={kept} viewerEmail="mina@crumbco.example" onSave={async (next) => {
    if (kept.revision !== revision.current) throw refused('Someone saved these settings since you opened them').error;
    await onSave(next);
    revision.current += 1;
    setKept({ ...next, revision: revision.current });
  }} />;
}
async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function render(start = settings) {
  await act(() => root.render(<Kept start={start} />));
  await settle();
}
/** A button by its accessible name. */
const button = (name: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
const field = (label: string) => [...container.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input') ?? null;
async function click(name: string) {
  const target = button(name);
  if (!target) throw new Error(`No button ${name}`);
  await act(() => target.click());
  await settle();
}
async function type(label: string, value: string) {
  const input = field(label);
  if (!input) throw new Error(`No field ${label}`);
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
const said = () => container.querySelector('[data-change-line]')?.textContent;

it('saves the name, the commit author and the GitHub login together, and only on Save changes', async () => {
  rpc.person.set.mockResolvedValue(ok({ ...nothing, login: 'mina-o', source: 'settings' }));
  await render();
  expect(button('Save changes')?.disabled).toBe(true);
  await type('Display name', 'Mina O.');
  await click('Change the name and email on your commits');
  // Someone's own author starts from their name and their email on the team.
  expect([field('Author name')?.value, field('Author email')?.value]).toEqual(['Mina Okafor', 'mina@crumbco.example']);
  await type('Your GitHub login', 'mina-o');
  expect(onSave).not.toHaveBeenCalled();
  await click('Save changes');
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ ...settings, profile: { displayName: 'Mina O.', handle: null }, git: { authorName: 'Mina Okafor', authorEmail: 'mina@crumbco.example' } });
  expect(rpc.person.set).toHaveBeenCalledExactlyOnceWith({ login: 'mina-o' });
  expect(button('Save changes')?.disabled).toBe(true);

  rpc.person.set.mockResolvedValue(ok(nothing));
  await click('Undo');
  expect(onSave.mock.lastCall?.[0]).toMatchObject({ profile: { displayName: 'Mina Okafor' }, git: { authorName: '', authorEmail: '' } });
  expect(rpc.person.set).toHaveBeenLastCalledWith({ login: null });
});

it('saves nothing while a field is wrong, and says which', async () => {
  await render({ ...settings, git: { authorName: 'Mina', authorEmail: 'mina@crumbco.example' } });
  await type('Display name', ' ');
  await type('Author email', 'mina@');
  await type('Your GitHub login', 'mina o');
  await click('Save changes');
  expect(onSave).not.toHaveBeenCalled();
  expect(rpc.person.set).not.toHaveBeenCalled();
  expect(['Display name', 'Author name', 'Author email', 'Your GitHub login'].map((label) => field(label)?.getAttribute('aria-invalid') === 'true')).toEqual([true, false, true, true]);
});

it('keeps what was typed when saving fails, and says why', async () => {
  onSave.mockRejectedValue(refused('Someone saved these settings since you opened them').error);
  await render();
  await type('Display name', 'Mina O.');
  await click('Save changes');
  expect(said()).toContain('Someone saved these settings since you opened them');
  expect(field('Display name')?.value).toBe('Mina O.');
  expect(button('Save changes')?.disabled).toBe(false);
});

it('applies an appearance at once without saving a name still being typed', async () => {
  await render();
  await type('Display name', 'Mina half-ty');
  await act(() => container.querySelector<HTMLElement>('[aria-label="Appearance"]')?.click());
  await settle();
  await act(() => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent === 'Dark')?.click());
  await settle();
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ ...settings, defaults: { ...settings.defaults, appearance: 'dark' } });
  expect(document.documentElement.classList.contains('dark')).toBe(true);
  expect(field('Display name')?.value).toBe('Mina half-ty');
});

it('shows the address GitSpace signs with while someone set none, and offers GitHub’s only once GitHub is connected', async () => {
  await render();
  expect(container.textContent).toContain(`p-mina@users.${window.location.host}`);
  expect(button('Use your GitHub email')).toBeUndefined();

  await act(() => root.unmount());
  root = createRoot(container);
  rpc.person.get.mockResolvedValue(ok(signedIn));
  rpc.person.email.mockResolvedValue(ok({ email: '4195271+minaokafor@users.noreply.github.com' }));
  await render();
  await type('Display name', 'Mina half-ty');
  await click('Use your GitHub email');
  // It saves at once, and not the name still being typed.
  expect(onSave).toHaveBeenCalledExactlyOnceWith({ ...settings, git: { authorName: 'Mina Okafor', authorEmail: '4195271+minaokafor@users.noreply.github.com' } });
  expect(field('Author email')?.value).toBe('4195271+minaokafor@users.noreply.github.com');
  await click('Use my profile’s instead');
  expect(onSave.mock.lastCall?.[0].git).toEqual({ authorName: '', authorEmail: '' });
  expect(field('Author email')).toBeNull();
});

it('changes no author when GitHub no longer accepts the connection', async () => {
  rpc.person.get.mockResolvedValue(ok(signedIn));
  rpc.person.email.mockResolvedValue(refused('GitHub no longer accepts your connection'));
  await render();
  await click('Use your GitHub email');
  expect(onSave).not.toHaveBeenCalled();
  expect(said()).toContain('GitHub no longer accepts your connection');
});

it('asks before it disconnects a GitHub sign-in', async () => {
  rpc.person.get.mockResolvedValue(ok(signedIn));
  rpc.person.disconnect.mockResolvedValue(ok(nothing));
  await render();
  await click('Disconnect your GitHub sign-in…');
  expect(rpc.person.disconnect).not.toHaveBeenCalled();
  await click('Cancel');
  expect(rpc.person.disconnect).not.toHaveBeenCalled();
  await click('Disconnect your GitHub sign-in…');
  await click('Disconnect');
  expect(rpc.person.disconnect).toHaveBeenCalledExactlyOnceWith({ kind: 'app-user' });
  expect(button('Sign in with GitHub')).toBeDefined();
});

it('connects a fine-grained token at once, and none that is no such token', async () => {
  rpc.person.token.set.mockResolvedValue(ok({ ...nothing, tokens: [{ kind: 'fine-grained', login: 'minaokafor', expiresAt: null, connectedAt: stamp }] }));
  await render();
  await type('Fine-grained token', 'ghp_classic');
  await click('Connect token');
  expect(rpc.person.token.set).not.toHaveBeenCalled();
  const token = ['github', 'pat', 'example'].join('_');
  await type('Fine-grained token', ` ${token} `);
  await click('Connect token');
  expect(rpc.person.token.set).toHaveBeenCalledExactlyOnceWith({ token });
  expect(field('Fine-grained token')).toBeNull();
});

it('finishes the sign-in GitHub returned with once and drops it from the address, and shows GitHub’s refusal of one', async () => {
  window.history.replaceState(null, '', '/settings?page=profile&part=github&github-sign-in=state-7');
  rpc.person.connect.mockResolvedValue(ok(signedIn));
  await render();
  expect(rpc.person.connect).toHaveBeenCalledExactlyOnceWith({ state: 'state-7' });
  expect(rpc.person.get).not.toHaveBeenCalled();
  expect(window.location.search).toBe('?page=profile&part=github');
  expect(button('Disconnect your GitHub sign-in…')).toBeDefined();

  await act(() => root.unmount());
  root = createRoot(container);
  window.history.replaceState(null, '', '/settings?page=profile&part=github&github=error&message=GitHub+did+not+authorize+the+sign-in.');
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('GitHub did not authorize the sign-in.');
});

it('sends an Owner to create the App when the team has none, and tells a Member who can', async () => {
  rpc.person.get.mockResolvedValue(ok({ ...nothing, appName: null }));
  await render();
  expect(button('Create the App')).toBeUndefined();
  expect(button('Sign in with GitHub')?.disabled).toBe(true);
  expect(container.textContent).toContain('Ask Maya Park to create one.');
  await act(() => root.unmount());
  root = createRoot(container);
  session.role = 'owner';
  await render();
  await click('Create the App');
  expect(window.location.search).toBe('?page=github');
});

it('opens at the part its address names, and its index leads to the others', async () => {
  const shown: string[] = [];
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { shown.push(this.id); });
  window.history.replaceState(null, '', '/settings?page=profile&part=slack');
  await render();
  expect(shown).toEqual(['part-slack']);
  expect(document.activeElement?.id).toBe('part-slack');
  await act(() => container.querySelector<HTMLElement>('[data-part="git"]')?.click());
  expect(shown.at(-1)).toBe('part-git');
  expect(window.location.search).toBe('?page=profile&part=git');
});

it('shows the viewer’s own SSH key', async () => {
  rpc.gitGet.mockResolvedValue(ok({ generation: 1, publicKey: 'ssh-ed25519 AAAAown', fingerprint: 'SHA256:own', updatedAt: stamp, updatedBy: 'desk' }));
  await render();
  expect(container.querySelector('[data-own-ssh-key="SHA256:own"]')?.textContent).toContain('ssh-ed25519 AAAAown');
});
