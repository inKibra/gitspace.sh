// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import type { BaseDivergence, BaseReset, CloudProjectOperation } from '@gitspace/protocol';
import type { CloudWorkspaceDefinition } from '@gitspace/protocol/project-authority';
import { AccountWorkPages, type AccountWorkPagesProps } from './AccountWorkPages.js';
import { verticalSliceFixture } from './App.js';
import { ProjectSettingsPage, type ProjectSettingsPageProps, type ProjectSurfaceId } from './settings/project.js';
import type { SidebarWorkspace } from './AppSidebar.js';
import { CreateWorkspaceDialog, type ProjectLifecycleView } from './GitSpaceShell.js';
import type { Directory } from './useAccountDirectory.js';
import { Toasts } from './toasts.js';
import { MachineRefusalsContext } from './machine-refusals.js';
import { ProjectPermissionContext } from './project-permission.js';
import { workspaceStatuses } from './workspace-statuses.js';
import { emptyWorkspaceStatus, type StackRestack } from '@gitspace/protocol-workspace';
const rpc = vi.hoisted(() => ({
  updateBase: vi.fn(), refresh: vi.fn(), checkInterval: vi.fn(async () => ({ status: 'ok', value: { interval: 'daily' } })), setAutoUpdateBase: vi.fn(async ({ enabled }: { enabled: boolean }) => ({ status: 'ok', value: { enabled } })),
  projectAccess: vi.fn<() => Promise<unknown>>(async () => ({ status: 'ok', value: { state: 'ready' } })), seed: vi.fn(), seedOperation: vi.fn(), branches: vi.fn(), retry: vi.fn(), dismiss: vi.fn(),
  repositoryAccess: vi.fn<() => Promise<unknown>>(), installStart: vi.fn(), attach: vi.fn(), resetBase: vi.fn(), proofs: new Array<string>(), uncommittedFiles: vi.fn(async () => ({ status: 'ok', value: { bytes: 0, maxBytes: 10 * 1024 ** 3 } })),
  repositoryChange: vi.fn<() => Promise<unknown>>(async () => ({ status: 'ok', value: { change: null, deciders: [], decides: false } })), setRepository: vi.fn<(input: unknown) => Promise<unknown>>(), withdraw: vi.fn<(input: unknown) => Promise<unknown>>(), couldJoin: vi.fn<(input: unknown) => Promise<unknown>>(),
}));
vi.mock('./rpc-client.js', () => ({ rpcClient: {
  github: { projectAccess: rpc.projectAccess, repositoryAccess: rpc.repositoryAccess, install: { start: rpc.installStart } },
  project: { updateBase: rpc.updateBase, seed: rpc.seed, seedOperation: rpc.seedOperation, setRepository: rpc.setRepository, repositoryChange: rpc.repositoryChange, withdrawRepositoryChange: rpc.withdraw, uncommittedFiles: rpc.uncommittedFiles, remote: { refresh: rpc.refresh, branches: rpc.branches, checkInterval: rpc.checkInterval, setAutoUpdateBase: rpc.setAutoUpdateBase }, operations: { retry: rpc.retry, dismiss: rpc.dismiss } },
  team: { repositories: { preview: rpc.couldJoin } },
  runtime: { attachment: { cache: { request: rpc.attach } } },
},
// A call confirmed with the passkey carries its proof.
stepUpRpcClient: (proof: string) => { rpc.proofs.push(proof); return { project: { resetBase: rpc.resetBase } }; } }));
// The page of a project's profile has its own tests (`settings/inference.test.tsx`).
vi.mock('./settings/inference.js', () => ({ InferencePage: () => null, ProjectProfile: ({ project }: { project: { name: string } }) => <p>The profile of {project.name}</p> }));
// Step-ups the dialogs ask for: each proof names its purpose.
const stepUps = vi.hoisted(() => ({ requested: new Array<unknown>() }));
vi.mock('./passkeys.js', () => ({
  requestStepUp: async (action: { purpose: string }) => {
    stepUps.requested.push(action);
    return { action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => `${action.purpose}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}` };
  },
}));
/** `github.repositoryAccess`'s answer for a project with one repository. */
const reach = (url: string | null, access: unknown = { state: 'ready' }) => ({ status: 'ok', value: [{ id: 'origin', url, access }] });

