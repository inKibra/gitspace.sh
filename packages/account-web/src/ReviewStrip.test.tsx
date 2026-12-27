// @vitest-environment happy-dom
import type { WorkspaceReview, WorkspaceReviewOwners, WorkspaceReviewWait } from '@gitspace/protocol/rpc-contract';
import type { WorkspacePhase } from '@gitspace/protocol-workspace';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AskForReviewLine } from './AskForReview.js';
import { HandleRequestsMenu } from './handle-requests.js';
import { HandleContext, type HandleApi } from './handle.js';
import { InboxSourcesContext } from './inbox/data.js';
import type { InboxSources } from './inbox/model.js';
import { WorkspaceNotes, type WorkspaceNotesValue } from './notes-context.js';
import { ReviewNavigation, ReviewStrip } from './ReviewStrip.js';
import { StackToasts } from './sidebar/stack-toast.js';
import { SynchronizationOwner } from './synchronization.js';
import { SynchronizationContext } from './SynchronizationProvider.js';
import { workspaceStatuses } from './workspace-statuses.js';

const calls = vi.hoisted(() => ({ get: vi.fn(), ask: vi.fn(), mark: vi.fn(), github: vi.fn(async (_input: unknown): Promise<unknown> => ({ status: 'ok', value: { line: null } })), since: vi.fn(), owners: vi.fn(), members: vi.fn(), takeOver: vi.fn(), updateBase: vi.fn() })), look = vi.fn(), include = vi.fn(async () => undefined);
vi.mock('./rpc-client.js', async (original) => ({ ...await original<object>(), rpcClient: { workspace: { handle: { takeOver: calls.takeOver, read: async () => ({ status: 'ok', value: { requests: [] } }) }, review: { get: calls.get, ask: calls.ask, mark: calls.mark, github: calls.github, since: calls.since, owners: calls.owners } }, projects: { members: { list: calls.members } } } }));
/** What the viewer's role may do, as the directory says it; `changed` sends it anew. */
const directory = vi.hoisted(() => ({ may: ['workspace.takeover', 'phase.review'], project: {} as object, changed: (): void => undefined }));
vi.mock('./project-origin.js', () => ({ updateProjectBase: calls.updateBase }));
vi.mock('./account-directory-transport.js', () => ({ accountDirectorySource: async function* (_after: number | null, signal: AbortSignal) {
  for (let cursor = 1; !signal.aborted; cursor++) {
    const next = Promise.withResolvers<void>();
    directory.changed = next.resolve;
    yield { status: 'ok', value: { type: 'snapshot', resource: 'account-directory', cursor, revision: cursor, previous: null, value: { projects: [{ id: 'storefront', viewerRole: { id: 'role', name: 'Role', allowed: directory.may }, ...directory.project }], workspaces: [], machines: [], operations: [] } } };
    await next.promise;
  }
} }));
const NO_OWNERS: WorkspaceReviewOwners = { people: [], outside: [], you: 0, byLead: 0, unowned: 0, codeowners: [] };
vi.mock('./inspector/FilesSurface.js', () => ({ PierreViewer: ({ patch }: { patch: string }) => <pre>{patch}</pre> }));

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
  directory.project = {};
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NAMES: Readonly<Record<string, string>> = { maya: 'Maya Ito', theo: 'Theo Lind', mina: 'Mina Sol' };
const handleApi = (principalId: string): HandleApi => ({
  principalId, viewerName: NAMES[principalId] ?? null, nameOf: (id) => id === principalId ? 'You' : NAMES[id] ?? 'Someone', sponsors: new Map([['bot', 'maya']]), mayAssign: () => true, claim: async () => [principalId], release: async () => [],
});
const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
type Person = WorkspaceReview['people'][number];
const person = (principalId: string, extra: Partial<Person> = {}): Person => ({ principalId, name: NAMES[principalId] ?? principalId, asked: true, here: true, ownFiles: 0, toLook: 9, said: null, before: null, ...extra });
const said = (decision: 'lgtm' | 'changes'): NonNullable<Person['said']> => ({ decision, version: 1, at: '2026-12-01T00:00:00.000Z', note: null, noteId: null, via: null });
const NEW: WorkspaceReview['you'] = { ownFiles: 0, toLook: 9, files: [], since: null };
/** A workspace of Maya's with nine files, as somebody reads it. */
const review = (people: readonly Person[], extra: Partial<WorkspaceReview> = {}): WorkspaceReview => ({
  workspaceId: 'prices', people, you: NEW, needs: [], codeowners: [], changed: 0, uncommitted: 0, problem: null,
  version: { n: 1, at: '2026-12-01T00:00:00.000Z', askedBy: { principalId: 'maya', name: 'Maya Ito' }, repositories: [], files: [], fileCount: 9 }, ...extra,
});
const ok = <T,>(value: T) => ({ status: 'ok' as const, value });
const strip = (): HTMLElement | null => container.querySelector('[data-review-strip]');
const button = (label: string): HTMLButtonElement | undefined => [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === label);
const click = (label: string) => act(async () => { const found = button(label); if (!found) throw new Error(`No button ${label}`); found.click(); });
/** The Review Guide's first line: where a holder's review stands, and whether they can ask. */
const line = () => { const shown = container.querySelector('[data-review-ask]'); return shown && [shown.querySelector('p')?.textContent, !shown.querySelector('button')?.disabled]; };
/** `prices` among the reviews the viewer has a part in, as the index lists it. */
const LISTED: readonly WorkspaceReviewWait[] = [{ workspaceId: 'prices', projectId: 'storefront', version: 1, askedBy: { principalId: 'maya', name: 'Maya Ito' }, askedAt: '2026-12-01T00:00:00.000Z', people: [{ principalId: 'theo', name: 'Theo Lind', said: null, toLook: 9, again: false }] }];

