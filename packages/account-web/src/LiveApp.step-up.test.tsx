// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountWorkPagesProps } from './AccountWorkPages.js';
import type { ProjectLifecycleView } from './GitSpaceShell.js';
import { useAccountWorkActions } from './LiveApp.js';
import type { SidebarWorkspace } from './AppSidebar.js';

/** Every project call the actions make, and the step-up proof its client carried (null: the plain client). */
const rpc = vi.hoisted(() => {
  const calls: Array<{ path: string; input: unknown; proof: string | null }> = [];
  const client = (proof: string | null) => {
    const call = (path: string, value: unknown = {}) => async (input: unknown) => { calls.push({ path, input, proof }); return { status: 'ok', value }; };
    return {
      project: { archive: call('project.archive'), delete: call('project.delete'), setBaseBranch: call('project.setBaseBranch') },
      inspector: { view: call('inspector.view', { workspace: { id: 'tide-work', projectId: 'tide', kind: 'worktree', lifecycle: 'active' }, placement: null }) },
      runtime: { snapshot: call('runtime.snapshot', { documents: {} }) },
    };
  };
  return { calls, client };
});
vi.mock('./rpc-client.js', () => ({ homeRpcUrl: '/rpc', rpcClient: rpc.client(null), stepUpRpcClient: (proof: string) => rpc.client(proof), appUpdate: { subscribe: () => () => {}, current: () => false } }));
vi.mock('./account-directory-transport.js', () => ({ accountDirectorySource: async function* (): AsyncGenerator<never> { await Promise.withResolvers<void>().promise; } }));

const stamp = '2026-11-20T00:00:00.000Z';
const project: ProjectLifecycleView = { id: 'tide', name: 'Tide', lifecycle: 'active', repositoryReference: null, baseBranch: 'main', role: null, source: null, revision: 3, remote: null, archivedAt: null, updatedAt: new Date(stamp) };
const running: SidebarWorkspace = {
  id: 'tide-work', projectId: 'tide', name: 'tide-work', branch: 'feature/tide-work', closedAt: null,
  definition: { id: 'tide-work', projectId: 'tide', name: 'tide-work', branch: 'feature/tide-work', phase: 'code', kind: 'worktree', sourceKind: 'base', sourceRef: '', sourceCommit: null, lifecycle: 'active', goalId: null, revision: 1, remote: null, archivedAt: null, createdAt: stamp, updatedAt: stamp },
  summary: { holder: { kind: 'cloud' }, closedAt: null, freshness: 'fresh' },
};

let root: Root;
let container: HTMLDivElement;
let actions: Required<AccountWorkPagesProps['actions']> | null;
let leave: boolean;
const confirmLfs = vi.fn(async () => leave);
function Harness() {
  actions = useAccountWorkActions({ projects: [project], directory: { tide: { workspaces: [running] } }, loading: false, refresh: () => {} }, confirmLfs, async () => {});
  return null;
}
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rpc.calls.length = 0;
  confirmLfs.mockClear();
  leave = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(() => root.render(<Harness />));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const projectCalls = () => rpc.calls.filter((call) => call.path.startsWith('project.'));

it('archives a project and switches its base branch through the client carrying the person’s step-up', async () => {
  await actions?.onArchiveProject('tide', 3, 'archive-proof');
  await actions?.onSetProjectBaseBranch('tide', 3, 'release', 'branch-proof');
  expect(projectCalls()).toEqual([
    { path: 'project.archive', input: { projectId: 'tide', expectedRevision: 3 }, proof: 'archive-proof' },
    { path: 'project.setBaseBranch', input: { projectId: 'tide', expectedRevision: 3, baseBranch: 'release' }, proof: 'branch-proof' },
  ]);
});

it('deletes a project through the client carrying the step-up only once its running workspace’s LFS changes are let go', async () => {
  leave = false;
  await actions?.onDeleteProject('tide', 3, 'delete-proof');
  expect(confirmLfs).toHaveBeenCalledOnce();
  expect(projectCalls()).toEqual([]);
  leave = true;
  await actions?.onDeleteProject('tide', 3, 'delete-proof');
  expect(projectCalls()).toEqual([{ path: 'project.delete', input: { projectId: 'tide', expectedRevision: 3 }, proof: 'delete-proof' }]);
});
