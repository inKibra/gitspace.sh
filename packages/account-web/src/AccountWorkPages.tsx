import { rpcErrorMessage } from './rpc-error-message.js';
import { rpcClient } from './rpc-client.js';
import { Badge, Button, Card, CardContent, CardDescription, CardFooter, CardGroup, CardHeader, CardTitle, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger, TabsSubtle, TabsSubtleItem, Tooltip } from '@gitspace/ui';
import { Archive, Plus, RefreshCcw01, Trash01, XClose } from '@untitledui/icons';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isGitSpaceSourceRepository, type CloudProjectOperation, type OriginCheckInterval, type ProjectCopyOperation } from '@gitspace/protocol';
import { AccountSidebarContext, type SidebarSpaceSummary } from './AppSidebar.js';
import { CreateProjectDialog, CreateWorkspaceDialog, EmptyState, PageCanvas, PageHeader, PHASE_LABEL, PHASES, spaceHolderLabel, workspacePhaseLabel, workspaceStatusLabel, WorkspaceStatusDot, type GitSpaceShellProps, type ProjectLifecycleView, type SpaceHolderView, type WorkspaceView } from './GitSpaceShell.js';
import { WorkspaceGraph, type WorkspaceGraphItem } from './WorkspaceGraph.js';
import type { Directory } from './useAccountDirectory.js';
import { glyph } from './glyph.js';
import { browserPluginsUrl, navigateProductUrl, setProductRoute } from './routes.js';
import { useInference } from './InferenceContext.js';
import { ProjectInferenceSelector } from './InferencePage.js';
import { latestOperation, MachineCopyProgress, OperationCardActions, operationActive, OperationProgress, OperationStatusLine } from './OperationProgress.js';
import { useToasts, type Toast } from './toasts.js';
import { checkProjectOrigin, copyProjectInAndAttach, startProjectGitHubInstall, updateProjectBase } from './project-origin.js';
import { RepositoryAccessCard, type CopyMachine } from './GitHubAccess.js';
import type { GitHubRepositoryReach } from '@gitspace/protocol/github';

export interface AccountWorkPagesProps {
  projects: readonly ProjectLifecycleView[];
  directory: Directory;
  loading: boolean;
  onRefresh(): void;
  onOpenWorkspace(projectId: string, workspaceId: string): void;
  onOpenProject(projectId: string): void;
  actions: Pick<GitSpaceShellProps, 'onCreateProject' | 'onCreateWorkspace' | 'onArchiveWorkspace' | 'onRenameWorkspace' | 'onArchiveProject' | 'onRestoreProject' | 'onDeleteProject' | 'onDeleteWorkspace' | 'onSetWorkspaceRelations'> & {
    onReleaseMachines?: (workspaceId: string) => void | Promise<void>;
    onRestoreWorkspace?: (workspaceId: string) => void | Promise<void>;
    onSetProjectBaseBranch?: (projectId: string, expectedRevision: number, baseBranch: string) => void | Promise<void>;
  };
  /** Controls which project's Settings dialog is open; omit to let the Projects view own it. */
  settingsProjectId?: string | null;
  onSettingsProjectChange?(projectId: string | null): void;
  /** Every project's operations its views show (the account directory's), newest first. */
  operations?: readonly CloudProjectOperation[];
  /** The account's online machines, which can copy in a repository GitSpace cannot read itself. */
  machines?: readonly CopyMachine[];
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
    <div className="flex items-center justify-between gap-3"><span>{loading ? 'Refreshing account directory…' : 'Account-wide saved workspaces and recorded status. Viewing does not open a workspace.'}</span><Button variant="ghost" size="compact" onClick={onRefresh} leadingIcon={glyph(RefreshCcw01)}>Refresh</Button></div>
  </div>;
}

