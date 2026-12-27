// @vitest-environment happy-dom
import type { WorkspaceReview, WorkspaceReviewWait } from '@gitspace/protocol/rpc-contract';
import type { WorkspacePhase } from '@gitspace/protocol-workspace';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TookMessageContext } from './board/waits-context.js';
import { HandleContext, type HandleApi } from './handle.js';
import { InboxSourcesContext } from './inbox/data.js';
import type { InboxSources } from './inbox/model.js';
import { ReviewNavigation, ReviewStrip } from './ReviewStrip.js';
import { StackToasts } from './sidebar/stack-toast.js';
import { SynchronizationOwner } from './synchronization.js';
import { SynchronizationContext } from './SynchronizationProvider.js';
import { workspaceStatuses } from './workspace-statuses.js';

const calls = vi.hoisted(() => ({ get: vi.fn(), ask: vi.fn(), mark: vi.fn(), members: vi.fn() })), took = vi.fn(), look = vi.fn();
vi.mock('./rpc-client.js', async (original) => ({ ...await original<object>(), rpcClient: { workspace: { review: { get: calls.get, ask: calls.ask, mark: calls.mark } }, projects: { members: { list: calls.members } } } }));

let root: Root;
let container: HTMLDivElement;
let owner: SynchronizationOwner;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  owner = new SynchronizationOwner();
});
afterEach(async () => {
  await act(() => root.unmount());
  owner.dispose();
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NAMES: Readonly<Record<string, string>> = { maya: 'Maya Ito', theo: 'Theo Lind', mina: 'Mina Sol' };
const handleApi = (principalId: string): HandleApi => ({
  principalId, viewerName: NAMES[principalId] ?? null, nameOf: (id) => id === principalId ? 'You' : NAMES[id] ?? 'Someone', sponsors: new Map([['bot', 'maya']]), mayAssign: () => true, claim: async () => [principalId], release: async () => [],
});
const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
type Person = WorkspaceReview['people'][number];
const person = (principalId: string, extra: Partial<Person> = {}): Person => ({ principalId, name: NAMES[principalId] ?? principalId, asked: true, here: true, ownFiles: 0, said: null, ...extra });
const said = (decision: 'lgtm' | 'changes'): Person['said'] => ({ decision, at: '2026-12-01T00:00:00.000Z', note: null, noteId: null, via: null });
/** A workspace of Maya's with nine files, as somebody reads it. */
const review = (people: readonly Person[], extra: Partial<WorkspaceReview> = {}): WorkspaceReview => ({
  workspaceId: 'prices', people, yours: 0, changed: 0, uncommitted: 0, problem: null,
  version: { n: 1, at: '2026-12-01T00:00:00.000Z', askedBy: { principalId: 'maya', name: 'Maya Ito' }, repositories: [], files: [], fileCount: 9 }, ...extra,
});
const ok = <T,>(value: T) => ({ status: 'ok' as const, value });
const strip = (): HTMLElement | null => container.querySelector('[data-review-strip]');
const button = (label: string): HTMLButtonElement | undefined => [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === label);
const click = (label: string) => act(async () => { const found = button(label); if (!found) throw new Error(`No button ${label}`); found.click(); });

async function show(viewer: string, now: WorkspaceReview, { phase = 'review', waits = [], since = null }: { phase?: WorkspacePhase; waits?: readonly WorkspaceReviewWait[]; since?: string | null } = {}): Promise<void> {
  calls.get.mockResolvedValue(ok(now));
  workspaceStatuses.receive({ type: 'status', projectId: 'storefront', workspaceId: 'prices', status: idle, holders: ['maya'] });
  const sources: InboxSources = {
    rows: [{ projectId: 'storefront', workspaceId: 'prices', status: { ...idle, sync: { ...idle.sync } }, preview: null, waiting: { items: [], more: 0 }, goal: null, since }], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer, managesStorage: false,
    needsYou: { items: [], notices: [], settings: [], unread: [] }, waits: null, reviews: waits, sponsors: new Map(),
  };
  await act(async () => root.render(<SynchronizationContext.Provider value={owner}><HandleContext.Provider value={handleApi(viewer)}><InboxSourcesContext.Provider value={sources}><TookMessageContext.Provider value={took}><ReviewNavigation.Provider value={look}><StackToasts>
    <ReviewStrip projectId="storefront" workspaceId="prices" phase={phase} />
  </StackToasts></ReviewNavigation.Provider></TookMessageContext.Provider></InboxSourcesContext.Provider></HandleContext.Provider></SynchronizationContext.Provider>));
}

it('lets a holder ask people by name, and says what is not part of it', async () => {
  calls.members.mockResolvedValue(ok([{ principalId: 'maya', displayName: 'Maya Ito' }, { principalId: 'theo', displayName: 'Theo Lind' }, { principalId: 'mina', displayName: 'Mina Sol' }, { principalId: 'bot', displayName: 'Release bot' }]));
  calls.ask.mockResolvedValue(ok(null));
  await show('maya', review([], { version: null, changed: 9, uncommitted: 1 }));
  expect(strip()?.textContent).toContain('Nobody has looked at this yet.');
  expect(button('LGTM…')).toBeUndefined();
  await click('Ask for review…');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('9 files changed. You keep the handle. 1 file isn’t committed and won’t be part of it.');
  expect([...dialog?.querySelectorAll('[role="group"] button') ?? []].map((each) => each.textContent)).toEqual(['Theo Lind', 'Mina Sol']);
  await click('Theo Lind');
  calls.get.mockResolvedValue(ok(review([person('theo')])));
  await click('Ask');
  expect(calls.ask).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', people: ['theo'] });
  expect(strip()?.textContent).toContain('Waits for Theo.');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('says LGTM only on Send, then goes on to what waits next', async () => {
  calls.mark.mockResolvedValue(ok(null));
  await show('theo', review([person('theo')]), { phase: 'code', waits: [{ workspaceId: 'prices', projectId: 'storefront', version: 1, askedBy: { principalId: 'maya', name: 'Maya Ito' }, askedAt: '2026-12-01T00:00:00.000Z', fileCount: 9, people: [{ principalId: 'theo', name: 'Theo Lind', said: null }] }] });
  expect(strip()?.textContent).toContain('Maya asks you to look at 9 files.');
  await click('Look at it');
  expect(look).toHaveBeenCalledOnce();
  await click('LGTM…');
  expect(strip()?.textContent).toContain('For 9 files, as they were when Maya asked.');
  expect(calls.mark).not.toHaveBeenCalled();
  calls.get.mockResolvedValue(ok(review([person('theo', { said: said('lgtm') })])));
  await click('Send LGTM');
  expect(calls.mark).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', version: 1, decision: 'lgtm', note: null });
  expect(took).toHaveBeenCalledExactlyOnceWith('prices');
  expect(strip()?.textContent).toContain('You said LGTM.');
  expect(button('LGTM…')).toBeUndefined();
});

it('sends what has to change with words only', async () => {
  calls.mark.mockResolvedValue(ok(null));
  await show('theo', review([person('theo')]));
  await click('Needs changes…');
  expect(button('Send')?.disabled).toBe(true);
  await act(() => {
    const box = container.querySelector('textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, 'Round the prices');
    box?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Send');
  expect(calls.mark).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', version: 1, decision: 'changes', note: 'Round the prices' });
});

it('gives the holder one button to ask the same people again once files changed, and nothing asks by itself', async () => {
  calls.ask.mockResolvedValue(ok(null));
  await show('maya', review([person('theo', { said: { ...said('changes')!, note: 'Round the prices' } })], { yours: 9 }), { since: '2026-12-01T00:00:00.000Z' });
  expect(strip()?.textContent).toContain('Theo wants changes.');
  expect(strip()?.querySelector('[data-review-said]')?.textContent).toBe('Theo: “Round the prices”');
  expect(button('LGTM…')).toBeUndefined();
  // The agent ended a turn: what it committed is read, and nobody is asked.
  await show('maya', review([person('theo', { said: said('changes') })], { yours: 9, changed: 2 }), { since: '2026-12-01T01:00:00.000Z' });
  expect(strip()?.textContent).toContain('2 files changed since.');
  expect(calls.ask).not.toHaveBeenCalled();
  await click('Ask Theo again (2 files)');
  expect(calls.ask).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', people: ['theo'] });
});

it('offers LGTM to somebody who changed part of it for the rest, and nothing where all is theirs', async () => {
  await show('theo', review([person('mina')], { yours: 2 }));
  await click('LGTM…');
  expect(strip()?.textContent).toContain('Not for the 2 files you changed yourself.');
  await show('theo', review([person('mina')], { yours: 9 }), { since: '2026-12-01T01:00:00.000Z' });
  expect(strip()?.textContent).toContain('Waits for Mina.');
  expect(button('LGTM…')).toBeUndefined();
});

it('stays away where nobody asked and there is nothing to ask for, and says why where nothing is committed', async () => {
  await show('theo', review([], { version: null, changed: 9 }));
  expect(strip()).toBeNull();
  await show('maya', review([], { version: null, changed: 0 }), { since: '2026-12-01T01:00:00.000Z' });
  expect(strip()).toBeNull();
  await show('maya', review([], { version: null, changed: null, problem: 'Nothing is committed here yet' }), { since: '2026-12-01T02:00:00.000Z' });
  expect(strip()?.textContent).toContain('Nobody has looked at this yet. Nothing is committed here yet.');
  expect(button('Ask for review…')).toBeUndefined();
  calls.get.mockClear();
  await show('maya', review([]), { phase: 'code' });
  expect(calls.get).not.toHaveBeenCalled();
  expect(strip()).toBeNull();
});
