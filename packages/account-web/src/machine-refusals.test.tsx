// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountDirectorySnapshotSchema } from '@gitspace/protocol/account-directory';
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import { RuntimeMachineIdSchema, RuntimeSnapshotSchema } from '@gitspace/protocol-runtime';
import { RuntimeServiceMachineSchema, RuntimeServiceSchema } from '@gitspace/protocol-runtime/services';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { ServiceFrameView, WorkspaceServicesContext } from './blocks/InteractiveFrames.js';
import { HandleProvider } from './handle.js';
import { MachineRefusalsContext, machineRefusals } from './machine-refusals.js';
import { RuntimeServices } from './RuntimeServices.js';
import { workspaceStatuses } from './workspace-statuses.js';

const rpc = vi.hoisted(() => ({ services: vi.fn(), serviceShares: vi.fn(), people: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { runtime: { services: rpc.services }, environment: { serviceShares: rpc.serviceShares }, people: { list: rpc.people } } }));
const account = vi.hoisted((): { directory: unknown } => ({ directory: undefined }));
vi.mock('./SynchronizationProvider.js', () => ({
  useAccountDirectorySnapshot: () => ({ value: account.directory }),
  useViewer: () => ({ principalId: 'p-maya', accountRole: 'member', owner: { principalId: 'p-owner', name: 'Owner' } }),
}));

const STAMP = '2026-12-20T09:00:00.000Z';
const NAMES: Record<string, string> = { 'p-maya': 'Maya', 'p-theo': 'Theo', 'p-mina': 'Mina' };
const machine = (id: string, owner?: string) => ({
  id, label: id, state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null, ...(owner === undefined ? {} : { owner }),
});
/** Riverbend Bakery with one workspace, Rye menu, a team machine and Maya's and Mina's own; the viewer has `role` there. */
const directory = (role: keyof typeof DEFAULT_PROJECT_ROLES) => accountDirectorySnapshotSchema.parse({
  projects: [{ id: 'bakery', revision: 1, name: 'Riverbend Bakery', repositoryReference: null, baseBranch: 'main', lifecycle: 'active', archivedAt: null, updatedAt: STAMP, viewerRole: { id: role, name: DEFAULT_PROJECT_ROLES[role].name, allowed: [...DEFAULT_PROJECT_ROLES[role].allowed] } }],
  workspaces: [{ id: 'rye', projectId: 'bakery', kind: 'worktree', name: 'Rye menu', branch: 'rye', phase: 'code', sourceKind: 'base', sourceRef: 'main', lifecycle: 'active', goalId: null, revision: 1, archivedAt: null, createdAt: STAMP, updatedAt: STAMP }],
  placements: [], machines: [machine('team-mac'), machine('maya-laptop', 'p-maya'), machine('mina-laptop', 'p-mina')], projectRevisions: {},
});
const viewer = { principalId: 'p-maya', accountRole: 'member' as const, nameOf: (id: string) => id === 'p-maya' ? 'You' : NAMES[id] ?? 'Someone' };
const answers = (role: keyof typeof DEFAULT_PROJECT_ROLES, workspaceId: string, holders: string[]) => {
  const refusals = machineRefusals(directory(role), viewer, workspaceId, holders);
  return { change: refusals.change, start: ['team-mac', 'maya-laptop', 'mina-laptop'].map(refusals.start), letGo: ['team-mac', 'maya-laptop', 'mina-laptop'].map(refusals.letGo) };
};
const MINAS = 'mina-laptop is Mina’s own computer: it joins only workspaces Mina holds, and starts nothing in any other. Mina can claim this one, or use a team machine.';

it('says why, as the server does: the handle for every machine, and its owner’s for someone’s own computer', () => {
  const free = 'Rye menu is free: claim it first', held = 'Theo holds Rye menu: ask for the handle';
  expect(answers('engineer', 'rye', [])).toEqual({ change: free, start: [free, free, free], letGo: [free, null, free] });
  expect(answers('lead', 'rye', ['p-theo'])).toEqual({ change: held, start: [held, held, held], letGo: [held, null, held] });
  expect(answers('engineer', 'rye', ['p-maya'])).toEqual({ change: null, start: [null, null, MINAS], letGo: [null, null, null] });
  expect(answers('engineer', 'rye', ['p-maya', 'p-mina'])).toEqual({ change: null, start: [null, null, null], letGo: [null, null, null] });
  // The project's own space, while free, is for whoever edits the project's settings.
  expect(answers('lead', 'bakery', [])).toEqual({ change: null, start: [null, null, MINAS], letGo: [null, null, null] });
  expect(answers('engineer', 'bakery', []).change).toBe('Riverbend Bakery is free: claim it first');
  // A workspace the directory does not have yet: the server decides.
  expect(answers('viewer', 'elsewhere', []).change).toBeNull();
});