const stamp = '2026-09-12T00:00:00.000Z';
const projects: ProjectLifecycleView[] = [
  { id: 'alpha', name: 'Alpha', lifecycle: 'active', repositoryReference: null, baseBranch: 'main', role: null, source: null, revision: 4, remote: null, archivedAt: null, updatedAt: new Date(stamp) },
  { id: 'beta', name: 'Beta', lifecycle: 'active', repositoryReference: null, baseBranch: 'main', role: null, source: null, revision: 7, remote: null, archivedAt: null, updatedAt: new Date(stamp) },
];
function saved(id: string, projectId: string, phase: CloudWorkspaceDefinition['phase'], options: Partial<SidebarWorkspace> = {}): SidebarWorkspace {
  return {
    id, projectId, name: id, branch: `feature/${id}`, closedAt: null,
    definition: { id, projectId, name: id, branch: `feature/${id}`, phase, kind: 'worktree', sourceKind: 'base', sourceRef: '', sourceCommit: null, lifecycle: 'active', goalId: null, revision: 1, remote: null, archivedAt: null, createdAt: stamp, updatedAt: stamp },
    summary: { holder: { kind: 'unknown' }, closedAt: null, freshness: 'unknown', detail: 'Holder is offline' },
    ...options,
  };
}
let root: Root;
let container: HTMLDivElement;
let directory: Directory;
let onOpenWorkspace: Mock;
let onOpenProject: Mock;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  onOpenWorkspace = vi.fn();
  onOpenProject = vi.fn();
  stepUps.requested = [];
  directory = {
    alpha: { workspaces: [saved('alpha-work', 'alpha', 'plan')] },
    beta: { workspaces: [saved('beta-release', 'beta', 'review', { summary: { holder: { kind: 'released' }, closedAt: null, freshness: 'unknown' } }), saved('beta-archive', 'beta', 'ship', { closedAt: new Date(stamp) })] },
  };
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});
async function render(actions: AccountWorkPagesProps['actions'] = {}, projectList = projects) {
  await act(() => root.render(<Toasts><AccountWorkPages projects={projectList} directory={directory} loading={false} onRefresh={vi.fn()} onOpenWorkspace={onOpenWorkspace} onOpenProject={onOpenProject} actions={actions} /></Toasts>));
}
async function click(label: string) {
  const element = document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`Missing action: ${label}`);
  await act(() => element.click());
}
const surfaces: ProjectSettingsPageProps['surfaces'] = { contacts: <p>contacts surface</p>, environment: <p>environment surface</p>, automations: <p>automations surface</p> };
/** Renders `page` of `projectId`'s settings beside the account's `projectList`. */
function settings(projectId: string, page: ProjectSettingsPageProps['page'], projectList: readonly ProjectLifecycleView[], overrides: Partial<ProjectSettingsPageProps> = {}) {
  return act(() => root.render(<Toasts><ProjectSettingsPage projects={projectList} loading={false} projectId={projectId} page={page} atMenu={false} operations={[]} machines={[]} surfaces={surfaces} joinable={[]} onOpen={vi.fn()} onBack={vi.fn()} {...overrides} /></Toasts>));
}

