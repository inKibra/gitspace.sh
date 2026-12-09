// @vitest-environment happy-dom
import type { RuntimeAccountBrowserRelayStatus } from '@gitspace/protocol-runtime';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowsersPage, type BrowsersPageProps } from './BrowsersPage.js';

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NOW = Date.parse('2026-11-30T12:00:00Z');
const FINGERPRINT = 'a'.repeat(64);
type Pairing = RuntimeAccountBrowserRelayStatus['pairings'][number];
// The viewer's own Chromes by default.
const base = { generation: 1, note: '', extension: { version: '6.2.0', protocol: 6, updateRequired: false }, chromeVersion: 131, platform: 'macOS', seenAt: null, pairedAt: null, agentsUsing: 0, owner: { principalId: 'brad', name: 'Brad' }, yours: true, canManage: true, canUnpair: true } as const;
const studio: Pairing = { ...base, pairingId: '11111111-1111-4111-8111-111111111111', name: 'Studio Chrome', connected: true, seenAt: '2026-11-30T11:50:00Z', agentsUsing: 2, state: 'confirmed', pairedKeyFingerprint: FINGERPRINT, expiresAt: null };
const laptop: Pairing = { ...base, pairingId: '22222222-2222-4222-8222-222222222222', name: 'Travel laptop', connected: false, platform: 'Windows', seenAt: '2026-11-30T09:00:00Z', extension: { version: '4.0.0', protocol: 4, updateRequired: true }, state: 'confirmed', pairedKeyFingerprint: FINGERPRINT, expiresAt: null };
const kiosk: Pairing = { ...base, pairingId: '33333333-3333-4333-8333-333333333333', name: 'Front desk', connected: false, extension: null, chromeVersion: null, platform: null, state: 'pending-confirmation', pairedKeyFingerprint: FINGERPRINT, expiresAt: null };

