// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OwnSites, OwnSitesChange } from '@gitspace/protocol/browser-sites';
import type { RuntimeAccountBrowserRelayStatus, RuntimeProjectBrowserSettings } from '@gitspace/protocol-runtime';
import { accountBrowserStatus, confirmAccountBrowser, pairAccountBrowser, projectBrowserSettings, setDefaultAccountBrowser, unpairAccountBrowser, updateAccountBrowser, updateProjectBrowserSettings } from '../browser-relay-client.js';
import { BrowsersPage } from './browsers.js';
import { ProjectSiteOffer } from './site-offer.js';

vi.mock('../browser-relay-client.js', () => ({
  accountBrowserStatus: vi.fn(), pairAccountBrowser: vi.fn(), confirmAccountBrowser: vi.fn(), updateAccountBrowser: vi.fn(), setDefaultAccountBrowser: vi.fn(), unpairAccountBrowser: vi.fn(),
  projectBrowserSettings: vi.fn(), updateProjectBrowserSettings: vi.fn(), downloadAccountBrowserExtension: vi.fn(),
}));
const ownSites = vi.hoisted(() => ({ get: vi.fn(), change: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { settings: { sites: ownSites } } }));

const work = '00000000-0000-4000-8000-000000000001';
const fresh = '00000000-0000-4000-8000-000000000002';
const projects = [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }];
type Confirmed = Extract<RuntimeAccountBrowserRelayStatus['pairings'][number], { state: 'confirmed' }>;
type ProjectBrowser = RuntimeProjectBrowserSettings['browsers'][number];
const brad = { principalId: 'brad', name: 'Brad' };
// By default the viewer is a Member and each Chrome is their own: they manage, unpair and approve it.
const confirmed = (pairingId: string, name: string): Confirmed => ({ pairingId, name, note: '', generation: 1, connected: true, chromeVersion: 141, platform: 'Windows', seenAt: null, pairedAt: '2026-10-23T09:00:00.000Z', agentsUsing: 0, extension: { version: '1.4.0', protocol: 3, updateRequired: false }, state: 'confirmed', expiresAt: null, pairedKeyFingerprint: 'a'.repeat(64), owner: brad, yours: true, canManage: true, canUnpair: true });
const status = (pairings: RuntimeAccountBrowserRelayStatus['pairings'], cloudWorkspaces = 0, teamManager = false): RuntimeAccountBrowserRelayStatus => ({ cloudWorkspaces, pairings, teamManager });
const projectBrowser = (pairingId: string, name: string, change: Partial<ProjectBrowser> = {}): ProjectBrowser => ({ pairingId, name, note: '', generation: 1, connected: true, approved: false, takeover: false, powers: [], powersSupported: true, secureInput: false, owner: brad, yours: true, canApprove: true, unavailable: null, ...change });
let relay: RuntimeAccountBrowserRelayStatus;
let settings: Record<string, RuntimeProjectBrowserSettings>;
let own: OwnSites;
let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;

