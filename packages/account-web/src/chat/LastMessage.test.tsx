// @vitest-environment happy-dom
import type { TranscriptItem, TranscriptRow } from '@gitspace/blocks';
import type { CommentsDocument } from '@gitspace/protocol-runtime/comments';
import type { RuntimeSessionResult } from '@gitspace/protocol-runtime/session-controls';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CommentLayerProvider } from '../comments/CommentLayer.js';
import type { TranscriptHistory } from '../useTranscriptHistory.js';
import { LastMessage } from './LastMessage.js';

const TURN = 'pi:c:turn:1024';
const row = (item: TranscriptItem, ordinal: number): TranscriptRow => ({ id: item.id, ordinal, turnId: TURN, turnStatus: 'done', item, truncated: false, contentBytes: 0 });
const rows = [
  row({ id: 'user', type: 'message', role: 'user', text: 'What did you change?' }, 1024),
  row({ id: 'answer', type: 'message', role: 'assistant', text: 'The oven timer now rings twice.\n\n- Rye bakes longer\n- Buns keep their time\n\nThe shop opens at six.' }, 2048),
];
const refused = async (): Promise<never> => { throw new Error('Unexpected request'); };
const history: TranscriptHistory = {
  rows, generation: 'g', navigation: null, loading: false, initialLoading: false, error: null, saved: false, refresh() {}, hasBefore: false, hasAfter: false, total: rows.length,
  loadOlder() {}, loadNewer() {}, jumpToLatest() {}, jumpToRow() {}, jumpToOrdinal() {}, setViewport() {}, content: refused, executionPage: refused,
};
const staged = (n: number, exact: string, note: string): CommentsDocument['staged'][number] => ({
  id: `cm-${String(n).padStart(12, '0')}`, note, stagedAt: '2026-12-31T09:00:00.000Z', deviceId: null,
  anchor: { document: { kind: 'turn', conversationId: 'c', turnId: TURN }, target: { kind: 'text', within: 'message:answer', exact, prefix: '', suffix: '' }, quote: exact },
});

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const request = async (): Promise<RuntimeSessionResult> => { throw new Error('No sent comments here'); };
const draw = (comments: CommentsDocument['staged']) => act(async () => root.render(
  <CommentLayerProvider conversationId="c" document={{ staged: comments, lookupRevision: 0, window: TURN }} rows={rows} request={request}><LastMessage history={history} running={false} /></CommentLayerProvider>));
/** Each comment drawn, with the words it stands under. */
const drawn = () => [...container.querySelectorAll('[data-comment-card]')].map((card) => {
  const box = card.closest('[data-comment-margin="text"]');
  return [box?.parentElement?.tagName === 'LI' ? box.parentElement.firstChild?.textContent : box?.previousElementSibling?.textContent, card.querySelector('p')?.textContent];
});

it('shows each comment in the text of the message, under the paragraph or list item it is on, and takes it away with it', async () => {
  const timer = staged(1, 'rings twice', 'Once is enough'), rye = staged(2, 'Rye bakes longer', 'How much longer?');
  await draw([timer, rye]);
  expect(drawn()).toEqual([['The oven timer now rings twice.', 'Once is enough'], ['Rye bakes longer', 'How much longer?']]);
  // A second one on the same paragraph stands with the first; the words of a comment are never part of what is quoted.
  await draw([timer, rye, staged(3, 'The oven timer now rings twice.', 'For buns too?')]);
  expect(drawn()).toEqual([['The oven timer now rings twice.', 'Once is enough'], ['The oven timer now rings twice.', 'For buns too?'], ['Rye bakes longer', 'How much longer?']]);
  expect(container.querySelector('p[data-comment-marked]')?.textContent).toBe('The oven timer now rings twice.');
  await draw([rye]);
  expect(drawn()).toEqual([['Rye bakes longer', 'How much longer?']]);
  expect(container.querySelectorAll('[data-comment-margin="text"]')).toHaveLength(1);
});
