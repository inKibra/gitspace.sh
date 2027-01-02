import { emptyWorkspaceStatus, type WorkspacePhase, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import { describe, expect, it } from 'vitest';
import type { SidebarSpaceSummary } from '../AppSidebar.js';
import type { InboxLine } from '../inbox/lines.js';
import type { LinkedPullRequest } from '../sidebar/project-graph.js';
import { rowItem, type RowItem } from '../sidebar/rows.js';
import { downward, landing, phasesOf, pileOf, pullSays, shows, stageOf, tracks, workOf, type Work } from './work.js';

const NOW = Date.parse('2026-12-27T21:30:00.000Z'), hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000);

function item(id: string, color: WorkspaceStatusColor, more: { phase?: WorkspacePhase; hours?: number; summary?: Partial<SidebarSpaceSummary> } = {}, extra: Partial<RowItem> = {}): RowItem {
  const summary: SidebarSpaceSummary = { holder: { kind: 'cloud' }, closedAt: null, freshness: 'fresh', status: { ...emptyWorkspaceStatus, primaryColor: color }, stateSince: hoursAgo(more.hours ?? 1), preview: `${id} said this`, ...more.summary };
  return { ...rowItem({ id, projectId: 'crumb', name: id, branch: id, closedAt: null, phase: more.phase ?? 'code', summary }, undefined, null), ...extra };
}
const line = (workspaceId: string, kind: InboxLine['kind'], title: string): InboxLine => ({ key: workspaceId, kind, label: null, title, projectId: 'crumb', workspaceId, workspace: workspaceId, about: null, since: hoursAgo(2).toISOString(), holdsUp: [], more: 0, bodies: [] });
const pull = (number: number, more: Partial<LinkedPullRequest> = {}): LinkedPullRequest => ({ number, title: `fix(menu): prices of ${number}`, url: null, state: 'open', checks: 'passing', ...more });
const works = (items: readonly RowItem[], lines: readonly InboxLine[] = [], pullRequests: Record<string, readonly LinkedPullRequest[]> = {}) => workOf([{ name: 'Crumb & Co', items, pullRequests }], { lines, asks: new Map([['till', { questionId: 'q1', choices: ['Yes', 'No'] }]]) }, () => 'Maya', NOW);
const states = (list: readonly Work[]) => Object.fromEntries(list.map((work) => [work.item.id, work.state]));

