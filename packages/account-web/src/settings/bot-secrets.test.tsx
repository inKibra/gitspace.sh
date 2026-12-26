// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BotSecret } from '@gitspace/protocol/rpc-contract';
import { BotSecretsPage, type BotSecretsApi } from './bot-secrets.js';

const deploy: BotSecret = {
  name: 'DEPLOY_TOKEN', description: 'Deploys Crumb', revision: 1, updatedAt: '2026-11-01T00:00:00.000Z', updatedBy: 'theo',
  rule: { accountRoles: [], projectRoles: [], whileHolding: true, delivery: { kind: 'sponsor' }, shellForbidden: false },
};
const api: BotSecretsApi = { list: async () => [deploy], set: async () => deploy, remove: async () => {}, setRule: async () => deploy };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function click(text: string) {
  const button = [...document.body.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === text);
  if (!button) throw new Error(`No ${text} button`);
  await act(async () => button.click());
  await settle();
}

it('says a sponsor-mode secret asks the sponsor in Needs you for each use, on the page and in its rule', async () => {
  await act(async () => root.render(<BotSecretsPage api={api} bot="Release bot" sponsor="Theo Park" />));
  await settle();
  expect(document.body.textContent).toContain('or once Theo Park approves each use with a passkey (each use asks Theo Park in Needs you and waits; an approval covers that one use).');
  expect(document.querySelector('[data-bot-secret-waits="DEPLOY_TOKEN"]')?.textContent).toBe('Each use asks its sponsor in Needs you and waits until they approve it with a passkey; an approval covers that one use of Release bot’s.');
  await click('Edit rule…');
  await settle();
  expect(document.body.textContent).toContain('Each use asks Theo Park in Needs you and waits until they approve it with a passkey; an approval covers that one use.');
  expect(document.body.textContent).not.toContain('doesn’t ask');
});

it('asks before it deletes a secret, says there why it is refused, and takes the row away once it is gone', async () => {
  const remove = vi.fn().mockRejectedValueOnce(new Error('Release bot’s sponsor manages its secrets.')).mockResolvedValue(undefined);
  await act(async () => root.render(<BotSecretsPage api={{ ...api, remove }} bot="Release bot" sponsor="Theo Park" />));
  await settle();
  await click('Delete…');
  expect(remove).not.toHaveBeenCalled();
  await click('Delete');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Release bot’s sponsor manages its secrets.');
  await click('Delete');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.textContent).toContain('Release bot has no secrets of its own yet.');
  expect(remove.mock.calls).toEqual([['DEPLOY_TOKEN'], ['DEPLOY_TOKEN']]);
});
