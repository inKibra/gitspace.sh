// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TeamKey } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import { InferenceProvider } from '../InferenceContext.js';
import { matchesModelQuery } from '../ModelCombobox.js';
import { PROJECTS, account, automation, inferenceServer, team } from './inference-fixture.js';
import { InferencePage, ProjectProfile } from './inference.js';
import { MyInferencePage } from './my-inference.js';

const held = vi.hoisted(() => {
  const state: { client: Record<string, unknown>; role: AccountRole } = { client: {}, role: 'owner' };
  return state;
});
vi.mock('../rpc-client.js', () => ({ rpcClient: new Proxy({}, { get: (_target, key) => held.client[String(key)] }) }));
vi.mock('../inbox/data.js', () => ({ useRefreshNeedsYou: () => async () => undefined }));
vi.mock('../live-notices.js', async (original) => ({ ...await original<object>(), liveTicks: async function* () { yield 0; yield 1; } }));
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => ({ principalId: 'maya', accountRole: held.role, owner: { principalId: 'maya', name: 'Maya' } }),
  useAiServices: () => null,
  useAccountDirectorySnapshot: () => ({ value: { joinable: [] } }),
  useAccountInference: () => ({ state: 'success', value: first, refetch: async () => undefined }),
}));

let server = inferenceServer();
let first = team();
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  Element.prototype.scrollIntoView = () => undefined;
  window.localStorage.clear();
  held.role = 'owner';
  window.history.replaceState(null, '', '/settings?page=inference');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 8; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const CONNECTED = { main: { anthropic: [account('studio', 'oauth', 'studio@crumbco.example')], 'amazon-bedrock': [account('bedrock', 'api_key', 'API key')] }, shop: { openai: [account('shop-key', 'api_key', 'API key')] } };
async function open(address: string, start: Parameters<typeof inferenceServer>[0] = {}, page: 'team' | 'yours' | 'project' = 'team') {
  server = inferenceServer({ accounts: CONNECTED, ...start });
  first = server.world.team;
  held.client = server.client;
  window.history.replaceState(null, '', address);
  const heading = { kicker: 'Team', title: 'Team inference' };
  await act(() => root.render(<InferenceProvider>{page === 'team' ? <InferencePage heading={heading} projects={PROJECTS} /> : page === 'yours' ? <MyInferencePage heading={heading} projects={PROJECTS} /> : <ProjectProfile project={{ id: 'riverbend', name: 'Riverbend Bakery' }} />}</InferenceProvider>));
  await settle();
}
const calls = (path: string) => server.world.calls.filter((call) => call.path === path).map(({ input }) => input);
const text = () => container.textContent ?? '';
const line = () => container.querySelector('[data-change-line]')?.textContent ?? '';
const dialog = () => [...document.body.querySelectorAll<HTMLElement>('[data-flow]')].at(-1);
const named = (name: string, within: ParentNode = document.body) => [...within.querySelectorAll<HTMLElement>('button, [role="switch"], [role="radio"], input')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(name: string, within?: ParentNode) {
  const found = named(name, within);
  if (!found) throw new Error(`Nothing is called ${name}`);
  await act(() => found.click());
  await settle();
}
async function type(label: string, value: string) {
  const input = [...document.body.querySelectorAll('label')].findLast((candidate) => candidate.textContent?.startsWith(label))?.parentElement?.querySelector('input, textarea') ?? document.body.querySelector(`input[aria-label="${label}"]`);
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) throw new Error(`No field ${label}`);
  const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  await act(() => { Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
async function fromMenu(menu: string, action: string) {
  await press(menu);
  const found = document.body.querySelector<HTMLElement>(`[role^="menuitem"][aria-label="${action}"]`);
  if (!found) throw new Error(`No action ${action}`);
  await act(() => found.click());
  await settle();
}
/** Picks an option of a menu or a model field. */
async function pick(label: string, option: string) {
  const field = document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!field) throw new Error(`No menu ${label}`);
  // A model field opens its list with the arrow, a menu with a click.
  await act(() => { field.focus(); if (field instanceof HTMLInputElement) field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); else field.click(); });
  await settle();
  const found = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent?.startsWith(option));
  if (!found) throw new Error(`No option ${option} among ${[...document.body.querySelectorAll('[role="option"]')].map((entry) => entry.textContent).join(' | ')}`);
  await act(() => { found.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); found.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); found.click(); });
  await settle();
  const wait = Promise.withResolvers<void>();
  setTimeout(wait.resolve, 350);
  await act(async () => { await wait.promise; });
  await settle();
}
const patterns = (id = 'main') => server.world.team.profiles.find((profile) => profile.id === id)?.settings.enabledModels;
const roles = (id = 'main') => server.world.team.profiles.find((profile) => profile.id === id)?.settings.modelRoles;

