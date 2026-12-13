// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SlackState } from '@gitspace/protocol/slack';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { SlackAppSettings } from './slack.js';

const rpc = vi.hoisted(() => ({ get: vi.fn(), setCredentials: vi.fn(), install: vi.fn(), disconnect: vi.fn(), setChannel: vi.fn(), removeChannel: vi.fn(), setAssistantView: vi.fn(), setModel: vi.fn(), models: vi.fn(), assign: vi.fn() }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    slack: { get: rpc.get, credentials: { set: rpc.setCredentials }, install: rpc.install, disconnect: rpc.disconnect, channels: { set: rpc.setChannel, remove: rpc.removeChannel }, assistantView: { set: rpc.setAssistantView }, model: { set: rpc.setModel } },
    providers: { models: rpc.models },
  },
  stepUpRpcClient: vi.fn(),
}));

const MANIFEST = 'https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D';
const CREDENTIALS = { clientId: '1234567890.9876543210', clientSecret: 'a1'.repeat(16), signingSecret: 'b2'.repeat(16) };
const MANIFEST_JSON = JSON.stringify({ display_information: { name: 'GitSpace' } }, null, 2);
const empty: SlackState = { manifestUrl: MANIFEST, manifest: MANIFEST_JSON, app: null, channels: [] };
const saved: SlackState = { ...empty, app: { clientId: CREDENTIALS.clientId, credentialsBy: 'Maya Chen', credentialsAt: '2026-11-01T00:00:00.000Z', assistantView: false, installation: null } };
const ALL_SCOPES = ['chat:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email', 'channels:history', 'groups:history', 'im:history', 'mpim:history', 'mpim:read'];
const installed: SlackState = { ...empty, app: { ...saved.app!, installation: { teamName: 'Crumb & Co', appId: 'A0CRUMB', installedBy: 'Maya Chen', installedAt: '2026-11-01T00:00:00.000Z', scopes: ALL_SCOPES, update: null } } };
/** An app installed from the K2 manifest: it lacks every assistant scope. */
const outdated: SlackState = { ...installed, app: { ...installed.app!, installation: { ...installed.app!.installation!, scopes: ALL_SCOPES.slice(0, 6), update: {
  scopes: ['channels:history', 'groups:history', 'im:history', 'mpim:history', 'mpim:read'], events: ['message.im', 'message.mpim'],
} } } };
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
  rpc.models.mockResolvedValue({ status: 'ok', value: { models: [], imageModels: [], decisionModels: [] } });
  vi.spyOn(window.location, 'assign').mockImplementation(rpc.assign);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
