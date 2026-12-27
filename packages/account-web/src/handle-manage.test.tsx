// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES, type ProjectRole } from '@gitspace/protocol/teams';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HandleContext, type HandleApi } from './handle.js';
import type * as HandleModule from './handle.js';
import { HandleRequestsMenu } from './handle-requests.js';
import { StackToasts } from './sidebar/stack-toast.js';
import { workspaceStatuses } from './workspace-statuses.js';

const calls = vi.hoisted(() => ({ read: vi.fn(), ask: vi.fn(), decide: vi.fn(), takeOver: vi.fn(), assign: vi.fn(), release: vi.fn(), members: vi.fn(), roles: vi.fn() }));
const viewerRole = vi.hoisted(() => ({ current: undefined as ProjectRole | undefined }));
vi.mock('./rpc-client.js', () => ({ rpcClient: {
  workspace: { handle: { read: calls.read, ask: calls.ask, decide: calls.decide, takeOver: calls.takeOver, assign: calls.assign, release: calls.release } },
  projects: { members: { list: calls.members } },
  projectRoles: { list: calls.roles },
} }));
// The viewer's role comes on the directory; each test sets it.
vi.mock('./handle.js', async (original) => {
  const actual = await original<typeof HandleModule>();
  return {
    ...actual,
    useViewerProjectRole: () => viewerRole.current,
    LiveHandleMenu: (props: { projectName: string; workspaceId: string; workspaceName: string; requestItems?: ReactNode; manageItems?: ReactNode }) =>
      <actual.HandleMenu {...props} holders={actual.useHandleHolders(props.workspaceId)} role={viewerRole.current} />,
  };
});

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NAMES: Readonly<Record<string, string>> = { 'principal-rina': 'Rina Okafor', 'principal-theo': 'Theo Lind', 'principal-juno': 'Juno Park' };
const handleApi = (principalId: string): HandleApi => ({
  principalId, viewerName: NAMES[principalId] ?? null, nameOf: (id) => id === principalId ? 'You' : NAMES[id] ?? 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [principalId], release: async () => [],
});
const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
const answered = (holders: readonly string[]) => ({ status: 'ok' as const, value: { workspaceId: 'w-review', projectId: 'p-crumb', holders: holders.map((principalId) => ({ principalId, since: '2026-12-01T00:00:00.000Z', via: 'claim' as const, by: null })), requests: [] } });
const item = (label: string) => document.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${label}"]`);
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

async function render(role: ProjectRole, holders: readonly string[]): Promise<void> {
  viewerRole.current = role;
  calls.read.mockResolvedValue(answered(holders));
  workspaceStatuses.receive({ type: 'status', projectId: 'p-crumb', workspaceId: 'w-review', status: idle, ...(holders.length ? { holders: [...holders] } : {}) });
  await act(() => root.render(<HandleContext.Provider value={handleApi('principal-me')}><StackToasts>
    <HandleRequestsMenu projectId="p-crumb" projectName="Crumb" workspaceId="w-review" workspaceName="Review" phase="plan" />
  </StackToasts></HandleContext.Provider>));
  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());
}

it('offers a Lead Take over and Release for each holder, telling them', async () => {
  await render(DEFAULT_PROJECT_ROLES.lead, ['principal-rina', 'principal-theo']);
  expect(item('Release Rina Okafor')).not.toBeNull();
  calls.takeOver.mockResolvedValue(answered(['principal-me']));
  await act(async () => item('Take over')!.click());
  expect(calls.takeOver).toHaveBeenCalledWith({ workspaceId: 'w-review' });
  expect(document.body.textContent).toContain('You took over Review from Rina Okafor, Theo Lind · they’re told');

  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());
  calls.release.mockResolvedValue(answered(['principal-rina']));
  await act(async () => item('Release Theo Lind')!.click());
  expect(calls.release).toHaveBeenCalledWith({ workspaceId: 'w-review', principalId: 'principal-theo' });
  expect(document.body.textContent).toContain('Theo Lind no longer holds Review · they’re told');
});

it('lets a Lead assign a member whose role may hold it, and says why another may not', async () => {
  await render(DEFAULT_PROJECT_ROLES.lead, ['principal-rina']);
  calls.members.mockResolvedValue({ status: 'ok', value: [
    { principalId: 'principal-rina', displayName: 'Rina Okafor', accountRole: 'member', roleId: 'designer', role: 'Designer', joinedVia: 'direct', addedBy: 'x', addedAt: 'x' },
    { principalId: 'principal-theo', displayName: 'Theo Lind', accountRole: 'member', roleId: 'engineer', role: 'Engineer', joinedVia: 'direct', addedBy: 'x', addedAt: 'x' },
    { principalId: 'principal-juno', displayName: 'Juno Park', accountRole: 'member', roleId: 'viewer', role: 'Viewer', joinedVia: 'direct', addedBy: 'x', addedAt: 'x' },
  ] });
  calls.roles.mockResolvedValue({ status: 'ok', value: (['engineer', 'viewer'] as const).map((id) => {
    const { allowed, ...role } = DEFAULT_PROJECT_ROLES[id];
    return { roleId: role.id, name: role.name, description: role.description, fixed: role.fixed, custom: role.custom, allowed: [...allowed], holders: 1 };
  }) });
  calls.assign.mockResolvedValue(answered(['principal-rina', 'principal-theo']));
  await act(async () => item('Assign…')!.click());
  expect(document.querySelector('[data-candidate="principal-rina"]')).toBeNull();
  expect(button('Assign Juno Park')!.disabled).toBe(true);
  expect(document.body.textContent).toContain('Juno Park’s project role in Crumb (Viewer) can\'t claim workspaces');
  await act(async () => button('Assign Theo Lind')!.click());
  expect(calls.assign).toHaveBeenCalledWith({ workspaceId: 'w-review', principalId: 'principal-theo' });
  expect(document.body.textContent).toContain('Theo Lind now holds Review · assigned by you; they’re told');
});

it('offers an Engineer none of them', async () => {
  await render(DEFAULT_PROJECT_ROLES.engineer, ['principal-rina']);
  expect(item('Take over')).toBeNull();
  expect(item('Assign…')).toBeNull();
  expect(item('Release Rina Okafor')).toBeNull();
  expect(item('Ask Rina Okafor for the handle')).not.toBeNull();
});