it('lists the profiles with what each allows, its main model with its provider, and who uses it', async () => {
  await open('/settings?page=inference');
  const rows = [...container.querySelectorAll('[data-item]')].map((row) => row.textContent);
  expect(rows[0]).toContain('DefaultTeam defaultUsed in Riverbend Bakery');
  expect(rows[0]).toContain('7 modelsClaude Opus 5.5Claude subscription2 of 4 providers');
  expect(rows[1]).toContain('Used in Oven Ops and Storefront');
  await open('/settings?page=inference&for=riverbend');
  expect([...container.querySelectorAll('[data-item]')]).toHaveLength(1);
  expect(text()).toContain('Riverbend Bakery uses');
  // A project that follows the default, and an assistant that does, say so in their menus.
  expect(text()).not.toContain('Select…');
});

it('shows whose connections pay in a profile from before, and lets somebody change it', async () => {
  const settings = { enabledModels: ['claude-subscription/*', 'anthropic/*'], modelRoles: { default: ['claude-subscription/claude-opus-5-5', 'anthropic/claude-opus-5-5'] }, search: ['claude-subscription/claude-haiku-5-5', 'anthropic/claude-haiku-5-5'], providers: { personal: [] } };
  const now = team();
  await open('/settings?page=inference&item=main', { accounts: { main: { anthropic: [account('studio', 'oauth', 'studio@crumbco.example'), account('key', 'api_key', 'API key')] } }, team: { ...now, profiles: now.profiles.map((profile) => profile.id === 'main' ? { ...profile, settings } : profile) } });
  await press('Accounts and more of Claude subscription');
  expect(text()).toContain('Only the team’s connections are used here, not people’s own.');
  expect(text()).toContain('Goes on with the Anthropic API when that has run out.');
  await pick('People’s own connections', 'Used first');
  expect(server.world.team.profiles[0]?.settings.providers).toBeUndefined();
  expect(line()).toContain('People’s own connections are used first in Default.');
  expect(text()).toContain('A person’s own connection is used first for their work, then the team’s.');
  await pick('People’s own connections', 'Not used');
  expect(server.world.team.profiles[0]?.settings.providers).toEqual({ personal: [] });
  await open('/settings?page=my-inference&for=riverbend', {}, 'yours');
  expect(text()).toContain('Only the team’s connections are used in Riverbend Bakery.');
  expect(text()).toContain('The team connected it · your own isn’t used');
  expect(named('Connect your own Claude subscription…')).toBeUndefined();
});

it('adds a model at once, keeps what the other providers have, and takes it back over what somebody saved since', async () => {
  await open('/settings?page=inference&item=main');
  const before = patterns();
  await pick('Add a model of Anthropic API', 'Claude Opus 5.5');
  expect(patterns()).toEqual(['claude-subscription/*', 'amazon-bedrock/anthropic.claude-opus-5-5', 'google/gemini-flash', 'anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5']);
  expect(line()).toContain('Claude Opus 5.5 · Anthropic API is allowed in Default.');
  // Somebody else saves the profile, which is a revision further than this page knows.
  const [main] = server.world.team.profiles;
  if (!main) throw new Error('There is a default profile');
  server.world.team = { ...server.world.team, profiles: server.world.team.profiles.map((profile) => profile.id === 'main' ? { ...main, revision: main.revision + 1, roleNotes: { ...main.roleNotes, deep: 'For proofs.' } } : profile) };
  await press('Undo');
  expect(line()).toContain('Undone.');
  expect(patterns()).toEqual(before);
  expect(server.world.team.profiles[0]?.roleNotes.deep).toBe('For proofs.');
});

