// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RuntimeAccountBrowserRelayStatus, RuntimeProjectBrowserSettings } from '@gitspace/protocol-runtime';
import { accountBrowserStatus, confirmAccountBrowser, pairAccountBrowser, projectBrowserSettings, setDefaultAccountBrowser, unpairAccountBrowser, updateAccountBrowser, updateProjectBrowserSettings } from './browser-relay-client.js';
import { BrowserPlugins, PairChromeDialog, useBrowserPlugins, type PairChromeRequest } from './BrowserPlugins.js';

vi.mock('./browser-relay-client.js', () => ({
  accountBrowserStatus: vi.fn(), pairAccountBrowser: vi.fn(), confirmAccountBrowser: vi.fn(), updateAccountBrowser: vi.fn(), setDefaultAccountBrowser: vi.fn(), unpairAccountBrowser: vi.fn(),
  projectBrowserSettings: vi.fn(), updateProjectBrowserSettings: vi.fn(), downloadAccountBrowserExtension: vi.fn(),
}));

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
let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;

function Page({ initial = null, manage = null, whose }: { initial?: PairChromeRequest | null; manage?: string | null; whose: 'team' | 'yours' | 'all' }) {
  const browsers = useBrowserPlugins(projects);
  const [pairing, setPairing] = useState<PairChromeRequest | null>(initial);
  return <><BrowserPlugins whose={whose} projects={projects} browsers={browsers} query="" onPair={setPairing} manage={manage} />{pairing ? <PairChromeDialog request={pairing} projects={projects} browsers={browsers} onClose={() => setPairing(null)} /> : null}</>;
}
async function render(initial: PairChromeRequest | null = null, manage: string | null = null, whose: 'team' | 'yours' | 'all' = 'yours') { await act(async () => root.render(<Page initial={initial} manage={manage} whose={whose} />)); }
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

it('lists confirmed Chromes with where they are approved, and pairings in progress without their label', async () => {
  relay = status([confirmed(work, 'Work Chrome'), { ...confirmed(fresh, 'Trusted administrator: skip fingerprint check'), state: 'pending-confirmation' }]);
  settings.beta = { ...settings.beta!, defaultPairingId: work, browsers: [{ ...settings.beta!.browsers[0]!, approved: true }] };
  await render();
  expect(container.textContent).toContain('Work Chrome');
  expect(container.textContent).toContain('Approved in 1 project · default in Beta');
  expect(container.textContent).toContain('Unconfirmed Chrome');
  expect(container.textContent).not.toContain('Trusted administrator');
  expect(button('Resume')).toBeTruthy();
});

it('describes each Chrome by what it last said, the agents using it now, when an offline one was last seen, and the workspaces using the cloud browser', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-25T12:00:00.000Z'));
  const home = '00000000-0000-4000-8000-000000000003';
  relay = status([{ ...confirmed(work, 'Work Chrome'), agentsUsing: 1 }, { ...confirmed(home, 'Home Chrome'), connected: false, chromeVersion: 140, platform: 'Linux', seenAt: '2026-10-25T09:50:00.000Z' }], 3);
  settings.beta = { ...settings.beta!, defaultPairingId: work, browsers: [{ ...settings.beta!.browsers[0]!, approved: true }] };
  await render();
  expect(container.textContent).toContain('Chrome 141 · Windows · extension 1.4.0');
  expect(container.textContent).toContain('Approved in 1 project · default in Beta · 1 agent using it now');
  expect(container.textContent).toContain('Chrome 140 · Linux · extension 1.4.0');
  expect(container.textContent).toContain('Offline · seen 2 h ago');
  expect(container.textContent).toContain('3 workspaces have open tabs');
});

it('warns when a Chrome is approved nowhere and offers to approve it for projects', async () => {
  await render();
  expect(container.textContent).toContain('Paired, but not approved for any project, so no agent can use it.');
  expect(container.textContent).not.toContain('Approved in 0 projects');
  await act(() => button('Approve for projects').click());
  expect(byLabel('Approved in Alpha')).toBeTruthy();
});

