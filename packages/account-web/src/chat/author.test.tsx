// @vitest-environment happy-dom
import type { MessageAuthor } from '@gitspace/blocks';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { HandleContext, type HandleApi } from '../handle.js';
import { TranscriptItemView } from './TranscriptItemView.js';

const NAMES: Record<string, string> = { maya: 'Maya Stone', theo: 'Theo Reed' };
const handle: HandleApi = {
  principalId: 'maya', viewerName: 'Maya Stone', nameOf: (id) => id === 'maya' ? 'You' : NAMES[id] ?? 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [], release: async () => [],
};
/** What a message by `by` shows of its writer: the avatar's letters and what it is called. */
function shown(by: MessageAuthor | undefined, role: 'user' | 'assistant' = 'user', api: HandleApi | null = handle) {
  const html = renderToStaticMarkup(<HandleContext.Provider value={api}><TranscriptItemView active={false} item={{ id: 'one', type: 'message', role, text: 'Add the prices.', at: '2026-12-28T10:00:00.000Z', ...(by ? { by } : {}) }} /></HandleContext.Provider>);
  const face = new DOMParser().parseFromString(html, 'text/html').querySelector('[data-message-author]');
  return face && [face.textContent, face.getAttribute('aria-label')];
}

it('shows who wrote a message to the agent, and through which app', () => {
  expect(shown({ kind: 'person', principalId: 'theo', via: null })).toEqual(['TR', 'Written by Theo Reed']);
  expect(shown({ kind: 'person', principalId: 'maya', via: null })).toEqual(['MS', 'Written by Maya Stone (you)']);
  expect(shown({ kind: 'person', principalId: 'maya', via: 'Claude' })).toEqual(['MS', 'Written by Maya Stone (you), through Claude']);
  expect(shown({ kind: 'agent' })).toEqual(['', 'Written by Another agent']);
});

it('shows nobody where nobody is known: a message from before writers were kept, a page without the team', () => {
  expect(shown(undefined)).toBeNull();
  expect(shown({ kind: 'person', principalId: 'theo', via: null }, 'user', null)).toBeNull();
});
