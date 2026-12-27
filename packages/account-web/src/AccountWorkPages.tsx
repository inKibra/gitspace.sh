import { rpcErrorMessage } from './rpc-error-message.js';
import { formatBytes } from './inspector/artifact-upload.js';
import { rpcClient } from './rpc-client.js';
import { Badge, Button, Card, CardContent, CardDescription, CardFooter, CardGroup, CardHeader, CardTitle, InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger, Switch, TabsSubtle, TabsSubtleItem, Tooltip } from '@gitspace/ui';
import { Archive, Fingerprint01, FolderPlus, Plus, RefreshCcw01, Trash01, XClose } from '@untitledui/icons';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isGitSpaceSourceRepository, type BaseRewriteCounts, type CloudProjectOperation, type OriginCheckInterval, type ProjectCopyOperation } from '@gitspace/protocol';
import { AccountSidebarContext, reportArchive, type SidebarArchive, type SidebarSpaceSummary } from './AppSidebar.js';
import { CreateProjectDialog, CreateWorkspaceDialog, EmptyState, PageCanvas, PageHeader, PHASE_LABEL, PHASES, spaceHolderLabel, workspacePhaseLabel, workspaceStatusLabel, WorkspaceStatusDot, type GitSpaceShellProps, type ProjectLifecycleView, type SpaceHolderView, type WorkspaceView } from './GitSpaceShell.js';
import { WorkspaceGraph, type WorkspaceGraphItem } from './WorkspaceGraph.js';
import type { Directory } from './useAccountDirectory.js';
import { glyph } from './glyph.js';
import { useMachineRefusals } from './machine-refusals.js';
import { ProjectPermissionContext } from './project-permission.js';
import { navigateProductUrl, projectSettingsUrl, setProductRoute, settingsOfProjectUrl, settingsUrl } from './routes.js';
import { latestOperation, MachineCopyProgress, OperationCardActions, operationActive, OperationProgress, OperationStatusLine } from './OperationProgress.js';
import { useToasts, type Toast } from './toasts.js';
import { StackToasts, useStackToast } from './sidebar/stack-toast.js';
import { checkProjectOrigin, copyProjectInAndAttach, resetProjectBase, startProjectGitHubInstall, updateProjectBase } from './project-origin.js';
import { RepositoryAccessCard, type CopyMachine } from './GitHubAccess.js';
import type { GitHubRepositoryReach } from '@gitspace/protocol/github';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type { RepositoryChangePreview, WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import { useLiveChanges } from './live-notices.js';
import type { JoinableProject } from '@gitspace/protocol/account-directory';
import { procedureStepUp, type AccountRole } from '@gitspace/protocol/teams';
import { JoinProjectDialog, useConfirmedChange } from './settings/team-flows.js';
import { Facts, FlowDialog, FlowError, Hint, refusalOf, Summary } from './settings/team-kit.js';
import { ChangeRepositoryDialog, WaitingRepositoryNote } from './settings/people-repository-changes.js';

export interface AccountWorkPagesProps {
  projects: readonly ProjectLifecycleView[];
  directory: Directory;
  loading: boolean;
  onRefresh(): void;
  onOpenWorkspace(projectId: string, workspaceId: string): void;
  onOpenProject(projectId: string): void;
  actions: Pick<GitSpaceShellProps, 'onCreateProject' | 'onCreateWorkspace' | 'onRenameWorkspace' | 'onArchiveProject' | 'onRestoreProject' | 'onDeleteProject' | 'onDeleteWorkspace' | 'onSetWorkspaceRelations'> & {
    onArchiveWorkspace?: (workspaceId: string) => Promise<SidebarArchive>;
    onReleaseMachines?: (workspaceId: string) => void | Promise<void>;
    onRestoreWorkspace?: (workspaceId: string) => void | Promise<void>;
    /** Switches the project's base branch; `proof` is the person's `project.base-branch.set` step-up. */
    onSetProjectBaseBranch?: (projectId: string, expectedRevision: number, baseBranch: string, proof: string | null) => void | Promise<void>;
  };
  /** Every project's operations its views show (the account directory's), newest first. */
  operations?: readonly CloudProjectOperation[];
  /** The projects an Admin is not in, by name and member count only, and joining one as Lead, which answers why not or
   * null. */
  joinable?: { projects: readonly JoinableProject[]; accountRole: AccountRole; onJoin(projectId: string): Promise<string | null> };
}

interface AccountWorkspace extends WorkspaceGraphItem {
  holder: SpaceHolderView;
  statusLabel: string;
  freshness: 'fresh' | 'stale' | 'unknown';
  creation?: SidebarSpaceSummary['creation'];
}

function selectOptions(options: readonly { value: string; label: ReactNode }[]): ReactNode {
  return <SelectContent>{options.map((option, index) => <SelectItem value={option.value} index={index} key={option.value}>{option.label}</SelectItem>)}</SelectContent>;
}

function summaryFreshness(summary: SidebarSpaceSummary | undefined): 'fresh' | 'stale' | 'unknown' {
  return summary?.freshness ?? (summary?.status ? 'fresh' : 'unknown');
}

function summaryStatusLabel(summary: SidebarSpaceSummary | undefined): string {
  if (!summary) return 'Status unknown';
  const freshness = summaryFreshness(summary);
  const label = workspaceStatusLabel(summary);
  return freshness === 'stale' ? `Last recorded: ${label}` : freshness === 'unknown' ? 'Status unknown' : label;
}

function accountWorkspaces(projects: readonly ProjectLifecycleView[], directory: Directory): AccountWorkspace[] {
  return projects.flatMap((project) => (directory[project.id]?.workspaces ?? []).map((workspace) => ({
    id: workspace.id,
    projectId: project.id,
    projectName: project.name,
    name: workspace.name,
    branch: workspace.branch,
    closedAt: workspace.closedAt,
    // A saved null is deliberately unassigned; absent metadata is unknown.
    phase: workspace.definition?.phase,
    holder: workspace.summary?.holder ?? { kind: 'unknown' as const },
    status: workspace.summary?.status,
    statusLabel: summaryStatusLabel(workspace.summary),
    freshness: summaryFreshness(workspace.summary),
    creation: workspace.summary?.creation,
  })));
}

function WorkspaceStatus({ workspace }: { workspace: AccountWorkspace }) {
  return <span className="flex items-center gap-2 text-caption text-muted-foreground" data-freshness={workspace.freshness}>
    <WorkspaceStatusDot space={workspace} />
    {workspace.statusLabel}
    {spaceHolderLabel(workspace) ? <span className="truncate text-muted-foreground/70">· {spaceHolderLabel(workspace)}</span> : null}
  </span>;
}

function DirectoryCoverage({ projects, directory, loading, onRefresh }: Pick<AccountWorkPagesProps, 'projects' | 'directory' | 'loading' | 'onRefresh'>) {
  const missing = projects.filter((project) => project.lifecycle !== 'deleting' && !directory[project.id]);
  const errors = projects.filter((project) => directory[project.id]?.error);
  const missingNames = missing.map((project) => project.name).join(', ');
  useToasts([
    missing.length ? { key: `directory-coverage:${missingNames}`, tone: 'warning', persistent: true, message: `Workspace coverage unavailable: ${missingNames}.` } : null,
    ...errors.map((project): Toast => ({ key: `directory-coverage:${project.id}:${directory[project.id]!.error}`, tone: 'warning', persistent: true, message: `${project.name}: ${directory[project.id]!.error} Saved entries remain visible; coverage may be incomplete.`, action: { label: 'Refresh', onClick: onRefresh } })),
  ]);
  return <div className="flex flex-col gap-1 px-8 pt-4 text-caption text-muted-foreground" aria-live="polite">
    <div className="flex items-center justify-between gap-3"><span>{loading ? 'Refreshing the team’s directory…' : 'The team’s saved workspaces and recorded status. Viewing does not open a workspace.'}</span><Button variant="ghost" size="compact" onClick={onRefresh} leadingIcon={glyph(RefreshCcw01)}>Refresh</Button></div>
  </div>;
}

export function AccountWorkPages(props: AccountWorkPagesProps) {
  const { projects, directory, loading, onRefresh, onOpenWorkspace, onOpenProject, actions, operations = [], joinable } = props;
  const accountSidebar = useContext(AccountSidebarContext);
  const current = useRef(props);
  current.current = props;
  const workspaces = useMemo(() => accountWorkspaces(projects, directory), [projects, directory]);
  const [newWorkspaceProject, setNewWorkspaceProject] = useState<string | null>(null);
  const [newProject, setNewProject] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const clearCreate = () => { setNewWorkspaceProject(null); setError(null); };
  const open = (workspace: AccountWorkspace) => onOpenWorkspace(workspace.projectId, workspace.id);
  const canCreateProject = !!actions.onCreateProject;
  const canCreateWorkspace = !!actions.onCreateWorkspace;
  useLayoutEffect(() => {
    accountSidebar?.({
      view: 'projects', selected: null, machines: [],
      projects: projects.map((project) => ({ id: project.id, name: project.name, lifecycle: project.lifecycle, remote: project.remote, ...directory[project.id], workspaces: directory[project.id]?.workspaces ?? [] })),
      onView: (next) => navigateProductUrl(setProductRoute(new URL(window.location.href), next)),
      onSelectProject: (id) => current.current.onOpenProject(id),
      onSelectWorkspace: (workspace) => current.current.onOpenWorkspace(workspace.projectId, workspace.id),
      onNewProject: canCreateProject ? () => setNewProject(true) : undefined,
      onNewWorkspace: canCreateWorkspace ? setNewWorkspaceProject : undefined,
    });
  }, [accountSidebar, projects, directory, canCreateProject, canCreateWorkspace]);
  useLayoutEffect(() => () => { accountSidebar?.(null); }, [accountSidebar]);
  return <StackToasts><div className="flex min-h-0 min-w-0 flex-1 flex-col">
    <DirectoryCoverage projects={projects} directory={directory} loading={loading} onRefresh={onRefresh} />
    <ProjectsView projects={projects} workspaces={workspaces} directory={directory} operations={operations} onOpen={open} onOpenProject={onOpenProject} {...actions}
      joinable={joinable?.accountRole === 'admin' && joinable.projects.length ? <JoinableProjects projects={joinable.projects} onJoin={joinable.onJoin} /> : null} />
    {actions.onCreateWorkspace && newWorkspaceProject ? <CreateWorkspaceDialog key={newWorkspaceProject} projectId={newWorkspaceProject} repositories={projects.find((project) => project.id === newWorkspaceProject)?.repositories} workspaces={workspaces} pending={pending} error={error} onOpenChange={(next) => { if (!next) clearCreate(); }} onSubmit={async (input) => {
      if (pendingRef.current) return;
      pendingRef.current = true; setPending(true); setError(null);
      try { await actions.onCreateWorkspace!(input); clearCreate(); onRefresh(); }
      catch (failure) { setError(rpcErrorMessage(failure, 'Create workspace')); }
      finally { pendingRef.current = false; setPending(false); }
    }} /> : null}
    {actions.onCreateProject ? <CreateProjectDialog open={newProject} onOpenChange={(next) => { setNewProject(next); if (!next) setError(null); }} pending={pending} error={newProject ? error : null} onSubmit={async (input) => {
      if (pendingRef.current) return;
      pendingRef.current = true; setPending(true); setError(null);
      try { await actions.onCreateProject!(input); setNewProject(false); onRefresh(); }
      catch (failure) { setError(rpcErrorMessage(failure, 'Create project')); }
      finally { pendingRef.current = false; setPending(false); }
    }} /> : null}
  </div></StackToasts>;
}

/** For an Admin, the projects they aren't in: a name-only card each, with Join project and the project's Environment,
 * whose Instructions Owners and Admins edit in every project. */
function JoinableProjects({ projects, onJoin }: { projects: readonly JoinableProject[]; onJoin(projectId: string): Promise<string | null> }) {
  const [joining, setJoining] = useState<JoinableProject | null>(null);
  return <section aria-label="Projects you’re not in" className="flex flex-col gap-3">
    <div className="flex flex-col gap-1">
      <h2 className="text-title font-semibold text-foreground">Projects you’re not in</h2>
      <p className="max-w-3xl text-caption text-muted-foreground">As an Admin you see only the projects you’re a member of: not their workspaces, conversations or members. Join project adds you as Lead; its member list marks that you joined, and the audit log records it. Environment edits a project’s Instructions without joining it.</p>
    </div>
    <CardGroup orientation="inline" border="outlined" separated>
      {projects.map((project, index) => <Card key={project.projectId} index={index} size="compact" data-joinable={project.projectId}>
        <CardHeader>
          <CardTitle><span className="flex items-center gap-2">{project.name}<Badge size="compact" color="gray">Not a member</Badge></span></CardTitle>
          <CardDescription>{project.memberCount} {project.memberCount === 1 ? 'member' : 'members'}</CardDescription>
        </CardHeader>
        <CardFooter>
          <Button variant="secondary" size="compact" leadingIcon={glyph(FolderPlus)} onClick={() => setJoining(project)}>Join project</Button>
          <Button variant="ghost" size="compact" aria-label={`Environment of ${project.name}`} onClick={() => navigateProductUrl(projectSettingsUrl(project.projectId, 'environment'))}>Environment</Button>
        </CardFooter>
      </Card>)}
    </CardGroup>
    {joining ? <JoinProjectDialog project={{ id: joining.projectId, name: joining.name }} onJoin={() => onJoin(joining.projectId)} onJoined={() => navigateProductUrl(settingsOfProjectUrl('people', joining.projectId))} onClose={() => setJoining(null)} /> : null}
  </section>;
}
function ProjectsView({ projects, workspaces, directory, operations, joinable, onOpen, onOpenProject, onReleaseMachines, onArchiveWorkspace, onRestoreWorkspace, onCreateProject, onCreateWorkspace, onArchiveProject, onRestoreProject, onDeleteProject, onDeleteWorkspace }: {
  projects: readonly ProjectLifecycleView[];
  workspaces: readonly AccountWorkspace[];
  directory: Directory;
  operations: readonly CloudProjectOperation[];
  joinable: ReactNode;
  onOpen: (workspace: AccountWorkspace) => void;
  onOpenProject?: (projectId: string) => void;
  onReleaseMachines?: AccountWorkPagesProps['actions']['onReleaseMachines'];
  onArchiveWorkspace?: AccountWorkPagesProps['actions']['onArchiveWorkspace'];
  onRestoreWorkspace?: (workspaceId: string) => void | Promise<void>;
  onCreateProject?: GitSpaceShellProps['onCreateProject'];
  onCreateWorkspace?: GitSpaceShellProps['onCreateWorkspace'];
  onArchiveProject?: GitSpaceShellProps['onArchiveProject'];
  onRestoreProject?: GitSpaceShellProps['onRestoreProject'];
  onDeleteProject?: GitSpaceShellProps['onDeleteProject'];
  onDeleteWorkspace?: GitSpaceShellProps['onDeleteWorkspace'];
}) {
  const machineRefusals = useMachineRefusals(), toast = useStackToast();
  const allows = useContext(ProjectPermissionContext);
  const [filter, setFilter] = useState<'active' | 'archived' | 'all'>('active');
  const [projectDialog, setProjectDialog] = useState(false);
  const [workspaceDialog, setWorkspaceDialog] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  // The project whose Archive or Delete dialog is open; the dialog reads its current revision from `projects`.
  const [confirming, setConfirming] = useState<{ kind: 'archive' | 'delete'; projectId: string } | null>(null);
  const confirmingProject = projects.find((project) => project.id === confirming?.projectId);
  useToasts([error && !projectDialog && workspaceDialog === null ? { key: `project-operation:${error}`, tone: 'error', message: error, onDismiss: () => setError(null) } : null]);
  const visible = projects.filter((project) => filter === 'all' || (filter === 'archived' ? project.lifecycle === 'archived' : project.lifecycle !== 'archived' && project.lifecycle !== 'deleting'));
  const run = async (action: () => unknown, close?: () => void): Promise<void> => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try { await action(); close?.(); } catch (failure) { setError(rpcErrorMessage(failure, 'Project operation')); } finally { pendingRef.current = false; setPending(false); }
  };
  return <PageCanvas>
    <PageHeader kicker="Repositories" title="Projects" actions={<>
      <Select value={filter} onValueChange={(value) => setFilter(value as typeof filter)}><SelectTrigger aria-label="Project filter" />{selectOptions([{ value: 'active', label: 'Active' }, { value: 'archived', label: 'Archived' }, { value: 'all', label: 'All' }])}</Select>
      {onCreateProject ? <Button variant="primary" onClick={() => setProjectDialog(true)} leadingIcon={glyph(Plus)}>New project</Button> : null}
    </>} />
    <div className="flex flex-col gap-6">
      {visible.map((project) => {
        // Archiving, restoring and deleting a project are its settings' (`PROCEDURE_POLICY`).
        const managed = allows(project.id, 'project.settings');
        const items = workspaces.filter((workspace) => workspace.projectId === project.id);
        const open = items.filter((workspace) => !workspace.closedAt);
        const archived = items.filter((workspace) => !!workspace.closedAt);
        const projectOperations = operations.filter((operation) => operation.projectId === project.id);
        const projectOperation = latestOperation(projectOperations, null);
        // One project change at a time: its lifecycle actions wait while one runs.
        const busy = projectOperation !== null && operationActive(projectOperation);
        const lifecycleOperation = latestOperation(projectOperations, null, ['project.archive', 'project.restore', 'project.delete']);
        const workspaceOperation = (workspace: AccountWorkspace) => {
          const operation = latestOperation(projectOperations, workspace.id, ['workspace.archive', 'workspace.restore', 'workspace.delete']);
          return operation && operation.state !== 'succeeded' ? operation : null;
        };
        return <section key={project.id} className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <button type="button" className="flex min-h-10 min-w-0 max-w-full items-center gap-2 text-left" onClick={() => onOpenProject?.(project.id)}>
              <span className="truncate text-title font-semibold text-foreground">{project.name}</span>
              <Badge variant="dot" size="compact" color={project.lifecycle === 'active' ? 'green' : project.lifecycle === 'archived' || project.lifecycle === 'cloud-only' ? 'gray' : 'amber'}>{project.lifecycle === 'cloud-only' ? 'Cloud only' : project.lifecycle}</Badge>
              {project.role === 'gitspace-source' ? <Badge size="compact" color="gray">Built in</Badge> : null}
            </button>
            <div className="flex flex-wrap items-center gap-1 max-sm:-ml-2">
              {project.lifecycle !== 'deleting' ? <Button variant="ghost" size="compact" aria-label={`Settings for ${project.name}`} onClick={() => navigateProductUrl(projectSettingsUrl(project.id, 'repositories'))}>Settings</Button> : null}
              {project.lifecycle === 'active' && onCreateWorkspace ? <Button variant="secondary" size="compact" onClick={() => setWorkspaceDialog(project.id)} leadingIcon={glyph(Plus)}>Workspace</Button> : null}
              {!busy && managed && project.role !== 'gitspace-source' && project.lifecycle === 'active' && onArchiveProject ? <Button variant="ghost" size="compact" disabled={pending} onClick={() => setConfirming({ kind: 'archive', projectId: project.id })} leadingIcon={glyph(Archive)}>Archive</Button> : null}
              {!busy && managed && project.lifecycle === 'archived' && onRestoreProject ? <Button variant="ghost" size="compact" disabled={pending} onClick={() => void run(() => onRestoreProject(project.id, project.revision))} leadingIcon={glyph(RefreshCcw01)}>Restore</Button> : null}
              {!busy && managed && project.role !== 'gitspace-source' && project.lifecycle !== 'deleting' && onDeleteProject ? <Button variant="ghost" size="compact" disabled={pending} onClick={() => setConfirming({ kind: 'delete', projectId: project.id })} leadingIcon={glyph(Trash01)}>Delete</Button> : null}
            </div>
          </div>
          {lifecycleOperation && lifecycleOperation.state !== 'succeeded' ? <OperationProgress operation={lifecycleOperation} /> : null}
          <ProjectOrigin project={project} operations={projectOperations} />
          <CardGroup orientation="inline" border="outlined" separated>
            {open.map((workspace, index) => {
              const operation = workspaceOperation(workspace), releaseRefusal = machineRefusals(workspace.id).change;
              return <Card key={workspace.id} index={index} size="compact" onClick={() => onOpen(workspace)} label={`Open ${workspace.name}`}>
                <CardHeader>
                  <CardTitle>{workspace.name}</CardTitle>
                  <CardDescription><span className="font-mono">{workspace.branch}</span></CardDescription>
                  {operation ? <span className="text-caption text-muted-foreground"><OperationStatusLine operation={operation} /></span> : <WorkspaceStatus workspace={workspace} />}
                </CardHeader>
                <CardContent><Badge variant="dot" size="compact" color="gray">{workspacePhaseLabel(workspace.phase)}</Badge></CardContent>
                <CardFooter>
                  {operation?.state === 'failed' ? <OperationCardActions operation={operation} /> : operation ? null : <>
                    {onReleaseMachines && !workspace.creation ? <Tooltip content={releaseRefusal ?? 'Release machine caches; keep the cloud workspace and conversations'} side="top"><Button variant="ghost" size="icon-compact" aria-label={`Release machine caches for ${workspace.name}`} disabled={pending || releaseRefusal !== null} onClick={() => void run(() => onReleaseMachines(workspace.id))}><XClose width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                    {onArchiveWorkspace && !workspace.creation && allows(project.id, 'workspace.archive') ? <Tooltip content="Archive workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Archive ${workspace.name}`} disabled={pending} onClick={() => void run(async () => reportArchive(toast, workspace.name, await onArchiveWorkspace(workspace.id), () => `${workspace.name} archived`))}><Archive width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                    {onDeleteWorkspace && allows(project.id, 'workspace.delete') ? <Tooltip content="Delete workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Delete ${workspace.name}`} disabled={pending} onClick={() => void run(() => onDeleteWorkspace(workspace.id))}><Trash01 width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                  </>}
                </CardFooter>
              </Card>;
            })}
            {archived.map((workspace, index) => {
              const operation = workspaceOperation(workspace);
              return <Card key={workspace.id} index={open.length + index} size="compact" onClick={() => onOpen(workspace)} label={`Open ${workspace.name}`}>
                <CardHeader>
                  <CardTitle><span className="flex items-center gap-2 text-muted-foreground"><Archive width={14} height={14} strokeWidth={1.5} />{workspace.name}</span></CardTitle>
                  <CardDescription>{operation ? <OperationStatusLine operation={operation} /> : 'Archived'}</CardDescription>
                </CardHeader>
                <CardFooter>
                  {operation?.state === 'failed' ? <OperationCardActions operation={operation} /> : operation ? null : <>
                    {onRestoreWorkspace && allows(project.id, 'workspace.archive') ? <Tooltip content="Restore workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Restore ${workspace.name}`} disabled={pending} onClick={() => void run(() => onRestoreWorkspace(workspace.id))}><RefreshCcw01 width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                    {onDeleteWorkspace && allows(project.id, 'workspace.delete') ? <Tooltip content="Delete workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Delete ${workspace.name}`} disabled={pending} onClick={() => void run(() => onDeleteWorkspace(workspace.id))}><Trash01 width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                  </>}
                </CardFooter>
              </Card>;
            })}
          </CardGroup>
          {!items.length ? <p className="text-caption text-muted-foreground">{!directory[project.id] || directory[project.id]?.error ? 'Saved workspaces are unavailable. Refresh to check this project.' : 'No saved workspaces.'}</p> : null}
        </section>;
      })}
      {!visible.length ? <EmptyState title="No projects" description={filter === 'archived' ? 'Nothing is archived.' : 'Create a project or import a repository to start.'} /> : null}
      {joinable}
    </div>
    {onCreateProject ? <CreateProjectDialog open={projectDialog} onOpenChange={(open) => { setProjectDialog(open); if (!open) setError(null); }} pending={pending} error={projectDialog ? error : null} onSubmit={(input) => run(() => onCreateProject(input), () => setProjectDialog(false))} /> : null}
    {onCreateWorkspace ? <CreateWorkspaceDialog key={workspaceDialog ?? 'closed'} projectId={workspaceDialog} repositories={projects.find((project) => project.id === workspaceDialog)?.repositories} workspaces={workspaces} onOpenChange={(open) => { if (!open) { setWorkspaceDialog(null); setError(null); } }} pending={pending} error={workspaceDialog ? error : null} onSubmit={(input) => run(() => onCreateWorkspace(input), () => setWorkspaceDialog(null))} /> : null}
    {confirming?.kind === 'archive' && confirmingProject && onArchiveProject ? <ArchiveProjectDialog project={confirmingProject} onArchive={onArchiveProject} onClose={() => setConfirming(null)} /> : null}
    {confirming?.kind === 'delete' && confirmingProject && onDeleteProject ? <DeleteProjectDialog project={confirmingProject} workspaces={workspaces.filter((workspace) => workspace.projectId === confirmingProject.id).map((workspace) => workspace.name)} onDelete={onDeleteProject} onClose={() => setConfirming(null)} /> : null}
  </PageCanvas>;
}

/** Archiving a project, confirmed with the person's passkey (a `project.archive` step-up naming it). It queues the
 * archive, which shows on the project until it ends. */
function ArchiveProjectDialog({ project, onArchive, onClose }: { project: ProjectLifecycleView; onArchive: NonNullable<GitSpaceShellProps['onArchiveProject']>; onClose(): void }) {
  const change = useConfirmedChange(procedureStepUp('project.archive', { projectId: project.id, expectedRevision: project.revision })?.action ?? null, async (proof) => {
    try { await onArchive(project.id, project.revision, proof); }
    catch (failure) { return refusalOf(failure, 'Archive project'); }
    onClose();
    return null;
  });
  return <FlowDialog id="archive-project" title={`Archive ${project.name}?`} onClose={onClose}
    footer={<>
      <Button variant="secondary" disabled={change.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>Archive with passkey</Button>
    </>}>
    <Facts title="What happens" items={['Its workspaces’ runtimes stop.', 'It leaves the active projects; Restore, under Archived, brings it back.']} />
    <Hint>Archiving a project needs your passkey.</Hint>
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** Deleting a project and its workspaces (`workspaces`, their names), confirmed with the person's passkey (a
 * `project.delete` step-up naming it). A running workspace's Git LFS changes are asked about before the delete is sent. */
function DeleteProjectDialog({ project, workspaces, onDelete, onClose }: { project: ProjectLifecycleView; workspaces: readonly string[]; onDelete: NonNullable<GitSpaceShellProps['onDeleteProject']>; onClose(): void }) {
  const change = useConfirmedChange(procedureStepUp('project.delete', { projectId: project.id, expectedRevision: project.revision })?.action ?? null, async (proof) => {
    try { await onDelete(project.id, project.revision, proof); }
    catch (failure) { return refusalOf(failure, 'Delete project'); }
    onClose();
    return null;
  });
  const facts = workspaces.length === 0 ? ['It has no workspaces.'] : [
    `Its ${workspaces.length === 1 ? 'workspace is' : `${workspaces.length} workspaces are`} deleted with it: ${workspaces.join(', ')}.`,
    'Their conversations, files and cloud records are removed.',
  ];
  return <FlowDialog id="delete-project" title={`Delete ${project.name}?`} description="This cannot be undone." onClose={onClose}
    footer={<>
      <Button variant="secondary" disabled={change.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>Delete with passkey</Button>
    </>}>
    <Facts title="What happens" items={facts} />
    <Hint>Deleting a project needs your passkey. If a running workspace has Git LFS changes not yet committed, GitSpace asks about them before deleting.</Hint>
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** One project setting: its name (with a longer explanation on hover), its value with at most one short line under it,
 * and its actions. Changing a setting opens its field in place of the value. */
export function SettingRow({ label, hint, value, note, actions }: { label: string; hint?: string; value: ReactNode; note?: ReactNode; actions?: ReactNode }) {
  const name = <span className="text-caption font-medium text-muted-foreground">{label}</span>;
  return <div className="grid grid-cols-[8.5rem_minmax(0,1fr)_auto] items-center gap-x-4 border-b border-border py-3 last:border-b-0">
    {hint ? <Tooltip content={hint} side="top"><span className="w-fit cursor-help underline decoration-dotted underline-offset-4">{name}</span></Tooltip> : name}
    <div className="flex min-w-0 flex-col gap-0.5 text-body">{value}{note ? <span className="text-caption text-muted-foreground">{note}</span> : null}</div>
    <div className="flex items-center gap-1">{actions}</div>
  </div>;
}

/** A setting's field while it is being changed, with its explanation and Save / Cancel. */
function SettingEditor({ label, placeholder, help, valid, pending, error, onSave, onCancel }: { label: string; placeholder: string; help: string; valid(value: string): boolean; pending: boolean; error: string | null; onSave(value: string): void; onCancel(): void }) {
  const [value, setValue] = useState('');
  const next = value.trim();
  return <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (!pending && valid(next)) onSave(next); }}>
    <InputGroup><InputField index={0} label={label} placeholder={placeholder} value={value} onChange={setValue} disabled={pending} autoFocus /></InputGroup>
    <p className="text-caption text-muted-foreground">{help}</p>
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    <div className="flex gap-2"><Button type="submit" variant="secondary" size="compact" loading={pending} disabled={!valid(next)}>Save</Button><Button type="button" variant="ghost" size="compact" disabled={pending} onClick={onCancel}>Cancel</Button></div>
  </form>;
}

/** Runs one setting change at a time; a failure stays on the open field. */
function useSettingChange(action: string) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const save = async (change: () => Promise<unknown>) => {
    if (pendingRef.current) return;
    pendingRef.current = true; setPending(true); setError(null);
    try { await change(); setEditing(false); }
    catch (failure) { setError(rpcErrorMessage(failure, action)); }
    finally { pendingRef.current = false; setPending(false); }
  };
  return { editing, pending, error, open: () => { setError(null); setEditing(true); }, cancel: () => setEditing(false), save };
}

/** Project settings › Repositories: each of the project's repositories (`github.repositoryAccess`) with its address,
 * base branch and origin, and how GitSpace reaches it. One GitSpace cannot reach shows the ways in, the project page's
 * access card; `onAttachMachine` opens the project's Environment. A project of several repositories, connected at
 * creation, lists them read-only with each one's folder in every workspace; the origin rows are its first's. */
export function ProjectRepositories({ project, operations, onSetBaseBranch, machines, onAttachMachine }: { project: ProjectLifecycleView; operations: readonly CloudProjectOperation[]; onSetBaseBranch?: AccountWorkPagesProps['actions']['onSetProjectBaseBranch']; machines: readonly CopyMachine[]; onAttachMachine(): void }) {
  const [repositories, setRepositories] = useState<readonly GitHubRepositoryReach[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let current = true;
    void rpcClient.github.repositoryAccess({ projectId: project.id }).then((result) => {
      if (!current) return;
      if (result.status === 'error') setError(rpcErrorMessage(result.error, 'Read the project\'s repositories'));
      else { setError(null); setRepositories(result.value); }
    });
    return () => { current = false; };
  }, [project.id, project.repositoryReference, reads]);
  const several = (project.repositories?.length ?? 1) > 1;
  return <section aria-label="Repositories" className="flex flex-col">
    {error ? <p role="alert" className="py-3 text-caption text-destructive">{error}</p> : repositories === null ? <p className="py-3 text-caption text-muted-foreground">Loading repositories…</p> : null}
    {(repositories ?? []).map((repository, index) => {
      const access = repository.access;
      const bridged = access.state !== 'ready' && access.state !== 'awaits-copy' && !access.awaitsCopy ? access.bridge : null;
      // The project page's rule: what it walls off until there is a way in, this shows the ways in for.
      const walled = access.state === 'ready' || bridged ? null : access.state !== 'needs-machine' || access.awaitsCopy ? access : null;
      const entry = project.repositories?.find((candidate) => candidate.id === repository.id);
      return <div key={repository.id} role="group" aria-label={repository.url ?? 'No origin'} className="flex flex-col border-b border-border last:border-b-0">
        {several && entry
          ? <>
              <SettingRow label="Repository" value={<span className="truncate font-mono text-caption">{repository.url ?? 'No origin'}</span>} />
              <SettingRow label="Folder" hint="Where every workspace holds this repository. A project's repositories are connected when it is created and stay as they are." value={<span className="font-mono text-caption">{entry.path}/</span>} />
              <SettingRow label="Base branch" hint="The branch new workspaces start this repository from, read from its origin when the project was created." value={<span className="font-mono text-caption">{entry.baseBranch}</span>} />
            </>
          : <>
              <ProjectRepositoryRow project={project} url={repository.url} />
              <ProjectBaseBranchRow project={project} operations={operations} onSetBaseBranch={onSetBaseBranch} />
            </>}
        {repository.url === null ? null : <SettingRow label="Reached" hint="How GitSpace reads this repository: itself (public, or through your GitHub App), through one of your machines with that machine’s SSH key, or not yet."
          value={access.state === 'ready'
            ? <span className="flex items-center gap-2"><Badge variant="dot" size="compact" color="green">GitSpace Cloud</Badge><span className="text-caption text-muted-foreground">Public, or through your GitHub App</span></span>
            : bridged
              ? <span className="flex items-center gap-2"><Badge variant="dot" size="compact" color={bridged.online ? 'green' : 'amber'}>Through {bridged.label}</Badge><span className="text-caption text-muted-foreground">{bridged.online ? 'With that machine’s SSH key' : `Origin sync paused: ${bridged.label} is offline`}</span></span>
              : walled
                ? <Badge variant="dot" size="compact" color="amber">Not reachable</Badge>
                : <span className="flex items-center gap-2"><Badge variant="dot" size="compact" color="amber">Needs a machine</Badge><span className="text-caption text-muted-foreground">Attach a machine whose SSH key can read it to sync its origin</span></span>}
          actions={!walled && !bridged && access.state === 'needs-machine' ? <Button variant="ghost" size="compact" onClick={onAttachMachine}>Attach a machine</Button> : null} />}
        {walled ? <div className="py-3"><RepositoryAccessCard access={walled} copy={{ machines, onCopy: async (machineId, progress) => { await copyProjectInAndAttach(project.id, machineId, progress); setReads((count) => count + 1); } }}
          onInstall={() => startProjectGitHubInstall(project.id)} onOpenSettings={() => navigateProductUrl(settingsUrl('github'))} onAttachMachine={onAttachMachine} /></div> : null}
        {index === 0 ? <>
          <SettingRow label="Origin" hint={`Whether this project's copy of ${project.baseBranch} is behind origin/${project.baseBranch}.`} value={<ProjectOrigin project={project} operations={operations} />} />
          <ProjectOriginCheckRow project={project} />
          <ProjectAutoUpdateBaseRow project={project} />
          <ProjectFollowRewritesRow project={project} />
          <ProjectUncommittedFilesRow projectId={project.id} />
        </> : null}
      </div>;
    })}
  </section>;
}

/** A repository's address; changing it moves the project to a fork or a moved repository. Where people join with GitHub, the
 * repository says who gets the project: an Owner or Admin reads who could then join before they change it, and anybody
 * else's change waits for one of them, which the row says. For the GitSpace project, one line says what its repository means
 * for releases. */
function ProjectRepositoryRow({ project, url }: { project: ProjectLifecycleView; url: string | null }) {
  const change = useSettingChange('Change repository');
  const [standing, setStanding] = useState<{ change: WaitingRepositoryChange | null; deciders: readonly string[] } | null>(null);
  const [asking, setAsking] = useState<{ repositoryUrl: string; preview: RepositoryChangePreview } | null>(null);
  const [reads, setReads] = useState(0);
  const notices = useLiveChanges(accountLiveKey('github'));
  useEffect(() => {
    let live = true;
    void rpcClient.project.repositoryChange({ projectId: project.id }).then((answer) => { if (live && answer.status === 'ok') setStanding(answer.value); });
    return () => { live = false; };
  }, [project.id, project.repositoryReference, notices, reads]);
  const set = (repositoryUrl: string) => rpcClient.project.setRepository({ projectId: project.id, expectedRevision: project.revision, repositoryUrl });
  const save = async (repositoryUrl: string) => {
    const now = await rpcClient.project.repositoryChange({ projectId: project.id });
    if (now.status === 'error') throw now.error;
    if (now.value.decides) {
      const read = await rpcClient.team.repositories.preview({ projectId: project.id, repositoryUrl });
      if (read.status === 'error') throw read.error;
      if (!read.value.known || read.value.people.length) { setAsking({ repositoryUrl, preview: read.value }); return; }
    }
    const result = await set(repositoryUrl);
    if (result.status === 'ok') return;
    // A change that waits now is no failure: the row says for whom.
    const after = await rpcClient.project.repositoryChange({ projectId: project.id });
    if (after.status === 'error' || !after.value.change || after.value.change.changeId === now.value.change?.changeId) throw result.error;
    setStanding(after.value);
  };
  const upstream = isGitSpaceSourceRepository(url);
  return <>
    <SettingRow label="Repository"
      value={change.editing
        ? <SettingEditor label="New repository address" placeholder="https://github.com/owner/repository" help="For a fork or a moved repository: the repository's root URL, an SSH address, or owner/repository for GitHub. Workspaces keep their branches; the base space reads from the new origin." valid={(value) => value !== ''} pending={change.pending} error={change.error}
          onSave={(repositoryUrl) => void change.save(() => save(repositoryUrl))} onCancel={change.cancel} />
        : <span className="truncate font-mono text-caption">{url ?? 'No origin'}</span>}
      note={change.editing ? undefined : standing?.change ? <WaitingRepositoryNote change={standing.change} deciders={standing.deciders} onEnded={() => setReads((count) => count + 1)} />
        : project.role !== 'gitspace-source' ? undefined : upstream ? 'Published GitSpace releases launch as they are.' : 'GitSpace releases arrive as merges; launching builds on a machine.'}
      actions={change.editing || project.lifecycle !== 'active' || url === null ? null : <Button variant="ghost" size="compact" onClick={change.open}>Change</Button>} />
    {asking ? <ChangeRepositoryDialog project={project.name} repositoryUrl={asking.repositoryUrl} preview={asking.preview} onClose={() => setAsking(null)} act={async () => {
      const result = await set(asking.repositoryUrl);
      if (result.status === 'error') return refusalOf(result.error, 'Change repository');
      setAsking(null);
      return null;
    }} /> : null}
  </>;
}

/** The base branch, and its switch while it runs: Save opens the switch's dialog, where the person's passkey queues the
 * switch, which shows here until it ends. */
function ProjectBaseBranchRow({ project, operations, onSetBaseBranch }: { project: ProjectLifecycleView; operations: readonly CloudProjectOperation[]; onSetBaseBranch?: AccountWorkPagesProps['actions']['onSetProjectBaseBranch'] }) {
  const [editing, setEditing] = useState(false);
  // The branch Save named, while its dialog is open.
  const [branch, setBranch] = useState<string | null>(null);
  const projectOperation = latestOperation(operations, null);
  const busy = projectOperation !== null && operationActive(projectOperation);
  const switching = latestOperation(operations, null, ['project.setBaseBranch']);
  const minutes = switching?.state === 'succeeded' ? Math.floor((Date.now() - Date.parse(switching.updatedAt)) / 60_000) : null;
  return <>
    <SettingRow label="Base branch"
      value={editing && onSetBaseBranch
        ? <SettingEditor label="New base branch" placeholder={project.baseBranch} help="Existing workspaces keep their branches; stack status will compare against the new base. The base workspace must have no uncommitted changes. The switch runs in the background: you can leave this page." valid={(value) => value !== '' && value !== project.baseBranch} pending={branch !== null} error={null}
          onSave={setBranch} onCancel={() => setEditing(false)} />
        : <div className="flex flex-col gap-2">
            <span className="font-mono text-caption">{project.baseBranch}</span>
            {switching && switching.state !== 'succeeded' ? <OperationProgress operation={switching} /> : null}
          </div>}
      note={editing || minutes === null || !switching?.summary ? undefined : `Switched ${switching.summary} ${minutes === 0 ? 'just now' : `${minutes} min ago`}.`}
      actions={editing || busy || !onSetBaseBranch || project.lifecycle !== 'active' ? null : <Button variant="ghost" size="compact" onClick={() => setEditing(true)}>Change</Button>} />
    {branch !== null && onSetBaseBranch ? <BaseBranchDialog project={project} branch={branch} onSetBaseBranch={onSetBaseBranch} onClose={() => setBranch(null)} onSwitched={() => { setBranch(null); setEditing(false); }} /> : null}
  </>;
}

/** Switching a project's base branch to `branch`, confirmed with the person's passkey (a `project.base-branch.set`
 * step-up naming the project and the branch). */
function BaseBranchDialog({ project, branch, onSetBaseBranch, onClose, onSwitched }: {
  project: ProjectLifecycleView; branch: string; onSetBaseBranch: NonNullable<AccountWorkPagesProps['actions']['onSetProjectBaseBranch']>; onClose(): void; onSwitched(): void;
}) {
  const change = useConfirmedChange(procedureStepUp('project.setBaseBranch', { projectId: project.id, expectedRevision: project.revision, baseBranch: branch })?.action ?? null, async (proof) => {
    try { await onSetBaseBranch(project.id, project.revision, branch, proof); }
    catch (failure) { return refusalOf(failure, 'Change base branch'); }
    onSwitched();
    return null;
  });
  return <FlowDialog id="switch-base-branch" title={`Switch ${project.name}’s base branch?`} description="Existing workspaces keep their branches; stack status will compare against the new base." onClose={onClose}
    footer={<>
      <Button variant="secondary" disabled={change.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>Switch with passkey</Button>
    </>}>
    <Summary rows={[['From', <span key="from" className="font-mono">{project.baseBranch}</span>], ['To', <span key="to" className="font-mono">{branch}</span>]]} />
    <Hint>Switching the base branch needs your passkey. The switch runs in the background: you can leave this page.</Hint>
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** What the project's large files that nobody committed take in the cloud; no row while there are none. */
function ProjectUncommittedFilesRow({ projectId }: { projectId: string }) {
  const [used, setUsed] = useState<{ bytes: number; maxBytes: number } | null>(null);
  useEffect(() => {
    let current = true;
    void rpcClient.project.uncommittedFiles({ projectId }).then((result) => { if (current && result.status === 'ok') setUsed(result.value); });
    return () => { current = false; };
  }, [projectId]);
  if (!used || used.bytes === 0) return null;
  return <SettingRow label="Uncommitted large files" hint="The newest state of each large file (Git LFS) that nobody committed, so every computer of the workspace has it. Without room a file stays on its computer until it is committed."
    value={<span className="tabular-nums">{formatBytes(used.bytes)} of {formatBytes(used.maxBytes)}</span>} />;
}

const ORIGIN_CHECK_LABEL: Record<OriginCheckInterval, string> = { daily: 'Once a day', 'every-6-hours': 'Every 6 hours', hourly: 'Every hour', manual: 'Only when I ask' };
const ORIGIN_CHECK_INTERVALS: readonly OriginCheckInterval[] = ['daily', 'every-6-hours', 'hourly', 'manual'];

/** Check the origin: how often GitSpace reads this project's origin on its own. */
function ProjectOriginCheckRow({ project }: { project: ProjectLifecycleView }) {
  const [checked, setChecked] = useState<OriginCheckInterval | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void rpcClient.project.remote.checkInterval({ projectId: project.id }).then((result) => {
      if (!current) return;
      if (result.status === 'error') setError(rpcErrorMessage(result.error, 'Read when the origin is checked'));
      else setChecked(result.value.interval);
    });
    return () => { current = false; };
  }, [project.id]);
  if (project.repositoryReference === null) return null;
  return <SettingRow label="Check the origin" hint="Repositories your GitHub App is installed on report pushes at once; this check covers the rest. A private repository read only through one of your machines is checked when you open the project or press Check origin, never on this schedule."
    value={<div className="flex flex-col gap-1">
      <div className="w-44"><Select size="compact" value={checked ?? ''} disabled={checked === null} onValueChange={(value) => {
        const next = ORIGIN_CHECK_INTERVALS.find((candidate) => candidate === value);
        if (!next) return;
        setError(null);
        void rpcClient.project.remote.setCheckInterval({ projectId: project.id, interval: next }).then((result) => {
          if (result.status === 'error') setError(rpcErrorMessage(result.error, 'Set when the origin is checked'));
          else setChecked(result.value.interval);
        });
      }}><SelectTrigger aria-label="Check the origin" placeholder="Loading…" /><SelectContent>{ORIGIN_CHECK_INTERVALS.map((value, index) => <SelectItem key={value} value={value} index={index}>{ORIGIN_CHECK_LABEL[value]}</SelectItem>)}</SelectContent></Select></div>
      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    </div>} />;
}

/** Follow rewrites of the base branch: when on, Check origin, Update base, a machine copy and a push reset the project's
 * copy to an origin that rewrote it, each keeping the replaced head; when off, the project page asks first. */
function ProjectFollowRewritesRow({ project }: { project: ProjectLifecycleView }) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (project.repositoryReference === null) return null;
  const follow = chosen ?? project.rewrite?.follow ?? false;
  const branch = project.baseBranch;
  return <SettingRow label={`Follow rewrites of ${branch}`} hint={`For an origin that force-pushes ${branch}, such as a generated branch. When on, GitSpace resets the project's ${branch} to origin's rewritten history on its own; when off, the project page asks you to confirm each reset. Every reset keeps the replaced head, and Restore previous ${branch} puts it back.`}
    value={<div className="flex flex-col gap-1">
      <Switch aria-label={`Follow rewrites of ${branch}`} label={follow ? 'On' : 'Off'} checked={follow} disabled={pending || project.lifecycle !== 'active'} onToggle={() => {
        setPending(true); setError(null);
        void rpcClient.project.remote.setFollowRewrites({ projectId: project.id, follow: !follow }).then((result) => {
          if (result.status === 'error') setError(rpcErrorMessage(result.error, `Follow rewrites of ${branch}`));
          else setChosen(result.value.follow);
        }).finally(() => setPending(false));
      }} />
      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    </div>} />;
}

/** Auto-update the base branch: when on, pushes to origin's base branch and scheduled origin checks queue Update base
 * automatically; if an auto-update fails, the project agent is asked to repair it or explain why. */
function ProjectAutoUpdateBaseRow({ project }: { project: ProjectLifecycleView }) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (project.repositoryReference === null) return null;
  const enabled = chosen ?? project.rewrite?.autoUpdate ?? false;
  const branch = project.baseBranch;
  return <SettingRow label={`Auto-update ${branch}`} hint={`When on, pushes to origin/${branch} and scheduled origin checks run Update base automatically. If an automatic update fails, GitSpace prompts the project agent to repair it or explain what went wrong.`}
    value={<div className="flex flex-col gap-1">
      <Switch aria-label={`Auto-update ${branch}`} label={enabled ? 'On' : 'Off'} checked={enabled} disabled={pending || project.lifecycle !== 'active'} onToggle={() => {
        setPending(true); setError(null);
        void rpcClient.project.remote.setAutoUpdateBase({ projectId: project.id, enabled: !enabled }).then((result) => {
          if (result.status === 'error') setError(rpcErrorMessage(result.error, `Auto-update ${branch}`));
          else setChosen(result.value.enabled);
        }).finally(() => setPending(false));
      }} />
      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    </div>} />;
}

