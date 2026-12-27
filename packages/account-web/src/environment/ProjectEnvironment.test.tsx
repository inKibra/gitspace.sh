// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EnvironmentRevision, EnvironmentRevisionsView, EnvironmentSnapshot } from '@gitspace/protocol/environment-revisions';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { ProjectSettingsPage } from '../settings/project.js';
import { environmentAccess, ProjectEnvironment, type EnvironmentAccess } from './ProjectEnvironment.js';

const rpc = vi.hoisted(() => ({ list: vi.fn(), save: vi.fn(), rollBack: vi.fn(), propose: vi.fn(), approve: vi.fn(), decline: vi.fn(), import: vi.fn(), reimport: vi.fn(), members: vi.fn(), profiles: vi.fn(), proposeProfile: vi.fn(), machines: vi.fn(), people: vi.fn(), runPhase: vi.fn(), runChecks: vi.fn(), commandSettings: vi.fn(), setOwnSandboxes: vi.fn(), proven: vi.fn() }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    environment: { revisions: { list: rpc.list, save: rpc.save, rollBack: rpc.rollBack, propose: rpc.propose, approve: rpc.approve, decline: rpc.decline, import: rpc.import, reimport: rpc.reimport }, runPhase: rpc.runPhase, runChecks: rpc.runChecks },
    projects: { members: { list: rpc.members } },
    project: { commands: { settings: rpc.commandSettings } },
    machine: { profiles: { list: rpc.profiles, propose: rpc.proposeProfile } },
    machines: rpc.machines,
    people: { list: rpc.people },
  },
  stepUpRpcClient: (proof: string) => { rpc.proven(proof); return { project: { commands: { setOwnSandboxes: rpc.setOwnSandboxes } } }; },
}));
// A proof names what it confirms.
vi.mock('../passkeys.js', () => ({
  requestStepUp: async (action: { purpose: string; targets: string[] }) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => [action.purpose, ...action.targets].join(' '), withRecoveryKey: async () => '' }),
}));

const ok = <T,>(value: T) => ({ status: 'ok', value });
const snapshot = (instructions: string, origins: string[] = []): EnvironmentSnapshot => ({ instructions, profiles: [], browser: { origins } });
const revision = (n: number, state: EnvironmentRevision['state'], snap: EnvironmentSnapshot, extra: Partial<EnvironmentRevision> = {}): EnvironmentRevision => ({
  n, state, baseN: null, snapshot: snap, summary: `Change ${n}`, by: 'maya', via: null, at: Date.UTC(2026, 10, n), source: 'lead', decidedBy: null, decidedAt: null, declineReason: null, imported: null, ...extra,
});
const ONE = snapshot('# How to work on Crumb\n- Run `bun test`\n- Fixtures live in fixtures/', ['app.crumb.test']);
const TWO = snapshot('# How to work on Crumb\n- Run `bun run test`\n- Fixtures live in fixtures/', ['app.crumb.test']);
const viewOf = (revisions: EnvironmentRevision[], importState: EnvironmentRevisionsView['importState'] = 'done'): EnvironmentRevisionsView => ({
  current: revisions.find((entry) => entry.state === 'saved') ?? null, revisions, importState, lifecycleRetiredAt: null,
});
const history = viewOf([revision(2, 'saved', TWO), revision(1, 'saved', ONE)]);

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.members.mockResolvedValue(ok([{ principalId: 'maya', displayName: 'Maya Chen' }, { principalId: 'theo', displayName: 'Theo Park' }]));
  rpc.profiles.mockResolvedValue(ok({ profiles: [], readiness: [], teamApprovals: [], proposals: [], decisions: [] }));
  rpc.machines.mockResolvedValue(ok([]));
  rpc.people.mockResolvedValue(ok([{ principalId: 'maya', displayName: 'Maya Chen' }, { principalId: 'ada', displayName: 'Ada Lovelace' }]));
  rpc.commandSettings.mockResolvedValue(ok({ ownSandboxes: false }));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
