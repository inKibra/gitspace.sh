// @vitest-environment happy-dom
import { changedPlan, STANDARD_PLAN, type Onboarding, type PlanChange } from '@gitspace/protocol/onboarding';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NewPeoplePage } from './new-people.js';

const server = vi.hoisted(() => ({ onboarding: null as unknown, change: null as unknown, sent: [] as unknown[], reminded: [] as unknown[] }));
vi.mock('../rpc-client.js', () => {
  const ok = (value: unknown) => ({ status: 'ok', value });
  return { rpcClient: {
    team: { onboarding: {
      get: async () => ok(server.onboarding), people: async () => ok([{ principalId: 'p-mina', joinedAt: '2026-12-27T08:00:00.000Z', projects: [{ id: 'store', name: 'Storefront' }], musts: [{ id: 'you', done: true }, { id: 'inference', done: false }, { id: 'answer', done: false }] }]),
      set: async (change: unknown) => { server.sent.push(change); return ok((server.change as (change: unknown) => unknown)(change)); }, remind: async (input: unknown) => { server.reminded.push(input); return ok({}); },
    } },
    projectRoles: { list: async () => ok([{ roleId: 'engineer', name: 'Engineer', allowed: [] }]) },
    people: { list: async () => ok([{ principalId: 'p-mina', kind: 'person', displayName: 'Mina Okafor', email: null, accountRole: 'member', status: 'active' }]) },
  } };
});
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ accountRole: 'owner', principalId: 'p-maya' }), useAccountDirectorySnapshot: () => ({ value: undefined }), useSynchronizedResource: () => ({ value: null, refetch: async () => undefined }) }));

const maya = { principalId: 'p-maya', name: 'Maya' };
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  let now: Onboarding = { plan: STANDARD_PLAN, editable: null };
  Object.assign(server, { onboarding: now, sent: [], reminded: [], change: (change: PlanChange) => { now = { ...now, plan: changedPlan(now.plan, change, maya) }; return now; } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
const show = () => act(async () => root.render(<NewPeoplePage heading={{ kicker: 'Team', title: 'What new people do' }} projects={[{ id: 'store', name: 'Storefront' }]} />));
const order = () => [...container.querySelectorAll<HTMLElement>('ul[aria-label="When they join"] [data-step]')].map((row) => row.dataset.step);
const press = (name: string) => act(async () => { [...document.querySelectorAll<HTMLElement>('button, [role=radio]')].find((found) => (found.getAttribute('aria-label') ?? found.textContent?.trim()) === name)?.click(); });

it('changes how much a step matters and its place, and undoes it', async () => {
  await show();
  expect(order()).toEqual(['github', 'inference', 'secrets', 'mcp']);
  await act(async () => container.querySelector<HTMLElement>('[data-step=mcp] [role=radio]:last-child')?.click());
  expect(server.sent).toEqual([{ kind: 'level', id: 'mcp', level: 'off' }]);
  await press('Undo');
  expect(server.sent.at(-1)).toEqual({ kind: 'level', id: 'mcp', level: 'suggested' });
  await act(async () => container.querySelector('[data-step=inference] button')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
  expect(order()).toEqual(['inference', 'github', 'secrets', 'mcp']);
  await act(async () => container.querySelector('[data-step=inference] button')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
  expect(order()).toEqual(['github', 'inference', 'secrets', 'mcp']);
  await act(async () => container.querySelector('[data-step=secrets] button')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
  expect(order()).toEqual(['github', 'inference', 'mcp', 'secrets']);
});

it('says who still has what to do, and reminds them', async () => {
  await show();
  expect(container.textContent).toContain('1 of 3 done. Missing: Your providers, A first answer');
  await press('Remind Mina Okafor');
  expect(server.reminded).toEqual([{ principalId: 'p-mina' }]);
  expect(container.textContent).toContain('Reminded just now');
});

it('shows a Lead the team’s steps to read, and lets them change their own', async () => {
  const plan = changedPlan(STANDARD_PLAN, { kind: 'save', entry: { id: 'own-style', kind: 'step', title: 'Read our style guide', text: '', link: null, for: { kind: 'project', projectId: 'store' } } }, { principalId: 'p-theo', name: 'Theo' });
  server.onboarding = { plan, editable: ['store'] } satisfies Onboarding;
  await show();
  expect(container.querySelector('[data-step=mcp] [role=radio]')).toBeNull();
  expect(container.querySelector('[data-step=own-style] [role=radio]')).not.toBeNull();
  expect(container.querySelector('[data-step=own-style]')?.textContent).toContain('Everybody in Storefront. They tick it themselves · Added by Theo');
});