/** A rewrite's three counts as one line; a count GitSpace could not read says so. */
function rewriteCountsLine(counts: BaseRewriteCounts): string {
  const count = (value: number | null, what: string) => `${value === null ? '?' : value.toLocaleString('en-US')} ${what}`;
  return [count(counts.added, 'new on origin'), count(counts.replaced, 'replaced'), count(counts.onlyInGitSpace, 'only in GitSpace')].join(' · ');
}

/** A reset of the base branch, confirmed with the person's passkey (a `project.base.reset` step-up naming the project,
 * `to` and `expected`, the copy's head they saw): to origin's rewritten history, or back to the head the last reset
 * replaced. `facts` name what it changes, counts included. */
function ResetBaseDialog({ project, to, expected, facts, onCopy, onClose }: {
  project: ProjectLifecycleView; to: 'origin' | 'previous'; expected: string; facts: readonly ReactNode[]; onCopy(copy: ProjectCopyOperation): void; onClose(): void;
}) {
  const branch = project.baseBranch;
  const change = useConfirmedChange(procedureStepUp('project.resetBase', { projectId: project.id, to, expected })?.action ?? null, async (proof) => {
    try { await resetProjectBase(project.id, to, expected, proof, onCopy); }
    catch (failure) { return refusalOf(failure, to === 'origin' ? `Reset ${branch} to origin` : `Restore previous ${branch}`); }
    onClose();
    return null;
  });
  return <FlowDialog id={to === 'origin' ? 'reset-base' : 'restore-base'} title={to === 'origin' ? `Reset ${branch} to origin?` : `Restore previous ${branch}?`} onClose={onClose}
    footer={<>
      <Button variant="secondary" disabled={change.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>{to === 'origin' ? 'Reset with passkey' : 'Restore with passkey'}</Button>
    </>}>
    <Facts title="What happens" items={facts} />
    <Hint>{to === 'origin' ? 'Resetting' : 'Restoring'} the base branch needs your passkey. If {branch} moved since this page read it, nothing changes and you are told where it is now.</Hint>
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** The base branch against its origin: whether GitSpace's copy is behind, when the origin was last checked, Update base
 * and Check origin. Update base runs in the background and shows here until it ends; results arrive through the
 * project list like any other project change. When origin rewrote the base branch, a banner names the three counts and
 * offers Reset to origin; after a reset, its line names the kept ref and offers Restore previous. */
function ProjectOrigin({ project, operations }: { project: ProjectLifecycleView; operations: readonly CloudProjectOperation[] }) {
  const [pending, setPending] = useState<'update' | 'check' | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [copy, setCopy] = useState<ProjectCopyOperation | null>(null);
  const [confirming, setConfirming] = useState<'origin' | 'previous' | null>(null);
  if (project.repositoryReference === null || project.lifecycle === 'deleting') return null;
  const remote = project.remote;
  const branch = project.baseBranch;
  const diverged = project.rewrite?.diverged?.branch === branch ? project.rewrite.diverged : null;
  const lastReset = project.rewrite?.lastReset?.branch === branch ? project.rewrite.lastReset : null;
  const projectOperation = latestOperation(operations, null);
  const busy = projectOperation !== null && operationActive(projectOperation);
  const updating = latestOperation(operations, null, ['project.updateBase']);
  const run = async (action: 'update' | 'check') => {
    if (pendingRef.current) return;
    pendingRef.current = true; setPending(action); setError(null);
    try { await (action === 'update' ? updateProjectBase(project.id, setCopy) : checkProjectOrigin(project.id, project.rewrite?.follow ?? false)); }
    catch (failure) { setError(rpcErrorMessage(failure, action === 'update' ? 'Update base' : 'Check origin')); }
    finally { pendingRef.current = false; setPending(null); setCopy(null); }
  };
  const restore = lastReset && !busy && project.lifecycle === 'active' ? <Button variant="ghost" size="compact" onClick={() => setConfirming('previous')}>Restore previous {branch}</Button> : null;
  return <div className="flex flex-col gap-2">
    {diverged ? <div role="region" aria-label={`Origin rewrote ${branch}`} className="flex flex-col gap-2 rounded-md border border-border p-3 text-caption">
      <div className="flex flex-wrap items-center gap-2">
        <Badge size="compact" color="amber">Origin rewrote <span className="font-mono">{branch}</span></Badge>
        <span className="text-muted-foreground">origin/{branch} at <span className="font-mono">{diverged.origin.slice(0, 7)}</span> no longer builds on the project’s <span className="font-mono">{diverged.copy.slice(0, 7)}</span></span>
      </div>
      <p data-rewrite-counts="">{rewriteCountsLine(diverged)}</p>
      {busy || project.lifecycle !== 'active' ? null : <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="compact" onClick={() => setConfirming('origin')}>Reset {branch} to origin</Button>
        {restore}
      </div>}
    </div> : null}
    {lastReset && !diverged ? <div role="status" aria-label={`Last reset of ${branch}`} className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
      <span>{lastReset.kind === 'restore' ? 'Restored' : 'Reset'} {branch} <span className="font-mono">{lastReset.from.slice(0, 7)} → {lastReset.to.slice(0, 7)}</span> {new Date(lastReset.at).toLocaleString()}{lastReset.kind === 'restore' ? '' : ` · ${rewriteCountsLine(lastReset)}`} · kept as <span className="font-mono">{lastReset.kept}</span></span>
      {restore}
    </div> : null}
    <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
      {remote?.behind ? <Badge size="compact" color="amber">Behind origin</Badge> : null}
      <span>{remote === null ? 'Origin not checked yet' : remote.head === null ? `origin/${branch} does not exist · checked ${new Date(remote.checkedAt).toLocaleString()}` : `origin/${branch} checked ${new Date(remote.checkedAt).toLocaleString()}`}</span>
      {!busy && remote?.behind && !diverged && project.lifecycle === 'active' ? <Button variant="secondary" size="compact" loading={pending === 'update'} disabled={pending !== null} onClick={() => void run('update')}>Update base</Button> : null}
      {busy ? null : <Button variant="ghost" size="compact" loading={pending === 'check'} disabled={pending !== null} onClick={() => void run('check')} leadingIcon={glyph(RefreshCcw01)}>Check origin</Button>}
      {error ? <p role="alert" className="w-full text-caption text-destructive">{error}</p> : null}
    </div>
    {copy?.state === 'running' ? <MachineCopyProgress copy={copy} /> : null}
    {updating && updating.state !== 'succeeded' ? <OperationProgress operation={updating} /> : null}
    {confirming === 'origin' && diverged ? <ResetBaseDialog project={project} to="origin" expected={diverged.copy} onCopy={setCopy} onClose={() => setConfirming(null)} facts={[
      `${rewriteCountsLine(diverged)}.`,
      <span key="move">The project’s {branch} moves from <span className="font-mono">{diverged.copy.slice(0, 7)}</span> to origin’s <span className="font-mono">{diverged.origin.slice(0, 7)}</span>; the replaced head is kept under <span className="font-mono">refs/gitspace/replaced/{branch}/…</span>, and Restore previous {branch} puts it back.</span>,
      diverged.onlyInGitSpace === null ? `GitSpace could not count the commits of ${branch} that were only ever in GitSpace; any stay under the kept ref.` : diverged.onlyInGitSpace === 0 ? `No commit of ${branch} was only in GitSpace.` : `${diverged.onlyInGitSpace.toLocaleString('en-US')} ${diverged.onlyInGitSpace === 1 ? 'commit was' : 'commits were'} only ever in GitSpace: they leave ${branch} and stay under the kept ref.`,
      'A clean, idle base workspace moves to the new head; a busy or changed one is left for later. Workspaces keep their branches and show “base rewritten” with the command to move them.',
    ]} /> : null}
    {confirming === 'previous' && lastReset ? <ResetBaseDialog project={project} to="previous" expected={lastReset.to} onCopy={setCopy} onClose={() => setConfirming(null)} facts={[
      <span key="move">The project’s {branch} moves back from <span className="font-mono">{lastReset.to.slice(0, 7)}</span> to <span className="font-mono">{lastReset.from.slice(0, 7)}</span>, the head the last reset kept as <span className="font-mono">{lastReset.kept}</span>.</span>,
      `The head it replaces is kept under a new ref, so this can be undone the same way.`,
      'A clean, idle base workspace moves with it; a busy or changed one is left for later.',
    ]} /> : null}
  </div>;
}
