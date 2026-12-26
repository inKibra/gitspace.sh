import { useSandboxWarning } from './sandbox-warning.js';
import type { CommandSandboxSetting } from '@gitspace/protocol/deployment';
import { RuntimeIdentitySchema, type RuntimeAccountBrowserRelayStatus } from '@gitspace/protocol-runtime';
import { runtimeLfsHeldBack, useLfsTransition, type ConfirmLfsTransition } from './LfsTransition.js';
import { BrowsersSettings, useBrowserPlugins, type BrowserPluginsState } from './BrowserPlugins.js';
import type { InspectorView, RuntimeSettingValue, RepositoryDiffView, RepositoryFileView, RepositoryMode, UserSettings } from '@gitspace/protocol';
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import { DEFAULT_INFERENCE_PROFILE_ID, inferenceSettingMetadata } from '@gitspace/protocol/inference';
import type { McpConnectionScope, ProjectMcpGrantRpcView } from '@gitspace/protocol/mcp-contract';
import type { SkillListScope } from '@gitspace/protocol/skills-contract';
import type { CloudImageSelection } from '@gitspace/protocol/cloud-image';
import type { MachineDiscardConfirmation } from '@gitspace/protocol/machine-discard';
import { rpcErrors, type PersonConnections, type PersonPresence, type PersonView, type PrincipalNotice } from '@gitspace/protocol/rpc-contract';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, InputField, InputGroup, RegionShown, ScrollArea, Select, SelectContent, SelectItem, SelectTrigger, SidebarInset, SidebarInsetTopbar, SidebarProvider, ThinkingIndicator, Tooltip } from '@gitspace/ui';
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ContextType, type ReactNode } from 'react';
import { ResultRpcProvider, useResultMutation, useResultQuery, useResultRuntime } from 'result-rpc/react';
import { CreateWorkspaceDialog, EmptyState, OpenCreateWorkspaceContext, PageCanvas, PageHeader, type CreateWorkspaceLaunch, type GitSpaceShellProps } from './GitSpaceShell.js';
import { AccountWorkPages } from './AccountWorkPages.js';
import { appUpdate, watchFrontend } from './app-update.js';
import { rpcClient, stepUpRpcClient } from './rpc-client.js';
import { currentDevice, DEVICE_REJECTED_EVENT, deviceRejected, setCurrentDevice } from './device-session.js';
import { enrollDevice, type BrowserDevice } from './device.js';
import { requestMcpAccess } from './mcp-access.js';
import { applyAppearance } from './appearance.js';
import type { ProviderLoginFlow, ProvidersSectionProps } from './ProvidersSection.js';
import { forgetProviderLogin, readProviderLogin, saveProviderLogin, type RecoverableProviderLogin } from './provider-login-recovery.js';
import { ComposioSettings, OnboardingPage, type GitHubAction, type SettingsPageProps } from './SettingsPage.js';
import { SettingsPage } from './settings/pages.js';
import { useTeamTitle, useYouTitle } from './settings/scope.js';
import { ProjectScriptsSection } from './settings/approved-scripts.js';
import { InferenceProvider, useInference } from './InferenceContext.js';
import { InferencePage, onboardingInferenceGate } from './InferencePage.js';
import { LiveEnvironment } from './environment/LiveEnvironment.js';
import { environmentAccess, ProjectEnvironment } from './environment/ProjectEnvironment.js';
import { Inspector } from './inspector/index.js';
import { OpenedTrace } from './inspector/SyncedTraceTranscript.js';
import type { InspectorDrive } from './inspector/DriveSurface.js';
import { useWorkspaceIssues } from './inspector/useWorkspaceIssues.js';
import { SpaceApiPanel } from './inspector/SpaceApiPanel.js';
import { ACCOUNT_DIRECTORY_CHANGED, AUTOMATIONS_PROJECT_PARAM, AUTOMATIONS_RUN_PARAM, PEOPLE_PERSON_PARAM, PRODUCT_ROUTE_LABELS, SETTINGS_BOT_PARAM, automationsUrl, browserPluginsUrl, canonicalSettingsUrl, isGlobalView, leaveProjectSettings, leaveSettings, navigateProductUrl, peopleUrl, productRouteFromLocation, projectSettingsFromLocation, projectSettingsUrl, scriptApprovalFromPath, selectInspection, setProductRoute, settingsForUrl, settingsPageFromLocation, settingsUrl, type AppView, type ProjectSettingsPageId, type SettingsPageId } from './routes.js';
import { ScriptApprovalPage } from './scripts/ScriptApprovalCard.js';
import { PersonalStarsProvider } from './personal-stars.js';
import { RecentSessionsProvider, sessionKey, useRecentSessions } from './recent-sessions.js';
import { ProjectSettingsPage } from './settings/project.js';
import { ProjectContactsPage } from './settings/mail-contacts.js';
import { MailSurface } from './inspector/MailSurface.js';
import type { ProjectMembersApi } from './settings/members.js';
import { AccountSidebarContext, AppSidebar, PhasePermissionContext, sidebarWorkspaceSummary, type AppSidebarProps, type PhasePermissionRefusal, type SidebarArchive, type SidebarProject } from './AppSidebar.js';
import { CommandKModal } from './CommandKModal.js';
import { HandleProvider, useHandle } from './handle.js';
import { ChatterVolumesProvider } from './chatter/ChatterVolume.js';
import type { StackRestack } from '@gitspace/protocol-workspace';
import { accountHandleFromUrl, browserInvitationStatus, canConnectBrowser, cancelBrowserInvitation, createBrowserInvitation, enrollmentTokenForLocation, joinTokenFromLocation, prepareBrowserInvitation, recoverAccountBrowser } from './browser-enrollment.js';
import { AccountConnectPage, JoinTeamPage } from './AccountConnectPage.js';
import { ServiceAccessApproval } from './ServiceAccessApproval.js';
import { ScriptPromptPage, SecureInputPage } from './SecureInputPage.js';
import { SCRIPT_PROMPT_PAGE, SECURE_INPUT_PAGE } from '@gitspace/protocol-runtime/secure-input';
import { ConfirmPage } from './ConfirmPage.js';
import { CONFIRM_PAGE } from '@gitspace/protocol/confirmations';
import { MCP_OAUTH_CONSENT_PAGE } from '@gitspace/protocol/mcp-authorization';
import { OAuthConsentPage, type OAuthConsentProjects } from './OAuthConsentPage.js';
import { SkillsPage } from './SkillsPage.js';
import { PluginsPage } from './PluginsPage.js';
import { SlackAppSettings } from './settings/slack.js';
import { DEFAULT_PROJECT_ROLES, whyAccount, whyPhaseMove, type ProjectAction } from '@gitspace/protocol/teams';
import { ProjectPermissionContext } from './project-permission.js';
import { ProjectSecretsPage, type ProjectSecretsProps } from './ProjectSecretsPage.js';
import { AUTOMATIONS_OVERVIEW_INPUT, AutomationsPage } from './automations/AutomationsPage.js';
import { MonitoringPage } from './MonitoringPage.js';
import { MachinesPage } from './MachinesPage.js';
import { MachineProfileDecisions } from './settings/machine-profile-decisions.js';
import { BrowsersPage } from './BrowsersPage.js';
import { USAGE_PAGE_DAYS, UsagePage, type ProfileUsage } from './UsagePage.js';
import { creditsProvider, type CreditsAnswer } from './GitSpaceCredits.js';
import { accountBrowserStatus } from './browser-relay-client.js';
import { AccountDirectoryContext, useWorkspaceProjection } from './useAccountDirectory.js';
import { useOriginCheck } from './useOriginCheck.js';
import { invalidatesRead, useRetainedRead, useRetainedQueryValue } from './useRetainedRead.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { useRepositoryTree } from './useRepositoryTree.js';
import { useRuntimeLaunch } from './useRuntimeLaunch.js';
import type { ResourceRequest } from './ResourceNavigation.js';
import { loadDriveArtifact, loadInspectorResource } from './resource-content.js';
import { artifactUploadRpcClient } from './artifact-upload-rpc.js';
import { SynchronizationProvider, useAccountDirectorySnapshot, useAccountSettings, useAccountGitIdentity, useAccountRuntimeConfiguration, useAccountMachines, useAccountCloudImages, useAccountProjects, useEnvironmentSynchronization, useEventRefresh, useProjectChanges, useViewer } from './SynchronizationProvider.js';
import { liveNotices, liveTicks, useLiveChanges } from './live-notices.js';
import { PeoplePage, PersonPage, type PersonProjectRole, type PlaceName } from './PeoplePage.js';
import { RevokeCredentialDialog, type RevokeTarget } from './settings/team-flows.js';
import { refusalOf } from './settings/team-kit.js';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { ProjectGraphsContext, useProjectGraphs } from './sidebar/project-graph.js';
import { BoardBesideContext } from './board/beside.js';
import { closeBeside, foldBoard } from './board/location.js';
import { InboxProvider, useRefreshProviderConnected } from './inbox/index.js';
import { StackToasts } from './sidebar/stack-toast.js';
import type { GitHubAppManifestForm, GitHubAppOwner } from '@gitspace/protocol/github';
import { RuntimeWorkspace, type RuntimeInspectorContext } from './RuntimeWorkspace.js';
import { waitingScripts } from './chat/script-submission.js';
import { useRuntimeInspectorState } from './useRuntimeInspectorState.js';
import { RuntimeServices } from './RuntimeServices.js';
import { BROWSER_REFRESH_MS, browserActivity, RuntimeBrowserTab, useVisibleInterval, useWorkspaceBrowsers } from './RuntimeBrowserTab.js';
import { RuntimeSubagentHistory } from './RuntimeSubagentHistory.js';
import { CloudCreationProgress } from './CloudCreationProgress.js';
import { latestOperation, useAccountOperations } from './OperationProgress.js';
import { releaseWorkspaceCaches } from './workspace-cache-actions.js';
import { useWorkspaceAutomations } from './goal/useWorkspaceAutomations.js';
import { ACCOUNT_GROUP, openFirstPaintCache, workspaceGroup } from './first-paint-cache.js';
import { useKeptPanes } from './kept-panes.js';
import { PaneContext, type Pane } from './pane.js';
import { Toasts, useToasts, type Toast } from './toasts.js';
import { GhostLayer } from './ghost/GhostWindow.js';
import { SERVICE_USAGE_DAYS } from './ServiceUsage.js';



function optionalQueryParameter(name: string): string | null {
  if (typeof window === 'undefined') return null;
  return new URL(window.location.href).searchParams.get(name);
}