async function show(viewer: string, now: WorkspaceReview, { phase = 'review', waits = [], since = null, holder = 'maya' }: { phase?: WorkspacePhase; waits?: readonly WorkspaceReviewWait[]; since?: string | null; holder?: string } = {}): Promise<void> {
  if (!calls.owners.getMockImplementation()) calls.owners.mockResolvedValue(ok(NO_OWNERS));
  calls.get.mockResolvedValue(ok(now));
  workspaceStatuses.receive({ type: 'status', projectId: 'storefront', workspaceId: 'prices', status: idle, holders: [holder] });
  const sources: InboxSources = {
    rows: [{ projectId: 'storefront', workspaceId: 'prices', status: { ...idle, sync: { ...idle.sync } }, preview: null, waiting: { items: [], more: 0 }, goal: null, asked: null, guide: null, work: null, picture: null, pulls: [], since }], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer, managesStorage: false,
    needsYou: { items: [], notices: [], settings: [], unread: [] }, waits: null, reviews: waits, sponsors: new Map(),
  };
  await act(async () => root.render(<SynchronizationContext.Provider value={owner}><HandleContext.Provider value={handleApi(viewer)}><InboxSourcesContext.Provider value={sources}><ReviewNavigation.Provider value={look}><WorkspaceNotes.Provider value={{ include } as unknown as WorkspaceNotesValue}><StackToasts>
    <HandleRequestsMenu projectId="storefront" projectName="Storefront" workspaceId="prices" workspaceName="Prices" phase={phase} />
    <ReviewStrip projectId="storefront" workspaceId="prices" phase={phase} />
    <AskForReviewLine projectId="storefront" workspaceId="prices" phase={phase} />
  </StackToasts></WorkspaceNotes.Provider></ReviewNavigation.Provider></InboxSourcesContext.Provider></HandleContext.Provider></SynchronizationContext.Provider>));
}