it('adds a provider with all its models from the list, finds it by a model too, and takes it back', async () => {
  await open('/settings?page=inference&item=main');
  const before = patterns();
  await pick('Add a provider', 'OpenAI API');
  expect(patterns()).toEqual(expect.arrayContaining(['claude-subscription/*', 'openai/*']));
  expect(line()).toContain('All of OpenAI API is allowed in Default, new models too.');
  const card = container.querySelector('[data-provider="openai"]');
  expect(card?.textContent).toContain('no role uses it');
  expect(card?.querySelector('[aria-label="Connect OpenAI API for the team…"]')).not.toBeNull();
  await press('Undo');
  expect(patterns()).toEqual(before);
  expect(matchesModelQuery({ value: 'openai', label: 'OpenAI API', provider: '3 models', words: 'GPT-6 GPT-6 mini' }, 'gpt mini')).toBe(true);
});

it('begins setting up the default profile at the field that adds a provider', async () => {
  const now = team();
  await open('/settings?page=inference', { accounts: {}, team: { ...now, profiles: now.profiles.map((profile) => profile.id === 'main' ? { ...profile, settings: { enabledModels: [] } } : profile) } });
  await press('Set up the default profile…');
  expect(new URLSearchParams(window.location.search).get('item')).toBe('main');
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Add a provider');
  expect(document.body.querySelectorAll('[role="option"]').length).toBeGreaterThan(1);
});

it('asks before a model goes that an automation runs on, and says the connection stays', async () => {
  await open('/settings?page=inference&item=main', { accounts: { main: { anthropic: [account('studio', 'oauth', 'studio@crumbco.example')] } }, automations: [automation('notes', 'riverbend', 'Release notes draft', 'writer')] });
  await press('Take out Claude Sonnet 5.5 · Anthropic API');
  expect(patterns()).not.toContain('anthropic/claude-sonnet-5-5');
  await press('Only some of Claude subscription');
  for (const model of ['Claude Haiku 5.5', 'Claude Sonnet 5.5']) { await press(`Take out ${model} · Claude subscription`); await press('Stop allowing it'); }
  const saves = calls('inference.profile.save').length;
  await press('Take out Claude Opus 5.5 · Claude subscription');
  expect(dialog()?.textContent).toContain('Stop allowing Claude Opus 5.5 · Claude subscription?');
  expect(dialog()?.textContent).toContain('Default is used in Riverbend Bakery.');
  expect(dialog()?.textContent).toContain('Mainuses Claude Opus 5.5 · Amazon Bedrock');
  expect(dialog()?.textContent).toContain('Release notes draftcan’t run');
  expect(dialog()?.textContent).toContain('The team’s connection to Claude subscription stays');
  expect(calls('inference.profile.save')).toHaveLength(saves);
  await press('Stop allowing it');
  expect(dialog()).toBeUndefined();
  expect(container.querySelector('[data-provider="claude-subscription"]')?.textContent).toContain('1 account · nothing of it is allowed');
});

it('changes a role’s model for one project at once, and asks who it is for when several use the profile', async () => {
  await open('/settings?page=inference&item=main');
  await pick('Model for Fast', 'Gemini Flash');
  expect(roles()).toMatchObject({ fast: 'google/gemini-flash:off' });
  expect(line()).toContain('Fast uses Gemini Flash · Gemini API in Default.');
  await open('/settings?page=inference&item=shop');
  await pick('Model for Main', 'GPT-6 mini');
  expect(dialog()?.textContent).toContain('Who is this change for?');
  expect(calls('inference.profile.save')).toEqual([]);
  await act(() => dialog()?.querySelector<HTMLElement>('[data-choice="only"]')?.click());
  await press('Next');
  expect(dialog()?.textContent).toContain('A copy of Ovens and shop, where Main uses GPT-6 mini · OpenAI API.');
  await press('Cancel');
  await pick('Model for Main', 'GPT-6 mini');
  await act(() => dialog()?.querySelector<HTMLElement>('[data-choice="all"]')?.click());
  await press('Change');
  expect(roles('shop')).toMatchObject({ default: 'openai/gpt-6-mini' });
});