describe('what a workspace is doing', () => {
  it('needs the person exactly where the Inbox has a line, says what it asks, and may be answered on its card', () => {
    const [till, oven] = works([item('till', 'orange'), item('oven', 'orange')], [line('till', 'question', 'Raise the prices?')]);
    expect(till).toMatchObject({ state: 'needs', chip: { label: 'Question' }, says: 'Raise the prices?', title: 'till', ask: { choices: ['Yes', 'No'] } });
    // Put off, or somebody else's: no line, so it doesn't count.
    expect(oven?.state).not.toBe('needs');
  });

  it('puts one line that holds several workspaces up on each of them', () => {
    const secret = { ...line('x', 'stuck', 'BAKERY_KEY is missing'), workspaceId: null, bodies: [{ kind: 'account', item: { kind: 'secret', key: 'secret:crumb:BAKERY_KEY', projectId: 'crumb', name: 'BAKERY_KEY', workspaces: ['till', 'oven'], since: null } }] } as unknown as InboxLine;
    expect(states(works([item('till', 'red'), item('oven', 'red'), item('menu', 'blue')], [secret]))).toEqual({ till: 'needs', oven: 'needs', menu: 'finished' });
  });

  it('runs, waits for a pull request below it, is finished, and is quiet after a week; pinned work is neither', () => {
    const list = works([item('till', 'green'), item('stock', 'blue'), item('orders', 'blue', {}, { stackedOn: 'stock' }), item('menu', 'blue'), item('old', 'blue', { hours: 24 * 8 }), item('ovens', 'blue', { hours: 24 * 8 }, { pinned: true })], [],
      { stock: [pull(41, { checks: 'pending' })], orders: [pull(42)] });
    expect(states(list)).toEqual({ till: 'running', stock: 'waiting', orders: 'waiting', menu: 'finished', old: 'quiet', ovens: 'standing' });
    expect(list.find(({ item: { id } }) => id === 'orders')?.note).toBe('Its pull request builds on #41, stock, which isn’t merged yet.');
    expect(list.filter((work) => shows(work, 'waiting'))).toHaveLength(2);
  });

  it('runs on while something of it waits for the person, and counts as both', () => {
    const list = works([item('till', 'green'), item('oven', 'orange'), item('menu', 'green', { summary: { freshness: 'stale' } })], [line('till', 'approval', 'May it run 10-printer.sh?'), line('oven', 'question', 'Which one?'), line('menu', 'approval', 'May it run it?')]);
    expect(list.map(({ state, runs }) => [state, runs])).toEqual([['needs', true], ['needs', false], ['needs', false]]);
    expect(list.filter((work) => shows(work, 'running')).map((work) => work.item.id)).toEqual(['till']);
    expect(list.filter((work) => shows(work, 'needs'))).toHaveLength(3);
  });

  it('is named by its goal, its Review Guide, its pull request, what a person asked, then its name', () => {
    const named = (summary: Partial<SidebarSpaceSummary>, pulls: readonly LinkedPullRequest[] = []) => works([item('till-v2', 'blue', { summary })], [], { 'till-v2': pulls })[0]?.title;
    const goal = { title: 'Pay by card', emoji: null, met: 0, ready: 0, total: 3, step: null }, asked = { by: 'maya', text: 'Can we take cards?' };
    expect(named({ goal, guide: 'Cards at the till', asked }, [pull(7)])).toBe('Pay by card');
    expect(named({ guide: 'Cards at the till', asked }, [pull(7)])).toBe('Cards at the till');
    expect(named({ asked }, [pull(7)])).toBe('Prices of 7');
    expect(named({ asked })).toBe('Can we take cards?');
    expect(named({})).toBe('till-v2');
  });

  it('says the to-do it works on, what it left running, or what came out', () => {
    const work = { outcome: 'The till takes cards.', repliedAt: null, todo: { done: 2, total: 5, running: 'Printing receipts', more: 0, next: 'Refunds' } };
    const note = (color: WorkspaceStatusColor, summary: Partial<SidebarSpaceSummary>) => works([item('till', color, { summary })])[0]?.note;
    expect(note('green', { work })).toBe('Printing receipts');
    expect(note('green', { work, status: { ...emptyWorkspaceStatus, primaryColor: 'green', runs: { kind: 'command', name: 'bun run import', since: null, more: 0 } } })).toBe('Runs: bun run import');
    expect(note('blue', { work })).toBe('The till takes cards.');
    expect(note('blue', {})).toBe('till said this');
  });
});

it('puts what needs somebody first in each phase, then by when it began, the quiet ones last; pinned work is in none', () => {
  const list = works([item('a', 'blue', { hours: 3 }), item('b', 'blue', { hours: 1 }), item('c', 'green'), item('d', 'orange'), item('e', 'blue', { hours: 400 }), item('f', 'blue', {}, { pinned: true }), item('g', 'blue', { phase: 'ship' })], [line('d', 'question', 'Which?')]);
  const [plan, code, , ship] = phasesOf(list, 'all');
  expect(code?.loud.map(({ head }) => head.item.id)).toEqual(['d', 'c', 'b', 'a']);
  expect(code?.quiet.map(({ head }) => head.item.id)).toEqual(['e']);
  expect([plan?.loud, ship?.loud.length]).toEqual([[], 1]);
});

