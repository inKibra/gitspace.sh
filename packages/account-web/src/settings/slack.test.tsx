// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SlackChannelView, SlackState } from '@gitspace/protocol/slack';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { SlackPage } from './slack.js';

const rpc = vi.hoisted(() => ({ get: vi.fn(), setCredentials: vi.fn(), install: vi.fn(), disconnect: vi.fn(), setChannel: vi.fn(), removeChannel: vi.fn(), setAssistantView: vi.fn(), assign: vi.fn() }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: { slack: { get: rpc.get, credentials: { set: rpc.setCredentials }, install: rpc.install, disconnect: rpc.disconnect, channels: { set: rpc.setChannel, remove: rpc.removeChannel }, assistantView: { set: rpc.setAssistantView } } },
  stepUpRpcClient: vi.fn(),
}));

const MANIFEST = 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D';
const CREDENTIALS = { clientId: '1234567890.9876543210', clientSecret: 'a1'.repeat(16), signingSecret: 'b2'.repeat(16) };
const stamp = '2026-11-01T00:00:00.000Z';
const empty: SlackState = { manifestUrl: MANIFEST, manifest: '{"display_information":{"name":"GitSpace"}}', app: null, channels: [] };
const app = { clientId: CREDENTIALS.clientId, credentialsBy: 'Maya Park', credentialsAt: stamp, assistantView: false };
const saved: SlackState = { ...empty, app: { ...app, installation: null } };
const installation = { teamName: 'Crumb & Co', appId: 'A0CRUMB', installedBy: 'Maya Park', installedAt: stamp, scopes: [], update: null };
const installed: SlackState = { ...empty, app: { ...app, installation } };
const channel = (name: string, projectIds: string[], kinds: SlackChannelView['kinds']): SlackChannelView => ({ channelId: `C-${name}`, name, projectIds, kinds, addedBy: 'Maya Park', addedAt: stamp });
const posting: SlackState = { ...installed, channels: [channel('bakery', ['crumb'], ['phase', 'chatter']), channel('ledger-dev', ['ledger'], ['merged'])] };
const projects = [{ id: 'crumb', name: 'Crumb' }, { id: 'ledger', name: 'Ledger' }];
const ok = <T,>(value: T) => ({ status: 'ok', value });

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  vi.spyOn(window.location, 'assign').mockImplementation(rpc.assign);
  window.history.replaceState(null, '', '/settings?page=team-slack');
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === text);
async function click(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
/** Flips the switch named `label` in the open dialog. */
async function flip(label: string) {
  const named = [...document.body.querySelectorAll('[data-flow] [id]')].find((entry) => entry.textContent === label);
  await click(named ? document.body.querySelector(`[aria-labelledby="${named.id}"]`) : null);
}
async function type(label: string, value: string) {
  const input = [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const refusal = () => document.body.querySelector('[data-flow] [data-flow-error]')?.textContent ?? null;
const line = () => document.body.querySelector('[data-change-line]')?.textContent ?? null;
/** The channels listed; a row's title is drawn twice, once to hold its width. */
const channels = () => [...new Set([...document.body.querySelectorAll('[data-slack-channel]')].map((entry) => entry.textContent))];
async function open(state: SlackState) {
  rpc.get.mockResolvedValue(ok(state));
  await act(() => root.render(<SlackPage projects={projects} heading={{ kicker: 'Team', title: 'Slack' }} />));
  await settle();
}

it('sets up the app: opens Slack with the manifest, saves the pasted credentials, then sends the browser to install', async () => {
  rpc.setCredentials.mockResolvedValue(ok(saved));
  rpc.install.mockResolvedValue(ok({ url: 'https://slack.com/oauth/v2/authorize?state=s1' }));
  await open(empty);
  expect(document.body.textContent).toContain('Slack isn’t set up yet.');
  await click(button('Set up…'));
  expect(document.body.querySelector('[data-slack-manifest]')?.getAttribute('href')).toBe(MANIFEST);
  await click(button('I created the app'));
  await type('Client ID', CREDENTIALS.clientId);
  await type('Client secret', 'short');
  await type('Signing secret', CREDENTIALS.signingSecret);
  await click(button('Save credentials'));
  expect(refusal()).toBe('The client secret is 32 hexadecimal characters');
  expect(rpc.setCredentials).not.toHaveBeenCalled();
  await type('Client secret', CREDENTIALS.clientSecret);
  await click(button('Save credentials'));
  expect(rpc.setCredentials).toHaveBeenCalledWith(CREDENTIALS);
  await click(button('Install to Slack'));
  expect(rpc.assign).toHaveBeenCalledWith('https://slack.com/oauth/v2/authorize?state=s1');
});

it('offers only the install once the credentials are saved', async () => {
  await open(saved);
  expect(document.body.textContent).toContain('Slack isn’t installed yet.');
  await click(button('Install…'));
  expect(button('Install to Slack')).toBeDefined();
});

it('says what to do next when Slack comes back, or why it didn’t install, and drops that from the address', async () => {
  window.history.replaceState(null, '', '/settings?page=team-slack&slack=installed');
  await open(installed);
  expect(line()).toBe('GitSpace is in Crumb & Co. Invite it to a channel, then add the channel here.');
  expect(window.location.search).toBe('?page=team-slack');
  await act(() => root.unmount());
  root = createRoot(container);
  window.history.replaceState(null, '', '/settings?page=team-slack&slack=error&message=The+install+was+cancelled+in+Slack.');
  await open(saved);
  expect(document.body.querySelector('[data-change-line] [role="alert"]')?.textContent).toBe('The install was cancelled in Slack.');
  expect(window.location.search).toBe('?page=team-slack');
});

it('adds a channel for the projects and updates picked, keeping the dialog open with Slack’s refusal', async () => {
  rpc.setChannel.mockResolvedValueOnce({ status: 'error', error: rpcErrors.operationFailed({ operation: 'add the Slack channel', message: 'GitSpace is not in #kitchen-dev. Run /invite @GitSpace in #kitchen-dev, then add it again.' }) });
  rpc.setChannel.mockResolvedValueOnce(ok({ ...installed, channels: [channel('kitchen-dev', ['crumb'], ['phase'])] }));
  await open(installed);
  await click(button('Add channel…'));
  await type('Channel', '#kitchen-dev');
  await click(button('Add channel'));
  expect(refusal()).toBe('Pick at least one project.');
  await click(button('Crumb'));
  await flip('Merged pull requests');
  await flip('Failed automation runs');
  await click(button('Add channel'));
  expect(rpc.setChannel).toHaveBeenLastCalledWith({ channel: 'kitchen-dev', projectIds: ['crumb'], kinds: ['phase'] });
  expect(refusal()).toContain('Run /invite @GitSpace in #kitchen-dev');
  await click(button('Add channel'));
  expect(document.body.querySelector('[data-flow]')).toBeNull();
  expect(channels()).toEqual(['#kitchen-dev']);
  expect(line()).toBe('#kitchen-dev is added.');
});

it('marks a channel GitSpace reads, lists only the picked project’s, and asks before removing one', async () => {
  rpc.removeChannel.mockResolvedValue(ok({ ...posting, channels: posting.channels.slice(1) }));
  await open(posting);
  expect(channels()).toEqual(['#bakery', '#ledger-dev']);
  expect(document.body.textContent).toContain('Slack → Project Chatter · reads');
  expect(document.body.textContent).not.toContain('Merged pull requests · reads');
  await click(button('Edit #bakery…'));
  await click(button('Remove channel…'));
  expect(rpc.removeChannel).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-flow="slack-channel-remove"]')?.textContent).toContain('stops posting to it and reading it');
  await click(button('Remove channel'));
  expect(rpc.removeChannel).toHaveBeenCalledWith({ channelId: 'C-bakery' });
  expect(channels()).toEqual(['#ledger-dev']);
  await act(() => root.unmount());
  root = createRoot(container);
  window.history.replaceState(null, '', '/settings?page=team-slack&for=ledger');
  await open(posting);
  expect(channels()).toEqual(['#ledger-dev']);
});

it('shows an install from an older manifest what it lacks, copies the new manifest and reinstalls, from its row in Needs you', async () => {
  rpc.install.mockResolvedValue(ok({ url: 'https://slack.com/oauth/v2/authorize?state=s2' }));
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  window.history.replaceState(null, '', '/settings?page=team-slack&do=update');
  await open({ ...installed, app: { ...app, installation: { ...installation, update: { scopes: ['channels:history', 'im:history'], events: ['message.im', 'message.mpim'] } } } });
  expect(window.location.search).toBe('?page=team-slack');
  expect(document.body.textContent).toContain('Update it to use everything below');
  expect(document.body.querySelector('[data-flow="slack-update"]')?.textContent).toContain('Adds channels:history, im:history');
  await click(button('Copy manifest'));
  expect(writeText).toHaveBeenCalledWith(empty.manifest);
  await click(button('Reinstall'));
  expect(rpc.assign).toHaveBeenCalledWith('https://slack.com/oauth/v2/authorize?state=s2');
});

it('asks for no update of an install that has every permission, even when its address does', async () => {
  window.history.replaceState(null, '', '/settings?page=team-slack&do=update');
  await open(installed);
  expect(document.body.querySelector('[data-flow]')).toBeNull();
  expect(document.body.textContent).toContain('installed by Maya Park');
});

it('turns Slack’s assistant panel on, says it needs the update, and undoes it', async () => {
  const on: SlackState = { ...installed, app: { ...app, assistantView: true, installation: { ...installation, update: { scopes: ['assistant:write'], events: ['assistant_thread_started'] } } } };
  rpc.setAssistantView.mockResolvedValueOnce(ok(on)).mockResolvedValueOnce(ok(installed));
  await open(installed);
  await click(document.body.querySelector('[role="switch"]'));
  expect(rpc.setAssistantView).toHaveBeenCalledWith({ enabled: true });
  expect(document.body.textContent).toContain('Update it to use everything below');
  await click(button('Undo'));
  expect(rpc.setAssistantView).toHaveBeenLastCalledWith({ enabled: false });
  expect(document.body.textContent).not.toContain('Update it to use everything below');
});