async function type(label: string, value: string) {
  const input = [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${label}`);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const alert = () => document.body.querySelector('[data-flow-error]')?.textContent ?? null;
async function render(refusal: string | null = null) {
  await act(() => root.render(<SlackAppSettings refusal={refusal} projects={projects} />));
  await settle();
}

it('sets up the app: opens Slack with the manifest, saves the pasted credentials, then sends the browser to install', async () => {
  rpc.get.mockResolvedValue(ok(empty));
  rpc.setCredentials.mockResolvedValue(ok(saved));
  rpc.install.mockResolvedValue(ok({ url: 'https://slack.com/oauth/v2/authorize?state=s1' }));
  await render();
  expect(document.body.textContent).toContain('Not set up');
  await click(button('Set up'));
  expect(document.body.querySelector('[data-slack-manifest]')?.getAttribute('href')).toBe(MANIFEST);
  await click(button('I created the app'));
  await type('Client ID', CREDENTIALS.clientId);
  await type('Client secret', 'short');
  await type('Signing secret', CREDENTIALS.signingSecret);
  await click(button('Save credentials'));
  expect(alert()).toBe('The client secret is 32 hexadecimal characters');
  expect(rpc.setCredentials).not.toHaveBeenCalled();
  await type('Client secret', CREDENTIALS.clientSecret);
  await click(button('Save credentials'));
  expect(rpc.setCredentials).toHaveBeenCalledWith(CREDENTIALS);
  await click(button('Install to Slack'));
  expect(rpc.assign).toHaveBeenCalledWith('https://slack.com/oauth/v2/authorize?state=s1');
});

it('shows Done when Slack’s callback returns installed, and a Member sees the app read only', async () => {
  window.history.replaceState(null, '', '/settings?page=plugins&slack=installed');
  rpc.get.mockResolvedValue(ok(installed));
  await render('Your account role (Member) can\'t manage team plugins and skills');
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('GitSpace is in Crumb & Co');
  expect(window.location.search).toBe('?page=plugins');
  await click(button('Done'));
  expect(document.body.textContent).toContain('Installed in Crumb & Co by Maya Chen');
  expect(button('Disconnect')?.closest('[data-refused]')).not.toBeNull();
  expect(button('Add channel')?.closest('[data-refused]')).not.toBeNull();
});

it('adds a channel for the projects and posts picked, showing Slack’s refusal', async () => {
  rpc.get.mockResolvedValue(ok(installed));
  rpc.setChannel.mockResolvedValueOnce({ status: 'error', error: rpcErrors.operationFailed({ operation: 'add the Slack channel', message: 'GitSpace is not in #kitchen-dev. Invite GitSpace in Slack first: run /invite @GitSpace in #kitchen-dev, then add it again.' }) });
  rpc.setChannel.mockResolvedValueOnce(ok({ ...installed, channels: [{ channelId: 'C0KITCHEN', name: 'kitchen-dev', projectIds: ['crumb'], kinds: ['phase'], addedBy: 'Maya Chen', addedAt: '2026-11-01T00:00:00.000Z' }] }));
  await render();
  await click(button('Add channel'));
  await type('Channel', '#kitchen-dev');
  await click(button('Crumb'));
  await click(button('Merged pull requests'));
  await click(button('Failed automation runs'));
  await click(button('Add channel'));
  expect(rpc.setChannel).toHaveBeenLastCalledWith({ channel: 'kitchen-dev', projectIds: ['crumb'], kinds: ['phase'] });
  expect(alert()).toContain('run /invite @GitSpace in #kitchen-dev');
  await click(button('Add channel'));
  await click(button('Done'));
  expect(document.body.querySelector('[data-slack-channel="kitchen-dev"]')).not.toBeNull();
  expect(document.body.textContent).toContain('Crumb · added by Maya Chen');
});

it('shows an install from an older manifest what it lacks, copies the new manifest and reinstalls', async () => {
  rpc.get.mockResolvedValue(ok(outdated));
  rpc.install.mockResolvedValue(ok({ url: 'https://slack.com/oauth/v2/authorize?state=s2' }));
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await render();
  const update = document.body.querySelector('[data-slack-update]')?.textContent ?? '';
  expect(update).toContain('This install lacks channels:history, groups:history, im:history, mpim:history, mpim:read.');
  expect(update).toContain('Subscribes to message.im, message.mpim');
  expect(document.body.textContent).not.toContain('answers mentions and direct messages');
  await click(button('Copy manifest'));
  expect(writeText).toHaveBeenCalledWith(MANIFEST_JSON);
  expect(button('Copied')).toBeDefined();
  await click(button('Reinstall'));
  expect(rpc.install).toHaveBeenCalledWith({});
  expect(rpc.assign).toHaveBeenCalledWith('https://slack.com/oauth/v2/authorize?state=s2');
});

it('shows no update to an install with every scope, and a Member cannot reinstall', async () => {
  rpc.get.mockResolvedValue(ok(installed));
  await render();
  expect(document.body.querySelector('[data-slack-update]')).toBeNull();
  expect(document.body.textContent).toContain('Installed in Crumb & Co by Maya Chen');
  expect(document.body.textContent).toContain('answers mentions and direct messages');
  await act(() => root.unmount());
  root = createRoot(container);
  rpc.get.mockResolvedValue(ok(outdated));
  await render('Your account role (Member) can\'t manage team plugins and skills');
  expect(button('Reinstall')?.closest('[data-refused]')).not.toBeNull();
});

it('turns Slack’s Agents & AI Apps surface on, then shows the update its scope needs; a Member cannot', async () => {
  rpc.get.mockResolvedValue(ok(installed));
  const on: SlackState = { ...installed, app: { ...installed.app!, assistantView: true, installation: { ...installed.app!.installation!, update: {
    scopes: ['assistant:write'], events: ['assistant_thread_started', 'assistant_thread_context_changed'],
  } } } };
  rpc.setAssistantView.mockResolvedValue(ok(on));
  await render();
  const toggle = () => document.body.querySelector<HTMLElement>('[data-slack-assistant-view] [role="switch"]');
  expect(document.body.querySelector('[data-slack-assistant-view]')?.textContent).toContain('Off');
  expect(document.body.querySelector('[data-slack-update]')).toBeNull();
  await click(toggle());
  expect(rpc.setAssistantView).toHaveBeenCalledWith({ enabled: true });
  expect(document.body.querySelector('[data-slack-assistant-view]')?.textContent).toContain('It starts once the app is updated below');
  const update = document.body.querySelector('[data-slack-update]')?.textContent ?? '';
  expect(update).toContain('This install lacks assistant:write. Until it is updated, Slack’s Agents & AI Apps surface stays off');
  expect(update).toContain('Subscribes to assistant_thread_started, assistant_thread_context_changed');
  expect(update).not.toContain('message.im');
  // What each scope is for, as the Admin allows it: history is read only when someone asks, and nothing is stored.
  const scopes = document.body.querySelector('[data-slack-scopes]')?.textContent ?? '';
  expect(scopes).toContain('only when someone mentions @GitSpace or messages it');
  expect(scopes).toContain('does not subscribe to message.channels');
  expect(scopes).toContain('GitSpace stores no Slack message text');

  await act(() => root.unmount());
  root = createRoot(container);
  rpc.setAssistantView.mockReset();
  await render('Your account role (Member) can\'t manage team plugins and skills');
  expect(toggle()).toBeNull();
  expect(rpc.setAssistantView).not.toHaveBeenCalled();
});