describe('stacks', () => {
  // orders on stock, receipts on orders, refunds on stock; menu stands alone and is newer than the stock's own.
  const stack = (lines: readonly InboxLine[] = []) => works([item('stock', 'blue', { hours: 5, phase: 'review' }), item('orders', 'green', {}, { stackedOn: 'stock' }), item('receipts', 'blue', { hours: 400 }, { stackedOn: 'orders' }), item('refunds', 'orange', {}, { stackedOn: 'stock' }), item('menu', 'blue', { phase: 'review' })], lines);
  const names = ({ head, members }: { head: Work; members: readonly Work[] }) => [head, ...members].map((work) => work.item.id);

  it('stand whole in their head\'s phase, ordered by their most urgent member, while a heading counts the phase itself', () => {
    const [, code, review] = phasesOf(stack([line('refunds', 'question', 'Refund in cash?')]), 'all');
    expect(review?.loud.map(names)).toEqual([['stock', 'orders', 'receipts', 'refunds'], ['menu']]);
    expect(review?.own.map(({ item: { id } }) => id).toSorted()).toEqual(['menu', 'stock']);
    expect([code?.loud, code?.own.map(({ item: { id } }) => id).toSorted()]).toEqual([[], ['orders', 'receipts', 'refunds']]);
    // Under a filter the stack stays whole while one of it shows, and only that one counts.
    const quiet = phasesOf(stack(), 'quiet');
    expect([quiet[2]?.loud.map(names), quiet[2]?.own.length, quiet[1]?.own.length]).toEqual([[['stock', 'orders', 'receipts', 'refunds']], 0, 1]);
    expect(pileOf(stack([line('refunds', 'question', 'Refund in cash?')]).slice(1, 4), 'quiet').map(({ id, dimmed }) => [id, dimmed])).toEqual([['refunds', true], ['receipts', false], ['orders', true]]);
  });

  it('go with a pinned head, and a pinned member leaves with what sits on it', () => {
    const pinned = (id: string) => stack().map((work) => work.item.id === id ? { ...work, item: { ...work.item, pinned: true } } : work);
    expect(phasesOf(pinned('stock'), 'all').flatMap(({ loud }) => loud.map(names))).toEqual([['menu']]);
    expect(phasesOf(pinned('orders'), 'all').flatMap(({ loud }) => loud.map(names)).toSorted()).toEqual([['menu'], ['stock', 'refunds']]);
  });

  it('say where a choice would put a workspace in the list, which runs from Ship to Plan', () => {
    expect(downward(phasesOf(stack(), 'all')).map(({ key }) => key)).toEqual(['ship', 'review', 'code', 'plan']);
    expect(landing(stack(), 'menu', 'stock')).toEqual({ after: 'stock', stacked: true });
    expect(landing(stack(), 'orders', 'top')).toEqual({ after: 'heading-code', stacked: false });
    expect(landing(stack(), 'orders', 'stock')).toBeNull();
  });
});

it('says of a pull request what is not simply fine', () => {
  const facts = { number: 7, title: 'Prices', draft: false, checks: { passed: 4, total: 6 }, conflicts: true, review: 'changes' as const, base: 'main', files: 3, added: 10, removed: 2 };
  expect(pullSays(pull(7, { checks: 'failing' }), [facts]).map(({ text }) => text)).toEqual(['Conflicts with main', '4 of 6 checks', 'Changes wanted', '3 files']);
  expect(pullSays(pull(7), [{ ...facts, checks: { passed: 6, total: 6 }, conflicts: false, review: 'none' }]).map(({ text }) => text)).toEqual(['3 files']);
  // A merged one has nothing left to say, and an old row says nothing.
  expect(pullSays(pull(7, { state: 'merged' }), [facts])).toEqual([]);
  expect(pullSays(pull(7), [])).toEqual([]);
});

it('grows from rows to cards to phases side by side, and gives the fullest phase more columns while cards stay readable', () => {
  expect([300, 419, 420, 899, 900, 1440].map(stageOf)).toEqual(['rows', 'rows', 'cards', 'cards', 'columns', 'columns']);
  const phases = [{ loud: 7, quiet: 3 }, { loud: 10, quiet: 0 }, { loud: 0, quiet: 0 }, { loud: 2, quiet: 7 }];
  const widths = (width: number) => { const plan = tracks(width, phases), sum = plan.reduce((total, { share }) => total + share, 0), left = width - 124; return plan.map(({ px, share, cards }) => px ?? Math.floor(left * share / sum / cards)); };
  expect(tracks(1440, phases).map(({ cards }) => cards)).toEqual([1, 2, 1, 1]);
  expect(tracks(1920, phases).map(({ cards }) => cards)).toEqual([2, 3, 1, 1]);
  for (const width of [1440, 1920, 2560]) expect(widths(width).every((each) => each === 124 || each >= 280), String(width)).toBe(true);
});