it('asks before a project moves to a profile where its automations can’t run', async () => {
  await open('/settings?page=inference&for=riverbend', { accounts: { main: CONNECTED.main }, automations: [automation('notes', 'riverbend', 'Release notes draft', 'writer'), automation('report', 'riverbend', 'Nightly report')] });
  await pick('Inference profile for Riverbend Bakery', 'Ovens and shop');
  expect(dialog()?.textContent).toContain('Move Riverbend Bakery to Ovens and shop?');
  expect(dialog()?.textContent).toContain('Nightly report will stop, and people in Riverbend Bakery need a connection of their own');
  expect(dialog()?.textContent).toContain('Release notes draft will fail: it starts with the role Writer');
  expect(calls('inference.profile.project')).toEqual([]);
  await press('Move it');
  expect(calls('inference.profile.project')).toEqual([{ projectId: 'riverbend', profileId: 'shop', expectedRevision: 1 }]);
  await press('Undo');
  expect(calls('inference.profile.project')).toHaveLength(2);
  expect(server.world.team.assignments[0]).toMatchObject({ profileId: 'main', followsDefault: true });
});

it('says how many automations a renamed role took along, and whose still have the old name', async () => {
  await open('/settings?page=inference&item=main', { automations: [automation('notes', 'riverbend', 'Release notes draft', 'writer')] });
  await fromMenu('More for Writer', 'Rename…');
  expect(dialog()?.textContent).toContain('Release notes draftchanged for you');
  await type('Name', 'Bakery writer');
  await press('Rename');
  expect(calls('inference.role.change')).toEqual([{ profileId: 'main', expectedRevision: 3, role: 'writer', to: 'bakery-writer' }]);
  expect(line()).toContain('Writer is called Bakery writer now. 1 automation changed with it. The automations of Storefront couldn’t be reached, so they still ask for “writer”.');
});

it('shows why a key was refused, can be closed, and says so on the page', async () => {
  await open('/settings?page=inference&item=main');
  server.world.refuseKey = 'Google refused this key.';
  await press('Connect Gemini API for the team…');
  await type('Gemini API key', 'made-up-key');
  await press('Connect');
  expect(dialog()?.querySelector('[data-flow-error]')?.textContent).toBe('Google refused this key.');
  await press('Cancel');
  expect(dialog()).toBeUndefined();
  expect(line()).toContain('Google refused this key.');
  server.world.refuseKey = null;
  await press('Connect Gemini API for the team…');
  await type('Gemini API key', 'made-up-key');
  await press('Connect');
  expect(line()).toContain('The team’s Gemini API key is connected.');
  await press('Accounts and more of Gemini API');
  expect(container.querySelector('[data-account="google-key"]')?.textContent).toContain('Connected');
});

it('signs in to a subscription: the page to open, the code to paste, its refusal, and closing stops it', async () => {
  await open('/settings?page=inference&item=shop');
  server.world.events = [{ type: 'auth', url: 'https://openai.example/sign-in', launchUrl: null, instructions: null }, { type: 'prompt', promptId: 'p1', message: 'Paste the code', placeholder: null }];
  await press('Connect ChatGPT subscription for the team…');
  expect(calls('providers.login.start')).toEqual([{ profileId: 'shop', providerId: 'openai' }]);
  expect(dialog()?.textContent).toContain('In Ovens and shop. Everyone shares its limits, you included.');
  expect(dialog()?.querySelector('a')?.getAttribute('href')).toBe('https://openai.example/sign-in');
  await type('Paste the code', 'ab#cd');
  await press('Connect', dialog());
  expect(calls('providers.login.respond')).toEqual([{ profileId: 'shop', flowId: 'flow-1', promptId: 'p1', value: 'ab#cd' }]);
  await press('Cancel', dialog());
  expect(calls('providers.login.cancel')).toEqual([{ profileId: 'shop', flowId: 'flow-1' }]);
  server.world.events = [{ type: 'done', ok: false, error: 'That code has expired.' }];
  await press('Connect ChatGPT subscription for the team…');
  expect(dialog()?.querySelector('[data-flow-error]')?.textContent).toBe('That code has expired.');
  await press('Close', dialog());
  expect(dialog()).toBeUndefined();
});

