// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JOIN_REFUSALS, type JoinAnswer } from '@gitspace/protocol/people-contract';
import type { BrowserDevice } from './device.js';
import { refusalText, TeamDoorPage } from './TeamDoorPage.js';
import type * as Passkeys from './passkeys.js';

const helpers = vi.hoisted(() => ({ passkeysSupported: vi.fn(() => true), preparePasskeySignIn: vi.fn(), createPasskey: vi.fn() }));
vi.mock('./passkeys.js', async (importOriginal) => ({
  ...await importOriginal<typeof Passkeys>(),
  passkeysSupported: helpers.passkeysSupported, preparePasskeySignIn: helpers.preparePasskeySignIn, createPasskey: helpers.createPasskey,
}));

const URL = 'https://github.com/login/oauth/authorize?state=s';
const projects = [
  { projectId: 'p-1', project: 'Riverbend Bakery', role: 'Contributor', allowed: ['phase.plan', 'phase.code'] }, { projectId: 'p-2', project: 'Storefront', role: 'Viewer', allowed: ['chatter.post'] },
];
const MAY: JoinAnswer = { status: 'may', name: 'Mina Sato', login: 'minasato', projects, passkey: { challenge: 'Y2hhbGxlbmdl', rpId: 'crumb.gitspace.sh', user: { id: 'aWQ', name: 'minasato', displayName: 'GitSpace (crumb.gitspace.sh)' } } };
const WAITING: JoinAnswer = { status: 'waiting', name: 'Mina Sato', login: 'minasato', since: Date.now() - 60_000 };
const IN: JoinAnswer = { status: 'in', name: 'Mina Sato', projects };
const refused = (reason: (typeof JOIN_REFUSALS)[number], login: string | null = 'minasato'): JoinAnswer => ({ status: 'refused', reason, login, organization: 'crumbco', owners: ['Maya', 'Theo'] });

let container: HTMLDivElement;
let root: Root;
/** What `state` answers in turn, the last again and again; a null is no answer at all. */
let states: (JoinAnswer | null)[];
let asked: unknown[];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  helpers.passkeysSupported.mockReset().mockReturnValue(true);
  helpers.preparePasskeySignIn.mockReset().mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn: vi.fn() });
  helpers.createPasskey.mockReset().mockResolvedValue({ attestation: { attestationObject: 'made', clientDataJSON: 'here' }, key: {}, transports: ['internal'] });
  states = [];
  asked = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/start')) return Response.json({ status: 'ok', value: { url: URL } });
    if (path.endsWith('/ask')) { asked.push(JSON.parse(String(init?.body))); return Response.json({ status: 'ok', value: WAITING }); }
    const next = states.length > 1 ? states.shift() : states[0];
    if (!next) throw new TypeError('Failed to fetch');
    return Response.json({ status: 'ok', value: next });
  }));
  vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const title = () => container.querySelector('h1')?.textContent;
const button = (text: string) => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === text);
async function click(text: string): Promise<void> {
  const target = button(text);
  if (!target) throw new Error(`No button “${text}” in: ${container.textContent}`);
  await act(async () => target.click());
}
async function render(going: boolean, handlers: { onSignedIn?: (device: BrowserDevice) => void; onOther?: () => void } = {}): Promise<void> {
  await act(async () => root.render(<TeamDoorPage key={String(going)} team="Crumb & Co" going={going} onSignedIn={handlers.onSignedIn ?? vi.fn()} onOther={handlers.onOther ?? vi.fn()} />));
  await act(async () => undefined);
}

it('offers GitHub, an invitation and signing in', async () => {
  const onOther = vi.fn();
  await render(false, { onOther });
  expect(title()).toBe('Join Crumb & Co');
  await click('I have an invitation');
  expect(title()).toBe('Open your invitation');
  await click('Back');
  await click('Sign in');
  expect(onOther).toHaveBeenCalledOnce();
  await click('Continue with GitHub');
  await vi.waitFor(() => expect(window.location.assign).toHaveBeenCalledWith(URL));
});