it.each([
  { initialPhase: undefined, expectedPhase: 'plan', expectedLabel: 'Plan' },
  { initialPhase: 'code' as const, expectedPhase: 'code', expectedLabel: 'Work' },
])('shows and submits $expectedLabel when initialPhase is $initialPhase', async ({ initialPhase, expectedPhase, expectedLabel }) => {
  const create = vi.fn();
  await act(() => root.render(<CreateWorkspaceDialog projectId="alpha" workspaces={[]} initialPhase={initialPhase} pending={false} error={null} onOpenChange={vi.fn()} onSubmit={create} />));
  await act(() => { document.body.querySelector<HTMLButtonElement>('[aria-controls="create-workspace-extra"]')!.click(); });
  expect(document.body.querySelector('[aria-label="Phase"]')?.textContent).toContain(expectedLabel);
  await act(() => {
    const inputs = document.body.querySelectorAll<HTMLInputElement>('#create-workspace-form input');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (const [index, value] of ['new-work', 'feature/new-work'].entries()) {
      setValue.call(inputs[index], value);
      inputs[index]!.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await act(() => { document.body.querySelector<HTMLFormElement>('#create-workspace-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'alpha', name: 'new-work', branch: 'feature/new-work', phase: expectedPhase }));
});

it('keeps the cloud workspace navigable after a cache-release failure and fences overlapping lifecycle actions', async () => {
  const pending = Promise.withResolvers<void>();
  await render({ onReleaseMachines: () => pending.promise, onArchiveWorkspace: vi.fn(), onRestoreWorkspace: vi.fn() });
  await click('Release machine caches for beta-release');
  expect(onOpenWorkspace).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Archive beta-release"]')?.disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Restore beta-archive"]')?.disabled).toBe(true);
  await act(async () => { pending.reject(new Error('Attachment generation changed')); });
  expect(container.querySelector('section[aria-label="Notifications"] [role="alert"]')?.textContent).toContain('Attachment generation changed');
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Archive beta-release"]')?.disabled).toBe(false);
  await click('Open beta-release');
  expect(onOpenWorkspace).toHaveBeenCalledExactlyOnceWith('beta', 'beta-release');
});

it('says what an archive leaves on which computer, with an Undo, and only why when it fails', async () => {
  const stays = 'art/sign.psd is in no commit and stays on Darktop.', ended = Promise.withResolvers<StackRestack>(), undo = vi.fn(async (): Promise<StackRestack> => ({ moved: [], kept: [] }));
  const pills = () => [...document.body.querySelectorAll('[data-stack-toast]')].map((pill) => pill.textContent);
  await render({ onArchiveWorkspace: async () => ({ stays, done: ended.promise, undo }) });
  await click('Archive beta-release');
  expect(pills()).toEqual(['Archiving beta-release…UndoDismiss']);
  await act(async () => ended.resolve({ moved: [], kept: [] }));
  expect(pills()).toEqual([`beta-release archived. ${stays}UndoDismiss`]);
  await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-stack-toast] button')?.click(); });
  expect(undo).toHaveBeenCalledOnce();
  expect(pills().at(-1)).toBe('beta-release restoredDismiss');

  await render({ onArchiveWorkspace: async () => ({ stays, done: Promise.reject(new Error('Its runtime did not stop')), undo }) });
  await click('Archive beta-release');
  expect(pills().filter((pill) => pill?.startsWith('Archiving'))).toEqual([]);
  expect(pills().at(-1)).toContain('Its runtime did not stop');
});

it('releases a workspace’s machines only for who holds it', async () => {
  workspaceStatuses.receive({ type: 'status', projectId: 'beta', workspaceId: 'beta-release', status: emptyWorkspaceStatus });
  await act(() => root.render(<MachineRefusalsContext.Provider value={() => ({ change: 'Theo holds beta-release: ask for the handle', start: () => null, letGo: () => null, drive: null, free: false, terminal: () => null })}><Toasts>
    <AccountWorkPages projects={projects} directory={directory} loading={false} onRefresh={vi.fn()} onOpenWorkspace={onOpenWorkspace} onOpenProject={onOpenProject} actions={{ onReleaseMachines: vi.fn() }} />
  </Toasts></MachineRefusalsContext.Provider>));
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Release machine caches for beta-release"]')?.disabled).toBe(true);
  // No status row yet: the server decides.
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Release machine caches for alpha-work"]')?.disabled).toBe(false);
});

it('offers changing a project or its workspaces only to a role that may', async () => {
  const none = vi.fn();
  const offered = async (...actions: string[]) => {
    await act(() => root.render(<ProjectPermissionContext.Provider value={(projectId, action) => projectId === 'beta' && actions.includes(action)}><Toasts>
      <AccountWorkPages projects={projects} directory={directory} loading={false} onRefresh={vi.fn()} onOpenWorkspace={onOpenWorkspace} onOpenProject={onOpenProject}
        actions={{ onArchiveProject: none, onDeleteProject: none, onArchiveWorkspace: none, onRestoreWorkspace: none, onDeleteWorkspace: none }} />
    </Toasts></ProjectPermissionContext.Provider>));
    return [...container.querySelectorAll('button')].map((button) => button.getAttribute('aria-label') ?? button.textContent ?? '').filter((label) => /^(?:Archive|Delete|Restore)/u.test(label));
  };
  expect(await offered()).toEqual([]);
  expect(await offered('project.settings')).toEqual(['Archive', 'Delete']);
  expect(await offered('workspace.delete')).toEqual(['Delete beta-release', 'Delete beta-archive']);
  expect(await offered('workspace.archive')).toEqual(['Archive beta-release', 'Restore beta-archive']);
});

it.each([['admin', 1], ['member', 0], ['owner', 0]] as const)('shows the name-only cards of projects they aren’t in to an Admin only: %s sees %i', async (accountRole, cards) => {
  const onJoin = vi.fn(async () => null);
  await act(() => root.render(<Toasts><AccountWorkPages projects={projects} directory={directory} loading={false} onRefresh={vi.fn()} onOpenWorkspace={onOpenWorkspace} onOpenProject={onOpenProject} actions={{}}
    joinable={{ projects: [{ projectId: 'gamma', name: 'Gamma', memberCount: 3 }], accountRole, onJoin }} /></Toasts>));
  expect(container.querySelectorAll('[data-joinable="gamma"]')).toHaveLength(cards);
  if (!cards) return;
  expect(container.querySelector('[data-joinable="gamma"]')?.textContent).toContain('3 members');
  await act(() => [...container.querySelectorAll<HTMLButtonElement>('[data-joinable="gamma"] button')].find((button) => button.textContent === 'Join project')!.click());
  await act(() => [...document.body.querySelectorAll<HTMLButtonElement>('[data-flow="join-project"] button')].find((button) => button.textContent === 'Join as Lead')!.click());
  expect(onJoin).toHaveBeenCalledExactlyOnceWith('gamma');
  // Whoever joined sees who is in it.
  await vi.waitFor(() => expect(`${window.location.pathname}${window.location.search}`).toBe('/settings?page=people&for=gamma'));
});

it('keeps archived projects out of the active list and restores the chosen archived project', async () => {
  const restore = vi.fn();
  await render({ onRestoreProject: restore }, [projects[0]!, { ...projects[1]!, lifecycle: 'archived', archivedAt: new Date(stamp) }]);
  expect(container.querySelector('[aria-label="Open beta-release"]')).toBeNull();
  await click('Project filter');
  const archived = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.includes('Archived'))!;
  await act(() => archived.click());
  expect(container.querySelector('[aria-label="Open beta-archive"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="Open alpha-work"]')).toBeNull();
  await act(() => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Restore')!.click());
  expect(restore).toHaveBeenCalledWith('beta', 7);
});

it('offers Update base only for a project behind its origin and reports the refusal it gets', async () => {
  const checkedAt = '2026-10-17T12:00:00.000Z';
  const tracked: ProjectLifecycleView[] = [
    { ...projects[0]!, repositoryReference: 'git@github.com:inKibra/alpha.git', remote: { head: 'a'.repeat(40), checkedAt, behind: true } },
    { ...projects[1]!, repositoryReference: 'git@github.com:inKibra/beta.git', remote: { head: 'b'.repeat(40), checkedAt, behind: false } },
  ];
  rpc.updateBase.mockResolvedValueOnce({ status: 'error', error: new Error('Commit or discard the base workspace changes first') });
  await render({}, tracked);
  expect(container.textContent?.match(/Behind origin/gu)).toHaveLength(1);
  const update = [...container.querySelectorAll('button')].filter((button) => button.textContent === 'Update base');
  expect(update).toHaveLength(1);
  await act(async () => { update[0]!.click(); });
  expect(rpc.updateBase).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha' });
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toBe('Commit or discard the base workspace changes first'));
});

it('shows a base branch origin rewrote with its three counts, resets it only with the passkey, and offers Restore once it was reset', async () => {
  const checkedAt = '2026-12-07T12:00:00.000Z';
  const copy = '2'.repeat(40);
  const origin = '4'.repeat(40);
  const diverged: BaseDivergence = { branch: 'main', copy, origin, source: 'push', seenAt: checkedAt, added: 1654, replaced: 207, onlyInGitSpace: 3 };
  const rewritten: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/inKibra/alpha.git', remote: { head: origin, checkedAt, behind: true },
    rewrite: { follow: false, autoUpdate: false, diverged, lastReset: null, grant: null, version: 1 } };
  rpc.proofs = [];
  rpc.resetBase.mockResolvedValueOnce({ status: 'ok', value: { operation: { id: 'reset-1' }, machine: null } });
  await render({}, [rewritten]);
  const banner = container.querySelector('[aria-label="Origin rewrote main"]');
  expect(banner?.querySelector('[data-rewrite-counts]')?.textContent).toBe('1,654 new on origin · 207 replaced · 3 only in GitSpace');
  // Update base would refuse a rewrite; Restore has nothing to restore yet.
  const labels = () => [...container.querySelectorAll('button')].map((button) => button.textContent);
  expect(labels()).not.toContain('Update base');
  expect(labels()).not.toContain('Restore previous main');
  await act(() => [...banner?.querySelectorAll('button') ?? []].find((button) => button.textContent === 'Reset main to origin')?.click());
  // The confirm names the counts and asks for the passkey naming the project, the direction and the head seen.
  expect(dialog('reset-base')?.textContent).toContain('1,654 new on origin · 207 replaced · 3 only in GitSpace');
  expect(dialog('reset-base')?.textContent).toContain('3 commits were only ever in GitSpace');
  expect(stepUps.requested).toEqual([{ purpose: 'project.base.reset', targets: ['alpha', 'origin', copy] }]);
  expect(rpc.resetBase).not.toHaveBeenCalled();
  await press('reset-base', 'Reset with passkey');
  expect(rpc.proofs).toEqual(['project.base.reset:passkey']);
  expect(rpc.resetBase).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', to: 'origin', expected: copy });
  expect(dialog('reset-base')).toBeNull();

  // Once reset, its line names the kept ref and offers Restore, confirmed with the passkey from the head it holds now.
  const kept = 'refs/gitspace/replaced/main/1765108800000';
  const lastReset: BaseReset = { branch: 'main', from: copy, to: origin, kept, kind: 'confirmed', at: checkedAt, added: 1654, replaced: 207, onlyInGitSpace: 3 };
  await render({}, [{ ...rewritten, remote: { head: origin, checkedAt, behind: false }, rewrite: { follow: false, autoUpdate: false, diverged: null, lastReset, grant: null, version: 2 } }]);
  expect(container.querySelector('[aria-label="Origin rewrote main"]')).toBeNull();
  expect(container.querySelector('[aria-label="Last reset of main"]')?.textContent).toContain(kept);
  await act(() => [...container.querySelectorAll('button')].find((button) => button.textContent === 'Restore previous main')?.click());
  expect(stepUps.requested.at(-1)).toEqual({ purpose: 'project.base.reset', targets: ['alpha', 'previous', origin] });
  expect(dialog('restore-base')?.textContent).toContain(kept);
});

it('changes a project base branch from Settings at its current revision, the GitSpace project\'s like any other, and says what its repository means for releases', async () => {
  const setBaseBranch = vi.fn();
  const source: ProjectLifecycleView = { ...projects[0]!, id: 'source', name: 'GitSpace', role: 'gitspace-source', baseBranch: 'develop', repositoryReference: 'https://github.com/inKibra/gitspace.sh.git' };
  const open = (project: ProjectLifecycleView) => {
    rpc.repositoryAccess.mockResolvedValue(reach(project.repositoryReference));
    return settings(project.id, 'repositories', [...projects, project], { onSetBaseBranch: setBaseBranch });
  };
  await open(source);
  expect(document.body.textContent).toContain('Published GitSpace releases launch as they are.');
  const row = [...document.body.querySelectorAll('span')].find((span) => span.textContent === 'Base branch')!.closest('div')!;
  await act(() => [...row.querySelectorAll('button')].find((button) => button.textContent === 'Change')!.click());
  const form = row.querySelector('form')!;
  await act(() => {
    const input = form.querySelector<HTMLInputElement>('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, ' release ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(() => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(setBaseBranch).not.toHaveBeenCalled();
  // Save opens the switch's dialog, which asks for the passkey naming the project and the branch.
  expect(dialog('switch-base-branch')?.textContent).toContain('develop');
  expect(stepUps.requested).toEqual([{ purpose: 'project.base-branch.set', targets: ['source', 'release'] }]);
  await press('switch-base-branch', 'Switch with passkey');
  expect(setBaseBranch).toHaveBeenCalledExactlyOnceWith('source', source.revision, 'release', 'project.base-branch.set:passkey');
  expect(dialog('switch-base-branch')).toBeNull();
  // A fork of GitSpace gets releases as merges.
  await open({ ...source, repositoryReference: 'https://github.com/someone/gitspace.sh.git' });
  expect(document.body.textContent).toContain('GitSpace releases arrive as merges; launching builds on a machine.');
});

/** The open dialog whose flow is `id`. */
const dialog = (id: string) => document.body.querySelector<HTMLElement>(`[data-flow="${id}"]`);
/** Presses the button labelled `label` in dialog `id`, and lets its passkey and call settle. */
async function press(id: string, label: string) {
  const button = [...dialog(id)?.querySelectorAll('button') ?? []].find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`Missing ${label} in ${id}`);
  await act(async () => { button.click(); });
  await act(async () => {});
}
/** Opens the dialog of the project row action labelled `label` (`Archive` or `Delete`) of the first project. */
async function openProjectAction(label: string) {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => { button.click(); });
  await act(async () => {});
}

it('archives a project only from its dialog, with the person’s passkey naming it', async () => {
  const archive = vi.fn(async () => {});
  await render({ onArchiveProject: archive }, projects.slice(0, 1));
  await openProjectAction('Archive');
  expect(archive).not.toHaveBeenCalled();
  expect(dialog('archive-project')?.textContent).toContain('Archiving a project needs your passkey.');
  expect(stepUps.requested).toEqual([{ purpose: 'project.archive', targets: ['alpha'] }]);
  await press('archive-project', 'Archive with passkey');
  expect(archive).toHaveBeenCalledExactlyOnceWith('alpha', 4, 'project.archive:passkey');
  expect(dialog('archive-project')).toBeNull();
});

it('keeps the archive dialog open with the refusal, and a fresh challenge for the next try', async () => {
  const archive = vi.fn(async () => { throw new Error('Confirm this with your passkey'); });
  await render({ onArchiveProject: archive }, projects.slice(0, 1));
  await openProjectAction('Archive');
  await press('archive-project', 'Archive with passkey');
  expect(dialog('archive-project')?.querySelector('[data-flow-error]')?.textContent).toBe('Confirm this with your passkey');
  expect(stepUps.requested).toHaveLength(2);
});

it('deletes a project from its dialog, which names the workspaces deleted with it, with the person’s passkey naming it', async () => {
  const remove = vi.fn(async () => {});
  await render({ onDeleteProject: remove }, projects.slice(1));
  await openProjectAction('Delete');
  const text = dialog('delete-project')?.textContent;
  expect(text).toContain('Its 2 workspaces are deleted with it: beta-release, beta-archive.');
  expect(text).toContain('This cannot be undone.');
  expect(stepUps.requested).toEqual([{ purpose: 'project.delete', targets: ['beta'] }]);
  await press('delete-project', 'Delete with passkey');
  expect(remove).toHaveBeenCalledExactlyOnceWith('beta', 7, 'project.delete:passkey');
  expect(dialog('delete-project')).toBeNull();
});

it('checks the origin, updates the base and retries a failed update in project Settings through the machine that alone reads the repository', async () => {
  const head = 'c'.repeat(40);
  const bridged: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/acme/vault.git', remote: { head, checkedAt: '2026-10-17T12:00:00.000Z', behind: true } };
  const failed: CloudProjectOperation = { id: crypto.randomUUID(), projectId: 'alpha', workspaceId: null, kind: 'project.updateBase', state: 'failed', steps: [], error: 'Git discovery failed (401)', summary: 'main from origin', dismissedAt: null, restack: null, stays: null, revision: 1, createdBy: 'account', createdAt: stamp, updatedAt: stamp };
  const access = { state: 'needs-app', repository: 'acme/vault', organization: 'acme', appName: null, bridge: { machineId: 'laptop', label: 'Laptop', online: true }, branches: ['main', 'feature/alpha-work'], awaitsCopy: false };
  rpc.repositoryAccess.mockResolvedValue(reach(bridged.repositoryReference, access));
  const copied = { baseBranch: 'main', previous: 'b'.repeat(40), commit: head };
  rpc.projectAccess.mockResolvedValue({ status: 'ok', value: access });
  rpc.branches.mockResolvedValue({ status: 'ok', value: [{ branch: 'main', commit: head }] });
  rpc.refresh.mockResolvedValue({ status: 'ok', value: {} });
  // The machine's copy runs in the background and runs Update base itself: the first is still fetching when it answers;
  // the retry's already ended, its Update base refused.
  const running = { operationId: 'copy-1', projectId: 'alpha', state: 'running', phase: 'fetching', progress: 'Receiving objects:  45% (9/20)', received: { objects: 0, bytes: 0 }, fresh: null, filledFrom: null, baseBranch: 'main', previous: null, commit: null, error: null, then: 'updateBase', updatedBase: null, startedAt: stamp, updatedAt: stamp };
  const moved = { ...running, state: 'moved', phase: null, progress: null, ...copied, updatedBase: { state: 'done', message: 'Update base is moving the base workspace (operation update-1)' } };
  const refused = { ...moved, operationId: 'copy-2', state: 'current', updatedBase: { state: 'failed', message: 'Commit or discard the base workspace changes first' } };
  rpc.seed.mockResolvedValueOnce({ status: 'ok', value: running }).mockResolvedValue({ status: 'ok', value: refused });
  rpc.seedOperation.mockResolvedValue({ status: 'ok', value: moved });
  rpc.updateBase.mockClear();
  rpc.refresh.mockClear();
  await settings('alpha', 'repositories', [bridged, projects[1]!], { operations: [failed] });
  const page = document.body.querySelector<HTMLElement>('[data-settings-page="repositories"]')!;
  const press = (label: string) => act(async () => { [...page.querySelectorAll('button')].find((button) => button.textContent === label)!.click(); });

  await press('Check origin');
  await vi.waitFor(() => expect(rpc.refresh).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', branches: [{ branch: 'main', commit: head }] }));
  expect(rpc.branches).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', machineId: 'laptop', branches: ['main', 'feature/alpha-work'] });

  await press('Update base');
  await vi.waitFor(() => expect(page.textContent).toContain('Copying through the machine: fetching from the origin'));
  expect(page.textContent).toContain('Receiving objects:  45% (9/20)');
  // The page reads the copy every two seconds until it ends; the machine, not the page, asked for Update base.
  await vi.waitFor(() => expect(rpc.seedOperation).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', machineId: 'laptop', operationId: 'copy-1' }), { timeout: 4_000 });
  await vi.waitFor(() => expect(page.textContent).not.toContain('Copying through the machine'));
  expect(rpc.seed).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', machineId: 'laptop', then: 'updateBase' });

  // The failed card's Retry is Update base again, through the machine, never a cloud retry without its copy; the
  // machine's refused Update base shows its reason.
  await press('Retry');
  await vi.waitFor(() => expect(page.textContent).toContain('Commit or discard the base workspace changes first'));
  expect(rpc.seed).toHaveBeenLastCalledWith({ projectId: 'alpha', machineId: 'laptop', then: 'updateBase' });
  expect(rpc.updateBase).not.toHaveBeenCalled();
  expect(rpc.retry).not.toHaveBeenCalled();

  // With the machine offline, nothing is asked of it or the cloud, and the error names it.
  rpc.projectAccess.mockResolvedValue({ status: 'ok', value: { ...access, bridge: { ...access.bridge, online: false } } });
  await press('Check origin');
  await vi.waitFor(() => expect(page.querySelector('[role="alert"]')?.textContent).toBe('Check origin reads acme/vault through Laptop, which is offline: bring Laptop online, then try again.'));
  expect(rpc.branches).toHaveBeenCalledTimes(1);
  expect(rpc.refresh).toHaveBeenCalledTimes(1);
  rpc.projectAccess.mockResolvedValue({ status: 'ok', value: { state: 'ready' } });
});

/** Opens project settings › Repositories for `project`, whose one repository `github.repositoryAccess` answers with
 * `access`, and resolves to its section once the repository is listed. */
async function openRepositories(project: ProjectLifecycleView, access: unknown, machines: ProjectSettingsPageProps['machines'] = []): Promise<HTMLElement> {
  rpc.repositoryAccess.mockClear();
  rpc.repositoryAccess.mockResolvedValue(reach(project.repositoryReference, access));
  await settings(project.id, 'repositories', [project], { machines });
  const section = document.body.querySelector<HTMLElement>('[aria-label="Repositories"]')!;
  await vi.waitFor(() => expect(section.querySelector('[role="group"]')).not.toBeNull());
  expect(rpc.repositoryAccess).toHaveBeenCalledWith({ projectId: project.id });
  return section;
}

it('lists the project\'s one repository in Settings › Repositories with its address, base branch and how GitSpace reaches it, and no way to add another', async () => {
  const project: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/acme/alpha.git', baseBranch: 'trunk' };
  const section = await openRepositories(project, { state: 'ready' });
  const rows = section.querySelectorAll('[role="group"]');
  expect(rows).toHaveLength(1);
  expect(rows[0]!.getAttribute('aria-label')).toBe('https://github.com/acme/alpha.git');
  expect(rows[0]!.textContent).toContain('https://github.com/acme/alpha.git');
  expect(rows[0]!.textContent).toContain('trunk');
  expect(rows[0]!.textContent).toContain('GitSpace Cloud');
  expect(section.querySelector('[aria-label="Repository access"]')).toBeNull();
  expect([...document.body.querySelectorAll('button')].some((button) => /add/i.test(button.textContent ?? ''))).toBe(false);
});

/** Saves `address` as the repository of the project whose settings `section` shows. */
async function changeRepository(section: HTMLElement, address: string): Promise<void> {
  await act(async () => { [...section.querySelectorAll('button')].find((button) => button.textContent === 'Change')!.click(); });
  const input = section.querySelector<HTMLInputElement>('form input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, address);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { [...section.querySelectorAll('button')].find((button) => button.textContent === 'Save')!.click(); });
}

it('says for whom another repository waits, which its Lead takes back, and what somebody declined', async () => {
  const project: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/crumbco/storefront' };
  const waiting = { changeId: 'c-1', projectId: 'alpha', project: 'Alpha', repository: 'crumbco/handbook', repositoryUrl: 'https://github.com/crumbco/handbook', organization: 'crumbco', people: 3, askedBy: 'Ines Faro', askedAt: stamp, declinedBy: null };
  const stands = (change: unknown) => rpc.repositoryChange.mockResolvedValue({ status: 'ok', value: { change, deciders: ['Maya Park', 'Theo Lind'], decides: false } });
  stands(null);
  const section = await openRepositories(project, { state: 'ready' });
  expect(section.querySelector('[role="note"]')).toBeNull();
  rpc.setRepository.mockImplementation(async () => { stands(waiting); return { status: 'error', error: { _tag: 'OperationFailed', data: { operation: 'set project repository', message: 'It waits' }, message: 'It waits' } }; });
  await changeRepository(section, 'crumbco/handbook');
  expect(rpc.couldJoin).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(section.querySelector('[role="note"]')?.textContent).toContain('crumbco/handbook waits for an Owner or Admin (Maya Park, Theo Lind). That repository belongs to @crumbco, whose members can join with GitHub. Whoever can use it there, now or later, could join Alpha.'));
  expect(section.querySelector('form')).toBeNull();
  rpc.withdraw.mockImplementation(async () => { stands({ ...waiting, declinedBy: 'Maya Park' }); return { status: 'ok', value: {} }; });
  const press = (label: string) => act(async () => { [...section.querySelectorAll('button')].find((button) => button.textContent === label)!.click(); });
  await press('Withdraw');
  expect(rpc.withdraw).toHaveBeenCalledWith({ projectId: 'alpha', changeId: 'c-1' });
  await vi.waitFor(() => expect(section.querySelector('[role="note"]')?.textContent).toContain('Maya Park declined crumbco/handbook, so Alpha keeps this repository.'));
  rpc.withdraw.mockImplementation(async () => { stands(null); return { status: 'ok', value: {} }; });
  await press('Dismiss');
  await vi.waitFor(() => expect(section.querySelector('[role="note"]')).toBeNull());
  // A refusal that leaves nothing waiting stays on the field.
  rpc.setRepository.mockResolvedValue({ status: 'error', error: { _tag: 'OperationFailed', data: { operation: 'set project repository', message: 'Enter a repository' }, message: 'Enter a repository' } });
  await changeRepository(section, 'crumbco');
  await vi.waitFor(() => expect(section.querySelector('form [role="alert"]')).not.toBeNull());
});

it('shows an Owner or Admin who could join before they change the repository themselves, and asks nothing where nobody could', async () => {
  const project: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/crumbco/storefront' };
  rpc.repositoryChange.mockResolvedValue({ status: 'ok', value: { change: null, deciders: [], decides: true } });
  rpc.setRepository.mockClear();
  rpc.setRepository.mockResolvedValue({ status: 'ok', value: project });
  rpc.couldJoin.mockResolvedValue({ status: 'ok', value: { known: true, number: 7002, people: [{ login: 'samode', name: 'Sam Ode', roleId: 'viewer', role: 'Viewer' }] } });
  const section = await openRepositories(project, { state: 'ready' });
  await changeRepository(section, 'crumbco/handbook');
  await vi.waitFor(() => expect(dialog('change-repository')?.textContent).toContain('Sam Ode samodeViewer'));
  expect(rpc.setRepository).not.toHaveBeenCalled();
  await press('change-repository', 'Use it');
  expect(rpc.setRepository).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', expectedRevision: 4, repositoryUrl: 'crumbco/handbook' });
  expect(dialog('change-repository')).toBeNull();
  rpc.couldJoin.mockResolvedValue({ status: 'ok', value: { known: true, number: 7003, people: [] } });
  await changeRepository(section, 'crumbco/shelves');
  await vi.waitFor(() => expect(rpc.setRepository).toHaveBeenCalledTimes(2));
  expect(dialog('change-repository')).toBeNull();
});

it('says what large files nobody committed take of the project’s room in Settings › Repositories, and nothing while there are none', async () => {
  const project: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/meadowlark/api.git', baseBranch: 'main' };
  rpc.repositoryAccess.mockResolvedValue({ status: 'ok', value: [{ id: 'origin', url: project.repositoryReference, access: { state: 'ready' } }] });
  rpc.uncommittedFiles.mockClear();
  await settings(project.id, 'repositories', [project]);
  const section = () => document.body.querySelector('[aria-label="Repositories"]')?.textContent ?? '';
  await vi.waitFor(() => expect(rpc.uncommittedFiles).toHaveBeenCalledWith({ projectId: project.id }));
  expect(section()).not.toContain('Uncommitted large files');
  rpc.uncommittedFiles.mockResolvedValueOnce({ status: 'ok', value: { bytes: 1.5 * 1024 ** 3, maxBytes: 10 * 1024 ** 3 } });
  await settings('elsewhere', 'repositories', [{ ...project, id: 'elsewhere' }]);
  await vi.waitFor(() => expect(section()).toContain('1.5 GiB of 10 GiB'));
});

it('lists a project of several repositories read-only in Settings › Repositories, each with its folder and base branch', async () => {
  const project: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/meadowlark/api.git', baseBranch: 'main', repositories: [
    { id: 'origin', url: 'https://github.com/meadowlark/api.git', path: 'api', baseBranch: 'main' },
    { id: 'web', url: 'https://github.com/meadowlark/web.git', path: 'web', baseBranch: 'trunk' },
  ] };
  rpc.repositoryAccess.mockClear();
  rpc.repositoryAccess.mockResolvedValue({ status: 'ok', value: project.repositories!.map((entry) => ({ id: entry.id, url: entry.url, access: { state: 'ready' } })) });
  await settings(project.id, 'repositories', [project]);
  const section = document.body.querySelector<HTMLElement>('[aria-label="Repositories"]')!;
  await vi.waitFor(() => expect(section.querySelectorAll('[role="group"]')).toHaveLength(2));
  const [api, web] = [...section.querySelectorAll('[role="group"]')].map((row) => row.textContent ?? '');
  expect(api).toContain('api/');
  expect(api).toContain('Origin');
  expect(web).toContain('https://github.com/meadowlark/web.git');
  expect(web).toContain('web/');
  expect(web).toContain('trunk');
  expect(web).not.toContain('Origin');
  // Neither address nor base branch changes here.
  expect([...section.querySelectorAll('button')].map((button) => button.textContent)).not.toContain('Change');
});

it('shows the GitHub App install for a private repository the App does not cover in Settings › Repositories', async () => {
  const project: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'https://github.com/acme/vault.git' };
  const section = await openRepositories(project, { state: 'needs-app', repository: 'acme/vault', organization: 'acme', appName: 'GitSpace App', bridge: null, branches: ['main'], awaitsCopy: false });
  expect(section.textContent).toContain('Not reachable');
  rpc.installStart.mockResolvedValue({ status: 'error', error: new Error('GitHub is unavailable') });
  await act(async () => { [...section.querySelectorAll('button')].find((button) => button.textContent === 'Install on acme')!.click(); });
  expect(rpc.installStart).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha' });
  await vi.waitFor(() => expect(section.querySelector('[role="alert"]')?.textContent).toContain('GitHub is unavailable'));
});

it('copies an SSH origin in through one of the account\'s machines from Settings › Repositories', async () => {
  const project: ProjectLifecycleView = { ...projects[0]!, repositoryReference: 'git@git.example.org:acme/tools.git' };
  const section = await openRepositories(project, { state: 'needs-machine', origin: 'git@git.example.org:acme/tools.git', bridge: null, branches: ['main'], awaitsCopy: true }, [{ id: 'laptop', label: 'Laptop' }]);
  expect(section.textContent).toContain('Not reachable');
  rpc.seed.mockClear();
  rpc.seed.mockResolvedValue({ status: 'ok', value: { operationId: 'copy-1', projectId: 'alpha', state: 'moved', phase: null, progress: null, received: { objects: 0, bytes: 0 }, fresh: null, filledFrom: null, baseBranch: 'main', previous: null, commit: 'c'.repeat(40), error: null, then: null, updatedBase: null, startedAt: stamp, updatedAt: stamp } });
  rpc.attach.mockResolvedValue({ status: 'ok', value: {} });
  await act(async () => { [...section.querySelectorAll('button')].find((button) => button.textContent === 'Copy through Laptop')!.click(); });
  await vi.waitFor(() => expect(rpc.repositoryAccess).toHaveBeenCalledTimes(2));
  expect(rpc.seed).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', machineId: 'laptop' });
  expect(rpc.attach).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', workspaceId: 'alpha', machineId: 'laptop' });
});

it('opens a project\'s settings page from its Settings on the Projects page', async () => {
  window.history.replaceState(null, '', '/projects');
  await render();
  await click('Settings for Beta');
  expect(`${window.location.pathname}${window.location.search}`).toBe('/settings?project=beta&page=repositories');
});

it('lists the project\'s settings pages beside the page the address names, each its own component', async () => {
  rpc.repositoryAccess.mockResolvedValue(reach('https://github.com/acme/alpha.git'));
  await settings('alpha', 'repositories', projects);
  expect([...document.body.querySelectorAll('[data-settings-nav]')].map((item) => item.textContent)).toEqual(['Repositories', 'Inference', 'Contacts', 'Sites & test people', 'Environment', 'Automations']);
  expect(document.body.querySelector('[aria-current="page"]')?.getAttribute('data-settings-nav')).toBe('repositories');
  expect(document.body.querySelector('[data-settings-nav="contacts"]')?.getAttribute('href')).toBe('/settings?project=alpha&page=contacts');
  expect(document.body.querySelector('[data-back]')?.textContent).toBe('Back to Alpha');
  await vi.waitFor(() => expect(document.body.querySelector('[data-settings-page="repositories"] [role="group"]')?.textContent).toContain('https://github.com/acme/alpha.git'));
  await settings('alpha', 'inference', projects);
  expect(document.body.querySelector('[data-settings-page="inference"]')?.textContent).toContain('The profile of Alpha');
  const shown: readonly ProjectSurfaceId[] = ['contacts', 'environment', 'automations'];
  for (const page of shown) {
    await settings('alpha', page, projects);
    expect(document.body.querySelector(`[data-settings-page="${page}"]`)?.textContent).toContain(`${page} surface`);
  }
});

it('opens another page of the same project from the nav, the same page of another project from the picker, and leaves through Back', async () => {
  const onOpen = vi.fn();
  const onBack = vi.fn();
  await settings('alpha', 'contacts', projects, { onOpen, onBack });
  await act(() => document.body.querySelector<HTMLElement>('[data-settings-nav="environment"]')!.click());
  expect(onOpen).toHaveBeenLastCalledWith('alpha', 'environment');
  await click('Project');
  await act(() => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === 'Beta')!.click());
  expect(onOpen).toHaveBeenLastCalledWith('beta', 'contacts');
  await act(() => document.body.querySelector<HTMLElement>('[data-back]')!.click());
  expect(onBack).toHaveBeenCalledTimes(1);
});
