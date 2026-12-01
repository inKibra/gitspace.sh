// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PersonView, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES, type AccountRole } from '@gitspace/protocol/teams';
import { BotsSection } from './bots.js';

const rpc = vi.hoisted(() => ({ roles: vi.fn(), getPerson: vi.fn(), create: vi.fn(), steppedCreate: vi.fn(), stepUpRpcClient: vi.fn(), requestStepUp: vi.fn(), withPasskey: vi.fn() }));
vi.mock('../rpc-client.js', () => ({
  rpcClient: { projectRoles: { list: rpc.roles }, people: { get: rpc.getPerson }, bots: { create: rpc.create } },
  stepUpRpcClient: rpc.stepUpRpcClient,
}));
vi.mock('../passkeys.js', () => ({ requestStepUp: rpc.requestStepUp }));

const stamp = '2026-11-01T00:00:00.000Z';
const person = (principalId: string, displayName: string, accountRole: AccountRole, extra: Partial<PersonView> = {}): PersonView => ({
  principalId, kind: 'person', displayName, email: `${principalId}@crumbco.example`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null, ...extra,
});
const theo = person('theo', 'Theo Park', 'admin');
const maya = person('maya', 'Maya Chen', 'owner');
const rina = person('rina', 'Rina Ortiz', 'member');
const releaseBot: PersonView = { ...person('b-release', 'Release bot', 'member'), kind: 'bot', email: null, passkeys: 0, bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: 'theo', name: 'Theo Park' }, blocked: null } };
const roleView = (id: keyof typeof DEFAULT_PROJECT_ROLES): ProjectRoleView => {
  const role = DEFAULT_PROJECT_ROLES[id];
  return { roleId: role.id, name: role.name, description: role.description, fixed: role.fixed, custom: false, allowed: [...role.allowed], holders: 0 };
};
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
  rpc.roles.mockResolvedValue(ok([roleView('lead'), roleView('engineer'), roleView('contributor')]));
  // Theo is an Engineer in Crumb and in no other project.
  rpc.getPerson.mockResolvedValue(ok({ person: theo, projects: [{ projectId: 'crumb', project: 'Crumb', roleId: 'engineer', role: 'Engineer', joinedVia: 'direct' }] }));
  rpc.withPasskey.mockResolvedValue('proof-1');
  rpc.requestStepUp.mockImplementation(async (action: unknown) => ({ action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: rpc.withPasskey, withRecoveryKey: vi.fn() }));
  rpc.stepUpRpcClient.mockReturnValue({ bots: { create: rpc.steppedCreate } });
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
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((entry) => entry.textContent?.trim() === text);
const option = (text: string) => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].findLast((entry) => entry.textContent === text);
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

it('lists each bot with its handle, sponsor and purpose, and refuses Create bot to a Member', async () => {
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="rina" role="member" projects={projects} onChanged={() => {}} />));
  expect(document.body.querySelector('[data-bot-row="b-release"]')?.textContent).toBe('Release botBotrelease-bot');
  expect(document.body.textContent).toContain('Sponsored by Theo Park · Cuts releases');
  expect(document.body.querySelector('[data-person-row]')).toBeNull();
  expect(button('Create bot')?.closest('[data-refused]')?.getAttribute('data-refused')).toBe('Your account role (Member) can\'t manage bots');
});