it('makes a profile, connects in it, and moves its projects last', async () => {
  await open('/settings?page=inference');
  await press('New profile…');
  await type('Name', 'default');
  await press('Next');
  expect(dialog()?.textContent).toContain('Another inference profile has that name.');
  await type('Name', 'Storefront');
  await press('Next');
  expect(dialog()?.textContent).not.toContain('OpenAI API');
  await pick('Add a provider', 'OpenAI API');
  expect(dialog()?.querySelector('[data-provider="openai"]')?.textContent).toContain('connected in a later step');
  await press('Next');
  await press('Create profile');
  expect(dialog()?.textContent).toContain('Choose the main model.');
  await pick('Model for Main', 'GPT-6 · OpenAI API');
  await press('Create profile');
  expect(calls('inference.profile.create')).toEqual([{ name: 'Storefront', projectIds: [], form: { settings: { enabledModels: ['openai/*'], modelRoles: { default: 'openai/gpt-6' } }, roleNotes: {}, ownModels: true } }]);
  await press('Next');
  await press('Storefront', dialog()?.querySelector('[role="group"]') ?? undefined);
  expect(dialog()?.textContent).toContain('Storefront, instead of Ovens and shop');
  expect(dialog()?.textContent).toContain('need a connection of their own');
  await press('Finish');
  expect(calls('inference.profile.project')).toEqual([{ projectId: 'storefront', profileId: 'new-2', expectedRevision: 1 }]);
  expect(new URLSearchParams(window.location.search).get('item')).toBe('new-2');
});

it('chooses what personal agents answer with, and opens the default profile for a part named alone', async () => {
  await open('/settings?page=inference');
  await pick('Personal agents’ profile', 'Ovens and shop');
  expect(calls('inference.assistant.set')).toEqual([{ profileId: 'shop', model: null }]);
  await open('/settings?page=inference&part=connections');
  expect(new URLSearchParams(window.location.search).get('item')).toBe('main');
  expect(new URLSearchParams(window.location.search).get('part')).toBe('models');
  expect(container.querySelector('h1')?.textContent).toBe('Default');
  await press('Team inference');
  expect(container.querySelector('h1')?.textContent).toBe('Team inference');
  expect(window.location.search).toBe('?page=inference');
});

it('goes from profile to profile inside one, where no project is picked, and says which projects use it and why', async () => {
  await open('/settings?page=inference&item=main&for=riverbend');
  expect(document.body.querySelector('[aria-label^="Project:"]')).toBeNull();
  const used = () => container.querySelector('[data-used-by]');
  expect(used()?.textContent).toContain('Used by Riverbend Bakery · follows the team default');
  expect(new URL(used()?.querySelector('a')?.getAttribute('href') ?? '', window.location.href).searchParams.get('project')).toBe('riverbend');
  await fromMenu('Profile: Default', 'Ovens and shop');
  expect(container.querySelector('h1')?.textContent).toBe('Ovens and shop');
  expect(used()?.textContent).toContain('Used by Oven Ops, Storefront · given this profile');
  await press('Choose projects…');
  expect(dialog()?.textContent).toContain('Which profile each project uses');
  await press('Cancel');
  await press('Team inference');
  expect(text()).toContain('Only the profile Riverbend Bakery uses is shown. It follows the team default.');
  expect(document.body.querySelector('[aria-label^="Project:"]')).not.toBeNull();
});

