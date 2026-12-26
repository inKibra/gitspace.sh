// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuditRow, PersonView } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { Viewer } from '../SynchronizationProvider.js';
import { AuditLogPage, exportAudit } from './audit.js';

const rpc = vi.hoisted(() => ({ people: vi.fn(), list: vi.fn(), export: vi.fn() }));
const session = vi.hoisted(() => {
  const state: { viewer: Viewer | null } = { viewer: null };
  return state;
});
vi.mock('../rpc-client.js', () => ({ rpcClient: { people: { list: rpc.people }, audit: { list: rpc.list, export: rpc.export } } }));
vi.mock('../SynchronizationProvider.js', () => ({ useViewer: () => session.viewer }));

const stamp = '2026-11-01T00:00:00.000Z';
const person = (principalId: string, displayName: string, accountRole: AccountRole, extra: Partial<PersonView> = {}): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@studio.example.com`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null, ...extra,
});
const people = [person('ada', 'Ada Vance', 'owner'), person('ben', 'Ben Ortiz', 'admin'), person('cleo', 'Cleo Park', 'member', { status: 'removed' })];
const projects = [{ id: 'crumb', name: 'Crumb' }, { id: 'docs', name: 'Docs' }];
const row = (id: number, extra: Partial<AuditRow>): AuditRow => ({
  id, at: stamp, actorId: 'ada', actor: 'Ada Vance', via: null, group: 'team', action: 'person.role', projectId: null, workspaceId: null, subject: null, confirmedWith: null, text: 'Changed something', redacted: false, outcome: 'done', ...extra,
});
const ok = <T,>(value: T) => ({ status: 'ok', value });

let root: Root;
let container: HTMLDivElement;
let animations: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animations = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(rpc)) mock.mockReset();
  rpc.people.mockResolvedValue(ok(people));
  window.history.replaceState(null, '', '/settings?page=audit');
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animations) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

async function open(viewerId: string, role: AccountRole) {
  session.viewer = { principalId: viewerId, accountRole: role, owner: { principalId: 'ada', name: 'Ada Vance' }, team: null };
  await act(async () => root.render(<AuditLogPage projects={projects} heading={{ kicker: 'Team', title: 'Audit log' }} />));
}
const click = (element: Element | null | undefined) => act(async () => { if (element instanceof HTMLElement) element.click(); });
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => entry.textContent?.trim() === text);
const entry = (id: number) => document.body.querySelector(`[data-item="${id}"]`);
const option = (text: string) => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].findLast((entry) => entry.textContent === text);
const trigger = (label: string) => document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const lastFilter = () => rpc.list.mock.calls.at(-1)?.[0]?.filter;

it('filters the log by person, kind, project, date range and text, and clears them', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 30, 15));
  rpc.list.mockResolvedValue(ok({ entries: [row(1, {})], cursor: null }));
  await open('ada', 'owner');
  expect(lastFilter()).toEqual({});
  await click(trigger('Person'));
  await click(option('Ben Ortiz'));
  expect(lastFilter()).toEqual({ actor: 'ben' });
  await click(trigger('Person'));
  await click(option('Any person'));
  expect(lastFilter()).toEqual({ anyPerson: true });
  await click(button('Phase'));
  expect(lastFilter()).toEqual({ anyPerson: true, group: 'phase' });
  await click(trigger('Where'));
  await click(option('Team-wide only'));
  expect(lastFilter()).toMatchObject({ projectId: null });
  // The project is picked at the top and kept in the address; what is team-wide is in none, so that filter goes.
  await click(trigger('Project: All projects'));
  await click([...document.body.querySelectorAll('[role="menuitemradio"]')].find((entry) => entry.textContent?.includes('Docs')));
  expect(lastFilter()).toMatchObject({ projectId: 'docs' });
  expect(new URLSearchParams(window.location.search).get('for')).toBe('docs');
  expect(trigger('Where')).toBeNull();
  await click(trigger('Date range'));
  await click(option('Last 7 days'));
  expect(lastFilter()).toMatchObject({ from: new Date(2026, 10, 24).toISOString() });
  const search = document.body.querySelector<HTMLInputElement>('input[placeholder="Search what happened"]');
  if (!search) throw new Error('No search field');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'checkout ');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(lastFilter()).toEqual({ anyPerson: true, group: 'phase', projectId: 'docs', from: new Date(2026, 10, 24).toISOString(), text: 'checkout' });
  expect(document.body.querySelector('[data-audit-filters]')?.textContent).toContain('any person · Phase · Docs · Last 7 days · “checkout”');
  await click(button('Clear filters'));
  expect(lastFilter()).toEqual({});
  vi.useRealTimers();
});

it('shows an Admin a project they are not in as a hidden row, in the list and its panel, and a removed person by their kept name', async () => {
  rpc.list.mockResolvedValue(ok({ entries: [
    row(2, { actorId: null, actor: '', group: 'prompt', action: 'prompt.submit', projectId: 'crumb', text: 'Activity in Crumb, a project you’re not in', redacted: true }),
    row(1, { actorId: 'cleo', actor: 'Cleo Park', via: 'Claude Code', text: 'Connected Claude Code', outcome: 'unknown' }),
  ], cursor: null }));
  await open('ben', 'admin');
  expect(document.body.querySelector('[data-audit-row="2"]')?.hasAttribute('data-redacted')).toBe(true);
  expect(entry(2)?.textContent).toContain('Hidden');
  expect(entry(2)?.textContent).toContain('Prompt · Crumb');
  expect(entry(2)?.querySelector('[data-audit-who]')?.textContent).toBe('Hidden');
  await click(entry(2));
  expect(container.textContent).toContain('You’re not in this project.');
  expect([...document.body.querySelectorAll('button')].filter((candidate) => candidate.textContent?.startsWith('Everything by'))).toEqual([]);
  expect(entry(1)?.querySelector('[data-user-name="cleo"]')?.textContent).toBe('Cleo ParkRemoved');
  expect(entry(1)?.textContent).toContain('via Claude Code');
  expect(entry(1)?.querySelector('[data-outcome="unknown"]')?.textContent).toContain('outcome unknown');
  expect(entry(2)?.querySelector('[data-outcome]')).toBeNull();
});

it('says everything about an entry in its panel, and from there shows only that person’s', async () => {
  rpc.list.mockResolvedValue(ok({ entries: [row(3, { actorId: 'ben', actor: 'Ben Ortiz', projectId: 'docs', group: 'approval', text: 'Approved a script', confirmedWith: 'passkey', outcome: 'unknown' })], cursor: null }));
  await open('ada', 'owner');
  await click(entry(3));
  expect(container.textContent).toContain('With a passkey');
  expect(container.textContent).toContain('GitSpace asked for this and never heard whether it finished.');
  await click(button('Everything in Docs'));
  expect(lastFilter()).toEqual({ projectId: 'docs' });
  // The panel gives way to the list it filtered, which it covers on a phone; the project stays picked.
  expect(button('Everything by Ben Ortiz')).toBeUndefined();
  await click(entry(3));
  await click(button('Everything by Ben Ortiz'));
  expect(button('Everything by Ben Ortiz')).toBeUndefined();
  expect(lastFilter()).toEqual({ actor: 'ben', projectId: 'docs' });
});

it('counts a project in the address that the viewer doesn’t see as none', async () => {
  rpc.list.mockResolvedValue(ok({ entries: [], cursor: null }));
  window.history.replaceState(null, '', '/settings?page=audit&for=vault');
  await open('ben', 'admin');
  expect(lastFilter()).toEqual({});
  expect(trigger('Where')).not.toBeNull();
  expect(container.textContent).not.toContain('vault');
});

it('names the viewer as you, and lists a removed person in the person filter', async () => {
  rpc.list.mockResolvedValue(ok({ entries: [row(3, {})], cursor: null }));
  await open('ada', 'owner');
  expect(entry(3)?.querySelector('[data-user-name="ada"]')?.textContent).toBe('Ada Vance (you)');
  await click(trigger('Person'));
  expect(option('Cleo Park (removed)')).toBeDefined();
});

it('marks a change confirmed with a passkey or the recovery key, and nothing for one that took no step-up', async () => {
  rpc.list.mockResolvedValue(ok({ entries: [row(3, { confirmedWith: 'passkey' }), row(2, { confirmedWith: 'recovery-key' }), row(1, {})], cursor: null }));
  await open('ada', 'owner');
  const text = (id: number) => entry(id)?.textContent ?? '';
  expect(text(3)).toContain('confirmed with a passkey');
  expect(text(2)).toContain('confirmed with the recovery key');
  expect(text(1)).not.toContain('confirmed');
});

it('tells a Member they cannot read the log and never asks for it', async () => {
  await open('cleo', 'member');
  expect(container.textContent).toContain('Your team role (Member) can\'t read the audit log.');
  expect(rpc.list).not.toHaveBeenCalled();
});

it('reads an export part by part until the cursor ends, joining CSV parts and merging JSON rows', async () => {
  const filter = { group: 'team' as const };
  rpc.export
    .mockResolvedValueOnce(ok({ format: 'csv', body: 'at,actor\n1,Ada', rows: 1, cursor: { after: 9, exported: 1 }, truncated: false }))
    .mockResolvedValueOnce(ok({ format: 'csv', body: '2,Ben', rows: 1, cursor: { after: 4, exported: 2 }, truncated: false }))
    .mockResolvedValueOnce(ok({ format: 'csv', body: '3,Cleo', rows: 1, cursor: null, truncated: true }));
  expect(await exportAudit(filter, 'csv')).toEqual({ body: 'at,actor\n1,Ada\n2,Ben\n3,Cleo', rows: 3, truncated: true });
  expect(rpc.export.mock.calls.map(([input]) => input.cursor)).toEqual([null, { after: 9, exported: 1 }, { after: 4, exported: 2 }]);
  expect(rpc.export.mock.calls.every(([input]) => input.filter === filter)).toBe(true);
  rpc.export
    .mockResolvedValueOnce(ok({ format: 'json', body: '[{"id":2}]', rows: 1, cursor: { after: 2, exported: 1 }, truncated: false }))
    .mockResolvedValueOnce(ok({ format: 'json', body: '[{"id":1}]', rows: 1, cursor: null, truncated: false }));
  const json = await exportAudit(filter, 'json');
  expect(JSON.parse(json.body)).toEqual([{ id: 2 }, { id: 1 }]);
});

it('exports the filtered view from the page as a file', async () => {
  rpc.list.mockResolvedValue(ok({ entries: [], cursor: null }));
  rpc.export.mockResolvedValue(ok({ format: 'json', body: '[]', rows: 0, cursor: null, truncated: false }));
  const created = vi.fn(() => 'blob:audit');
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() }));
  await open('ada', 'owner');
  expect(container.textContent).toContain('Nothing recorded yet.');
  await click(button('Prompt'));
  await click(button('Export…'));
  await click(document.body.querySelector('[data-choice="json"]'));
  await click([...document.body.querySelectorAll<HTMLButtonElement>('[data-flow="export-audit"] button')].find((entry) => entry.textContent === 'Export'));
  expect(rpc.export).toHaveBeenCalledWith({ filter: { group: 'prompt' }, format: 'json', cursor: null });
  expect(created).toHaveBeenCalledTimes(1);
  expect(document.body.querySelector('[data-flow="export-audit"]')?.textContent).toContain('Exported 0 rows');
});