it('lists each paired Chrome with its connection, the agents using it and its extension, and sends Configure to Settings', async () => {
  const onConfigure = vi.fn<BrowsersPageProps['onConfigure']>();
  await act(() => root.render(<BrowsersPage status={{ pairings: [studio, laptop, kiosk], cloudWorkspaces: 3, teamManager: false }} error={null} now={NOW} onConfigure={onConfigure} />));
  const card = (id: string) => container.querySelector<HTMLElement>(`[data-browser="${id}"]`)!;
  expect(container.textContent).toContain('1 of 2 Chromes connected · 2 agents using them · 3 workspaces have the cloud browser open');
  expect(card(studio.pairingId).textContent).toContain('Connected');
  expect(card(studio.pairingId).textContent).toContain('2 agents use it now');
  expect(card(studio.pairingId).textContent).toContain('macOS · Chrome 131');
  expect(card(studio.pairingId).textContent).toContain('Extension 6.2.0');
  expect(card(studio.pairingId).textContent).not.toContain('Last heard');
  expect(card(laptop.pairingId).textContent).toContain('Offline');
  expect(card(laptop.pairingId).textContent).toContain('No agent uses it now');
  expect(card(laptop.pairingId).textContent).toContain('Last heard 3h ago');
  expect(card(laptop.pairingId).querySelector('[role="alert"]')?.textContent).toBe('Its extension 4.0.0 is too old for this release: update it in Chrome');
  expect(card(kiosk.pairingId).textContent).toContain('Confirm its fingerprint');
  expect(card(kiosk.pairingId).textContent).not.toContain('agent');

  await act(() => card(kiosk.pairingId).querySelector<HTMLButtonElement>('button[aria-label="Confirm Front desk"]')!.click());
  await act(() => card(studio.pairingId).querySelector<HTMLButtonElement>('button[aria-label="Configure Studio Chrome"]')!.click());
  await act(() => Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Browsers settings')!.click());
  expect(onConfigure).toHaveBeenCalledTimes(3);
});

it('with no Chrome paired, says how to pair one and still counts the cloud browsers', async () => {
  const onConfigure = vi.fn<BrowsersPageProps['onConfigure']>();
  await act(() => root.render(<BrowsersPage status={{ pairings: [], cloudWorkspaces: 1, teamManager: false }} error={null} now={NOW} onConfigure={onConfigure} />));
  expect(container.textContent).toContain('0 of 0 Chromes connected · 0 agents using them · 1 workspace has the cloud browser open');
  expect(container.textContent).toContain('No Chrome of yours');
  expect(container.querySelector('[data-browser]')).toBeNull();
});

it('shows why the paired Chromes could not be read in place of the loading line', async () => {
  await act(() => root.render(<BrowsersPage status={undefined} error="Read your paired Chromes: relay unavailable" now={NOW} onConfigure={() => undefined} />));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Read your paired Chromes: relay unavailable');
  expect(container.textContent).not.toContain('Loading paired Chromes');
});

const office: Pairing = { ...studio, pairingId: '44444444-4444-4444-8444-444444444444', name: 'Office Chrome', owner: null, yours: false, canManage: false, canUnpair: false };
const anas: Pairing = { ...studio, pairingId: '55555555-5555-4555-8555-555555555555', name: 'Ana Chrome', owner: { principalId: 'ana', name: 'Ana' }, yours: false, canManage: false, canUnpair: true };
/** Each listed Chrome's card text by its pairing id. */
function cards(): Record<string, string> {
  return Object.fromEntries([...container.querySelectorAll<HTMLElement>('[data-browser]')].map(card => [card.dataset.browser ?? '', card.textContent ?? '']));
}
async function chooseScope(label: 'Team' | 'Yours') {
  const tab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(candidate => candidate.textContent?.includes(label));
  if (!tab) throw new Error(`Missing tab ${label}`);
  await act(async () => tab.click());
}

it('starts a Member on their own Chromes, badged Yours, and lists the team’s under Team', async () => {
  await act(() => root.render(<BrowsersPage status={{ pairings: [studio, office], cloudWorkspaces: 0, teamManager: false }} error={null} now={NOW} onConfigure={() => undefined} />));
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('Yours');
  expect(Object.keys(cards())).toEqual([studio.pairingId]);
  expect(cards()[studio.pairingId]).toContain('Yours');
  await chooseScope('Team');
  expect(Object.keys(cards())).toEqual([office.pairingId]);
  expect(cards()[office.pairingId]).toContain('Team');
});

it('starts an Owner on the team’s Chromes and other people’s, badged by whose they are, and lists their own under Yours', async () => {
  await act(() => root.render(<BrowsersPage status={{ pairings: [studio, office, anas], cloudWorkspaces: 0, teamManager: true }} error={null} now={NOW} onConfigure={() => undefined} />));
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('Team');
  expect(Object.keys(cards())).toEqual([office.pairingId, anas.pairingId]);
  expect(cards()[office.pairingId]).toContain('Team');
  expect(cards()[anas.pairingId]).toContain('Ana’s');
  await chooseScope('Yours');
  expect(Object.keys(cards())).toEqual([studio.pairingId]);
  expect(cards()[studio.pairingId]).toContain('Yours');
});

it('lists another person’s Chrome with their name under an Admin’s Team tab, and never under a Member’s', async () => {
  // An Admin manages the team's browsers (`teamManager`); a Member doesn't.
  await act(() => root.render(<BrowsersPage status={{ pairings: [office, anas], cloudWorkspaces: 0, teamManager: true }} error={null} now={NOW} onConfigure={() => undefined} />));
  await chooseScope('Team');
  expect(Object.keys(cards())).toEqual([office.pairingId, anas.pairingId]);
  expect(cards()[anas.pairingId]).toContain('Ana’s');
  await act(() => root.render(<BrowsersPage status={{ pairings: [office, anas], cloudWorkspaces: 0, teamManager: false }} error={null} now={NOW} onConfigure={() => undefined} />));
  await chooseScope('Team');
  expect(Object.keys(cards())).toEqual([office.pairingId]);
  await chooseScope('Yours');
  expect(Object.keys(cards())).toEqual([]);
});