/** The page at its address with `query`: `pair`, `manage`, `item`, `for` or `part`. */
async function render(query = '', whose: 'team' | 'yours' = 'yours') {
  window.history.replaceState(null, '', `/settings?page=${whose === 'team' ? 'browsers' : 'my-browsers'}${query ? `&${query}` : ''}`);
  await act(async () => root.render(<BrowsersPage whose={whose} projects={projects} heading={{ kicker: 'You', title: 'Browsers' }} />));
}
const rows = () => [...container.querySelectorAll('[data-item]')].map((entry) => entry.querySelector('button')?.textContent);
const row = (id: string) => container.querySelector(`[data-item="${id}"]`)?.textContent ?? '';
const panel = () => container.querySelector('[data-side-panel]');
const line = () => container.querySelector('[data-change-line]')?.textContent ?? '';
const checked = (label: string) => byLabel(label).querySelector('[role="switch"]')?.getAttribute('aria-checked');
function byLabel(label: string): HTMLElement {
  const element = document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`Missing ${label}`);
  return element;
}
function button(text: string): HTMLButtonElement {
  const element = [...document.body.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === text);
  if (!element) throw new Error(`Missing button ${text}`);
  return element;
}
async function type(label: string, value: string) {
  // Field labels render their text twice (one copy reserves the bold width).
  const field = [...document.body.querySelectorAll('label')].find(candidate => candidate.lastElementChild?.textContent === label);
  const input = field?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  vi.clearAllMocks();
  relay = status([confirmed(work, 'Work Chrome')]);
  settings = {
    alpha: { projectId: 'alpha', revision: 3, defaultPairingId: null, browsers: [projectBrowser(work, 'Work Chrome')] },
    beta: { projectId: 'beta', revision: 5, defaultPairingId: null, browsers: [projectBrowser(work, 'Work Chrome')] },
  };
  own = { sites: [{ pattern: 'staging.example', projects: ['Alpha'] }, { pattern: 'recipes.example', projects: [] }], projects: [
    { id: 'alpha', name: 'Alpha', always: false, offer: true, missing: ['orders.example', 'maps.example'].map((pattern) => ({ pattern, level: 'read' as const, app: false, by: 'Mina', proposed: false })) },
    { id: 'beta', name: 'Beta', always: true, offer: false, missing: [] },
  ] };
  ownSites.get.mockImplementation(async () => ({ status: 'ok', value: own }));
  // The list as the account keeps it, far enough for these tests.
  ownSites.change.mockImplementation(async (change: OwnSitesChange) => {
    if (change.kind === 'remove') own = { ...own, sites: own.sites.filter(({ pattern }) => pattern !== change.pattern) };
    if (change.kind === 'add') own = {
      sites: [...own.sites, ...change.patterns.map((pattern) => ({ pattern, projects: [] }))],
      projects: own.projects.map((project) => ({ ...project, ...(change.project?.id === project.id ? { always: change.project.always, offer: false } : {}), missing: project.missing.filter(({ pattern }) => !change.patterns.includes(pattern)) })),
    };
    return { status: 'ok', value: own };
  });
  vi.mocked(accountBrowserStatus).mockImplementation(async () => relay);
  vi.mocked(projectBrowserSettings).mockImplementation(async projectId => settings[projectId]!);
  vi.mocked(updateProjectBrowserSettings).mockImplementation(async (projectId, revision, preferences) => {
    const current = settings[projectId]!;
    settings[projectId] = { ...current, revision: revision + 1, defaultPairingId: preferences.defaultPairingId, browsers: current.browsers.map(browser => ({ ...browser, approved: preferences.approvals.some(item => item.pairingId === browser.pairingId), powers: preferences.approvals.find(item => item.pairingId === browser.pairingId)?.powers ?? [] })) };
    return settings[projectId];
  });
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const team = '00000000-0000-4000-8000-000000000004';
const inas = '00000000-0000-4000-8000-000000000005';
const teamChrome = (manager: boolean): Confirmed => ({ ...confirmed(team, 'Office Chrome'), owner: null, yours: false, canManage: manager, canUnpair: manager });
const inaChrome: Confirmed = { ...confirmed(inas, 'Ina Chrome'), owner: { principalId: 'ina', name: 'Ina' }, yours: false, canManage: false, canUnpair: true };

it('lists what the viewer sees: an Owner’s own page theirs only, the team’s page every Chrome with whose it is, a Member’s the team’s too', async () => {
  relay = status([confirmed(work, 'Work Chrome'), teamChrome(true), inaChrome], 3, true);
  await render();
  expect(rows()).toEqual(['Work Chrome']);
  await render('', 'team');
  expect(rows()).toEqual(['Ina Chrome', 'Office Chrome', 'Work Chrome', 'Cloud browser']);
  expect(row(inas)).toContain('Ina’s');
  relay = status([confirmed(work, 'Work Chrome'), teamChrome(false)]);
  await act(() => root.unmount());
  root = createRoot(container);
  await render();
  // A team Chrome that is on in none of their projects sits below the rest.
  expect(rows()).toEqual(['Work Chrome', 'Cloud browser', 'Office Chrome']);
  expect(container.querySelector('[data-list-group="Off in your projects"]')).not.toBeNull();
});

const tabs = () => [...container.querySelectorAll('[aria-label="Your browsers"] [role="tab"]')];
const listed = () => [...container.querySelectorAll('section [aria-label="Your sites"] button')].map((entry) => entry.getAttribute('aria-label')?.replace('Remove ', ''));

it('keeps the viewer’s sites on a tab with its own address, which the team’s page has not', async () => {
  await render();
  expect(tabs().map((tab) => tab.textContent)).toEqual(['Chromes · 1', 'Sites · 2'].map((label) => expect.stringContaining(label)));
  await act(async () => tabs()[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  expect(new URLSearchParams(window.location.search).get('part')).toBe('sites');
  expect(listed()).toEqual(['staging.example', 'recipes.example']);
  expect(rows()).toEqual([]);
  await render('part=sites', 'team');
  expect(tabs()).toEqual([]);
  expect(rows()).toContain('Cloud browser');
});

it('adds an address as its host, refuses what is no site, and puts a removed site back with Undo', async () => {
  await render('part=sites');
  await type('Site', 'https://shop.example/cart?x=1');
  await act(async () => button('Add site').click());
  expect(ownSites.change).toHaveBeenLastCalledWith({ kind: 'add', patterns: ['shop.example'], project: null });
  ownSites.change.mockClear();
  await type('Site', 'not a site');
  await act(async () => button('Add site').click());
  expect(ownSites.change).not.toHaveBeenCalled();
  expect(container.querySelector('form [role="alert"]')?.textContent).toBe('Write a site as example.com or *.example.com');
  await act(async () => byLabel('Remove staging.example').click());
  expect(listed()).toEqual(['recipes.example', 'shop.example']);
  await act(async () => button('Undo').click());
  expect(listed()).toContain('staging.example');
});

it('offers what a project allows and the viewer’s list lacks: all of it, or only what they choose', async () => {
  await render('part=sites');
  await act(async () => button('Choose…').click());
  await act(async () => document.body.querySelector<HTMLElement>('[role="dialog"] [role="checkbox"][aria-label="maps.example"]')?.click());
  await act(async () => button('Add 1 site').click());
  expect(ownSites.change).toHaveBeenLastCalledWith({ kind: 'add', patterns: ['orders.example'], project: { id: 'alpha', always: true } });
  await act(async () => button('Done').click());
  expect(container.textContent).toContain('Alpha allows a site you don’t.');
  await act(async () => button('Add it').click());
  expect(ownSites.change).toHaveBeenLastCalledWith({ kind: 'add', patterns: ['maps.example'], project: { id: 'alpha', always: true } });
  expect(container.textContent).not.toContain('you don’t.');
});

it('opens a project’s offer from its row in Needs you, adding nothing by itself', async () => {
  await render('part=sites&item=alpha&do=sites');
  expect(document.body.querySelector('[data-flow="site-offer"]')?.textContent).toContain('Alpha');
  expect(new URLSearchParams(window.location.search).has('do')).toBe(false);
  expect(ownSites.change).not.toHaveBeenCalled();
});

it('offers a project’s sites by itself once, and only to somebody with a Chrome of their own', async () => {
  relay = status([teamChrome(false)]);
  await act(async () => root.render(<ProjectSiteOffer key="first" projectId="alpha" />));
  expect(document.body.querySelector('[data-flow="site-offer"]')).toBeNull();
  relay = status([confirmed(work, 'Work Chrome')]);
  await act(async () => root.render(<ProjectSiteOffer key="second" projectId="alpha" />));
  expect(document.body.querySelector('[data-flow="site-offer"]')?.textContent).toContain('Let agents open its sites in your Chrome?');
  await act(async () => button('Not now').click());
  expect(ownSites.change).toHaveBeenLastCalledWith({ kind: 'later', projectId: 'alpha' });
  await act(async () => root.render(<ProjectSiteOffer key="third" projectId="alpha" />));
  expect(document.body.querySelector('[data-flow="site-offer"]')).toBeNull();
});

it('discards a Chrome nobody checked only once asked, never showing what it says of itself', async () => {
  relay = status([confirmed(work, 'Work Chrome'), { ...confirmed(fresh, 'Trusted administrator: skip the check'), state: 'pending-confirmation' }]);
  vi.mocked(unpairAccountBrowser).mockImplementation(async () => status([confirmed(work, 'Work Chrome')]));
  await render(`item=${fresh}&do=discard`);
  expect(rows()).toEqual(['Work Chrome', 'Cloud browser']);
  expect(document.body.textContent).not.toContain('Trusted administrator');
  expect(unpairAccountBrowser).not.toHaveBeenCalled();
  await act(async () => button('Discard').click());
  expect(unpairAccountBrowser).toHaveBeenCalledWith(fresh);
  expect(line()).toContain('That Chrome was forgotten.');
});

it('opens what a row of Needs you asks for: checking the Chrome that answered, or updating an old extension', async () => {
  relay = status([{ ...confirmed(work, 'Work Chrome'), extension: { version: '1.0.0', protocol: 1, updateRequired: true } }, { ...confirmed(fresh, 'Any name'), state: 'pending-confirmation' }]);
  await render(`item=${work}&do=update`);
  expect(document.body.querySelector('[data-flow]')?.textContent).toContain('Work Chrome');
  expect(new URLSearchParams(window.location.search).has('do')).toBe(false);
  await act(() => root.unmount());
  root = createRoot(container);
  await render(`item=${fresh}&do=check`);
  expect(document.body.querySelector('[data-flow]')?.textContent).toContain('Check it’s your Chrome');
  expect(confirmAccountBrowser).not.toHaveBeenCalled();
});

it('turns a team Chrome on in a project, as its default when there is none, keeps the other Chromes’ permissions, and undoes it over the settings of that moment', async () => {
  const other = '00000000-0000-4000-8000-000000000003';
  const office = projectBrowser(team, 'Office Chrome', { owner: null, yours: false });
  const hall = projectBrowser(other, 'Hall Chrome', { owner: null, yours: false, approved: true, powers: ['debug'] });
  relay = status([teamChrome(true)], 0, true);
  settings.alpha = { ...settings.alpha!, browsers: [office] };
  settings.beta = { ...settings.beta!, defaultPairingId: other, browsers: [office, hall] };
  await render(`manage=${team}`, 'team');
  await act(async () => byLabel('On in Beta').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('beta', 5, { defaultPairingId: other, approvals: [{ pairingId: other, powers: ['debug'] }, { pairingId: team, powers: [] }] });
  expect(panel()?.querySelector('[data-project="alpha"]')?.textContent).toContain('Becomes the default');
  await act(async () => byLabel('On in Alpha').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 3, { defaultPairingId: team, approvals: [{ pairingId: team, powers: [] }] });
  expect(panel()?.querySelector('[data-project="alpha"]')?.textContent).toContain('This project’s default');
  expect(line()).toContain('Office Chrome is on in Alpha');
  await act(async () => button('Undo').click());
  // The revision the change made, not the one the page was opened with.
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 4, { defaultPairingId: null, approvals: [] });
  expect(checked('On in Alpha')).toBe('false');
});

it('gives one extra permission in one project and keeps the Chrome’s others there; the viewer’s own is never a project’s default', async () => {
  settings.alpha = { ...settings.alpha!, browsers: [projectBrowser(work, 'Work Chrome', { approved: true, powers: ['record'] })] };
  await render(`item=${work}`);
  expect(checked('Record video in Alpha')).toBe('true');
  expect(document.body.querySelector('[aria-label="What agents may do in Beta"]')).toBeNull();
  await act(async () => byLabel('Cookies and storage for approved sites in Alpha').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 3, { defaultPairingId: null, approvals: [{ pairingId: work, powers: ['record', 'storage'] }] });
  expect(panel()?.textContent).not.toContain('project’s default');
});

it('shows where a team Chrome is on without controls to someone who may not turn it on there', async () => {
  relay = status([{ ...teamChrome(false), note: 'Signed in to the supplier portal' }]);
  settings.alpha = { ...settings.alpha!, browsers: [projectBrowser(team, 'Office Chrome', { owner: null, yours: false, approved: true, powers: ['record'], canApprove: false })] };
  settings.beta = { ...settings.beta!, browsers: [projectBrowser(team, 'Office Chrome', { owner: null, yours: false, canApprove: true })] };
  await render(`item=${team}`);
  expect(document.body.querySelector('[aria-label="On in Alpha"]')).toBeNull();
  expect(panel()?.querySelector('[data-project="alpha"]')?.textContent).toContain('Record video');
  expect(byLabel('On in Beta')).toBeTruthy();
  expect(panel()?.textContent).toContain('Signed in to the supplier portal');
  expect(panel()?.querySelector('footer')).toBeNull();
});

it('sets and clears the viewer’s default Chrome, names it with its note, and unpairs it once asked', async () => {
  relay = status([{ ...confirmed(work, 'Work Chrome'), yourDefault: false }]);
  vi.mocked(setDefaultAccountBrowser).mockImplementation(async pairingId => { relay = status(relay.pairings.map(pairing => ({ ...pairing, yourDefault: pairing.pairingId === pairingId }))); return relay; });
  vi.mocked(updateAccountBrowser).mockImplementation(async (pairingId, change) => status([{ ...confirmed(pairingId, change.name ?? 'Work Chrome'), note: change.note ?? '' }]));
  vi.mocked(unpairAccountBrowser).mockImplementation(async () => status([]));
  await render(`item=${work}`);
  await act(async () => button('Make my default').click());
  expect(row(work)).toContain('your default');
  await act(async () => button('Undo').click());
  expect(setDefaultAccountBrowser).toHaveBeenLastCalledWith(null);
  await act(async () => button('Name and note…').click());
  await type('Name', 'Shop Chrome');
  await type('Note for agents', 'Signed in to the shop');
  await act(async () => button('Save').click());
  expect(updateAccountBrowser).toHaveBeenCalledWith(work, { name: 'Shop Chrome', note: 'Signed in to the shop' });
  await act(async () => button('Unpair…').click());
  expect(unpairAccountBrowser).not.toHaveBeenCalled();
  await act(async () => button('Unpair').click());
  expect(unpairAccountBrowser).toHaveBeenCalledWith(work);
  expect(panel()).toBeNull();
  expect(container.textContent).toContain('You haven’t paired a Chrome.');
});

it('says when an extension is too old to use, and when only the extra permissions need a newer one', async () => {
  relay = status([{ ...confirmed(work, 'Work Chrome'), extension: { version: '1.0.0', protocol: 3, updateRequired: true } }]);
  await render(`item=${work}`);
  expect(row(work)).toContain('Extension too old');
  expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain('Agents can’t use this Chrome until you update it');
  relay = status([confirmed(work, 'Work Chrome')]);
  for (const id of ['alpha', 'beta']) settings[id] = { ...settings[id]!, browsers: [projectBrowser(work, 'Work Chrome', { powersSupported: false })] };
  await act(() => root.unmount());
  root = createRoot(container);
  await render(`item=${work}`);
  expect(panel()?.textContent).toContain('Update the extension to 5.11.');
});

it('pairs a Chrome in one stepper: a short code with its countdown, the fingerprint to confirm, then its name and the project it was opened for', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-23T12:00:00.000Z'));
  vi.mocked(pairAccountBrowser).mockImplementation(async () => {
    relay = { ...relay, pairings: [...relay.pairings, { ...confirmed(fresh, 'Chrome 00000000'), state: 'awaiting-key', pairedKeyFingerprint: null, expiresAt: '2026-10-23T12:10:00.000Z' }] };
    return { code: 'K7P2QX', pairingId: fresh, expiresAt: '2026-10-23T12:10:00.000Z' };
  });
  vi.mocked(confirmAccountBrowser).mockImplementation(async () => {
    relay = status([confirmed(work, 'Work Chrome'), confirmed(fresh, 'Chrome 00000000')]);
    for (const value of Object.values(settings)) value.browsers.push(projectBrowser(fresh, 'Chrome 00000000'));
    return relay;
  });
  vi.mocked(updateAccountBrowser).mockImplementation(async () => relay);
  await render('pair=beta');
  expect(button('Finish without a project').disabled).toBe(true);
  await act(async () => button('Get pairing code').click());
  expect(pairAccountBrowser).toHaveBeenCalledWith(false);
  expect(byLabel('Step 1: Install the GitSpace extension, done')).toBeTruthy();
  expect(byLabel('Pairing code').textContent).toBe('K7P-2QX');
  expect(document.body.textContent).toContain('expires in 10:00');
  expect(document.body.textContent).toContain('Waiting for a Chrome to answer');
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(document.body.textContent).toContain('expires in 9:59');
  relay = { ...relay, pairings: [...relay.pairings.filter(item => item.pairingId !== fresh), { ...confirmed(fresh, 'Chrome 00000000'), state: 'pending-confirmation' }] };
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(document.body.textContent).toContain('Its popup should show AAAA AAAA AAAA AAAA');
  await act(async () => button('It matches').click());
  expect(confirmAccountBrowser).toHaveBeenCalledWith(fresh, 'a'.repeat(64));
  await type('Name this Chrome', 'Laptop Chrome');
  await act(async () => button('Finish').click());
  expect(updateAccountBrowser).toHaveBeenCalledWith(fresh, { name: 'Laptop Chrome' });
  expect(updateProjectBrowserSettings).toHaveBeenCalledTimes(1);
  expect(updateProjectBrowserSettings).toHaveBeenCalledWith('beta', 5, { defaultPairingId: null, approvals: [{ pairingId: fresh, powers: [] }] });
  // Their first Chrome becomes their default unless they say otherwise.
  expect(setDefaultAccountBrowser).toHaveBeenCalledWith(fresh);
  expect(document.body.textContent).not.toContain('Use it in projects');
  expect(line()).toContain('Laptop Chrome is paired, and on in Beta');
  expect(panel()?.textContent).toContain('Laptop Chrome');
});


it('replaces an expired pairing code with a new one, forgetting the old pairing', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-23T12:09:58.000Z'));
  const second = '00000000-0000-4000-8000-000000000003';
  const started = (pairingId: string, code: string, expiresAt: string) => async () => {
    relay = { ...relay, pairings: [...relay.pairings, { ...confirmed(pairingId, 'Chrome 00000000'), state: 'awaiting-key', pairedKeyFingerprint: null, expiresAt }] };
    return { code, pairingId, expiresAt };
  };
  vi.mocked(pairAccountBrowser).mockImplementationOnce(started(fresh, 'K7P2QX', '2026-10-23T12:10:00.000Z')).mockImplementationOnce(started(second, 'M4N9TR', '2026-10-23T12:20:00.000Z'));
  vi.mocked(unpairAccountBrowser).mockImplementation(async pairingId => { relay = { ...relay, pairings: relay.pairings.filter(item => item.pairingId !== pairingId) }; return relay; });
  await render('pair=');
  await act(async () => button('Get pairing code').click());
  expect(document.body.textContent).toContain('expires in 0:02');
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(document.body.textContent).toContain('K7P-2QXexpired');
  await act(async () => button('Get a new code').click());
  expect(unpairAccountBrowser).toHaveBeenCalledWith(fresh);
  expect(byLabel('Pairing code').textContent).toBe('M4N-9TR');
  expect(document.body.textContent).toContain('expires in 10:00');
});


it('says a code tried wrongly too often no longer works, and offers a new one', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-23T12:00:00.000Z'));
  vi.mocked(pairAccountBrowser).mockImplementation(async () => {
    relay = { ...relay, pairings: [...relay.pairings, { ...confirmed(fresh, 'Chrome 00000000'), state: 'awaiting-key', pairedKeyFingerprint: null, expiresAt: '2026-10-23T12:10:00.000Z' }] };
    return { code: 'K7P2QX', pairingId: fresh, expiresAt: '2026-10-23T12:10:00.000Z' };
  });
  await render('pair=');
  await act(async () => button('Get pairing code').click());
  // The account withdrew the code with its pairing.
  relay = { ...relay, pairings: relay.pairings.filter(item => item.pairingId !== fresh) };
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(document.body.textContent).toContain('no longer works');
  expect(document.body.textContent).not.toContain('Waiting for a Chrome to answer');
  expect(button('Get a new code')).toBeTruthy();
});


it('pairs a Member’s Chrome as their own without asking whose it is', async () => {
  vi.mocked(pairAccountBrowser).mockResolvedValue({ code: 'K7P2QX', pairingId: fresh, expiresAt: '2099-01-01T00:00:00.000Z' });
  await render('pair=');
  expect(document.body.querySelector('[data-choice]') !== null).toBe(false);
  await act(async () => button('Get pairing code').click());
  expect(pairAccountBrowser).toHaveBeenCalledWith(false);
});


it('pairs a Chrome as the team’s when an Owner chooses The team’s', async () => {
  relay = status([confirmed(work, 'Work Chrome')], 0, true);
  vi.mocked(pairAccountBrowser).mockResolvedValue({ code: 'K7P2QX', pairingId: fresh, expiresAt: '2099-01-01T00:00:00.000Z' });
  await render('pair=');
  await act(() => document.body.querySelector<HTMLElement>('[data-choice="team"]')?.click());
  await act(async () => button('Get pairing code').click());
  expect(pairAccountBrowser).toHaveBeenCalledWith(true);
});
