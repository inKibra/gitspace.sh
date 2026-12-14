// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { UserSettings } from '@gitspace/protocol';
import type * as Device from './device.js';

type Answer = { status: 'ok'; value: unknown } | { status: 'error'; error: unknown };
type Procedure = ((input: unknown) => Promise<Answer>) & { path: string };

/** Every RPC the page makes, by procedure path; none answers unless a test gives it an answer. */
const rpc = vi.hoisted(() => {
  const calls: Array<{ path: string; input: unknown }> = [];
  const answers = new Map<string, (input: unknown) => Promise<unknown>>();
  const nodes = new Map<string, object>();
  const node = (path: string): object => {
    const existing = nodes.get(path);
    if (existing) return existing;
    const created = new Proxy(function procedure() {}, {
      get: (_target, property) => property === 'path' ? path : typeof property === 'string' && property !== 'then' ? node(path ? `${path}.${property}` : property) : undefined,
      apply: (_target, _this, args: unknown[]) => {
        calls.push({ path, input: args[0] });
        return answers.get(path)?.(args[0]) ?? Promise.withResolvers<never>().promise;
      },
    });
    nodes.set(path, created);
    return created;
  };
  return { calls, answers, client: node('') };
});
const device = vi.hoisted(() => ({ deviceId: 'device-a', userId: 'user-a', label: 'Test browser', publicKey: 'key', keyPair: {}, enrolledAt: 0, enrollUrl: 'https://example.gitspace.sh', canDelegate: false }));

vi.mock('./rpc-client.js', () => ({ homeRpcUrl: '/rpc', rpcClient: rpc.client, appUpdate: { subscribe: () => () => {}, current: () => false } }));
vi.mock('./device.js', async (importOriginal) => ({ ...await importOriginal<typeof Device>(), loadDevice: async () => device }));
vi.mock('./account-directory-transport.js', () => ({ accountDirectorySource: async function* (): AsyncGenerator<never> { await Promise.withResolvers<void>().promise; } }));
// Mutations call the RPC they wrap, so a save reaches `rpc.calls`.
vi.mock('result-rpc/react', () => ({
  ResultRpcProvider: ({ children }: { children: ReactNode }) => children,
  useResultRuntime: () => ({ cache: { key: (procedure: Procedure, input: unknown) => [procedure.path, JSON.stringify(input)] } }),
  useResultMutation: (procedure: Procedure) => ({ state: 'idle', mutateAsync: (input: unknown) => procedure(input) }),
  useResultQuery: () => ({ state: 'pending', fetch: 'fetching', refetch: async () => {} }),
}));

const stamp = '2026-12-03T00:00:00.000Z';
const runtime = { generation: 1, content: '', checksum: '', updatedAt: stamp, updatedBy: 'browser' };
const settingsOf = (revision: number, profile: UserSettings['profile']): UserSettings =>
  ({ version: 1, revision, onboardingComplete: true, profile, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: stamp, updatedBy: 'browser' });
const Saved = z.object({ expectedRevision: z.number(), profile: z.object({ displayName: z.string(), handle: z.string().nullable() }) });
const ownerProfile = { displayName: 'RC Tester', handle: 'rc-test' };

let root: Root | null = null;
let container: HTMLDivElement;
/** Settings › Profile as `principalId` sees it, whose own settings are `user`, beside the Owner's profile. Each call is a
 * page load: the app's modules evaluate afresh, so they are imported after `vi.resetModules`. */
async function openProfile(principalId: string, accountRole: 'owner' | 'member', user: UserSettings): Promise<void> {
  rpc.answers.set('settings.state', async () => ({ status: 'ok', value: { user, runtime, git: null, accountId: 'p-owner', principalId, accountRole, owner: ownerProfile } }));
  rpc.answers.set('settings.update', async (input) => {
    const saved = Saved.parse(input);
    return { status: 'ok', value: settingsOf(saved.expectedRevision + 1, saved.profile) };
  });
  vi.resetModules();
  const { LiveApp } = await import('./LiveApp.js');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root?.render(<LiveApp />); });
  await vi.waitFor(() => expect(field('Display name')).not.toBeNull(), { timeout: 20_000 });
}
/** The input a field label names; labels render their text twice (one copy reserves the bold width). */
function field(label: string): HTMLInputElement | null {
  const owner = [...container.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label);
  const input = owner?.parentElement?.querySelector('input');
  return input instanceof HTMLInputElement ? input : null;
}
async function type(label: string, value: string): Promise<void> {
  const input = field(label);
  if (!input) throw new Error(`Missing input ${label}`);
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
async function save(): Promise<void> {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Save changes');
  if (!button) throw new Error('Missing Save changes');
  await act(async () => { button.click(); });
}
const issued = (path: string) => rpc.calls.filter((call) => call.path === path).map((call) => call.input);

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  vi.stubGlobal('indexedDB', new IDBFactory());
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  rpc.calls.length = 0;
  rpc.answers.clear();
  window.history.replaceState(null, '', '/settings?page=profile');
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

it('shows a Member their own profile, empty until they name themself, with no team handle, and saves only theirs', async () => {
  await openProfile('p-mina', 'member', settingsOf(3, { displayName: '', handle: null }));
  expect(field('Display name')?.value).toBe('');
  // The Owner's name titles the team's group (the account's display name), never the Member's own profile.
  expect(container.querySelector('main')?.textContent).not.toContain('RC Tester');
  // The team's handle is under Team › Domains.
  expect(field('GitSpace handle')).toBeNull();
  expect(field('Team handle')).toBeNull();

  await type('Display name', 'Mina Park');
  await save();
  await vi.waitFor(() => expect(issued('settings.update')).toHaveLength(1));
  expect(issued('settings.update')[0]).toMatchObject({ expectedRevision: 3, profile: { displayName: 'Mina Park', handle: null } });
  expect(issued('settings.reserveHandle')).toEqual([]);
  expect(field('Display name')?.value).toBe('Mina Park');
});

it('shows the Owner their profile with no handle, the team’s handle under Team › Domains, and saves the profile as before', async () => {
  await openProfile('p-owner', 'owner', settingsOf(7, ownerProfile));
  expect(field('Display name')?.value).toBe('RC Tester');
  expect(field('GitSpace handle')).toBeNull();
  expect(field('Team handle')).toBeNull();
  await act(async () => { container.querySelector<HTMLElement>('[data-settings-nav="domains"]')?.click(); });
  await vi.waitFor(() => expect(field('GitSpace handle')).not.toBeNull(), { timeout: 20_000 });
  const handle = field('GitSpace handle');
  expect([handle?.value, handle?.disabled]).toEqual(['rc-test', true]);
  expect(container.textContent).toContain('The team’s permanent GitSpace namespace.');
  await act(async () => { container.querySelector<HTMLElement>('[data-settings-nav="profile"]')?.click(); });
  await vi.waitFor(() => expect(field('Display name')).not.toBeNull(), { timeout: 20_000 });

  await type('Display name', 'RC Tester Two');
  await save();
  await vi.waitFor(() => expect(issued('settings.update')).toHaveLength(1));
  expect(issued('settings.update')[0]).toMatchObject({ expectedRevision: 7, profile: { displayName: 'RC Tester Two', handle: 'rc-test' } });
  expect(issued('settings.reserveHandle')).toEqual([]);
});
