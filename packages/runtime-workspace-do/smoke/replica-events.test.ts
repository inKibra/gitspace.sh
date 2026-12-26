import { expect, test } from 'bun:test';
import { RuntimeSnapshotSchema, type RuntimeWatchEvent } from '@gitspace/protocol-runtime';
import { boundSnapshotMessages, replicaEvents } from '../src/replica-store.js';

const snapshot = (cursor: number) => RuntimeSnapshotSchema.parse({ version: 1, projectId: 'project', workspaceId: 'workspace', cursor, conversations: [], tasks: [], attachments: [], questions: [], documents: {} });
const delta = (cursor: number): RuntimeWatchEvent => ({ type: 'delta', baseCursor: cursor - 1, cursor, ops: [['s', ['documents', 'n'], cursor]] });
/** Retained deltas read like the replica: only cursors newer than the reader's. */
function retained(cursors: number[]) {
  return (after: number) => cursors.filter(cursor => cursor > after).map(cursor => ({ event: JSON.stringify(delta(cursor)) }));
}

test('a reader receives only the deltas newer than its cursor, in order', () => {
  expect(replicaEvents(snapshot(7), 5, retained([3, 4, 5, 6, 7]))).toEqual([delta(6), delta(7)]);
  expect(replicaEvents(snapshot(7), 7, retained([3, 4, 5, 6, 7]))).toEqual([]);
  expect(replicaEvents(snapshot(7), null, retained([3, 4, 5, 6, 7]))).toEqual([{ type: 'snapshot', snapshot: snapshot(7) }]);
});

test('a gap, an expired cursor, an oversized backlog or a cursor ahead resets to the current snapshot', () => {
  const current = snapshot(7);
  expect(replicaEvents(current, 4, retained([3, 4, 6, 7]))).toEqual([{ type: 'reset', reason: 'cursor-expired', snapshot: current }]);
  expect(replicaEvents(current, 1, retained([3, 4, 5, 6, 7]))).toEqual([{ type: 'reset', reason: 'cursor-expired', snapshot: current }]);
  expect(replicaEvents(current, 5, () => null)).toEqual([{ type: 'reset', reason: 'cursor-expired', snapshot: current }]);
  expect(replicaEvents(current, 9, retained([7]))).toEqual([{ type: 'reset', reason: 'cursor-ahead', snapshot: current }]);
});

test('a reader further behind than one bounded read resets instead of receiving a partial chain', () => {
  const cursors = Array.from({ length: 300 }, (_, index) => index + 1);
  expect(replicaEvents(snapshot(300), 44, retained(cursors))).toHaveLength(256);
  expect(replicaEvents(snapshot(300), 43, retained(cursors))).toEqual([{ type: 'reset', reason: 'cursor-expired', snapshot: snapshot(300) }]);
});

test('boundSnapshotMessages caps oversized user events and respects the per-conversation budget newest-first', () => {
  const make = (id: string, text: string) => ({ id, role: 'user' as const, content: [{ type: 'text' as const, text }], createdAt: '2026-12-13T00:00:00.000Z' });
  const huge = 'x'.repeat(20_000);
  const bounded = boundSnapshotMessages([make('1', 'a'.repeat(5_000)), make('2', huge), make('3', 'latest')], 1_000, 1_500);
  expect(bounded.map(message => message.id)).toEqual(['2', '3']);
  const [cut, latest] = bounded.map(message => message.content.map(part => part.type === 'text' ? part.text : part.type).join(''));
  expect(cut).toHaveLength(1_001);
  expect(cut?.endsWith('…')).toBe(true);
  expect(latest).toBe('latest');
});
