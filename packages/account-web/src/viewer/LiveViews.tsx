// What the viewer shows that is not a file: a running service, a browser tab, a capture. Loaded with the first one opened.
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import type { RuntimeBrowserCaptureView, RuntimeBrowserCommentThread, RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { Button, ThinkingIndicator, Tooltip } from '@gitspace/ui';
import { AlertCircle, Camera01, LinkExternal01, RefreshCw01, Server01 } from '@untitledui/icons';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { CapturePlayer, captureLength, formatClock, type CapturePlayerActions } from '../capture/CapturePlayer.js';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { ic } from '../inspector/inspector-shared.js';
import { useLiveChanges } from '../live-notices.js';
import { useMachineRefusals } from '../machine-refusals.js';
import { viewWindowUrl } from '../routes.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { PreviewAge, useTabPreview, useVisibleInterval, WATCH_REFRESH_MS, type WorkspaceBrowsers } from '../RuntimeBrowserTab.js';
import { serviceControls, useRuntimeServices } from '../RuntimeServices.js';
import { ServiceShareControls } from '../ServiceShareControls.js';
import { BrowserWatch } from './BrowserWatch.js';
import { liveViewName, type LiveView } from './live-view.js';
import { PageStage } from './PageStage.js';
import type { ViewFrame } from './room.js';
import { ViewerFrame } from './ViewerFrame.js';

type ServiceShown = Extract<LiveView, { kind: 'service' }>;
type TabShown = Extract<LiveView, { kind: 'tab' }>;
type CaptureShown = Extract<LiveView, { kind: 'capture' }>;
/** Threads one capture's player reads. */
const THREADS_READ = 500;
/** How often a service that is starting is asked for again. */
const STARTING_MS = 2_000;
const LinkGlyph = glyph(LinkExternal01);

export function LiveViewPane({ view, frame, snapshot, browsers }: { view: LiveView; frame: ViewFrame; snapshot: RuntimeSnapshot; browsers: WorkspaceBrowsers }) {
  switch (view.kind) {
    case 'service': return <ServiceView view={view} frame={frame} snapshot={snapshot} />;
    case 'tab': {
      if (view.browser === 'machine') return <HeadlessTab view={view} frame={frame} browsers={browsers} />;
      const chrome = view.browser === 'chrome' ? browsers.overview?.chromes.find((item) => item.groupId === view.groupId) : undefined;
      return <BrowserWatch request={browsers.request} target={{ ...view, browser: view.browser }} takeover={view.browser === 'cloud' || (browsers.overview ? chrome?.takeover ?? false : null)} focusInChrome={chrome?.connected ?? false} frame={frame} />;
    }
    case 'capture': return <CaptureView view={view} frame={frame} browsers={browsers} />;
  }
}

const pathOf = ({ pathname, search, hash }: URL): string => `${pathname}${search}${hash}`;

/** A service's page as it runs, at the width of a computer or a phone. Stopped, it says so and starts from here. */
function ServiceView({ view, frame, snapshot }: { view: ServiceShown; frame: ViewFrame; snapshot: RuntimeSnapshot }) {
  const { machines, error, pending, refresh, act } = useRuntimeServices(snapshot);
  const refusals = useMachineRefusals()(snapshot.workspaceId);
  /** The page gone to (null: the service's own address), and how often one was asked for: the same one again reloads it. */
  const [shown, setShown] = useState<{ path: string | null; n: number }>({ path: null, n: 0 });
  /** What is being typed in the bar; null while it says the page shown. */
  const [typed, setTyped] = useState<string | null>(null);
  const name = liveViewName(view);
  const machine = machines?.find((item) => item.machineId === view.machineId);
  const service = machine?.services.find((item) => item.source === view.source && item.name === view.name);
  const port = view.port === null ? service?.ports[0] : service?.ports.find((item) => item.name === view.port);
  const base = port?.url ?? port?.machineUrl ?? null;
  const running = machine?.available === true && service !== undefined && serviceControls[service.state].stop;
  const progress = service ? serviceControls[service.state].progress : null;
  useVisibleInterval(() => { if (progress || (running && !base)) void refresh(); }, STARTING_MS);
  const url = base && (shown.path === null ? base : new URL(shown.path, base).href);
  const go = (event: FormEvent): void => {
    event.preventDefault();
    if (!base || !url) return;
    // Only the service's own pages: an address of another site would show it as this service.
    const target = URL.parse(typed ?? pathOf(new URL(url)), url);
    const path = target && target.origin === new URL(base).origin ? pathOf(target) : null;
    setTyped(null);
    setShown(({ n }) => ({ path, n: n + 1 }));
  };
  let body: ReactNode;
  // The service's login in a frame counts only where the browser says this page loads it (`service-frame.ts`).
  if (running && url) body = <PageStage width={frame.width}>{(style) => <iframe key={shown.n} title={name} src={url} referrerPolicy="strict-origin" style={style} className="block border-0 bg-background" />}</PageStage>;
  else if (machines === null && !error) body = <span className="m-auto p-6"><ThinkingIndicator aria-label={`Loading ${name}…`} /></span>;
  else if (!machine || !service) body = <Nothing title={`${view.name} isn’t here any more`} why={error ?? 'Its machine is no longer attached, or the service was removed.'} />;
  else if (!machine.available) body = <Nothing title={`${view.name} can’t be reached`} why={machine.error ?? 'Its machine is offline.'} />;
  else if (running) body = <Nothing title={`${view.name} is running`} why="It has no address to show yet." />;
  else {
    const refusal = refusals.start(machine.machineId);
    body = <div className="m-auto p-6"><EmptyState icon={ic(Server01, 22)} title={progress ?? `${view.name} ${service.state === 'failed' ? 'failed' : 'is stopped'}`} description={error ?? refusal ?? undefined}
      action={progress ? undefined : <Button size="compact" type="button" disabled={pending || refusal !== null} loading={pending} onClick={() => void act({ op: 'start', name: service.name, source: service.source, machineId: machine.machineId, attachmentId: machine.attachmentId, generation: machine.generation }, machine.machineId)}>Start</Button>} /></div>;
  }
  return <ViewerFrame
    name={name} detail={url ?? undefined} run={frame.run} room={frame.room} windowUrl={viewWindowUrl(frame.projectId, frame.spaceId, { view })}
    {...running && url ? { width: { value: frame.width, onChange: frame.onWidth } } : {}}
    controls={running && url ? <>
      <Tooltip content="Reload" side="bottom"><Button variant="ghost" size="icon-compact" type="button" aria-label="Reload" onClick={() => setShown(({ path, n }) => ({ path, n: n + 1 }))}><RefreshCw01 width={14} height={14} strokeWidth={1.5} /></Button></Tooltip>
      <form onSubmit={go} className="min-w-0 flex-1 basis-24"><input aria-label="Page of the service" value={typed ?? pathOf(new URL(url))} onChange={(event) => setTyped(event.target.value)} spellCheck={false} autoCapitalize="off" autoComplete="off" className="h-7 w-full min-w-0 rounded-md bg-surface-3 px-2 font-mono text-caption text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:text-[16px]" /></form>
      {port?.url ? <span className="shrink-0 [&>*]:flex-nowrap"><ServiceShareControls spaceId={snapshot.workspaceId} url={port.url} /></span> : null}
    </> : undefined}
    menu={running && url ? [{ label: 'Open in a browser tab', icon: LinkGlyph, onSelect: () => { window.open(url, '_blank', 'noopener,noreferrer'); } }] : []}
  >{body}</ViewerFrame>;
}

/** A tab of a machine's headless browser: a new picture every few seconds. */
function HeadlessTab({ view, frame, browsers }: { view: TabShown; frame: ViewFrame; browsers: WorkspaceBrowsers }) {
  const { preview, error } = useTabPreview(view.groupId, view.targetId, browsers.request, WATCH_REFRESH_MS);
  const image = preview?.image;
  const name = liveViewName(view);
  return <ViewerFrame name={name} detail={view.url} run={frame.run} room={frame.room} windowUrl={viewWindowUrl(frame.projectId, frame.spaceId, { view })} controls={<span className="min-w-0 truncate px-1 text-caption text-muted-foreground">{view.label}</span>}>
    <div className="relative m-2 flex min-h-0 flex-1 items-center justify-center overflow-hidden">
      {image ? <img className="size-full object-contain object-top" src={`data:${image.mediaType};base64,${image.data}`} alt={`Live view of ${name}`} />
        : <p className="p-4 text-center text-caption text-muted-foreground">{error ?? preview?.reason ?? 'Loading preview…'}</p>}
      {image && preview ? <PreviewAge capturedAt={preview.capturedAt} /> : null}
    </div>
  </ViewerFrame>;
}

/** A capture in its player: its threads are read for it alone, and again when one changes; you comment, reply and resolve
 * as the account's owner. */
function CaptureView({ view, frame, browsers: { request } }: { view: CaptureShown; frame: ViewFrame; browsers: WorkspaceBrowsers }) {
  const { captureId } = view;
  /** Undefined until read; null when the workspace has it no longer. */
  const [found, setFound] = useState<RuntimeBrowserCaptureView | null | undefined>(undefined);
  const [failed, setFailed] = useState<string | null>(null);
  const [threads, setThreads] = useState<readonly RuntimeBrowserCommentThread[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped by each comment, reply and resolve, so a read that began before one does not overwrite what it returned.
  const changes = useRef(0);
  const readThreads = useCallback(async (signal?: AbortSignal) => {
    const before = changes.current;
    try {
      const result = await request({ type: 'browserComments', status: 'all', captureId, limit: THREADS_READ }, signal);
      if (!signal?.aborted && before === changes.current && result.browserComments) { setThreads(result.browserComments.map((item) => item.thread)); setError(null); }
    } catch (cause) { if (!signal?.aborted) setError(rpcErrorMessage(cause, 'Read the capture’s comments')); }
  }, [request, captureId]);
  const readCapture = useCallback(async (signal?: AbortSignal) => {
    setFailed(null);
    try {
      const result = await request({ type: 'browserCaptures' }, signal);
      if (!signal?.aborted) setFound(result.browserCaptures?.find((item) => item.capture.captureId === captureId) ?? null);
    } catch (cause) { if (!signal?.aborted) setFailed(rpcErrorMessage(cause, 'Read the capture')); }
  }, [request, captureId]);
  useEffect(() => {
    const controller = new AbortController();
    void readCapture(controller.signal);
    void readThreads(controller.signal);
    return () => controller.abort();
  }, [readCapture, readThreads]);
  const notices = useLiveChanges(workspaceLiveKey(frame.spaceId, 'page-comments', frame.projectId));
  useEffect(() => { if (notices !== null) void readThreads(); }, [notices, readThreads]);
  /** Shows the thread a change returned in place of its listed state. */
  const keep = (thread: RuntimeBrowserCommentThread | undefined): void => {
    if (!thread) throw new Error('The workspace did not return the thread.');
    changes.current += 1;
    setThreads((previous) => [...(previous ?? []).filter((other) => other.root.id !== thread.root.id), thread]);
  };
  const actions: CapturePlayerActions = {
    comment: async (input) => {
      try { keep((await request({ type: 'browserCommentAdd', source: { kind: 'capture', captureId, atMs: input.atMs }, page: input.page, anchor: input.anchor, text: input.text })).browserComment); }
      catch (cause) { throw new Error(rpcErrorMessage(cause, 'Comment')); }
    },
    reply: async (threadId, text) => {
      try { keep((await request({ type: 'browserCommentReply', threadId, text })).browserComment); } catch (cause) { throw new Error(rpcErrorMessage(cause, 'Reply')); }
    },
    resolve: async (threadId, reopen) => {
      try { keep((await request({ type: 'browserCommentResolve', threadId, ...(reopen ? { reopen } : {}) })).browserComment); } catch (cause) { throw new Error(rpcErrorMessage(cause, reopen ? 'Reopen' : 'Resolve')); }
    },
  };
  let body: ReactNode;
  if (found) {
    const { capture, files } = found, length = captureLength(capture);
    body = <div className="flex min-h-0 flex-1 p-2"><CapturePlayer
      capture={capture} files={files} threads={threads} threadsError={error} as="You" canComment canResolve actions={actions}
      header={<p className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{capture.by === 'you' ? `By ${capture.person?.name ?? 'you'}` : 'By an agent'} · {capture.browser}{length ? ` · ${formatClock(length)}` : ''} · <span title={capture.page.url}>{capture.page.url.replace(/^https?:\/\//u, '')}</span></p>}
      fill
    /></div>;
  } else if (failed) body = <Nothing title="This capture could not be read" why={failed} action={<Button size="compact" variant="secondary" type="button" onClick={() => void readCapture()}>Try again</Button>} />;
  else if (found === null) body = <div className="m-auto p-6"><EmptyState icon={ic(Camera01, 22)} title="This capture isn’t here any more" description="The workspace no longer lists it." /></div>;
  else body = <span className="m-auto p-6"><ThinkingIndicator aria-label={`Loading ${view.name}…`} /></span>;
  return <ViewerFrame name={found?.capture.name ?? view.name} run={frame.run} room={frame.room} windowUrl={viewWindowUrl(frame.projectId, frame.spaceId, { view })}>{body}</ViewerFrame>;
}

function Nothing({ title, why, action }: { title: string; why: string; action?: ReactNode }) {
  return <div className="m-auto p-6"><EmptyState icon={ic(AlertCircle, 22)} title={title} description={why} action={action} /></div>;
}
