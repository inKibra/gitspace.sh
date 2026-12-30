// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SlackLink } from '@gitspace/protocol/slack';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { SlackLinks } from './slack-link.js';

const rpc = vi.hoisted(() => ({ app: vi.fn(), links: vi.fn(), preview: vi.fn(), confirm: vi.fn(), remove: vi.fn() }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: { slack: { get: rpc.app, links: { get: rpc.links }, link: { preview: rpc.preview, confirm: rpc.confirm, remove: rpc.remove } } },
  stepUpRpcClient: vi.fn(),
}));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'sam', accountRole: 'member', owner: { principalId: 'maya', name: 'Maya Park' } }) }));

const ok = <T,>(value: T) => ({ status: 'ok', value });
const SAM: SlackLink = { slackUserId: 'U0SAM', slackName: 'sam', teamName: 'Crumb & Co', linkedAt: '2026-11-30T00:00:00.000Z' };
const OFFER = { slackUserId: 'U0SAM', slackName: 'sam', teamName: 'Crumb & Co', expiresAt: '2026-12-01T00:10:00.000Z' };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.app.mockResolvedValue(ok({ app: { installation: { teamName: 'Crumb & Co' } } }));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => entry.textContent?.trim() === text);
async function click(element: HTMLElement | null | undefined) {
  if (!element) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
/** The linked Slack users listed; a card renders its title more than once. */
const linked = () => [...new Set([...document.body.querySelectorAll('[data-slack-link]')].map((entry) => entry.textContent))];
async function render(address = '/settings?page=profile') {
  window.history.replaceState(null, '', address);
  await act(() => root.render(<SlackLinks onSaid={() => {}} />));
  await settle();
}

it('tells a Member of a team without Slack who can set it up, and offers them no button for it', async () => {
  rpc.links.mockResolvedValue(ok({ links: [] }));
  rpc.app.mockResolvedValue(ok({ app: null }));
  await render();
  expect(container.textContent).toContain('Maya Park can set it up.');
  expect(container.querySelector('button')).toBeNull();
});

it('shows what a reply’s link would link and links it only when confirmed', async () => {
  rpc.links.mockResolvedValue(ok({ links: [] }));
  rpc.preview.mockResolvedValue(ok(OFFER));
  rpc.confirm.mockResolvedValue(ok({ links: [SAM] }));
  await render('/settings?page=profile&slack-link=one-time-token');
  expect(rpc.preview).toHaveBeenCalledWith({ token: 'one-time-token' });
  expect(window.location.search).toBe('?page=profile');
  expect(document.body.querySelector('[data-slack-link-consequence]')?.textContent).toBe('Slack user @sam in Crumb & Co will see what you can see in GitSpace.');
  // What is asked for in Slack is made as the person, with their passkey where the change needs one.
  expect(document.body.textContent).toContain('@GitSpace makes the changes that Slack user asks for as you, also when an app posts as them, and asks for your passkey when a change needs one');
  expect(document.body.textContent).not.toContain('changes nothing');
  expect(rpc.confirm).not.toHaveBeenCalled();
  expect(linked()).toEqual([]);
  await click(button('Link'));
  expect(rpc.confirm).toHaveBeenCalledWith({ token: 'one-time-token' });
  expect(linked()).toEqual(['@sam']);
});

it('links nothing when the confirm step is cancelled, and says why a spent link is refused', async () => {
  rpc.links.mockResolvedValue(ok({ links: [] }));
  rpc.preview.mockResolvedValue(ok(OFFER));
  await render('/settings?page=profile&slack-link=one-time-token');
  await click(button('Cancel'));
  expect(rpc.confirm).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-slack-link-consequence]')).toBeNull();

  rpc.preview.mockResolvedValue({ status: 'error', error: rpcErrors.operationFailed({ operation: 'read the Slack link', message: 'This Slack link expired or was already used: mention @GitSpace in Slack again for a new one' }) });
  await act(() => root.unmount());
  root = createRoot(container);
  await render('/settings?page=profile&slack-link=spent-token');
  expect(document.body.querySelector('[data-flow-error]')?.textContent).toContain('expired or was already used');
  expect(document.body.querySelector('[data-slack-link-consequence]')).toBeNull();
});

it('unlinks a Slack user', async () => {
  rpc.links.mockResolvedValue(ok({ links: [SAM] }));
  rpc.remove.mockResolvedValue(ok({ links: [] }));
  await render();
  expect(rpc.preview).not.toHaveBeenCalled();
  expect(linked()).toEqual(['@sam']);
  await click(button('Unlink'));
  expect(rpc.remove).toHaveBeenCalledWith({ slackUserId: 'U0SAM' });
  expect(linked()).toEqual([]);
});