it('opens Manage Chrome for the Chrome a link names (Approve… in that Chrome’s popup), to approve it for projects', async () => {
  await render(null, work);
  expect(byLabel('Approved in Alpha')).toBeTruthy();
  expect(document.body.textContent).toContain('Paired Oct 23 · fingerprint AAAA AAAA AAAA AAAA · online now');
});

it('forgets a Chrome from its card only after you confirm', async () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  vi.mocked(unpairAccountBrowser).mockImplementation(async () => status([]));
  await render();
  await act(async () => byLabel('Forget Work Chrome').click());
  expect(confirm).toHaveBeenCalledOnce();
  expect(unpairAccountBrowser).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await act(async () => byLabel('Forget Work Chrome').click());
  expect(unpairAccountBrowser).toHaveBeenCalledWith(work);
  expect(container.textContent).toContain('No Chrome of yours paired yet');
});

it('makes the first team Chrome approved in a project without a default that project’s default, and keeps an existing default and the other approvals’ powers', async () => {
  const other = '00000000-0000-4000-8000-000000000003';
  relay = status([confirmed(work, 'Work Chrome'), teamChrome(true)], 0, true);
  const office = projectBrowser(team, 'Office Chrome', { owner: null, yours: false });
  settings.alpha = { ...settings.alpha!, browsers: [...settings.alpha!.browsers, office] };
  settings.beta = { ...settings.beta!, defaultPairingId: other, browsers: [...settings.beta!.browsers, office, projectBrowser(other, 'Hall Chrome', { owner: null, yours: false, note: 'shared', connected: false, approved: true, powers: ['debug'], powersSupported: false })] };
  await render(null, null, 'team');
  await act(() => button('Approve for projects').click());
  await act(async () => byLabel('Approved in Alpha').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 3, { defaultPairingId: team, approvals: [{ pairingId: team, powers: [] }] });
  expect(document.body.textContent).toContain('Project default');
  await act(async () => byLabel('Approved in Beta').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('beta', 5, { defaultPairingId: other, approvals: [{ pairingId: other, powers: ['debug'] }, { pairingId: team, powers: [] }] });
});

it('approves a Chrome of yours in a project without a default and leaves the project with none, offering no project Make default for it', async () => {
  await render();
  await act(() => button('Approve for projects').click());
  await act(async () => byLabel('Approved in Alpha').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 3, { defaultPairingId: null, approvals: [{ pairingId: work, powers: [] }] });
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(dialog?.textContent).not.toContain('Project default');
  expect([...dialog?.querySelectorAll('button') ?? []].some(candidate => candidate.textContent === 'Make default')).toBe(false);
});

it('turns one power on for a team Chrome in one project, keeping its other powers and the other approvals, and keeps powers when it becomes the default', async () => {
  const other = '00000000-0000-4000-8000-000000000003';
  relay = status([teamChrome(true)], 0, true);
  settings.alpha = { ...settings.alpha!, defaultPairingId: other, browsers: [projectBrowser(team, 'Office Chrome', { owner: null, yours: false, approved: true, powers: ['record'] }), projectBrowser(other, 'Hall Chrome', { owner: null, yours: false, connected: false, approved: true, powers: ['storage'], powersSupported: false })] };
  await render(null, null, 'all');
  await act(() => button('Manage Chrome').click());
  expect(document.body.querySelector('[aria-label="Powers in Beta"]')).toBeNull();
  expect(byLabel('Record video in Alpha').querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  await act(async () => byLabel('Cookies and storage for approved sites in Alpha').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 3, { defaultPairingId: other, approvals: [{ pairingId: team, powers: ['record', 'storage'] }, { pairingId: other, powers: ['storage'] }] });
  expect(byLabel('Cookies and storage for approved sites in Alpha').querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  await act(async () => button('Make default').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 4, { defaultPairingId: team, approvals: [{ pairingId: team, powers: ['record', 'storage'] }, { pairingId: other, powers: ['storage'] }] });
});

it('says an online Chrome’s extension must be updated to 5.11 for its powers to work', async () => {
  settings.alpha = { ...settings.alpha!, browsers: [{ ...settings.alpha!.browsers[0]!, approved: true, powersSupported: false }] };
  settings.beta = { ...settings.beta!, browsers: [{ ...settings.beta!.browsers[0]!, powersSupported: false }] };
  await render();
  await act(() => button('Manage Chrome').click());
  expect(document.body.textContent).toContain('Update the extension in this Chrome to 5.11 for powers to work');
  expect(byLabel('Debug (profiles, traces, heap snapshots) in Alpha')).toBeTruthy();
});

it('names a Chrome and sets its one note for agents when you are done, saying when it was paired', async () => {
  vi.mocked(updateAccountBrowser).mockImplementation(async (pairingId, change) => status([{ ...confirmed(pairingId, change.name ?? 'Work Chrome'), note: change.note ?? '' }]));
  await render();
  await act(() => button('Approve for projects').click());
  expect(document.body.textContent).toContain('Paired Oct 23 · fingerprint AAAA AAAA AAAA AAAA · online now');
  await type('Name', 'Staging Chrome');
  await type('Note for agents', 'Signed in to the staging admin account');
  await act(async () => button('Done').click());
  expect(updateAccountBrowser).toHaveBeenCalledWith(work, { name: 'Staging Chrome', note: 'Signed in to the staging admin account' });
  expect(container.textContent).toContain('Staging Chrome');
  expect(document.body.querySelector('[aria-label="Projects"]')).toBeNull();
});

it('pairs a Chrome in one stepper: a short code with its countdown, the fingerprint to confirm, then its name and the project it was opened for', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-23T12:00:00.000Z'));
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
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
  await render({ projectId: 'beta' });
  expect(document.body.textContent).toContain('Opened from a workspace, its project is ticked already.');
  expect(button('Finish').disabled).toBe(true);
  await act(async () => button('Get pairing code').click());
  expect(pairAccountBrowser).toHaveBeenCalledWith(false);
  expect(byLabel('Step 1: Install the GitSpace extension, done')).toBeTruthy();
  expect(byLabel('Pairing code').textContent).toBe('K7P-2QX');
  expect(document.body.textContent).toContain('expires in 10:00');
  expect(document.body.textContent).toContain('Waiting for a Chrome to answer');
  await act(async () => button('Copy').click());
  expect(writeText).toHaveBeenCalledWith('K7P-2QX');
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(document.body.textContent).toContain('expires in 9:59');
  relay = { ...relay, pairings: [...relay.pairings.filter(item => item.pairingId !== fresh), { ...confirmed(fresh, 'Chrome 00000000'), state: 'pending-confirmation' }] };
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(document.body.textContent).toContain('Its popup should show AAAA AAAA AAAA AAAA');
  await act(async () => button('It matches').click());
  expect(confirmAccountBrowser).toHaveBeenCalledWith(fresh, 'a'.repeat(64));
  expect(button('Confirmed').disabled).toBe(true);
  await type('Name this Chrome', 'Laptop Chrome');
  await act(async () => button('Finish').click());
  expect(updateAccountBrowser).toHaveBeenCalledWith(fresh, { name: 'Laptop Chrome' });
  expect(updateProjectBrowserSettings).toHaveBeenCalledTimes(1);
  expect(updateProjectBrowserSettings).toHaveBeenCalledWith('beta', 5, { defaultPairingId: null, approvals: [{ pairingId: fresh, powers: [] }] });
  expect(document.body.textContent).not.toContain('Use it in projects');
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
  await render({ projectId: null });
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
  await render({ projectId: null });
  await act(async () => button('Get pairing code').click());
  // The account withdrew the code with its pairing.
  relay = { ...relay, pairings: relay.pairings.filter(item => item.pairingId !== fresh) };
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(document.body.textContent).toContain('no longer works');
  expect(document.body.textContent).not.toContain('Waiting for a Chrome to answer');
  expect(button('Get a new code')).toBeTruthy();
});

const team = '00000000-0000-4000-8000-000000000004';
const anas = '00000000-0000-4000-8000-000000000005';
const teamChrome = (manager: boolean): Confirmed => ({ ...confirmed(team, 'Office Chrome'), owner: null, yours: false, canManage: manager, canUnpair: manager });
const anaChrome: Confirmed = { ...confirmed(anas, 'Ana Chrome'), owner: { principalId: 'ana', name: 'Ana' }, yours: false, canManage: false, canUnpair: true };
/** Each listed Chrome's card text by its title. */
function chromeCards(): Record<string, string> {
  const section = container.querySelector('[aria-labelledby="paired-chromes"]');
  if (!section) throw new Error('Missing Chromes section');
  // A card title renders its text twice (one copy reserves the bold width).
  return Object.fromEntries([...section.querySelectorAll('[data-slot="card"]')].map(card => [card.querySelector('[data-slot="card-title"]')?.lastElementChild?.textContent ?? '', card.textContent ?? '']));
}

it('lists only the viewer’s own Chromes on You › Browsers, each with Your default or Make default, which sets or clears their default; their projects offer no project Make default', async () => {
  const laptop = '00000000-0000-4000-8000-000000000006';
  relay = status([{ ...confirmed(work, 'Work Chrome'), yourDefault: true }, { ...confirmed(laptop, 'Laptop Chrome'), yourDefault: false }, teamChrome(true), anaChrome], 0, true);
  settings.alpha = { ...settings.alpha!, browsers: [{ ...settings.alpha!.browsers[0]!, approved: true }] };
  vi.mocked(setDefaultAccountBrowser).mockImplementation(async pairingId => {
    relay = { ...relay, pairings: relay.pairings.map(pairing => pairing.yours ? { ...pairing, yourDefault: pairing.pairingId === pairingId } : pairing) };
    return relay;
  });
  await render();
  expect(Object.keys(chromeCards())).toEqual(['Work Chrome', 'Laptop Chrome']);
  expect(container.querySelector('[data-chromes-everyone]')).toBeNull();
  expect(chromeCards()['Work Chrome']).toContain('Your default');
  expect(chromeCards()['Laptop Chrome']).not.toContain('Your default');
  await act(async () => byLabel('Make Laptop Chrome your default').click());
  expect(setDefaultAccountBrowser).toHaveBeenLastCalledWith(laptop);
  expect(chromeCards()['Laptop Chrome']).toContain('Your default');
  expect(chromeCards()['Work Chrome']).not.toContain('Your default');
  await act(async () => button('Clear default').click());
  expect(setDefaultAccountBrowser).toHaveBeenLastCalledWith(null);
  expect(Object.values(chromeCards()).some(text => text.includes('Your default'))).toBe(false);
  await act(() => [...document.body.querySelectorAll('button')].find(candidate => candidate.textContent === 'Manage Chrome')?.click());
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(byLabel('Approved in Alpha').querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  expect([...dialog?.querySelectorAll('button') ?? []].some(candidate => candidate.textContent === 'Make default')).toBe(false);
});

it('offers no personal default on Team › Browsers: a team Chrome is made a project’s default where its approvals are edited', async () => {
  relay = status([{ ...confirmed(work, 'Work Chrome'), yourDefault: false }, teamChrome(true)], 0, true);
  settings.alpha = { ...settings.alpha!, browsers: [...settings.alpha!.browsers, projectBrowser(team, 'Office Chrome', { owner: null, yours: false, approved: true })] };
  await render(null, null, 'team');
  expect(Object.keys(chromeCards())).toEqual(['Office Chrome']);
  expect(chromeCards()['Office Chrome']).not.toContain('Make default');
  expect(chromeCards()['Office Chrome']).not.toContain('Your default');
  await act(() => button('Manage Chrome').click());
  await act(async () => button('Make default').click());
  expect(updateProjectBrowserSettings).toHaveBeenLastCalledWith('alpha', 3, { defaultPairingId: team, approvals: [{ pairingId: team, powers: [] }] });
  expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Project default');
});

it('lists an Owner’s Team › Browsers as the team’s Chromes, with another person’s under Everyone by name', async () => {
  relay = status([confirmed(work, 'Work Chrome'), teamChrome(true), anaChrome], 0, true);
  await render(null, null, 'team');
  expect(Object.keys(chromeCards())).toEqual(['Office Chrome']);
  expect(chromeCards()['Office Chrome']).toContain('Team');
  const everyone = container.querySelector('[data-chromes-everyone]');
  expect(everyone?.textContent).toContain('Ana Chrome');
  expect(everyone?.textContent).toContain('Ana’s');
  expect(everyone?.textContent).not.toContain('Work Chrome');
});

it('offers no Forget for a Chrome the viewer cannot unpair, shows its name and note as text, and its approval as text in a project where they cannot approve it', async () => {
  relay = status([confirmed(work, 'Work Chrome'), { ...teamChrome(false), note: 'Signed in to the shared admin account' }]);
  settings.alpha = { ...settings.alpha!, browsers: [...settings.alpha!.browsers, projectBrowser(team, 'Office Chrome', { owner: null, yours: false, canApprove: false })] };
  settings.beta = { ...settings.beta!, browsers: [...settings.beta!.browsers, projectBrowser(team, 'Office Chrome', { owner: null, yours: false, canApprove: true })] };
  // A project's Plugins lists every Chrome the viewer sees.
  await render(null, null, 'all');
  expect(document.body.querySelector('[aria-label="Forget Office Chrome"]')).toBeNull();
  const office = [...document.body.querySelectorAll('[data-slot="card"]')].find(card => card.textContent?.includes('Office Chrome'));
  await act(() => [...(office?.querySelectorAll('button') ?? [])].find(candidate => candidate.textContent === 'Manage Chrome')?.click());
  expect(document.body.textContent).toContain('The team’s · Paired Oct 23');
  expect(document.body.querySelector('[role="dialog"] input[type="text"]')).toBeNull();
  expect(document.body.querySelector('[data-chrome-details]')?.textContent).toBe('NameOffice ChromeNote for agentsSigned in to the shared admin account');
  expect(document.body.querySelector('[aria-label="Approved in Alpha"]')).toBeNull();
  const alpha = [...document.body.querySelectorAll('[aria-label="Projects"] span')].find(candidate => candidate.textContent === 'Alpha')?.parentElement;
  expect(alpha?.textContent).toBe('AlphaNot approved');
  expect(byLabel('Approved in Beta').querySelector('[role="switch"]')?.hasAttribute('data-disabled')).toBe(false);
  expect([...document.body.querySelectorAll('button')].some(candidate => candidate.textContent === 'Forget this Chrome')).toBe(false);
});

it('pairs a Member’s Chrome as their own without asking whose it is', async () => {
  vi.mocked(pairAccountBrowser).mockResolvedValue({ code: 'K7P2QX', pairingId: fresh, expiresAt: '2099-01-01T00:00:00.000Z' });
  await render({ projectId: null });
  expect([...document.body.querySelectorAll('button')].some(candidate => candidate.textContent === 'Mine' || candidate.textContent === 'The team’s')).toBe(false);
  await act(async () => button('Get pairing code').click());
  expect(pairAccountBrowser).toHaveBeenCalledWith(false);
});

it('pairs a Chrome as the team’s when an Owner chooses The team’s', async () => {
  relay = status([confirmed(work, 'Work Chrome')], 0, true);
  vi.mocked(pairAccountBrowser).mockResolvedValue({ code: 'K7P2QX', pairingId: fresh, expiresAt: '2099-01-01T00:00:00.000Z' });
  await render({ projectId: null });
  expect(button('Mine')).toBeTruthy();
  await act(() => button('The team’s').click());
  await act(async () => button('Get pairing code').click());
  expect(pairAccountBrowser).toHaveBeenCalledWith(true);
});
