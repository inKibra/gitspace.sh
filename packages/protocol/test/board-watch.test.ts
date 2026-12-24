// Conditions and changes over board rows (`board-watch.ts`): what a wait answers and what an automation starts on.
import { describe, expect, test } from 'bun:test';
import { WORKSPACE_STATE_TEXT, type BoardState } from '@gitspace/protocol-runtime/workspace-board';
import { boardAfter, boardChanges, visibleChange, waitMet, WaitUntilSchema, type BoardChange, type BoardRow } from '../src/board-watch.js';

const row = (name: string, state: BoardState, more: Partial<BoardRow> = {}): BoardRow => ({
  projectId: 'crumb', project: 'Crumb', workspaceId: name, name, phase: 'code', state, stateText: WORKSPACE_STATE_TEXT[state], needsYou: false, waitingOn: null, since: '2026-12-24T10:00:00.000Z', ...more,
});
/** The changes after each of `boards` in turn, from `before`. */
const through = (before: BoardRow[], ...boards: BoardRow[][]) => boards.reduce<BoardChange[]>((earlier, now) => boardChanges(before, earlier, now), []);

describe('boardChanges', () => {
  test('names the states a workspace passed through, one that came back to where it was included', () => {
    const before = [row('oven', 'working')];
    const [back] = through(before, [row('oven', 'question')], [row('oven', 'working')]);
    expect(back).toMatchObject({ before: { state: 'working' }, now: { state: 'working' }, between: ['waiting for an answer'] });
    const [on] = through(before, [row('oven', 'question')], [row('oven', 'working')], [row('oven', 'failed')]);
    expect(on).toMatchObject({ now: { state: 'failed' }, between: ['waiting for an answer', 'working'] });
    expect(through(before, [row('oven', 'failed')])).toMatchObject([{ between: [] }]);
  });

  test('tells a workspace that joined or left, and nothing of one that stayed as it was', () => {
    const before = [row('oven', 'working'), row('menu', 'working')];
    const changes = through(before, [row('menu', 'working'), row('till', 'not_started')]);
    expect(changes.map((change) => [change.before?.name ?? null, change.now?.name ?? null])).toEqual([['oven', null], [null, 'till']]);
    expect(boardAfter(before, changes).map((entry) => entry.name)).toEqual(['menu', 'till']);
  });

  test('keeps a moved `since` for scripts, and does not show it as a change', () => {
    const changes = through([row('oven', 'question')], [row('oven', 'question', { since: '2026-12-24T11:00:00.000Z' })]);
    expect(changes).toHaveLength(1);
    expect(changes.filter(visibleChange)).toEqual([]);
    expect(waitMet({ kind: 'change' }, [], changes, false, null)).toBeNull();
  });
});

describe('waitMet', () => {
  const board = [row('oven', 'question', { phase: 'review', needsYou: true }), row('menu', 'working', { phase: 'review' })];
  test('asks one workspace, or with `all` every one watched', () => {
    expect(waitMet({ kind: 'state', states: ['question', 'failed'] }, board, [], false, null)).toEqual(['oven']);
    expect(waitMet({ kind: 'state', states: ['question', 'failed'] }, board, [], true, null)).toBeNull();
    expect(waitMet({ kind: 'phase', phases: ['review'] }, board, [], true, null)).toEqual(['oven', 'menu']);
    expect(waitMet({ kind: 'needsYou' }, board, [], false, null)).toEqual(['oven']);
  });
  test('does not hold for all when a named workspace has left the board, or when there is none', () => {
    expect(waitMet({ kind: 'phase', phases: ['review'] }, board, [], true, ['oven', 'menu', 'till'])).toBeNull();
    expect(waitMet({ kind: 'phase', phases: ['review'] }, [], [], true, null)).toBeNull();
  });
});

test('a wait takes only the board’s own states and phases, and a script of at most 4,000 characters', () => {
  expect(WaitUntilSchema.safeParse({ kind: 'state', states: ['orange'] }).success).toBe(false);
  expect(WaitUntilSchema.safeParse({ kind: 'phase', phases: ['work'] }).success).toBe(false);
  expect(WaitUntilSchema.safeParse({ kind: 'script', script: 'x'.repeat(4_001) }).success).toBe(false);
  expect(WaitUntilSchema.safeParse({ kind: 'script', script: '() => true' }).success).toBe(true);
});
