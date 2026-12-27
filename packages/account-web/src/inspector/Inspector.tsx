import type { ExecutionBlock } from '@gitspace/blocks';
import type { RuntimeSideAgentBlock } from '../runtime-shell-adapter.js';
import { scriptApprovalUrl } from '../routes.js';
import { Badge, Button, TabsSubtle, TabsSubtleItem, TabsSubtlePanel, Tooltip, ThinkingIndicator } from '@gitspace/ui';
import { browserCaptureFolder, type EvidenceReference, type InspectorOverview, type JournalEntryView, type RepositoryDiffView, type RepositoryFileView, type RepositoryMode, type RepositoryTreeEntry, type ReviewAnchor, type ReviewThreadView, type SessionUsageReport, type ServiceView } from '@gitspace/protocol';
import type { GitLfsHeldBack } from '@gitspace/protocol-workspace';
import { AlertCircle, Archive, ArrowLeft, Expand06, Globe01, Minimize02, Tool02, XClose } from '@untitledui/icons';
import { lazy, Suspense, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { CommentAnchor } from '@gitspace/protocol-runtime/comments';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { EmptyState, type AgentScopeView, type WorkspaceView } from '../GitSpaceShell.js';
import { useToasts, type Toast } from '../toasts.js';
import { OverviewView, type OverviewViewProps } from './OverviewView.js';
import { UsageView, type UsageStatus, type InspectorProviderUsageState } from './UsageView.js';
import { AgentSetupView, type InspectorAgentSetupState } from './AgentSetupView.js';
import type { ArtifactActionsHandlers } from './ArtifactActions.js';
import type { GuideShareHandlers } from './GuideShare.js';
import type { GuideDiffTarget, GuideRevisionHandlers } from '../guide/GuideRevisions.js';
import { useArtifactUploads } from './ArtifactUploads.js';
import { DriveSurface, type DriveFileView, type InspectorDrive } from './DriveSurface.js';
import { keepCutout, type ArtifactUploadClient } from './artifact-upload.js';
import { ResourceNavigation } from '../ResourceNavigation.js';
import { canonicalDriveResourceUrl, parseResourceUri } from '@gitspace/protocol/resource-uri';
import { PHONE_WIDTH } from '../board/beside.js';
import { PartBoundary } from '../on-demand.js';
import { repoUri } from '../resource-files.js';
import type { NumberedCallout } from '../viewer/callouts.js';
import type { LiveView, ViewRequest } from '../viewer/live-view.js';
import type { ViewFrame } from '../viewer/room.js';
import type { PageWidth } from '../viewer/ViewerFrame.js';
import type { RequestVersions } from '../viewer/WhatChanged.js';
import { IssuesView, openIssueCount, type IssuesViewProps } from './IssuesView.js';
import { type InspectorArtifactContent, type ArtifactReference, InspectorLayout, RuntimeAvailability, openWorkspaceFirst, ic, artifactId, Padded, Placeholder } from './inspector-shared.js';
import { GoalSurface, WorkflowDocument, RubricDocument } from './GoalSurface.js';
import type { GoalAutomations } from '../goal/useWorkspaceAutomations.js';
import type { SessionControlView } from '@gitspace/protocol-runtime/session-controls';
import { FilesSurface } from './FilesSurface.js';
import { OlderComments } from './OlderComments.js';
import { SubagentsSurface } from './SubagentsSurface.js';
import { ServicesSurface } from './ServicesSurface.js';
import { ChangeGuideSurface } from './ChangeGuideSurface.js';
import { AskForReviewLine } from '../AskForReview.js';
import { JournalSurface } from './JournalSurface.js';
import { HOME_LABEL, OpenFilesLayout, OpenFilesStrip, closeInStrip, homeOf, liveDocument, openInStrip, sharesStrip, stepInStrip, type DocumentHome, type InspectorOpenDocument, type OpenFiles } from './OpenFiles.js';
import { keepLastPage } from './mini-map.js';
import { entitySection } from '../comments/document-notes.js';
import { usePaneActive, usePaneRoot } from '../pane.js';

const RepositoryPane = lazy(async () => ({ default: (await import('./DocumentPane.js')).RepositoryPane }));
const DrivePane = lazy(async () => ({ default: (await import('./DocumentPane.js')).DrivePane }));
const ResourcePane = lazy(async () => ({ default: (await import('./DocumentPane.js')).ResourcePane }));

export type InspectorPermanentView = 'app' | 'overview' | 'environment' | 'browser' | 'goal' | 'agents' | 'subagents' | 'files' | 'artifacts' | 'data' | 'services' | 'mail' | 'issues' | 'usage' | 'guide' | 'journal';
export interface InspectorUsageState {
  sessionId: string | null;
  report: SessionUsageReport | null;
  status: UsageStatus;
  error?: string;
  providerUsage?: InspectorProviderUsageState;
  load(): void;
  refresh(): void;
}
export interface InspectorSectionError {
  message: string;
  retained: boolean;
  retry(): void;
}
export interface InspectorProps {
  overview: InspectorOverview;
  /** The agent scope the Inspector is open for: a workspace, or the project's base space. */
  scope?: AgentScopeView;
  workspaces: readonly WorkspaceView[];
  onSelectWorkspace(workspaceId: string): void;
  onSetRelations?: OverviewViewProps['onSetRelations'];
  /** The Environment tab; `openAgentSetup` switches to the Agent setup tab, `openBrowser` to the Browser tab. */
  environment?: (openAgentSetup: () => void, openBrowser: () => void) => ReactNode;
  /** The Browser tab: this workspace's browsers; `openEnvironment` switches to the Environment tab, where sites are approved. */
  browser?: (openEnvironment: () => void) => ReactNode;
  /** Browsers of this workspace with open tabs, shown on the Browser tab's label when there are any. */
  browserCount?: number;
  repositoryEntries: readonly RepositoryTreeEntry[];
  repositoryLoading?: boolean;
  onLoadRepositoryDirectory?: (path: string) => void;
  lfsHeldBack?: readonly GitLfsHeldBack[];
  repositoryMode: RepositoryMode;
  onRepositoryModeChange(mode: RepositoryMode): void;
  /** Beside a comparison with the base: that the base is old, and what mends it. */
  oldBase?: ReactNode;
  repositoryFile: RepositoryFileView | null;
  repositoryDiff: RepositoryDiffView | null;
  /** The file or change asked for last that could not be read, and why. */
  repositoryFailure?: { path: string | null; mode: RepositoryMode; why: string } | null;
  journalEntries: readonly JournalEntryView[];
  /** Comments from before comments went with messages, on whatever they were written. */
  threads: readonly ReviewThreadView[];
  services: readonly ServiceView[];
  runtimeServices?: ReactNode;
  /** Optional Workspace Mail surface and badge count. */
  mail?: ReactNode;
  /** The workspace's apps, in the first tab; absent while its drive has none. */
  app?: { readonly label: string; readonly view: ReactNode } | undefined;
  mailCount?: number;
  /** The values this workspace keeps; absent while it has none, and so is the tab. */
  data?: ReactNode;
  /** Optional synced commit/note transcript viewer shown inside the Journal tab (keeping the Inspector tab bar mounted). */
  journalTranscript?: ReactNode;
  onOpenJournalTranscript?(transcriptId: string): void;
  /** Forces the Inspector to focus Journal when triggered from outside (e.g. Main Chat commit breadcrumb). */
  journalFocusSerial?: number;
  /** The workspace's issue topics in Chatter and the actions on them. */
  issues?: IssuesViewProps;
  subagents: readonly (ExecutionBlock | RuntimeSideAgentBlock)[];
  onStopSubagent?(conversationId: string): Promise<void>;
  renderSubagentTranscript?(conversationId: string): ReactNode;
  usage: InspectorUsageState;
  agentSetup: InspectorAgentSetupState;
  onRequestArtifact(reference: Extract<EvidenceReference, { kind: 'artifact' }>, signal?: AbortSignal): Promise<InspectorArtifactContent>;
  artifactReferences?: readonly Extract<EvidenceReference, { kind: 'artifact' }>[];
  /** The drive's list is being read for the first time. */
  artifactsLoading?: boolean;
  resourceRequest?: ViewRequest;
  /** Draws a live view (a service, a browser tab, a capture) in the viewer; absent where none can be shown. */
  renderLive?(view: LiveView, frame: ViewFrame): ReactNode;
  /** Opens the Review Guide at the section of this guide entity (`section:<id>`, `exhibit:<section id>:<path>`), asked from outside the Inspector (a chat block, a comment); a new serial opens it again. */
  guideSection?: { entity: string; serial: number };
  /** Opens the file a comment is on, scrolled to its anchor, asked from outside the Inspector (a comment linked from the
   * chat); a new serial opens it again. */
  driveFocus?: { anchor: CommentAnchor; serial: number };
  /** Reads a resource a link named; `hash` asks for a drive file's earlier version (the one a ghost read). */
  onRequestResource?(uri: string, signal?: AbortSignal, hash?: string): Promise<InspectorArtifactContent>;
  /** Asks for the versions a drive file had before the one named, or before its current one. */
  onRequestVersions?: RequestVersions;
  artifactActions?: ArtifactActionsHandlers;
  /** Present when the viewer may upload files into the drive this space writes. */
  artifactUpload?: ArtifactUploadClient;
  /** The space's drives as the catalog lists them; the Drive tab shows nothing else. */
  drive?: InspectorDrive;
  reviewerId: string;
  loading?: boolean;
  error?: string | null;
  sectionErrors?: Partial<Record<InspectorPermanentView, InspectorSectionError>>;
  initialView?: InspectorPermanentView;
  /** False for cloud inspection without an open workspace on an online machine. */
  runtimeAvailable?: boolean;
  onClose?: () => void;
  onRequestRepositoryFile(path: string, mode: RepositoryMode): void;
  onRequestRepositoryDiff(path: string | null, mode: Exclude<RepositoryMode, 'current'>, baseRef?: string): void;
  /** One exhibit's diff in a Review Guide revision: between its recorded base and head commits, or since an earlier revision's head. */
  onLoadGuideDiff(path: string, target: GuideDiffTarget): Promise<RepositoryDiffView>;
  onMarkGuideSectionRead(sectionId: string, revision: number, headCommit: string): Promise<void>;
  onGenerateChangeGuide?(): Promise<void>;
  guideShares?: GuideShareHandlers;
  guideRevisions?: GuideRevisionHandlers;
  onSubmitHumanJudgment?(criterionId: string, verdict: 'pass' | 'fail', summary: string): Promise<void>;
  /** A person accepts or reopens a goal requirement; absent without a goal. */
  onSetRequirementAcceptance?(requirementId: string, accepted: boolean): Promise<void>;
  /** The conversation the Inspector is beside; the Goal tab shows and approves its plan only. */
  conversationId?: string;
  /** The conversation's session controls; the Goal tab shows their plan and where the todo list is. */
  controls?: SessionControlView;
  /** The project's automations and this workspace's exceptions, for the Goal tab. */
  goalAutomations?: GoalAutomations;
  onStartService?(serviceName: string): Promise<void>;
  onStopService?(serviceName: string): Promise<void>;
  onOpenServiceTerminal?(terminalName: string): void;
  /** The approved-script versions this workspace's agents submitted that still wait for approval. */
  waitingScripts?: readonly { scriptId: string; n: number; name: string }[];
}

const runtimeViews: Partial<Record<InspectorPermanentView, true>> = { overview: true, browser: true, agents: true, subagents: true, files: true, services: true, usage: true };

export const permanentTabs: ReadonlyArray<{ id: InspectorPermanentView; label: string }> = [
  { id: 'goal', label: 'Goal' },
  { id: 'guide', label: 'Review Guide' },
  { id: 'overview', label: 'Relations' },
  { id: 'files', label: 'Files' },
  { id: 'artifacts', label: 'Drive' },
  { id: 'data', label: 'Data' },
  { id: 'browser', label: 'Browser' },
  { id: 'services', label: 'Services' },
  { id: 'mail', label: 'Mail' },
  { id: 'environment', label: 'Environment' },
  { id: 'agents', label: 'Agent setup' },
  { id: 'subagents', label: 'Subagents' },
  { id: 'usage', label: 'Usage' },
  { id: 'issues', label: 'Issues' },
  { id: 'journal', label: 'Journal' },
];
/** Files and Drive stay mounted once opened, hidden while another tab shows or a file replaces their browser: the
 * tree's open folders, the drive's folder, filter and sort, and both scroll positions survive opening a file. */
const keptMounted: Partial<Record<InspectorPermanentView, true>> = { app: true, files: true, artifacts: true };
/** The tabs whose documents open in them. */
const DOCUMENT_TABS: Partial<Record<InspectorPermanentView, DocumentHome>> = { files: 'files', artifacts: 'artifacts', services: 'services', browser: 'browser' };
type ProductKind = 'workflow' | 'rubric';

function fileName(path: string): string { return path.split('/').at(-1) ?? path; }
const repositoryDocument = (path: string): InspectorOpenDocument => ({ id: `file:${path}`, kind: 'file', label: fileName(path), target: path });
/** A drive file as the drive lists it now, whatever version that becomes. */
const driveDocument = (reference: ArtifactReference): InspectorOpenDocument => ({ id: `artifact-current:${reference.url}`, kind: 'artifact', label: reference.label, target: `current:${reference.url}` });
/** The version of a drive file a piece of evidence names. */
const evidenceDocument = (reference: ArtifactReference): InspectorOpenDocument => ({ id: `artifact:${artifactId(reference)}`, kind: 'artifact', label: reference.label, target: artifactId(reference) });
function collectEvidence(overview: InspectorOverview, entries: readonly JournalEntryView[]): EvidenceReference[] {
  const evidence: EvidenceReference[] = [];
  for (const requirement of overview.goal?.requirements ?? []) evidence.push(...requirement.evidence);
  for (const criterion of overview.rubric?.criteria ?? []) evidence.push(...criterion.evidence, ...criterion.judgments.flatMap((judgment) => judgment.evidence));
  for (const entry of entries) evidence.push(...entry.evidence);
  const seen = new Set<string>();
  return evidence.filter((reference) => {
    const id = reference.kind === 'artifact' ? artifactId(reference) : JSON.stringify(reference);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** The scripts waiting for approval, as one line above the tabs. Review shows the first one's approval card: the one
 * under its submit call when the conversation has it on screen, else its approval page. */
function WaitingScripts({ scripts }: { scripts: NonNullable<InspectorProps['waitingScripts']> }) {
  const root = usePaneRoot();
  const [first] = scripts;
  if (!first) return null;
  const review = (): void => {
    const card = root().querySelector(`[data-script-card="${CSS.escape(first.scriptId)}"][data-script-version="${first.n}"]`);
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    else window.location.assign(scriptApprovalUrl(first.scriptId, first.n));
  };
  return <div role="status" data-waiting-scripts={scripts.length} className="mx-2 mt-2 flex shrink-0 items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-caption text-foreground">
    <Badge variant="dot" size="compact" color="amber">{scripts.length === 1 ? '1 script' : `${scripts.length} scripts`} waiting for approval</Badge>
    <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{scripts.map((script) => `${script.name} v${script.n}`).join(', ')}</span>
    <Button variant="ghost" size="compact" type="button" onClick={review}>Review</Button>
  </div>;
}
export function Inspector(props: InspectorProps) {
  const runtimeAvailable = props.runtimeAvailable ?? true;
  const layout = useContext(InspectorLayout);
  const full = layout?.full ?? false;
  const onFull = layout?.onFull;
  const room = layout?.room ?? null;
  const whole = room?.whole ?? false;
  const tabs = useId();
  const alone = layout?.alone;
  const [view, setView] = useState<InspectorPermanentView>(alone ?? props.initialView ?? 'goal');
  const [agentSetupDirty, setAgentSetupDirty] = useState(false);
  useEffect(() => { if (props.initialView && !alone) setView(props.initialView); }, [props.initialView, alone]);
  useEffect(() => { if (props.journalFocusSerial) setView('journal'); }, [props.journalFocusSerial]);
  // A workspace with an app opens on it, once its drive is read, unless somebody asked for another tab.
  const chose = useRef(false), hasApp = props.app !== undefined;
  useEffect(() => { chose.current = false; }, [props.overview.spaceId]);
  useEffect(() => setView((shown) => hasApp ? shown === 'goal' && !props.initialView && !chose.current ? 'app' : shown : shown === 'app' ? 'goal' : shown), [hasApp, props.overview.spaceId]);
  useEffect(() => keepLastPage(props.overview.spaceId, view), [props.overview.spaceId, view]);
  const [opened, setOpened] = useState<ReadonlySet<InspectorPermanentView>>(() => new Set());
  useEffect(() => { if (keptMounted[view]) setOpened((current) => current.has(view) ? current : new Set([...current, view])); }, [view]);
  const [openFiles, setOpenFiles] = useState<OpenFiles>({ items: [], active: null, viewing: false, run: [] });
  const [product, setProduct] = useState<ProductKind | null>(null);
  const [guideFocus, setGuideFocus] = useState<{ id: string; serial: number } | null>(null);
  const [fileModes, setFileModes] = useState<Record<string, RepositoryMode>>({});
  const [sourceById, setSourceById] = useState<Record<string, boolean>>({});
  const [pageWidth, setPageWidth] = useState<PageWidth>(() => window.innerWidth < PHONE_WIDTH ? 'phone' : 'computer');
  const [changedOnly, setChangedOnly] = useState(false);
  /** The list of comments from before comments went with messages, and the one some evidence names. */
  const [older, setOlder] = useState<{ open: boolean; named: string | null }>({ open: false, named: null });
  const [artifactContent, setArtifactContent] = useState<Record<string, InspectorArtifactContent>>({});
  const [artifactLoad, setArtifactLoad] = useState<Record<string, 'loading' | 'loaded' | 'error'>>({});
  const [artifactErrors, setArtifactErrors] = useState<Record<string, string>>({});
  const artifactCache = useRef(new Map<string, InspectorArtifactContent>());
  const artifactRequests = useRef(new Map<string, AbortController>());
  const tabStrip = useRef<HTMLDivElement>(null);
  const uploads = useArtifactUploads(props.artifactUpload);
  const { artifactUpload } = props;
  const saveCutout = artifactUpload ? (picture: Blob) => keepCutout(artifactUpload, picture) : null;
  // Leaving a space cancels its reads and forgets what they loaded. This runs as the old space's cleanup, before the
  // views of the next space start their reads in the same commit, so it never forgets a read they just started.
  useEffect(() => () => {
    for (const controller of artifactRequests.current.values()) controller.abort();
    artifactRequests.current.clear();
    for (const content of artifactCache.current.values()) content.dispose?.();
    artifactCache.current.clear();
    setArtifactContent({});
    setArtifactLoad({});
    setArtifactErrors({});
  }, [props.overview.spaceId]);
  // Escape returns from full width, unless a dialog, menu or list that handles Escape itself has focus.
  const active = usePaneActive();
  useEffect(() => {
    if (!full || !onFull || !active) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      onFull(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full, onFull, active]);
  // The tab strip scrolls; keep the selected tab in view when a link elsewhere selects it.
  useEffect(() => { tabStrip.current?.querySelector('[role="tab"][aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [view]);
  const evidence = useMemo(() => collectEvidence(props.overview, props.journalEntries), [props.journalEntries, props.overview]);
  const artifacts = useMemo(() => {
    const listed = props.artifactReferences ?? evidence.filter((reference): reference is ArtifactReference => reference.kind === 'artifact');
    // Committed uploads show immediately; the catalog lists them once background publication finishes.
    return [...listed, ...uploads.uploaded.filter((upload) => !listed.some((reference) => reference.url === upload.url))];
  }, [evidence, props.artifactReferences, uploads.uploaded]);
  // Committed uploads show at once with their size and time; the catalog lists them once publication finishes.
  const driveFiles = useMemo<readonly DriveFileView[]>(() => {
    if (!props.drive) return [];
    const listed = props.drive.files;
    const own = props.drive.own;
    return [...listed, ...uploads.uploaded.filter((upload) => !listed.some((file) => file.url === upload.url)).map((upload) => ({
      url: upload.url, path: upload.label, hash: upload.hash, size: upload.size, mediaType: upload.mediaType, scope: own, workspaceId: null, writtenAt: upload.writtenAt,
    }))];
  }, [props.drive, uploads.uploaded]);
  const activeDocument = openFiles.items.find((document) => document.id === openFiles.active) ?? null;
  const activeMode = activeDocument ? fileModes[activeDocument.id] ?? 'current' : 'current';
  const displayedFile = activeDocument?.kind === 'file' && activeMode === 'current' && props.repositoryFile?.path === activeDocument.target && props.repositoryFile.mode === activeMode ? props.repositoryFile : null;
  const displayedDiff = activeDocument?.kind === 'file' && activeMode !== 'current' && props.repositoryDiff?.path === activeDocument.target && props.repositoryDiff.mode === activeMode ? props.repositoryDiff : null;
  const activeArtifact = activeDocument?.kind === 'artifact'
    ? activeDocument.target.startsWith('current:')
      ? artifacts.find((reference) => reference.url === activeDocument.target.slice(8)) ?? null
      : [...artifacts, ...evidence.filter((reference): reference is ArtifactReference => reference.kind === 'artifact')].find((reference) => artifactId(reference) === activeDocument.target) ?? null
    : null;
  // An earlier version of the drive file shown, by hash: what a comment on it was written on.
  const onRequestArtifact = props.onRequestArtifact;
  const readVersion = useCallback(async (hash: string): Promise<string | null> => {
    if (!activeArtifact) return null;
    const content = await onRequestArtifact({ ...activeArtifact, hash });
    content.dispose?.();
    return content.source;
  }, [activeArtifact, onRequestArtifact]);
  // Read recorded usage when requested, not on every Inspector mount.
  useEffect(() => { if (runtimeAvailable && view === 'usage') props.usage.load(); }, [view, runtimeAvailable]);
  useEffect(() => { if (runtimeAvailable && view === 'agents') props.agentSetup.load(); }, [view, runtimeAvailable, props.agentSetup.sessionId]);
  /** A read cancelled before it settled forgets its 'loading' state (unless a newer read of the same file runs), so
   * the next view that shows the file requests it again. */
  const forgetCancelled = (key: string, controller: AbortController): void => {
    const running = artifactRequests.current.get(key);
    if (running && running !== controller) return;
    setArtifactLoad((current) => {
      if (current[key] !== 'loading') return current;
      const { [key]: cancelled, ...rest } = current;
      return rest;
    });
  };
  const loadArtifact = async (reference: ArtifactReference): Promise<void> => {
    const key = artifactId(reference);
    if (artifactRequests.current.has(key) || artifactCache.current.has(key)) return;
    const controller = new AbortController();
    artifactRequests.current.set(key, controller);
    setArtifactLoad((current) => ({ ...current, [key]: 'loading' }));
    try {
      const content = await props.onRequestArtifact(reference, controller.signal);
      if (controller.signal.aborted) { content.dispose?.(); forgetCancelled(key, controller); return; }
      artifactCache.current.get(key)?.dispose?.();
      artifactCache.current.set(key, content);
      setArtifactContent((current) => ({ ...current, [key]: content }));
      setArtifactLoad((current) => ({ ...current, [key]: 'loaded' }));
    } catch (error) {
      if (controller.signal.aborted) { forgetCancelled(key, controller); return; }
      setArtifactErrors((current) => ({ ...current, [key]: rpcErrorMessage(error, 'inspector.artifacts.read') }));
      setArtifactLoad((current) => ({ ...current, [key]: 'error' }));
    } finally {
      if (artifactRequests.current.get(key) === controller) artifactRequests.current.delete(key);
    }
  };
  useEffect(() => { if (activeArtifact) void loadArtifact(activeArtifact); }, [props.overview.spaceId, activeArtifact ? artifactId(activeArtifact) : null]);
  const selectSurface = (next: InspectorPermanentView): void => { chose.current = true; setView(next); setGuideFocus(null); };
  /** Reads the repository file a document shows, as it is now or what changed. */
  const requestFile = (path: string, mode: RepositoryMode): void => { if (mode === 'current') props.onRequestRepositoryFile(path, mode); else props.onRequestRepositoryDiff(path, mode); };
  /** The document shown was asked for to be commented on: a new number each time. */
  const [commenting, setCommenting] = useState<number | null>(null);
  const asked = useRef(0);
  /** What the agent points at in open pictures, by document, on the version it was said of. */
  const [explained, setExplained] = useState<Readonly<Record<string, { hash: string; callouts: readonly NumberedCallout[] } | undefined>>>({});
  /** Opens a document into its tab; Files and Drive show each other's. `run`: what it was opened among. */
  const openDocument = (document: InspectorOpenDocument, run?: readonly InspectorOpenDocument[]): void => {
    setOpenFiles((current) => openInStrip(current, document, run));
    setView((current) => { const tab = DOCUMENT_TABS[current]; return tab && sharesStrip(document, tab) ? current : homeOf(document); });
    setCommenting(null);
  };
  /** Shows another of the open documents. Only the last repository file read is held, so one shown again is read again. */
  const moveTo = (next: OpenFiles): void => {
    const shown = next.active === openFiles.active ? null : next.items.find((document) => document.id === next.active);
    setOpenFiles(next);
    setCommenting(null);
    if (shown?.kind === 'file') requestFile(shown.target, fileModes[shown.id] ?? 'current');
  };
  const showDocument = (id: string): void => moveTo({ ...openFiles, active: id, viewing: true, run: openFiles.run.some((document) => document.id === id) ? openFiles.run : [] });
  const closeDocument = (id: string): void => moveTo(closeInStrip(openFiles, id));
  const openProduct = (kind: ProductKind): void => { if (kind === 'workflow' ? props.overview.workflow : props.overview.rubric) setProduct(kind); };
  const parentOpenResource = useContext(ResourceNavigation);
  const openExplained = (document: InspectorOpenDocument, { hash, callouts }: { hash?: string; callouts?: readonly NumberedCallout[] }): void => {
    setExplained((current) => ({ ...current, [document.id]: hash !== undefined && callouts ? { hash, callouts } : undefined }));
    openDocument(document);
  };
  const openResource = (request: ViewRequest): void => {
    if ('view' in request) { openDocument(liveDocument(request.view), request.run?.map(liveDocument)); return; }
    const { uri, diff, hash } = request;
    const parsed = parseResourceUri(uri);
    if (parsed?.kind === 'workspace') {
      if (parentOpenResource) parentOpenResource({ uri });
      else if (parsed.workspaceId !== 'project' && (!parsed.projectId || parsed.projectId === props.overview.projectId)) props.onSelectWorkspace(parsed.workspaceId);
      return;
    }
    const resource = diff ? parsed : null;
    // A file the drive lists opens as it does from the drive, unless another version of it is asked for.
    const listed = parsed?.kind === 'drive' && !parsed.suffix ? artifacts.find((candidate) => candidate.url === canonicalDriveResourceUrl(parsed, props.drive?.own ?? 'workspace')) : undefined;
    // A ChangeSet file opens its diff against the base in Files, where the workspace's runtime serves it.
    if (resource?.kind === 'repo' && runtimeAvailable) openFile(resource.path, 'base');
    else if (listed && (hash === undefined || hash === listed.hash)) { openExplained(driveDocument(listed), request); void loadArtifact(listed); }
    else if (hash !== undefined) openExplained({ id: `resource:${uri}@${hash}`, kind: 'resource', label: `${fileName(uri)} · ${hash.replace(/^sha256:/u, '').slice(0, 7)}`, target: uri, hash }, request);
    else openDocument({ id: `resource:${uri}`, kind: 'resource', label: parsed?.kind === 'repo' && parsed.commit !== null ? `${fileName(parsed.path)} · ${parsed.commit.slice(0, 7)}` : fileName(uri), target: uri });
    if (request.comment) setCommenting((asked.current += 1));
  };
  // A drive file asked for as the Inspector opens waits for the drive's list, which says whether it is the current version.
  const { resourceRequest } = props;
  const requested = useRef<ViewRequest | null>(null);
  const listing = props.artifactsLoading === true && resourceRequest !== undefined && 'uri' in resourceRequest && parseResourceUri(resourceRequest.uri)?.kind === 'drive';
  useEffect(() => {
    if (!resourceRequest || listing || requested.current === resourceRequest) return;
    requested.current = resourceRequest;
    openResource(resourceRequest);
  }, [resourceRequest, listing]);
  const openFile = (path: string, mode: RepositoryMode, among: readonly string[] = [path]): void => {
    const run = among.map(repositoryDocument);
    setFileModes((current) => ({ ...current, ...Object.fromEntries(run.map(({ id }) => [id, mode])) }));
    openDocument(repositoryDocument(path), run);
    requestFile(path, mode);
  };
  /** `among`: the list the evidence is in, which next and previous go through. */
  const openEvidence = (reference: EvidenceReference, among: readonly EvidenceReference[] = [reference]): void => {
    const run = among.flatMap((entry): InspectorOpenDocument[] => entry.kind === 'artifact' ? [evidenceDocument(entry)] : entry.kind === 'git' && runtimeAvailable ? [repositoryDocument(entry.path)] : []);
    if (reference.kind === 'artifact') {
      openDocument(evidenceDocument(reference), run);
      void loadArtifact(reference);
    } else if (reference.kind === 'git') {
      if (!runtimeAvailable) return;
      openDocument(repositoryDocument(reference.path), run);
      setFileModes((current) => ({ ...current, [repositoryDocument(reference.path).id]: 'current' }));
      requestFile(reference.path, 'current');
    } else if (reference.kind === 'review-thread') {
      setView('files');
      setOpenFiles((current) => ({ ...current, viewing: false }));
      setOlder({ open: true, named: reference.threadId });
    }
  };
  /** Shows what a comment from before comments was on. */
  const openOlder = (anchor: ReviewAnchor): void => {
    if (anchor.kind === 'plan-step') selectSurface('goal');
    else if (anchor.kind === 'artifact') openResource({ uri: anchor.url, hash: anchor.hash });
    else if (anchor.kind !== 'workspace') openFile(anchor.path, anchor.kind === 'hunk' || (anchor.kind === 'line' && anchor.side === 'base') ? 'base' : 'current');
  };
  const openGuideSection = (sectionId: string): void => {
    setView('guide');
    setGuideFocus((current) => ({ id: sectionId, serial: (current?.serial ?? 0) + 1 }));
  };
  // The section of the entity asked for, found among the latest guide's sections (a section id may itself contain `:`).
  useEffect(() => {
    if (!props.guideSection) return;
    const section = entitySection(props.guideSection.entity, props.overview.changeGuide?.sections ?? []);
    if (section) openGuideSection(section.id);
    else setView('guide');
  }, [props.guideSection?.serial]);
  // The file a comment is on. One of the drive opens as the drive lists it now (once listed), the Drive tab when it lists
  // it no longer; one of a repository as it is now, or its changes for a line before them, else as the comment saw it.
  const fileFocused = useRef(0);
  useEffect(() => {
    const focus = props.driveFocus;
    if (!focus || fileFocused.current === focus.serial) return;
    const { document, target } = focus.anchor;
    if (document.kind === 'repo') {
      fileFocused.current = focus.serial;
      const asSeen = { uri: repoUri(document.path, document.commit) };
      if (!runtimeAvailable || !props.onRequestResource) { openResource(asSeen); return; }
      if (target.kind === 'lines' && target.side === 'base') { openFile(document.path, 'base'); return; }
      void props.onRequestResource(repoUri(document.path)).then((content) => { content.dispose?.(); openFile(document.path, 'current'); }, () => openResource(asSeen));
      return;
    }
    if (document.kind !== 'drive') return;
    const reference = artifacts.find((candidate) => candidate.url === document.path);
    if (!reference && artifacts.length === 0) return;
    fileFocused.current = focus.serial;
    if (!reference) { setView('artifacts'); return; }
    openDocument(driveDocument(reference));
    void loadArtifact(reference);
  }, [props.driveFocus?.serial, artifacts]);
  const chooseMode = (mode: RepositoryMode): void => { if (activeDocument?.kind !== 'file') return; setFileModes((current) => ({ ...current, [activeDocument.id]: mode })); requestFile(activeDocument.target, mode); };
  const appTab = props.app?.label;
  const visibleTabs = useMemo(() => [
    ...(appTab === undefined ? [] : [{ id: 'app' as const, label: appTab }]),
    ...permanentTabs.filter((tab) => (tab.id !== 'mail' || props.mail !== undefined) && (tab.id !== 'data' || props.data !== undefined)),
  ], [appTab, props.mail, props.data]);
  const counts: Partial<Record<InspectorPermanentView, number>> = { browser: props.browserCount || undefined, subagents: props.subagents.length, files: props.repositoryEntries.filter((entry) => entry.kind === 'file' && entry.status !== 'clean').length, artifacts: artifacts.length, services: props.runtimeServices === undefined ? props.services.length : undefined, mail: props.mailCount || undefined, issues: props.issues ? openIssueCount(props.issues.issues) : undefined };
  for (const tab of permanentTabs) if (props.sectionErrors?.[tab.id] && !props.sectionErrors[tab.id]!.retained) delete counts[tab.id];
  useToasts(props.loading || props.error ? [] : permanentTabs.map((tab): Toast | null => {
    const failure = props.sectionErrors?.[tab.id];
    if (tab.id === 'agents' || !failure?.retained) return null;
    return { key: `inspector-refresh:${tab.id}:${failure.message}`, tone: 'warning', persistent: true, message: `${tab.label} refresh failed; showing the last accepted state. ${failure.message}`, action: { label: `Retry ${tab.label}`, onClick: failure.retry } };
  }));
  const runAt = openFiles.run.findIndex((document) => document.id === openFiles.active);
  const frame = {
    projectId: props.overview.projectId,
    spaceId: props.overview.spaceId,
    run: runAt < 0 ? null : { at: runAt, of: openFiles.run.length, onStep: (by: 1 | -1) => moveTo(stepInStrip(openFiles, by)) },
    room,
    width: pageWidth,
    onWidth: setPageWidth,
    source: activeDocument ? sourceById[activeDocument.id] : undefined,
    onSource: (source: boolean) => { if (activeDocument) setSourceById((current) => ({ ...current, [activeDocument.id]: source })); },
  };
  const shownDocument = (document: InspectorOpenDocument): ReactNode => {
    switch (document.kind) {
      case 'live': return props.renderLive?.(document.view, frame) ?? null;
      case 'file': return <RepositoryPane key={document.id} frame={frame} path={document.target} mode={activeMode} onMode={chooseMode} file={displayedFile} diff={displayedDiff} threads={props.threads}
        failed={props.repositoryFailure?.path === document.target && props.repositoryFailure.mode === activeMode ? { why: props.repositoryFailure.why, again: () => requestFile(document.target, activeMode) } : null}
        marking={{
          commenting, focus: props.driveFocus?.anchor.document.kind === 'repo' && props.driveFocus.anchor.document.path === document.target ? props.driveFocus : null,
          onShowVersion: props.onRequestResource ? (commit) => openResource({ uri: repoUri(document.target, commit) }) : null,
        }}
        onRequest={props.onRequestResource} />;
      case 'artifact': return <DrivePane
        key={document.id}
        frame={frame}
        label={document.label}
        reference={activeArtifact}
        content={activeArtifact ? artifactContent[artifactId(activeArtifact)] ?? null : null}
        status={activeArtifact ? artifactLoad[artifactId(activeArtifact)] : undefined}
        error={activeArtifact ? artifactErrors[artifactId(activeArtifact)] : undefined}
        onRequest={(reference) => void loadArtifact(reference)}
        comments={{ readVersion, focus: props.driveFocus?.anchor.document.kind === 'drive' && props.driveFocus.anchor.document.path === activeArtifact?.url ? props.driveFocus : null }}
        marking={{
          saveCutout, commenting, callouts: explained[document.id]?.hash === activeArtifact?.hash ? explained[document.id]?.callouts : undefined,
          onShowVersion: activeArtifact && props.onRequestResource ? (hash) => openResource({ uri: activeArtifact.url, hash }) : null,
        }}
        versions={{ onRequest: props.onRequestResource, onVersions: props.onRequestVersions }}
        actions={props.artifactActions ?? null}
      />;
      case 'resource': {
        const resource = parseResourceUri(document.target);
        // The drive's current version of the file, so the document reads it again once the path gets new bytes.
        const version = resource?.kind === 'drive' ? driveFiles.find((file) => file.scope === (resource.mount ?? props.drive?.own) && file.path === resource.path)?.hash ?? null : null;
        return <ResourcePane key={`${props.overview.spaceId}:${document.id}`} frame={frame} uri={document.target} version={version} {...document.hash === undefined ? {} : { hash: document.hash }} marking={{ saveCutout, commenting, callouts: explained[document.id]?.callouts }} onRequest={props.onRequestResource} onVersions={props.onRequestVersions} />;
      }
    }
  };
  const documentPane = activeDocument ? <PartBoundary what="This file"><Suspense fallback={<span className="m-auto p-6"><ThinkingIndicator aria-label={`Loading ${activeDocument.label}…`} /></span>}>{shownDocument(activeDocument)}</Suspense></PartBoundary> : null;
  const viewTab = DOCUMENT_TABS[view];
  /** The document shown now: the active one, in a tab it belongs to. */
  const showing = viewTab !== undefined && activeDocument !== null && sharesStrip(activeDocument, viewTab) && (openFiles.viewing || (full && (viewTab === 'files' || viewTab === 'artifacts')));
  // The whole window is a document's: without one there is nothing to fill it.
  useEffect(() => { if (whole && room && !room.alone && !showing) room.onWhole(false); }, [whole, showing]);
  /** A tab with its documents: its own page beside or under the strip of what is open in it. */
  const fileWorkbench = (id: DocumentHome, browser: ReactNode): ReactNode => {
    const items = openFiles.items.filter((document) => sharesStrip(document, id));
    const own = activeDocument !== null && sharesStrip(activeDocument, id);
    return <OpenFilesLayout
      beside={full && (id === 'files' || id === 'artifacts')}
      whole={whole}
      viewing={openFiles.viewing && own}
      home={HOME_LABEL[id]}
      strip={items.length ? <OpenFilesStrip items={items} active={openFiles.active} onShow={showDocument} onClose={closeDocument} /> : null}
      browser={browser}
      document={view === id && own ? documentPane : null}
      onBack={() => setOpenFiles((current) => ({ ...current, viewing: false }))}
    />;
  };
  const goalSurface = (): ReactNode => {
    let record: { title: string; body: ReactNode } | null = null;
    if (product === 'workflow' && props.overview.workflow) record = { title: props.overview.workflow.title, body: <WorkflowDocument workflow={props.overview.workflow} /> };
    else if (product === 'rubric' && props.overview.rubric) record = { title: props.overview.rubric.title, body: <RubricDocument rubric={props.overview.rubric} onOpenEvidence={openEvidence} onSubmit={props.onSubmitHumanJudgment} /> };
    if (!product || !record) return <GoalSurface
      overview={props.overview}
      scope={props.scope}
      conversationId={props.conversationId}
      controls={props.controls}
      journalEntries={props.journalEntries}
      viewerId={props.reviewerId}
      automations={props.goalAutomations}
      onSetAcceptance={props.onSetRequirementAcceptance}
      onOpenEvidence={openEvidence}
      onOpenGuideSection={openGuideSection}
      onOpenJournal={() => selectSurface('journal')}
      onOpenProduct={openProduct}
    />;
    return <div className="flex min-h-0 flex-1 flex-col">
      <Button variant="ghost" size="compact" className="mx-2 mt-2 self-start" onClick={() => setProduct(null)}><ArrowLeft width={14} height={14} strokeWidth={1.5} />Goal</Button>
      <header className="flex min-w-0 flex-col px-4 pb-2 pt-1"><strong className="truncate text-body font-medium text-foreground">{record.title}</strong><span className="text-caption text-muted-foreground">{product} authority record</span></header>
      <div className="flex min-h-0 flex-1 flex-col border-t border-border">{record.body}</div>
    </div>;
  };
  const renderSurface = (id: InspectorPermanentView): ReactNode => {
    if (!runtimeAvailable && runtimeViews[id] && id !== 'files') return <Padded><EmptyState title="Live workspace unavailable" description={openWorkspaceFirst} /></Padded>;
    const failure = props.sectionErrors?.[id];
    if (failure && !failure.retained && !(id === 'files' && props.repositoryMode === 'working' && props.lfsHeldBack?.length)) {
      const label = permanentTabs.find((tab) => tab.id === id)!.label;
      const alert = <Padded><div role="alert"><EmptyState icon={ic(AlertCircle, 22)} title={`${label} could not load`} description={failure.message} action={<Button variant="ghost" type="button" onClick={failure.retry}>Retry {label}</Button>} /></div></Padded>;
      return id === 'files' || id === 'artifacts' ? fileWorkbench(id, alert) : alert;
    }
    switch (id) {
      case 'overview': return props.scope ? <OverviewView scope={props.scope} workspaces={props.workspaces} onSelectWorkspace={props.onSelectWorkspace} onSetRelations={props.onSetRelations} /> : null;
      case 'environment': return props.environment?.(() => selectSurface('agents'), () => selectSurface('browser')) ?? <Padded><EmptyState icon={ic(Tool02, 22)} title="Workspace setup unavailable" description="This machine does not expose the workspace environment contract." /></Padded>;
      case 'browser': return fileWorkbench('browser', props.browser?.(() => selectSurface('environment')) ?? <Padded><EmptyState icon={ic(Globe01, 22)} title="Browsers unavailable" description="This view has no workspace browsers to show." /></Padded>);
      case 'goal': return goalSurface();
      case 'agents': return null;
      case 'subagents': return <SubagentsSurface subagents={props.subagents} onStop={props.onStopSubagent} renderTranscript={props.renderSubagentTranscript} />;
      case 'files': return fileWorkbench('files', <FilesSurface entries={props.repositoryEntries.filter((entry) => entry.mode === props.repositoryMode)} heldBack={props.repositoryMode === 'working' ? props.lfsHeldBack ?? [] : []} mode={props.repositoryMode} onModeChange={props.onRepositoryModeChange} changedOnly={changedOnly} setChangedOnly={setChangedOnly} onOpen={(entry, among) => openFile(entry.path, props.repositoryMode, among)} onOpenHeldBack={path => openFile(path, 'working')} loading={props.repositoryLoading} onLoadDirectory={props.onLoadRepositoryDirectory}
        oldBase={props.oldBase}
        older={<OlderComments threads={props.threads} {...older} onOpenList={(open) => setOlder((current) => ({ ...current, open }))} onOpen={openOlder} />} />);
      case 'artifacts': return fileWorkbench('artifacts', props.drive ? <DriveSurface
        drive={{ ...props.drive, files: driveFiles }}
        references={artifacts}
        uploads={props.artifactUpload ? uploads : null}
        uploadDisabledReason={runtimeAvailable ? null : openWorkspaceFirst}
        {...(props.artifactActions ? { actions: props.artifactActions } : {})}
        previewUrl={(reference) => artifactContent[artifactId(reference)]?.previewUrl ?? null}
        onRequestPreview={(reference) => void loadArtifact(reference)}
        onOpen={(reference, among) => {
          openDocument(driveDocument(reference), among.map(driveDocument));
          void loadArtifact(reference);
        }}
        onDownload={async (reference) => {
          await loadArtifact(reference);
          const content = artifactCache.current.get(artifactId(reference));
          if (!content) throw new Error(`${reference.label} could not be read`);
          const link = window.document.createElement('a');
          link.href = content.downloadUrl ?? content.previewUrl;
          link.download = reference.label.split('/').at(-1) ?? reference.label;
          link.click();
        }}
      /> : <Padded><EmptyState icon={ic(Archive, 22)} title="Drive unavailable" description="This view has no drive to show." /></Padded>);
      case 'services': return fileWorkbench('services', props.runtimeServices ?? <ServicesSurface services={props.services} onOpenTerminal={(name) => props.onOpenServiceTerminal?.(name)} onStart={props.onStartService} onStop={props.onStopService} />);
      case 'mail': return props.mail ?? null;
      case 'app': return props.app?.view ?? null;
      case 'data': return props.data ?? <Placeholder>No values are left.</Placeholder>;
      case 'issues': return props.issues ? <IssuesView {...props.issues} /> : <Padded><EmptyState icon={ic(AlertCircle, 22)} title="Issues unavailable" description="This view has no workspace issues to show." /></Padded>;
      case 'usage': return <UsageView sessionId={props.usage.sessionId} report={props.usage.report} status={props.usage.status} error={props.usage.error} onLoad={props.usage.load} onRefresh={props.usage.refresh} providerUsage={props.usage.providerUsage} />;
      case 'guide': return <>{props.scope?.kind === 'workspace' && !props.scope.closedAt && !alone ? <AskForReviewLine projectId={props.scope.projectId} workspaceId={props.scope.id} phase={props.scope.phase} /> : null}<ChangeGuideSurface
        guide={props.overview.changeGuide}
        reviewerId={props.reviewerId}
        review={{
          onOpenFile: (path) => openFile(path, 'current'),
          readFile: async (path, commit) => {
            const read = await props.onRequestResource?.(repoUri(path, commit));
            read?.dispose?.();
            return read?.source ?? null;
          },
        }}
        goal={props.overview.goal}
        onSetAcceptance={props.onSetRequirementAcceptance}
        onOpenEvidence={openEvidence}
        captures={{
          content: (reference) => artifactContent[artifactId(reference)] ?? null,
          status: (reference) => artifactLoad[artifactId(reference)],
          error: (reference) => artifactErrors[artifactId(reference)],
          load: (reference) => void loadArtifact(reference),
          size: (reference) => driveFiles.find((file) => file.url === reference.url)?.size ?? null,
          browserCapture: (reference) => {
            const folder = browserCaptureFolder(reference.url);
            const named = (name: string): ArtifactReference | null => artifacts.find((candidate) => candidate.url === `${folder}/${name}`) ?? null;
            return { poster: named('thumbnail.jpg') ?? named('image.jpg'), recording: named('video.webm') ?? named('image.jpg') };
          },
        }}
        scope={props.scope}
        workspaces={props.workspaces}
        onSetRelations={props.onSetRelations}
        onLoadDiff={props.onLoadGuideDiff}
        onMarkRead={props.onMarkGuideSectionRead}
        onGenerate={runtimeAvailable ? props.onGenerateChangeGuide : undefined}
        shares={props.guideShares}
        revisions={props.guideRevisions}
        focusSection={guideFocus}
      /></>;
      default: return props.journalTranscript
        ? <div className="flex min-h-0 flex-1 flex-col">{props.journalTranscript}</div>
        : <div className={full ? 'mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col' : 'flex min-h-0 flex-1 flex-col'}><JournalSurface entries={props.journalEntries} guide={props.overview.changeGuide} artifactContent={artifactContent} artifactLoad={artifactLoad} artifactErrors={artifactErrors} onLoadArtifact={loadArtifact} onOpenEvidence={openEvidence} onOpenSection={openGuideSection} onOpenTranscript={props.onOpenJournalTranscript} /></div>;
    }
  };
  const tabIndex = visibleTabs.findIndex((tab) => tab.id === view);
  const visibleAgentSetupTabIndex = visibleTabs.findIndex((tab) => tab.id === 'agents');
  const viewLabel = visibleTabs[tabIndex]?.label ?? 'this tab';
  let body: ReactNode;
  if (props.loading) body = <div className="flex flex-1 items-center justify-center p-6"><ThinkingIndicator aria-label="Loading Inspector authority state…" /></div>;
  else if (props.error) body = <Padded><EmptyState icon={ic(AlertCircle, 22)} title="Inspector could not load" description={props.error} /></Padded>;
  else body = visibleTabs.map((tab, index) => {
    if (tab.id === 'agents') return null;
    const kept = keptMounted[tab.id] === true;
    if (kept && tab.id !== view && !opened.has(tab.id)) return null;
    const content = renderSurface(tab.id);
    return kept
      ? <div role="tabpanel" id={`${tabs}-panel-${index}`} aria-labelledby={`${tabs}-tab-${index}`} hidden={view !== tab.id} className={view === tab.id ? 'flex min-h-0 flex-1 flex-col' : 'hidden'} key={tab.id}>{content}</div>
      : <TabsSubtlePanel idPrefix={tabs} index={index} selectedIndex={tabIndex} className="flex min-h-0 flex-1 flex-col" key={tab.id}>{content}</TabsSubtlePanel>;
  });
  // In a line the part takes the height it needs; a file or a list opened from it has the window's.
  if (alone) return <ResourceNavigation.Provider value={openResource}><RuntimeAvailability.Provider value={runtimeAvailable}><div data-inspector-alone={alone} aria-label="Workspace Inspector" className={`flex min-w-0 flex-col ${view === alone && alone !== 'files' ? '' : 'h-[70dvh] min-h-0'}`}>
    {view === alone ? null : <Button variant="ghost" size="compact" className="mb-1 shrink-0 self-start" onClick={() => setView(alone)}><ArrowLeft width={14} height={14} strokeWidth={1.5} />Back</Button>}
    {body}
  </div></RuntimeAvailability.Provider></ResourceNavigation.Provider>;
  return <ResourceNavigation.Provider value={openResource}><RuntimeAvailability.Provider value={runtimeAvailable}><div className={`flex h-full min-h-0 flex-col ${full ? 'bg-background' : 'bg-surface-2'}`} aria-label="Workspace Inspector" data-inspector-layout={full ? 'full' : 'side'}>
    {!runtimeAvailable && !whole ? <p className="px-4 pt-3 text-caption text-muted-foreground">Cloud Inspector · Saved records. Live files, processes, terminals, and services are unavailable.</p> : null}
    {props.waitingScripts?.length && !whole ? <WaitingScripts scripts={props.waitingScripts} /> : null}
    <div ref={tabStrip} className={whole ? 'hidden' : 'flex shrink-0 items-center gap-1 px-2 pb-1 pt-2'}>
      <TabsSubtle idPrefix={tabs} size="compact" className="min-w-0 flex-1 overflow-x-auto" selectedIndex={tabIndex} onSelect={(index) => { const tab = visibleTabs[index]; if (tab) selectSurface(tab.id); }} aria-label="Inspector views">
        {visibleTabs.map((tab, index) => !runtimeAvailable && runtimeViews[tab.id]
          ? <Tooltip content={openWorkspaceFirst} key={tab.id}><span><Button variant="ghost" size="compact" role="tab" aria-selected={false} disabled>{tab.label}</Button></span></Tooltip>
          : <TabsSubtleItem index={index} label={counts[tab.id] === undefined ? tab.label : `${tab.label} · ${counts[tab.id]}`} key={tab.id} />)}
      </TabsSubtle>
      {onFull ? full
        ? <Button variant="secondary" size="compact" className="shrink-0" onClick={() => onFull(false)}><Minimize02 width={14} height={14} strokeWidth={1.5} />Back to conversation</Button>
        : <Tooltip content={`Open ${viewLabel} at full width`} side="bottom"><Button variant="ghost" size="icon-compact" className="shrink-0" aria-label="Open at full width" onClick={() => onFull(true)}><Expand06 width={14} height={14} strokeWidth={1.5} /></Button></Tooltip> : null}
      {props.onClose && !full ? <Button variant="ghost" size="icon-compact" type="button" aria-label="Close Inspector" onClick={() => { if (!agentSetupDirty || window.confirm('Close Inspector and discard unsaved agent definition edits?')) props.onClose?.(); }}><XClose width={16} height={16} strokeWidth={1.5} /></Button> : null}
    </div>
    <div className={`flex min-h-0 flex-1 flex-col ${whole ? '' : 'border-t border-border'}`}>
      <div role="tabpanel" id={`${tabs}-panel-${visibleAgentSetupTabIndex}`} aria-labelledby={`${tabs}-tab-${visibleAgentSetupTabIndex}`} hidden={view !== 'agents'} className={view === 'agents' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
        {runtimeAvailable ? <AgentSetupView key={props.agentSetup.sessionId} state={props.agentSetup} onDirtyChange={setAgentSetupDirty} /> : <Padded><EmptyState title="Live workspace unavailable" description={openWorkspaceFirst} /></Padded>}
      </div>
      {view !== 'agents' ? body : null}
    </div>
  </div></RuntimeAvailability.Provider></ResourceNavigation.Provider>;
}
