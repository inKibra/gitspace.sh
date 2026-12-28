// The closed Inspector beside the conversation: a small card of what waits there for the viewer, the workspace's apps and
// newest files, what runs, and the page that was open last. Folded, or with nothing to show, it is the Inspector's icons.
import type { InspectorView } from '@gitspace/protocol';
import { RuntimeBrowsersDocumentSchema, type RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { Button, Tooltip } from '@gitspace/ui';
import { AlertCircle, Archive, BarChart01, BookOpen01, ChevronLeft, ChevronRight, Clock, Code02, Database01, Flag01, GitBranch01, Globe01, LayersThree01, Mail01, PlayCircle, Server01, Settings01, Tool02, Users01 } from '@untitledui/icons';
import { useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useResultQuery } from 'result-rpc/react';
import { WorkspaceServicesContext, type WorkspaceServiceRecord } from '../blocks/InteractiveFrames.js';
import { usePaneActive, usePaneReturn } from '../pane.js';
import { useResourceFile } from '../resource-files.js';
import { rpcClient } from '../rpc-client.js';
import { serviceControls } from '../RuntimeServices.js';
import { useEventRefresh, useProjectChanges } from '../SynchronizationProvider.js';
import type { ViewRequest } from '../viewer/live-view.js';
import { FileIcon, newestInDrive, type DriveFileView, type InspectorDrive } from './DriveSurface.js';
import { permanentTabs, type InspectorPermanentView } from './Inspector.js';
import { WaitsNumber } from './InspectorButton.js';
import { InspectorWaitsContext, readLastPage, useCardFolded, type InspectorSection } from './mini-map.js';
import { appLabel, appName } from './WorkspaceApps.js';

const GLYPHS: Record<InspectorPermanentView, ComponentType<{ width?: number; height?: number; strokeWidth?: number }>> = {
  app: LayersThree01, goal: Flag01, guide: BookOpen01, overview: GitBranch01, files: Code02, artifacts: Archive, data: Database01, browser: Globe01, services: Server01, mail: Mail01,
  environment: Tool02, agents: Settings01, subagents: Users01, usage: BarChart01, issues: AlertCircle, journal: Clock,
};
/** How many of the newest files the card shows, pictures and documents together. */
const NEWEST = 6;
/** A picture no larger than this is its own small version; of a larger one the card shows the name. */
const SMALL_PICTURE_BYTES = 64 * 1024;

/** An app of the workspace, or something in its drive. `picture`: its small version, where one exists. */
type Shown = { key: string; name: string; icon: ReactNode; open: ViewRequest | InspectorSection; plays: boolean; picture: { uri: string; hash: string } | null };
type Running = { key: string; name: string; what: string; busy: boolean; open: ViewRequest | InspectorSection };

/** A listed file's address: the drive lists raw names ("order (1).pdf"), an address has no spaces, `?`, `#` or bare `%`. */
const addressOf = (file: DriveFileView): string => file.url.replace(/[\u0000-\u0020\u007f?#]|%(?![0-9A-Fa-f]{2})/gu, encodeURIComponent);

/** The drive's apps, by name, and its newest other files. */
function drawFiles(files: readonly DriveFileView[], own: InspectorDrive['own']): { apps: readonly Shown[]; newest: readonly Shown[] } {
  const apps: Shown[] = [], newest: Shown[] = [];
  for (const item of newestInDrive(files, own)) {
    const app = item.kind === 'file' ? appName(item.path) : null;
    const file = item.kind === 'file' ? item.file : item.capture.primary;
    if (!file || (app === null && newest.length === NEWEST)) continue;
    const small = item.kind === 'file' ? item.file : item.capture.thumbnail;
    const pictured = small && (small.path.endsWith('/thumbnail.jpg') || (small.size <= SMALL_PICTURE_BYTES && small.mediaType?.startsWith('image/')));
    const plays = file.path.endsWith('.webm') || file.mediaType?.startsWith('video/') === true;
    if (app === null) newest.push({ key: file.url, name: item.name, icon: <FileIcon item={item} size={14} />, open: { uri: addressOf(file) }, plays, picture: pictured ? { uri: addressOf(small), hash: small.hash } : null });
    else apps.push({ key: file.url, name: appLabel(app), icon: <LayersThree01 width={14} height={14} strokeWidth={1.5} className="shrink-0 text-muted-foreground" />, open: { app }, plays: false, picture: null });
  }
  return { apps: apps.sort((left, right) => left.name.localeCompare(right.name)), newest };
}

/** The services that run, each opening its page where it has one. */
function runningServices(records: readonly WorkspaceServiceRecord[]): Running[] {
  return records.filter(({ available, service }) => available && serviceControls[service.state].stop).map(({ machineId, service }): Running => {
    const port = service.ports.find(({ url, machineUrl }) => url ?? machineUrl);
    return { key: `${machineId}:${service.source}:${service.name}`, name: service.name, what: 'service', busy: true, open: port ? { view: { kind: 'service', machineId, source: service.source, name: service.name, port: service.ports.length > 1 ? port.name : null } } : 'services' };
  }).sort((left, right) => left.key.localeCompare(right.key));
}
/** The Chromes with tabs of this workspace, from the snapshot the page follows. */
function openBrowsers(document: unknown): Running[] {
  const browsers = RuntimeBrowsersDocumentSchema.safeParse(document).data?.chrome ?? [];
  return browsers.filter(({ tabs }) => tabs.length > 0).map(({ groupId, browser, running, agents }): Running => ({ key: groupId, name: browser, what: 'browser', busy: running > 0 || agents.length > 0, open: 'browser' }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

/** `value` as it was when `still` began: nothing moves under a pointer. */
function useStill<Value>(value: Value, still: boolean): Value {
  const shown = useRef(value);
  if (!still) shown.current = value;
  return shown.current;
}

export interface MiniMapProps {
  /** The Inspector is closed and the card has its place; otherwise it draws and reads nothing. */
  shown: boolean;
  snapshot: RuntimeSnapshot;
  /** The drive's files as the page read them when the workspace opened. `live`: not the copy this browser saved. */
  files: InspectorView['artifacts'];
  live: boolean;
  generation: number;
  /** Reads the workspace's records again, after its goal changed. */
  onOutdated(): Promise<void>;
  onOpen(target: InspectorSection | ViewRequest): void;
}

export function MiniMap({ shown, snapshot, files, live, generation, onOutdated, onOpen }: MiniMapProps) {
  const { projectId, workspaceId } = snapshot, own = String(workspaceId) === String(projectId) ? 'base' : 'workspace';
  const { waits, outdated } = useContext(InspectorWaitsContext);
  const [folded, setFolded] = useCardFolded();
  const reading = usePaneActive() && shown && !folded;

  // The files are arranged when the workspace is opened and when the card is folded out, never in between. The page read
  // them with the workspace the first time; after that they are read again.
  const [visit, setVisit] = useState(0);
  usePaneReturn(() => setVisit((count) => count + 1));
  const [drawn, setDrawn] = useState(() => ({ visit: 0, ...drawFiles(files, own) }));
  useEffect(() => { if (live) setDrawn((current) => current.visit === 0 ? { visit: 0, ...drawFiles(files, own) } : current); }, [live]);
  useEffect(() => {
    if (!reading || drawn.visit === visit) return;
    const controller = new AbortController();
    void rpcClient.inspector.artifacts.list({ spaceId: workspaceId, expectedGeneration: generation }, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setDrawn((current) => ({ ...current, ...result.status === 'ok' ? drawFiles(result.value.artifacts, own) : {}, visit }));
    }, () => { if (!controller.signal.aborted) setDrawn((current) => ({ ...current, visit })); });
    return () => controller.abort();
  }, [reading, visit, drawn.visit]);
  // An app an agent makes meanwhile is listed at once: a write to a drive is a change of its project, as for the open
  // Inspector. The files stay as they were arranged.
  useEventRefresh(useProjectChanges(projectId), async () => {
    const result = await rpcClient.inspector.artifacts.list({ spaceId: workspaceId, expectedGeneration: generation });
    if (result.status === 'ok') setDrawn((current) => ({ ...current, apps: drawFiles(result.value.artifacts, own).apps }));
  }, reading);

  // Only a machine that is connected is asked for its services, so none is woken: when the card shows, when a machine
  // comes or goes, and when the agent's turn ends.
  const bridge = useContext(WorkspaceServicesContext);
  const machines = snapshot.attachments.filter(({ state, online, capabilities }) => state === 'ready' && online && capabilities.includes('service')).map(({ attachmentId, generation: attached }) => `${attachmentId}:${attached}`).join();
  const working = snapshot.conversations.find(({ parentId }) => parentId === null)?.status === 'running', worked = useRef(working);
  const [turns, setTurns] = useState(0);
  useEffect(() => { if (worked.current && !working) setTurns((count) => count + 1); worked.current = working; }, [working]);
  const [services, setServices] = useState<readonly Running[] | null>(null);
  useEffect(() => {
    if (!reading) return;
    if (!machines || !bridge) { setServices([]); return; }
    let current = true;
    // What cannot be read is not shown; the Services page says why.
    bridge.list().then((records) => { if (current) setServices(runningServices(records)); }, () => { if (current) setServices([]); });
    return () => { current = false; };
  }, [reading, machines, bridge, turns]);
  useEffect(() => { if (reading && outdated) void onOutdated(); }, [reading, outdated]);

  const reported = snapshot.documents['gitspace.browsers'];
  const browsers = useMemo(() => openBrowsers(reported), [reported]);
  const [pointed, setPointed] = useState(false);
  const { apps, newest } = drawn;
  const card = useStill({ waits, apps, newest, running: [...services ?? [], ...browsers] }, shown && pointed);
  useEffect(() => { if (!shown) setPointed(false); }, [shown]);

  // Card or icons is settled while the card's first answers come in, so the conversation keeps its width afterwards.
  const something = waits.length > 0 || apps.length > 0 || newest.length > 0 || browsers.length > 0 || !!services?.length;
  const settling = !reading || services === null || drawn.visit !== visit;
  const whole = useRef(something), settled = useRef(false);
  if (settling || !settled.current) whole.current = something;
  settled.current = !settling;

  // Folding and opening keep the keyboard where the button was.
  const place = useRef<HTMLElement>(null), turned = useRef(false);
  useEffect(() => {
    if (!turned.current) return;
    turned.current = false;
    (place.current?.querySelector<HTMLElement>('[data-fold]') ?? place.current?.querySelector<HTMLElement>('button'))?.focus();
  }, [folded]);
  const fold = (next: boolean): void => { turned.current = true; if (!next) setVisit((count) => count + 1); setFolded(next); };

  // The pages as the Inspector has them now: the apps first. Whether the workspace keeps values is asked nobody: an open
  // Inspector read it, or somebody looked at them last.
  const values = useResultQuery(rpcClient.workspace.data.list, { workspaceId }, { enabled: false });
  const lastId = readLastPage(workspaceId);
  const pages: typeof permanentTabs = [
    ...apps[0] ? [{ id: 'app' as const, label: apps.length === 1 ? apps[0].name : 'Apps' }] : [],
    ...permanentTabs.filter(({ id }) => id !== 'data' || lastId === 'data' || (values.state === 'success' && values.value.values.length > 0)),
  ];

  if (!shown) return null;
  if (folded || !whole.current) return <nav ref={place} aria-label="Inspector, closed" data-mini-map="icons" className="flex min-h-0 w-11 shrink-0 flex-col border-l border-border bg-surface-2">
    <div className="flex min-h-0 flex-1 flex-col items-center gap-0.5 overflow-y-auto py-2 [scrollbar-width:none]">{pages.map(({ id, label }) => {
      const Glyph = GLYPHS[id], n = waits.filter(({ tab }) => tab === id).length;
      return <Tooltip key={id} side="left" content={n ? `${label} · ${n} for you` : label}><button type="button" aria-label={n ? `${label}, ${n} for you` : label} onClick={() => onOpen(waits.find(({ tab }) => tab === id)?.page ?? id)} className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-hover hover:text-foreground">
        <span className="relative flex"><Glyph width={16} height={16} strokeWidth={1.5} />{n ? <WaitsNumber n={n} /> : null}</span>
      </button></Tooltip>;
    })}</div>
    {something || (folded && machines) ? <div className="flex shrink-0 justify-center border-t border-border py-1.5"><Tooltip side="left" content="Fold out"><Button data-fold variant="ghost" size="icon-compact" type="button" aria-label="Fold out" onClick={() => fold(false)}><ChevronLeft width={14} height={14} strokeWidth={1.5} /></Button></Tooltip></div> : null}
  </nav>;

  const last = pages.find(({ id }) => id === lastId);
  const pictures = card.newest.filter(({ picture }) => picture), named = [...card.apps, ...card.newest.filter(({ picture }) => !picture)];
  return <nav ref={place} aria-label="What’s in the Inspector" data-mini-map="card" className="w-[212px] shrink-0 overflow-y-auto py-3 pl-1 pr-3 [scrollbar-width:none]">
    <div onPointerMove={() => setPointed(true)} onPointerLeave={() => setPointed(false)} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-2 text-caption">
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => onOpen(last?.id ?? 'goal')} className="min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-muted-foreground transition-colors hover:bg-hover hover:text-foreground">{last ? 'Back to ' : 'Open '}<span className="font-medium text-foreground">{last?.label ?? 'Goal'}</span></button>
        <Tooltip side="left" content="Fold away"><Button data-fold variant="ghost" size="icon-compact" type="button" aria-label="Fold away" onClick={() => fold(true)}><ChevronRight width={14} height={14} strokeWidth={1.5} /></Button></Tooltip>
      </div>
      {card.waits.length ? <div>{card.waits.map(({ key, text, page }) => <Line key={key} text={text} waits mark={<Dot className="mt-1.5 self-start bg-orange-500" />} onClick={() => onOpen(page)} />)}</div> : null}
      {pictures.length ? <div className="grid grid-cols-3 gap-1.5 px-1">{pictures.map((file) => <Picture key={file.key} file={file} onClick={() => onOpen(file.open)} />)}</div> : null}
      {named.length ? <div>{named.map(({ key, name, icon, open }) => <Line key={key} text={name} mark={icon} onClick={() => onOpen(open)} />)}</div> : null}
      {card.running.length ? <div>{card.running.map(({ key, name, what, busy, open }) => <Line key={key} text={name} aside={what} mark={<Dot className={busy ? 'bg-green-500' : 'bg-muted-foreground/50'} />} onClick={() => onOpen(open)} />)}</div> : null}
    </div>
  </nav>;
}

function Dot({ className }: { className: string }) {
  return <span aria-hidden className={`mx-1 size-1.5 shrink-0 rounded-full ${className}`} />;
}

/** `waits`: it is for the viewer, so its words take a second line rather than being cut. */
function Line({ text, mark, waits = false, aside, onClick }: { text: string; mark: ReactNode; waits?: boolean; aside?: string; onClick(): void }) {
  return <Tooltip side="left" content={text}><button type="button" onClick={onClick} className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-foreground transition-colors hover:bg-hover">
    {mark}{waits ? <span className="sr-only">For you: </span> : null}<span className={`min-w-0 flex-1 ${waits ? 'line-clamp-2' : 'truncate'}`}>{text}</span>{aside ? <span className="shrink-0 text-muted-foreground">{aside}</span> : null}
  </button></Tooltip>;
}

/** A small picture, kept by its version. Until it is read, and when it can't be, its icon stands there. */
function Picture({ file, onClick }: { file: Shown; onClick(): void }) {
  const { file: read } = useResourceFile(file.picture?.uri ?? '', file.picture !== null, file.picture?.hash ?? null);
  return <Tooltip side="left" content={file.name}><button type="button" aria-label={file.name} onClick={onClick} className="relative flex aspect-square items-center justify-center overflow-hidden rounded-md border border-border bg-surface-1 transition-colors hover:border-foreground">
    {read ? <img src={read.url} alt="" className="size-full object-cover object-top" /> : file.icon}
    {file.plays ? <PlayCircle aria-hidden width={18} height={18} strokeWidth={1.5} className="absolute rounded-full bg-black/45 text-white" /> : null}
  </button></Tooltip>;
}
