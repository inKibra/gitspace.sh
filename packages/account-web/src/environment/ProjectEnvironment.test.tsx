// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EnvironmentRevision, EnvironmentRevisionsView, EnvironmentSnapshot } from '@gitspace/protocol/environment-revisions';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { ProjectEnvironment, type EnvironmentAccess } from './ProjectEnvironment.js';

const rpc = vi.hoisted(() => ({ list: vi.fn(), save: vi.fn(), rollBack: vi.fn(), propose: vi.fn(), approve: vi.fn(), decline: vi.fn(), members: vi.fn() }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: {
    environment: { revisions: { list: rpc.list, save: rpc.save, rollBack: rpc.rollBack, propose: rpc.propose, approve: rpc.approve, decline: rpc.decline } },
    projects: { members: { list: rpc.members } },
  },
}));

const ok = <T,>(value: T) => ({ status: 'ok', value });
const snapshot = (instructions: string, origins: string[] = []): EnvironmentSnapshot => ({ instructions, profiles: [], browser: { origins } });
const revision = (n: number, state: EnvironmentRevision['state'], snap: EnvironmentSnapshot, extra: Partial<EnvironmentRevision> = {}): EnvironmentRevision => ({
  n, state, baseN: null, snapshot: snap, summary: `Change ${n}`, by: 'maya', via: null, at: Date.UTC(2026, 10, n), source: 'lead', decidedBy: null, decidedAt: null, declineReason: null, ...extra,
});
const ONE = snapshot('# How to work on Crumb\n- Run `bun test`\n- Fixtures live in fixtures/', ['app.crumb.test']);
const TWO = snapshot('# How to work on Crumb\n- Run `bun run test`\n- Fixtures live in fixtures/', ['app.crumb.test']);
const viewOf = (revisions: EnvironmentRevision[]): EnvironmentRevisionsView => ({
  current: revisions.find((entry) => entry.state === 'saved') ?? null, revisions, importState: 'pending', lifecycleRetiredAt: null,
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
async function render(access: EnvironmentAccess, view: EnvironmentRevisionsView = history) {
  rpc.list.mockResolvedValue(ok(view));
  await act(async () => root.render(<ProjectEnvironment projectId="crumb" projectName="Crumb" access={access} setup={<p data-setup="">Base space setup</p>} />));
  await settle();
}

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
  expect(rpc.save).toHaveBeenCalledWith({ projectId: 'crumb', expected: 2, summary: 'Name the database secret', snapshot: { ...TWO, instructions: `${TWO.instructions}\n- Use DATABASE_URL`, browser: { origins: ['app.crumb.test', '*.crumb.dev'] } } });
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Revision 3 is current');
});

it('sends a member’s change as a proposal', async () => {
  await render('propose');
  rpc.propose.mockResolvedValue(ok(viewOf([revision(3, 'proposed', TWO, { baseN: 2 }), ...history.revisions])));
  await click('Propose a change');
  await type('PATH entries', 'node_modules/.bin');
  await click('Next');
  await type('What changed', 'Local binaries on PATH');
  await click('Propose');
  expect(rpc.propose).toHaveBeenCalledWith({ projectId: 'crumb', summary: 'Local binaries on PATH', snapshot: { ...TWO, terminal: { path: ['node_modules/.bin'] } } });
  expect(rpc.save).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Proposed as revision 3');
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
  await act(async () => root.render(<ProjectEnvironment projectId="crumb" projectName="Crumb" access="save" setup={<p data-setup="">Base space setup</p>} />));
  await settle();
  expect(alert()).toBeTruthy();
  expect(document.querySelector('[data-setup]')).not.toBeNull();
  expect(buttons('Retry')).toHaveLength(1);
});
