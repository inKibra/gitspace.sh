import { Badge, Button, useShape } from '@gitspace/ui';
import { ChevronDown, ChevronRight, RefreshCw01 } from '@untitledui/icons';
import { useContext, useMemo, useState, type ReactElement } from 'react';
import {
  analyzeCodemodeScript,
  type CodemodeAllow,
  type CodemodeChannelView,
  type CodemodeExplanation,
  type CodemodeFlowEdge,
  type CodemodeFlowNode,
  type CodemodeFlowNodeKind,
  type CodemodeStepReceipt,
} from '@gitspace/protocol/codemode-unit';
import { WORKSPACE_ACT_TEXT } from '@gitspace/protocol/workspace-acts';
import { useChangedLines } from '../code-colours.js';
import { formatRelativeTime } from '../relative-time.js';
import { AccountDirectoryContext } from '../useAccountDirectory.js';

const NODE_COLORS: Record<CodemodeFlowNodeKind, { stroke: string; fill: string; badge: 'gray' | 'blue' | 'amber' | 'green' | 'purple' }> = {
  trigger: { stroke: 'var(--color-border)', fill: 'var(--color-surface-2)', badge: 'gray' },
  logic: { stroke: 'var(--color-border)', fill: 'var(--color-surface-1)', badge: 'gray' },
  state: { stroke: 'var(--color-accent, #6366f1)', fill: 'var(--color-surface-2)', badge: 'blue' },
  timer: { stroke: '#d97706', fill: 'var(--color-surface-2)', badge: 'amber' },
  model: { stroke: '#7c3aed', fill: 'var(--color-surface-2)', badge: 'purple' },
  action: { stroke: '#16a34a', fill: 'var(--color-surface-2)', badge: 'green' },
  skip: { stroke: 'var(--color-border)', fill: 'var(--color-surface-1)', badge: 'gray' },
};

interface PositionedNode {
  node: CodemodeFlowNode;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Deterministic left-to-right layered layout for branching codemode graphs (<= 24 nodes). */
function layoutFlowGraph(nodes: readonly CodemodeFlowNode[], edges: readonly CodemodeFlowEdge[]): {
  positioned: PositionedNode[];
  byId: Map<string, PositionedNode>;
  width: number;
  height: number;
} {
  const depth = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const node of nodes) {
    depth.set(node.id, 0);
    outgoing.set(node.id, []);
    indegree.set(node.id, 0);
  }
  for (const edge of edges) {
    if (!depth.has(edge.from) || !depth.has(edge.to) || edge.from === edge.to) continue;
    outgoing.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  const queue = nodes.filter(n => (indegree.get(n.id) ?? 0) === 0).map(n => n.id);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const d = depth.get(id) ?? 0;
    for (const next of outgoing.get(id) ?? []) {
      if ((depth.get(next) ?? 0) < d + 1) depth.set(next, Math.min(d + 1, 8));
      queue.push(next);
    }
  }
  const columns = new Map<number, CodemodeFlowNode[]>();
  for (const node of nodes) {
    const col = depth.get(node.id) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(node);
    columns.set(col, list);
  }
  const colKeys = [...columns.keys()].sort((a, b) => a - b);
  const nodeW = 168;
  const nodeH = 52;
  const gapX = 52;
  const gapY = 22;
  const padX = 16;
  const padY = 16;
  const maxRows = Math.max(1, ...colKeys.map(k => columns.get(k)!.length));
  const totalH = padY * 2 + maxRows * nodeH + (maxRows - 1) * gapY;
  const totalW = padX * 2 + colKeys.length * nodeW + Math.max(0, colKeys.length - 1) * gapX;
  const positioned: PositionedNode[] = [];
  const byId = new Map<string, PositionedNode>();
  colKeys.forEach((col, colIdx) => {
    const list = columns.get(col)!;
    const colH = list.length * nodeH + (list.length - 1) * gapY;
    const startY = Math.round((totalH - colH) / 2);
    list.forEach((node, rowIdx) => {
      const item: PositionedNode = {
        node,
        x: padX + colIdx * (nodeW + gapX),
        y: startY + rowIdx * (nodeH + gapY),
        width: nodeW,
        height: nodeH,
      };
      positioned.push(item);
      byId.set(node.id, item);
    });
  });
  return { positioned, byId, width: Math.max(360, totalW), height: Math.max(110, totalH) };
}

