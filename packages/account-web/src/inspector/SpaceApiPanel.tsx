import { Badge, Button, useShape } from '@gitspace/ui';
import { Key01, Play, RefreshCw01 } from '@untitledui/icons';
import { useState, type ReactElement } from 'react';
import { useResultQuery } from 'result-rpc/react';
import type { SpaceApiDryRunResponse, SpaceApiOidcTokenGrant } from '@gitspace/protocol/codemode-unit';
import { rpcClient } from '../rpc-client.js';
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import { useLiveChanges } from '../live-notices.js';
import { useEventRefresh } from '../SynchronizationProvider.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { CodemodeInspector } from '../codemode/CodemodeInspector.js';
import { SectionTitle } from './inspector-shared.js';

export interface SpaceApiPanelProps {
  projectId: string;
  spaceId: string;
}

/** Singleton Hosted Codemode API (`space_api`) panel shown inside the Workspace Inspector's Services surface. */
export function SpaceApiPanel({ projectId, spaceId }: SpaceApiPanelProps): ReactElement {
  const shape = useShape();
  const query = useResultQuery(rpcClient.spaceApi.get, { projectId, spaceId });
  useEventRefresh(useLiveChanges(workspaceLiveKey(spaceId, 'space-api', projectId)), () => query.refetch());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [minted, setMinted] = useState<SpaceApiOidcTokenGrant | null>(null);
  const [subject, setSubject] = useState('local-app');
  const [testRoute, setTestRoute] = useState('/status');
  const [testMethod, setTestMethod] = useState<'GET' | 'POST'>('POST');
  const [testChannel, setTestChannel] = useState('default');
  const [testBody, setTestBody] = useState('{}');
  const [testResult, setTestResult] = useState<SpaceApiDryRunResponse | null>(null);

  const data = query.state === 'success' ? query.value : null;
  const view = data?.view ?? null;
  const active = view?.active ?? null;
  const proposal = view?.proposal ?? null;
  const now = Date.now();

  const runAction = async (label: string, work: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await query.refetch();
    } catch (cause) {
      setError(rpcErrorMessage(cause, label));
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = () => {
    if (!proposal) return;
    void runAction('Approve Space API', async () => {
      const res = await rpcClient.spaceApi.approve({ projectId, spaceId, versionHash: proposal.versionHash });
      if (res.status === 'error') throw res.error;
    });
  };

  const handleDecline = () => {
    void runAction('Decline Space API proposal', async () => {
      const res = await rpcClient.spaceApi.decline({ projectId, spaceId });
      if (res.status === 'error') throw res.error;
    });
  };

  const handleDisable = () => {
    void runAction('Disable Space API', async () => {
      const res = await rpcClient.spaceApi.disable({ projectId, spaceId });
      if (res.status === 'error') throw res.error;
    });
  };

  const handleResetChannel = (channel: string) => {
    void runAction(`Reset channel ${channel}`, async () => {
      const res = await rpcClient.spaceApi.resetChannel({ projectId, spaceId, channel });
      if (res.status === 'error') throw res.error;
    });
  };

  const handleMintOidc = () => {
    void runAction('Mint OIDC JWT', async () => {
      const res = await rpcClient.spaceApi.mintOidcToken({ projectId, spaceId, subject: subject.trim() || 'local-app', ttlSeconds: 900 });
      if (res.status === 'error') throw res.error;
      setMinted(res.value);
    });
  };

  const handleRotateKeys = () => {
    void runAction('Rotate OIDC keys', async () => {
      const res = await rpcClient.spaceApi.rotateOidcKeys({ projectId, spaceId });
      if (res.status === 'error') throw res.error;
      setMinted(null);
    });
  };

  const handleDryRun = () => {
    const draft = proposal?.draft ?? active;
    if (!draft) return;
    void runAction('Dry-run Space API', async () => {
      let parsedBody: unknown = null;
      if (testBody.trim()) {
        try { parsedBody = JSON.parse(testBody); } catch { parsedBody = testBody; }
      }
      const res = await rpcClient.spaceApi.test({
        projectId,
        spaceId,
        draft,
        request: {
          route: testRoute.startsWith('/') ? testRoute : `/${testRoute}`,
          method: testMethod,
          channel: testChannel.trim() || 'default',
          ...(testMethod === 'GET' ? {} : { body: parsedBody as never }),
        },
      });
      if (res.status === 'error') throw res.error;
      setTestResult(res.value);
    });
  };

  return <section className="flex flex-col gap-3 border-t border-border p-4" aria-label="Space API">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <SectionTitle>Space API (Hosted Codemode)</SectionTitle>
        {view?.enabled && active ? <Badge size="compact" color="green">Active</Badge>
          : active ? <Badge size="compact" color="gray">Disabled</Badge>
            : <Badge size="compact" color="gray">Not configured</Badge>}
        {proposal ? <Badge size="compact" color="amber">Proposal pending</Badge> : null}
      </div>
      <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={() => void query.refetch()}>
        <RefreshCw01 width={13} height={13} strokeWidth={1.75} />Refresh
      </Button>
    </div>

    {error ? <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive">{error}</p> : null}

    {!active && !proposal ? <div className={`${shape.container} flex flex-col gap-1.5 border border-border bg-surface-1 p-3 text-caption text-muted-foreground`}>
      <p>No Space API is installed on this workspace yet.</p>
      <p>Ask the workspace agent to propose one with <span className="font-mono text-foreground">tools.space_api({'{ method: "propose", ... }'})</span> — it gives local apps and Playwright runners a zero-API-key, ES256 OIDC-authenticated endpoint backed by the project inference profile and Durable Object SQLite state.</p>
      {data ? <p className="break-all font-mono text-[11px] text-foreground">GITSPACE_SPACE_API_URL={data.apiUrl}</p> : null}
    </div> : null}

    {proposal ? <div className={`${shape.container} flex flex-col gap-3 border border-amber-500/40 bg-amber-500/5 p-3`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <strong className="text-body font-semibold text-foreground">Pending proposal · {proposal.draft.description}</strong>
          <span className="text-caption text-muted-foreground">Proposed by {proposal.proposedBy} · {proposal.reason}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" size="compact" type="button" disabled={busy} onClick={handleApprove}>Approve & activate</Button>
          <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={handleDecline}>Decline</Button>
        </div>
      </div>
      <CodemodeInspector
        code={proposal.draft.code}
        previousCode={active?.code ?? null}
        allow={proposal.draft.allow}
        maxModelCalls={proposal.draft.maxModelCalls}
        timeoutMs={proposal.draft.timeoutMs}
        explanation={proposal.draft.explanation}
        versionHash={proposal.versionHash}
        busy={busy}
        now={now}
      />
    </div> : null}

    {active && data ? <div className="flex flex-col gap-3">
      <div className={`${shape.container} flex flex-col gap-2 border border-border bg-surface-1 p-3 text-caption`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className="text-body font-semibold text-foreground">{active.description}</strong>
          <div className="flex flex-wrap items-center gap-2">
            <Badge size="compact" color="blue">visibility: {active.visibility}</Badge>
            {active.routes.map((route: string) => <Badge key={route} size="compact" color="gray">{route}</Badge>)}
            {view?.enabled ? <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={handleDisable}>Disable</Button> : null}
          </div>
        </div>
        <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-[11px]">
          <dt className="text-muted-foreground">Endpoint</dt><dd className="truncate text-foreground">{data.apiUrl}</dd>
          <dt className="text-muted-foreground">OIDC Discovery</dt><dd className="truncate text-foreground">{data.oidcDiscoveryUrl}</dd>
          <dt className="text-muted-foreground">OIDC Token URL</dt><dd className="truncate text-foreground">{data.oidcTokenUrl}</dd>
        </dl>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <input
            type="text"
            value={subject}
            onChange={e => setSubject(e.target.value)}
            aria-label="OIDC service subject"
            placeholder="service name"
            className="w-36 rounded border border-border bg-surface-2 px-2 py-1 font-mono text-caption text-foreground"
          />
          <Button variant="secondary" size="compact" type="button" disabled={busy} onClick={handleMintOidc}>
            <Key01 width={13} height={13} strokeWidth={1.75} />Mint 15m OIDC JWT
          </Button>
          <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={handleRotateKeys}>Rotate ES256 keys</Button>
        </div>
        {minted ? <pre className="max-h-36 overflow-auto rounded bg-surface-2 p-2 font-mono text-[11px] text-foreground">{active.routes[0] === undefined
          ? `curl ${minted.apiUrl}${Object.keys(active.allow.data?.show ?? {})[0] ?? ''} \\\n  -H "Authorization: Bearer ${minted.token}"`
          : `curl -X POST ${minted.apiUrl}${active.routes[0]} \\\n  -H "Authorization: Bearer ${minted.token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{}'`}</pre> : null}
      </div>

      <CodemodeInspector
        code={active.code}
        allow={active.allow}
        maxModelCalls={active.maxModelCalls}
        timeoutMs={active.timeoutMs}
        explanation={active.explanation}
        versionHash={view?.versionHash ?? null}
        channels={view?.channels ?? []}
        receipts={data.receipts ?? []}
        busy={busy}
        now={now}
        onRefresh={() => void query.refetch()}
        onResetChannel={handleResetChannel}
      />
    </div> : null}

    {(proposal || active) ? <div className={`${shape.container} flex flex-col gap-2 border border-border bg-surface-1 p-3`}>
      <strong className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">Dry-run tester (shadow state, no live writes)</strong>
      <div className="flex flex-wrap items-center gap-2">
        <select value={testMethod} onChange={e => setTestMethod(e.target.value as 'GET' | 'POST')} aria-label="HTTP method" className="rounded border border-border bg-surface-2 px-2 py-1 font-mono text-caption text-foreground">
          <option value="POST">POST</option>
          <option value="GET">GET</option>
        </select>
        <input type="text" value={testRoute} onChange={e => setTestRoute(e.target.value)} aria-label="Route" placeholder="/score-source" className="min-w-[10rem] flex-1 rounded border border-border bg-surface-2 px-2 py-1 font-mono text-caption text-foreground" />
        <input type="text" value={testChannel} onChange={e => setTestChannel(e.target.value)} aria-label="Channel" placeholder="channel" className="w-32 rounded border border-border bg-surface-2 px-2 py-1 font-mono text-caption text-foreground" />
        <Button variant="secondary" size="compact" type="button" disabled={busy} onClick={handleDryRun}><Play width={13} height={13} strokeWidth={1.75} />Dry-run</Button>
      </div>
      {testMethod !== 'GET' ? <textarea value={testBody} onChange={e => setTestBody(e.target.value)} rows={2} aria-label="JSON body" className="w-full rounded border border-border bg-surface-2 p-2 font-mono text-[11px] text-foreground" /> : null}
      {testResult ? <div className="flex flex-col gap-1 rounded bg-surface-2 p-2 font-mono text-[11px]">
        <div className="flex items-center gap-2">
          <Badge size="compact" color={testResult.ok ? 'green' : 'red'}>HTTP {testResult.status}</Badge>
          <span className="text-muted-foreground">{testResult.summary} · {testResult.modelCalls} llm · {Math.round(testResult.durationMs)}ms</span>
        </div>
        {testResult.error ? <span className="text-destructive">{testResult.error}</span> : null}
        <pre className="max-h-40 overflow-auto text-foreground">{JSON.stringify({ response: testResult.response, state: testResult.state, timerKey: testResult.timerKey }, null, 2)}</pre>
      </div> : null}
    </div> : null}
  </section>;
}
