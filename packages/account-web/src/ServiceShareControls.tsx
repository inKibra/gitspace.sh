import { useCallback, useEffect, useState } from 'react';
import {
  SERVICE_SHARE_DEFAULT_LINK_TTL_S,
  SERVICE_SHARE_DEFAULT_PUBLIC_TTL_S,
  type ServiceShareMode,
  type ServiceShareView,
  type ServiceSharesView,
} from '@gitspace/protocol/service-access';
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, InputCopy, InputField, InputGroup } from '@gitspace/ui';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';

const PUBLIC_TTLS = [
  { seconds: 30 * 60, label: '30 minutes' },
  { seconds: 60 * 60, label: '1 hour' },
  { seconds: 2 * 60 * 60, label: '2 hours' },
  { seconds: 4 * 60 * 60, label: '4 hours' },
] as const;

const LINK_TTLS = [
  { seconds: 2 * 60 * 60, label: '2 hours' },
  { seconds: 24 * 60 * 60, label: '24 hours' },
  { seconds: 7 * 24 * 60 * 60, label: '7 days' },
] as const;

const GITHUB_TTLS = [
  { seconds: 2 * 60 * 60, label: '2 hours' },
  { seconds: 24 * 60 * 60, label: '24 hours' },
  { seconds: 7 * 24 * 60 * 60, label: '7 days' },
  { seconds: null, label: 'Until revoked' },
] as const;

