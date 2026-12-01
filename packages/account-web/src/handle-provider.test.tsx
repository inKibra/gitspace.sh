// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SidebarWorkspace } from './AppSidebar.js';
import { HandleProvider, useHandle } from './handle.js';
import { matches, rowItem } from './sidebar/rows.js';

const stamp = '2026-11-01T00:00:00.000Z';
const project = { name: 'Crumb', lifecycle: 'active', repositoryReference: null, baseBranch: 'develop', role: null, source: null, revision: 1, remote: null, archivedAt: null, updatedAt: stamp };
// `solo` comes from a worker that sends no role; `team` sends the viewer's Contributor role.
const contributor = DEFAULT_PROJECT_ROLES.contributor;
const directory = { projects: [{ ...project, id: 'solo' }, { ...project, id: 'team', viewerRole: { id: contributor.id, name: contributor.name, allowed: [...contributor.allowed] } }] };
vi.mock('./SynchronizationProvider.js', () => ({
  useViewer: () => ({ principalId: 'principal-me', accountRole: 'owner', owner: { principalId: 'principal-me', name: 'Me' } }),
  useAccountDirectorySnapshot: () => ({ value: directory }),
}));
vi.mock('./rpc-client.js', () => ({ rpcClient: { people: { list: async () => ({ status: 'ok', value: [] }) } } }));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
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