function truncateLabel(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Simple line-level diff between active script and a proposed replacement script. */
function computeSimpleDiff(before: string, after: string): Array<{ kind: 'same' | 'add' | 'del'; line: string }> {
  const a = before.split('\n');
  const b = after.split('\n');
  const rows: Array<{ kind: 'same' | 'add' | 'del'; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      rows.push({ kind: 'same', line: a[i]! });
      i++;
      j++;
    } else if (j < b.length && !a.slice(i, i + 6).includes(b[j]!)) {
      rows.push({ kind: 'add', line: b[j]! });
      j++;
    } else if (i < a.length) {
      rows.push({ kind: 'del', line: a[i]! });
      i++;
    } else if (j < b.length) {
      rows.push({ kind: 'add', line: b[j]! });
      j++;
    }
  }
  return rows;
}

export interface CodemodeInspectorProps {
  code: string;
  allow: CodemodeAllow;
  /** The workspace whose values it uses, by name; absent for a workspace's own Space API. */
  workspace?: string | undefined;
  maxModelCalls: number;
  timeoutMs: number;
  explanation?: CodemodeExplanation | null;
  versionHash?: string | null;
  /** Optional active script to diff against when inspecting a pending proposal. */
  previousCode?: string | null;
  channels?: readonly CodemodeChannelView[];
  receipts?: readonly CodemodeStepReceipt[];
  activeNodeIds?: readonly string[];
  busy?: boolean;
  now?: number;
  onRefresh?(): void;
  onResetChannel?(channel: string): void;
  onFireTimer?(channel: string, key: string): void;
}

