// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ApprovedScriptView, ScriptScopeKind, ScriptUsage } from '@gitspace/protocol/approved-scripts';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { StepUp } from '../passkeys.js';
import type { ScriptActions } from '../scripts/script-actions.js';
import { askOf, reviewOf, scriptActions, scriptVersion, scriptView, STAMP, standingOf } from '../scripts/script-fixture.js';
import { ProjectScriptsSection, ScriptsPage } from './approved-scripts.js';

// Step-ups the page asks for: each proof names its purpose and targets.
const stepUps = vi.hoisted(() => ({ requested: new Array<StepUpAction>() }));
vi.mock('../passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return { action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => `${action.purpose}:${action.targets.join('/')}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}` };
  },
}));
const session = vi.hoisted(() => ({ principalId: 'sam', role: 'member' }));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: session.principalId, accountRole: session.role, owner: { principalId: 'maya', name: 'Maya' } }) }));

let calls: unknown[];
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  calls = [];
  stepUps.requested = [];
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
async function settle() { for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; }); }
/** The last button called `text`: a dialog's is after the page's. */
function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter((entry) => entry.textContent?.trim() === text || entry.getAttribute('aria-label') === text).at(-1);
  if (!found) throw new Error(`No button ${text}: ${document.body.textContent ?? ''}`);
  return found;
}
const has = (text: string) => [...document.body.querySelectorAll('button')].some((entry) => entry.textContent?.trim() === text);
async function press(text: string) { await act(async () => button(text).click()); await settle(); }
async function type(label: string, value: string) {
  const field = [...document.body.querySelectorAll('label')].find((entry) => entry.firstChild?.textContent === label)?.querySelector('textarea') ?? document.body.querySelector<HTMLInputElement>('[data-flow] input');
  if (!field) throw new Error(`No field ${label}`);
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })); });
}