/** A profile with a subscription of five, two of them signed out, one with two models picked, and a key switched off. */
function threeProviders(limits: Record<string, number> = {}) {
  const now = team();
  const settings = { enabledModels: ['claude-subscription/*', 'chatgpt-subscription/gpt-6', 'chatgpt-subscription/gpt-6-mini', 'amazon-bedrock/*'], modelRoles: { default: 'claude-subscription/claude-sonnet-5-5', deep: ['claude-subscription/claude-opus-5-5', 'chatgpt-subscription/gpt-6'] }, contextLimits: limits };
  const claude = ['maya', 'theo', 'mina', 'studio', 'shop'].map((name, index) => account(name, 'oauth', `${name}@crumbco.example`, index < 2 ? { outReason: 'The provider refused its sign-in' } : {}));
  const key = account('bedrock', 'api_key', 'API key', { disabled: true });
  return { team: { ...now, profiles: now.profiles.map((profile) => profile.id === 'main' ? { ...profile, settings } : profile) }, accounts: { main: { anthropic: claude, 'amazon-bedrock': [key] }, shop: { 'amazon-bedrock': [{ ...key, id: 'shop-bedrock' }] } } };
}
const card = (id: string) => container.querySelector<HTMLElement>(`[data-provider="${id}"]`);

it('shows each provider as a card: its accounts, what is wrong, the roles that use it and its models', async () => {
  await open('/settings?page=inference&item=main', threeProviders());
  expect([...container.querySelectorAll<HTMLElement>('[data-provider]')].map(({ dataset }) => dataset.provider)).toEqual(['claude-subscription', 'chatgpt-subscription', 'amazon-bedrock']);
  expect(card('claude-subscription')?.textContent).toContain('5 accounts · 2 need you to sign in again · used by Main, Deep');
  expect(named('All models of Claude subscription')?.getAttribute('aria-checked')).toBe('true');
  expect(card('chatgpt-subscription')?.textContent).toContain('not connected · people connect their own · used by Deep');
  expect([...card('chatgpt-subscription')?.querySelectorAll('[data-model]') ?? []].map((tag) => tag.textContent)).toEqual(['GPT-6', 'GPT-6 mini']);
  expect(card('amazon-bedrock')?.textContent).toBe('Amazon Bedrockkey switched off · no role uses itSwitch onRemove…');
  await press('Accounts and more of Claude subscription');
  expect(card('claude-subscription')?.querySelectorAll('[data-account]')).toHaveLength(5);
  await press('Switch on Amazon Bedrock');
  expect(calls('providers.account.enable')).toEqual([{ profileId: 'main', providerId: 'amazon-bedrock', credentialId: 'bedrock' }]);
  expect(named('Only some of Amazon Bedrock')).toBeDefined();
  await press('Undo');
  expect(named('Switch on Amazon Bedrock')).toBeDefined();
});

it('removes a provider with its models and connections in this profile alone, in two clicks', async () => {
  await open('/settings?page=inference&item=main', threeProviders());
  const shop = patterns('shop');
  await press('Remove Amazon Bedrock…');
  expect(dialog()?.textContent).toContain('Its key is deleted from Default. Other profiles keep theirs.');
  expect(server.world.calls.filter(({ path }) => path !== 'providers.usage')).toEqual([]);
  await press('Remove', dialog());
  expect(dialog()).toBeUndefined();
  expect(card('amazon-bedrock')).toBeNull();
  expect(patterns()).toEqual(['claude-subscription/*', 'chatgpt-subscription/gpt-6', 'chatgpt-subscription/gpt-6-mini']);
  expect(calls('providers.account.remove')).toEqual([{ profileId: 'main', providerId: 'amazon-bedrock', credentialId: 'bedrock' }]);
  expect(patterns('shop')).toEqual(shop);
  expect(server.world.accounts.shop?.['amazon-bedrock']).toHaveLength(1);
  // One without a connection comes back whole.
  await press('Accounts and more of ChatGPT subscription');
  await press('Remove from this profile…');
  expect(dialog()?.textContent).toContain('Deeploses what it falls back to');
  await press('Remove', dialog());
  expect(patterns()).toEqual(['claude-subscription/*']);
  await press('Undo');
  expect(patterns()).toEqual(['claude-subscription/*', 'chatgpt-subscription/gpt-6', 'chatgpt-subscription/gpt-6-mini']);
});