export function CodemodeInspector({
  code,
  allow,
  workspace,
  maxModelCalls,
  timeoutMs,
  explanation,
  versionHash,
  previousCode,
  channels = [],
  receipts = [],
  activeNodeIds = [],
  busy = false,
  now = Date.now(),
  onRefresh,
  onResetChannel,
  onFireTimer,
}: CodemodeInspectorProps): ReactElement {
  const shape = useShape();
  const [codeTab, setCodeTab] = useState<'script' | 'diff'>(previousCode && previousCode !== code ? 'diff' : 'script');
  const [expandedChannel, setExpandedChannel] = useState<string | null>(channels[0]?.channel ?? null);
  const [expandedReceipt, setExpandedReceipt] = useState<string | null>(null);
  const analysis = useMemo(() => analyzeCodemodeScript(code, allow), [code, allow]);
  const graph = useMemo(
    () => (explanation?.nodes.length ? layoutFlowGraph(explanation.nodes, explanation.edges) : null),
    [explanation],
  );
  const diffRows = useMemo(
    () => (previousCode && previousCode !== code ? computeSimpleDiff(previousCode, code) : null),
    [previousCode, code],
  );
  const draw = useChangedLines(previousCode ?? '', code, 'typescript');
  const activeSet = useMemo(() => {
    const ids = new Set(activeNodeIds);
    if (ids.size === 0 && receipts[0]?.branchNodeId) ids.add(receipts[0].branchNodeId);
    return ids;
  }, [activeNodeIds, receipts]);

  // Named as whoever looks at the card knows them.
  const known = useContext(AccountDirectoryContext)?.projects ?? [], read = allow.gitspace?.workspaces?.projects;
  const workspacesOf = read === undefined ? [] : read === 'this' ? ['this project'] : read === 'all' ? ['every project'] : read.map((id) => known.find((project) => project.id === id)?.name ?? 'a project you aren’t in');
  const capabilityPills: Array<{ label: string; color: 'gray' | 'blue' | 'amber' | 'green' | 'purple' }> = [
    { label: `models: ${allow.models}`, color: allow.models === 'none' ? 'gray' : 'purple' },
    { label: `github: ${allow.github}`, color: allow.github === 'none' ? 'gray' : 'blue' },
    ...(allow.board === 'read' ? [{ label: 'board: read', color: 'blue' as const }] : []),
    ...(allow.gitspace?.machines === 'read' ? [{ label: 'Reads machines, the team’s and yours', color: 'blue' as const }] : []),
    ...workspacesOf.map((whose) => ({ label: `Reads the workspaces of ${whose}`, color: allow.gitspace?.workspaces?.projects === 'this' ? 'blue' as const : 'amber' as const })),
    ...(allow.gitspace?.workspaces?.lastMessages ? [{ label: 'Reads the start of their last messages', color: 'blue' as const }] : []),
    ...Object.keys(allow.gitspace?.show ?? {}).map((route) => ({ label: `${route} shows each person the workspaces they may see`, color: 'blue' as const })),
    ...(allow.gitspace?.act ?? []).map((act) => ({ label: `Can ${WORKSPACE_ACT_TEXT[act]}`, color: 'green' as const })),
    ...(allow.gitspace?.scripts ?? []).map((script) => ({ label: `Can run ${script}`, color: 'green' as const })),
    { label: `workspaces: ${allow.workspaces}`, color: allow.workspaces === 'none' ? 'gray' : 'green' },
    { label: `artifacts: ${allow.artifacts}`, color: allow.artifacts === 'none' ? 'gray' : 'blue' },
    ...(allow.webSearch ? [{ label: 'webSearch', color: 'blue' as const }] : []),
    ...(allow.webFetch ? allow.webFetchHosts?.map((host) => ({ label: `Reaches ${host}`, color: 'blue' as const })) ?? [{ label: 'Reaches any public address', color: 'amber' as const }] : []),
    ...(allow.generateImage ? [{ label: 'generateImage', color: 'purple' as const }] : []),
    // A badge doesn't wrap, so each host and each value has its own: none is cut off where the card is narrow.
    ...([['Writes', allow.data?.write], ['Reads', allow.data?.read]] as const).flatMap(([verb, names]) =>
      (names ?? []).map((name) => ({ label: `${verb} ${name}${workspace === undefined ? '' : ` in ${workspace}`}`, color: verb === 'Writes' ? 'green' as const : 'blue' as const }))),
    ...Object.entries(allow.data?.show ?? {}).map(([route, names]) => ({ label: `${route} shows ${names.join(', ')}`, color: 'blue' as const })),
    { label: `max ${maxModelCalls} model calls`, color: 'gray' },
    { label: `timeout ${Math.round(timeoutMs / 1000)}s`, color: 'gray' },
  ];

  return <div className="flex min-w-0 flex-col gap-3">
    <div className={`${shape.container} flex flex-col gap-2 border border-border bg-surface-1 p-3`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge size="compact" color={analysis.ok ? 'green' : 'red'}>
            {analysis.ok ? 'Static check passed' : `${analysis.violations.length} static ${analysis.violations.length === 1 ? 'error' : 'errors'}`}
          </Badge>
          {versionHash ? <span className="font-mono text-caption text-muted-foreground" title={versionHash}>hash {versionHash.slice(0, 14)}</span> : null}
          {analysis.usedCapabilities.length ? <span className="text-caption text-muted-foreground">calls: <span className="font-mono">{analysis.usedCapabilities.join(', ')}</span></span> : null}
        </div>
        {onRefresh ? <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={onRefresh}><RefreshCw01 width={13} height={13} strokeWidth={1.75} />Refresh</Button> : null}
      </div>
      {explanation?.summary ? <p className="text-body text-foreground [overflow-wrap:anywhere]">{explanation.summary}</p> : null}
      <div className="flex flex-wrap gap-1.5">
        {capabilityPills.map(pill => <Badge key={pill.label} size="compact" color={pill.color}>{pill.label}</Badge>)}
      </div>
      {!analysis.ok ? <ul role="alert" className="flex flex-col gap-1 rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-caption text-destructive">
        {analysis.violations.map(v => <li key={`${v.code}:${v.message}`}>{v.message}</li>)}
      </ul> : null}
    </div>

    {graph ? <section className={`${shape.container} flex flex-col gap-2 border border-border bg-surface-1 p-3`}>
      <div className="flex items-center justify-between gap-2">
        <strong className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">Branching flow</strong>
        <span className="text-caption text-muted-foreground">{explanation!.nodes.length} steps · {explanation!.edges.length} branches</span>
      </div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${graph.width} ${graph.height}`} className="block max-w-full" style={{ minWidth: Math.min(graph.width, 520), height: 'auto' }} role="img" aria-label="Codemode branching logic graph">
          <defs>
            <marker id="cm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="currentColor" opacity="0.55" />
            </marker>
          </defs>
          {explanation!.edges.map((edge, idx) => {
            const from = graph.byId.get(edge.from);
            const to = graph.byId.get(edge.to);
            if (!from || !to) return null;
            const x1 = from.x + from.width;
            const y1 = from.y + from.height / 2;
            const x2 = to.x;
            const y2 = to.y + to.height / 2;
            const midX = Math.round((x1 + x2) / 2);
            const midY = Math.round((y1 + y2) / 2) - 5;
            const highlighted = activeSet.has(edge.from) && activeSet.has(edge.to);
            return <g key={`${edge.from}-${edge.to}-${idx}`} className="text-muted-foreground">
              <path
                d={`M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke={highlighted ? '#16a34a' : 'currentColor'}
                strokeOpacity={highlighted ? 1 : 0.45}
                strokeWidth={highlighted ? 2 : 1.3}
                markerEnd="url(#cm-arrow)"
              />
              {edge.label ? <text x={midX} y={midY} textAnchor="middle" fontSize="10" fill="currentColor" opacity="0.85">{truncateLabel(edge.label, 22)}</text> : null}
            </g>;
          })}
          {graph.positioned.map(({ node, x, y, width, height }) => {
            const palette = NODE_COLORS[node.kind];
            const active = activeSet.has(node.id);
            return <g key={node.id}>
              <rect
                x={x}
                y={y}
                width={width}
                height={height}
                rx={8}
                fill={palette.fill}
                stroke={active ? '#16a34a' : palette.stroke}
                strokeWidth={active ? 2.2 : 1.25}
              />
              <text x={x + 10} y={y + 19} fontSize="11.5" fontWeight="600" fill="currentColor">{truncateLabel(node.label, 23)}</text>
              <text x={x + 10} y={y + 36} fontSize="10" fill="currentColor" opacity="0.65">{truncateLabel(node.detail ?? node.kind, 26)}</text>
            </g>;
          })}
        </svg>
      </div>
    </section> : null}

    <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
      {explanation?.pseudocode.length ? <section className={`${shape.container} flex min-w-0 flex-col gap-2 border border-border bg-surface-1 p-3`}>
        <strong className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">Pseudocode</strong>
        <ol className="flex flex-col gap-1.5 text-caption text-foreground">
          {explanation.pseudocode.map((step, index) => <li key={index} className="flex gap-2">
            <span className="shrink-0 font-mono text-muted-foreground tabular-nums">{index + 1}.</span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{step.replace(/^\s*\d+[.)]\s+/u, '')}</span>
          </li>)}
        </ol>
      </section> : null}

      {code !== '' || diffRows ? <section className={`${shape.container} flex min-w-0 flex-col gap-2 border border-border bg-surface-1 p-3 ${explanation?.pseudocode.length ? '' : 'lg:col-span-2'}`}>
        <div className="flex items-center justify-between gap-2">
          <strong className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">Isolate script</strong>
          {diffRows ? <div className="flex items-center gap-1">
            <Button variant={codeTab === 'diff' ? 'primary' : 'ghost'} size="compact" type="button" onClick={() => setCodeTab('diff')}>Diff vs active</Button>
            <Button variant={codeTab === 'script' ? 'primary' : 'ghost'} size="compact" type="button" onClick={() => setCodeTab('script')}>Full script</Button>
          </div> : null}
        </div>
        {codeTab === 'diff' && diffRows ? <pre className="max-h-64 overflow-auto rounded bg-surface-2 p-2.5 font-mono text-[11px] leading-relaxed">
          {diffRows.map((row, idx) => <div key={idx} className={`text-foreground ${row.kind === 'add' ? 'bg-emerald-500/15' : row.kind === 'del' ? 'bg-red-500/15' : ''}`}>
            <span className="mr-2 select-none opacity-60">{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}</span>{draw(row.line)}
          </div>)}
        </pre> : <pre className="max-h-64 overflow-auto rounded bg-surface-2 p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
          {code.split('\n').map((line, idx) => <div key={idx} className="flex gap-2.5">
            <span className="w-6 shrink-0 select-none text-right text-muted-foreground tabular-nums">{idx + 1}</span>
            <span className="min-w-0 whitespace-pre">{draw(line)}</span>
          </div>)}
        </pre>}
      </section> : null}
    </div>

    {channels.length > 0 ? <section className={`${shape.container} flex flex-col gap-2 border border-border bg-surface-1 p-3`}>
      <div className="flex items-center justify-between gap-2">
        <strong className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">Live state by channel</strong>
        <div className="flex items-center gap-2">
          <span className="text-caption text-muted-foreground tabular-nums">{channels.length} {channels.length === 1 ? 'channel' : 'channels'}</span>
          {channels.length > 1 && onResetChannel ? <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={() => onResetChannel('*')}>Clear all</Button> : null}
        </div>
      </div>
      <ul className="flex flex-col divide-y divide-border rounded border border-border bg-surface-2">
        {channels.map(ch => {
          const open = expandedChannel === ch.channel;
          const Chevron = open ? ChevronDown : ChevronRight;
          return <li key={ch.channel} className="flex flex-col gap-2 px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" onClick={() => setExpandedChannel(open ? null : ch.channel)} className="flex min-w-0 items-center gap-1.5 text-left text-caption font-medium text-foreground hover:opacity-80">
                <Chevron width={13} height={13} strokeWidth={1.75} className="shrink-0 text-muted-foreground" />
                <span className="font-mono">{ch.channel}</span>
                {ch.timers.length ? <Badge size="compact" color="amber">{ch.timers.length} {ch.timers.length === 1 ? 'timer' : 'timers'}</Badge> : null}
                {ch.summary ? <span className="truncate text-muted-foreground">{ch.summary}</span> : null}
              </button>
              <div className="flex items-center gap-1.5">
                <span className="text-caption text-muted-foreground tabular-nums">{formatRelativeTime(new Date(ch.updatedAt), now)}</span>
                {onResetChannel ? <Button variant="ghost" size="compact" type="button" disabled={busy} onClick={() => onResetChannel(ch.channel)}>Reset state</Button> : null}
              </div>
            </div>
            {ch.timers.length > 0 ? <div className="flex flex-wrap items-center gap-2 pl-5">
              {ch.timers.map(timer => <div key={timer.key} className="inline-flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-caption">
                <span className="font-mono font-medium">{timer.key}</span>
                <span className="text-muted-foreground">fires {formatRelativeTime(new Date(timer.fireAt), now)}</span>
                {onFireTimer ? <button type="button" disabled={busy} onClick={() => onFireTimer(ch.channel, timer.key)} className="font-medium text-foreground underline hover:opacity-80">Fire now</button> : null}
              </div>)}
            </div> : null}
            {open ? <pre className="max-h-48 overflow-auto rounded bg-surface-1 p-2 font-mono text-[11px] text-foreground">{JSON.stringify(ch.state, null, 2)}</pre> : null}
          </li>;
        })}
      </ul>
    </section> : null}

    {receipts.length > 0 ? <section className={`${shape.container} flex flex-col gap-2 border border-border bg-surface-1 p-3`}>
      <div className="flex items-center justify-between gap-2">
        <strong className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">Recent step receipts</strong>
        <span className="text-caption text-muted-foreground tabular-nums">{receipts.length} shown</span>
      </div>
      <ul className="flex flex-col divide-y divide-border rounded border border-border bg-surface-2">
        {receipts.slice(0, 15).map(receipt => {
          const open = expandedReceipt === receipt.id;
          const hasCalls = receipt.calls.length > 0;
          const Chevron = open ? ChevronDown : ChevronRight;
          return <li key={receipt.id} className="flex flex-col gap-1.5 px-3 py-2 text-caption">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                disabled={!hasCalls}
                onClick={() => hasCalls && setExpandedReceipt(open ? null : receipt.id)}
                className="flex min-w-0 flex-wrap items-center gap-1.5 text-left disabled:cursor-default enabled:hover:opacity-80"
              >
                {hasCalls ? <Chevron width={12} height={12} strokeWidth={1.75} className="shrink-0 text-muted-foreground" /> : null}
                <Badge size="compact" color={receipt.outcome === 'failed' ? 'red' : receipt.outcome === 'acted' || receipt.outcome === 'responded' ? 'green' : receipt.outcome === 'debounced' ? 'amber' : 'gray'}>{receipt.outcome}</Badge>
                <span className="font-mono text-foreground">{receipt.channel}</span>
                <span className="text-muted-foreground">{receipt.trigger}</span>
                <span className="min-w-0 truncate text-foreground">{receipt.summary}</span>
              </button>
              <div className="flex shrink-0 items-center gap-2 text-muted-foreground tabular-nums">
                {receipt.modelCalls > 0 ? <span>{receipt.modelCalls} llm</span> : null}
                <span>{Math.round(receipt.durationMs)}ms</span>
                <span>{formatRelativeTime(new Date(receipt.at), now)}</span>
              </div>
            </div>
            {open && hasCalls ? <ul className="ml-4 flex flex-col gap-1 rounded bg-surface-1 p-2 font-mono text-[11px]">
              {receipt.calls.map((call, idx) => <li key={idx} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 truncate text-foreground">
                  <span className={call.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}>{call.ok ? '✓' : '✕'}</span>{' '}
                  {call.capability}{call.detail ? <span className="text-muted-foreground"> · {call.detail}</span> : null}
                </span>
                <span className="shrink-0 text-muted-foreground tabular-nums">{Math.round(call.durationMs)}ms</span>
              </li>)}
            </ul> : null}
          </li>;
        })}
      </ul>
    </section> : null}
  </div>;
}
