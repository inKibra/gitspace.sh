// @vitest-environment happy-dom
import { SidebarProvider } from '@gitspace/ui';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppSidebar, type SidebarWorkspace } from './AppSidebar.js';
import { HandleProvider, useHandle } from './handle.js';
import { matches, rowItem } from './sidebar/rows.js';
import type * as Synchronization from './SynchronizationProvider.js';
import type { Viewer } from './SynchronizationProvider.js';

const stamp = '2026-11-01T00:00:00.000Z';
const project = { name: 'Crumb', lifecycle: 'active', repositoryReference: null, baseBranch: 'develop', role: null, source: null, revision: 1, remote: null, archivedAt: null, updatedAt: stamp };
// `solo` comes from a worker that sends no role; `team` sends the viewer's Contributor role.
const contributor = DEFAULT_PROJECT_ROLES.contributor;
const directory = { projects: [{ ...project, id: 'solo' }, { ...project, id: 'team', viewerRole: { id: contributor.id, name: contributor.name, allowed: [...contributor.allowed] } }] };
const owner: Viewer = { principalId: 'principal-me', accountRole: 'owner', owner: { principalId: 'principal-me', name: 'Me' }, team: null };
/** Who `useViewer` answers, and the account's people `people.list` answers. */
const session: { viewer: Viewer; people: readonly { principalId: string; displayName: string | null; email: string | null; bot: null }[] } = { viewer: owner, people: [] };
vi.mock('./SynchronizationProvider.js', async (importOriginal) => ({
  ...await importOriginal<typeof Synchronization>(),
  useViewer: () => session.viewer,
  useAccountDirectorySnapshot: () => ({ value: directory }),
}));
vi.mock('./rpc-client.js', () => ({ rpcClient: { people: { list: async () => ({ status: 'ok', value: session.people }) } } }));

let root: Root;
let container: HTMLDivElement;
// happy-dom has no Web Animations; the sidebar's scroll area asks for them.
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
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  session.viewer = owner;
  session.people = [];
});

const asking = { primaryColor: 'orange' as const, agents: { green: 0, blue: 0, orange: 1, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
const free = (projectId: string): SidebarWorkspace => ({ id: `${projectId}-free`, projectId, name: 'free', branch: 'free', closedAt: null, summary: { closedAt: null, holder: { kind: 'cloud' }, status: asking, freshness: 'fresh', handleHolders: [] } });

function Probe() {
  const handle = useHandle();
  return <>{['solo', 'team'].map((projectId) => {
    const item = rowItem(free(projectId), undefined, handle);
    return <p key={projectId} data-project={projectId}>{`${String(handle?.mayAssign(projectId))} ${matches(item, 'needs-you') ? 'needs-you' : 'waiting'}`}</p>;
  })}</>;
}

it('a project whose directory sends no role (a solo account, an older worker) may assign: its free asking row still needs the viewer', async () => {
  await act(() => root.render(<HandleProvider><Probe /></HandleProvider>));
  const line = (projectId: string) => container.querySelector(`[data-project="${projectId}"]`)?.textContent;
  expect(line('solo')).toBe('true needs-you');
  expect(line('team')).toBe('false waiting');
});

/** The sidebar footer's name, the people read. */
async function footerName(): Promise<string | null | undefined> {
  await act(async () => root.render(<HandleProvider><SidebarProvider persist={false}><AppSidebar view="agent" onView={() => undefined} selected={null} projects={[]} machines={[]} onSelectWorkspace={() => undefined} /></SidebarProvider></HandleProvider>));
  await act(async () => undefined);
  return container.querySelector('[aria-label="Open user menu"]')?.textContent;
}

it('names the signed-in Member in the sidebar footer, not the Owner whose profile the account settings carry', async () => {
  session.viewer = { principalId: 'p-mina', accountRole: 'member', owner: { principalId: 'p-owner', name: 'RC Tester' }, team: null };
  session.people = [{ principalId: 'p-owner', displayName: null, email: null, bot: null }, { principalId: 'p-mina', displayName: null, email: 'mina@riverbend-bakery.example', bot: null }];
  const name = await footerName();
  expect(name).toContain('mina@riverbend-bakery.example');
  expect(name).not.toContain('RC Tester');
});

it('names the Owner in the sidebar footer by the account profile', async () => {
  session.viewer = { principalId: 'p-owner', accountRole: 'owner', owner: { principalId: 'p-owner', name: 'RC Tester' }, team: null };
  session.people = [{ principalId: 'p-owner', displayName: null, email: null, bot: null }];
  expect(await footerName()).toContain('RC Tester');
});