it('starts with the models its roles use when only some of a provider are allowed', async () => {
  await open('/settings?page=inference&item=main', threeProviders());
  await press('Only some of Claude subscription');
  expect(patterns()).toEqual(['chatgpt-subscription/gpt-6', 'chatgpt-subscription/gpt-6-mini', 'amazon-bedrock/*', 'claude-subscription/claude-opus-5-5', 'claude-subscription/claude-sonnet-5-5']);
  expect(line()).toContain('Only 2 models of Claude subscription are allowed in Default.');
  await press('All models of Claude subscription');
  expect(patterns()).toContain('claude-subscription/*');
});

it('shows and saves a context limit as a percentage, which a new model of the role keeps', async () => {
  await open('/settings?page=inference&item=main', threeProviders({ default: 400_000 }));
  const limit = () => document.body.querySelector('[aria-label="Context limit for Main"]')?.textContent;
  const saved = () => server.world.team.profiles[0]?.settings;
  expect(limit()).toContain('40% · 400k');
  await pick('Context limit for Main', '80% · 800k');
  expect(line()).toContain('Main reads up to 80% of what its model can in Default.');
  expect(saved()).toMatchObject({ contextLimits: { default: 800_000 }, providers: { contextPercents: [{ role: 'default', percent: 80, tokens: 800_000 }] } });
  await pick('Model for Main', 'Claude Haiku 5.5');
  expect(limit()).toContain('80% · 160k');
  expect(saved()).toMatchObject({ contextLimits: { default: 160_000 } });
  await pick('Context limit for Main', '100% · 200k');
  expect(saved()?.contextLimits).toBeUndefined();
  expect(saved()?.providers).toBeUndefined();
});

it('lets a Member pick their own model where they may, and change nothing of the team’s', async () => {
  held.role = 'member';
  await open('/settings?page=my-inference&for=riverbend', {}, 'yours');
  expect(text()).toContain('Claude subscriptionThe team connected it');
  await pick('Your model for Main', 'Claude Haiku 5.5 · Claude subscription');
  expect(calls('personal.models.set')).toEqual([{ projectId: 'riverbend', role: 'default', model: 'claude-subscription/claude-haiku-5-5' }]);
  expect(line()).toContain('Main is Claude Haiku 5.5 · Claude subscription for you in Riverbend Bakery.');
  await press('Undo');
  expect(server.world.choices).toEqual([]);
  await open('/settings?page=my-inference&for=storefront', {}, 'yours');
  expect(text()).toContain('You can’t change these.');
  expect(text()).toContain('Ask an Owner or Admin if you need another.');
  expect(document.body.querySelector('[aria-label="Your model for Main"]')).toBeNull();
  await open('/settings?project=riverbend&page=inference', {}, 'project');
  expect(document.body.querySelector('[aria-label="Inference profile for Riverbend Bakery"]')?.hasAttribute('data-disabled')).toBe(true);
  expect(text()).toContain('Your team role (Member) can\'t');
  expect(server.world.calls.filter(({ path }) => path.startsWith('inference.') || path.startsWith('providers.'))).toEqual([]);
});

it('connects the viewer’s own key, and says what stops when it goes', async () => {
  await open('/settings?page=my-inference&for=storefront', { accounts: {} }, 'yours');
  expect(text()).toContain('OpenAI APIThe team hasn’t connected it');
  await press('Connect your own OpenAI API…');
  await type('OpenAI API key', 'made-up-key');
  await press('Connect', dialog());
  expect(calls('personal.providers.apiKey.set')).toEqual([{ providerId: 'openai', key: 'made-up-key' }]);
  expect(line()).toContain('Your OpenAI API key is connected.');
  await fromMenu('More for OpenAI API key', 'Disconnect…');
  expect(dialog()?.textContent).toContain('Main in Storefrontstops');
});