it('says who may run checks and open a terminal: a holder, and on a machine not their own an Owner or Admin', () => {
  const refusals = (accountRole: 'owner' | 'member', holders: string[], role: keyof typeof DEFAULT_PROJECT_ROLES = 'engineer') => {
    const { drive, terminal } = machineRefusals(directory(role), { ...viewer, accountRole }, 'rye', holders);
    return { drive, terminal: ['team-mac', 'maya-laptop', 'mina-laptop'].map(terminal) };
  };
  const role = 'Your team role (Member) can\'t manage team machines and browsers', held = 'Theo holds Rye menu: ask for the handle';
  expect(refusals('member', ['p-maya'])).toEqual({ drive: null, terminal: [role, null, role] });
  expect(refusals('member', ['p-theo'])).toEqual({ drive: held, terminal: [role, held, role] });
  expect(refusals('owner', ['p-theo'])).toEqual({ drive: held, terminal: [held, held, held] });
  expect(refusals('owner', ['p-maya'])).toEqual({ drive: null, terminal: [null, null, null] });
  expect(refusals('owner', []).drive).toBe('Rye menu is free: claim it to prompt');
  expect(refusals('member', ['p-maya'], 'viewer').drive).toContain('Your project role in Riverbend Bakery');
  // Only a free workspace, and only for a role that may claim it, is there to take.
  const free = (role: keyof typeof DEFAULT_PROJECT_ROLES, holders: string[]) => machineRefusals(directory(role), viewer, 'rye', holders).free;
  expect([free('engineer', []), free('viewer', []), free('engineer', ['p-theo']), free('engineer', ['p-maya'])]).toEqual([true, false, false, false]);
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container); rpc.serviceShares.mockResolvedValue({ status: 'error', error: new Error('unused') }); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const holds = (...holders: string[]) => act(async () => workspaceStatuses.receive({ type: 'status', projectId: 'bakery', workspaceId: 'rye', status: emptyWorkspaceStatus, ...(holders.length ? { holders } : {}) }));
/** The buttons that can be pressed now. */
const offered = () => [...container.querySelectorAll('button')].filter((button) => !button.disabled).map((button) => button.textContent);
const provide = (children: React.ReactNode) => act(async () => root.render(
  <MachineRefusalsContext.Provider value={(workspaceId, holders) => machineRefusals(directory('engineer'), viewer, workspaceId, holders)}>{children}</MachineRefusalsContext.Provider>,
));
const service = (state: 'ready' | 'stopped') => ({ name: 'web', source: 'declared', terminalName: 'web', state, url: null, machineUrl: null, ports: [] });

const services = <RuntimeServices snapshot={RuntimeSnapshotSchema.parse({ version: 1, projectId: 'bakery', workspaceId: 'rye', cursor: 0, conversations: [], attachments: [], tasks: [], questions: [], documents: {} })} machines={[]} />;
beforeEach(() => {
  const listed = RuntimeServiceMachineSchema.parse({ machineId: 'team-mac', attachmentId: 'checkout-team-mac', generation: 1, available: true, error: null, services: [service('stopped')] });
  rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [listed] } });
});

it('refuses nothing in a team of one, whose bots and invitations are no second person', async () => {
  account.directory = directory('engineer');
  const person = (principalId: string, kind: 'person' | 'bot', status: 'active' | 'invited') => ({ principalId, kind, status, displayName: NAMES[principalId] ?? principalId, email: null, bot: null });
  const alone = [person('p-maya', 'person', 'active'), person('release-bot', 'bot', 'active'), person('p-mina', 'person', 'invited')];
  await holds('p-theo');
  rpc.people.mockResolvedValue({ status: 'ok', value: alone });
  await act(async () => root.render(<HandleProvider key="alone">{services}</HandleProvider>));
  expect(offered()).toEqual(['Refresh', 'Start all', 'Start', 'Logs']);
  rpc.people.mockResolvedValue({ status: 'ok', value: [...alone, person('p-theo', 'person', 'active')] });
  await act(async () => root.render(<HandleProvider key="together">{services}</HandleProvider>));
  expect(offered()).toEqual(['Refresh', 'Logs']);
  expect(container.textContent).toContain('Theo holds Rye menu: ask for the handle');
});

it('the Services tab offers what the viewer may do, says why not, and follows the handle', async () => {
  await holds('p-theo');
  await provide(services);
  expect(offered()).toEqual(['Refresh', 'Logs']);
  expect(container.textContent).toContain('Theo holds Rye menu: ask for the handle');
  await holds('p-maya');
  expect(offered()).toEqual(['Refresh', 'Start all', 'Start', 'Logs']);
  expect(container.textContent).not.toContain('ask for the handle');
  await holds();
  expect(offered()).toEqual(['Refresh', 'Logs']);
  expect(container.textContent).toContain('Rye menu is free: claim it first');
});

it('a service shown in the conversation starts only for who may start it, and its computer’s owner may always stop it', async () => {
  const show = (machineId: string, state: 'ready' | 'stopped') => {
    const shown = { machineId: RuntimeMachineIdSchema.parse(machineId), attachmentId: 'checkout', generation: 1, available: true, service: RuntimeServiceSchema.parse(service(state)) };
    return provide(<WorkspaceServicesContext.Provider value={{ spaceId: 'rye', list: async () => [shown], act: async () => [shown] }}><ServiceFrameView service="web" /></WorkspaceServicesContext.Provider>);
  };
  await holds('p-theo');
  await show('team-mac', 'stopped');
  expect(offered()).not.toContain('Start service');
  expect(container.textContent).toContain('Theo holds Rye menu: ask for the handle');
  await show('maya-laptop', 'ready');
  expect(offered()).toContain('Stop');
  await holds('p-maya');
  await show('mina-laptop', 'stopped');
  expect(offered()).not.toContain('Start service');
  expect(container.textContent).toContain(MINAS);
});