it('lets nobody start in a browser that can’t make the passkey they need', async () => {
  helpers.passkeysSupported.mockReturnValue(false);
  await render(false);
  expect(button('Continue with GitHub')).toBeUndefined();
  expect(container.textContent).toContain('this browser can’t make');
});

it('says what they would get, asks with their passkey, waits, and goes on by itself once they are in', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const device: BrowserDevice = { deviceId: 'device-passkey', label: 'Browser', publicKey: '', keyPair: await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']).then((pair) => { if (!('privateKey' in pair)) throw new Error('no pair'); return pair; }), enrolledAt: 0, userId: 'u', enrollUrl: URL, canDelegate: true };
  helpers.preparePasskeySignIn.mockResolvedValue({ expiresAt: Date.now() + 120_000, signIn: vi.fn(async () => device) });
  const onSignedIn = vi.fn();
  states = [MAY];
  await render(true, { onSignedIn });
  expect(title()).toBe('You can join Crumb & Co');
  expect(container.textContent).toContain('Riverbend BakeryYou can plan and build, but not ship.');
  expect(container.textContent).toContain('GitHub says you are minasato.');
  // A ceremony they closed asks for nothing.
  helpers.createPasskey.mockRejectedValueOnce(new Error('Closed'));
  await click('Create passkey');
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(asked).toEqual([]);
  await click('Create passkey');
  expect(helpers.createPasskey).toHaveBeenLastCalledWith(expect.objectContaining({ challenge: 'Y2hhbGxlbmdl', rpId: 'crumb.gitspace.sh', excludeCredentials: [] }));
  expect(asked).toEqual([{ attestation: { attestationObject: 'made', clientDataJSON: 'here' }, transports: ['internal'] }]);
  expect(title()).toBe('You’re almost in');
  expect(container.textContent).toContain('You’re in as soon as an Owner or Admin of the team has GitSpace open.');
  // An answer that does not come keeps the page as it is.
  states = [null, WAITING, IN];
  for (let round = 0; round < 2; round += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(title()).toBe('You’re almost in');
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(title()).toBe('You’re in');
  await vi.waitFor(() => expect(button('Open GitSpace')?.disabled).toBe(false));
  await click('Open GitSpace');
  expect(onSignedIn).toHaveBeenCalledWith(device);
});

it('waits on when they come back to it, and says why when it ends otherwise', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  states = [WAITING, refused('none')];
  await render(true);
  expect(title()).toBe('You’re almost in');
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(title()).toBe('You’re not in an organization that can join');
});

it('asks again when GitHub did not answer, and names whom to ask once refused', async () => {
  states = [refused('unreachable'), refused('no-project')];
  await render(true);
  expect(title()).toBe('GitHub didn’t answer');
  await click('Try again');
  await vi.waitFor(() => expect(title()).toBe('No project is open to you yet'));
  expect(container.textContent).toContain('You’re in @crumbco');
  expect(container.textContent).toContain('Ask Maya or Theo');
  await click('Use another GitHub account');
  await vi.waitFor(() => expect(window.location.assign).toHaveBeenCalledOnce());
});

it('sends somebody on the team to their passkey, and whoever took too long to the start', async () => {
  states = [refused('member')];
  await render(true);
  expect(title()).toBe('You’re on the team already');
  expect(button('Sign in with a passkey')).toBeDefined();
  expect(button('I have an invitation')).toBeUndefined();
  states = [refused('expired')];
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(true);
  expect(title()).toBe('That took too long');
  expect(button('Continue with GitHub')).toBeDefined();
});

it('says each refusal in its own words', () => {
  const titles = JOIN_REFUSALS.map((reason) => { const answer = refused(reason); if (answer.status !== 'refused') throw new Error('refused'); return refusalText(answer).title; });
  expect(new Set(titles).size).toBe(JOIN_REFUSALS.length);
});