const person = (principalId: string, displayName: string, accountRole: AccountRole): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@crumbco.example`, accountRole, status: 'active', createdAt: STAMP, passkeys: 1, lastPasskeyUse: null, bot: null,
});
const PEOPLE = [person('sam', 'Sam', 'member'), person('theo', 'Theo', 'admin'),
  { ...person('b-release', 'Release bot', 'member'), kind: 'bot', email: null, passkeys: 0, bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: 'theo', name: 'Theo' }, blocked: null } } satisfies PersonView];
const PROJECTS = [{ id: 'crumb', name: 'Crumb' }, { id: 'oven', name: 'Oven Ops' }];
const HEADING = { kicker: 'You', title: 'Approved scripts', description: 'Commands agents may run.' };
const mine = scriptView('tail-logs', 'personal', 'sam', [scriptVersion(1, 'approved', 'tail -f log')]);
const bots = scriptView('cut-release', 'personal', 'b-release', [scriptVersion(1, 'approved', 'echo cut')]);
const team = scriptView('seed', 'team', '', [scriptVersion(1, 'approved', 'echo seed')]);
const crumb = scriptView('photos', 'project', 'crumb', [scriptVersion(2, 'pending', 'echo two'), scriptVersion(1, 'approved', 'echo one')]);
const oven = scriptView('bake', 'project', 'oven', [scriptVersion(1, 'approved', 'echo bake', { projectId: 'oven' })]);

/** The page of `whose` at its address with `query`, whose viewer may approve a version for `allowed`. */
async function show(whose: Parameters<typeof ScriptsPage>[0]['whose'], scripts: readonly ApprovedScriptView[], { query = '', allowed = [], ...change }: Partial<ScriptActions> & { query?: string; allowed?: ScriptScopeKind[] } = {}) {
  window.history.replaceState(null, '', `/settings?page=approved-scripts${query ? `&${query}` : ''}`);
  const actions = scriptActions({
    list: async () => scripts, people: async () => PEOPLE,
    review: async (id, n) => { const found = scripts.find((script) => script.id === id); return found ? reviewOf(found, n ?? 1, allowed) : 'Gone'; }, ...change,
  });
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<ScriptsPage whose={whose} projects={PROJECTS} heading={HEADING} actions={actions} />));
  await settle();
}
const rows = () => [...container.querySelectorAll('[data-item]')].map((row) => row.querySelector('button')?.textContent);
const row = (name: string) => container.querySelector(`[data-item="s-${name}"]`)?.textContent ?? '';
const panel = () => container.querySelector('[data-side-panel]')?.textContent ?? '';
const line = () => container.querySelector('[data-change-line]')?.textContent ?? '';
beforeEach(() => { session.principalId = 'sam'; session.role = 'member'; });

it('lists a Member every script they see, an Admin their own on You and the rest on Team, and a bot’s page the bot’s', async () => {
  await show('yours', [mine, team, crumb]);
  expect(rows()).toEqual(['photos', 'seed', 'tail-logs']);
  await act(async () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith('Yours'))?.click());
  expect(rows()).toEqual(['tail-logs']);
  session.principalId = 'theo';
  session.role = 'admin';
  await show('yours', [team, crumb, bots]);
  expect(rows()).toEqual([]);
  expect(container.textContent).toContain('No scripts of your own yet.');
  await show('team', [team, crumb, oven, bots]);
  expect(rows()).toEqual(['bake', 'cut-release', 'photos', 'seed']);
  expect(row('cut-release')).toContain('Release bot’s');
  await show({ bot: 'b-release', name: 'Release bot' }, [team, crumb, bots]);
  expect(rows()).toEqual(['cut-release']);
});

it('shows a picked project its own scripts and the team’s, and leaves out another project’s', async () => {
  session.role = 'owner';
  await show('team', [team, crumb, oven], { query: 'for=crumb' });
  expect(rows()).toEqual(['photos', 'seed']);
});

it('says what waits for the viewer first, and on whom the rest waits', async () => {
  const stuck = { scriptId: oven.id, n: 1, why: 'needs a Lead', helpers: [] };
  const check = scriptView('names', 'personal', 'maya', [scriptVersion(1, 'pending', 'echo names')]);
  const waits = scriptView('wait', 'project', 'crumb', [scriptVersion(1, 'pending', 'echo wait')]);
  const held = { ...oven, versions: [scriptVersion(1, 'pending', 'echo bake')] };
  await show('yours', [waits, team, crumb, check, held], { approvable: async () => [crumb.id], asks: async () => ({ asks: [askOf({ scriptId: check.id, n: 1, to: [{ principalId: 'sam', name: 'Sam' }] })], stuck: [stuck], blocked: [team.id] }) });
  expect(rows()).toEqual(['bake', 'names', 'photos', 'seed', 'wait']);
  expect(row('photos')).toContain('In useApprove v2');
  expect(row('names')).toContain('Check v1');
  expect(row('bake')).toContain('Stuck');
  expect(row('seed')).toContain('You can’t run it');
  expect(row('wait')).toContain('Waiting for a Lead');
});

it('gives a Member no way to change a team script, and says who can', async () => {
  await show('yours', [team], { query: 'item=s-seed' });
  expect(panel()).toContain('An Owner or an Admin can change or stop it.');
  for (const label of ['Edit…', 'Stop agents running it…', 'Approve for more people…']) expect(has(label), label).toBe(false);
});

it('stops a script with its typed name and a passkey', async () => {
  session.role = 'admin';
  const stopped = { ...team, revokedAt: STAMP, revokedBy: 'theo', versions: [scriptVersion(1, 'revoked', 'echo seed')] };
  await show('team', [team], { query: 'item=s-seed', allowed: ['team'], revoke: async (input, proof) => { calls.push({ input, proof }); return stopped; } });
  await press('Stop agents running it…');
  await type('Type seed to confirm', 'see');
  expect(button('Stop with passkey').disabled).toBe(true);
  await type('Type seed to confirm', 'seed');
  await settle();
  await press('Stop with passkey');
  expect(calls).toEqual([{ input: { scriptId: 's-seed', scope: 'team' }, proof: 'script.revoke:s-seed/all:passkey' }]);
  expect(line()).toContain('Agents can’t run seed any more.');
});

it('edits what it runs into a version that waits, and refuses one that reads what the script doesn’t declare', async () => {
  session.role = 'admin';
  await show('team', [team], { query: 'item=s-seed', allowed: ['team'], edit: async (input) => { calls.push(input); return { ...team, versions: [scriptVersion(2, 'pending', input.body), ...team.versions] }; } });
  await press('Edit…');
  await press('Submit for approval');
  expect(document.body.textContent).toContain('Nothing changed: it is the same as v1.');
  await type('What it runs', 'echo $GITHUB_TOKEN');
  await press('Submit for approval');
  expect(document.body.textContent).toContain('It reads $GITHUB_TOKEN, which isn’t among its secrets or inputs.');
  expect(calls).toEqual([]);
  await type('What it runs', 'echo $TARGET');
  await press('Submit for approval');
  expect(calls).toEqual([{ scriptId: 's-seed', scope: 'team', body: 'echo $TARGET' }]);
  expect(line()).toContain('seed v2 is waiting for approval.');
});

it('approves a person’s own script for its project once they read its files, leaving theirs as it is', async () => {
  const landed = scriptView('tail-logs', 'project', 'crumb', [scriptVersion(1, 'approved', 'tail -f log')], { id: 's-copy' });
  let opened = false;
  await show('yours', [mine], { query: 'item=s-tail-logs', allowed: ['personal', 'project'], approve: async (input, proof) => { calls.push({ input, proof }); return landed; },
    standing: async () => standingOf({ files: [{ path: 'log.sh', hash: 'sha256:f', bytes: 1, opened, change: null }] }), openFile: async (_id, _n, path) => { opened = true; return { path, hash: 'sha256:f', text: 'x', before: null }; } });
  expect(button('Approve for more people…').disabled).toBe(true);
  await press('Open log.sh');
  await press('Close');
  await press('Approve for more people…');
  await press('Approve with passkey');
  expect(calls).toEqual([{ input: { scriptId: 's-tail-logs', n: 1, versionHash: 'sha256:v1', scope: 'project', revokeOld: false, projectId: 'crumb' }, proof: 'script.approve:s-tail-logs/1/sha256:v1/project:passkey' }]);
  expect(new URLSearchParams(window.location.search).get('item')).toBe('s-copy');
});

it('keeps its versions and its runs in History', async () => {
  const run = { runId: 'r-1', n: 1, by: { principalId: 'sam', name: 'Sam' }, projectId: 'crumb', workspace: { id: 'menu', name: 'Menu' }, state: 'ended', exitCode: 3, startedAt: STAMP, endedAt: '2026-12-01T10:02:05.000Z' } as const;
  await show('yours', [crumb], { query: 'item=s-photos', usage: async () => [run] });
  await press('History');
  expect(container.querySelector('[data-script-version="1"]')?.textContent).toContain('v1 · In useapproved by Theo');
  await press('v1 · In use');
  expect(container.querySelector('[data-script-version="1"] pre')?.textContent).toBe('echo one');
  expect(container.querySelector('[data-script-run="r-1"]')?.textContent).toContain('Sam, v1Failed, exit code 3');
  expect(container.querySelector('[data-script-run="r-1"]')?.textContent).toContain('2m 5s');
});

it('lists a project’s scripts in its Environment, each leading to its panel', async () => {
  await act(async () => root.render(<ProjectScriptsSection projectId="crumb" projectName="Crumb" actions={scriptActions({ list: async () => [crumb, oven, team] })} />));
  await settle();
  const links = [...container.querySelectorAll('a')].map((link) => new URL(link.href).search);
  expect(links).toHaveLength(1);
  expect([...new URLSearchParams(links[0])]).toEqual(expect.arrayContaining([['page', 'my-scripts'], ['for', 'crumb'], ['item', 's-photos']]));
});

it('opens what a row of Needs you asks for once it knows what was asked, and sends nothing by itself', async () => {
  const asked: unknown[] = [];
  const waits = scriptView('photos', 'project', 'crumb', [scriptVersion(2, 'pending', 'echo two')]);
  const helpers = [{ principalId: 'theo', name: 'Theo' }];
  await show('yours', [waits], { query: 'item=s-photos&do=help', standing: async () => standingOf({ viewer: 'sam', stuck: { why: 'needs DATABASE_URL', helpers } }), ask: async (input) => { asked.push(input); return 'Not now'; } });
  expect(document.body.querySelector('[data-flow]')?.textContent).toContain('Ask for help with photos');
  expect(asked).toEqual([]);
  expect(new URLSearchParams(window.location.search).has('do')).toBe(false);
  await show('yours', [waits], { query: 'item=s-photos&do=refuse', standing: async () => standingOf({ viewer: 'sam', asks: [askOf({ scriptId: 's-photos', kind: 'help', to: [{ principalId: 'sam', name: 'Sam' }] })] }) });
  expect(document.body.querySelector('[data-flow]')?.textContent).toContain('Say no to Maya?');
});

const HOME = scriptView('project-home', 'project', 'crumb', [scriptVersion(1, 'approved', 'fetch-packages')]);
it('shows what GitSpace’s runs of a project-home script made and why one changed nothing', async () => {
  const run = (runId: string, state: ScriptUsage['state'], exitCode: number | null, result: NonNullable<ScriptUsage['home']>['result']): ScriptUsage => ({
    runId, n: 1, by: { principalId: 'theo', name: 'Theo' }, projectId: 'crumb', workspace: { id: 'crumb', name: 'Crumb' }, state, exitCode, startedAt: STAMP, endedAt: result ? '2026-12-01T10:01:12.000Z' : null, home: { machine: 'Studio desk', result },
  });
  const result = { commits: { origin: 'abc1234'.padEnd(40, '0') }, error: null, output: '' };
  const runs = [
    run('new', 'running', null, null),
    run('failed', 'failed', null, { ...result, commits: {}, made: null, error: 'the machine’s disk was nearly full', output: 'fetching' }),
    run('good', 'ended', 0, { ...result, made: { bytes: 3 * 1024 ** 3, files: 93_539 } }),
  ];
  await show('yours', [HOME], { query: 'item=s-project-home', usage: async () => runs });
  await press('History');
  const row = (id: string) => container.querySelector(`[data-script-run="${id}"]`)?.textContent ?? '';
  const made = (id: string) => container.querySelector(`[data-script-home="${id}"]`)?.textContent ?? null;
  expect(row('good')).toContain('GitSpace, as Theo, v1Ended');
  expect(row('good')).toContain('Studio desk');
  expect(made('good')).toBe(`New workspaces there start with 3 GiB in ${(93_539).toLocaleString()} files, made from abc1234.`);
  expect(made('failed')).toBe('Changed nothing: new workspaces there keep what the last good run made, if there was one. Why: the machine’s disk was nearly fullOutput');
  await press('Output');
  expect(made('failed')).toContain('fetching');
  expect(made('new')).toBeNull();
});

it('a project without a project-home script is offered one, as a head start and not a fault', async () => {
  await act(async () => root.render(<ProjectScriptsSection projectId="crumb" projectName="Crumb" actions={scriptActions({ list: async () => [crumb] })} />));
  await settle();
  expect(document.body.textContent).toContain('To give new workspaces a head start, ask an agent for a script named project-home that downloads what Crumb installs.');
  await act(async () => root.render(<ProjectScriptsSection projectId="crumb" projectName="Crumb" actions={scriptActions({ list: async () => [HOME] })} />));
  await settle();
  expect(document.body.textContent).not.toContain('head start');
});