it('lets a holder ask people by name, and says what is not part of it', async () => {
  calls.members.mockResolvedValue(ok([{ principalId: 'maya', displayName: 'Maya Ito' }, { principalId: 'theo', displayName: 'Theo Lind' }, { principalId: 'mina', displayName: 'Mina Sol' }, { principalId: 'bot', displayName: 'Release bot' }]));
  calls.ask.mockResolvedValue(ok(null));
  await show('maya', review([], { version: null, changed: 9, uncommitted: 1 }));
  expect(strip()).toBeNull();
  expect(line()).toEqual(['9 files changed', true]);
  await click('Ask for review…');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('9 files changed. You keep the handle. 1 file isn’t committed and won’t be part of it.');
  expect([...dialog?.querySelectorAll('[role="group"] button') ?? []].map((each) => each.textContent)).toEqual(['Theo Lind', 'Mina Sol']);
  await click('Theo Lind');
  calls.get.mockResolvedValue(ok(review([person('theo')])));
  await click('Ask');
  expect(calls.ask).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', people: ['theo'] });
  expect(line()).toEqual(['Waits for Theo', true]);
  expect(strip()).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('picks the people CODEOWNERS names, and says what the holder has to see to', async () => {
  calls.members.mockResolvedValue(ok([{ principalId: 'theo', displayName: 'Theo Lind' }, { principalId: 'mina', displayName: 'Mina Sol' }]));
  calls.owners.mockResolvedValue(ok({ ...NO_OWNERS, people: [{ principalId: 'mina', name: 'Mina Sol', fileCount: 2 }], outside: [{ owner: '@riverbend/till', fileCount: 1 }], byLead: 1, codeowners: [{ path: '.github/CODEOWNERS', problem: null, skipped: [{ line: 5, text: 'src/[ab].ts @x', why: 'A pattern can’t have [ or ]' }] }] }));
  calls.ask.mockResolvedValue(ok(null));
  await show('maya', review([], { version: null, changed: 4 }));
  await click('Ask for review…');
  const dialog = document.querySelector('[role="dialog"]');
  expect([...dialog?.querySelectorAll('[role="group"] button') ?? []].map((each) => [each.textContent, each.getAttribute('aria-pressed')])).toEqual([['Theo Lind', 'false'], ['Mina Sol · 2 files', 'true']]);
  expect([...dialog?.querySelectorAll('[data-review-owners] li') ?? []].map((each) => each.textContent)).toEqual([
    'Picked by CODEOWNERS. One owner’s LGTM is enough for each file.', '@riverbend/till owns 1 file and is nobody here: pick somebody.',
    'Whoever owns 1 file of these made the changes: a Lead has to look.', '.github/CODEOWNERS has mistakes, which GitHub skips too:Line 5: A pattern can’t have [ or ].',
  ]);
  await click('Ask');
  expect(calls.ask).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', people: ['mina'] });
});

it('says that the base is old before anybody is asked, picks nobody then, and picks by CODEOWNERS once it is updated', async () => {
  calls.members.mockResolvedValue(ok([{ principalId: 'theo', displayName: 'Theo Lind' }, { principalId: 'mina', displayName: 'Mina Sol' }]));
  calls.owners.mockResolvedValue(ok({ ...NO_OWNERS, people: [{ principalId: 'mina', name: 'Mina Sol', fileCount: 2 }] }));
  calls.updateBase.mockResolvedValue(undefined);
  const copyFrom = new Date(Date.now() - 39.5 * 86_400_000).toISOString();
  directory.project = { baseBranch: 'develop', remote: { head: 'a'.repeat(40), checkedAt: copyFrom, behind: true, copyFrom } };
  await show('maya', review([], { version: null, changed: 8_016 }));
  await click('Ask for review…');
  const people = () => [...document.querySelectorAll('[role="dialog"] [role="group"] button')].map((each) => [each.textContent, each.getAttribute('aria-pressed')]);
  const note = () => document.querySelector('[role="dialog"] [aria-label="Old base"]');
  expect(note()?.querySelector('p')?.textContent).toBe('Your copy of develop is 39 days old, so this can also show what others changed.');
  expect(people()).toEqual([['Theo Lind', 'false'], ['Mina Sol', 'false']]);
  expect(button('Ask')?.disabled).toBe(true);
  expect(calls.owners).not.toHaveBeenCalled();
  await click('Update base');
  expect(calls.updateBase).toHaveBeenCalledExactlyOnceWith('storefront');
  // The copy is as new as the origin's: the review is read anew, and CODEOWNERS says who owns what this workspace changed.
  calls.get.mockResolvedValue(ok(review([], { version: null, changed: 5 })));
  directory.project = { baseBranch: 'develop', remote: { head: 'a'.repeat(40), checkedAt: copyFrom, behind: false } };
  await act(async () => directory.changed());
  await vi.waitFor(() => expect(people()).toEqual([['Theo Lind', 'false'], ['Mina Sol · 2 files', 'true']]));
  expect(note()).toBeNull();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('5 files changed'));
});

it('reads the review again with every newer base comparisons use, without a note once its commits are here', async () => {
  const at = (digit: string, state: { behind: boolean; held?: true }) => { directory.project = { baseBranch: 'develop', remote: { head: digit.repeat(40), checkedAt: '2026-12-01T00:00:00.000Z', ...state } }; };
  at('a', { behind: true, held: true });
  await show('maya', review([], { version: null, changed: 6 }));
  calls.get.mockClear();
  calls.get.mockResolvedValue(ok(review([], { version: null, changed: 1 })));
  at('b', { behind: true, held: true });
  await act(async () => directory.changed());
  await vi.waitFor(() => expect(calls.get).toHaveBeenCalledOnce());
  // Update base moves the project's copy to that very head: nothing reads otherwise.
  at('b', { behind: false });
  await act(async () => directory.changed());
  expect(calls.get).toHaveBeenCalledOnce();
  at('c', { behind: true, held: true });
  await act(async () => directory.changed());
  await vi.waitFor(() => expect(calls.get).toHaveBeenCalledTimes(2));
  expect(document.querySelector('[aria-label="Old base"]')).toBeNull();
});

it('names what CODEOWNERS still wants, and an owner’s own files', async () => {
  const need = (pattern: string, extra: Partial<WorkspaceReview['needs'][number]>): WorkspaceReview['needs'][number] => ({ line: 1, pattern, people: [], outside: [], byLead: false, files: [], fileCount: 1, state: 'waiting', ...extra });
  const theo = { principalId: 'theo', name: 'Theo Lind' }, mina = { principalId: 'mina', name: 'Mina Sol' };
  await show('theo', review([person('theo', { toLook: 4 })], {
    you: { ...NEW, toLook: 4, files: ['menu.ts', 'oven.ts', 'hours.md', 'till.ts'] },
    needs: [need('*.ts', { people: [theo, mina], fileCount: 3 }), need('/done/', { people: [mina], state: 'lgtm' }), need('/oven/', { byLead: true, people: [theo] }), need('/till/', { outside: ['@riverbend/till'] }), need('/a/', { people: [mina] }), need('/b/', { people: [mina] })],
  }));
  expect(strip()?.querySelector('[data-review-needs]')).toBeNull();
  await click('More');
  expect(strip()?.querySelector('[data-review-needs]')?.textContent).toBe('CODEOWNERS still wants you or Mina for *.ts (3 files); a Lead for /oven/ (1 file); somebody for @riverbend/till, /till/ (1 file); and 2 more.');
  expect(strip()?.querySelector('[data-review-files]')?.textContent).toBe('menu.ts, oven.ts, hours.md and 1 more');
});

it('says LGTM only on Send, then goes on to what waits next', async () => {
  calls.mark.mockResolvedValue(ok(null));
  calls.github.mockResolvedValue(ok({ line: '#7 is approved on GitHub too.' }));
  await show('theo', review([person('theo')], { uncommitted: 1 }), { phase: 'code', waits: LISTED });
  expect(strip()?.textContent).toContain('Maya asks you to look at 9 files.');
  await click('More');
  expect(strip()?.textContent).toContain('1 file isn’t committed, and no part of it.');
  await click('Look at it');
  expect(look).toHaveBeenCalledOnce();
  await click('LGTM…');
  expect(strip()?.textContent).toContain('For 9 files, as they were when Maya asked.');
  expect(calls.mark).not.toHaveBeenCalled();
  calls.get.mockResolvedValue(ok(review([person('theo', { said: said('lgtm') })])));
  await click('Send LGTM');
  expect(calls.mark).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', version: 1, decision: 'lgtm', note: null });
  // What became of it on GitHub follows in the same pill.
  expect(document.body.textContent).toContain('Said: LGTM. #7 is approved on GitHub too.');
  // Everybody asked has answered, and work goes on.
  expect(strip()).toBeNull();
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
  expect(calls.github).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', version: 1, decision: 'changes', note: 'Round the prices' });
});

it('gives the holder one button to ask the same people again once files changed, and nothing asks by itself', async () => {
  calls.ask.mockResolvedValue(ok(null));
  await show('maya', review([person('theo', { said: { ...said('changes'), note: 'Round the prices' } })], { you: { ...NEW, ownFiles: 9 } }), { since: '2026-12-01T00:00:00.000Z' });
  expect(strip()?.textContent).toContain('Theo wants changes. “Round the prices”');
  await click('More');
  expect(strip()?.querySelector('[data-review-said]')?.textContent).toBe('Theo: “Round the prices”');
  expect(button('LGTM…')).toBeUndefined();
  // The agent ended a turn: what it committed is read, and nobody is asked. Mina wasn't asked before, and is again, since
  // she wants changes; Sam, who said LGTM unasked, isn't.
  await show('maya', review([person('theo', { said: said('lgtm') }), person('mina', { asked: false, said: said('changes') }), person('sam', { asked: false, said: said('lgtm') })], { you: { ...NEW, ownFiles: 9 }, changed: 2 }), { since: '2026-12-01T01:00:00.000Z' });
  expect(strip()?.textContent).toContain('2 files changed since.');
  expect(calls.ask).not.toHaveBeenCalled();
  await click('Ask Theo and Mina again');
  expect(calls.ask).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', people: ['theo', 'mina'] });
});

it('asks somebody again only for what changed since they looked, and shows them that', async () => {
  const two = ['menu.ts', 'hours.md'].map((path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old ${path}\n+new ${path}\n`);
  calls.since.mockResolvedValue(ok({ patch: two.join(''), files: [{ path: 'menu.ts', binary: false }, { path: 'hours.md', binary: false }] }));
  await show('theo', review([person('theo', { toLook: 2, before: { decision: 'lgtm', version: 1 } })], { you: { ownFiles: 0, toLook: 2, files: ['menu.ts', 'hours.md'], since: 1 } }));
  expect(strip()?.textContent).toContain('Maya asks you again: 2 files changed.');
  await click('What changed');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 files, since you last looked.');
  await vi.waitFor(() => expect([...document.querySelectorAll('[role="dialog"] section')].map((one) => one.querySelector('pre')?.textContent)).toEqual(two));
});

it('has nothing to compare for somebody whose changes were taken back, and asks them to look again', async () => {
  await show('theo', review([person('theo', { toLook: 0, before: { decision: 'changes', version: 1 } })], { you: { ownFiles: 0, toLook: 0, files: [], since: 1 } }));
  expect(strip()?.textContent).toContain('Maya asks you to look again.');
  expect(button('What changed')).toBeUndefined();
  expect(button('LGTM…')).toBeDefined();
});

it('offers LGTM to somebody who changed part of it for the rest, and nothing where all is theirs', async () => {
  await show('theo', review([person('mina')], { you: { ...NEW, ownFiles: 2 } }));
  await click('LGTM…');
  expect(strip()?.textContent).toContain('Not for the 2 files you changed yourself.');
  await show('theo', review([person('mina')], { you: { ...NEW, ownFiles: 9 } }), { since: '2026-12-01T01:00:00.000Z' });
  expect(strip()?.textContent).toContain('Waits for Mina.');
  expect(button('LGTM…')).toBeUndefined();
});

it('lets somebody who wants changes take over and make them: their note goes into their message, and nothing is sent', async () => {
  calls.takeOver.mockResolvedValue(ok(null));
  calls.members.mockResolvedValue(ok([{ principalId: 'maya', displayName: 'Maya Ito' }, { principalId: 'theo', displayName: 'Theo Lind' }, { principalId: 'mina', displayName: 'Mina Sol' }]));
  const wants = person('theo', { said: { ...said('changes'), note: 'Round the prices', noteId: 'note-1' } });
  directory.may = [];
  await show('theo', review([wants]));
  expect(strip()?.textContent).toContain('You said it needs changes.');
  expect(button('Take over and make these changes…')).toBeUndefined();
  directory.may = ['workspace.takeover', 'phase.review'];
  await act(async () => { directory.changed(); });
  await click('Take over and make these changes…');
  expect(strip()?.querySelector('[data-review-take]')?.textContent).toContain('You hold it then, not Maya, who is told. Your note goes into your message. Nothing starts until you send it.');
  expect(calls.takeOver).not.toHaveBeenCalled();
  await click('Take over');
  expect(calls.takeOver).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices' });
  expect(include).toHaveBeenCalledExactlyOnceWith('note-1');
  // Theo holds it and changed two files: whoever asked him is picked to look at them, he himself never is.
  await show('theo', review([wants], { changed: 2 }), { since: '2026-12-01T02:00:00.000Z', holder: 'theo' });
  expect(button('Take over and make these changes…')).toBeUndefined();
  await click('Ask for review…');
  expect([...document.querySelectorAll('[role="dialog"] [role="group"] button')].map((each) => [each.textContent, each.getAttribute('aria-pressed')])).toEqual([['Maya Ito', 'true'], ['Mina Sol', 'false']]);
});

it.each<[string, { phase: WorkspacePhase; viewer?: string; now: WorkspaceReview; says: string | null }]>([
  ['nobody was asked, in Work', { phase: 'code', now: review([], { version: null, changed: 9 }), says: null }],
  ['nobody was asked, in Review', { phase: 'review', now: review([], { version: null, changed: 9 }), says: null }],
  ['nobody has answered the holder yet', { phase: 'review', now: review([person('theo')]), says: null }],
  ['somebody answered the holder', { phase: 'review', now: review([person('theo', { said: said('lgtm') }), person('mina')]), says: 'Waits for Mina.' }],
  ['one of two answered, in Work', { phase: 'code', now: review([person('theo', { said: said('changes') }), person('mina')]), says: 'Theo wants changes.' }],
  ['everybody answered, in Review', { phase: 'review', now: review([person('theo', { said: said('lgtm') })]), says: 'LGTM from Theo.' }],
  ['everybody answered, in Work', { phase: 'code', now: review([person('theo', { said: said('changes') })]), says: null }],
  ['files changed after that, in Work', { phase: 'code', now: review([person('theo', { said: said('changes') })], { changed: 1 }), says: 'Theo wants changes. 1 file changed since.' }],
  ['it waits for the viewer, in Work', { phase: 'code', viewer: 'theo', now: review([person('theo')]), says: 'Maya asks you to look at 9 files.' }],
  ['the viewer wants changes and can make them, in Work', { phase: 'code', viewer: 'theo', now: review([person('theo', { said: said('changes') })]), says: 'You said it needs changes.' }],
  ['anybody may say LGTM unasked, in Review', { phase: 'review', viewer: 'theo', now: review([person('mina')]), says: 'Waits for Mina.' }],
])('shows the line under the header only to say or do something: %s', async (_when, { phase, viewer = 'maya', now, says }) => {
  await show(viewer, now, { phase, waits: now.version ? LISTED : [] });
  expect(strip()?.querySelector('p')?.textContent ?? null).toBe(says);
});

it('says beside the question why nobody can be asked yet, and reads nothing for somebody without a part in it', async () => {
  await show('maya', review([], { version: null, changed: 0 }));
  expect(line()).toEqual(['Nothing has changed yet', false]);
  await show('maya', review([], { version: null, changed: null, problem: 'Nothing is committed here yet' }), { since: '2026-12-01T02:00:00.000Z' });
  expect(line()).toEqual(['Nothing is committed here yet', false]);
  await show('maya', review([person('theo', { said: said('lgtm') })], { changed: 2 }), { since: '2026-12-01T03:00:00.000Z' });
  expect(line()).toEqual(['LGTM from Theo · 2 files changed since', true]);
  await show('maya', review([]), { phase: 'plan' });
  expect(line()).toBeNull();
  calls.get.mockClear();
  await show('mina', review([]), { phase: 'code' });
  expect(calls.get).not.toHaveBeenCalled();
  expect(strip()).toBeNull();
  expect(line()).toBeNull();
});

it('asks from the Handle menu too, where a holder alone finds it', async () => {
  calls.members.mockResolvedValue(ok([{ principalId: 'theo', displayName: 'Theo Lind' }]));
  calls.ask.mockResolvedValue(ok(null));
  const open = () => act(async () => container.querySelector<HTMLElement>('[aria-label="Handle"]')?.click()), item = () => document.querySelector<HTMLElement>('[role="menuitem"][aria-label="Ask for review…"]');
  await show('maya', review([], { version: null, changed: 2 }), { phase: 'code' });
  await open();
  expect(document.querySelector('[role="menu"] [data-review-standing]')?.textContent).toBe('2 files changed');
  await act(async () => item()?.click());
  await click('Theo Lind');
  await click('Ask');
  expect(calls.ask).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'prices', people: ['theo'] });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await show('theo', review([]), { phase: 'code', holder: 'maya' });
  await open();
  expect(item()).toBeNull();
});

it('lets a holder ask from Work, and says that it moves into Review where their role may move it', async () => {
  calls.members.mockResolvedValue(ok([{ principalId: 'theo', displayName: 'Theo Lind' }]));
  await show('maya', review([], { version: null, changed: 2 }), { phase: 'code' });
  await click('Ask for review…');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 files changed. You keep the handle, and the workspace moves into Review.');
  directory.may = [];
  await act(async () => { directory.changed(); });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 files changed. You keep the handle.');
  directory.may = ['workspace.takeover', 'phase.review'];
});