export function AccountWorkPages(props: AccountWorkPagesProps) {
  const { projects, directory, loading, onRefresh, onOpenWorkspace, onOpenProject, actions, settingsProjectId, onSettingsProjectChange, operations = [], machines = [] } = props;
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
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col">
    <DirectoryCoverage projects={projects} directory={directory} loading={loading} onRefresh={onRefresh} />
    <ProjectsView projects={projects} workspaces={workspaces} directory={directory} operations={operations} machines={machines} onOpen={open} onOpenProject={onOpenProject} {...actions} settingsProjectId={settingsProjectId} onSettingsProjectChange={onSettingsProjectChange} />
    {actions.onCreateWorkspace && newWorkspaceProject ? <CreateWorkspaceDialog key={newWorkspaceProject} projectId={newWorkspaceProject} workspaces={workspaces} pending={pending} error={error} onOpenChange={(next) => { if (!next) clearCreate(); }} onSubmit={async (input) => {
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
  </div>;
}
function ProjectsView({ projects, workspaces, directory, operations, machines, onOpen, onOpenProject, onReleaseMachines, onArchiveWorkspace, onRestoreWorkspace, onCreateProject, onCreateWorkspace, onArchiveProject, onRestoreProject, onDeleteProject, onDeleteWorkspace, onSetProjectBaseBranch, settingsProjectId: requestedSettingsProjectId, onSettingsProjectChange }: {
  projects: readonly ProjectLifecycleView[];
  workspaces: readonly AccountWorkspace[];
  directory: Directory;
  operations: readonly CloudProjectOperation[];
  machines: readonly CopyMachine[];
  onOpen: (workspace: AccountWorkspace) => void;
  onOpenProject?: (projectId: string) => void;
  onReleaseMachines?: AccountWorkPagesProps['actions']['onReleaseMachines'];
  onArchiveWorkspace?: GitSpaceShellProps['onArchiveWorkspace'];
  onRestoreWorkspace?: (workspaceId: string) => void | Promise<void>;
  onCreateProject?: GitSpaceShellProps['onCreateProject'];
  onCreateWorkspace?: GitSpaceShellProps['onCreateWorkspace'];
  onArchiveProject?: GitSpaceShellProps['onArchiveProject'];
  onRestoreProject?: GitSpaceShellProps['onRestoreProject'];
  onDeleteProject?: GitSpaceShellProps['onDeleteProject'];
  onDeleteWorkspace?: GitSpaceShellProps['onDeleteWorkspace'];
  onSetProjectBaseBranch?: AccountWorkPagesProps['actions']['onSetProjectBaseBranch'];
  settingsProjectId?: string | null;
  onSettingsProjectChange?: (projectId: string | null) => void;
}) {
  const inference = useInference();
  const [ownedSettingsProjectId, setOwnedSettingsProjectId] = useState<string | null>(null);
  const settingsProjectId = requestedSettingsProjectId === undefined ? ownedSettingsProjectId : requestedSettingsProjectId;
  const setSettingsProjectId = (projectId: string | null) => {
    if (requestedSettingsProjectId === undefined) setOwnedSettingsProjectId(projectId);
    onSettingsProjectChange?.(projectId);
  };
  const settingsProject = projects.find((project) => project.id === settingsProjectId && project.lifecycle !== 'deleting') ?? null;
  const [filter, setFilter] = useState<'active' | 'archived' | 'all'>('active');
  const [projectDialog, setProjectDialog] = useState(false);
  const [workspaceDialog, setWorkspaceDialog] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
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
          <div className="flex items-center justify-between gap-3">
            <button type="button" className="flex min-h-10 min-w-0 items-center gap-2 text-left" onClick={() => onOpenProject?.(project.id)}>
              <span className="truncate text-title font-semibold text-foreground">{project.name}</span>
              <Badge variant="dot" size="compact" color={project.lifecycle === 'active' ? 'green' : project.lifecycle === 'archived' || project.lifecycle === 'cloud-only' ? 'gray' : 'amber'}>{project.lifecycle === 'cloud-only' ? 'Cloud only' : project.lifecycle}</Badge>
              {project.role === 'gitspace-source' ? <Badge size="compact" color="gray">Built in</Badge> : null}
            </button>
            <div className="flex items-center gap-1">
              {project.lifecycle !== 'deleting' ? <Button variant="ghost" size="compact" aria-label={`Settings for ${project.name}`} onClick={() => setSettingsProjectId(project.id)}>Settings</Button> : null}
              {project.lifecycle === 'active' && onCreateWorkspace ? <Button variant="secondary" size="compact" onClick={() => setWorkspaceDialog(project.id)} leadingIcon={glyph(Plus)}>Workspace</Button> : null}
              {!busy && project.role !== 'gitspace-source' && project.lifecycle === 'active' && onArchiveProject ? <Button variant="ghost" size="compact" disabled={pending} onClick={() => void run(() => onArchiveProject(project.id, project.revision))} leadingIcon={glyph(Archive)}>Archive</Button> : null}
              {!busy && project.lifecycle === 'archived' && onRestoreProject ? <Button variant="ghost" size="compact" disabled={pending} onClick={() => void run(() => onRestoreProject(project.id, project.revision))} leadingIcon={glyph(RefreshCcw01)}>Restore</Button> : null}
              {!busy && project.role !== 'gitspace-source' && project.lifecycle !== 'deleting' && onDeleteProject ? <Button variant="ghost" size="compact" disabled={pending} onClick={() => void run(() => onDeleteProject(project.id, project.revision))} leadingIcon={glyph(Trash01)}>Delete</Button> : null}
            </div>
          </div>
          {lifecycleOperation && lifecycleOperation.state !== 'succeeded' ? <OperationProgress operation={lifecycleOperation} /> : null}
          <ProjectOrigin project={project} operations={projectOperations} />
          <CardGroup orientation="inline" border="outlined" separated>
            {open.map((workspace, index) => {
              const operation = workspaceOperation(workspace);
              return <Card key={workspace.id} index={index} size="compact" onClick={() => onOpen(workspace)} label={`Open ${workspace.name}`}>
                <CardHeader>
                  <CardTitle>{workspace.name}</CardTitle>
                  <CardDescription><span className="font-mono">{workspace.branch}</span></CardDescription>
                  {operation ? <span className="text-caption text-muted-foreground"><OperationStatusLine operation={operation} /></span> : <WorkspaceStatus workspace={workspace} />}
                </CardHeader>
                <CardContent><Badge variant="dot" size="compact" color="gray">{workspacePhaseLabel(workspace.phase)}</Badge></CardContent>
                <CardFooter>
                  {operation?.state === 'failed' ? <OperationCardActions operation={operation} /> : operation ? null : <>
                    {onReleaseMachines && !workspace.creation ? <Tooltip content="Release machine caches; keep the cloud workspace and conversations" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Release machine caches for ${workspace.name}`} disabled={pending} onClick={() => void run(() => onReleaseMachines(workspace.id))}><XClose width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                    {onArchiveWorkspace && !workspace.creation ? <Tooltip content="Archive workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Archive ${workspace.name}`} disabled={pending} onClick={() => void run(() => onArchiveWorkspace(workspace.id))}><Archive width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                    {onDeleteWorkspace ? <Tooltip content="Delete workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Delete ${workspace.name}`} disabled={pending} onClick={() => void run(() => onDeleteWorkspace(workspace.id))}><Trash01 width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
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
                    {onRestoreWorkspace ? <Tooltip content="Restore workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Restore ${workspace.name}`} disabled={pending} onClick={() => void run(() => onRestoreWorkspace(workspace.id))}><RefreshCcw01 width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                    {onDeleteWorkspace ? <Tooltip content="Delete workspace" side="top"><Button variant="ghost" size="icon-compact" aria-label={`Delete ${workspace.name}`} disabled={pending} onClick={() => void run(() => onDeleteWorkspace(workspace.id))}><Trash01 width={16} height={16} strokeWidth={1.5} /></Button></Tooltip> : null}
                  </>}
                </CardFooter>
              </Card>;
            })}
          </CardGroup>
          {!items.length ? <p className="text-caption text-muted-foreground">{!directory[project.id] || directory[project.id]?.error ? 'Saved workspaces are unavailable. Refresh to check this project.' : 'No saved workspaces.'}</p> : null}
        </section>;
      })}
      {!visible.length ? <EmptyState title="No projects" description={filter === 'archived' ? 'Nothing is archived.' : 'Create a project or import a repository to start.'} /> : null}
    </div>
    <Dialog open={settingsProject !== null} onOpenChange={(open) => { if (!open) setSettingsProjectId(null); }}><DialogContent className="max-w-2xl max-h-[90dvh] overflow-y-auto">
      <DialogHeader><DialogTitle>{settingsProject?.name} settings</DialogTitle><DialogDescription>Settings shared by every workspace in this project.</DialogDescription></DialogHeader>
      {settingsProject ? <div className="flex flex-col">
        <ProjectRepositories key={`repositories-${settingsProject.id}`} project={settingsProject} operations={operations.filter((operation) => operation.projectId === settingsProject.id)} onSetBaseBranch={onSetProjectBaseBranch} machines={machines}
          onAttachMachine={() => { setSettingsProjectId(null); onOpenProject?.(settingsProject.id); }} />
        {inference ? <SettingRow label="Inference" hint="The canonical inference profile for every workspace in this project. Running work keeps its admitted profile; new work uses the new assignment. Manage models, agents, and credentials under Navigate → Inference."
          value={<ProjectInferenceSelector key={settingsProject.id} projectId={settingsProject.id} projectName={settingsProject.name} />} /> : null}
        <SettingRow label="Browsers" value={<span className="text-caption text-muted-foreground">Which of your Chromes agents here may use</span>}
          actions={<Button variant="ghost" size="compact" onClick={() => { setSettingsProjectId(null); navigateProductUrl(browserPluginsUrl()); }}>Plugins → Browsers</Button>} />
      </div> : null}
      <DialogFooter><Button variant="secondary" onClick={() => setSettingsProjectId(null)}>Done</Button></DialogFooter>
    </DialogContent></Dialog>
    {onCreateProject ? <CreateProjectDialog open={projectDialog} onOpenChange={(open) => { setProjectDialog(open); if (!open) setError(null); }} pending={pending} error={projectDialog ? error : null} onSubmit={(input) => run(() => onCreateProject(input), () => setProjectDialog(false))} /> : null}
    {onCreateWorkspace ? <CreateWorkspaceDialog key={workspaceDialog ?? 'closed'} projectId={workspaceDialog} workspaces={workspaces} onOpenChange={(open) => { if (!open) { setWorkspaceDialog(null); setError(null); } }} pending={pending} error={workspaceDialog ? error : null} onSubmit={(input) => run(() => onCreateWorkspace(input), () => setWorkspaceDialog(null))} /> : null}
  </PageCanvas>;
}

/** One project setting: its name (with a longer explanation on hover), its value with at most one short line under it,
 * and its actions. Changing a setting opens its field in place of the value. */
function SettingRow({ label, hint, value, note, actions }: { label: string; hint?: string; value: ReactNode; note?: ReactNode; actions?: ReactNode }) {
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

/** Project settings › Repositories: each of the project's repositories (`github.repositoryAccess`; today the origin
 * alone, and no way to add another) with its address, base branch and origin, and how GitSpace reaches it. One GitSpace
 * cannot reach shows the ways in, the project page's access card; `onAttachMachine` opens the project's Environment. */
function ProjectRepositories({ project, operations, onSetBaseBranch, machines, onAttachMachine }: { project: ProjectLifecycleView; operations: readonly CloudProjectOperation[]; onSetBaseBranch?: AccountWorkPagesProps['actions']['onSetProjectBaseBranch']; machines: readonly CopyMachine[]; onAttachMachine(): void }) {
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
  const openGitHubSettings = () => {
    const url = setProductRoute(new URL(window.location.href), 'settings');
    url.searchParams.set('section', 'github');
    navigateProductUrl(url);
  };
  return <section aria-label="Repositories" className="flex flex-col">
    <h3 className="border-b border-border pb-2 text-body font-semibold text-foreground">Repositories</h3>
    {error ? <p role="alert" className="py-3 text-caption text-destructive">{error}</p> : repositories === null ? <p className="py-3 text-caption text-muted-foreground">Loading repositories…</p> : null}
    {(repositories ?? []).map((repository) => {
      const access = repository.access;
      const bridged = access.state !== 'ready' && access.state !== 'awaits-copy' && !access.awaitsCopy ? access.bridge : null;
      // The project page's rule: what it walls off until there is a way in, this shows the ways in for.
      const walled = access.state === 'ready' || bridged ? null : access.state !== 'needs-machine' || access.awaitsCopy ? access : null;
      return <div key={repository.id} role="group" aria-label={repository.url ?? 'No origin'} className="flex flex-col border-b border-border last:border-b-0">
        <ProjectRepositoryRow project={project} url={repository.url} />
        <ProjectBaseBranchRow project={project} operations={operations} onSetBaseBranch={onSetBaseBranch} />
        {repository.url === null ? null : <SettingRow label="Reached" hint="How GitSpace reads this repository: itself (public, or through your GitHub App), through one of your machines with the account SSH key, or not yet."
          value={access.state === 'ready'
            ? <span className="flex items-center gap-2"><Badge variant="dot" size="compact" color="green">GitSpace Cloud</Badge><span className="text-caption text-muted-foreground">Public, or through your GitHub App</span></span>
            : bridged
              ? <span className="flex items-center gap-2"><Badge variant="dot" size="compact" color={bridged.online ? 'green' : 'amber'}>Through {bridged.label}</Badge><span className="text-caption text-muted-foreground">{bridged.online ? 'A machine with your account SSH key' : `Origin sync paused: ${bridged.label} is offline`}</span></span>
              : walled
                ? <Badge variant="dot" size="compact" color="amber">Not reachable</Badge>
                : <span className="flex items-center gap-2"><Badge variant="dot" size="compact" color="amber">Needs a machine</Badge><span className="text-caption text-muted-foreground">Attach a machine with your account SSH key to sync its origin</span></span>}
          actions={!walled && !bridged && access.state === 'needs-machine' ? <Button variant="ghost" size="compact" onClick={onAttachMachine}>Attach a machine</Button> : null} />}
        {walled ? <div className="py-3"><RepositoryAccessCard access={walled} copy={{ machines, onCopy: async (machineId, progress) => { await copyProjectInAndAttach(project.id, machineId, progress); setReads((count) => count + 1); } }}
          onInstall={() => startProjectGitHubInstall(project.id)} onOpenSettings={openGitHubSettings} onAttachMachine={onAttachMachine} /></div> : null}
        <SettingRow label="Origin" hint={`Whether this project's copy of ${project.baseBranch} is behind origin/${project.baseBranch}.`} value={<ProjectOrigin project={project} operations={operations} />} />
        <ProjectOriginCheckRow project={project} />
      </div>;
    })}
  </section>;
}

/** A repository's address; changing it moves the project to a fork or a moved repository. For the GitSpace project,
 * one line says what its repository means for releases. */
function ProjectRepositoryRow({ project, url }: { project: ProjectLifecycleView; url: string | null }) {
  const change = useSettingChange('Change repository');
  const upstream = isGitSpaceSourceRepository(url);
  return <SettingRow label="Repository"
    value={change.editing
      ? <SettingEditor label="New repository address" placeholder="https://github.com/owner/repository" help="For a fork or a moved repository: the repository's root URL, an SSH address, or owner/repository for GitHub. Workspaces keep their branches; the base space reads from the new origin." valid={(value) => value !== ''} pending={change.pending} error={change.error}
        onSave={(repositoryUrl) => void change.save(async () => {
          const result = await rpcClient.project.setRepository({ projectId: project.id, expectedRevision: project.revision, repositoryUrl });
          if (result.status === 'error') throw result.error;
        })} onCancel={change.cancel} />
      : <span className="truncate font-mono text-caption">{url ?? 'No origin'}</span>}
    note={change.editing || project.role !== 'gitspace-source' ? undefined : upstream ? 'Published GitSpace releases launch as they are.' : 'GitSpace releases arrive as merges; launching builds on a machine.'}
    actions={change.editing || project.lifecycle !== 'active' || url === null ? null : <Button variant="ghost" size="compact" onClick={change.open}>Change</Button>} />;
}

/** The base branch, and its switch while it runs: Save queues the switch, which shows here until it ends. */
function ProjectBaseBranchRow({ project, operations, onSetBaseBranch }: { project: ProjectLifecycleView; operations: readonly CloudProjectOperation[]; onSetBaseBranch?: AccountWorkPagesProps['actions']['onSetProjectBaseBranch'] }) {
  const change = useSettingChange('Change base branch');
  const projectOperation = latestOperation(operations, null);
  const busy = projectOperation !== null && operationActive(projectOperation);
  const switching = latestOperation(operations, null, ['project.setBaseBranch']);
  const minutes = switching?.state === 'succeeded' ? Math.floor((Date.now() - Date.parse(switching.updatedAt)) / 60_000) : null;
  return <SettingRow label="Base branch"
    value={change.editing && onSetBaseBranch
      ? <SettingEditor label="New base branch" placeholder={project.baseBranch} help="Existing workspaces keep their branches; stack status will compare against the new base. The base workspace must have no uncommitted changes. The switch runs in the background: you can close this dialog." valid={(value) => value !== '' && value !== project.baseBranch} pending={change.pending} error={change.error}
        onSave={(branch) => void change.save(async () => { await onSetBaseBranch(project.id, project.revision, branch); })} onCancel={change.cancel} />
      : <div className="flex flex-col gap-2">
          <span className="font-mono text-caption">{project.baseBranch}</span>
          {switching && switching.state !== 'succeeded' ? <OperationProgress operation={switching} /> : null}
        </div>}
    note={change.editing || minutes === null || !switching?.summary ? undefined : `Switched ${switching.summary} ${minutes === 0 ? 'just now' : `${minutes} min ago`}.`}
    actions={change.editing || busy || !onSetBaseBranch || project.lifecycle !== 'active' ? null : <Button variant="ghost" size="compact" onClick={change.open}>Change</Button>} />;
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

/** The base branch against its origin: whether GitSpace's copy is behind, when the origin was last checked, Update base
 * and Check origin. Update base runs in the background and shows here until it ends; results arrive through the
 * project list like any other project change. */
function ProjectOrigin({ project, operations }: { project: ProjectLifecycleView; operations: readonly CloudProjectOperation[] }) {
  const [pending, setPending] = useState<'update' | 'check' | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [copy, setCopy] = useState<ProjectCopyOperation | null>(null);
  if (project.repositoryReference === null || project.lifecycle === 'deleting') return null;
  const remote = project.remote;
  const projectOperation = latestOperation(operations, null);
  const busy = projectOperation !== null && operationActive(projectOperation);
  const updating = latestOperation(operations, null, ['project.updateBase']);
  const run = async (action: 'update' | 'check') => {
    if (pendingRef.current) return;
    pendingRef.current = true; setPending(action); setError(null);
    try { await (action === 'update' ? updateProjectBase(project.id, setCopy) : checkProjectOrigin(project.id)); }
    catch (failure) { setError(rpcErrorMessage(failure, action === 'update' ? 'Update base' : 'Check origin')); }
    finally { pendingRef.current = false; setPending(null); setCopy(null); }
  };
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
      {remote?.behind ? <Badge size="compact" color="amber">Behind origin</Badge> : null}
      <span>{remote === null ? 'Origin not checked yet' : remote.head === null ? `origin/${project.baseBranch} does not exist · checked ${new Date(remote.checkedAt).toLocaleString()}` : `origin/${project.baseBranch} checked ${new Date(remote.checkedAt).toLocaleString()}`}</span>
      {!busy && remote?.behind && project.lifecycle === 'active' ? <Button variant="secondary" size="compact" loading={pending === 'update'} disabled={pending !== null} onClick={() => void run('update')}>Update base</Button> : null}
      {busy ? null : <Button variant="ghost" size="compact" loading={pending === 'check'} disabled={pending !== null} onClick={() => void run('check')} leadingIcon={glyph(RefreshCcw01)}>Check origin</Button>}
      {error ? <p role="alert" className="w-full text-caption text-destructive">{error}</p> : null}
    </div>
    {copy?.state === 'running' ? <MachineCopyProgress copy={copy} /> : null}
    {updating && updating.state !== 'succeeded' ? <OperationProgress operation={updating} /> : null}
  </div>;
}
