// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SCRIPT_USAGE_MAX, type ApprovedScriptView, type ScriptUsage, type ScriptVersionView } from '@gitspace/protocol/approved-scripts';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { StepUp } from '../passkeys.js';
import { PrincipalScriptsPage, ProjectScriptsSection, TeamScriptsPage, type ScriptLibraryActions } from './approved-scripts.js';

// Step-ups the pages ask for: each proof names its purpose and targets.
const stepUps = vi.hoisted(() => ({ requested: new Array<StepUpAction>() }));
vi.mock('../passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return { action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => `${action.purpose}:${action.targets.join('/')}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}` };
  },
}));
const session = vi.hoisted(() => ({ principalId: 'sam', role: 'member' }));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: session.principalId, accountRole: session.role, owner: { principalId: 'maya', name: 'Maya' } }) }));

const stamp = '2026-11-30T00:00:00.000Z';
const version = (n: number, state: ScriptVersionView['state'], body: string, decidedBy: string | null = 'theo'): ScriptVersionView => ({
  n, state, contentHash: `sha256:${String(n).repeat(64)}`, versionHash: `sha256:v${n}-${body.length}`, body,
  manifest: { secrets: ['DATABASE_URL'], inputs: [{ name: 'TARGET', kind: 'enum', values: ['staging', 'preview'] }], prompts: [], network: [], profile: null },
  requestedScope: 'project', submittedBy: 'sam', submittedVia: 'agent in seed-db', projectId: 'crumb', workspaceId: 'seed-db', conversationId: null,
  submittedAt: stamp, forwardedTo: [], decidedBy: state === 'pending' ? null : decidedBy, decidedAt: state === 'pending' ? null : stamp, note: null,
});
const script = (id: string, name: string, scope: ApprovedScriptView['scope'], scopeId: string, versions: ScriptVersionView[]): ApprovedScriptView => ({
  id, name, description: `${name} does its job`, scope, scopeId, createdBy: 'sam', createdAt: stamp, revokedAt: null, revokedBy: null, revokeReason: null, versions,
});
const person = (principalId: string, displayName: string, accountRole: AccountRole): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@crumbco.example`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null,
});
const releaseBot: PersonView = { ...person('b-release', 'Release bot', 'member'), kind: 'bot', email: null, passkeys: 0, bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: 'theo', name: 'Theo Park' }, blocked: null } };
const PEOPLE = [person('sam', 'Sam Rivera', 'member'), person('theo', 'Theo Park', 'admin'), releaseBot];
const PROJECTS = [{ id: 'crumb', name: 'Crumb' }];

let library: ApprovedScriptView[];
let calls: { method: string; input: unknown; proof?: string | null }[];
let actions: ScriptLibraryActions;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  session.principalId = 'sam';
  session.role = 'member';
  stepUps.requested = [];
  calls = [];
  library = [];
  actions = {
    list: async () => library,
    people: async () => PEOPLE,
    revoke: async (input, proof) => { calls.push({ method: 'revoke', input, proof }); return 'unexpected revoke'; },
    edit: async (input) => { calls.push({ method: 'edit', input }); return 'unexpected edit'; },
    review: async () => 'unused',
    approve: async () => 'unused',
    usage: async () => [],
  };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
function button(text: string): HTMLElement {
  const found = [...document.body.querySelectorAll<HTMLElement>('button')].find((candidate) => candidate.textContent?.trim() === text);
  if (!found) throw new Error(`No button "${text}" in: ${document.body.textContent ?? ''}`);
  return found;
}
async function click(element: HTMLElement) { await act(async () => element.click()); await settle(); }
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
  await act(async () => { setter?.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })); });
  await settle();
}
/** The script rows under `within`, each once (a card group may draw a row's title twice). */
const rows = (within: ParentNode = document.body) => [...new Set([...within.querySelectorAll('[data-script-row]')].map((row) => row.getAttribute('data-script-row')))];
const versionStates = () => [...document.body.querySelectorAll('[data-script-version]')].map((entry) => `v${entry.getAttribute('data-script-version')} ${entry.querySelector('[data-version-label]')?.textContent ?? ''}`);
async function choose(id: string) {
  const choice = document.body.querySelector<HTMLElement>(`[data-choice="${id}"]`);
  if (!choice) throw new Error(`No choice ${id}`);
  await click(choice);
}

it('shows a Member only their own personal scripts as theirs, and a bot’s page only the bot’s', async () => {
  library = [
    script('s-mine', 'tail-logs', 'personal', 'sam', [version(1, 'approved', 'tail -f log', 'sam')]),
    script('s-theo', 'theo-tool', 'personal', 'theo', [version(1, 'approved', 'echo theo', 'theo')]),
    script('s-bot', 'cut-release', 'personal', 'b-release', [version(1, 'approved', 'echo cut', 'theo')]),
    script('s-team', 'seed-db', 'team', '', [version(1, 'approved', 'echo seed')]),
  ];
  await act(async () => root.render(<PrincipalScriptsPage principalId={null} projects={PROJECTS} actions={actions} />));
  await settle();
  expect(rows(document.body.querySelector('[aria-label="My scripts"]') ?? document.createElement('div'))).toEqual(['s-mine']);
  expect(rows()).not.toContain('s-theo');
  expect(rows()).toContain('s-team');

  session.principalId = 'theo';
  session.role = 'admin';
  await act(async () => root.render(<PrincipalScriptsPage key="bot" principalId="b-release" botName="Release bot" projects={PROJECTS} actions={actions} />));
  await settle();
  expect(rows()).toEqual(['s-bot']);
  expect(document.body.textContent).toContain('Release bot’s approved scripts');
});

it('shows a Member a team script they may run with no Edit or Revoke, and an Admin both', async () => {
  library = [script('s-team', 'seed-db', 'team', '', [version(1, 'approved', 'echo seed')])];
  const labels = () => [...document.body.querySelectorAll('button')].map((candidate) => candidate.textContent?.trim());
  await act(async () => root.render(<PrincipalScriptsPage principalId={null} projects={PROJECTS} actions={actions} />));
  await settle();
  await click(button('Open'));
  expect(labels()).not.toContain('Edit');
  expect(labels()).not.toContain('Revoke');
  await act(async () => root.unmount());
  root = createRoot(container);
  session.principalId = 'theo';
  session.role = 'admin';
  await act(async () => root.render(<TeamScriptsPage projects={PROJECTS} actions={actions} />));
  await settle();
  await click(button('Open'));
  expect(labels()).toContain('Edit');
  expect(labels()).toContain('Revoke');
});

it('shows a Member Promote only on a personal script whose project they may approve it for, and an Admin on a project script', async () => {
  const labels = () => [...document.body.querySelectorAll('button')].map((candidate) => candidate.textContent?.trim());
  const mine = script('s-mine', 'tail-logs', 'personal', 'sam', [version(1, 'approved', 'tail -f log', 'sam')]);
  const crumb = script('s-crumb', 'seed-db', 'project', 'crumb', [version(1, 'approved', 'echo seed')]);
  let projectRefusal: string | null = 'Your project role (Writer) can’t approve scripts for Crumb';
  actions.review = async (scriptId) => ({
    script: mine, n: 1, viewer: 'sam', projectName: 'Crumb', workspaceName: 'seed-db', submittedBy: 'sam', personalFor: null, secrets: [], previous: null, canForward: false,
    scopes: [{ scope: 'personal', refusal: null, secretBlock: false }, { scope: 'project', refusal: projectRefusal, secretBlock: false }, { scope: 'team', refusal: `${scriptId} needs an Owner or Admin`, secretBlock: false }],
  });
  // On You › Approved scripts: the viewer's own, then those they may also run.
  const open = async (opened: ApprovedScriptView) => {
    await act(async () => root.unmount());
    root = createRoot(container);
    library = [opened];
    await act(async () => root.render(<PrincipalScriptsPage principalId={null} projects={PROJECTS} actions={actions} />));
    await settle();
    await click(button('Open'));
  };
  await open(crumb);
  expect(labels()).not.toContain('Promote');
  await open(mine);
  expect(labels()).not.toContain('Promote');
  projectRefusal = null;
  await open(mine);
  expect(labels()).toContain('Promote');
  // A project script's only wider scope is the team's.
  await open(crumb);
  expect(labels()).not.toContain('Promote');
  session.principalId = 'theo';
  session.role = 'admin';
  await open(crumb);
  expect(labels()).toContain('Promote');
});

it('revokes with the typed name and a passkey naming the script, warns when it is the only approved version, and shows it revoked', async () => {
  session.principalId = 'theo';
  session.role = 'admin';
  const seed = script('s-team', 'seed-db', 'team', '', [version(1, 'approved', 'psql "$DATABASE_URL" -f seed.sql')]);
  library = [seed];
  actions.revoke = async (input, proof) => {
    calls.push({ method: 'revoke', input, proof });
    return { ...seed, revokedAt: stamp, revokedBy: 'theo', versions: [{ ...version(1, 'revoked', 'psql "$DATABASE_URL" -f seed.sql') }] };
  };
  await act(async () => root.render(<TeamScriptsPage projects={PROJECTS} actions={actions} />));
  await settle();
  await click(button('Open'));
  await click(button('Revoke'));
  await choose('1');
  await click(button('Continue'));
  expect(document.body.textContent).toContain('v1 is the only approved version: agents can’t run seed-db until a new version is approved.');
  await click(button('Back'));
  await choose('all');
  await click(button('Continue'));
  const confirm = document.body.querySelector<HTMLInputElement>('input[aria-label="Type seed-db to confirm"]');
  if (!confirm) throw new Error('No confirm field');
  await type(confirm, 'seed');
  await click(button('Revoke with passkey'));
  expect(document.body.textContent).toContain('Type seed-db exactly to confirm; you typed “seed”.');
  expect(calls).toEqual([]);
  await type(confirm, 'seed-db');
  await click(button('Revoke with passkey'));
  expect(stepUps.requested.at(-1)).toEqual({ purpose: 'script.revoke', targets: ['s-team', 'all'] });
  expect(calls).toEqual([{ method: 'revoke', input: { scriptId: 's-team', scope: 'team' }, proof: 'script.revoke:s-team/all:passkey' }]);
  expect(document.body.textContent).toContain('seed-db is revoked');
  await click(button('Done'));
  expect(document.body.querySelector('[data-script-row="s-team"]')?.textContent).toContain('Revoked');
});

it('edits an approved script into a new pending version that keeps the old one in use, and refuses an edit reading what it doesn’t declare', async () => {
  session.principalId = 'theo';
  session.role = 'admin';
  const seed = script('s-team', 'seed-db', 'team', '', [version(1, 'approved', 'psql "$DATABASE_URL" -f seed.sql')]);
  library = [seed];
  actions.edit = async (input) => {
    calls.push({ method: 'edit', input });
    return { ...seed, versions: [version(2, 'pending', 'psql "$DATABASE_URL" -f seed.sql --set target=$TARGET'), ...seed.versions] };
  };
  await act(async () => root.render(<TeamScriptsPage projects={PROJECTS} actions={actions} />));
  await settle();
  await click(button('Open'));
  await click(button('Edit'));
  expect(document.body.textContent).toContain('v1 stays in use until it is approved');
  const content = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Content"]');
  if (!content) throw new Error('No content field');
  await type(content, 'psql "$DATABASE_URL" -f seed.sql && echo $GITHUB_TOKEN');
  await click(button('Submit for approval'));
  expect(document.body.textContent).toContain('The script reads $GITHUB_TOKEN, which isn’t among its secrets or typed inputs.');
  expect(calls).toEqual([]);
  await type(content, 'psql "$DATABASE_URL" -f seed.sql --set target=$TARGET');
  await click(button('Submit for approval'));
  expect(calls).toEqual([{ method: 'edit', input: { scriptId: 's-team', scope: 'team', body: 'psql "$DATABASE_URL" -f seed.sql --set target=$TARGET' } }]);
  expect(document.body.textContent).toContain('v2 is waiting for approval');
  expect(document.body.textContent).toContain('v1 stays in use until v2 is approved; approving it offers to revoke v1.');
  await click(button('Done'));
  expect(versionStates()).toEqual(['v2 Waiting for approval', 'v1 In use']);
  expect(document.body.querySelector('[data-script-review="2"]')?.getAttribute('href')).toBe('/approve/s-team/2');
});

it('shows a script’s usage: each run’s who, workspace, version, state, exit code, start and duration; an honest empty state; and that a full list is the last 50', async () => {
  session.principalId = 'theo';
  session.role = 'admin';
  library = [script('s-team', 'seed-db', 'team', '', [version(1, 'approved', 'echo seed')])];
  const run = (index: number, state: ScriptUsage['state'], exitCode: number | null, endedAt: string | null): ScriptUsage => ({
    runId: `run-${index}`, n: 1, by: { principalId: 'sam', name: 'Sam Rivera' }, projectId: 'crumb', workspace: { id: 'seed-db', name: 'seed-db' }, state, exitCode, startedAt: stamp, endedAt,
  });
  let runs: ScriptUsage[] = [];
  actions.usage = async (scriptId) => { calls.push({ method: 'usage', input: scriptId }); return runs; };
  await act(async () => root.render(<TeamScriptsPage projects={PROJECTS} actions={actions} />));
  await settle();
  await click(button('Open'));
  expect(calls).toEqual([{ method: 'usage', input: 's-team' }]);
  expect(document.body.querySelector('[data-script-runs]')?.textContent).toContain('No runs yet in the projects you can see.');
  await click(button('Close'));

  runs = [run(1, 'ended', 0, '2026-11-30T00:02:05.000Z'), run(2, 'running', null, null)];
  await click(button('Open'));
  const cells = (id: string) => [...document.body.querySelectorAll(`[data-script-run="${id}"] td`)].map((cell) => cell.textContent);
  expect(cells('run-1')).toEqual(['Sam Rivera', 'seed-db', 'v1', 'Ended', '0', new Date(stamp).toLocaleString(), '2m 5s']);
  expect(cells('run-2')).toEqual(['Sam Rivera', 'seed-db', 'v1', 'Running', '—', new Date(stamp).toLocaleString(), 'Not ended']);
  expect(document.body.textContent).not.toContain('Showing the last');
  await click(button('Close'));

  runs = Array.from({ length: SCRIPT_USAGE_MAX }, (_, index) => run(index, 'failed', 1, stamp));
  await click(button('Open'));
  expect(document.body.querySelectorAll('[data-script-run]')).toHaveLength(SCRIPT_USAGE_MAX);
  expect(document.body.textContent).toContain(`Showing the last ${SCRIPT_USAGE_MAX} runs.`);
});

it('shows what GitSpace’s runs of a project-home script made, left out and why one changed nothing', async () => {
  library = [script('s-home', 'project-home', 'project', 'crumb', [version(1, 'approved', 'fetch-packages')])];
  const run = (runId: string, state: ScriptUsage['state'], exitCode: number | null, result: NonNullable<ScriptUsage['home']>['result']): ScriptUsage => ({
    runId, n: 1, by: { principalId: 'theo', name: 'Theo Park' }, projectId: 'crumb', workspace: { id: 'crumb', name: 'Crumb' }, state, exitCode, startedAt: stamp, endedAt: result ? '2026-11-30T00:01:12.000Z' : null, home: { machine: 'Studio desk', result },
  });
  const result = { commits: { origin: 'abc1234'.padEnd(40, '0') }, leftOut: [], leftOutMore: 0, error: null, output: '' };
  actions.usage = async () => [
    run('new', 'running', null, null),
    run('failed', 'failed', null, { ...result, commits: {}, made: null, error: 'the machine’s disk was nearly full', output: 'fetching' }),
    run('good', 'ended', 0, { ...result, made: { bytes: 3 * 1024 ** 3, files: 93_539 }, leftOut: ['.toolrc'], leftOutMore: 2 }),
  ];
  await act(async () => root.render(<ProjectScriptsSection projectId="crumb" projectName="Crumb" actions={actions} />));
  await settle();
  expect(document.body.textContent).not.toContain('head start');
  await click(button('Open'));
  const cells = (id: string) => [...document.body.querySelectorAll(`[data-script-run="${id}"] td`)].slice(0, 4).map((cell) => cell.textContent);
  const made = (id: string) => document.body.querySelector(`[data-script-home="${id}"]`)?.textContent ?? null;
  expect(cells('good')).toEqual(['GitSpace, as Theo Park', 'Studio desk', 'v1', 'Ended']);
  expect(made('good')).toBe(`New workspaces there start with 3 GiB in ${(93_539).toLocaleString()} files, made from abc1234.Not shared, because they held a secret or were private to their owner: .toolrc and 2 more.`);
  expect(made('failed')).toBe('Changed nothing: new workspaces there keep what the last good run made, if there was one. Why: the machine’s disk was nearly fullOutputfetching');
  expect(made('new')).toBeNull();
});

it('a project without a project-home script is offered one, as a head start and not a fault', async () => {
  await act(async () => root.render(<ProjectScriptsSection projectId="crumb" projectName="Crumb" actions={actions} />));
  await settle();
  expect(document.body.textContent).toContain('To give new workspaces a head start, ask an agent for a script named project-home that downloads what Crumb installs.');
});