it('creates a bot: suggests its handle, takes only an Owner or Admin as sponsor, offers roles within the creator’s own, and confirms with a passkey naming handle and sponsor', async () => {
  const onChanged = vi.fn();
  rpc.steppedCreate.mockImplementation(async (input: { handle: string }) => ok({ ...releaseBot, principalId: 'b-deps', displayName: 'Deps', bot: { handle: input.handle, description: '', sponsor: { principalId: 'maya', name: 'Maya Chen' }, blocked: null } }));
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="theo" role="admin" projects={projects} onChanged={onChanged} />));
  await click(button('Create bot'));
  await type('Name', 'Release');
  await click(button('Next'));
  expect(alert()).toBe('release-bot is taken: pick another');
  await type('Name', 'Deps');
  await click(button('Next'));
  // Rina is a Member: she can't sponsor. Theo (the viewer) is picked; Maya is chosen instead.
  const rinaCard = document.body.querySelector<HTMLButtonElement>('[data-choice="rina"]');
  expect(rinaCard?.disabled).toBe(true);
  expect(rinaCard?.textContent).toContain('A bot’s sponsor must be an Admin or Owner: Rina Ortiz is a Member');
  expect(document.body.querySelector('[data-choice="b-release"]')).toBeNull();
  await click(document.body.querySelector<HTMLButtonElement>('[data-choice="maya"]'));
  await click(button('Next'));
  // Theo is in Crumb only, as an Engineer: Lead is above his own role.
  expect(document.body.querySelector('[data-project-pick="ledger"]')).toBeNull();
  await click(document.body.querySelector<HTMLElement>('[aria-label="Project role in Crumb"]'));
  expect(option('Lead')?.hasAttribute('data-disabled')).toBe(true);
  await click(option('Engineer'));
  await click(button('Next'));
  expect(document.body.textContent).toContain('Sponsor: Maya Chen');
  expect(document.body.textContent).toContain('Projects: Engineer in Crumb');
  expect(rpc.requestStepUp).toHaveBeenCalledWith({ purpose: 'bot.create', targets: ['deps-bot', 'maya'] });
  await click(button('Create bot with passkey'));
  expect(rpc.stepUpRpcClient).toHaveBeenCalledWith('proof-1');
  expect(rpc.steppedCreate).toHaveBeenCalledWith({ name: 'Deps', handle: 'deps-bot', description: '', sponsorId: 'maya', projects: [{ projectId: 'crumb', roleId: 'engineer' }] });
  expect(rpc.create).not.toHaveBeenCalled();
  expect(document.body.querySelector('[data-flow-success]')?.textContent).toContain('Deps (deps-bot) is on the team');
  expect(onChanged).toHaveBeenCalledOnce();
});

it('opens Create bot named after a legacy API client for an Owner or Admin, and drops the name from the address when closed; a Member gets no dialog', async () => {
  window.history.replaceState(null, '', '/settings?page=people&new-bot=Release+CI');
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="rina" role="member" projects={projects} onChanged={() => {}} />));
  expect(document.body.querySelector('[data-flow="create-bot"]')).toBeNull();
  await act(() => root.unmount());
  root = createRoot(container);
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="theo" role="admin" projects={projects} onChanged={() => {}} />));
  await settle();
  const field = (label: string) => [...document.body.querySelectorAll('label')].find((candidate) => candidate.lastElementChild?.textContent === label)?.parentElement?.querySelector('input')?.value;
  expect(document.body.querySelector('[data-flow="create-bot"]')).not.toBeNull();
  expect(field('Name')).toBe('Release CI');
  expect(field('Handle')).toBe('release-ci-bot');
  await click(button('Cancel'));
  expect(document.body.querySelector('[data-flow="create-bot"]')).toBeNull();
  expect(new URLSearchParams(window.location.search).get('new-bot')).toBeNull();
  expect(new URLSearchParams(window.location.search).get('page')).toBe('people');
});

it('opens a bot’s own pages for an Owner or Admin, and refuses a Member', async () => {
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="rina" role="member" projects={projects} onChanged={() => {}} />));
  expect(document.body.querySelector('[data-bot-open="b-release"]')?.closest('[data-refused]')?.getAttribute('data-refused')).toBe('Your account role (Member) can\'t manage bots');
  await act(() => root.render(<BotsSection people={[maya, theo, rina, releaseBot]} viewerId="theo" role="admin" projects={projects} onChanged={() => {}} />));
  const open = document.body.querySelector<HTMLAnchorElement>('a[data-bot-open="b-release"]');
  expect(new URL(open?.href ?? '').search).toBe('?page=profile&bot=b-release');
  await click(open);
  expect(window.location.pathname).toBe('/settings');
  expect(new URLSearchParams(window.location.search).get('bot')).toBe('b-release');
});
