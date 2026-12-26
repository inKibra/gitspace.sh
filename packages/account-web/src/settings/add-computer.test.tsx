// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeMachinePairingToken } from '@gitspace/protocol';
import { AddComputer } from './add-computer.js';

const userId = `u-${'1'.repeat(32)}`;
const pairingId = '00000000-0000-4000-8000-000000000001';
const expiresAt = Date.now() + 600_000;
const pairing = vi.hoisted(() => {
  const asked: { action: string; body: { owner?: string } }[] = [];
  const state: { asked: typeof asked; answered: boolean } = { asked, answered: false };
  return state;
});
vi.mock('../device.js', () => ({
  DeviceRejectedError: class extends Error {},
  loadDevice: async () => ({ userId, deviceId: 'browser', canDelegate: true }),
  createDeviceSignedFetch: () => async (input: URL, init: { body: string }) => {
    const action = input.pathname.split('/').at(-1) ?? '';
    pairing.asked.push({ action, body: JSON.parse(init.body) });
    const machine = { machineId: 'studio', label: 'Studio Mac', signingPublicKey: '51C7E09A3B6DF284', exchangePublicKey: 'x' };
    const value = action === 'create' ? { pairingId, token: 'a'.repeat(43), expiresAt }
      : { pairingId, state: pairing.answered ? 'claimed' : 'created', expiresAt, machine: pairing.answered ? machine : null, grant: null, issuerChain: [] };
    return Response.json({ status: 'ok', value });
  },
}));

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  pairing.asked.length = 0;
  pairing.answered = false;
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
const button = (name: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.trim() === name);
async function click(name: string) {
  const target = button(name);
  if (!target) throw new Error(`No button ${name}`);
  await act(async () => { target.click(); const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const render = (teamAllowed: boolean, onClose = () => {}) => act(() => root.render(<AddComputer machines={[]} teamAllowed={teamAllowed} mine={false} onAdded={() => {}} onClose={onClose} />));

it('shows one command that installs from this team’s address and pairs with the token made for it', async () => {
  await render(true);
  await click('Next');
  expect(pairing.asked[0]).toMatchObject({ action: 'create', body: { owner: 'team' } });
  const commands = [...document.body.querySelectorAll('mark')].map((mark) => mark.textContent ?? '');
  expect(commands).toHaveLength(1);
  const match = /^curl -fsSL (\S+)\/install \| sh -s -- --pair (gsp_\S+)$/u.exec(commands[0] ?? '');
  expect(match?.[1]).toBe(window.location.origin);
  expect(decodeMachinePairingToken(match?.[2] ?? '')).toEqual({ version: 1, userId, pairingId, token: 'a'.repeat(43), apiUrl: `${window.location.origin}/`, expiresAt });
  // Nothing to approve until a computer answers.
  expect(button('Approve this computer')?.disabled).toBe(true);
});

it('lets a Member add only a computer of their own', async () => {
  await render(false);
  expect(document.body.querySelector('[data-choice="team"]')).toBeNull();
  await click('Next');
  expect(pairing.asked[0]).toMatchObject({ action: 'create', body: { owner: 'mine' } });
});

it('shows the key to compare once the computer answers, and cancels the pairing when it is left', async () => {
  pairing.answered = true;
  const closed = vi.fn();
  await render(true, closed);
  await click('Next');
  expect(document.body.textContent).toContain('Studio Mac answered.');
  expect(document.body.textContent).toContain('51C7E09A3B6DF284');
  await click('Cancel');
  expect(pairing.asked.at(-1)?.action).toBe('cancel');
  expect(closed).toHaveBeenCalled();
});