function formatRemaining(expiresAt: string | null): string {
  if (!expiresAt) return 'until revoked';
  const diffMs = Date.parse(expiresAt) - Date.now();
  if (diffMs <= 0) return 'expired';
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ${mins % 60}m left`;
  return `${Math.ceil(hours / 24)}d left`;
}

function shareBadgeText(share: ServiceShareView): string {
  if (share.mode === 'public') return `Public · ${formatRemaining(share.expiresAt)}`;
  if (share.mode === 'route') return `Webhook · ${share.path}`;
  if (share.mode === 'github') return `GitHub · ${share.repositories[0] ?? 'repo'}${share.repositories.length > 1 ? ` +${share.repositories.length - 1}` : ''}`;
  return share.label ? `Link · ${share.label}` : `Link · ${formatRemaining(share.expiresAt)}`;
}

const MODES = [
  { mode: 'public', label: 'Open lease (Public URL)', detail: 'Anyone with the direct URL can access this service until the lease expires. Allows webhooks and cross-origin callbacks.' },
  { mode: 'route', label: 'Webhook address (one path)', detail: 'Everyone can call one path, such as /webhooks/stripe, until you revoke it. The rest of the service stays private.' },
  { mode: 'link', label: 'Share link (Private token URL)', detail: 'Generates an unguessable URL that sets a browser cookie scoped to this service. Direct visits to the bare URL stay private.' },
  { mode: 'github', label: 'GitHub repo access', detail: '' },
] as const satisfies readonly { mode: ServiceShareMode; label: string; detail: string }[];
const ACTIONS: Record<ServiceShareMode, string> = { public: 'Enable public lease', route: 'Open this address', link: 'Create share link', github: 'Enable GitHub sign-in' };

function ShareServiceDialog({
  spaceId,
  hostname,
  view,
  onUpdated,
  onClose,
}: {
  spaceId: string;
  hostname: string;
  view: ServiceSharesView;
  onUpdated(next: ServiceSharesView): void;
  onClose(): void;
}) {
  // The first kind this person may make.
  const [mode, setMode] = useState<ServiceShareMode>(() => MODES.find(option => view.refusals[option.mode] === null && (option.mode !== 'github' || view.repositories.length > 0))?.mode ?? 'public');
  const [publicTtl, setPublicTtl] = useState<number>(SERVICE_SHARE_DEFAULT_PUBLIC_TTL_S);
  const [linkTtl, setLinkTtl] = useState<number>(SERVICE_SHARE_DEFAULT_LINK_TTL_S);
  const [githubTtl, setGithubTtl] = useState<number | null>(null);
  const [label, setLabel] = useState('');
  const [path, setPath] = useState('');
  const [created, setCreated] = useState<ServiceShareView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refusals: Record<ServiceShareMode, string | null> = { ...view.refusals, github: view.repositories.length === 0 ? 'Unavailable: this project has no GitHub repository attached.' : view.refusals.github };
  const ttlSeconds = mode === 'public' ? publicTtl : mode === 'link' ? linkTtl : mode === 'github' ? githubTtl : null;

  const create = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      const result = await rpcClient.environment.createServiceShare({
        spaceId,
        hostname,
        mode,
        ttlSeconds,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(mode === 'route' ? { path: path.trim() } : {}),
      });
      if (result.status === 'error') throw result.error;
      setCreated(result.value.share);
      onUpdated(result.value.view);
    })().catch((cause: unknown) => setError(rpcErrorMessage(cause, 'Share service'))).finally(() => setBusy(false));
  };

  const revoke = (shareId: string): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      const result = await rpcClient.environment.revokeServiceShare({ spaceId, hostname, shareId });
      if (result.status === 'error') throw result.error;
      if (created?.id === shareId) setCreated(null);
      onUpdated(result.value);
    })().catch((cause: unknown) => setError(rpcErrorMessage(cause, 'Revoke service share'))).finally(() => setBusy(false));
  };

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Share service</DialogTitle>
        <DialogDescription>Let people or programs outside the workspace reach <code className="font-mono">{hostname}</code>. You can revoke any share immediately.</DialogDescription>
      </DialogHeader>
      {created ? <section aria-label="Created service share" className="space-y-3 text-caption">
        {created.shareUrl ? <InputCopy label={created.mode === 'link' ? 'Private share link (shown once)' : created.mode === 'route' ? 'Webhook address' : 'Shared service URL'} value={created.shareUrl} /> : null}
        <p className="text-muted-foreground text-pretty">
          {created.mode === 'public'
            ? `Open public lease active until ${created.expiresAt ? new Date(created.expiresAt).toLocaleString() : 'revoked'}. Anyone with this URL can reach the service (including webhooks).`
            : created.mode === 'route'
              ? `Give this address to the sender${created.path?.endsWith('*') ? ', with any path below it' : ''}. It stays open until you revoke it or archive the workspace. Your app has to check who sent each request.`
              : created.mode === 'link'
                ? 'Copy this link now — the token is only shown once. Visiting it sets an HttpOnly cookie scoped to this service.'
                : `Visitors can sign in with GitHub if they have read access to ${created.repositories.join(', ')}.`}
        </p>
        <Button variant="secondary" size="compact" onClick={() => { setCreated(null); setLabel(''); setPath(''); }}>Create another share</Button>
      </section> : <div className="space-y-3 text-caption">
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-foreground">Sharing mode</legend>
          {MODES.map(option => {
            const refusal = refusals[option.mode];
            return <label key={option.mode} className={`flex items-start gap-2 rounded-md border border-border p-2.5 ${refusal === null ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}>
              <input type="radio" name="share-mode" value={option.mode} checked={mode === option.mode} disabled={refusal !== null} onChange={() => setMode(option.mode)} className="mt-0.5" />
              <span>
                <span className="block font-medium text-foreground">{option.label}</span>
                <span className="block text-muted-foreground">{refusal ?? (option.mode === 'github' ? `Forces GitHub sign-in and verifies read access to ${view.repositories.join(', ')} (no GitSpace account needed).` : option.detail)}</span>
              </span>
            </label>;
          })}
        </fieldset>
        {mode === 'route' ? null : <div className="space-y-1">
          <label className="block text-xs font-medium text-foreground" htmlFor="service-share-ttl">Duration</label>
          {mode === 'public' ? (
            <select id="service-share-ttl" aria-label="Duration" className="min-h-10 w-full rounded-md bg-surface-3 px-3 text-caption" value={publicTtl} disabled={busy} onChange={event => setPublicTtl(Number(event.target.value))}>
              {PUBLIC_TTLS.map(option => <option key={option.seconds} value={option.seconds}>{option.label}</option>)}
            </select>
          ) : mode === 'link' ? (
            <select id="service-share-ttl" aria-label="Duration" className="min-h-10 w-full rounded-md bg-surface-3 px-3 text-caption" value={linkTtl} disabled={busy} onChange={event => setLinkTtl(Number(event.target.value))}>
              {LINK_TTLS.map(option => <option key={option.seconds} value={option.seconds}>{option.label}</option>)}
            </select>
          ) : (
            <select id="service-share-ttl" aria-label="Duration" className="min-h-10 w-full rounded-md bg-surface-3 px-3 text-caption" value={githubTtl === null ? 'none' : String(githubTtl)} disabled={busy} onChange={event => setGithubTtl(event.target.value === 'none' ? null : Number(event.target.value))}>
              {GITHUB_TTLS.map(option => <option key={option.label} value={option.seconds === null ? 'none' : String(option.seconds)}>{option.label}</option>)}
            </select>
          )}
        </div>}
        {mode === 'link' ? (
          <InputGroup><InputField index={0} label="Label (optional)" placeholder="PM demo" value={label} onChange={setLabel} /></InputGroup>
        ) : null}
        {mode === 'route' ? (
          <InputGroup><InputField index={0} label="Path" placeholder="/webhooks/stripe" value={path} onChange={setPath} /></InputGroup>
        ) : null}
      </div>}

      {view.shares.length > 0 ? <section aria-label="Active shares" className="space-y-2 border-t border-border pt-3 text-caption">
        <p className="text-xs font-medium text-muted-foreground">Active shares ({view.shares.length})</p>
        <ul className="space-y-1.5">
          {view.shares.map(share => <li key={share.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-1.5">
            <span className="flex flex-wrap items-center gap-1.5">
              <Badge size="compact" color={share.mode === 'public' || share.mode === 'route' ? 'orange' : 'blue'}>{shareBadgeText(share)}</Badge>
              <span className="text-muted-foreground">by {share.createdByName} · {share.expiresAt ? `expires ${new Date(share.expiresAt).toLocaleString()}` : 'no expiry'}</span>
            </span>
            {share.revocable ? <Button variant="ghost" size="compact" disabled={busy} onClick={() => revoke(share.id)}>Revoke</Button> : null}
          </li>)}
        </ul>
      </section> : null}

      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
      <DialogFooter>
        <Button variant="secondary" disabled={busy} onClick={onClose}>Close</Button>
        {created ? null : <Button variant="primary" loading={busy} disabled={busy || refusals[mode] !== null || (mode === 'route' && !path.trim())} onClick={create}>
          {ACTIONS[mode]}
        </Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** Inline sharing status and controls for a workspace service URL inside RuntimeServices. */
export function ServiceShareControls({ spaceId, url }: { spaceId: string; url: string }) {
  const hostname = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  const supported = Boolean(hostname && rpcClient.environment?.serviceShares);
  const [view, setView] = useState<ServiceSharesView | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    if (!supported) return;
    const result = await rpcClient.environment.serviceShares({ spaceId, hostname });
    if (result.status === 'ok') setView(result.value);
  }, [supported, spaceId, hostname]);

  useEffect(() => { void load(); }, [load]);

  if (!supported) return null;

  const shares = view?.shares ?? [];
  return <div className="flex flex-wrap items-center gap-1.5 pt-0.5" aria-label={`Sharing for ${hostname}`}>
    {shares.length === 0 ? (
      <Badge size="compact" color="gray">Private</Badge>
    ) : (
      shares.map(share => (
        <Badge key={share.id} size="compact" color={share.mode === 'public' ? 'orange' : 'blue'}>
          {shareBadgeText(share)}
        </Badge>
      ))
    )}
    <Button
      variant="ghost"
      size="compact"
      onClick={() => {
        if (!view) void load();
        setOpen(true);
      }}
    >
      {shares.length > 0 ? 'Manage sharing' : 'Share'}
    </Button>
    {open && view ? (
      <ShareServiceDialog
        spaceId={spaceId}
        hostname={hostname}
        view={view}
        onUpdated={setView}
        onClose={() => setOpen(false)}
      />
    ) : null}
  </div>;
}