const buttons = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter((entry) => entry.textContent?.trim() === text);
async function click(text: string, index = 0) {
  const element = buttons(text)[index];
  if (!element) throw new Error(`No button ${text}`);
  await act(async () => element.click());
  await settle();
}
async function type(label: string, value: string) {
  const field = [...document.body.querySelectorAll('label')].find((candidate) => candidate.textContent?.startsWith(label))?.querySelector('textarea, input')
    ?? [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input');
  if (!(field instanceof HTMLTextAreaElement) && !(field instanceof HTMLInputElement)) throw new Error(`Missing field ${label}`);
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(() => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const alert = () => document.body.querySelector('[data-flow-error]')?.textContent ?? null;
const diffLines = (kind: 'added' | 'removed') => [...document.body.querySelectorAll(`[data-diff] [data-line="${kind}"]`)].map((line) => line.textContent);
async function render(access: EnvironmentAccess, view: EnvironmentRevisionsView = history, proposesLibrary = false) {
  rpc.list.mockResolvedValue(ok(view));
  await act(async () => root.render(<ProjectEnvironment projectId="crumb" projectName="Crumb" access={access} proposesLibrary={proposesLibrary} scripts={<p data-scripts="">Approved scripts</p>} setup={<p data-setup="">Base space setup</p>} />));
  await settle();
}

it('lets a Lead allow programs a sandbox of their own with a passkey, and says what it gives up and what to start again', async () => {
  const section = () => document.querySelector('section[aria-label="Command sandbox"]')?.textContent ?? '';
  await render('propose');
  expect(section()).toContain('Programs here may set up a sandbox of their own Off');
  expect(buttons('Turn on…')).toHaveLength(0);
  await render('save');
  await click('Turn on…');
  const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
  expect(dialog()).toContain('loses the second of its two locks');
  expect(dialog()).toContain('services, terminals, and processes an agent started');
  rpc.setOwnSandboxes.mockResolvedValue(ok({ ownSandboxes: true }));
  await click('Turn on with passkey');
  expect(rpc.proven).toHaveBeenCalledWith('project.own-sandboxes.set crumb allow');
  expect(rpc.setOwnSandboxes).toHaveBeenCalledWith({ projectId: 'crumb', allowed: true });
  expect(dialog()).toContain('Restart those that need it');
  await click('Done');
  expect(section()).toContain('Programs here may set up a sandbox of their own On');
  await click('Turn off…');
  expect(dialog()).toContain('To end it, restart the project’s services, close its terminals, and have its agents stop the processes they started.');
  rpc.setOwnSandboxes.mockResolvedValue(ok({ ownSandboxes: false }));
  await click('Turn off with passkey');
  expect(rpc.proven).toHaveBeenLastCalledWith('project.own-sandboxes.set crumb forbid');
  expect(dialog()).toContain('What runs now may go on setting up its own until it ends.');
});

it('shows a Lead the current revision with Edit and Roll back, and a member Propose only', async () => {
  await render('save');
  expect(document.querySelector('[data-current-revision]')?.getAttribute('data-current-revision')).toBe('2');
  expect(document.querySelector('[data-markdown]')?.textContent).toContain('bun run test');
  expect(buttons('Edit')).toHaveLength(1);
  expect(buttons('Roll back')).toHaveLength(1);
  expect(buttons('Propose a change')).toHaveLength(0);
  expect(document.querySelector('[data-setup]')).not.toBeNull();

  await act(() => root.unmount());
  root = createRoot(container);
  await render('propose');
  expect(buttons('Propose a change')).toHaveLength(1);
  expect(buttons('Edit')).toHaveLength(0);
  expect(buttons('Roll back')).toHaveLength(0);

  await act(() => root.unmount());
  root = createRoot(container);
  await render('read');
  expect(buttons('Propose a change')).toHaveLength(0);
  expect(buttons('Edit')).toHaveLength(0);
});

it('shows a revision’s removed and added lines against the one before it', async () => {
  await render('save');
  await click('View diff');
  expect(diffLines('removed')).toEqual(['- - Run `bun test`']);
  expect(diffLines('added')).toEqual(['+ - Run `bun run test`']);
});

it('says nothing about the repository’s old environment directory', async () => {
  await render('save', viewOf([revision(3, 'proposed', ONE, { baseN: 2, source: 'member', by: 'theo' }), ...history.revisions]));
  await click('Edit');
  expect(document.body.textContent).not.toContain('.gitspace');
});

it('refuses a secret value in the Instructions, then saves against the current revision', async () => {
  await render('save');
  rpc.save.mockResolvedValue(ok(viewOf([revision(3, 'saved', TWO), ...history.revisions])));
  await click('Edit');
  // Built at runtime so secret scanners don't read the fixture as a real key.
  await type('How to work on this project', `${TWO.instructions}\n- Token ${['sk', 'live', 'abcdefghij1234'].join('_')}`);
  await click('Next');
  expect(alert()).toContain('Line 4 looks like a secret value');
  await type('How to work on this project', `${TWO.instructions}\n- Use DATABASE_URL`);
  await type('Browser origins', 'app.crumb.test\n*.crumb.dev');
  await click('Next');
  expect(diffLines('added')).toEqual(['+ - Use DATABASE_URL', '+ Browser origin: *.crumb.dev']);
  await click('Save');
  expect(document.body.textContent).toContain('Say what changed, in a line');
  await type('What changed', 'Name the database secret');
  await click('Save');
  expect(rpc.save).toHaveBeenCalledWith({ projectId: 'crumb', expected: 2, summary: 'Name the database secret', snapshot: { ...TWO, instructions: `${TWO.instructions}\n- Use DATABASE_URL`, browser: { origins: ['app.crumb.test', '*.crumb.dev'] }, variants: {} } });
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Revision 3 is current');
});

it('shows the revision\'s Signed callers, refuses a route services.json ingress refuses, and saves edited routes', async () => {
  const routes = { ...TWO, signedCallers: [{ service: 'api', port: 'http', routes: [{ method: 'POST' as const, path: '/hooks/*', tokens: true as const }] }] };
  await render('save', viewOf([revision(2, 'saved', routes), revision(1, 'saved', ONE)]));
  expect([...document.body.querySelectorAll('[aria-label="Signed callers"] li')].map((line) => line.textContent)).toEqual(['api http POST /hooks/* tokens']);
  rpc.save.mockResolvedValue(ok(viewOf([revision(3, 'saved', routes), revision(2, 'saved', routes)])));
  await click('Edit');
  await type('Signed callers', 'api http POST /hooks/* tokens\napi admin TRACE /status');
  await click('Next');
  expect(alert()).toContain('Signed callers line 2: the method');
  await type('Signed callers', 'api http POST /hooks/* tokens\napi admin GET /status');
  await click('Next');
  expect(diffLines('added')).toEqual(['+ Signed caller: api admin GET /status']);
  await type('What changed', 'Status for monitors');
  await click('Save');
  expect(rpc.save).toHaveBeenCalledWith({ projectId: 'crumb', expected: 2, summary: 'Status for monitors', snapshot: { ...routes, signedCallers: [...routes.signedCallers, { service: 'api', port: 'admin', routes: [{ method: 'GET', path: '/status' }] }], variants: {} } });
});

it('sends a member’s change as a proposal', async () => {
  await render('propose');
  rpc.propose.mockResolvedValue(ok(viewOf([revision(3, 'proposed', TWO, { baseN: 2 }), ...history.revisions])));
  await click('Propose a change');
  await type('PATH entries', 'node_modules/.bin');
  await click('Next');
  await type('What changed', 'Local binaries on PATH');
  await click('Propose');
  expect(rpc.propose).toHaveBeenCalledWith({ projectId: 'crumb', summary: 'Local binaries on PATH', snapshot: { ...TWO, terminal: { path: ['node_modules/.bin'] }, variants: {} } });
  expect(rpc.save).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Proposed as revision 3');
});

it('edits the variants in their own group, previews them by section, and saves them', async () => {
  const withVariants = { ...TWO, variants: { workspace: 'Small commits.' } };
  await render('save', viewOf([revision(2, 'saved', withVariants), revision(1, 'saved', ONE)]));
  expect([...document.querySelectorAll('[data-current-revision] [data-variant]')].map((entry) => entry.getAttribute('data-variant'))).toEqual(['workspace']);
  expect(document.querySelector('[data-current-revision] [data-variant="workspace"]')?.textContent).toBe('Workspace agents onlySmall commits.');
  rpc.save.mockResolvedValue(ok(viewOf([revision(3, 'saved', withVariants), revision(2, 'saved', withVariants)])));
  await click('Edit');
  expect([...document.querySelectorAll('[data-variant-group]')].map((group) => [group.getAttribute('data-variant-group'), [...group.querySelectorAll('label > span')].map((label) => label.textContent)])).toEqual([
    ['Agent kind', ['Project agent only', 'Workspace agents only']],
    ['Phase', ['Phase: Plan', 'Phase: Work', 'Phase: Review', 'Phase: Ship']],
  ]);
  expect(document.querySelector('[data-variants]')?.hasAttribute('open')).toBe(true);
  await type('Project agent only', 'Triage the board first.');
  await type('Workspace agents only', '');
  await type('Phase: Ship', 'Tag the release.');
  await click('Next');
  expect([...document.querySelectorAll('[role="dialog"] [data-variant]')].map((entry) => entry.textContent)).toEqual(['Project agent onlyTriage the board first.', 'Phase: ShipTag the release.']);
  await type('What changed', 'Variants');
  await click('Save');
  expect(rpc.save).toHaveBeenCalledWith({ projectId: 'crumb', expected: 2, summary: 'Variants', snapshot: { ...TWO, variants: { project: 'Triage the board first.', phases: { ship: 'Tag the release.' } } } });
});

it('names the section of a secret value in a variant', async () => {
  await render('save');
  await click('Edit');
  expect(document.querySelector('[data-variants]')?.hasAttribute('open')).toBe(false);
  // Built at runtime so secret scanners don't read the fixture as a real key.
  await type('Phase: Review', `Check it.\nKey ${['sk', 'live', 'abcdefghij1234'].join('_')}`);
  await click('Next');
  expect(alert()).toContain('Phase: Review section, line 2 looks like a secret value');
});

it('labels each section in a revision’s diff', async () => {
  const variants = { ...TWO, variants: { project: 'Triage daily.', phases: { code: 'Small commits.' } } };
  await render('save', viewOf([revision(3, 'saved', { ...TWO, variants: { project: 'Triage hourly.', phases: { code: 'Small commits.' } } }), revision(2, 'saved', variants), revision(1, 'saved', ONE)]));
  await click('View diff');
  expect([...document.querySelectorAll('[aria-label="Revision 3 diff"] [data-line]')].map((line) => [line.getAttribute('data-line'), line.textContent])).toEqual([
    ['section', 'Project agent only'], ['added', '+ Triage hourly.'], ['removed', '- Triage daily.'],
  ]);
});

it('sends a member’s variants with the proposal', async () => {
  await render('propose');
  rpc.propose.mockResolvedValue(ok(viewOf([revision(3, 'proposed', TWO, { baseN: 2 }), ...history.revisions])));
  await click('Propose a change');
  await type('Phase: Plan', 'Write the plan first.');
  await click('Next');
  await type('What changed', 'Plan phase');
  await click('Propose');
  expect(rpc.propose).toHaveBeenCalledWith({ projectId: 'crumb', summary: 'Plan phase', snapshot: { ...TWO, variants: { phases: { plan: 'Write the plan first.' } } } });
});

it('says a saved change reaches new conversations in full and running ones as a change notice', async () => {
  await render('save');
  expect(document.body.textContent).toContain('A saved change reaches new conversations in full, and running conversations as a change notice with the revision’s diff.');
  expect(document.body.textContent).toContain('Base applies everywhere. A section applies to that kind of agent, or while the workspace is in that phase.');
  expect(document.body.textContent).not.toContain('next turn');
});

it('rolls back by saving the old revision again', async () => {
  await render('save');
  rpc.rollBack.mockResolvedValue(ok(viewOf([revision(3, 'saved', ONE, { source: 'rollback' }), ...history.revisions])));
  await click('Roll back');
  expect(diffLines('added')).toEqual(['+ - Run `bun test`']);
  await click('Roll back', 1);
  expect(rpc.rollBack).toHaveBeenCalledWith({ projectId: 'crumb', n: 1, expected: 2 });
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Revision 3 is current: revision 1’s contents');
});

it('shows a stale proposal re-applied to the current revision, and refuses one whose lines are gone', async () => {
  const added = snapshot(`${ONE.instructions}\n- Seed with bun run seed`, ONE.browser.origins);
  await render('save', viewOf([revision(3, 'proposed', added, { baseN: 1, source: 'member', by: 'theo' }), ...history.revisions]));
  rpc.approve.mockResolvedValue(ok(viewOf([revision(3, 'saved', added), ...history.revisions])));
  await click('Approve');
  expect(document.querySelector('[data-stale-proposal]')?.textContent).toContain('Revision 2 was saved since');
  expect(document.querySelector('[aria-label="Proposed revision 3 re-diffed"]')?.textContent).toBe('  - Fixtures live in fixtures/+ - Seed with bun run seed');
  await click('Approve against revision 2');
  expect(rpc.approve).toHaveBeenCalledWith({ projectId: 'crumb', n: 3 });

  await act(() => root.unmount());
  root = createRoot(container);
  const edited = snapshot(ONE.instructions.replace('`bun test`', '`bun test --watch`'), ONE.browser.origins);
  await render('save', viewOf([revision(3, 'proposed', edited, { baseN: 1, source: 'member', by: 'theo' }), ...history.revisions]));
  await click('Approve');
  expect(alert()).toContain('Revision 2 changed the lines this proposal edits');
  expect(buttons('Approve against revision 2')).toHaveLength(0);
});

it('says an approved first revision is the first, and names the revision an approval keeps in the history', async () => {
  await render('save', viewOf([revision(1, 'proposed', ONE, { source: 'member', by: 'theo' })]));
  rpc.approve.mockResolvedValue(ok(viewOf([revision(1, 'saved', ONE)])));
  await click('Approve');
  await click('Approve', 1);
  expect(document.querySelector('[data-flow-success]')?.textContent).toBe('Revision 1 is currentIt is the first saved revision.');

  await act(() => root.unmount());
  root = createRoot(container);
  await render('save', viewOf([revision(3, 'proposed', ONE, { baseN: 2, source: 'member', by: 'theo' }), ...history.revisions]));
  rpc.approve.mockResolvedValue(ok(viewOf([revision(3, 'saved', ONE, { baseN: 2 }), ...history.revisions])));
  await click('Approve');
  await click('Approve', 1);
  expect(document.querySelector('[data-flow-success]')?.textContent).toBe('Revision 3 is currentRevision 2 stays in the history, and Roll back can return to it.');
});

it('needs a reason to decline a proposal', async () => {
  await render('save', viewOf([revision(3, 'proposed', ONE, { baseN: 2, source: 'member', by: 'theo' }), ...history.revisions]));
  rpc.decline.mockResolvedValue(ok(viewOf([revision(3, 'declined', ONE, { baseN: 2, declineReason: 'Keep bun run test' }), ...history.revisions])));
  await click('Decline');
  await click('Decline', 1);
  expect(alert()).toBe('Say why, so Theo Park knows what to change.');
  expect(rpc.decline).not.toHaveBeenCalled();
  await type('Why', 'Keep bun run test');
  await click('Decline', 1);
  expect(rpc.decline).toHaveBeenCalledWith({ projectId: 'crumb', n: 3, reason: 'Keep bun run test' });
});

it('keeps Workspace setup when the revisions can’t be read', async () => {
  rpc.list.mockResolvedValue({ status: 'error', error: rpcErrors.operationFailed({ operation: 'list environment revisions', message: 'Unknown procedure' }) });
  await act(async () => root.render(<ProjectEnvironment projectId="crumb" projectName="Crumb" access="save" proposesLibrary={false} scripts={<p data-scripts="">Approved scripts</p>} setup={<p data-setup="">Base space setup</p>} />));
  await settle();
  expect(alert()).toBeTruthy();
  expect(document.querySelector('[data-setup]')).not.toBeNull();
  expect(buttons('Retry')).toHaveLength(1);
});

const IMPORTED = {
  repository: 'https://github.com/acme/riverbend', branch: 'main', commit: 'a'.repeat(40), files: ['AGENTS.md', '.gitspace/bundle.json', '.gitspace/lifecycle'],
  checks: [{ id: 'bun', label: 'Bun runtime', command: 'bun --version' }], scripts: [{ phase: 'machine/prepare', fileName: '10-install.sh', content: 'bun install\n' }],
  values: [{ name: 'REGION', description: 'Where Ledger runs', required: true }], secrets: ['LEDGER_TOKEN'],
  skipped: [{ what: 'https://github.com/acme/northwind', why: 'Only the first repository is imported' }],
};
const importProposal = revision(3, 'proposed', TWO, { baseN: 2, source: 'import', summary: 'Imported from https://github.com/acme/riverbend', imported: IMPORTED });

it('runs a pending import once on opening, for anyone with a role, and shows its suggestions with the proposal', async () => {
  rpc.import.mockResolvedValue(ok(viewOf([importProposal, ...history.revisions], 'proposed')));
  await render('propose', viewOf(history.revisions, 'pending'));
  expect(rpc.import).toHaveBeenCalledTimes(1);
  expect(rpc.import).toHaveBeenCalledWith({ projectId: 'crumb' });
  expect(document.querySelector('[data-proposal="3"]')?.textContent).toBe('Revision 3: Imported from https://github.com/acme/riverbend');
  await click('View diff');
  const notes = document.querySelector('[data-import-notes]')?.textContent ?? '';
  for (const shown of ['Read from https://github.com/acme/riverbend at main (aaaaaaa)', 'Check: Bun runtime', 'bun --version', 'Value: REGION', 'Required · Where Ledger runs', 'LEDGER_TOKEN', 'Setup script machine/prepare/10-install.sh', 'bun install', 'Only the first repository is imported']) {
    expect(notes).toContain(shown);
  }

  for (const [access, state] of [['save', 'done'], ['read', 'pending']] as const) {
    await act(() => root.unmount());
    root = createRoot(container);
    rpc.import.mockReset();
    await render(access, viewOf(history.revisions, state));
    expect(rpc.import).not.toHaveBeenCalled();
  }
});

it('says why a pending import did not run', async () => {
  rpc.import.mockResolvedValue({ status: 'error', error: rpcErrors.operationFailed({ operation: 'import the environment', message: 'Line 3 looks like a secret value' }) });
  await render('save', viewOf(history.revisions, 'pending'));
  expect(alert()).toContain('Line 3 looks like a secret value');
});

it('lets a Lead import from AGENTS.md or CLAUDE.md again, unless an import’s proposal is open', async () => {
  await render('propose');
  expect(buttons('Import from AGENTS.md or CLAUDE.md')).toHaveLength(0);

  await act(() => root.unmount());
  root = createRoot(container);
  rpc.reimport.mockResolvedValue(ok(viewOf([importProposal, ...history.revisions], 'proposed')));
  await render('save');
  await click('Import from AGENTS.md or CLAUDE.md');
  await click('Import');
  expect(rpc.reimport).toHaveBeenCalledWith({ projectId: 'crumb' });
  expect(document.body.textContent).toContain('Proposed revision 3');
  await click('Done');

  await act(() => root.unmount());
  root = createRoot(container);
  rpc.reimport.mockReset();
  await render('save', viewOf([importProposal, ...history.revisions], 'proposed'));
  await click('Import from AGENTS.md or CLAUDE.md');
  expect(alert()).toBe('Approve or decline the import’s proposal, revision 3, first.');
  expect(buttons('Import')[0]?.disabled).toBe(true);
});

const WEB_V2 = `sha256:${'b'.repeat(64)}`;
const LIBRARY = {
  profiles: [
    { id: 'web', name: 'Web', summary: 'bun, gh', image: null, createdBy: 'maya', versions: [
      { n: 2, hash: WEB_V2, checks: [{ label: 'bun', command: 'bun --version', install: '' }], setup: 'curl -fsSL https://bun.sh/install | bash', teardown: '', by: 'maya', at: 2, note: 'bun 1.3' },
      { n: 1, hash: `sha256:${'a'.repeat(64)}`, checks: [{ label: 'bun', command: 'bun --version', install: '' }], setup: '', teardown: '', by: 'maya', at: 1, note: 'First version' },
    ] },
    { id: 'ios', name: 'iOS', summary: 'Xcode 16', image: null, createdBy: 'maya', versions: [{ n: 1, hash: `sha256:${'c'.repeat(64)}`, checks: [{ label: 'Xcode', command: 'xcodebuild -version', install: '' }], setup: '', teardown: '', by: 'maya', at: 1, note: 'First version' }] },
  ],
  readiness: [
    { machineId: 'mini', profileId: 'web', versionHash: WEB_V2, state: 'ready', missing: [], checkedAt: 3 },
    { machineId: 'box', profileId: 'web', versionHash: WEB_V2, state: 'missing', missing: ['bun'], checkedAt: 3 },
    // Readiness of the old version counts for nothing.
    { machineId: 'laptop', profileId: 'web', versionHash: `sha256:${'a'.repeat(64)}`, state: 'ready', missing: [], checkedAt: 1 },
  ],
  teamApprovals: [{ profileId: 'web', hash: WEB_V2, by: 'maya', at: 2 }],
  proposals: [],
  // Maya declined Web on the team's runner; Ada has not decided on her own Mac.
  decisions: [{ machineId: 'runner', profileId: 'web', decision: 'declined', hash: WEB_V2, reason: 'Linux runner', by: 'maya', at: 3 }],
};
const withWeb = viewOf([revision(2, 'saved', { ...TWO, profiles: ['web'] }), revision(1, 'saved', ONE)]);

it('lists the revision\'s machine profiles with each machine\'s readiness and approval for the current version, and runs setup on a machine missing it', async () => {
  rpc.profiles.mockResolvedValue(ok(LIBRARY));
  rpc.machines.mockResolvedValue(ok([
    { id: 'mini', label: 'Mac mini', state: 'online' }, { id: 'box', label: 'Linux box', state: 'online' }, { id: 'laptop', label: 'Laptop', state: 'online' },
    { id: 'runner', label: 'Runner', state: 'online' }, { id: 'ada-mac', label: 'Ada’s Mac', state: 'online', owner: 'ada' },
  ]));
  rpc.runPhase.mockResolvedValue(ok({}));
  await render('save', withWeb);
  expect(document.querySelector('[data-profile="web"]')?.textContent).toContain('Version 2');
  expect(document.body.textContent).toContain('bun, gh · Ready on Mac mini');
  expect(document.querySelector('[data-machine="box"]')?.textContent).toContain('Missing bun');
  expect(document.querySelector('[data-machine="laptop"]')?.textContent).toContain('Not checked');
  expect(document.querySelector('[data-machine="mini"]')?.textContent).not.toContain('Run setup');
  // A declined or undecided machine says why, and offers no setup: its claim would be refused.
  expect(document.querySelector('[data-machine="runner"]')?.textContent).toContain('Declined by Maya Chen: Linux runner');
  expect(document.querySelector('[data-machine="ada-mac"]')?.textContent).toContain('Waits for Ada Lovelace to approve it here');
  for (const id of ['runner', 'ada-mac']) expect(document.querySelector(`[data-machine="${id}"]`)?.querySelector('button')).toBeNull();
  const setup = document.querySelector('[data-machine="box"]')?.querySelector('button');
  if (!setup) throw new Error('No Run setup on the machine missing bun');
  await act(async () => setup.click());
  await settle();
  expect(rpc.runPhase).toHaveBeenCalledWith(expect.objectContaining({ spaceId: 'crumb', machineId: 'box', phase: 'machine/prepare' }));
  expect(document.body.textContent).toContain('Setup is running on Linux box');
});

it('lets a Lead save a revision naming another library profile, keeping the rest of the snapshot', async () => {
  rpc.profiles.mockResolvedValue(ok(LIBRARY));
  rpc.save.mockResolvedValue(ok(viewOf([revision(3, 'saved', { ...TWO, profiles: ['web', 'ios'] }), ...withWeb.revisions])));
  await render('save', withWeb);
  await click('Edit profiles');
  await click('iOS');
  await click('Save');
  expect(alert()).toBe('Say what changed, in a line: it heads the revision in the history.');
  await type('What changed', 'Needs the iOS profile');
  await click('Save');
  expect(rpc.save).toHaveBeenCalledWith({ projectId: 'crumb', expected: 2, snapshot: { ...TWO, profiles: ['web', 'ios'] }, summary: 'Needs the iOS profile' });
  expect(document.body.textContent).toContain('Revision 3 is current');
});

it('has a member propose profiles instead of saving them', async () => {
  rpc.profiles.mockResolvedValue(ok(LIBRARY));
  rpc.propose.mockResolvedValue(ok(viewOf([revision(3, 'proposed', { ...TWO, profiles: [] }, { baseN: 2, source: 'member' }), ...withWeb.revisions])));
  await render('propose', withWeb);
  expect(buttons('Edit profiles')).toHaveLength(0);
  await click('Propose profiles');
  await click('Web');
  await type('What changed', 'No machine profile');
  await click('Propose');
  expect(rpc.propose).toHaveBeenCalledWith({ projectId: 'crumb', snapshot: { ...TWO, profiles: [] }, summary: 'No machine profile' });
  expect(rpc.save).not.toHaveBeenCalled();
});

it('lets a Lead who is a Member propose a machine profile and a version of a listed one to the team’s library', async () => {
  rpc.profiles.mockResolvedValue(ok(LIBRARY));
  rpc.proposeProfile.mockResolvedValue(ok(LIBRARY));
  await render('save', withWeb, true);
  expect(buttons('Propose a profile')).toHaveLength(1);
  await click('Propose a version');
  await type('Setup script', 'mise use -g python@3.12');
  await type('What changed?', 'Python too');
  await click('Propose');
  expect(rpc.proposeProfile).toHaveBeenLastCalledWith(expect.objectContaining({ profileId: 'web', base: 2, name: 'Web', note: 'Python too', setup: 'mise use -g python@3.12' }));
  expect(document.body.textContent).toContain('It waits for an Owner or Admin.');
});

it('offers a member who doesn’t lead the project no profile proposal to the library', async () => {
  rpc.profiles.mockResolvedValue(ok(LIBRARY));
  await render('propose', withWeb);
  expect(buttons('Propose a profile')).toHaveLength(0);
  expect(buttons('Propose a version')).toHaveLength(0);
});

it('opens Environment with Edit for an Admin who isn’t a member of the project, and saves as them', async () => {
  rpc.list.mockResolvedValue(ok(history));
  rpc.save.mockResolvedValue(ok(viewOf([revision(3, 'saved', snapshot('# Crumb, by an Admin')), ...history.revisions])));
  const environment = <ProjectEnvironment projectId="crumb" projectName="Crumb" access={environmentAccess('admin', undefined)} proposesLibrary={false} scripts={<p data-scripts="">Approved scripts</p>} setup={<p>Join Crumb to see its Workspace setup.</p>} />;
  await act(async () => root.render(<ProjectSettingsPage projects={[]} loading={false} projectId="crumb" page="environment" atMenu={false} operations={[]} machines={[]}
    surfaces={{ contacts: null, environment, automations: null }}
    joinable={[{ projectId: 'crumb', name: 'Crumb', memberCount: 3 }]} onOpen={vi.fn()} onBack={vi.fn()} />));
  await settle();
  expect(document.querySelector('[data-settings-page="environment"] [data-current-revision]')?.getAttribute('data-current-revision')).toBe('2');
  expect(buttons('Edit')).toHaveLength(1);
  expect(buttons('Roll back')).toHaveLength(1);
  expect(buttons('Join project')).toHaveLength(0);
  await click('Edit');
  await type('How to work on this project', '# Crumb, by an Admin');
  await click('Next');
  await type('What changed', 'Admin edit');
  await click('Save');
  expect(rpc.save).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'crumb', expected: 2, summary: 'Admin edit' }));
  expect(rpc.propose).not.toHaveBeenCalled();

  // A Member keeps the project role's rule: a Lead saves, another role proposes, and someone outside reads.
  expect(environmentAccess('member', { allowed: [...DEFAULT_PROJECT_ROLES.lead.allowed] })).toBe('save');
  expect(environmentAccess('member', { allowed: [...DEFAULT_PROJECT_ROLES.engineer.allowed] })).toBe('propose');
  expect(environmentAccess('member', undefined)).toBe('read');
  expect(environmentAccess('owner', undefined)).toBe('save');
});