export function LiveInspector({
  projectId,
  spaceId,
  generation,
  reviewerId,
  sessionId,
  scope,
  workspaces,
  onSelectWorkspace,
  onSetRelations,
  refreshToken,
  onClose,
  onGenerateChangeGuide,
  runtimeAvailable,
  onAskAgent,
  initialView,
  resourceRequest,
  runtimeContext,
}: {
  projectId: string;
  spaceId: string;
  generation: number;
  /** The principal this browser acts as: whom the Inspector calls 'you'. Guide reads and judgments send it, though the
   * worker records the request's principal whatever they name. */
  reviewerId: string;
  sessionId: string | null;
  scope?: GitSpaceShellProps['workspace'];
  workspaces: GitSpaceShellProps['workspaces'];
  onSelectWorkspace: NonNullable<GitSpaceShellProps['onSelectWorkspace']>;
  onSetRelations?: GitSpaceShellProps['onSetWorkspaceRelations'];
  refreshToken: number;
  onClose: () => void;
  onGenerateChangeGuide?: () => Promise<void>;
  runtimeAvailable: boolean;
  onAskAgent?: (text: string) => Promise<void>;
  initialView?: 'environment' | 'browser' | 'goal';
  resourceRequest?: ResourceRequest;
  runtimeContext: RuntimeInspectorContext;
}) {
  const request = { spaceId, expectedGeneration: generation };
  const runtimeInspector = useRuntimeInspectorState(runtimeContext);
  const serviceMachines = useAccountMachines();
  const serviceMachineValues = useRetainedQueryValue(serviceMachines, 'inspector-service-machines');
  const overview = useResultQuery(rpcClient.inspector.overview, request);
  const browsers = useWorkspaceBrowsers(runtimeContext.snapshot, runtimeContext.conversationId);
  const browsersActive = browsers.overview ? browserActivity(browsers.overview) : null;
  const artifactCatalog = useResultQuery(rpcClient.inspector.artifacts.list, request);
  const [secondaryQueries, setSecondaryQueries] = useState({ repository: false, journal: false, threads: false });
  const [repositoryMode, setRepositoryMode] = useState<RepositoryMode>('current');
  // Keyed by what the reads request. The cloud answers them whichever cache is attached (`possessedBy`):
  // a key the requests ignore would block their still-current cached values until reload.
  const readKey = JSON.stringify([projectId, spaceId, generation]);
  const repository = useRepositoryTree(spaceId, generation, repositoryMode, readKey, runtimeAvailable && secondaryQueries.repository);
  const journal = useResultQuery(rpcClient.inspector.journal.list, request, { enabled: secondaryQueries.journal });
  const threads = useResultQuery(rpcClient.inspector.review.list, request, { enabled: secondaryQueries.threads });
  const goalAutomations = useWorkspaceAutomations(projectId);
  const workspaceIssues = useWorkspaceIssues(runtimeContext.snapshot.projectId, runtimeContext.snapshot.workspaceId);
  const overviewRead = useRetainedRead(overview, readKey);
  const artifactValue = useRetainedQueryValue(artifactCatalog, readKey);
  const repositoryValue = useRetainedQueryValue(repository, JSON.stringify([readKey, repositoryMode]));
  const journalValue = useRetainedQueryValue(journal, readKey);
  const threadsValue = useRetainedQueryValue(threads, readKey);
  const [journalFocusSerial, setJournalFocusSerial] = useState<number>(0);
  // The synced transcript open in the Journal, read whole when it opens; another space or generation closes it.
  const [openTrace, setOpenTrace] = useState<{ readKey: string; id: string } | null>(null);
  const traceId = openTrace?.readKey === readKey ? openTrace.id : null;
  const outsideTranscript = runtimeContext.outsideTranscript;
  useEffect(() => {
    if (!outsideTranscript) return;
    setSecondaryQueries((current) => (current.journal ? current : { ...current, journal: true }));
    setOpenTrace({ readKey, id: outsideTranscript.traceId });
    setJournalFocusSerial((current) => current + 1);
  }, [outsideTranscript?.serial, outsideTranscript?.traceId]);
  const [repositoryFile, setRepositoryFile] = useState<RepositoryFileView | null>(null);
  const [repositoryDiff, setRepositoryDiff] = useState<RepositoryDiffView | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [mailCount, setMailCount] = useState(0);
  const mailViewer = useViewer();
  const mailDirectory = useAccountDirectorySnapshot().value;
  const mailProjectRole = mailDirectory?.projects.find((candidate) => candidate.id === projectId)?.viewerRole;
  const canEditMailContacts = mailViewer?.accountRole === 'owner' || mailViewer?.accountRole === 'admin' || mailProjectRole?.allowed.includes('project.settings') === true;
  const mountedRefreshToken = useRef(refreshToken);
  const repositoryRequest = useRef<AbortController | null>(null);
  const repositoryScope = useRef(readKey);
  repositoryScope.current = readKey;
  useEffect(() => {
    repositoryRequest.current?.abort();
    setRepositoryFile(null);
    setRepositoryDiff(null);
    return () => { repositoryRequest.current?.abort(); };
  }, [readKey, runtimeAvailable]);

  useEffect(() => {
    if (overview.state !== 'success') return;
    const timers = [
      setTimeout(() => setSecondaryQueries((current) => ({ ...current, repository: true })), 0),
      setTimeout(() => setSecondaryQueries((current) => ({ ...current, journal: true })), 75),
      setTimeout(() => setSecondaryQueries((current) => ({ ...current, threads: true })), 150),
    ];
    return () => { for (const timer of timers) clearTimeout(timer); };
  }, [overview.state]);


  // The cursor moves every second or so while the agent works, and a query refetch aborts its in-flight read
  // to start over, so reads slower than the cursor never land. Coalesce: one refresh at a time plus a dirty bit.
  // Mounting already reads, so only cursors after mount refresh.
  useEventRefresh(refreshToken === mountedRefreshToken.current ? null : refreshToken, () => Promise.all([
    overview.refetch(), journal.refetch(), threads.refetch(), artifactCatalog.refetch(),
    ...(runtimeAvailable ? [repository.refetch()] : []),
  ]));

  const projectChanges = useProjectChanges(projectId);
  useEventRefresh(projectChanges, () => artifactCatalog.refetch(), !runtimeAvailable);
  const driveOwn = spaceId === projectId ? 'base' : 'workspace';
  // The drive names captures from the session's capture list, read again when the drive's capture folders change.
  const captureRecords = artifactValue?.artifacts.filter((artifact) => artifact.scope === driveOwn && artifact.path.startsWith('browser/captures/') && artifact.path.endsWith('/capture.json')).map((artifact) => artifact.path).join('\n') ?? '';
  const [captureNames, setCaptureNames] = useState<InspectorDrive['captures']>(new Map());
  useEffect(() => {
    if (!captureRecords) return;
    const controller = new AbortController();
    void rpcClient.runtime.session({ projectId: runtimeContext.snapshot.projectId, workspaceId: runtimeContext.snapshot.workspaceId, command: { type: 'browserCaptures' } }, { signal: controller.signal }).then((response) => {
      if (response.status === 'ok') setCaptureNames(new Map((response.value.browserCaptures ?? []).map((view) => [view.capture.captureId, { name: view.capture.name, browser: view.capture.browser }])));
    }, () => undefined);
    return () => controller.abort();
  }, [captureRecords]);

  // Above the loading return: a hook after it runs on some renders only. With no accepted overview the error is the
  // Inspector's own card, not a "refresh failed" toast.
  useToasts([
    overviewRead.error && overviewRead.value ? { key: `inspector-overview:${rpcErrorMessage(overviewRead.error, 'inspector.overview')}`, tone: 'warning', persistent: true, message: `Inspector overview refresh failed; showing the last accepted state. ${rpcErrorMessage(overviewRead.error, 'inspector.overview')}`, action: { label: 'Retry overview', onClick: () => void overview.refetch() } } : null,
    threads.state === 'failure' ? { key: `inspector-threads:${rpcErrorMessage(threads.error, 'inspector.review.list')}`, tone: threadsValue ? 'warning' : 'error', persistent: true, message: `Review threads ${threadsValue ? 'refresh failed; showing the last accepted state.' : 'could not load.'} ${rpcErrorMessage(threads.error, 'inspector.review.list')}`, action: { label: 'Retry review threads', onClick: () => void threads.refetch() } } : null,
    actionError ? { key: `inspector-action:${actionError}`, tone: 'error', message: actionError, onDismiss: () => setActionError(null) } : null,
  ]);
  if (!overviewRead.value) {
    return overviewRead.error
      ? <div className="flex h-full flex-col items-center justify-center gap-2 p-6" aria-label="Workspace Inspector"><EmptyState title="Inspector could not load" description={rpcErrorMessage(overviewRead.error, 'inspector.overview')} action={<Button variant="ghost" type="button" onClick={() => void overview.refetch()}>Retry Inspector</Button>} /></div>
      : <div className="flex h-full flex-col items-center justify-center gap-2 p-6" aria-label="Workspace Inspector"><ThinkingIndicator /><span className="text-body text-muted-foreground">Loading Inspector authority state…</span></div>;
  }
  const overviewValue = overviewRead.value;

  const beginRepositoryRead = () => {
    repositoryRequest.current?.abort();
    const controller = new AbortController();
    repositoryRequest.current = controller;
    setActionError(null);
    setRepositoryFile(null);
    setRepositoryDiff(null);
    return { signal: controller.signal, current: () => !controller.signal.aborted && repositoryScope.current === readKey };
  };
  const requestRepositoryFile = (path: string, mode: RepositoryMode): void => {
    const pending = beginRepositoryRead();
    void rpcClient.inspector.repository.file({ ...request, path, mode }, { signal: pending.signal }).then((result) => {
      if (!pending.current()) return;
      if (result.status === 'error') throw result.error;
      if (result.value.spaceId !== spaceId || result.value.generation !== generation || result.value.path !== path || result.value.mode !== mode) throw new Error('Repository file response does not match the requested view.');
      setRepositoryFile(result.value);
    }).catch((error: unknown) => { if (pending.current()) setActionError(rpcErrorMessage(error, 'inspector.repository.file')); });
  };
  const requestRepositoryDiff = (path: string | null, mode: Exclude<RepositoryMode, 'current'>, baseRef?: string): void => {
    const pending = beginRepositoryRead();
    void rpcClient.inspector.repository.diff({ ...request, path, mode, baseRef: baseRef ?? null }, { signal: pending.signal }).then((result) => {
      if (!pending.current()) return;
      if (result.status === 'error') throw result.error;
      if (result.value.spaceId !== spaceId || result.value.generation !== generation || result.value.path !== path || result.value.mode !== mode) throw new Error('Repository diff response does not match the requested view.');
      setRepositoryDiff(result.value);
    }).catch((error: unknown) => { if (pending.current()) setActionError(rpcErrorMessage(error, 'inspector.repository.diff')); });
  };
  const artifactReferences = artifactValue ? artifactValue.artifacts.map((artifact) => ({
    kind: 'artifact' as const, url: artifact.url, hash: artifact.hash, label: artifact.path,
    mediaType: artifact.mediaType,
    generation: artifactValue.scopes.find((scope) => scope.workspaceId === (artifact.workspaceId ?? projectId))?.generation ?? 0,
  })) : [];
  const artifactUpload = artifactUploadRpcClient(request, (artifact) => artifactValue?.scopes.find((scope) => scope.workspaceId === (artifact.workspaceId ?? projectId))?.generation ?? generation);

  return <>{overviewRead.refreshing ? <p role="status" className="sr-only">Refreshing Inspector…</p> : null}<Inspector
    overview={overviewValue}
    runtimeAvailable={runtimeAvailable}
    waitingScripts={waitingScripts(runtimeContext.snapshot.questions)}
    initialView={initialView}
    resourceRequest={resourceRequest}
    guideSection={runtimeContext.guideSection}
    driveFocus={runtimeContext.driveFocus}
    onRequestResource={(uri, signal, hash) => loadInspectorResource({
      readArtifact: (input, options) => rpcClient.inspector.artifacts.read(input, options),
      artifactFile: async (input, options) => {
        const result = await rpcClient.inspector.artifacts.file(input, options);
        if (result.status === 'error') throw result.error;
        return result.value;
      },
      readResource: (input, options) => rpcClient.inspector.resources.read(input, options),
      readBrowserArtifact: async (input: { machineId: string; artifactId: string; offset: number; limit: number }, signal?: AbortSignal) => {
        const response = await rpcClient.runtime.session({ projectId: runtimeContext.snapshot.projectId, workspaceId: runtimeContext.snapshot.workspaceId, ...(runtimeContext.conversationId ? { conversationId: runtimeContext.conversationId } : {}), command: { type: 'browserArtifact', ...input } }, { signal });
        if (response.status === 'error') throw response.error;
        if (!response.value.browserArtifact) throw new Error('The machine did not return browser artifact content.');
        return response.value.browserArtifact;
      },
    }, { spaceId, projectId, generation, sessionId, runtimeAvailable }, uri, signal, hash)}
    scope={scope}
    workspaces={workspaces}
    environment={(openAgentSetup, openBrowser) => <LiveEnvironment projectId={projectId} projectName={scope?.projectName ?? projectId} workspaceName={scope?.name ?? spaceId} spaceId={spaceId} workspace={spaceId !== projectId} onAskAgent={onAskAgent} onOpenAgent={() => selectInspection(projectId, spaceId !== projectId ? spaceId : null)} onOpenAgentSetup={openAgentSetup} browser={browsersActive} onOpenBrowser={openBrowser} runtimeContext={runtimeContext} />}
    browser={openEnvironment => <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full"><RuntimeBrowserTab key={`${runtimeContext.snapshot.projectId}:${runtimeContext.snapshot.workspaceId}`} snapshot={runtimeContext.snapshot} projectName={scope?.projectName ?? projectId} browsers={browsers} machines={(serviceMachineValues ?? []).map(machine => ({ id: machine.id, label: machine.label }))} onOpenEnvironment={openEnvironment} onCompose={runtimeContext.onCompose} /></ScrollArea>}
    browserCount={browsersActive?.open}
    onSelectWorkspace={onSelectWorkspace}
    onSetRelations={onSetRelations}
    repositoryEntries={repositoryValue ?? []}
    repositoryLoading={runtimeAvailable && repository.state === 'pending' && repositoryValue === undefined}
    onLoadRepositoryDirectory={repository.loadDirectory}
    lfsHeldBack={runtimeLfsHeldBack(runtimeContext?.snapshot)}
    repositoryMode={repositoryMode}
    onRepositoryModeChange={setRepositoryMode}
    repositoryFile={repositoryFile}
    repositoryDiff={repositoryDiff}
    journalEntries={journalValue ?? []}
    journalTranscript={traceId === null ? undefined : <OpenedTrace projectId={projectId} workspaceId={spaceId} trace={traceId} onBack={() => setOpenTrace(null)} />}
    onOpenJournalTranscript={(id) => setOpenTrace({ readKey, id })}
    journalFocusSerial={journalFocusSerial || undefined}
    artifactReferences={artifactReferences}
    drive={artifactValue ? {
      files: artifactValue.artifacts,
      own: driveOwn,
      captures: captureNames,
      remove: async (urls) => {
        try {
          const result = await rpcClient.inspector.artifacts.delete({ ...request, urls });
          if (result.status === 'error') throw result.error;
        } finally { await artifactCatalog.refetch(); }
      },
    } : undefined}
    artifactActions={artifactValue ? {
      projectFiles: artifactValue.artifacts.filter((artifact) => artifact.scope === 'base').map(({ path, hash }) => ({ path, hash })),
      copy: async (files) => {
        try {
          const result = await rpcClient.inspector.artifacts.copyToProject({ ...request, files, expectedProjectGeneration: artifactValue.scopes.find((scope) => scope.workspaceId === projectId)?.generation ?? 0 });
          if (result.status === 'error') throw result.error;
        } finally { await artifactCatalog.refetch(); }
      },
      listShares: async (url) => {
        const result = await rpcClient.inspector.artifacts.shares.list({ ...request, url });
        if (result.status === 'error') throw result.error;
        return result.value;
      },
      createShare: async (reference, expiresAt) => {
        const result = await rpcClient.inspector.artifacts.shares.create({ ...request, url: reference.url, hash: reference.hash, expiresAt });
        if (result.status === 'error') throw result.error;
        return result.value;
      },
      revokeShare: async (id) => {
        const result = await rpcClient.inspector.artifacts.shares.revoke({ ...request, id });
        if (result.status === 'error') throw result.error;
      },
    } : undefined}
    artifactUpload={{
      ...artifactUpload,
      commit: async (link) => {
        try { return await artifactUpload.commit(link); } finally { await artifactCatalog.refetch(); }
      },
    }}
    guideShares={{
      list: async () => {
        const result = await rpcClient.inspector.guide.shares.list(request);
        if (result.status === 'error') throw result.error;
        return result.value;
      },
      create: async (expiresAt) => {
        const result = await rpcClient.inspector.guide.shares.create({ ...request, expiresAt });
        if (result.status === 'error') throw result.error;
        return result.value;
      },
      revoke: async (id) => {
        const result = await rpcClient.inspector.guide.shares.revoke({ ...request, id });
        if (result.status === 'error') throw result.error;
      },
    }}
    guideRevisions={{
      list: async () => {
        const result = await rpcClient.inspector.guide.revisions(request);
        if (result.status === 'error') throw result.error;
        return result.value;
      },
      get: async (revision) => {
        const result = await rpcClient.inspector.guide.get({ ...request, revision });
        if (result.status === 'error') throw result.error;
        if (result.value.revision !== revision) throw new Error('Guide revision response does not match the requested revision.');
        return result.value;
      },
    }}
    onLoadGuideDiff={async (path, target) => {
      const result = await rpcClient.inspector.guide.diff({ ...request, path, ...target });
      if (result.status === 'error') throw result.error;
      if (repositoryScope.current !== readKey || result.value.path !== path) throw new Error('Guide diff response does not match the requested view.');
      return result.value;
    }}
    threads={threadsValue ?? []}
    services={[]}
    runtimeServices={<ScrollArea className="min-h-0 flex-1" viewportClassName="h-full"><RuntimeServices snapshot={runtimeContext.snapshot} machines={(serviceMachineValues ?? []).map(machine => ({ id: machine.id, label: machine.label }))} /><SpaceApiPanel projectId={projectId} spaceId={spaceId} /></ScrollArea>}
    mail={<MailSurface projectId={projectId} workspaceId={spaceId} canEditContacts={canEditMailContacts} onOpenProjectContacts={() => navigateProductUrl(projectSettingsUrl(projectId, 'contacts'))} onCountChange={setMailCount} />}
    mailCount={mailCount}
    issues={{ issues: workspaceIssues.issues, error: workspaceIssues.error, onAct: workspaceIssues.act, onFile: workspaceIssues.file }}
    subagents={runtimeInspector.subagents}
    onStopSubagent={async conversationId => {
      const result = await rpcClient.runtime.session({ projectId: runtimeContext.snapshot.projectId, workspaceId: runtimeContext.snapshot.workspaceId, conversationId, command: { type: 'stop' } });
      if (result.status === 'error') throw result.error;
    }}
    renderSubagentTranscript={conversationId => <RuntimeSubagentHistory snapshot={runtimeContext.snapshot} conversationId={conversationId} />}
    usage={runtimeInspector.usage}
    agentSetup={runtimeInspector.agentSetup}
    onRequestArtifact={(reference, signal) => loadDriveArtifact({
      readArtifact: (input, options) => rpcClient.inspector.artifacts.read(input, options),
      artifactFile: async (input, options) => {
        const result = await rpcClient.inspector.artifacts.file(input, options);
        if (result.status === 'error') throw result.error;
        return result.value;
      },
    },
    // Catalog URLs carry raw names ("report (1).zip", "100% done.txt"); resource URIs reject raw whitespace, `?`, `#`, and bare `%`.
    { spaceId, expectedGeneration: generation, url: reference.url.replace(/[\u0000-\u0020\u007f?#]|%(?![0-9A-Fa-f]{2})/gu, encodeURIComponent), hash: reference.hash }, reference.url, signal)}
    reviewerId={reviewerId}
    sectionErrors={{
      files: repository.state === 'failure' ? { message: rpcErrorMessage(repository.error, 'inspector.repository.tree'), retained: repositoryValue !== undefined, retry: () => void repository.refetch() } : undefined,
      journal: journal.state === 'failure' ? { message: rpcErrorMessage(journal.error, 'inspector.journal.list'), retained: journalValue !== undefined, retry: () => void journal.refetch() } : undefined,
      artifacts: artifactCatalog.state === 'failure' ? { message: rpcErrorMessage(artifactCatalog.error, 'inspector.artifacts.list'), retained: artifactValue !== undefined, retry: () => void artifactCatalog.refetch() } : undefined,
    }}
    onClose={onClose}
    onRequestRepositoryFile={requestRepositoryFile}
    onRequestRepositoryDiff={requestRepositoryDiff}
    onGenerateChangeGuide={onGenerateChangeGuide}
    onMarkGuideSectionRead={async (sectionId, revision, headCommit) => {
      const result = await rpcClient.inspector.guide.markSectionRead({
        expectedGeneration: generation,
        input: { projectId, spaceId, sectionId, revision, headCommit, reviewerId },
      });
      if (result.status === 'error') throw result.error;
      await overview.refetch();
    }}
    onSubmitHumanJudgment={overviewValue.rubric ? async (criterionId, verdict, summary) => {
      const result = await rpcClient.inspector.rubric.appendJudgment({
        expectedGeneration: generation,
        input: {
          projectId,
          spaceId,
          expectedRevision: overviewValue.rubric!.revision,
          criterionId,
          judgment: {
            id: crypto.randomUUID(),
            kind: 'human',
            verdict,
            summary,
            actorId: reviewerId,
            evidence: [],
            createdAt: new Date().toISOString(),
          },
        },
      });
      if (result.status === 'error') throw result.error;
      await overview.refetch();
    } : undefined}
    onSetRequirementAcceptance={overviewValue.goal ? async (requirementId, accepted) => {
      const result = await rpcClient.inspector.requirement.setAcceptance({
        expectedGeneration: generation,
        input: { projectId, spaceId, expectedRevision: overviewValue.goal!.revision, requirementId, accepted },
      });
      if (result.status === 'error') throw result.error;
      await Promise.all([overview.refetch(), journal.refetch()]);
    } : undefined}
    conversationId={runtimeContext.conversationId}
    controls={runtimeContext.controls}
    goalAutomations={goalAutomations}
  /></>;
}

function useProductLocation(): URL {
  const [location, setLocation] = useState(() => new URL(window.location.href));
  useEffect(() => {
    const changed = () => setLocation(new URL(window.location.href));
    window.addEventListener('popstate', changed);
    return () => window.removeEventListener('popstate', changed);
  }, []);
  return location;
}

function refreshInspection(): void {
  window.dispatchEvent(new Event(ACCOUNT_DIRECTORY_CHANGED));
}

/** The account's actions, and the sidebar's archive: reported with what moved in the stacks, with Undo. */
type AccountWorkActions = Required<ComponentProps<typeof AccountWorkPages>['actions']> & { archiveWithUndo(spaceId: string): Promise<SidebarArchive | null> };
/** How often, and how long at most, an archive or its Undo reads its operation again while waiting for it to end. */
const OPERATION_FOLLOW_MS = 1_000;
const OPERATION_FOLLOW_LIMIT_MS = 10 * 60_000;
const AccountWorkActionsContext = createContext<AccountWorkActions | null>(null);

/** The frame while Settings covers it. */
const COVERED_FRAME: Pane = { search: null, root: { current: null } };

/** The account frame survives settings, machine availability, and every pane replacement. */
function AccountFrame({ children }: { children: ReactNode }) {
  const location = useProductLocation();
  const route = productRouteFromLocation(location);
  const projects = useAccountProjects();
  const settings = useAccountSettings();
  const settingsValue = useRetainedQueryValue(settings, 'account-settings');
  const machines = useAccountMachines();
  const machineValues = useRetainedQueryValue(machines, 'account-machines');
  const [runtimeSidebar, setRuntimeSidebar] = useState<AppSidebarProps | null>(null);
  const [commandKOpen, setCommandKOpen] = useState(false);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandKOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const [sidebarActionError, setSidebarActionError] = useState<string | null>(null);
  const [releasePendingSpaceId, setReleasePendingSpaceId] = useState<string | null>(null);
  const [newWorkspaceRequest, setNewWorkspaceRequest] = useState<CreateWorkspaceLaunch | null>(null);
  const openCreateWorkspace = useCallback((launch: CreateWorkspaceLaunch) => { setCreateError(null); setNewWorkspaceRequest(launch); }, []);
  const [createPending, setCreatePending] = useState(false);
  const createPendingRef = useRef(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const projectId = location.searchParams.get('project');
  const workspaceId = location.searchParams.get('workspace');
  const retainedProjects = useRetainedQueryValue(projects, 'account-projects');
  const projectValues = useMemo(() => retainedProjects ?? [], [retainedProjects]);
  const { directory, acceptRuntime } = useWorkspaceProjection(projectValues);
  // A link naming the project's own id as its workspace opens the base space, which the shell selects as null.
  const live = (route === 'agent' || route === 'board') && runtimeSidebar?.selected?.projectId === projectId && runtimeSidebar.selected.workspaceId === (workspaceId === projectId ? null : workspaceId) ? runtimeSidebar : null;
  // The workspace beside the board: its header's sidebar toggle folds the board, its ✕ leaves the whole board.
  const beside = useMemo(() => route === 'board' && projectId ? { onFold: () => foldBoard(null), onClose: closeBeside } : null, [route, projectId]);
  const operations = useAccountOperations();
  const graphProjects = useMemo(() => projectValues.filter((project) => project.lifecycle !== 'archived' && project.lifecycle !== 'deleting'), [projectValues]);
  const directoryWorkspaces = useAccountDirectorySnapshot().value?.workspaces;
  const graphWorkspaces = useMemo(() => directoryWorkspaces ?? [], [directoryWorkspaces]);
  const { graphs, readers: graphReaders, refresh: refreshGraph } = useProjectGraphs(graphProjects, graphWorkspaces);
  const sidebarProjects: SidebarProject[] = projectValues.map((project) => ({
    id: project.id, name: project.name, lifecycle: project.lifecycle, remote: project.remote,
    ...directory[project.id], workspaces: directory[project.id]?.workspaces ?? [],
    operations: operations.filter((operation) => operation.projectId === project.id),
    graph: graphs[project.id],
  }));
  // The sidebar's relation and phase writes, for any workspace; the directory and project view are read again after.
  const setRelations: NonNullable<AppSidebarProps['onSetRelations']> = async (workspaceId, relations, expected) => {
    try {
      const result = await rpcClient.workspace.setRelations({ workspaceId, dependsOn: [...relations.dependsOn], relatedTo: [...relations.relatedTo], stackedOn: relations.stackedOn, expected: { dependsOn: [...expected.dependsOn], relatedTo: [...expected.relatedTo], stackedOn: expected.stackedOn } });
      if (result.status === 'error') throw result.error;
      return result.value.relations;
    } finally { refreshInspection(); }
  };
  const setPhase: NonNullable<AppSidebarProps['onSetPhase']> = async (phaseProjectId, phaseWorkspaceId, phase, expectedPhase) => {
    try {
      const result = await rpcClient.runtime.session({ ...RuntimeIdentitySchema.parse({ projectId: phaseProjectId, workspaceId: phaseWorkspaceId }), command: { type: 'setWorkspacePhase', phase, ...(expectedPhase ? { expectedPhase } : {}) } });
      if (result.status === 'error') throw result.error;
    } finally { refreshInspection(); }
  };
  // A head's stack handed on or disbanded, and its Undo; the project's relations are read again before the pill says
  // what moved.
  const changeStack: NonNullable<AppSidebarProps['onChangeStack']> = async (stackProjectId, headId, newHeadId, expected) => {
    try {
      const result = newHeadId === null ? await rpcClient.workspace.disbandStack({ workspaceId: headId, expected: [...expected] }) : await rpcClient.workspace.leaveStack({ workspaceId: headId, newHeadId, expected: [...expected] });
      if (result.status === 'error') throw result.error;
      return result.value;
    } finally { refreshInspection(); await refreshGraph(stackProjectId); }
  };
  const undoStackChange: NonNullable<AppSidebarProps['onUndoStackChange']> = async (stackProjectId, headId, moved) => {
    try {
      const result = await rpcClient.workspace.undoStackChange({ workspaceId: headId, moved: [...moved] });
      if (result.status === 'error') throw result.error;
      return result.value;
    } finally { refreshInspection(); await refreshGraph(stackProjectId); }
  };
  const frameView = route === 'agent' && !projectId ? 'projects' : route;
  const globalSidebar = frameView !== 'agent' && runtimeSidebar?.view === frameView && runtimeSidebar.selected === null ? runtimeSidebar : null;
  const accountDirectory = useMemo(() => ({
    projects: projectValues,
    directory,
    acceptRuntime,
    loading: projects.state === 'pending' && projectValues.length === 0,
    refresh: refreshInspection,
  }), [projectValues, directory, acceptRuntime, projects.state]);
  const lfsTransition = useLfsTransition();
  const actions = useAccountWorkActions(accountDirectory, lfsTransition.confirm, refreshGraph);
  const automationOverview = useResultQuery(rpcClient.automations.overview, AUTOMATIONS_OVERVIEW_INPUT);
  useEventRefresh(useLiveChanges(accountLiveKey('automations')), () => automationOverview.refetch());
  const automationSummaries = useRetainedQueryValue(automationOverview, 'automations-overview')?.projects ?? [];
  /** Runs a sidebar action, showing its failure; resolves to its result, nothing when it failed. */
  const runSidebarAction = async <T,>(operation: () => T | Promise<T>): Promise<T | undefined> => {
    setSidebarActionError(null);
    try { return await operation(); }
    catch (cause) { setSidebarActionError(rpcErrorMessage(cause, 'Workspace action')); return undefined; }
  };
  const navigate = (view: AppView): void => navigateProductUrl(setProductRoute(new URL(window.location.href), view));
  // Settings is a full page in place of the sidebar; first-run setup keeps the frame.
  const fullPage = route === 'settings' && location.searchParams.get('mode') !== 'onboarding' && settingsValue?.onboardingComplete !== false;
  const projectsError = projects.state === 'failure' ? rpcErrorMessage(projects.error, 'Load project directory') : null;
  useToasts([
    projectsError ? { key: `project-directory:${projectsError}`, tone: 'error', persistent: true, message: projectsError, action: { label: 'Retry', onClick: () => void projects.refetch() } } : null,
    sidebarActionError ? { key: `sidebar-action:${sidebarActionError}`, tone: 'error', message: sidebarActionError, onDismiss: () => setSidebarActionError(null) } : null,
  ]);
  const viewer = useViewer();
  const directoryProjects = useAccountDirectorySnapshot().value?.projects;
  const phasePermissionRefusal = useCallback<PhasePermissionRefusal>((phaseProjectId, projectName, phase) => {
    if (!viewer) return null;
    const sent = directoryProjects?.find((candidate) => candidate.id === phaseProjectId)?.viewerRole;
    if (!sent && viewer.accountRole !== 'owner' && viewer.accountRole !== 'admin') return null;
    const projectRole = sent ? { id: sent.id, name: sent.name, description: '', fixed: false, custom: false, allowed: new Set(sent.allowed) } : null;
    return whyPhaseMove({ accountRole: viewer.accountRole, projectRole }, projectName, phase);
  }, [viewer, directoryProjects]);
  const projectAllows = useCallback((permittedId: string, action: ProjectAction) => directoryProjects?.find((candidate) => candidate.id === permittedId)?.viewerRole?.allowed.includes(action) ?? true, [directoryProjects]);
  useEffect(watchFrontend, []);
  return <PersonalStarsProvider><RecentSessionsProvider><PhasePermissionContext.Provider value={phasePermissionRefusal}><ProjectPermissionContext.Provider value={projectAllows}><AccountWorkActionsContext.Provider value={actions}><OpenCreateWorkspaceContext.Provider value={openCreateWorkspace}><AccountSidebarContext.Provider value={setRuntimeSidebar}><AccountDirectoryContext.Provider value={accountDirectory}><ProjectGraphsContext.Provider value={graphs}><BoardBesideContext.Provider value={beside}><HandleProvider><InboxProvider><StackToasts>
    {graphReaders}
    {/* Settings covers the frame, which stays mounted and quiet under it, as a hidden pane does. */}
    <PaneContext.Provider value={fullPage ? COVERED_FRAME : null}><RegionShown.Provider value={!fullPage}><SidebarProvider className={fullPage ? 'hidden' : 'gitspace-shell'} inert={fullPage} shortcut={fullPage ? null : undefined} persist={false} width="19rem">
      <ChatterVolumesProvider projectIds={sidebarProjects.map((project) => project.id)}>
      <AppSidebar {...(live ?? globalSidebar)} view={frameView} onView={navigate} selected={(route === 'agent' || route === 'board') && projectId ? { projectId, workspaceId } : null} projects={sidebarProjects} machines={(machineValues ?? []).filter((machine) => machine.state === 'online' && machine.rpcEndpoint !== null).map(({ id, label }) => ({ id, label }))} onSelectProject={(id) => selectInspection(id, null)} onSelectWorkspace={(workspace) => selectInspection(workspace.projectId, workspace.id)} onOpenCommandK={() => setCommandKOpen(true)} onOpenSettings={(page) => navigateProductUrl(settingsUrl(page ?? 'profile'))}
        releasePendingSpaceId={releasePendingSpaceId}
        onReleaseMachines={async (spaceId) => {
          if (releasePendingSpaceId) return;
          setReleasePendingSpaceId(spaceId);
          try { await runSidebarAction(() => actions.onReleaseMachines(spaceId)); }
          finally { setReleasePendingSpaceId(null); }
        }}
        onArchive={(spaceId) => runSidebarAction(() => actions.archiveWithUndo(spaceId))}
        onRename={(spaceId, name) => runSidebarAction(() => actions.onRenameWorkspace(spaceId, name))}
        onDelete={(spaceId) => runSidebarAction(() => actions.onDeleteWorkspace(spaceId))}
        onRestore={(spaceId) => runSidebarAction(() => actions.onRestoreWorkspace(spaceId))}
        onNewWorkspace={(id) => openCreateWorkspace({ projectId: id })}
        onOpenProjectSettings={(id) => navigateProductUrl(projectSettingsUrl(id, 'repositories'))}
        onOpenProjectAutomations={(id) => navigateProductUrl(automationsUrl(id))}
        failedAutomationRuns={automationSummaries.reduce((sum, summary) => sum + summary.failedToday, 0)}
        machineCount={machineValues ? { online: machineValues.filter((machine) => machine.state === 'online').length, total: machineValues.length } : undefined}
        proposedAutomations={Object.fromEntries(automationSummaries.map((summary) => [summary.projectId, summary.proposed]))}
        onSetRelations={setRelations}
        onSetPhase={setPhase}
        onChangeStack={changeStack}
        onUndoStackChange={undoStackChange}
      />
      </ChatterVolumesProvider>
      {/* The whole board leaves no room beside it: the page shows only with a workspace open beside the board. */}
      <SidebarInset className={`min-w-0 overflow-hidden ${route === 'board' && !projectId ? 'hidden' : ''}`}>
        {!live ? <SidebarInsetTopbar><nav aria-label="Location" className="min-w-0"><span aria-current="page" className="truncate text-body font-medium">{frameView === 'agent' || frameView === 'board' ? projectValues.find((project) => project.id === projectId)?.name ?? 'Your account' : PRODUCT_ROUTE_LABELS[frameView]}</span></nav></SidebarInsetTopbar> : null}
        <KeptWorkspaces />
        {fullPage ? null : <>{children}{lfsTransition.dialog}</>}
      </SidebarInset>
      <CreateWorkspaceDialog key={newWorkspaceRequest ? `${newWorkspaceRequest.projectId}:${newWorkspaceRequest.phase ?? 'plan'}:${newWorkspaceRequest.sourceKind ?? 'base'}:${newWorkspaceRequest.sourceRef ?? ''}:${newWorkspaceRequest.contextChoice ?? 'none'}` : 'closed'} projectId={newWorkspaceRequest?.projectId ?? null} initialPhase={newWorkspaceRequest?.phase} initialSourceKind={newWorkspaceRequest?.sourceKind} initialSourceRef={newWorkspaceRequest?.sourceRef} initialContextChoice={newWorkspaceRequest?.contextChoice} repositories={projectValues.find((project) => project.id === newWorkspaceRequest?.projectId)?.repositories} workspaces={sidebarProjects.flatMap((project) => project.workspaces.map((workspace) => ({ ...workspace, ...(sidebarWorkspaceSummary(workspace) ?? { holder: { kind: 'unknown' as const } }), phase: workspace.definition?.phase ?? null })))} pending={createPending} error={createError} onOpenChange={(open) => { if (!open && !createPendingRef.current) { setNewWorkspaceRequest(null); setCreateError(null); } }} onSubmit={async (input) => {
        if (createPendingRef.current) return;
        createPendingRef.current = true; setCreatePending(true); setCreateError(null);
        try { await actions.onCreateWorkspace(input); setNewWorkspaceRequest(null); }
        catch (cause) { setCreateError(rpcErrorMessage(cause, 'Create workspace')); }
        finally { createPendingRef.current = false; setCreatePending(false); }
      }} />
      <GhostLayer onOpenWorkspace={selectInspection} />
    </SidebarProvider></RegionShown.Provider></PaneContext.Provider>
    {fullPage ? <div className="gitspace-shell flex">{children}{lfsTransition.dialog}</div> : null}
    <CommandKModal
      open={commandKOpen}
      onClose={() => setCommandKOpen(false)}
      projects={sidebarProjects}
      currentProjectId={projectId}
      currentWorkspaceId={workspaceId}
      onSelectProject={(id) => selectInspection(id, null)}
      onSelectWorkspace={(targetProjectId, targetWorkspaceId) => selectInspection(targetProjectId, targetWorkspaceId)}
      onNavigateView={navigate}
      onOpenSettings={(page) => navigateProductUrl(settingsUrl(page ?? 'profile'))}
    />
  </StackToasts></InboxProvider></HandleProvider></BoardBesideContext.Provider></ProjectGraphsContext.Provider></AccountDirectoryContext.Provider></AccountSidebarContext.Provider></OpenCreateWorkspaceContext.Provider></AccountWorkActionsContext.Provider></ProjectPermissionContext.Provider></PhasePermissionContext.Provider></RecentSessionsProvider></PersonalStarsProvider>;
}

const noopSetSidebar: NonNullable<ContextType<typeof AccountSidebarContext>> = () => {};

/** Whether the project directory lists `projectId`. A workspace opens at once: the directory, when it arrives, only says
 * whether its project exists. */
function useProjectListing(projectId: string) {
  const projects = useAccountProjects();
  const listed = useRetainedQueryValue(projects, 'projects');
  const project = listed?.find((candidate) => candidate.id === projectId) ?? null;
  const failure = !listed && projects.state === 'failure' ? projects.error : null;
  return { project, failure, missing: listed !== undefined && project === null, refetch: projects.refetch };
}

/** What the page shows for an address in a project: nothing over the workspace itself (`KeptWorkspaces`). */
function LiveWorkspace() {
  const projectId = useProductLocation().searchParams.get('project') ?? '';
  const { project, failure, missing, refetch } = useProjectListing(projectId);
  useOriginCheck(project);
  if (!projectId) return <AccountWork />;
  if (failure) return <PageCanvas><EmptyState title="Project directory unavailable" description={rpcErrorMessage(failure, 'Load project directory')} action={<Button variant="ghost" onClick={() => void refetch()}>Retry</Button>} /></PageCanvas>;
  return missing ? <PageCanvas><EmptyState title="Project not found" description="Choose another project from the sidebar." /></PageCanvas> : null;
}

/** The workspace the address opens, over the last ones visited: those stay mounted, hidden and quiet (`pane.ts`), so going
 * back to one shows it as it was left, also from Settings and the account's other pages. One archived or deleted meanwhile
 * is dropped. */
function KeptWorkspaces() {
  const location = useProductLocation();
  const account = useContext(AccountDirectoryContext);
  const settings = useRetainedQueryValue(useAccountSettings(), 'account-settings');
  const projectId = location.searchParams.get('project') ?? '';
  const named = location.searchParams.get('workspace');
  const workspaceId = named === projectId ? null : named;
  const { failure, missing } = useProjectListing(projectId);
  const route = productRouteFromLocation(location);
  const open = projectId !== '' && (route === 'agent' || route === 'board') && failure === null && !missing
    && location.searchParams.get('mode') !== 'onboarding' && settings?.onboardingComplete !== false;
  const panes = useKeptPanes(open ? { projectId, workspaceId } : null, (pane) => {
    const project = account?.projects.find((candidate) => candidate.id === pane.projectId);
    if (account && !account.loading && (!project || project.lifecycle === 'archived' || project.lifecycle === 'deleting')) return true;
    const listed = account?.directory[pane.projectId];
    if (pane.workspaceId === null || !listed || listed.error) return false;
    const workspace = listed.workspaces.find((candidate) => candidate.id === pane.workspaceId);
    return !workspace || workspace.closedAt !== null;
  });
  const shown = open ? sessionKey(projectId, workspaceId) : null;
  return panes.map((pane) => <WorkspacePane key={pane.key} projectId={pane.projectId} workspaceId={pane.workspaceId} search={pane.key === shown ? location.search : null} />);
}

/** One workspace's view; `search` is the address bar's query while it is on screen, null while it is hidden. */
const WorkspacePane = memo(function WorkspacePane({ projectId, workspaceId, search }: { projectId: string; workspaceId: string | null; search: string | null }) {
  const account = useContext(AccountDirectoryContext);
  const setSidebar = useContext(AccountSidebarContext);
  const operations = useAccountOperations();
  const { engage } = useRecentSessions();
  const root = useRef<HTMLDivElement>(null);
  const pane = useMemo(() => ({ search, root }), [search]);
  const active = search !== null;
  const onScreen = useRef(active);
  onScreen.current = active;
  // A hidden view makes no sound.
  useEffect(() => { if (!active) for (const media of root.current?.querySelectorAll<HTMLMediaElement>('audio, video') ?? []) media.pause(); }, [active]);
  const recordInteraction = () => { if (workspaceId) engage({ projectId, workspaceId }); };
  const project = account?.projects.find((candidate) => candidate.id === projectId);
  const operation = latestOperation(operations.filter((candidate) => candidate.projectId === projectId), null);
  const owner = workspaceId ? account?.projects.find((candidate) => candidate.id !== projectId && account.directory[candidate.id]?.workspaces.some((workspace) => workspace.id === workspaceId)) : undefined;
  const notFound = <PageCanvas><EmptyState title={owner ? `This workspace is in ${owner.name}` : workspaceId ? 'Workspace not found' : 'Project not found'}
    description={owner ? `The link names ${project?.name ?? 'another project'}, but the workspace belongs to ${owner.name}.` : workspaceId ? `${project?.name ?? 'This project'} has no such workspace. It may have been deleted, or the link names the wrong project.` : 'Choose another project from the sidebar.'}
    action={<div className="flex flex-wrap justify-center gap-2">
      {owner && workspaceId ? <Button variant="primary" onClick={() => selectInspection(owner.id, workspaceId)}>Open in {owner.name}</Button> : null}
      {workspaceId ? <Button variant="ghost" onClick={() => selectInspection(projectId, null)}>Back to {project?.name ?? 'the project'}</Button> : null}
      <Button variant="ghost" onClick={() => navigateProductUrl(setProductRoute(new URL(window.location.href), 'projects'))}>All projects</Button>
    </div>} /></PageCanvas>;
  return <div ref={root} data-workspace-pane={workspaceId ?? projectId} className={active ? 'flex min-h-0 flex-1 flex-col' : 'hidden'} inert={!active}
    onInputCapture={recordInteraction} onSubmitCapture={recordInteraction}
    onClickCapture={(event) => { if (event.target instanceof Element && event.target.closest('button,input,textarea,[role="tab"]')) recordInteraction(); }}>
    <PaneContext.Provider value={pane}><RegionShown.Provider value={active}><AccountSidebarContext.Provider value={active ? setSidebar : noopSetSidebar}>
      <RuntimeWorkspace projectId={projectId} workspaceId={workspaceId ?? projectId} onOpenSettings={(page) => navigateProductUrl(settingsUrl(page ?? 'profile'))} onSelectProject={(id) => selectInspection(id, null)} onSelectWorkspace={(id) => selectInspection(projectId, id)} renderInspector={(context) => <RuntimeInspector context={context} />}
        creation={workspaceId ? <CloudCreationProgress projectId={projectId} workspaceId={workspaceId} onDeleted={() => { if (onScreen.current) selectInspection(projectId, null); }} /> : null}
        projectOperation={operation && operation.state !== 'succeeded' ? operation : null}
        notFound={notFound}
        onOpenProjectSettings={() => navigateProductUrl(projectSettingsUrl(projectId, 'repositories'))} />
    </AccountSidebarContext.Provider></RegionShown.Provider></PaneContext.Provider>
  </div>;
});

/** The Inspector of the open workspace, as the principal this browser acts as reviews it. */
export function RuntimeInspector({ context }: { context: RuntimeInspectorContext }) {
  const viewer = useViewer();
  if (!viewer) return <EmptyState title="Loading Inspector…" description="Reading your settings." />;
  return <LiveInspector projectId={context.snapshot.projectId} spaceId={context.snapshot.workspaceId} generation={context.scope.generation} reviewerId={viewer.principalId} sessionId={context.sessionId} scope={context.scope} workspaces={context.workspaces} onSelectWorkspace={(id) => selectInspection(context.snapshot.projectId, id)} onSetRelations={context.onSetRelations} refreshToken={context.snapshot.cursor} resourceRequest={context.resourceRequest} initialView={context.initialView} runtimeAvailable onAskAgent={context.onAskAgent} onGenerateChangeGuide={() => context.onAskAgent('Use the review-guide-narrator skill to generate or refresh the Review Guide.')} onClose={context.onClose} runtimeContext={context} />;
}




function GitSpaceProduct() {
  const location = useProductLocation();
  const route = productRouteFromLocation(location);
  const queryRuntime = useResultRuntime();
  const [draft, setDraft] = useState<UserSettings | null>(null);
  const machineViewer = useViewer();
  const teamTitle = useTeamTitle();
  // Whom Settings › Machines can give a machine to: the account's active people and bots.
  const [machinePeople, setMachinePeople] = useState<readonly { principalId: string; name: string }[]>([]);
  useEffect(() => {
    if (route !== 'settings') return;
    let current = true;
    void rpcClient.people.list({}).then((listed) => {
      if (current && listed.status === 'ok') setMachinePeople(listed.value.filter((person) => person.status === 'active').map((person) => ({ principalId: person.principalId, name: person.displayName ?? person.email ?? person.principalId })));
    });
    return () => { current = false; };
  }, [route]);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  // Preview the draft's scheme immediately; saving persists it for every machine.
  useEffect(() => { if (draft) applyAppearance(draft.defaults.appearance); }, [draft?.defaults.appearance]);
  const forceOnboarding = new URL(window.location.href).searchParams.get('mode') === 'onboarding';
  const settingsQuery = useAccountSettings();
  const settingsValue = useRetainedQueryValue(settingsQuery, 'settings');
  const productProjectsQuery = useAccountProjects();
  const productProjectsValue = useRetainedQueryValue(productProjectsQuery, 'projects');
  const selectedProjectId = location.searchParams.get('project') ?? '';
  const inference = useInference()!;
  const refreshProviderConnected = useRefreshProviderConnected();
  const settingsPage = route === 'settings' ? settingsPageFromLocation(location) : null;
  const profileId = settingsPage === 'inference'
    ? location.searchParams.get('profile') ?? DEFAULT_INFERENCE_PROFILE_ID
    : !settingsValue?.onboardingComplete || forceOnboarding
      ? DEFAULT_INFERENCE_PROFILE_ID
      : inference.state?.assignments.find((assignment) => assignment.projectId === selectedProjectId)?.profileId ?? '';
  const activeProfile = inference.state?.profiles.find((profile) => profile.id === profileId);
  const providerScope = useRef(profileId);
  providerScope.current = profileId;
  const workspaceAvailability = useResultQuery(rpcClient.inspector.availability, { projectId: selectedProjectId, workspaceId: optionalQueryParameter('workspace') }, { enabled: selectedProjectId.length > 0 });
  const workspaceAvailabilityValue = useRetainedQueryValue(workspaceAvailability, JSON.stringify([selectedProjectId, optionalQueryParameter('workspace')]));
  const runtimeMetadataEnabled = route === 'settings' || forceOnboarding || (settingsValue !== undefined && !settingsValue.onboardingComplete) || workspaceAvailabilityValue?.runtimeAvailable === true;
  const machinesQuery = useAccountMachines();
  const machinesValue = useRetainedQueryValue(machinesQuery, 'machines');
  const cloudImagesQuery = useAccountCloudImages();
  const cloudImagesValue = useRetainedQueryValue(cloudImagesQuery, 'cloud-images');
  const imageDefaultQuery = useResultQuery(rpcClient.machine.image.defaults.get, {}, { enabled: runtimeMetadataEnabled });
  const imageDefaultValue = useRetainedQueryValue(imageDefaultQuery, 'cloud-image-default');
  const setCloudImage = useResultMutation(rpcClient.machine.image.set);
  const retryCloudImage = useResultMutation(rpcClient.machine.image.retry);
  const cancelCloudImage = useResultMutation(rpcClient.machine.image.cancel);
  const recoverWithCloudImage = useResultMutation(rpcClient.machine.image.recover);
  const setCloudImageDefault = useResultMutation(rpcClient.machine.image.defaults.set);
  const onlineMachineIds = (machinesValue ?? []).filter((machine) => machine.state === 'online' && machine.desiredState === 'online' && machine.rpcEndpoint).map((machine) => machine.id).sort().join(',');
  const runtimeAvailable = runtimeMetadataEnabled && onlineMachineIds.length > 0;
  const runtimeQuery = useResultQuery(rpcClient.settings.runtime.get, {}, { enabled: runtimeMetadataEnabled });
  const gitIdentityQuery = useAccountGitIdentity();
  const runtimeRead = useRetainedQueryValue(runtimeQuery, 'runtime-settings');
  const runtimeConfiguration = useAccountRuntimeConfiguration();
  const runtimeDocument = useRetainedQueryValue(runtimeConfiguration, 'runtime-document');
  const runtimeValue = runtimeRead;
  useEffect(() => {
    if (runtimeDocument && runtimeRead && runtimeDocument.generation > runtimeRead.document.generation) void runtimeQuery.refetch();
  }, [runtimeDocument?.generation, runtimeRead?.document.generation]);
  const gitIdentityValue = useRetainedQueryValue(gitIdentityQuery, 'git-identity');
  const settingsRuntimeValue = runtimeValue ?? { schema: [], document: runtimeDocument ?? { generation: 0, content: '', checksum: '', updatedAt: new Date(0).toISOString(), updatedBy: 'unavailable' }, sync: { status: 'error' as const, message: runtimeQuery.state === 'failure' ? rpcErrorMessage(runtimeQuery.error, 'settings.runtime.get') : 'Runtime settings are unavailable' } };
  const settingsGitIdentityValue = gitIdentityValue ?? null;
  const updateSettings = useResultMutation(rpcClient.settings.update);
  const reserveHandle = useResultMutation(rpcClient.settings.reserveHandle);
  const setRuntimeSetting = useResultMutation(rpcClient.settings.runtime.set);
  const updateMachineNotes = useResultMutation(rpcClient.machine.updateNotes);
  const updateMachineAgentAttach = useResultMutation(rpcClient.machine.updateAgentAttach);
  const updateMachineCommandSandbox = useResultMutation(rpcClient.machine.updateCommandSandbox);
  const ensureStarterProject = useResultMutation(rpcClient.project.ensureGitSpace);
  const createSandboxMachine = useResultMutation(rpcClient.machine.createSandbox);
  const sleepMachine = useResultMutation(rpcClient.machine.sleep);
  const resumeMachine = useResultMutation(rpcClient.machine.resume);
  const destroyMachine = useResultMutation(rpcClient.machine.destroy);
  const removePairedMachine = useResultMutation(rpcClient.machine.remove);
  const giveMachine = useResultMutation(rpcClient.machine.setOwner);
  const devicesQuery = useResultQuery(rpcClient.devices.list, {});
  const devicesValue = useRetainedQueryValue(devicesQuery, 'devices');
  const revokeDevice = useResultMutation(rpcClient.devices.revoke);
  const [browserDevice, setBrowserDevice] = useState<BrowserDevice | null>(null);
  // Storage this browser cannot read leaves no device here: MCP clients cannot be managed, and the sign-in screen reports the storage error.
  useEffect(() => { void currentDevice().then(setBrowserDevice, () => setBrowserDevice(null)); }, []);
  const currentBrowserView = devicesValue?.find(device => device.current);
  const canManageMcp = Boolean(browserDevice && currentBrowserView?.current && currentBrowserView.deviceId === browserDevice.deviceId && currentBrowserView.kind === 'browser' && currentBrowserView.active && currentBrowserView.scope === 'user' && currentBrowserView.capabilities.includes('devices.manage'));
  // Settings → Source reads the same status entry LiveWorkspace polls, and follows Back to default in it.
  const settingsDeploymentQuery = useResultQuery(rpcClient.deployment.status, {}, { enabled: runtimeMetadataEnabled });
  const settingsDeploymentValue = useRetainedQueryValue(settingsDeploymentQuery, 'deployment');
  const settingsLaunch = useRuntimeLaunch(settingsDeploymentValue, settingsDeploymentQuery.refetch);
  const checkCanonicalSource = useResultMutation(rpcClient.deployment.checkCanonical);
  const composioSetupQuery = useResultQuery(rpcClient.mcp.composio.setup.get, {});
  const composioSetupValue = useRetainedQueryValue(composioSetupQuery, 'composio-setup');
  const putComposioSetup = useResultMutation(rpcClient.mcp.composio.setup.put);
  const deleteComposioSetup = useResultMutation(rpcClient.mcp.composio.setup.delete);
  // Settings → GitHub; the worker announces every App, installation and delivery change on this key.
  const githubQuery = useResultQuery(rpcClient.github.state, {}, { enabled: route === 'settings' });
  const githubValue = useRetainedQueryValue(githubQuery, 'github');
  useEventRefresh(useLiveChanges(accountLiveKey('github')), () => githubQuery.refetch(), route === 'settings');
  const startGitHubApp = useResultMutation(rpcClient.github.app.start);
  const startGitHubInstall = useResultMutation(rpcClient.github.install.start);
  const rotateGitHubKey = useResultMutation(rpcClient.github.app.rotateKey);
  const saveComposioSetup = async (apiKey: string): Promise<void> => {
    const result = await putComposioSetup.mutateAsync({ apiKey });
    if (result.status === 'error') throw result.error;
    await composioSetupQuery.refetch();
  };
  const removeComposioSetup = async (): Promise<void> => {
    const result = await deleteComposioSetup.mutateAsync({});
    if (result.status === 'error') throw result.error;
    await composioSetupQuery.refetch();
  };
  const revokeDeviceAndRefresh = async (deviceId: string): Promise<void> => {
    const result = await revokeDevice.mutateAsync({ deviceId });
    if (result.status === 'error') throw result.error;
    await devicesQuery.refetch();
  };
  const signOutThisBrowser = async (): Promise<void> => {
    const device = await currentDevice();
    if (!device) return;
    const result = await revokeDevice.mutateAsync({ deviceId: device.deviceId });
    if (result.status === 'error') throw result.error;
    deviceRejected('SIGNED_OUT');
  };
  const providersEnabled = runtimeMetadataEnabled && !!activeProfile;
  const providersQuery = useResultQuery(rpcClient.providers.list, { profileId }, { enabled: providersEnabled });
  const modelsQuery = useResultQuery(rpcClient.providers.models, { profileId }, { enabled: providersEnabled });
  const providersKey = JSON.stringify(queryRuntime.cache.key(rpcClient.providers.list, { profileId }));
  const modelsKey = JSON.stringify(queryRuntime.cache.key(rpcClient.providers.models, { profileId }));
  const providersValue = useRetainedQueryValue(providersQuery, providersEnabled ? providersKey : null, { key: providersKey, updatedAt: providersQuery.updatedAt });
  const modelsValue = useRetainedQueryValue(modelsQuery, providersEnabled ? modelsKey : null, { key: modelsKey, updatedAt: modelsQuery.updatedAt });
  // Usage is optional account metadata, fetched only when the Providers view is shown.
  const [usageProfile, setUsageProfile] = useState<string | null>(null);
  const usageVisible = usageProfile === profileId;
  const [usageRefresh, setUsageRefresh] = useState(false);
  const usageQuery = useResultQuery(rpcClient.providers.usage, { profileId, providerId: null, refresh: usageRefresh }, { enabled: providersEnabled && usageVisible });
  const usageKey = JSON.stringify(queryRuntime.cache.key(rpcClient.providers.usage, { profileId, providerId: null, refresh: usageRefresh }));
  const usageValue = useRetainedQueryValue(usageQuery, providersEnabled ? usageKey : null, { key: usageKey, updatedAt: usageQuery.updatedAt });
  // What the profile's Services spent (ghosts' and decisions' answers), read with the providers' usage.
  const serviceUsageQuery = useResultQuery(rpcClient.providers.serviceUsage, { profileId, days: SERVICE_USAGE_DAYS }, { enabled: providersEnabled && usageVisible });
  useEffect(() => { setUsageRefresh(false); }, [profileId]);
  useEffect(() => {
    if (!providersEnabled) return;
    void providersQuery.refetch();
    void modelsQuery.refetch();
    if (runtimeAvailable) void gitIdentityQuery.refetch();
    if (usageVisible) void usageQuery.refetch();
  }, [providersEnabled, profileId, activeProfile?.revision]);
  const startProviderLogin = useResultMutation(rpcClient.providers.login.start);
  const respondProviderLogin = useResultMutation(rpcClient.providers.login.respond);
  const cancelProviderLogin = useResultMutation(rpcClient.providers.login.cancel);
  const disableProviderAccount = useResultMutation(rpcClient.providers.account.disable);
  const enableProviderAccount = useResultMutation(rpcClient.providers.account.enable);
  const removeProviderAccount = useResultMutation(rpcClient.providers.account.remove);
  const setProviderApiKey = useResultMutation(rpcClient.providers.apiKey.set);
  const enableProviderCredits = useResultMutation(rpcClient.providers.credits.enable);
  const [loginFlow, setLoginFlow] = useState<(ProviderLoginFlow & { done: boolean }) | null>(null);
  const loginStream = useRef<AbortController | null>(null);
  useEffect(() => () => loginStream.current?.abort(), []);
  useEffect(() => {
    if (settingsQuery.state !== 'success') return;
    setDraft((current) => current?.revision === settingsQuery.value.revision ? current : { ...settingsQuery.value });
  }, [settingsQuery.state, settingsQuery.state === 'success' ? settingsQuery.value.revision : null]);
  const saveSettings = async (next: UserSettings): Promise<void> => {
    if (settingsQuery.state !== 'success') throw new Error('Cloud settings are unavailable');
    setSettingsError(null);
    try {
      let current = settingsQuery.value;
      const requestedHandle = next.profile.handle?.trim() || current.profile.handle;
      if (requestedHandle && requestedHandle !== current.profile.handle) {
        const reserved = await reserveHandle.mutateAsync({ expectedRevision: current.revision, handle: requestedHandle });
        if (reserved.status === 'error') throw reserved.error;
        current = reserved.value;
      }
      const updated = await updateSettings.mutateAsync({
        expectedRevision: current.revision,
        onboardingComplete: next.onboardingComplete,
        profile: { displayName: next.profile.displayName, handle: current.profile.handle },
        git: next.git,
        defaults: next.defaults,
      });
      if (updated.status === 'error') throw updated.error;
      setDraft({ ...updated.value });
      await settingsQuery.refetch();
    } catch (error) {
      setSettingsError(rpcErrorMessage(error, 'Save settings'));
      throw error;
    }
  };
  const updateRuntime = async (path: string, value: RuntimeSettingValue): Promise<void> => {
    setSettingsError(null);
    try {
      const updated = await setRuntimeSetting.mutateAsync({ expectedGeneration: settingsRuntimeValue.document.generation, path, valueJson: JSON.stringify(value) });
      if (updated.status === 'error') throw updated.error;
      await runtimeQuery.refetch();
    } catch (error) {
      setSettingsError(rpcErrorMessage(error, 'settings.runtime.set'));
      throw error;
    }
  };
  const saveMachineNotes = async (machineId: string, notes: string): Promise<void> => {
    setSettingsError(null);
    const result = await updateMachineNotes.mutateAsync({ machineId, notes });
    if (result.status === 'error') {
      setSettingsError(rpcErrorMessage(result.error, 'machine.updateNotes'));
      throw result.error;
    }
    await machinesQuery.refetch();
  };
  const setMachineAgentAttach = async (machineId: string, agentsMayAttach: boolean): Promise<void> => {
    const result = await updateMachineAgentAttach.mutateAsync({ machineId, agentsMayAttach });
    if (result.status === 'error') throw result.error;
    await machinesQuery.refetch();
  };
  const setMachineCommandSandbox = async (machineId: string, commandSandbox: CommandSandboxSetting): Promise<void> => {
    const result = await updateMachineCommandSandbox.mutateAsync({ machineId, commandSandbox });
    if (result.status === 'error') throw result.error;
    await machinesQuery.refetch();
  };
  const createSandbox = async (image?: CloudImageSelection): Promise<void> => {
    setSettingsError(null);
    const result = await createSandboxMachine.mutateAsync({ image });
    if (result.status === 'error') {
      setSettingsError(rpcErrorMessage(result.error, 'Create sandbox machine'));
      throw result.error;
    }
    await machinesQuery.refetch();
  };
  const changeCloudImage = async (machineId: string, selection: CloudImageSelection, previousOperationId?: string, discardUncheckpointedCandidate?: boolean): Promise<void> => {
    setSettingsError(null);
    const result = previousOperationId
      ? await recoverWithCloudImage.mutateAsync({ machineId, selection, operationId: previousOperationId, recoveryOperationId: crypto.randomUUID(), discardUncheckpointedCandidate })
      : await setCloudImage.mutateAsync({ machineId, selection, operationId: crypto.randomUUID() });
    if (result.status === 'error') { setSettingsError(rpcErrorMessage(result.error, 'Change machine image')); throw result.error; }
  };
  const recoverCloudImage = async (machineId: string, operationId: string, cancel: boolean): Promise<void> => {
    setSettingsError(null);
    const result = await (cancel ? cancelCloudImage : retryCloudImage).mutateAsync({ machineId, operationId });
    if (result.status === 'error') { setSettingsError(rpcErrorMessage(result.error, cancel ? 'Cancel machine image operation' : 'Retry machine image operation')); throw result.error; }
  };
  const saveCloudImageDefault = async (selection: CloudImageSelection): Promise<void> => {
    setSettingsError(null);
    const result = await setCloudImageDefault.mutateAsync({ selection });
    if (result.status === 'error') { setSettingsError(rpcErrorMessage(result.error, 'machine.image.defaults.set')); throw result.error; }
    await imageDefaultQuery.refetch();
  };
  const controlMachine = async (action: 'sleep' | 'resume', machineId: string, discardConfirmation?: MachineDiscardConfirmation): Promise<void> => {
    setSettingsError(null);
    const result = action === 'sleep'
      ? await sleepMachine.mutateAsync({ machineId, discardConfirmation })
      : await resumeMachine.mutateAsync({ machineId });
    if (result.status === 'error') {
      if (!rpcErrors.machineDiscardRequired.is(result.error)) setSettingsError(rpcErrorMessage(result.error, action === 'sleep' ? 'Sleep machine' : 'Resume machine'));
      throw result.error;
    }
    await machinesQuery.refetch();
  };
  const destroyCloudMachine = async (machineId: string, discardConfirmation?: MachineDiscardConfirmation): Promise<void> => {
    setSettingsError(null);
    const result = await destroyMachine.mutateAsync({ machineId, discardConfirmation });
    if (result.status === 'error') {
      if (!rpcErrors.machineDiscardRequired.is(result.error)) setSettingsError(rpcErrorMessage(result.error, 'Destroy machine'));
      throw result.error;
    }
    await machinesQuery.refetch();
  };
  const removeMachine = async (machineId: string): Promise<void> => {
    setSettingsError(null);
    const result = await removePairedMachine.mutateAsync({ machineId });
    if (result.status === 'error') { setSettingsError(rpcErrorMessage(result.error, 'Remove machine')); throw result.error; }
    await machinesQuery.refetch();
  };
  const setMachineOwner = async (machineId: string, owner: string | null): Promise<void> => {
    const result = await giveMachine.mutateAsync({ machineId, owner });
    if (result.status === 'error') throw result.error;
    await machinesQuery.refetch();
  };
  const backToDefault = async (): Promise<void> => {
    setSettingsError(null);
    try {
      await settingsLaunch.backToDefault();
    } catch (error) {
      setSettingsError(rpcErrorMessage(error, 'Back to default'));
      throw error;
    }
  };
  const checkCanonical = async (): Promise<void> => {
    setSettingsError(null);
    const result = await checkCanonicalSource.mutateAsync({});
    if (result.status === 'error') {
      setSettingsError(rpcErrorMessage(result.error, 'Check the GitSpace project\'s branch'));
      throw result.error;
    }
    await settingsDeploymentQuery.refetch();
  };
  const createGitHubApp = async (owner: GitHubAppOwner): Promise<GitHubAppManifestForm> => {
    const result = await startGitHubApp.mutateAsync({ owner });
    if (result.status === 'error') throw result.error;
    return result.value;
  };
  const installGitHubApp = async (): Promise<string> => {
    const result = await startGitHubInstall.mutateAsync({});
    if (result.status === 'error') throw result.error;
    return result.value.url;
  };
  const replaceGitHubKey = async (privateKey: string): Promise<void> => {
    const result = await rotateGitHubKey.mutateAsync({ privateKey });
    if (result.status === 'error') throw result.error;
    await githubQuery.refetch();
  };
  const runGitHubAction = async (action: GitHubAction): Promise<void> => {
    const result = action.kind === 'cancel-request' ? await rpcClient.github.request.cancel({ requestId: action.requestId })
      : action.kind === 'confirm' ? await rpcClient.github.installation.confirm({ installationId: action.installationId })
        : action.kind === 'uninstall' ? await rpcClient.github.installation.uninstall({ installationId: action.installationId })
          : action.kind === 'dismiss-uninstalled' ? await rpcClient.github.uninstalled.dismiss({ installationId: action.installationId })
            : action.kind === 'record-request' ? await rpcClient.github.request.record(action.projectId === null ? {} : { projectId: action.projectId })
              : await rpcClient.github.removed.clear({});
    if (result.status === 'error') throw result.error;
    await githubQuery.refetch();
  };
  const completeOnboarding = async (next: UserSettings): Promise<void> => {
    setSettingsError(null);
    try {
      const ensured = await ensureStarterProject.mutateAsync({
        sourceBranch: import.meta.env.VITE_GITSPACE_SOURCE_BRANCH || undefined,
        sourceCommit: import.meta.env.VITE_GITSPACE_SOURCE_COMMIT || undefined,
      });
      if (ensured.status === 'error') throw ensured.error;
      await productProjectsQuery.refetch();
      await saveSettings({ ...next, onboardingComplete: true });
      const url = setProductRoute(new URL(window.location.href), 'projects');
      url.searchParams.delete('project');
      url.searchParams.delete('workspace');
      navigateProductUrl(url, 'replace');
    } catch (error) {
      setSettingsError(rpcErrorMessage(error, 'Complete setup'));
      throw error;
    }
  };
  const refreshProviders = async (): Promise<void> => {
    await providersQuery.refetch();
    await modelsQuery.refetch();
    if (usageVisible) await usageQuery.refetch();
    // The Inbox's "Connect a model provider" row reads the Default profile's providers.
    void refreshProviderConnected();
  };
  const connectProviderLogin = (flow: RecoverableProviderLogin): void => {
    loginStream.current?.abort();
    const controller = new AbortController();
    loginStream.current = controller;
    setLoginFlow({ ...flow, events: [], done: false });
    void (async () => {
      try {
        let after = 0;
        for await (const _tick of liveTicks([accountLiveKey(`provider-login:${flow.flowId}`)], controller.signal)) {
          const page = await rpcClient.providers.login.events({ profileId: flow.profileId, flowId: flow.flowId, after }, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (page.status === 'error') throw page.error;
          const events = page.value.events;
          after += events.length;
          if (events.length > 0) setLoginFlow((current) => current?.flowId === flow.flowId ? { ...current, events: [...current.events, ...events], done: page.value.done } : current);
          const done = events.find((event) => event.type === 'done');
          if (done?.type === 'done') {
            forgetProviderLogin(flow.profileId);
            if (done.ok && providerScope.current === flow.profileId) await refreshProviders();
            return;
          }
        }
      } catch (cause) {
        if (!controller.signal.aborted) setLoginFlow((current) => current?.flowId === flow.flowId ? { ...current, connectionError: rpcErrorMessage(cause, 'Read cloud sign-in') } : current);
      }
    })();
  };
  useEffect(() => {
    setLoginFlow(null);
    if (!activeProfile) return;
    try {
      const saved = readProviderLogin(activeProfile.id);
      if (saved) connectProviderLogin(saved);
    } catch (cause) { setSettingsError(rpcErrorMessage(cause, 'Resume cloud sign-in')); }
    return () => { loginStream.current?.abort(); };
  }, [activeProfile?.id]);
  const signInProvider = async (providerId: string, accountId: string | null): Promise<void> => {
    if (!activeProfile) throw new Error('An active inference profile is required to connect providers.');
    if (loginFlow?.profileId === profileId && !loginFlow.done) {
      const cancelled = await cancelProviderLogin.mutateAsync({ profileId: loginFlow.profileId, flowId: loginFlow.flowId });
      if (cancelled.status === 'error') throw cancelled.error;
      forgetProviderLogin(loginFlow.profileId);
    }
    loginStream.current?.abort();
    setSettingsError(null);
    const named = accountId === null ? {} : { accountId };
    const started = await startProviderLogin.mutateAsync({ profileId, providerId, ...named });
    if (started.status === 'error') {
      setSettingsError(rpcErrorMessage(started.error, 'Start provider sign-in'));
      throw started.error;
    }
    const flow = { flowId: started.value.flowId, profileId, providerId, ...named };
    if (providerScope.current === flow.profileId) connectProviderLogin(flow);
    try { saveProviderLogin(flow); }
    catch (cause) { setSettingsError(`Sign-in started, but this browser could not save its recovery identity. Keep this page open or cancel and retry with browser storage enabled. ${rpcErrorMessage(cause, 'Save sign-in recovery')}`); }
  };
  const respondLogin = async (promptId: string, value: string): Promise<void> => {
    if (!loginFlow) throw new Error('No sign-in in progress');
    const result = await respondProviderLogin.mutateAsync({ profileId: loginFlow.profileId, flowId: loginFlow.flowId, promptId, value });
    if (result.status === 'error') throw result.error;
  };
  const dismissLogin = async (): Promise<void> => {
    const flow = loginFlow;
    if (!flow) return;
    // Only an explicit Cancel cancels the cloud flow. Unload merely stops this observer.
    if (!flow.done) {
      const result = await cancelProviderLogin.mutateAsync({ profileId: flow.profileId, flowId: flow.flowId });
      if (result.status === 'error') throw result.error;
    }
    forgetProviderLogin(flow.profileId);
    loginStream.current?.abort();
    loginStream.current = null;
    setLoginFlow(null);
  };
  const disableAccount = async (providerId: string, credentialId: string): Promise<void> => {
    const result = await disableProviderAccount.mutateAsync({ profileId, providerId, credentialId });
    if (result.status === 'error') throw result.error;
    await refreshProviders();
  };
  const enableAccount = async (providerId: string, credentialId: string): Promise<void> => {
    const result = await enableProviderAccount.mutateAsync({ profileId, providerId, credentialId });
    if (result.status === 'error') throw result.error;
    await refreshProviders();
  };
  const removeAccount = async (providerId: string, credentialId: string): Promise<void> => {
    const result = await removeProviderAccount.mutateAsync({ profileId, providerId, credentialId });
    if (result.status === 'error') throw result.error;
    await refreshProviders();
  };
  const saveProviderApiKey = async (providerId: string, key: string): Promise<void> => {
    const result = await setProviderApiKey.mutateAsync({ profileId, providerId, key });
    if (result.status === 'error') throw result.error;
    await refreshProviders();
  };
  // GitSpace credits: read while the profile lists them (offered, or holding their account).
  const creditsShown = creditsProvider(providersValue?.providers ?? []) !== null;
  const creditsQuery = useResultQuery(rpcClient.credits.view, {}, { enabled: providersEnabled && creditsShown });
  const enableCredits = async (): Promise<void> => {
    const result = await enableProviderCredits.mutateAsync({ profileId });
    if (result.status === 'error') throw result.error;
    await refreshProviders();
    void creditsQuery.refetch();
  };
  const refreshUsage = async (): Promise<void> => {
    await providersQuery.refetch();
    if (usageVisible) void serviceUsageQuery.refetch();
    if (usageRefresh) await usageQuery.refetch();
    else setUsageRefresh(true);
  };
  const providerViews = providersValue?.providers ?? [];
  const providersSection: ProvidersSectionProps = {
    providers: providerViews,
    loading: providersValue === undefined,
    ...(providersQuery.state === 'failure' ? { error: rpcErrorMessage(providersQuery.error, 'providers.list') } : {}),
    usage: usageValue ?? null,
    usageStatus: !usageVisible ? 'idle' : usageQuery.state === 'failure' ? 'error' : usageQuery.state === 'pending' || usageQuery.fetch === 'fetching' ? 'loading' : 'ready',
    ...(usageQuery.state === 'failure' ? { usageError: rpcErrorMessage(usageQuery.error, 'providers.usage') } : {}),
    onShow: () => setUsageProfile(profileId),
    onRefreshUsage: refreshUsage,
    onSignIn: signInProvider,
    serviceUsage: {
      rows: serviceUsageQuery.state === 'success' ? serviceUsageQuery.value.rows : null,
      status: !usageVisible ? 'idle' : serviceUsageQuery.state === 'failure' ? 'error' : serviceUsageQuery.state === 'success' ? 'ready' : 'loading',
      ...(serviceUsageQuery.state === 'failure' ? { error: rpcErrorMessage(serviceUsageQuery.error, 'providers.serviceUsage') } : {}),
    },
    onDisableAccount: disableAccount,
    onEnableAccount: enableAccount,
    onRemoveAccount: removeAccount,
    onSetApiKey: saveProviderApiKey,
    credits: {
      answer: creditsQuery.state === 'success' ? creditsQuery.value : undefined,
      error: creditsQuery.state === 'failure' ? rpcErrorMessage(creditsQuery.error, 'credits.view') : null,
      refusal: machineViewer === null ? null : whyAccount(machineViewer.accountRole, 'account.inference'),
      onEnable: enableCredits,
      onOpenUsage: () => navigateProductUrl(setProductRoute(new URL(window.location.href), 'usage')),
    },
    login: { flow: loginFlow?.profileId === profileId ? loginFlow : null, respond: respondLogin, cancel: dismissLogin, reconnect: () => { if (loginFlow) connectProviderLogin(loginFlow); } },
  };
  const profileModels = { models: modelsValue?.models ?? [], imageModels: modelsValue?.imageModels ?? [], decisionModels: modelsValue?.decisionModels ?? [], modelsReady: modelsValue !== undefined, modelsError: modelsQuery.state === 'failure' ? rpcErrorMessage(modelsQuery.error, 'providers.models') : null };
  const inferencePage = (onboarding = false) => <InferencePage
    inference={inference} selectedProfileId={profileId} onSelectProfile={(id) => {
      const url = settingsUrl('inference');
      url.searchParams.set('profile', id);
      navigateProductUrl(url);
    }}
    projects={productProjectsValue ?? []}
    schema={inferenceSettingMetadata.map(({ value, description, options, ...item }) => ({ ...item, valueJson: JSON.stringify(value), description: description ?? null, options: options ?? [] }))} schemaLoading={false}
    schemaError={null}
    onRefreshSchema={() => { void modelsQuery.refetch(); }}
    {...profileModels} modelsLoading={modelsQuery.state === 'pending'}
    providers={providersSection} onboarding={onboarding}
    initialTab={onboarding || location.searchParams.get('tab') === 'providers' ? 'Providers' : undefined}
    settings={onboarding ? undefined : { kicker: teamTitle }}
  />;
  // Account/machine metadata refreshes are not navigation away from an open workspace. A workspace link opens the
  // workspace without waiting for settings; settings that arrive saying setup is unfinished still show setup.
  const onboarded = draft?.onboardingComplete ?? settingsValue?.onboardingComplete;
  const workspaceOpen = !forceOnboarding && route !== 'settings' && (onboarded ?? (route === 'agent' && selectedProjectId.length > 0));
  const settingsOpen = !workspaceOpen && !!settingsValue && !!draft;
  const reads = [
    ['Settings', settingsQuery], ['Runtime settings', runtimeQuery], ['Git identity', gitIdentityQuery], ['Machines', machinesQuery],
    ['Devices', devicesQuery], ['Source', settingsDeploymentQuery], ['Composio setup', composioSetupQuery], ['GitHub', githubQuery],
    ['Projects', productProjectsQuery], ['Models', modelsQuery],
    ['Cloud images', cloudImagesQuery], ['Cloud image default', imageDefaultQuery],
  ] as const;
  useToasts([
    // One that fails because the server's contract is not this page's (an update with no release) is the update toast's
    // to explain.
    workspaceOpen && settingsQuery.state === 'failure' && appUpdate.current()?.release !== null ? { key: `account-settings:${rpcErrorMessage(settingsQuery.error, 'settings.get')}`, tone: 'error', persistent: true, message: `Settings: ${rpcErrorMessage(settingsQuery.error, 'settings.get')}`, action: { label: 'Retry', onClick: () => void settingsQuery.refetch() } } : null,
    ...reads.map(([label, query]): Toast | null => settingsOpen && query.state === 'failure' ? { key: `settings-read:${label}:${rpcErrorMessage(query.error, label)}`, tone: 'error', persistent: true, message: `${label}: ${rpcErrorMessage(query.error, label)}`, action: { label: 'Retry', onClick: () => void query.refetch() } } : null),
  ]);
  if (workspaceOpen) return <LiveWorkspace />;
  if (!settingsValue && settingsQuery.state === 'failure') {
    return <PageCanvas><EmptyState title="GitSpace setup is unavailable" description={rpcErrorMessage(settingsQuery.error, 'settings.get')} action={<Button variant="ghost" onClick={() => void settingsQuery.refetch()}>Retry</Button>} /></PageCanvas>;
  }
  if (!settingsValue || !draft) {
    return <PageCanvas><EmptyState icon={<ThinkingIndicator />} title="Opening your GitSpace account…" description="Loading cloud settings." /></PageCanvas>;
  }
  const props: SettingsPageProps = {
    settings: draft,
    machines: machinesValue ?? [],
    runtimeSettings: settingsRuntimeValue.schema,
    inferenceSetup: inferencePage(true),
    inferenceGate: onboardingInferenceGate({ profile: activeProfile, ...profileModels, providers: providersSection }),
    runtimeGeneration: settingsRuntimeValue.document.generation,
    runtimeSync: settingsRuntimeValue.sync,
    teamGitIdentity: settingsGitIdentityValue,
    onChange: (next) => {
      setDraft(next);
      // Appearance is a toggle, not a form field: previewing without saving
      // would snap back on reload, so it persists as soon as it changes.
      if (draft && next.defaults.appearance !== draft.defaults.appearance) void saveSettings(next).catch(() => undefined);
    },
    onSave: saveSettings,
    onSetRuntimeSetting: updateRuntime,
    onUpdateMachine: saveMachineNotes,
    onSetMachineAgentAttach: setMachineAgentAttach,
    onSetMachineCommandSandbox: setMachineCommandSandbox,
    onCreateSandbox: createSandbox,
    cloudImages: cloudImagesValue ?? [],
    cloudImageDefault: imageDefaultValue ?? null,
    cloudImageError: cloudImagesQuery.state === 'failure' ? rpcErrorMessage(cloudImagesQuery.error, 'machine.image.list') : imageDefaultQuery.state === 'failure' ? rpcErrorMessage(imageDefaultQuery.error, 'machine.image.defaults.get') : null,
    onChangeCloudImage: changeCloudImage,
    onRecoverCloudImage: recoverCloudImage,
    onSetCloudImageDefault: saveCloudImageDefault,
    onControlMachine: controlMachine,
    onDestroyMachine: destroyCloudMachine,
    onRemoveMachine: removeMachine,
    machineViewer,
    machineProfileDecisions: (whose) => <MachineProfileDecisions whose={whose} />,
    machinePeople,
    onSetMachineOwner: setMachineOwner,
    deployment: settingsDeploymentValue ?? null,
    onBackToDefault: backToDefault,
    onCheckCanonical: checkCanonical,
    github: githubValue ?? null,
    onStartGitHubApp: createGitHubApp,
    onStartGitHubInstall: installGitHubApp,
    onRotateGitHubKey: replaceGitHubKey,
    onGitHubAction: runGitHubAction,
    devices: devicesValue ?? null,
    onRevokeDevice: revokeDeviceAndRefresh,
    onSignOut: signOutThisBrowser,
    canManageMcp,
    canCreateMcp: canManageMcp && Boolean(browserDevice?.canDelegate),
    onMcpStatus: () => requestMcpAccess({ operation: 'status' }),
    onMcpCreate: (expectedRevision, draft) => requestMcpAccess({ operation: 'create', expectedRevision, draft }),
    onMcpRotate: (expectedRevision, connectionId) => requestMcpAccess({ operation: 'rotate', expectedRevision, connectionId }),
    onMcpDisable: (expectedRevision, connectionId) => requestMcpAccess({ operation: 'disable', expectedRevision, connectionId }),
    onMcpRegrant: (expectedRevision, connectionId, draft) => requestMcpAccess({ operation: 'regrant', expectedRevision, connectionId, draft }),
    canConnectBrowser: canConnectBrowser(browserDevice, currentBrowserView),
    onPrepareBrowserInvitation: () => prepareBrowserInvitation(new URL(window.location.origin), currentBrowserView),
    onCreateBrowserInvitation: (prepared, stepUpProof) => createBrowserInvitation(new URL(window.location.origin), prepared, stepUpProof),
    onBrowserInvitationStatus: browserInvitationStatus,
    onCancelBrowserInvitation: cancelBrowserInvitation,
    onBrowserConnected: async () => { await devicesQuery.refetch(); },
    composioSetup: composioSetupValue ?? null,
    onPutComposioSetup: saveComposioSetup,
    onDeleteComposioSetup: removeComposioSetup,
    projects: (productProjectsValue ?? []).map((project) => ({ id: project.id, name: project.name })),
    onComplete: completeOnboarding,
    saving: ensureStarterProject.state === 'pending' || updateSettings.state === 'pending' || reserveHandle.state === 'pending' || setRuntimeSetting.state === 'pending' || updateMachineNotes.state === 'pending' || createSandboxMachine.state === 'pending' || sleepMachine.state === 'pending' || resumeMachine.state === 'pending' || destroyMachine.state === 'pending' || removePairedMachine.state === 'pending',
    error: settingsError,
  };
  if (!draft.onboardingComplete || forceOnboarding) return <OnboardingPage {...props} />;
  const surfaces = {
    'my-plugins': <AccountConfiguration view="plugins" whose="yours" />,
    'my-browsers': <AccountConfiguration view="browsers" whose="yours" />,
    'my-skills': <AccountConfiguration view="skills" whose="yours" />,
    inference: inferencePage(),
    plugins: <AccountConfiguration view="plugins" whose="team" providers={<ComposioSettings {...props} />} />,
    browsers: <AccountConfiguration view="browsers" whose="team" />,
    skills: <AccountConfiguration view="skills" whose="team" />,
    secrets: <AccountConfiguration view="secrets" whose="team" />,
  };
  return <SettingsPage {...props} page={settingsPage ?? 'profile'} bot={location.searchParams.get(SETTINGS_BOT_PARAM)} surfaces={surfaces} onOpenPage={(page, bot) => navigateProductUrl(settingsForUrl(page, bot))} onBack={leaveSettings} />;
}

type DeviceGateState =
  | { status: 'loading' }
  | { status: 'enrolling' }
  | { status: 'enrolled' }
  | { status: 'unenrolled'; error: string | null }
  | { status: 'unavailable'; error: string }
  /** A `#join=` team invitation link, read from the URL and removed from it. */
  | { status: 'joining'; join: { token: string; inviteId: string } };

/** Reads what this browser saved of the account's shell and of the workspace the URL opens, before the first enrolled
 * render, so both paint before any request answers. */
function openSavedCopies(device: BrowserDevice): Promise<void> {
  const url = new URL(window.location.href);
  const projectId = url.searchParams.get('project');
  const workspaceId = url.searchParams.get('workspace');
  return openFirstPaintCache(JSON.stringify([window.location.origin, device.userId]), projectId ? [ACCOUNT_GROUP, workspaceGroup(projectId, workspaceId ?? projectId)] : [ACCOUNT_GROUP]);
}

/**
 * Nothing renders until this browser holds an enrolled device: `#enroll=`
 * redeems an invite, a stored device passes straight through, and a
 * revoked or expired device drops back to this screen. Storage that fails or
 * stalls ends the check with a retry instead.
 */
function DeviceGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DeviceGateState>({ status: 'loading' });
  const initialized = useRef(false);
  const enrolling = useRef(false);
  const redeem = async (token: string): Promise<void> => {
    if (enrolling.current) return;
    enrolling.current = true;
    const url = new URL(window.location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (fragment.has('enroll')) {
      fragment.delete('enroll');
      url.hash = fragment.toString();
    }
    url.searchParams.delete('enroll');
    window.history.replaceState(null, '', url);
    setState({ status: 'enrolling' });
    try {
      const pageUrl = new URL(window.location.href);
      const checkedToken = enrollmentTokenForLocation(token, pageUrl);
      const device = await enrollDevice(checkedToken, accountHandleFromUrl(pageUrl) ? pageUrl.origin : undefined);
      await openSavedCopies(device);
      setCurrentDevice(device);
      setState({ status: 'enrolled' });
    } catch (error) {
      setState({ status: 'unenrolled', error: error instanceof Error ? error.message : 'Enrollment failed' });
    } finally {
      enrolling.current = false;
    }
  };
  const signedIn = async (device: BrowserDevice): Promise<void> => {
    if (enrolling.current) return;
    enrolling.current = true;
    setState({ status: 'enrolling' });
    try {
      await openSavedCopies(device);
      setCurrentDevice(device);
      setState({ status: 'enrolled' });
    } catch (error) {
      setState({ status: 'unenrolled', error: error instanceof Error ? error.message : 'Passkey sign-in failed' });
    } finally {
      enrolling.current = false;
    }
  };
  const recover = async (handle: string, key: string): Promise<void> => {
    if (enrolling.current) return;
    enrolling.current = true;
    setState({ status: 'enrolling' });
    try {
      const recovery = recoverAccountBrowser(handle, key, new URL(window.location.href));
      key = '';
      const device = await recovery;
      await openSavedCopies(device);
      setCurrentDevice(device);
      setState({ status: 'enrolled' });
    } catch (error) {
      setState({ status: 'unenrolled', error: error instanceof Error ? error.message : 'Account recovery failed' });
    } finally {
      key = '';
      enrolling.current = false;
    }
  };
  const check = async (): Promise<void> => {
    setState({ status: 'loading' });
    try {
      const device = await currentDevice();
      if (device) await openSavedCopies(device);
      setState(device ? { status: 'enrolled' } : { status: 'unenrolled', error: null });
    } catch (error) {
      setState({ status: 'unavailable', error: error instanceof Error ? error.message : 'This browser’s storage did not answer.' });
    }
  };
  useEffect(() => {
    if (!initialized.current) {
      initialized.current = true;
      const url = new URL(window.location.href);
      const token = new URLSearchParams(url.hash.slice(1)).get('enroll') ?? url.searchParams.get('enroll');
      if (token) void redeem(token);
      else {
        const fragment = new URLSearchParams(url.hash.slice(1));
        if (!fragment.has('join')) void check();
        else {
          // The link is a credential: it leaves the address bar before anything else runs.
          fragment.delete('join');
          const stripped = new URL(url);
          stripped.hash = fragment.toString();
          window.history.replaceState(null, '', stripped);
          try {
            const join = joinTokenFromLocation(url);
            if (join) setState({ status: 'joining', join });
          } catch (error) {
            setState({ status: 'unenrolled', error: error instanceof Error ? error.message : 'This invitation link is damaged.' });
          }
        }
      }
    }
    const onRejected = (event: Event): void => {
      const code = event instanceof CustomEvent ? String(event.detail?.code ?? '') : '';
      setState({ status: 'unenrolled', error: code === 'SIGNED_OUT' ? 'You signed out of this browser.' : 'This browser’s access ended. Sign in again to reconnect it.' });
    };
    window.addEventListener(DEVICE_REJECTED_EVENT, onRejected);
    return () => window.removeEventListener(DEVICE_REJECTED_EVENT, onRejected);
  }, []);
  if (state.status === 'enrolled') return <>{children}</>;
  if (state.status === 'unavailable') {
    return <main className="flex h-dvh items-center justify-center bg-background p-6"><EmptyState title="This browser could not be checked" description={state.error} action={<Button variant="primary" onClick={() => { void check(); }}>Try again</Button>} /></main>;
  }
  if (state.status === 'loading' || state.status === 'enrolling') {
    return <main className="flex h-dvh items-center justify-center bg-background"><EmptyState icon={<ThinkingIndicator />} title={state.status === 'enrolling' ? 'Connecting this browser…' : 'Checking this browser…'} description="This browser gets its own revocable key. No local machine is required." /></main>;
  }
  if (state.status === 'joining') return <JoinTeamPage join={state.join} onJoined={device => { void signedIn(device); }} />;
  return <AccountConnectPage error={state.error} onRecover={(handle, key) => { void recover(handle, key); }} onEnroll={value => { void redeem(value); }} onPasskeySignIn={device => { void signedIn(device); }} />;
}

type ConfigurationView = 'skills' | 'plugins' | 'browsers' | 'secrets';
type ConfigurationProject = { id: string; name: string; lifecycle: string };

async function configurationResult<T>(request: Promise<{ status: 'ok'; value: T } | { status: 'error'; error: Error }>): Promise<T> {
  const result = await request;
  if (result.status === 'error') throw result.error;
  return result.value;
}

const accountSecretsApi: Omit<ProjectSecretsProps, 'projects' | 'access' | 'kicker' | 'own'> = {
  listAccount: () => configurationResult(rpcClient.secrets.account.list({})),
  putAccount: (name, value) => configurationResult(rpcClient.secrets.account.put({ name, value })),
  deleteAccount: async (name) => { await configurationResult(rpcClient.secrets.account.delete({ name })); },
  grant: (name, projectId, projectSpaceEnabled, workspacesEnabled) => configurationResult(rpcClient.secrets.account.grant({ name, projectId, projectSpaceEnabled, workspacesEnabled })),
  revoke: (name, projectId) => configurationResult(rpcClient.secrets.account.revoke({ name, projectId })),
  list: (projectId) => configurationResult(rpcClient.secrets.list({ projectId })),
  put: (projectId, name, value) => configurationResult(rpcClient.secrets.put({ projectId, name, value })),
  delete: async (projectId, name) => { await configurationResult(rpcClient.secrets.delete({ projectId, name })); },
  listValues: (projectId) => configurationResult(rpcClient.configuration.values.get(projectId ? { projectId } : {})),
  putValue: async (target, name, value) => { await configurationResult(rpcClient.configuration.values.put({ ...target, name, value })); },
  deleteValue: async (target, name) => { await configurationResult(rpcClient.configuration.values.delete({ ...target, name })); },
  listProjectRoles: () => configurationResult(rpcClient.projectRoles.list({})),
  setRule: (target, change, proof) => configurationResult((proof ? stepUpRpcClient(proof) : rpcClient).secrets.rule.set({ ...target, change })),
  asks: {
    list: (projectId) => configurationResult(rpcClient.secrets.asks.list({ projectId })),
    set: (projectId, name, description) => configurationResult(rpcClient.secrets.asks.set({ projectId, name, description })),
    remove: async (projectId, name) => { await configurationResult(rpcClient.secrets.asks.delete({ projectId, name })); },
    setRule: (projectId, name, rule, proof) => configurationResult((proof ? stepUpRpcClient(proof) : rpcClient).secrets.asks.rule.set({ projectId, name, rule })),
  },
};

/** Who looks at a Secrets page: their account role (none known yet reads as a Member's), and the projects whose role,
 * from the directory, edits secret rules; an Owner leads every project. */
function useSecretRuleAccess(): ProjectSecretsProps['access'] {
  const viewer = useViewer();
  const projects = useAccountDirectorySnapshot().value?.projects;
  const accountRole = viewer?.accountRole ?? 'member';
  return { accountRole, editsRulesIn: (projectId) => accountRole === 'owner' || (projects?.find((project) => project.id === projectId)?.viewerRole?.allowed.includes('secrets.rules') ?? false) };
}

const projectMembersApi: ProjectMembersApi = {
  members: (projectId) => configurationResult(rpcClient.projects.members.list({ projectId })),
  people: () => configurationResult(rpcClient.people.list({})),
  roles: () => configurationResult(rpcClient.projectRoles.list({})),
  add: (projectId, principalId, roleId) => configurationResult(rpcClient.projects.members.add({ projectId, principalId, roleId })),
  setRole: (projectId, principalId, roleId) => configurationResult(rpcClient.projects.members.setRole({ projectId, principalId, roleId })),
  remove: (projectId, principalId) => configurationResult(rpcClient.projects.members.remove({ projectId, principalId })),
  join: (projectId) => configurationResult(rpcClient.projects.members.join({ projectId })),
};

/** `refreshGraph` reads a project's relation graph again, so the sidebar shows an operation's stack moves once it ends. */
export function useAccountWorkActions(account: NonNullable<ContextType<typeof AccountDirectoryContext>>, confirmLfs: ConfirmLfsTransition, refreshGraph: (projectId: string) => Promise<void>): AccountWorkActions {
  const inspectTarget = async (spaceId: string): Promise<InspectorView> => {
    const project = account.projects.find((candidate) => candidate.id === spaceId || account.directory[candidate.id]?.workspaces.some((workspace) => workspace.id === spaceId));
    if (!project) throw new Error('This workspace is no longer in the team’s directory. Refresh before retrying.');
    return configurationResult(rpcClient.inspector.view({ projectId: project.id, workspaceId: spaceId === project.id ? null : spaceId }));
  };
  const cloudIdentity = (canonical: InspectorView) => {
    const project = account.directory[canonical.workspace.projectId];
    const summary = canonical.workspace.kind === 'base' ? project?.baseSummary : project?.workspaces.find(workspace => workspace.id === canonical.workspace.id)?.summary;
    if (canonical.placement?.machineId && canonical.placement.state !== 'closed' && summary?.holder.kind !== 'cloud') {
      throw new Error('This legacy workspace must be migrated from its machine checkout before cloud lifecycle operations are available.');
    }
    return RuntimeIdentitySchema.parse({ projectId: canonical.workspace.projectId, workspaceId: canonical.workspace.id });
  };
  const confirmLeaving = async (canonical: InspectorView): Promise<boolean> => {
    const identity = cloudIdentity(canonical);
    const snapshot = await configurationResult(rpcClient.runtime.snapshot(identity));
    return confirmLfs(runtimeLfsHeldBack(snapshot), () => selectInspection(identity.projectId, canonical.workspace.id === canonical.workspace.projectId ? null : identity.workspaceId));
  };
  const mutate = async <T,>(request: Promise<{ status: 'ok'; value: T } | { status: 'error'; error: Error }>): Promise<T> => {
    try { return await configurationResult(request); }
    finally { account.refresh(); }
  };
  /** Queues archiving a workspace once the person agreed to leave it; null when they did not. */
  const startArchive = async (spaceId: string) => {
    const canonical = await inspectTarget(spaceId);
    if (canonical.workspace.lifecycle === 'active' && !await confirmLeaving(canonical)) return null;
    return mutate(rpcClient.workspace.archive({
      projectId: canonical.workspace.projectId, spaceId, expectedGeneration: canonical.placement?.generation ?? 0,
    }));
  };
  /** Waits for one of a project's operations to end, read again every second, and resolves to what it changed in the
   * stacks once the project's graph shows it; one that failed rejects with its error. */
  const followOperation = async (projectId: string, operationId: string): Promise<StackRestack> => {
    for (const deadline = Date.now() + OPERATION_FOLLOW_LIMIT_MS; Date.now() < deadline;) {
      const operation = await configurationResult(rpcClient.project.operation({ projectId, operationId }));
      if (operation.state === 'succeeded') {
        account.refresh();
        await refreshGraph(projectId);
        return operation.restack ?? { moved: [], kept: [] };
      }
      if (operation.state === 'failed' || operation.state === 'canceled') throw new Error(operation.error ?? `${operation.summary ?? operation.kind} did not finish`);
      const { promise, resolve } = Promise.withResolvers<void>();
      window.setTimeout(resolve, OPERATION_FOLLOW_MS);
      await promise;
    }
    throw new Error('It is still running; its progress shows in the project\'s operations');
  };
  const actions = {
    onCreateProject: async (input) => {
      const result = await mutate(rpcClient.project.create(input));
      selectInspection(result.project.id, null);
    },
    onCreateWorkspace: async (input) => {
      const result = await mutate(rpcClient.workspace.create({ ...input, dependsOn: [...input.dependsOn] }));
      selectInspection(input.projectId, result.workspace.id);
      return result.workspace.id;
    },
    onReleaseMachines: async (spaceId) => {
      try {
        const canonical = await inspectTarget(spaceId);
        const identity = cloudIdentity(canonical);
        const snapshot = await configurationResult(rpcClient.runtime.snapshot(identity));
        await releaseWorkspaceCaches(snapshot, confirmLfs, () => selectInspection(identity.projectId, spaceId === identity.projectId ? null : spaceId), async input => {
          await configurationResult(rpcClient.runtime.attachment.detach(input));
        });
      } finally { account.refresh(); }
    },
    onRestoreWorkspace: async (spaceId) => {
      const canonical = await inspectTarget(spaceId);
      await mutate(rpcClient.workspace.restore({ spaceId, expectedGeneration: canonical.placement?.generation ?? 0 }));
    },
    onArchiveWorkspace: async (spaceId) => { await startArchive(spaceId); },
    onArchiveProject: async (projectId, expectedRevision, proof) => { await mutate((proof ? stepUpRpcClient(proof) : rpcClient).project.archive({ projectId, expectedRevision })); },
    onRestoreProject: async (projectId, expectedRevision) => { await mutate(rpcClient.project.restore({ projectId, expectedRevision })); },
    onSetProjectBaseBranch: async (projectId, expectedRevision, baseBranch, proof) => { await mutate((proof ? stepUpRpcClient(proof) : rpcClient).project.setBaseBranch({ projectId, expectedRevision, baseBranch })); },
    onDeleteProject: async (projectId, expectedRevision, proof) => {
      // Only a running workspace can hold machine LFS files the cloud has not received.
      for (const workspace of account.directory[projectId]?.workspaces ?? []) {
        if (workspace.definition?.lifecycle === 'active' && !await confirmLeaving(await inspectTarget(workspace.id))) return;
      }
      await mutate((proof ? stepUpRpcClient(proof) : rpcClient).project.delete({ projectId, expectedRevision }));
    },
    onDeleteWorkspace: async (workspaceId) => {
      const listed = account.projects.flatMap((project) => account.directory[project.id]?.workspaces ?? []).find((workspace) => workspace.id === workspaceId);
      if (!window.confirm(`Delete ${listed?.name ?? workspaceId}? Its conversations, files and cloud records are removed. This cannot be undone.`)) return;
      // Only a running workspace can hold machine LFS files the cloud has not received.
      if (listed?.definition?.lifecycle === 'active') {
        const canonical = await inspectTarget(workspaceId);
        if (!await confirmLeaving(canonical)) return;
      }
      await mutate(rpcClient.workspace.delete({ workspaceId }));
      if (listed && new URL(window.location.href).searchParams.get('workspace') === workspaceId) selectInspection(listed.projectId, null);
    },
    onSetWorkspaceRelations: async (workspaceId, relations) => {
      await mutate(rpcClient.workspace.setRelations({ workspaceId, dependsOn: [...relations.dependsOn], relatedTo: [...relations.relatedTo], stackedOn: relations.stackedOn }));
    },
    onRenameWorkspace: async (workspaceId, name) => { await mutate(rpcClient.workspace.rename({ workspaceId, name })); },
  } satisfies ComponentProps<typeof AccountWorkPages>['actions'];
  return {
    ...actions,
    archiveWithUndo: async (spaceId) => {
      const archive = await startArchive(spaceId);
      if (!archive) return null;
      return {
        done: followOperation(archive.projectId, archive.id),
        undo: async () => {
          const canonical = await inspectTarget(spaceId);
          const restore = await mutate(rpcClient.workspace.restore({ spaceId, expectedGeneration: canonical.placement?.generation ?? 0, undoArchive: archive.id }));
          return followOperation(restore.projectId, restore.id);
        },
      };
    },
  };
}

function AccountWork() {
  const account = useContext(AccountDirectoryContext);
  const actions = useContext(AccountWorkActionsContext);
  const operations = useAccountOperations();
  const viewer = useViewer();
  const joinable = useAccountDirectorySnapshot().value?.joinable ?? [];
  if (!account || !actions) throw new Error('Account work pages require the account directory and actions');
  // New project is offered once the viewer is known to be allowed one.
  const { onCreateProject, ...work } = actions;
  const createsProjects = viewer !== null && whyAccount(viewer.accountRole, 'account.team') === null;
  return <AccountWorkPages projects={account.projects} directory={account.directory} loading={account.loading} onRefresh={account.refresh} onOpenWorkspace={selectInspection} onOpenProject={(projectId) => selectInspection(projectId, null)} actions={createsProjects ? { ...work, onCreateProject } : work} operations={operations}
    joinable={viewer ? { projects: joinable, accountRole: viewer.accountRole, onJoin: projectMembersApi.join } : undefined} />;
}

/** A project's settings: Repositories and Inference from the account directory, the rest the app's own pages scoped to
 * the project. An Admin outside the project reaches its Environment, whose Instructions Owners and Admins edit in every
 * project (`account.instructions`). */
function AccountProjectSettings({ projectId, page }: { projectId: string; page: ProjectSettingsPageId }) {
  const account = useContext(AccountDirectoryContext);
  const actions = useContext(AccountWorkActionsContext);
  const operations = useAccountOperations();
  const machines = useRetainedQueryValue(useAccountMachines(), 'account-machines');
  const viewer = useViewer();
  const directory = useAccountDirectorySnapshot().value;
  const joinable = directory?.joinable ?? [];
  const viewerRole = directory?.projects.find((candidate) => candidate.id === projectId)?.viewerRole;
  const secretAccess = useSecretRuleAccess();
  if (!account || !actions) throw new Error('Project settings require the account directory and actions');
  const project = account.projects.find((candidate) => candidate.id === projectId);
  const outside = project ? undefined : joinable.find((candidate) => candidate.projectId === projectId);
  const name = project?.name ?? outside?.name ?? projectId;
  const scoped = project ? [{ id: project.id, name: project.name, lifecycle: project.lifecycle }] : [];
  const canEditContacts = viewer?.accountRole === 'owner' || viewer?.accountRole === 'admin' || viewerRole?.allowed.includes('project.settings') === true;
  const surfaces = {
    plugins: <ProjectPlugins projects={scoped} kicker={`${name} · Project settings`} />,
    secrets: <ProjectSecretsPage {...accountSecretsApi} kicker={`${name} · Project settings`} access={secretAccess} projects={scoped} />,
    contacts: <ProjectContactsPage projectId={projectId} projectName={name} canEdit={canEditContacts} />,
    environment: <ProjectEnvironment projectId={projectId} projectName={name}
      access={environmentAccess(viewer?.accountRole ?? null, viewerRole)}
      proposesLibrary={viewer !== null && whyAccount(viewer.accountRole, 'account.resources') !== null && viewerRole?.id === DEFAULT_PROJECT_ROLES.lead.id}
      scripts={<ProjectScriptsSection projectId={projectId} projectName={name} />}
      setup={outside ? <p className="text-caption text-muted-foreground">Join {name} to see its Workspace setup.</p>
        : <LiveEnvironment projectId={projectId} projectName={name} workspaceName={name} spaceId={projectId} workspace={false} onOpenAgent={() => selectInspection(projectId, null)} />} />,
    automations: <AutomationsPage projects={scoped.map((entry) => ({ id: entry.id, name: entry.name, mayEnable: viewerRole?.allowed.includes('automations.enable') ?? true, workspaces: (account.directory[entry.id]?.workspaces ?? []).map((workspace) => ({ id: workspace.id, name: workspace.name, active: !workspace.closedAt, phase: workspace.definition?.phase ?? 'plan' })) }))}
      projectId={projectId} runId={null} onSelectProject={(id) => { if (id) navigateProductUrl(projectSettingsUrl(id, 'automations')); }} onCloseRun={() => undefined}
      onOpenWorkspace={(owner, workspaceId) => selectInspection(owner, workspaceId === owner ? null : workspaceId)} />,
  };
  return <ProjectSettingsPage projects={account.projects} loading={account.loading} projectId={projectId} page={page} operations={operations} onSetBaseBranch={actions.onSetProjectBaseBranch}
    machines={(machines ?? []).filter((machine) => machine.state === 'online' && machine.rpcEndpoint !== null).map(({ id, label }) => ({ id, label }))} surfaces={surfaces}
    members={viewer ? { viewer, api: projectMembersApi } : null} joinable={viewer?.accountRole === 'admin' ? joinable : []}
    onOpen={(id, next) => navigateProductUrl(projectSettingsUrl(id, next))} onBack={() => leaveProjectSettings(projectId)} />;
}

/** Plugins, Browsers, Skills or Secrets in Settings: the viewer's own (`yours`, under You) or the team's (`team`, under
 * Team); `providers` is Team › Plugins' provider setup. */
function AccountConfiguration({ view, whose, providers }: { view: ConfigurationView; whose: 'team' | 'yours'; providers?: ReactNode }) {
  const projects = useAccountProjects();
  const read = useRetainedRead(projects, 'projects');
  const values = read.value ?? [];
  const readError = read.error ? rpcErrorMessage(read.error, 'project.list') : null;
  const secretAccess = useSecretRuleAccess();
  const teamTitle = useTeamTitle();
  const youTitle = useYouTitle();
  const kicker = whose === 'yours' ? youTitle : teamTitle;
  useToasts([
    read.initialLoading ? { key: 'configuration-projects-loading', tone: 'info', persistent: true, message: 'Loading projects for assignments…' } : null,
    readError ? { key: `configuration-projects:${readError}`, tone: 'error', persistent: true, message: `Project assignments: ${readError}`, action: { label: 'Retry projects', onClick: () => void projects.refetch() } } : null,
  ]);
  return <>
    {view === 'skills' ? <AccountSkills projects={values} kicker={kicker} whose={whose === 'yours' ? 'personal' : 'team'} />
      : view === 'plugins' ? <AccountPlugins projects={values} providers={providers} kicker={kicker} scope={whose === 'yours' ? 'personal' : 'team'} />
      : view === 'browsers' ? <SettingsBrowsers projects={values} kicker={kicker} whose={whose} />
        : <ProjectSecretsPage {...accountSecretsApi} kicker={kicker} access={secretAccess} projects={values} />}
  </>;
}

/** Settings › Browsers: the Chromes of `whose` the viewer sees, with each project's approvals of them. */
function SettingsBrowsers({ projects, kicker, whose }: { projects: readonly ConfigurationProject[]; kicker: string; whose: 'team' | 'yours' }) {
  const browsers = useBrowserPlugins(projects);
  return <BrowsersSettings whose={whose} kicker={kicker} projects={projects} browsers={browsers} />;
}

/** A project's Plugins: the team's plugins it turns on, with its Browsers tab: the Chromes the viewer sees and that
 * project's approvals of them. */
function ProjectPlugins({ projects, kicker }: { projects: readonly ConfigurationProject[]; kicker: string }) {
  const browsers = useBrowserPlugins(projects);
  return <AccountPlugins projects={projects} providers={null} kicker={kicker} scope="team" browsers={browsers} />;
}

function AccountSkills({ projects, kicker, whose }: { projects: readonly ConfigurationProject[]; kicker: string; whose: SkillListScope }) {
  const list = useResultQuery(rpcClient.skills.list, { scope: whose });
  const listRead = useRetainedRead(list, `${whose}-skills`);
  const skills = useMemo(() => listRead.value ?? [], [listRead.value]);
  const refreshing = listRead.initialLoading || listRead.refreshing;
  return <><div className="flex justify-end px-8 pt-4"><Button variant="ghost" onClick={() => void list.refetch()} disabled={refreshing}>Refresh skills</Button></div><SkillsPage
    kicker={kicker} whose={whose} projects={projects} skills={skills}
    loading={listRead.initialLoading} error={listRead.error ? rpcErrorMessage(listRead.error, 'skills.list') : null}
    update={(scope, skill, changes) => configurationResult(rpcClient.skills.update({ scope, update: { id: skill.id, expectedRevision: skill.revision, ...changes } }))} /></>;
}

function AccountPlugins({ projects, providers, kicker, scope, browsers }: { projects: readonly ConfigurationProject[]; providers: ReactNode; kicker: string; scope: McpConnectionScope; browsers?: BrowserPluginsState }) {
  const connections = useResultQuery(rpcClient.mcp.connections.list, {});
  const catalog = useResultQuery(rpcClient.mcp.composio.catalog, {});
  const machines = useAccountMachines();
  const viewer = useViewer();
  const connectionRead = useRetainedRead(connections, 'connections');
  const catalogRead = useRetainedRead(catalog, 'composio-catalog');
  const machineValues = useRetainedQueryValue(machines, 'machines');
  // Which machines' releases keep values on the machine (`mcp-machine-env`), for the Add-server wizard.
  const machineFeatures = useRetainedQueryValue(useResultQuery(rpcClient.deployment.status, {}), 'deployment')?.machineFeatures ?? {};
  const [grants, setGrants] = useState<ProjectMcpGrantRpcView[]>([]);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [grantsLoading, setGrantsLoading] = useState(true);
  const [refreshToken, setRefreshToken] = useState(0);
  const projectKey = projects.map((project) => project.id).join('|');
  useEffect(() => {
    let cancelled = false;
    setGrantError(null);
    setGrantsLoading(true);
    void Promise.all(projects.map(async (project) => configurationResult(rpcClient.mcp.grants.list({ projectId: project.id })))).then((result) => {
      if (!cancelled) setGrants(result.flat());
    }).catch((error: unknown) => { if (!cancelled) { if (invalidatesRead(error)) setGrants([]); setGrantError(rpcErrorMessage(error, 'mcp.grants.list')); } }).finally(() => { if (!cancelled) setGrantsLoading(false); });
    return () => { cancelled = true; };
  }, [projectKey, refreshToken]);
  const refresh = async (): Promise<void> => {
    await Promise.all([connections.refetch(), catalog.refetch()]);
    setRefreshToken((current) => current + 1);
  };
  const errors = [connections.state === 'failure' ? rpcErrorMessage(connections.error, 'mcp.connections.list') : null, catalog.state === 'failure' ? rpcErrorMessage(catalog.error, 'mcp.composio.catalog') : null, grantError, machines.state === 'failure' ? `Machine directory: ${rpcErrorMessage(machines.error, 'machine.list')}` : null].filter(Boolean).join(' · ');
  return <PluginsPage
    providers={scope === 'team' && providers !== null ? <>{providers}<SlackAppSettings projects={projects} /></> : null}
    kicker={kicker}
    scope={scope}
    projects={projects}
    browsers={browsers}
    connections={connectionRead.value ?? []}
    teamRefusal={viewer === null ? null : whyAccount(viewer.accountRole, 'account.connections')}
    grants={grants.filter((grant) => projects.some((project) => project.id === grant.projectId))}
    machines={(machineValues ?? []).map((machine) => ({ id: machine.id, label: machine.label, state: machine.desiredState === 'online' && machine.rpcEndpoint ? machine.state : 'offline', owner: machine.owner ?? null, features: machineFeatures[machine.id] ?? [] }))}
    viewerId={viewer?.principalId ?? null}
    onTest={async (scope, connection) => (await configurationResult(rpcClient.mcp.connections.test({ scope, connection }))).tools}
    composioCatalog={catalogRead.value ?? { configured: false, toolkits: [] }}
    loading={connectionRead.initialLoading}
    catalogLoading={catalogRead.initialLoading}
    catalogError={catalog.state === 'failure' ? rpcErrorMessage(catalog.error, 'mcp.composio.catalog') : undefined}
    assignmentsLoading={grantsLoading || grantError !== null}
    error={errors || undefined}
    onCreate={async (scope, connection, clientSecret) => { await configurationResult(rpcClient.mcp.connections.create({ scope, connection, ...(clientSecret === undefined ? {} : { clientSecret }) })); await refresh(); }}
    onUpdate={async (scope, connectionId, expectedRevision, connection) => { await configurationResult(rpcClient.mcp.connections.update({ scope, connectionId, expectedRevision, connection })); await refresh(); }}
    onDelete={async (scope, connectionId, expectedRevision) => { await configurationResult(rpcClient.mcp.connections.delete({ scope, connectionId, expectedRevision })); await refresh(); }}
    onSignIn={async (scope, connectionId) => (await configurationResult(rpcClient.mcp.connections.signIn({ scope, connectionId }))).authorizationUrl}
    onSetGrant={async (projectId, connectionId, projectSpaceEnabled, workspacesEnabled, expectedRevision, confirmOffline) => {
      const updated = await configurationResult(rpcClient.mcp.grants.put({ projectId, connectionId, projectSpaceEnabled, workspacesEnabled, enabled: projectSpaceEnabled || workspacesEnabled, expectedRevision, ...(confirmOffline ? { confirmOffline } : {}) }));
      setGrants((current) => [...current.filter((grant) => grant.projectId !== projectId || grant.connectionId !== connectionId), updated]);
    }}
    onRevokeGrant={async (projectId, connectionId, expectedRevision) => {
      await configurationResult(rpcClient.mcp.grants.delete({ projectId, connectionId, expectedRevision }));
      setGrants((current) => current.filter((grant) => grant.projectId !== projectId || grant.connectionId !== connectionId));
    }}
    onAuthorizeComposio={async (scope, toolkit, label) => {
      const result = await configurationResult(rpcClient.mcp.composio.authorize({ scope, toolkit, label }));
      await connections.refetch();
      return result.redirectUrl;
    }}
    onReconnectComposio={async (scope, connectionId) => (await configurationResult(rpcClient.mcp.composio.reconnect({ scope, connectionId }))).redirectUrl}
    onRefreshComposio={async (scope, connectionId) => { await configurationResult(rpcClient.mcp.composio.refresh({ scope, connectionId })); await refresh(); }}
    onLoadComposioTools={(scope, connectionId) => configurationResult(rpcClient.mcp.composio.tools({ scope, connectionId }))}
    onUpdateComposioTools={async (scope, connectionId, expectedRevision, toolPolicy) => { await configurationResult(rpcClient.mcp.composio.updateTools({ scope, connectionId, expectedRevision, toolPolicy })); await refresh(); }}
    onDisconnectComposio={async (scope, connectionId, expectedRevision) => { await configurationResult(rpcClient.mcp.composio.disconnect({ scope, connectionId, expectedRevision })); await refresh(); }}
    onRefresh={refresh}
    onDiscover={(projectId) => configurationResult(rpcClient.mcp.discover({ projectId, requestId: crypto.randomUUID() }))}
  />;
}

function AccountAutomations() {
  const location = useProductLocation();
  const account = useContext(AccountDirectoryContext);
  const directory = useAccountDirectorySnapshot().value;
  if (!account) throw new Error('Automations require the account directory');
  const projects = account.projects.filter((project) => project.lifecycle !== 'archived' && project.lifecycle !== 'deleting').map((project) => ({
    id: project.id,
    name: project.name,
    mayEnable: directory?.projects.find((candidate) => candidate.id === project.id)?.viewerRole?.allowed.includes('automations.enable') ?? true,
    // Automations read a workspace with no phase as in Plan.
    workspaces: (account.directory[project.id]?.workspaces ?? []).map((workspace) => ({ id: workspace.id, name: workspace.name, active: !workspace.closedAt, phase: workspace.definition?.phase ?? 'plan' })),
  }));
  const chosenProject = location.searchParams.get(AUTOMATIONS_PROJECT_PARAM);
  return <AutomationsPage projects={projects} projectId={chosenProject} runId={location.searchParams.get(AUTOMATIONS_RUN_PARAM)}
    onSelectProject={(projectId) => navigateProductUrl(automationsUrl(projectId))}
    onCloseRun={() => navigateProductUrl(automationsUrl(chosenProject), 'replace')}
    onOpenWorkspace={(projectId, workspaceId) => selectInspection(projectId, workspaceId === projectId ? null : workspaceId)} />;
}

/** The Machines page: the directory's machines and placements, each machine's release from the deployment status, and
 * the MCP servers pinned to each: the viewer's own, and the team's for Owners and Admins or, for a Lead, those turned
 * on in a project they lead. */
function AccountMachines() {
  const directory = useAccountDirectorySnapshot();
  const deployment = useResultQuery(rpcClient.deployment.status, {});
  const deploymentValue = useRetainedQueryValue(deployment, 'deployment');
  const [liveTelemetry, setLiveTelemetry] = useState<ReadonlyMap<string, NonNullable<FleetMachineDefinition['telemetry']>>>(() => new Map());
  const refreshMachines = () => {
    void rpcClient.machines({}).then((result) => {
      if (result.status !== 'ok') return;
      const next = new Map<string, NonNullable<FleetMachineDefinition['telemetry']>>();
      for (const machine of result.value) if (machine.telemetry) next.set(machine.id, machine.telemetry);
      setLiveTelemetry(next);
    }, () => undefined);
  };
  useEffect(refreshMachines, []);
  useVisibleInterval(refreshMachines, 15_000);
  const connections = useResultQuery(rpcClient.mcp.connections.list, {});
  const connectionValues = useRetainedQueryValue(connections, 'connections');
  // The names of the people whose machines the page shows.
  const people = useRetainedQueryValue(useResultQuery(rpcClient.people.list, {}), 'people');
  const viewer = useViewer();
  const snapshot = directory.value;
  const staff = viewer !== null && whyAccount(viewer.accountRole, 'account.connections') === null;
  const led = (snapshot?.projects ?? []).filter((project) => staff || project.viewerRole?.id === 'lead');
  const ledKey = led.map((project) => project.id).join('|');
  const [grants, setGrants] = useState<ProjectMcpGrantRpcView[]>([]);
  useEffect(() => {
    let cancelled = false;
    void Promise.all(led.map((project) => configurationResult(rpcClient.mcp.grants.list({ projectId: project.id })))).then((result) => { if (!cancelled) setGrants(result.flat()); }, () => undefined);
    return () => { cancelled = true; };
  }, [ledKey]);
  const servers = (connectionValues ?? []).flatMap((connection) => {
    if (connection.target.kind !== 'machine') return [];
    const on = led.filter((project) => grants.some((grant) => grant.connectionId === connection.id && grant.projectId === project.id && grant.enabled)).map((project) => project.name);
    return connection.scope === 'personal' || staff || on.length ? [{ id: connection.id, label: connection.label, machineId: connection.target.machineId, scope: connection.scope, projects: on }] : [];
  });
  const machines = snapshot?.machines.map((machine) => {
    const telemetry = liveTelemetry.get(machine.id) ?? machine.telemetry;
    return telemetry ? { ...machine, telemetry } : machine;
  });
  return <MachinesPage machines={machines} placements={snapshot?.placements ?? []} workspaces={snapshot?.workspaces ?? []} projects={snapshot?.projects ?? []} servers={servers}
    deployment={deploymentValue ?? null} error={directory.transportError ? `Machine directory: ${rpcErrorMessage(directory.transportError, 'account directory')}` : null}
    viewerId={viewer?.principalId ?? null} people={(people ?? []).map((person) => ({ principalId: person.principalId, name: person.displayName ?? person.email ?? person.principalId }))}
    onOpenWorkspace={selectInspection} onConfigure={() => navigateProductUrl(settingsUrl(staff ? 'machines' : 'my-machines'))} decisions={<MachineProfileDecisions whose="all" />}
    onEndEarlier={viewer !== null && whyAccount(viewer.accountRole, 'account.resources') === null ? async (machineId) => {
      const result = await rpcClient.machine.endEarlierPrograms({ machineId });
      if (result.status === 'error') throw result.error;
    } : undefined} />;
}

/** The Browsers page: the relay's paired Chromes and open cloud browsers, read on open and again every
 * `BROWSER_REFRESH_MS` while the page shows. */
function AccountBrowsers() {
  const [status, setStatus] = useState<RuntimeAccountBrowserRelayStatus | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const read = () => {
    accountBrowserStatus().then((value) => { setStatus(value); setError(null); }, (cause: unknown) => setError(rpcErrorMessage(cause, 'Read your paired Chromes')));
  };
  useEffect(read, []);
  useVisibleInterval(read, BROWSER_REFRESH_MS);
  return <BrowsersPage status={status} error={error} now={Date.now()} onConfigure={() => navigateProductUrl(status?.teamManager ? settingsUrl('browsers') : browserPluginsUrl())} />;
}

/** A person's page as read: their record and projects, what they've connected, and (on the viewer's own page) notices. */
interface PersonPageRead { personId: string; person: PersonView; projects: readonly PersonProjectRole[]; connections: PersonConnections; notices: readonly PrincipalNotice[] | null }

/** The People page, or one person's (`?person=`). People and presence are read on open and again on every `people`
 * notice, which the account sends when a tab opens, closes or reports its workspace. */
function AccountPeople() {
  const location = useProductLocation();
  const viewer = useViewer();
  const snapshot = useAccountDirectorySnapshot().value;
  const personId = location.searchParams.get(PEOPLE_PERSON_PARAM);
  const changes = useLiveChanges(accountLiveKey('people'));
  const [people, setPeople] = useState<readonly PersonView[] | undefined>(undefined);
  const [presence, setPresence] = useState<readonly PersonPresence[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<PersonPageRead | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [revoking, setRevoking] = useState<RevokeTarget | null>(null);
  useEffect(() => {
    let current = true;
    void Promise.all([rpcClient.people.list({}), rpcClient.people.presence({})]).then(([listed, seen]) => {
      if (!current) return;
      if (listed.status === 'error') setError(refusalOf(listed.error, 'Read people'));
      else if (seen.status === 'error') setError(refusalOf(seen.error, 'Read presence'));
      else { setError(null); setPeople(listed.value); setPresence(seen.value); }
    });
    return () => { current = false; };
  }, [changes, round]);
  useEffect(() => {
    setPageError(null);
    if (!personId || !viewer) return;
    let current = true;
    const own = personId === viewer.principalId;
    void Promise.all([rpcClient.people.get({ principalId: personId }), rpcClient.people.connections({ principalId: personId }), own ? rpcClient.people.notices({}) : null]).then(([read, connected, notices]) => {
      if (!current) return;
      if (read.status === 'error') setPageError(refusalOf(read.error, 'Open this person'));
      else if (connected.status === 'error') setPageError(refusalOf(connected.error, 'Read what they connected'));
      else if (notices?.status === 'error') setPageError(refusalOf(notices.error, 'Read your notices'));
      else setPage({ personId, person: read.value.person, projects: read.value.projects, connections: connected.value, notices: notices ? notices.value : null });
    });
    return () => { current = false; };
  }, [personId, viewer?.principalId, round]);
  const place: PlaceName = (where) => {
    const workspace = snapshot?.workspaces.find((entry) => entry.id === where.workspaceId);
    const project = snapshot?.projects.find((entry) => entry.id === where.projectId);
    if (!project) return null;
    return workspace && workspace.id !== project.id ? `${workspace.name} in ${project.name}` : project.name;
  };
  if (!viewer) return <PageCanvas><p className="text-body text-muted-foreground">Loading people…</p></PageCanvas>;
  if (!personId) return <PeoplePage viewer={viewer} people={people} presence={presence} place={place} error={error} now={Date.now()} onConfigure={() => navigateProductUrl(settingsUrl('people'))} onOpen={(id) => navigateProductUrl(peopleUrl(id))} />;
  const shown = page?.personId === personId ? page : null;
  return <>
    <PersonPage viewer={viewer} person={shown?.person} projects={shown?.projects ?? []} presence={presence.find((entry) => entry.principalId === personId)} connections={shown?.connections}
      notices={shown?.notices ?? null} place={place} error={pageError} now={Date.now()} onBack={() => navigateProductUrl(peopleUrl(null))} onConfigure={() => navigateProductUrl(settingsUrl('people'))} onRevoke={setRevoking} />
    {revoking && shown ? <RevokeCredentialDialog person={shown.person} target={revoking} own={shown.person.principalId === viewer.principalId} onClose={() => setRevoking(null)} onChanged={() => setRound((value) => value + 1)} /> : null}
  </>;
}

/** One profile's usage reads for the Usage page, or why one failed. */
async function profileUsage(id: string, name: string): Promise<ProfileUsage> {
  try {
    const [providers, usage, services] = await Promise.all([
      rpcClient.providers.list({ profileId: id }),
      rpcClient.providers.usage({ profileId: id, providerId: null, refresh: false }),
      rpcClient.providers.serviceUsage({ profileId: id, days: USAGE_PAGE_DAYS }),
    ]);
    if (providers.status === 'error') return { id, name, error: rpcErrorMessage(providers.error, 'providers.list') };
    if (usage.status === 'error') return { id, name, error: rpcErrorMessage(usage.error, 'providers.usage') };
    if (services.status === 'error') return { id, name, error: rpcErrorMessage(services.error, 'providers.serviceUsage') };
    return { id, name, error: null, providers: providers.value.providers, usage: usage.value, services: services.value.rows, payers: services.value.payers ?? [] };
  } catch (cause) {
    return { id, name, error: rpcErrorMessage(cause, 'Read usage') };
  }
}

/** The Usage page: every inference profile's usage windows and Service spend, read on open and again when the
 * profiles change. */
function AccountUsage() {
  const inference = useInference();
  const handle = useHandle();
  const directory = useAccountDirectorySnapshot();
  const profiles = inference?.state?.profiles;
  const [usage, setUsage] = useState<readonly ProfileUsage[] | undefined>(undefined);
  useEffect(() => {
    if (!profiles) return;
    let current = true;
    void Promise.all(profiles.map((profile) => profileUsage(profile.id, profile.name))).then((read) => { if (current) setUsage(read); });
    return () => { current = false; };
  }, [profiles]);
  // GitSpace credits are the account's, not a profile's: read once when the page opens.
  const [credits, setCredits] = useState<{ answer: CreditsAnswer | undefined; error: string | null }>({ answer: undefined, error: null });
  useEffect(() => {
    let current = true;
    void rpcClient.credits.view({}).then((read) => {
      if (current) setCredits(read.status === 'ok' ? { answer: read.value, error: null } : { answer: undefined, error: rpcErrorMessage(read.error, 'credits.view') });
    }, (cause: unknown) => { if (current) setCredits({ answer: undefined, error: rpcErrorMessage(cause, 'credits.view') }); });
    return () => { current = false; };
  }, []);
  const snapshot = directory.value;
  return <UsagePage profiles={usage} error={inference?.error ?? null} credits={credits} workspaces={snapshot?.workspaces ?? []} projects={snapshot?.projects ?? []} now={Date.now()} nameOf={(principalId) => handle?.nameOf(principalId) ?? 'Someone'}
    onOpenInference={(profileId) => {
      const url = settingsUrl('inference');
      if (profileId) { url.searchParams.set('profile', profileId); url.searchParams.set('tab', 'providers'); }
      navigateProductUrl(url);
    }}
    onOpenProject={(projectId) => selectInspection(projectId, null)} />;
}

function AccountProductRoute() {
  const location = useProductLocation();
  const route = productRouteFromLocation(location);
  const updated = useSyncExternalStore(appUpdate.subscribe, appUpdate.current);
  const projectSettings = projectSettingsFromLocation(location);
  useEffect(() => {
    // An old Settings address (`/inference`, `?section=`) becomes `/settings?page=`; a global page drops the selection,
    // except project settings, which name their project.
    const canonical = canonicalSettingsUrl(new URL(location))
      ?? (isGlobalView(route) && !projectSettings && (location.searchParams.has('project') || location.searchParams.has('workspace')) ? setProductRoute(new URL(location), route) : null);
    if (canonical) navigateProductUrl(canonical, 'replace');
  }, [location.href, route]);
  // The person's presence says which workspace this tab shows: a project's own space when no workspace is named.
  const shownWorkspace = isGlobalView(route) ? null : location.searchParams.get('workspace') ?? (route === 'agent' ? location.searchParams.get('project') : null);
  useEffect(() => liveNotices.reportWhere(shownWorkspace), [shownWorkspace]);
  const viewer = useViewer();
  const manager = viewer !== null && whyAccount(viewer.accountRole, 'account.resources') === null;
  const fleet = useAccountDirectorySnapshot().value?.machines ?? [];
  const deployment = useRetainedQueryValue(useResultQuery(rpcClient.deployment.status, {}), 'deployment');
  const sandboxWarning = useSandboxWarning({ manager, machines: fleet, features: deployment?.machineFeatures, onOpenMachines: () => navigateProductUrl(setProductRoute(new URL(window.location.href), 'machines')) });
  const page = projectSettings ? <AccountProjectSettings projectId={projectSettings.projectId} page={projectSettings.page} />
    : route === 'projects' ? <AccountWork />
      : route === 'board' ? location.searchParams.has('project') ? <GitSpaceProduct /> : null
      : route === 'people' ? <AccountPeople />
      : route === 'machines' ? <AccountMachines />
      : route === 'browsers' ? <AccountBrowsers />
      : route === 'usage' ? <AccountUsage />
      : route === 'automations' ? <AccountAutomations />
        : route === 'monitoring' ? <MonitoringPage />
          : <GitSpaceProduct />;
  useToasts([sandboxWarning, updated ? { key: `app-updated:${updated.release ?? ''}`, tone: 'info', persistent: true, message: 'GitSpace was updated. Reload to load the new version.', action: { label: 'Reload', onClick: () => window.location.reload() } } : null]);
  return page;
}


/** The consent page lists the account's active projects and can make one (no repository) for the app it connects. */
const oauthConsentProjects: OAuthConsentProjects = {
  list: async () => (await configurationResult(rpcClient.project.list({ lifecycle: 'active' }))).map(project => ({ id: project.id, name: project.name })),
  create: async (name) => {
    const { project } = await configurationResult(rpcClient.project.create({ name, baseBranch: null, repositoryUrl: null }));
    return { id: project.id, name: project.name };
  },
};

export function LiveApp() {
  if (window.location.pathname === '/service-access') return <DeviceGate><ServiceAccessApproval /></DeviceGate>;
  if (window.location.pathname === MCP_OAUTH_CONSENT_PAGE) return <DeviceGate><OAuthConsentPage requestId={new URLSearchParams(window.location.search).get('request') ?? ''} projects={oauthConsentProjects} /></DeviceGate>;
  const secureInput = SECURE_INPUT_PAGE.exec(window.location.pathname)?.[1];
  if (secureInput) return <DeviceGate><SecureInputPage id={secureInput} /></DeviceGate>;
  const scriptPrompt = SCRIPT_PROMPT_PAGE.exec(window.location.pathname)?.[1];
  if (scriptPrompt) return <DeviceGate><ScriptPromptPage id={scriptPrompt} /></DeviceGate>;
  const confirmation = CONFIRM_PAGE.exec(window.location.pathname)?.[1];
  if (confirmation) return <DeviceGate><ConfirmPage id={confirmation} /></DeviceGate>;
  const approval = scriptApprovalFromPath(window.location.pathname);
  if (approval) return <DeviceGate><ScriptApprovalPage scriptId={approval.scriptId} n={approval.n} /></DeviceGate>;
  return <DeviceGate><ResultRpcProvider client={rpcClient}><SynchronizationProvider><InferenceProvider><Toasts><AccountFrame><AccountProductRoute /></AccountFrame></Toasts></InferenceProvider></SynchronizationProvider></ResultRpcProvider></DeviceGate>;
}
