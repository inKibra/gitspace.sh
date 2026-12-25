// HtmlFrame (sandboxed drive:// or repo:// HTML artifact + Space API postMessage bridge + numbered review pins + Lightbox)
// and ServiceFrame (embedded live workspace service web-app iframe with inline Start/Stop + OIDC URL + Lightbox).
import type { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import type { RuntimeService, RuntimeServiceResult } from '@gitspace/protocol-runtime/services';
import { Badge, Button, Dialog, DialogContent, DialogTitle, Tooltip, useShape } from '@gitspace/ui';
import { ArrowUpRight, File02, Maximize01, Play, RefreshCcw01, Server01 } from '@untitledui/icons';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import type { z } from 'zod';
import { useComposerStaging } from '../chat/staging.js';
import { LightboxComments } from '../comments/LightboxComments.js';
import { useMediaPin, useResourceFile } from '../resource-files.js';
import { ServiceShareControls } from '../ServiceShareControls.js';

type HtmlFrameProps = z.output<typeof gitspaceUiCatalog.components.HtmlFrame.props>;
type ServiceFrameProps = z.output<typeof gitspaceUiCatalog.components.ServiceFrame.props>;

export type ServiceMachineId = Extract<RuntimeServiceResult, { op: 'list' }>['machines'][number]['machineId'];

export interface WorkspaceServiceRecord {
  machineId: ServiceMachineId;
  attachmentId: string;
  generation: number;
  available: boolean;
  service: RuntimeService;
}

export interface WorkspaceServicesBridge {
  /** Workspace id for managing service share leases (public / link / GitHub). */
  spaceId?: string;
  /** Lists all known services across attached machines in this workspace. */
  list(): Promise<readonly WorkspaceServiceRecord[]>;
  /** Starts or stops a service on its machine and returns updated records. */
  act(op: 'start' | 'stop' | 'restart', record: WorkspaceServiceRecord): Promise<readonly WorkspaceServiceRecord[]>;
  /** Optional approved Space API call forwarded for sandboxed HtmlFrame artifacts. */
  spaceApi?(path: string, body: unknown): Promise<{ status: number; data: unknown }>;
}
export const WorkspaceServicesContext = createContext<WorkspaceServicesBridge | null>(null);

interface FramePin { id: number; xPct: number; yPct: number; note: string }

// ── HtmlFrame ──

export function HtmlFrameView({ src, title, caption, height, spaceApi }: HtmlFrameProps): ReactElement {
  const shape = useShape();
  const staging = useComposerStaging();
  const bridge = useContext(WorkspaceServicesContext);
  const resource = useResourceFile(src, true, useMediaPin(src));
  const [html, setHtml] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [pinMode, setPinMode] = useState(false);
  const [pins, setPins] = useState<FramePin[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const url = resource.file?.url;
    if (!url) return;
    let active = true;
    setFetchError(null);
    void fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => { if (active) setHtml(text); })
      .catch((err: unknown) => { if (active) setFetchError(err instanceof Error ? err.message : String(err)); });
    return () => { active = false; };
  }, [resource.file?.url]);

  // Approved Space API postMessage bridge for sandboxed HTML frames (zero raw cookies or DOM access). It answers only
  // this block's own frames: any other page may post messages to this window.
  const frames = useRef(new Set<HTMLIFrameElement>());
  useEffect(() => {
    if (!spaceApi || !bridge?.spaceApi) return;
    const callApi = bridge.spaceApi;
    const onMessage = (ev: MessageEvent): void => {
      if (![...frames.current].some((frame) => frame.contentWindow === ev.source)) return;
      if (!ev.data || typeof ev.data !== 'object' || ev.data.type !== 'gitspace:space-api') return;
      const requestId = typeof ev.data.requestId === 'string' ? ev.data.requestId : undefined;
      const path = typeof ev.data.path === 'string' ? ev.data.path : '/';
      void callApi(path, ev.data.body ?? null)
        .then((res) => { (ev.source as Window | null)?.postMessage({ type: 'gitspace:space-api-result', requestId, ok: res.status >= 200 && res.status < 300, status: res.status, data: res.data }, '*'); })
        .catch((err: unknown) => { (ev.source as Window | null)?.postMessage({ type: 'gitspace:space-api-result', requestId, ok: false, error: err instanceof Error ? err.message : String(err) }, '*'); });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [spaceApi, bridge]);

  const handleDropPin = (ev: MouseEvent<HTMLDivElement>): void => {
    if (!pinMode) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    const xPct = Math.round(((ev.clientX - rect.left) / rect.width) * 100);
    const yPct = Math.round(((ev.clientY - rect.top) / rect.height) * 100);
    const id = pins.length + 1;
    const note = `Pin #${id} on ${title} (${xPct}%, ${yPct}%)`;
    setPins((prev) => [...prev, { id, xPct, yPct, note }]);
    staging?.stage({
      key: `html-pin:${src}:${id}`,
      kind: 'comment',
      label: `Pin #${id} · ${title}`,
      detail: `${src} @ (${xPct}%, ${yPct}%)`,
      payload: null,
    });
  };

  const error = resource.unavailable ? 'HTML artifacts are not available here.' : resource.error ?? fetchError;
  const frameHeight = height ?? 420;

  const renderViewport = (fullScreen: boolean) => (
    <div className="relative w-full overflow-hidden bg-background" style={{ height: fullScreen ? '100%' : frameHeight }}>
      {html !== null ? (
        <iframe ref={(frame) => { if (!frame) return; frames.current.add(frame); return () => { frames.current.delete(frame); }; }} title={title} sandbox="allow-scripts" srcDoc={html} className="block size-full border-0 bg-background" />
      ) : error ? (
        <div role="alert" className="flex size-full items-center justify-center p-4 text-caption text-destructive">{title}: {error}</div>
      ) : (
        <div aria-busy="true" className="flex size-full items-center justify-center text-caption text-muted-foreground">Loading HTML artifact…</div>
      )}
      {pinMode ? <div onClick={handleDropPin} className="absolute inset-0 cursor-crosshair bg-blue-500/5" title="Click anywhere on the frame to drop a numbered review pin" /> : null}
      {pins.map((pin) => (
        <Tooltip key={pin.id} content={pin.note} side="top">
          <span
            style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}
            className="pointer-events-auto absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-amber-500 text-[11px] font-bold text-black shadow-md ring-2 ring-background"
          >
            {pin.id}
          </span>
        </Tooltip>
      ))}
    </div>
  );

  return (
    <>
      <figure className={`flex flex-col overflow-hidden border border-border bg-surface-1 shadow-surface-1 ${shape.container}`}>
        <figcaption className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2 text-caption">
          <File02 width={14} height={14} className="text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{title}</span>
          <span className="hidden truncate font-mono text-[11px] text-muted-foreground sm:inline">{src}</span>
          {spaceApi ? <Badge size="compact" color="violet">Space API</Badge> : null}
          <span className="flex-1" />
          <Button size="compact" variant={pinMode ? 'primary' : 'secondary'} type="button" onClick={() => setPinMode((p) => !p)}>
            {pinMode ? 'Pin mode ON' : 'Drop pins'}
          </Button>
          <Button variant="ghost" size="icon-compact" type="button" aria-label={`Open ${title} full-screen`} onClick={() => setOpen(true)}>
            <Maximize01 width={14} height={14} />
          </Button>
        </figcaption>
        {renderViewport(false)}
        {caption || pins.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-2/50 px-3.5 py-1.5 text-caption text-muted-foreground">
            <span>{caption ?? 'Sandboxed HTML artifact'}</span>
            {pins.length > 0 ? <span>{pins.length} review pin{pins.length === 1 ? '' : 's'} staged on input bar</span> : null}
          </div>
        ) : null}
      </figure>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="lg" className="flex h-[calc(100dvh-2rem)] !max-w-[calc(100vw-2rem)] flex-col gap-3 overflow-hidden p-4">
          <DialogTitle className="pr-10">{title}</DialogTitle>
          <LightboxComments><div className="min-h-0 flex-1">{open ? renderViewport(true) : null}</div></LightboxComments>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ── ServiceFrame ──

function resolveServiceUrl(service: RuntimeService, portName: string | null | undefined, path: string | null | undefined): string | null {
  const port = portName ? service.ports.find((p) => p.name === portName) : service.ports[0];
  const base = port?.url ?? port?.machineUrl ?? service.url ?? service.machineUrl ?? null;
  if (!base) return null;
  if (!path) return base;
  try {
    return new URL(path, base.endsWith('/') ? base : `${base}/`).toString();
  } catch {
    return base;
  }
}

export function ServiceFrameView({ service: serviceName, port, path, title, caption, height }: ServiceFrameProps): ReactElement {
  const shape = useShape();
  const bridge = useContext(WorkspaceServicesContext);
  const [record, setRecord] = useState<WorkspaceServiceRecord | null>(null);
  const [loading, setLoading] = useState(Boolean(bridge));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const pickRecord = useCallback((records: readonly WorkspaceServiceRecord[]): WorkspaceServiceRecord | null => {
    const matches = records.filter((r) => r.service.name === serviceName);
    return matches.find((r) => r.service.state === 'running' || r.service.state === 'ready')
      ?? matches.find((r) => r.available)
      ?? matches[0]
      ?? null;
  }, [serviceName]);

  const refresh = useCallback(async () => {
    if (!bridge) { setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const records = await bridge.list();
      setRecord(pickRecord(records));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [bridge, pickRecord]);

  useEffect(() => { void refresh(); }, [refresh]);

  const runAction = async (op: 'start' | 'stop'): Promise<void> => {
    if (!bridge || !record || busy) return;
    setBusy(true);
    setError(null);
    try {
      const records = await bridge.act(op, record);
      setRecord(pickRecord(records));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const state = record?.service.state ?? null;
  const running = state === 'running' || state === 'ready';
  const starting = busy || state === 'starting' || state === 'restarting';
  const matchedPort = record ? (port ? record.service.ports.find((p) => p.name === port) : record.service.ports[0]) : undefined;
  const workspaceShareUrl = matchedPort?.url ?? record?.service.url ?? null;
  const url = record ? resolveServiceUrl(record.service, port, path) : null;
  const heading = title ?? `${serviceName}${path ? ` · ${path}` : ''}`;
  const frameHeight = height ?? 400;

  const renderBody = (fullScreen: boolean) => (
    <div className="relative w-full overflow-hidden bg-background" style={{ height: fullScreen ? '100%' : frameHeight }}>
      {running && url ? (
        <iframe title={heading} src={url} className="block size-full border-0 bg-background" />
      ) : (
        <div className="flex size-full flex-col items-center justify-center gap-3 bg-surface-2/40 p-6 text-center">
          <div className="flex size-11 items-center justify-center rounded-full border border-border bg-surface-1 text-muted-foreground">
            <Server01 width={20} height={20} />
          </div>
          <div className="flex max-w-md flex-col gap-1">
            <span className="text-body font-medium text-foreground">
              {!bridge
                ? `${heading} is only interactive inside a live workspace`
                : loading
                  ? `Checking ${serviceName}…`
                  : !record
                    ? `Service “${serviceName}” is not declared on an attached machine`
                    : running && !url
                      ? `${serviceName} is running, waiting for its workspace URL…`
                      : `${heading} is ${state ?? 'stopped'}`}
            </span>
            <span className="text-caption text-muted-foreground">
              {record && !running
                ? 'Start the service to mount its live OIDC web app right inside this frame.'
                : url
                  ? url
                  : `service://${serviceName}${port ? `:${port}` : ''}${path ?? ''}`}
            </span>
          </div>
          {record && !running ? (
            <Button size="default" variant="primary" type="button" disabled={!record.available || starting} onClick={() => void runAction('start')}>
              {starting ? <RefreshCcw01 width={15} height={15} className="animate-spin" /> : <Play width={15} height={15} />}
              {starting ? `Starting ${serviceName}…` : `Start ${serviceName}`}
            </Button>
          ) : null}
          {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
        </div>
      )}
    </div>
  );

  return (
    <>
      <figure className={`flex flex-col overflow-hidden border border-border bg-surface-1 shadow-surface-1 ${shape.container}`}>
        <figcaption className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2 text-caption">
          <Server01 width={14} height={14} className="text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{heading}</span>
          <Badge size="compact" variant="dot" color={running ? 'green' : starting ? 'amber' : 'gray'}>
            {running ? 'Live' : starting ? 'Starting…' : state ?? (loading ? 'Checking…' : 'Offline')}
          </Badge>
          <span className="flex-1" />
          {bridge?.spaceId && workspaceShareUrl ? (
            <ServiceShareControls spaceId={bridge.spaceId} url={workspaceShareUrl} />
          ) : null}
          {url && running ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded px-2 py-1 text-caption text-muted-foreground hover:text-foreground">
              Open<ArrowUpRight width={13} height={13} />
            </a>
          ) : null}
          {record ? (
            running ? (
              <Button size="compact" variant="ghost" type="button" disabled={busy} onClick={() => void runAction('stop')}>Stop</Button>
            ) : (
              <Button size="compact" variant="primary" type="button" disabled={!record.available || starting} onClick={() => void runAction('start')}>
                {starting ? <RefreshCcw01 width={13} height={13} className="animate-spin" /> : <Play width={13} height={13} />}
                {starting ? 'Starting…' : 'Start service'}
              </Button>
            )
          ) : null}
          <Button variant="ghost" size="icon-compact" type="button" aria-label={`Open ${heading} full-screen`} onClick={() => setOpen(true)}>
            <Maximize01 width={14} height={14} />
          </Button>
        </figcaption>
        {renderBody(false)}
        {caption ? <div className="border-t border-border bg-surface-2/50 px-3.5 py-1.5 text-caption text-muted-foreground">{caption}</div> : null}
      </figure>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="lg" className="flex h-[calc(100dvh-2rem)] !max-w-[calc(100vw-2rem)] flex-col gap-3 overflow-hidden p-4">
          <DialogTitle className="pr-10">{heading}</DialogTitle>
          <LightboxComments><div className="min-h-0 flex-1">{open ? renderBody(true) : null}</div></LightboxComments>
        </DialogContent>
      </Dialog>
    </>
  );
}