it('opens the part of the profile a row of Needs you names, and connecting or replacing the viewer’s own', async () => {
  await open('/settings?page=inference&item=shop&do=connections');
  expect(window.location.search).toBe('?page=inference&item=shop&part=models');
  expect(container.querySelector('h1')?.textContent).toBe('Ovens and shop');
  await open('/settings?page=my-inference&do=connect:openai', { accounts: {} }, 'yours');
  expect(dialog()?.textContent).toContain('Connect your OpenAI API key');
  await act(() => root.unmount());
  root = createRoot(container);
  await open('/settings?page=my-inference&do=account:own-key', { accounts: { personal: { openai: [account('own-key', 'api_key', 'API key', { outReason: 'HTTP 401' })] } } }, 'yours');
  expect(dialog()?.textContent).toContain('Replace the OpenAI API key');
  expect(server.world.calls.filter(({ path }) => path.endsWith('.set'))).toEqual([]);
});

const STORED = '2026-11-30T12:00:00.000Z';
const KEYS: TeamKey[] = [
  { id: 'k-openai', providerId: 'openai', type: 'api_key', ending: '4f2a', account: null, places: [{ profileId: 'shop', profileName: 'Ovens and shop', on: true, changedAt: STORED }, { profileId: 'main', profileName: 'Default', on: false, changedAt: STORED }, { profileId: 'old', profileName: null, on: false, changedAt: STORED }] },
  { id: 'k-claude', providerId: 'anthropic', type: 'oauth', ending: null, account: 'studio@crumbco.example', places: [{ profileId: 'main', profileName: 'Default', on: true, changedAt: STORED }] },
];
const keyRows = () => [...container.querySelectorAll<HTMLElement>('[data-key]')].map((row) => row.textContent);

it('lists each key and sign-in of the team once, and replaces or deletes one in every profile', async () => {
  await open('/settings?page=inference', { keys: KEYS });
  expect(keyRows()).toEqual([expect.stringMatching(/^Key · ends in 4f2a · changed .*2026In Ovens and shopTurned off, but still stored, in Default and a deleted profile$/u), expect.stringContaining('Sign-in · studio@crumbco.example')]);
  // A sign-in has no key to write over.
  expect(named('Delete the Claude subscription sign-in of studio@crumbco.example everywhere…')).toBeDefined();
  expect(named('Replace the Claude subscription sign-in of studio@crumbco.example everywhere…')).toBeUndefined();
  await press('Replace the OpenAI API key that ends in 4f2a everywhere…');
  expect(dialog()?.textContent).toContain('The new key is written over the old one in 2 profiles.');
  await type('OpenAI API key', 'made-up-key-77b1');
  await press('Replace everywhere', dialog());
  expect(calls('providers.keys.replace')).toEqual([{ id: 'k-openai', key: 'made-up-key-77b1' }]);
  expect(dialog()).toBeUndefined();
  expect(keyRows()[0]).toContain('ends in 77b1');
  expect(text()).not.toContain('a deleted profile');
  await press('Delete the OpenAI API key that ends in 77b1 everywhere…');
  expect(dialog()?.textContent).toContain('It is deleted from GitSpace, in Ovens and shop and Default, and can’t be brought back.');
  expect(calls('providers.keys.remove')).toEqual([]);
  await press('Delete everywhere', dialog());
  expect(line()).toContain('Deleted the OpenAI API key that ends in 77b1.');
  expect(keyRows()).toEqual([expect.stringContaining('studio@crumbco.example')]);
  // The profile that ran on it says so too.
  expect(container.querySelector('[data-item="shop"]')?.textContent).toContain('0 of 3 providers');
});

it('keeps a refused key in its dialog, and the list as it was', async () => {
  await open('/settings?page=inference', { keys: KEYS });
  server.world.refuseKey = 'OpenAI refused this key.';
  await press('Replace the OpenAI API key that ends in 4f2a everywhere…');
  await type('OpenAI API key', 'made-up-key');
  await press('Replace everywhere', dialog());
  expect(dialog()?.querySelector('[data-flow-error]')?.textContent).toBe('OpenAI refused this key.');
  expect(keyRows()[0]).toContain('ends in 4f2a');
});
