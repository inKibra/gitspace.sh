import { useMemo, useState } from 'react';
import type { z } from 'zod';
import { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import { Badge, Button, badgeColors, useShape } from '@gitspace/ui';
import { ChevronDown, ChevronRight, Zap } from '@untitledui/icons';
import {
  ArrowDefs,
  IsoCylinder,
  IsoEdge,
  IsoHexDrum,
  IsoLabelPill,
  IsoPrism,
  IsoScreenSlab,
  ProjectionsCanvas,
  TsSyntax,
  ViewModeToggle,
  elbowPathH,
  elbowPathV,
  layoutDagLayers,
  type ProjectionViewMode,
} from './isoPrimitives.js';

type ArchProps = z.output<typeof gitspaceUiCatalog.components.ArchitectureMap.props>;
type ApiDiffProps = z.output<typeof gitspaceUiCatalog.components.ApiDiff.props>;
type DepDiffProps = z.output<typeof gitspaceUiCatalog.components.DepDiff.props>;
type PipelineDagProps = z.output<typeof gitspaceUiCatalog.components.PipelineDag.props>;
type ServiceWiringProps = z.output<typeof gitspaceUiCatalog.components.ServiceWiringDiff.props>;

// ── 1. ArchitectureMapView (Toggleable Isometric 3D ↔ Flat 2D with 6 Distinct Package Shapes) ──

type ArchKind = ArchProps['nodes'][number]['kind'];

const ARCH_KIND_META: Record<ArchKind, { label: string; shapeLabel: string; color: keyof typeof badgeColors }> = {
  app: { label: 'Frontend App', shapeLabel: 'Screen Slab', color: 'violet' },
  service: { label: 'Service', shapeLabel: 'Server Tower', color: 'blue' },
  worker: { label: 'Worker / Queue', shapeLabel: 'Hex Drum', color: 'green' },
  library: { label: 'Library', shapeLabel: 'Stacked Wafer', color: 'amber' },
  data: { label: 'Database / Store', shapeLabel: '3D Cylinder', color: 'teal' },
  external: { label: 'External Pkg', shapeLabel: 'Dashed Crate', color: 'gray' },
};

function FlatKindGlyph({ kind, color }: { kind: ArchKind; color: string }) {
  if (kind === 'app') return <g transform="translate(10,10)"><rect width="14" height="10" rx="2" fill="none" stroke={color} strokeWidth="1.2" /><line x1="0" y1="3.5" x2="14" y2="3.5" stroke={color} strokeWidth="1" /></g>;
  if (kind === 'service') return <g transform="translate(10,9)"><rect width="12" height="12" rx="1.5" fill="none" stroke={color} strokeWidth="1.2" /><line x1="2.5" y1="4" x2="9.5" y2="4" stroke={color} strokeWidth="1" /><line x1="2.5" y1="8" x2="9.5" y2="8" stroke={color} strokeWidth="1" /></g>;
  if (kind === 'worker') return <g transform="translate(10,9)"><polygon points="6,0 12,3 12,9 6,12 0,9 0,3" fill="none" stroke={color} strokeWidth="1.2" /><circle cx="6" cy="6" r="2" fill={color} /></g>;
  if (kind === 'library') return <g transform="translate(10,9)"><polygon points="6,1 12,4 6,7 0,4" fill="none" stroke={color} strokeWidth="1.1" /><polyline points="0,7.5 6,10.5 12,7.5" fill="none" stroke={color} strokeWidth="1.1" /></g>;
  if (kind === 'data') return <g transform="translate(10,9)"><ellipse cx="6" cy="2.5" rx="5.5" ry="2.2" fill="none" stroke={color} strokeWidth="1.2" /><path d="M 0.5 2.5 V 9.5 C 0.5 10.8 11.5 10.8 11.5 9.5 V 2.5" fill="none" stroke={color} strokeWidth="1.2" /></g>;
  return <g transform="translate(10,9)"><rect width="11" height="11" rx="2" fill="none" stroke={color} strokeWidth="1.1" strokeDasharray="2.5 2" /></g>;
}

export function ArchitectureMapView({ title, defaultView, nodes, edges }: ArchProps) {
  const shape = useShape();
  const [view, setView] = useState<ProjectionViewMode>(defaultView ?? 'isometric');
  const [diffMode, setDiffMode] = useState<'diff' | 'before' | 'after'>('diff');
  const [changesOnly, setChangesOnly] = useState(false);
  const [kindFilter, setKindFilter] = useState<ArchKind | null>(null);
  const [selectedId, setSelectedId] = useState<string>(() => nodes.find((n) => n.status && n.status !== 'same')?.id ?? nodes[0]!.id);

  const visibleNodes = useMemo(() => nodes.filter((n) => {
    const st = n.status ?? 'same';
    if (diffMode === 'before' && st === 'added') return false;
    if (diffMode === 'after' && st === 'removed') return false;
    return true;
  }), [nodes, diffMode]);

  const visibleSet = useMemo(() => new Set(visibleNodes.map((n) => n.id)), [visibleNodes]);
  const visibleEdges = useMemo(() => edges.filter((e) => {
    if (!visibleSet.has(e.from) || !visibleSet.has(e.to)) return false;
    const st = e.status ?? 'same';
    if (diffMode === 'before' && st === 'added') return false;
    if (diffMode === 'after' && st === 'removed') return false;
    return true;
  }), [edges, visibleSet, diffMode]);

  const { layers } = useMemo(
    () => layoutDagLayers(visibleNodes.map((n) => n.id), visibleEdges),
    [visibleNodes, visibleEdges],
  );
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const changedIds = useMemo(() => {
    const s = new Set<string>();
    for (const n of visibleNodes) if ((n.status ?? 'same') !== 'same') s.add(n.id);
    for (const e of visibleEdges) if ((e.status ?? 'same') !== 'same') { s.add(e.from); s.add(e.to); }
    return s;
  }, [visibleNodes, visibleEdges]);

  const presentKinds = useMemo(() => {
    const set = new Set(nodes.map((n) => n.kind));
    return (Object.keys(ARCH_KIND_META) as ArchKind[]).filter((k) => set.has(k));
  }, [nodes]);

  const maxRows = Math.max(1, ...layers.map((l) => l.length));
  const cols = Math.max(1, layers.length);

  // Automatic coordinates for both Flat 2D and Isometric 3D
  const flatCoords = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((col, cIdx) => {
      const colH = col.length * 116;
      const startY = 24 + Math.max(0, (maxRows * 116 - colH) / 2);
      col.forEach((id, rIdx) => m.set(id, { x: 24 + cIdx * 230, y: startY + rIdx * 116 }));
    });
    return m;
  }, [layers, maxRows]);

  const isoCoords = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((col, cIdx) => {
      const colH = col.length * 136;
      const startY = 92 + Math.max(0, (maxRows * 136 - colH) / 2);
      col.forEach((id, rIdx) => {
        m.set(id, {
          x: 118 + cIdx * 212 + (rIdx % 2) * 26,
          y: startY + rIdx * 136 - (cIdx % 2) * 14,
        });
      });
    });
    return m;
  }, [layers, maxRows]);

  const isoW = Math.max(620, 220 + (cols - 1) * 212 + 40);
  const isoH = Math.max(300, 140 + maxRows * 136);
  const flatW = Math.max(620, 220 + (cols - 1) * 230);
  const flatH = Math.max(240, 48 + maxRows * 116);

  const isNodeDim = (n: ArchProps['nodes'][number]) => Boolean((kindFilter && n.kind !== kindFilter) || (changesOnly && !changedIds.has(n.id)));
  const isEdgeDim = (e: ArchProps['edges'][number]) => Boolean((changesOnly && (e.status ?? 'same') === 'same') || (kindFilter && nodeById.get(e.from)?.kind !== kindFilter && nodeById.get(e.to)?.kind !== kindFilter));

  const selected = nodeById.get(selectedId) ?? visibleNodes[0] ?? nodes[0]!;
  const addedNodes = nodes.filter((n) => n.status === 'added').length;
  const removedNodes = nodes.filter((n) => n.status === 'removed').length;
  const addedEdges = edges.filter((e) => e.status === 'added').length;
  const removedEdges = edges.filter((e) => e.status === 'removed').length;

  return (
    <figure data-block-type="ArchitectureMap" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          {addedNodes > 0 ? <Badge size="compact" color="green">+{addedNodes} added</Badge> : null}
          {removedNodes > 0 ? <Badge size="compact" color="red">−{removedNodes} removed</Badge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ViewModeToggle view={view} onChange={setView} />
          <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5 text-[11px]">
            {(['diff', 'before', 'after'] as const).map((m) => (
              <button key={m} type="button" onClick={() => setDiffMode(m)} className={`rounded px-2 py-0.5 capitalize transition ${diffMode === m ? 'bg-surface-1 font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
                {m}
              </button>
            ))}
          </div>
          <Button type="button" size="compact" variant={changesOnly ? 'primary' : 'secondary'} onClick={() => setChangesOnly((v) => !v)}>
            {changesOnly ? 'Changes only' : 'Changes | All'}
          </Button>
        </div>
      </figcaption>

      <div className="flex flex-wrap items-center gap-1.5">
        {presentKinds.map((k) => {
          const meta = ARCH_KIND_META[k];
          return (
            <button
              key={k}
              type="button"
              onClick={() => setKindFilter(kindFilter === k ? null : k)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] transition ${kindFilter === k ? 'border-foreground/40 bg-surface-2 font-semibold text-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`}
            >
              <span className="size-2 rounded-full" style={{ background: badgeColors[meta.color] }} />
              {meta.label} <span className="opacity-65">({meta.shapeLabel})</span>
            </button>
          );
        })}
      </div>

      <ProjectionsCanvas
        footer={
          <>
            <span>{nodes.length} nodes {addedNodes > 0 ? <span style={{ color: badgeColors.green }}>+{addedNodes}</span> : null} {removedNodes > 0 ? <span style={{ color: badgeColors.red }}>−{removedNodes}</span> : null}</span>
            <span>·</span>
            <span>{edges.length} edges {addedEdges > 0 ? <span style={{ color: badgeColors.green }}>+{addedEdges}</span> : null} {removedEdges > 0 ? <span style={{ color: badgeColors.red }}>−{removedEdges}</span> : null}</span>
            <span className="ml-auto text-foreground/80">View: {view === 'isometric' ? 'Isometric 3D' : 'Flat 2D'}</span>
          </>
        }
      >
        {view === 'isometric' ? (
          <svg viewBox={`0 0 ${isoW} ${isoH}`} className="block h-auto w-full min-w-[600px]">
            <ArrowDefs prefix="archiso" />
            {visibleEdges.map((edge, idx) => {
              const p1 = isoCoords.get(edge.from);
              const p2 = isoCoords.get(edge.to);
              if (!p1 || !p2) return null;
              const st = diffMode === 'diff' ? (edge.status ?? 'same') : 'same';
              const d = elbowPathH(p1.x + 48, p1.y, p2.x - 52, p2.y);
              return <IsoEdge key={`${edge.from}-${edge.to}-${idx}`} markerPrefix="archiso" status={st} d={d} dimmed={isEdgeDim(edge)} />;
            })}

            {[...visibleNodes]
              .sort((a, b) => (isoCoords.get(a.id)?.y ?? 0) - (isoCoords.get(b.id)?.y ?? 0))
              .map((node) => {
                const p = isoCoords.get(node.id);
                if (!p) return null;
                const st = diffMode === 'diff' ? (node.status ?? 'same') : 'same';
                const kindMeta = ARCH_KIND_META[node.kind];
                const stroke = badgeColors[kindMeta.color];
                const sub = st === 'added' ? `⊕ Added · ${kindMeta.label}` : st === 'removed' ? `⊖ Removed · ${kindMeta.label}` : st === 'modified' ? `~ Rewired · ${kindMeta.label}` : node.version ? `${kindMeta.label} · ${node.version}` : kindMeta.label;
                const subCol = st === 'added' ? badgeColors.green : st === 'removed' ? badgeColors.red : st === 'modified' ? badgeColors.amber : undefined;
                const pill = <IsoLabelPill y={40} title={node.label} sub={sub} subColor={subCol} strike={st === 'removed'} borderColor={selected.id === node.id ? stroke : 'var(--border)'} />;
                const common = { cx: p.x, cy: p.y, stroke, status: st, dimmed: isNodeDim(node), selected: selected.id === node.id, onClick: () => setSelectedId(node.id) };

                if (node.kind === 'app') return <IsoScreenSlab key={node.id} {...common}>{pill}</IsoScreenSlab>;
                if (node.kind === 'worker') return <IsoHexDrum key={node.id} {...common} chevrons>{pill}</IsoHexDrum>;
                if (node.kind === 'library') return <IsoPrism key={node.id} {...common} rx={48} ry={18} h={14} shards={2}>{pill}</IsoPrism>;
                if (node.kind === 'data') return <IsoCylinder key={node.id} {...common}>{pill}</IsoCylinder>;
                if (node.kind === 'external') return <IsoPrism key={node.id} {...common} rx={36} ry={15} h={22} dashed>{pill}</IsoPrism>;
                return <IsoPrism key={node.id} {...common} rx={44} ry={18} h={36} rackLeds>{pill}</IsoPrism>;
              })}
          </svg>
        ) : (
          <svg viewBox={`0 0 ${flatW} ${flatH}`} className="block h-auto w-full min-w-[600px]">
            <ArrowDefs prefix="archflat" />
            {visibleEdges.map((edge, idx) => {
              const p1 = flatCoords.get(edge.from);
              const p2 = flatCoords.get(edge.to);
              if (!p1 || !p2) return null;
              const st = diffMode === 'diff' ? (edge.status ?? 'same') : 'same';
              const d = elbowPathH(p1.x + 178, p1.y + 34, p2.x, p2.y + 34);
              return <IsoEdge key={`f-${edge.from}-${edge.to}-${idx}`} markerPrefix="archflat" status={st} d={d} dimmed={isEdgeDim(edge)} animate={false} />;
            })}

            {visibleNodes.map((node) => {
              const p = flatCoords.get(node.id);
              if (!p) return null;
              const st = diffMode === 'diff' ? (node.status ?? 'same') : 'same';
              const meta = ARCH_KIND_META[node.kind];
              const stroke = st === 'added' ? badgeColors.green : st === 'removed' ? badgeColors.red : st === 'modified' ? badgeColors.amber : badgeColors[meta.color];
              const fill = st === 'added' ? 'color-mix(in oklab, #22c55e 14%, var(--surface-1))' : st === 'removed' ? 'color-mix(in oklab, #ef4444 14%, var(--surface-1))' : st === 'modified' ? 'color-mix(in oklab, #f59e0b 10%, var(--surface-1))' : 'var(--surface-1)';
              const rx = node.kind === 'worker' ? 16 : node.kind === 'data' ? 12 : 8;
              return (
                <g key={node.id} transform={`translate(${p.x}, ${p.y})`} opacity={isNodeDim(node) ? 0.28 : 1} onClick={() => setSelectedId(node.id)} style={{ cursor: 'pointer' }}>
                  {node.kind === 'library' ? <rect x="4" y="5" width="178" height="68" rx="8" fill="var(--surface-2)" stroke={stroke} strokeOpacity="0.35" strokeWidth="1" /> : null}
                  <rect width="178" height={st === 'added' || st === 'removed' ? 76 : 68} rx={rx} fill={fill} stroke={selected.id === node.id ? stroke : st === 'same' ? 'var(--border)' : stroke} strokeWidth={selected.id === node.id ? 2 : 1.3} strokeDasharray={node.kind === 'external' || st === 'removed' ? '4 3' : undefined} />
                  {node.kind === 'app' ? <line x1="0" y1="24" x2="178" y2="24" stroke={stroke} strokeOpacity="0.3" strokeWidth="1" /> : null}
                  <FlatKindGlyph kind={node.kind} color={stroke} />
                  <text x="30" y="19" fill="var(--muted-foreground)" fontSize="10">{meta.label}</text>
                  {node.version ? <text x="168" y="19" textAnchor="end" fill="var(--muted-foreground)" fontSize="9.5" fontFamily="ui-monospace, monospace">{node.version}</text> : null}
                  <text x="12" y="45" fill="var(--foreground)" fontSize="11.5" fontWeight="600" fontFamily="ui-monospace, monospace" textDecoration={st === 'removed' ? 'line-through' : undefined}>
                    {node.label.length > 22 ? `${node.label.slice(0, 20)}…` : node.label}
                  </text>
                  {st === 'added' || st === 'removed' ? (
                    <>
                      <rect x="0" y="58" width="178" height="18" fill={stroke} fillOpacity="0.28" />
                      <text x="89" y="70.5" textAnchor="middle" fill={stroke} fontSize="10" fontWeight="600">{st === 'added' ? '⊕ Added' : '⊖ Removed'}</text>
                    </>
                  ) : st === 'modified' ? (
                    <text x="12" y="60" fill={badgeColors.amber} fontSize="9.5" fontWeight="600">~ Rewired</text>
                  ) : null}
                </g>
              );
            })}
          </svg>
        )}
      </ProjectionsCanvas>

      {/* Selected Node Inspector Strip */}
      <div className={`${shape.item} flex flex-wrap items-center justify-between gap-2 border border-border bg-surface-2/70 px-3 py-2 text-[12px]`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="size-2.5 rounded-full" style={{ background: badgeColors[ARCH_KIND_META[selected.kind].color] }} />
          <span className="font-mono font-semibold text-foreground">{selected.label}</span>
          <Badge size="compact" color={ARCH_KIND_META[selected.kind].color}>{ARCH_KIND_META[selected.kind].label}</Badge>
          {selected.path ? <span className="font-mono text-[11px] text-muted-foreground">{selected.path}</span> : null}
        </div>
        {selected.summary ? <span className="text-[11.5px] text-muted-foreground">{selected.summary}</span> : null}
      </div>
    </figure>
  );
}

// ── 2. ApiDiffView (Syntax-Highlighted Inline Token Public API Diff) ──

function computeInlineParts(before: string, after: string): Array<{ text: string; kind?: 'plain' | 'removed' | 'added' }> {
  let pre = 0;
  while (pre < before.length && pre < after.length && before[pre] === after[pre]) pre++;
  let suf = 0;
  while (suf < before.length - pre && suf < after.length - pre && before[before.length - 1 - suf] === after[after.length - 1 - suf]) suf++;
  const out: Array<{ text: string; kind?: 'plain' | 'removed' | 'added' }> = [];
  if (pre > 0) out.push({ text: before.slice(0, pre), kind: 'plain' });
  const rem = before.slice(pre, before.length - suf);
  const add = after.slice(pre, after.length - suf);
  if (rem) out.push({ text: rem, kind: 'removed' });
  if (add) out.push({ text: add, kind: 'added' });
  if (suf > 0) out.push({ text: before.slice(before.length - suf), kind: 'plain' });
  return out;
}

export function ApiDiffView({ title, packageName, filePath, declarations }: ApiDiffProps) {
  const shape = useShape();
  const [breakingOnly, setBreakingOnly] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const breakingCount = declarations.filter((d) => d.breaking).length;
  const additiveCount = declarations.length - breakingCount;
  const rows = breakingOnly ? declarations.filter((d) => d.breaking) : declarations;

  return (
    <figure data-block-type="ApiDiff" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          {breakingCount > 0 ? <Badge size="compact" color="red">{breakingCount} breaking</Badge> : null}
          {additiveCount > 0 ? <Badge size="compact" color="green">{additiveCount} additive</Badge> : null}
        </div>
        {packageName || filePath ? (
          <span className="font-mono text-[11px] text-muted-foreground">
            {[packageName, filePath].filter(Boolean).join(' · ')}
          </span>
        ) : null}
      </figcaption>

      {breakingCount > 0 ? (
        <div className="flex items-center gap-1.5">
          <Button type="button" size="compact" variant={!breakingOnly ? 'primary' : 'secondary'} onClick={() => setBreakingOnly(false)}>All declarations ({declarations.length})</Button>
          <Button type="button" size="compact" variant={breakingOnly ? 'primary' : 'secondary'} onClick={() => setBreakingOnly(true)}>Breaking only ({breakingCount})</Button>
        </div>
      ) : null}

      <div className={`${shape.item} overflow-hidden border border-border bg-[#0d1014]`}>
        <div className="flex items-center justify-between border-b border-border bg-surface-2/70 px-4 py-2 font-mono text-[11.5px] font-semibold text-foreground">
          <span>&lt;&gt; Declarations <span className="ml-1 font-normal text-muted-foreground">{rows.length}</span></span>
          <span className="font-normal text-muted-foreground">Public API exports</span>
        </div>

        <div className="divide-y divide-border/50">
          {rows.map((d, i) => {
            const statusColor = d.status === 'removed' ? badgeColors.red : d.status === 'added' ? badgeColors.green : badgeColors.amber;
            const statusGlyph = d.status === 'removed' ? '⊖ Removed' : d.status === 'added' ? '⊕ Added' : '~ Modified';
            const isExp = Boolean(expanded[d.name]);
            const resolvedParts = d.parts
              ? d.parts
              : d.before && d.after
                ? computeInlineParts(d.before, d.after)
                : [{ text: d.signature ?? d.after ?? d.before ?? d.name, kind: 'plain' as const }];

            return (
              <div
                key={`${d.name}-${i}`}
                className="grid grid-cols-1 gap-3 px-4 py-3 md:grid-cols-[190px_1fr]"
                style={{ background: i % 2 === 1 ? 'rgba(255,255,255,0.018)' : 'transparent' }}
              >
                <div className="flex min-w-0 flex-col justify-between gap-1.5">
                  <div className="truncate font-mono text-[13px] font-semibold" style={{ color: '#d2a8ff' }}>{d.name}</div>
                  <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-medium">
                    <span style={{ color: statusColor }}>{statusGlyph}</span>
                    {d.breaking ? (
                      <span className="inline-flex items-center gap-0.5 font-semibold text-foreground">
                        <Zap width={11} height={11} className="text-amber-400" /> Breaking
                      </span>
                    ) : <span className="text-muted-foreground">⊕ Additive</span>}
                  </div>
                </div>

                <div className="flex min-w-0 flex-col gap-1.5">
                  {(d.status === 'removed' || d.status === 'added') && resolvedParts.length === 1 ? (
                    <span
                      className="inline-flex w-fit max-w-full self-start items-baseline gap-1.5 overflow-x-auto rounded-md border px-2.5 py-1 font-mono text-[12.5px]"
                      style={{
                        borderColor: `color-mix(in oklab, ${statusColor} 55%, transparent)`,
                        background: `color-mix(in oklab, ${statusColor} 14%, transparent)`,
                      }}
                    >
                      <span className="font-bold" style={{ color: statusColor }}>{d.status === 'removed' ? '−' : '+'}</span>
                      <span className={`underline underline-offset-2 ${d.status === 'removed' ? 'decoration-red-400/55' : 'decoration-emerald-400/55'}`}>
                        <TsSyntax code={resolvedParts[0]!.text} />
                      </span>
                    </span>
                  ) : (
                    <div className="overflow-x-auto font-mono text-[12.5px] leading-relaxed">
                      {resolvedParts.map((p, idx) => {
                        if (p.kind === 'removed') {
                          return (
                            <span key={idx} className="mx-0.5 inline rounded px-1.5 py-0.5 line-through decoration-red-400/80" style={{ background: `color-mix(in oklab, ${badgeColors.red} 22%, transparent)`, boxShadow: `inset 0 -1.5px 0 ${badgeColors.red}` }}>
                              <TsSyntax code={p.text} dimPunctuation={false} />
                            </span>
                          );
                        }
                        if (p.kind === 'added') {
                          return (
                            <span key={idx} className="mx-0.5 inline rounded px-1.5 py-0.5" style={{ background: `color-mix(in oklab, ${badgeColors.green} 22%, transparent)`, boxShadow: `inset 0 -1.5px 0 ${badgeColors.green}` }}>
                              <TsSyntax code={p.text} dimPunctuation={false} />
                            </span>
                          );
                        }
                        return <TsSyntax key={idx} code={p.text} />;
                      })}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {d.reason ? <p className="text-[12px] text-muted-foreground">{d.reason}</p> : <span />}
                    {d.migration ? (
                      <button
                        type="button"
                        onClick={() => setExpanded((prev) => ({ ...prev, [d.name]: !prev[d.name] }))}
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-primary hover:underline"
                      >
                        {isExp ? <ChevronDown width={12} height={12} /> : <ChevronRight width={12} height={12} />}
                        {d.callSites !== undefined && d.callSites !== null ? `${d.callSites} call sites · ` : ''}{isExp ? 'Hide migration' : 'Migration'}
                      </button>
                    ) : null}
                  </div>
                  {d.migration && isExp ? (
                    <div className="mt-1 overflow-x-auto rounded-md border border-border/80 bg-[#0a0d11] p-2.5 font-mono text-[11.5px] leading-relaxed">
                      <div className="rounded px-1.5 py-0.5" style={{ background: 'color-mix(in oklab, #ef4444 14%, transparent)' }}>
                        <span className="mr-2 font-bold" style={{ color: badgeColors.red }}>−</span>
                        <TsSyntax code={d.migration.before} />
                      </div>
                      <div className="mt-1 rounded px-1.5 py-0.5" style={{ background: 'color-mix(in oklab, #22c55e 14%, transparent)' }}>
                        <span className="mr-2 font-bold" style={{ color: badgeColors.green }}>+</span>
                        <TsSyntax code={d.migration.after} />
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        <footer className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-t border-border bg-surface-2/80 px-4 py-2 font-mono text-[11px] text-muted-foreground">
          <span>
            {declarations.length} declarations{' '}
            <span style={{ color: badgeColors.green }}>+{declarations.filter((d) => d.status === 'added').length}</span>{' '}
            <span style={{ color: badgeColors.red }}>−{declarations.filter((d) => d.status === 'removed').length}</span>{' '}
            <span style={{ color: badgeColors.amber }}>~{declarations.filter((d) => d.status === 'modified').length}</span>
          </span>
          <span>·</span>
          <span className="text-foreground">⚡ {breakingCount} breaking</span>
          <span>·</span>
          <span>⊕ {additiveCount} additive</span>
        </footer>
      </div>
    </figure>
  );
}

// ── 3. DepDiffView (Toggleable Isometric 3D ↔ Flat 2D) ──

export function DepDiffView({ title, defaultView, nodes, edges }: DepDiffProps) {
  const shape = useShape();
  const [view, setView] = useState<ProjectionViewMode>(defaultView ?? 'isometric');
  const { layers } = useMemo(() => layoutDagLayers(nodes.map((n) => n.id), edges), [nodes, edges]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const maxRows = Math.max(1, ...layers.map((l) => l.length));
  const cols = Math.max(1, layers.length);

  const isoPos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((col, ci) => {
      const startY = 82 + Math.max(0, (maxRows * 124 - col.length * 124) / 2);
      col.forEach((id, ri) => m.set(id, { x: 112 + ci * 222, y: startY + ri * 124 }));
    });
    return m;
  }, [layers, maxRows]);

  const flatPos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((col, ci) => {
      const startY = 24 + Math.max(0, (maxRows * 100 - col.length * 100) / 2);
      col.forEach((id, ri) => m.set(id, { x: 20 + ci * 220, y: startY + ri * 100 }));
    });
    return m;
  }, [layers, maxRows]);

  const isoW = Math.max(620, 224 + (cols - 1) * 222);
  const isoH = Math.max(280, 128 + maxRows * 124);
  const flatW = Math.max(620, 220 + (cols - 1) * 220);
  const flatH = Math.max(220, 48 + maxRows * 100);
  const majors = nodes.filter((n) => n.status === 'major').length;

  return (
    <figure data-block-type="DepDiff" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          {majors > 0 ? <Badge size="compact" color="amber">↑ {majors} major upgrade{majors === 1 ? '' : 's'}</Badge> : null}
        </div>
        <ViewModeToggle view={view} onChange={setView} />
      </figcaption>

      <ProjectionsCanvas
        footer={
          <>
            <span>{nodes.length} packages/workspaces</span>
            <span>·</span>
            <span>{edges.length} edges</span>
            <span className="ml-auto text-foreground/80">View: {view === 'isometric' ? 'Isometric 3D' : 'Flat 2D'}</span>
          </>
        }
      >
        {view === 'isometric' ? (
          <svg viewBox={`0 0 ${isoW} ${isoH}`} className="block h-auto w-full min-w-[600px]">
            <ArrowDefs prefix="depiso" />
            {edges.map((e, i) => {
              const p1 = isoPos.get(e.from);
              const p2 = isoPos.get(e.to);
              if (!p1 || !p2) return null;
              const st = e.status === 'upgraded' ? 'modified' : (e.status ?? 'same');
              return <IsoEdge key={`${e.from}-${e.to}-${i}`} markerPrefix="depiso" status={st} d={elbowPathH(p1.x + 48, p1.y, p2.x - 52, p2.y)} />;
            })}
            {nodes.map((n) => {
              const p = isoPos.get(n.id);
              if (!p) return null;
              const st = n.status === 'major' || n.status === 'upgraded' ? 'modified' : (n.status ?? 'same');
              const verSub = n.previousVersion && n.version ? `${n.previousVersion} → ${n.version}` : n.version ?? n.kind;
              const sub = n.status === 'major' ? `↑ Major · ${verSub}` : n.status === 'added' ? `⊕ Added · ${verSub}` : n.status === 'removed' ? `⊖ Removed · ${verSub}` : verSub;
              const subCol = n.status === 'major' || n.status === 'upgraded' ? badgeColors.amber : n.status === 'added' ? badgeColors.green : n.status === 'removed' ? badgeColors.red : undefined;
              const pill = <IsoLabelPill y={36} title={n.label} sub={sub} subColor={subCol} strike={n.status === 'removed'} borderColor={st === 'modified' ? badgeColors.amber : 'var(--border)'} />;

              if (n.kind === 'app') return <IsoScreenSlab key={n.id} cx={p.x} cy={p.y} stroke={badgeColors.violet} status={st}>{pill}</IsoScreenSlab>;
              if (n.kind === 'workspace') return <IsoPrism key={n.id} cx={p.x} cy={p.y} rx={48} ry={18} h={14} shards={2} stroke={badgeColors.blue} status={st}>{pill}</IsoPrism>;
              if (n.status === 'major') return <IsoPrism key={n.id} cx={p.x} cy={p.y} rx={46} ry={19} h={58} shards={4} stroke={badgeColors.amber} status="modified">{pill}</IsoPrism>;
              return <IsoPrism key={n.id} cx={p.x} cy={p.y} rx={36} ry={15} h={22} stroke={badgeColors.teal} status={st} dashed={n.status === 'removed'}>{pill}</IsoPrism>;
            })}
          </svg>
        ) : (
          <svg viewBox={`0 0 ${flatW} ${flatH}`} className="block h-auto w-full min-w-[600px]">
            <ArrowDefs prefix="depflat" />
            {edges.map((e, i) => {
              const p1 = flatPos.get(e.from);
              const p2 = flatPos.get(e.to);
              if (!p1 || !p2) return null;
              const st = e.status === 'upgraded' ? 'modified' : (e.status ?? 'same');
              return <IsoEdge key={`df-${e.from}-${e.to}-${i}`} markerPrefix="depflat" status={st} d={elbowPathH(p1.x + 178, p1.y + 32, p2.x, p2.y + 32)} animate={false} />;
            })}
            {nodes.map((n) => {
              const p = flatPos.get(n.id);
              if (!p) return null;
              const st = n.status ?? 'same';
              const stroke = st === 'added' ? badgeColors.green : st === 'removed' ? badgeColors.red : st === 'major' || st === 'upgraded' ? badgeColors.amber : 'var(--border)';
              const fill = st === 'added' ? 'color-mix(in oklab, #22c55e 12%, var(--surface-1))' : st === 'removed' ? 'color-mix(in oklab, #ef4444 12%, var(--surface-1))' : st === 'major' || st === 'upgraded' ? 'color-mix(in oklab, #f59e0b 12%, var(--surface-1))' : 'var(--surface-1)';
              const ribbon = st === 'added' ? '⊕ Added' : st === 'removed' ? '⊖ Removed' : st === 'major' ? '↑ Major upgrade' : st === 'upgraded' ? '~ Upgraded' : null;
              return (
                <g key={n.id} transform={`translate(${p.x}, ${p.y})`}>
                  <rect width="178" height={ribbon ? 74 : 58} rx="8" fill={fill} stroke={stroke} strokeWidth={st === 'same' ? 1.2 : 1.5} strokeDasharray={st === 'removed' ? '4 3' : undefined} />
                  <text x="12" y="20" fill="var(--muted-foreground)" fontSize="10" className="capitalize">{n.kind}</text>
                  <text x="166" y="20" textAnchor="end" fill="var(--muted-foreground)" fontSize="9.5" fontFamily="ui-monospace, monospace">{n.previousVersion && n.version ? `${n.previousVersion}→${n.version}` : n.version ?? ''}</text>
                  <text x="12" y="42" fill="var(--foreground)" fontSize="12" fontWeight="600" fontFamily="ui-monospace, monospace" textDecoration={st === 'removed' ? 'line-through' : undefined}>
                    {n.label.length > 21 ? `${n.label.slice(0, 19)}…` : n.label}
                  </text>
                  {ribbon ? (
                    <>
                      <rect x="0" y="56" width="178" height="18" fill={stroke} fillOpacity="0.28" />
                      <text x="89" y="68.5" textAnchor="middle" fill={stroke} fontSize="10" fontWeight="600">{ribbon}</text>
                    </>
                  ) : null}
                </g>
              );
            })}
          </svg>
        )}
      </ProjectionsCanvas>
    </figure>
  );
}

// ── 4. PipelineDagView (Toggleable Isometric 3D ↔ Flat 2D) ──

export function PipelineDagView({ title, defaultView, jobs }: PipelineDagProps) {
  const shape = useShape();
  const [view, setView] = useState<ProjectionViewMode>(defaultView ?? 'isometric');
  const jobById = useMemo(() => new Map(jobs.map((j) => [j.id, j])), [jobs]);
  const edges = useMemo(() => {
    const out: Array<{ from: string; to: string; status: 'same' | 'added' | 'removed' | 'modified' }> = [];
    for (const j of jobs) {
      for (const dep of j.needs ?? []) {
        if (!jobById.has(dep)) continue;
        const st = j.status === 'removed' ? 'removed' : j.status === 'added' ? 'added' : 'same';
        out.push({ from: dep, to: j.id, status: st });
      }
    }
    return out;
  }, [jobs, jobById]);

  const { layers } = useMemo(() => layoutDagLayers(jobs.map((j) => j.id), edges), [jobs, edges]);
  const maxRows = Math.max(1, ...layers.map((l) => l.length));
  const cols = Math.max(1, layers.length);

  // Horizontal stages in Isometric 3D
  const isoPos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((col, ci) => {
      const startY = 96 + Math.max(0, (maxRows * 116 - col.length * 116) / 2);
      col.forEach((id, ri) => m.set(id, { x: 112 + ci * 224, y: startY + ri * 116 }));
    });
    return m;
  }, [layers, maxRows]);

  // Vertical top-to-bottom stages in Flat 2D (matches Projections dag-dark!)
  const flatPos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((row, ri) => {
      row.forEach((id, ci) => m.set(id, { x: 32 + ci * 196, y: 20 + ri * 104 }));
    });
    return m;
  }, [layers]);

  const isoW = Math.max(620, 224 + (cols - 1) * 224);
  const isoH = Math.max(280, 140 + maxRows * 116);
  const flatW = Math.max(520, 64 + maxRows * 196);
  const flatH = Math.max(220, 48 + cols * 104);

  const addedJobs = jobs.filter((j) => j.status === 'added').length;
  const removedJobs = jobs.filter((j) => j.status === 'removed').length;

  return (
    <figure data-block-type="PipelineDag" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          {addedJobs > 0 ? <Badge size="compact" color="green">+{addedJobs} job{addedJobs === 1 ? '' : 's'}</Badge> : null}
          {removedJobs > 0 ? <Badge size="compact" color="red">−{removedJobs} job{removedJobs === 1 ? '' : 's'}</Badge> : null}
        </div>
        <ViewModeToggle view={view} onChange={setView} />
      </figcaption>

      <ProjectionsCanvas
        footer={
          <>
            <span>{jobs.length} jobs {addedJobs > 0 ? <span style={{ color: badgeColors.green }}>+{addedJobs}</span> : null} {removedJobs > 0 ? <span style={{ color: badgeColors.red }}>−{removedJobs}</span> : null}</span>
            <span>·</span>
            <span>{edges.length} dependencies</span>
            <span className="ml-auto text-foreground/80">View: {view === 'isometric' ? 'Isometric 3D Stage Terrace' : 'Flat 2D Vertical DAG'}</span>
          </>
        }
      >
        {view === 'isometric' ? (
          <svg viewBox={`0 0 ${isoW} ${isoH}`} className="block h-auto w-full min-w-[600px]">
            <ArrowDefs prefix="dagiso" />
            {layers.map((_, ci) => (
              <text key={ci} x={112 + ci * 224} y="24" textAnchor="middle" fill="var(--muted-foreground)" fontSize="10" fontWeight="700" fontFamily="ui-monospace, monospace">
                STAGE {ci + 1}
              </text>
            ))}
            {edges.map((e, i) => {
              const p1 = isoPos.get(e.from);
              const p2 = isoPos.get(e.to);
              if (!p1 || !p2) return null;
              return <IsoEdge key={`${e.from}-${e.to}-${i}`} markerPrefix="dagiso" status={e.status} d={elbowPathH(p1.x + 48, p1.y, p2.x - 50, p2.y)} />;
            })}
            {jobs.map((j) => {
              const p = isoPos.get(j.id);
              if (!p) return null;
              const st = j.status ?? 'same';
              const subText = st === 'added' ? `⊕ Added${j.shards ? ` · ${j.shards} shards` : j.sub ? ` · ${j.sub}` : ''}` : st === 'removed' ? '⊖ Removed' : j.sub ?? `Job${j.shards ? ` · ${j.shards} shards` : ''}`;
              const subCol = st === 'added' ? badgeColors.green : st === 'removed' ? badgeColors.red : st === 'modified' ? badgeColors.amber : undefined;
              const pill = <IsoLabelPill y={36} title={j.label} sub={subText} subColor={subCol} strike={st === 'removed'} />;
              if (j.kind === 'gate') return <IsoCylinder key={j.id} cx={p.x} cy={p.y} stroke={badgeColors.green} status={st}>{pill}</IsoCylinder>;
              if (j.kind === 'deploy') return <IsoHexDrum key={j.id} cx={p.x} cy={p.y} stroke={badgeColors.teal} status={st} chevrons>{pill}</IsoHexDrum>;
              if (j.shards && j.shards > 1) return <IsoPrism key={j.id} cx={p.x} cy={p.y} rx={48} ry={19} h={40} shards={j.shards} stroke={badgeColors.green} status={st}>{pill}</IsoPrism>;
              if (j.kind === 'build') return <IsoPrism key={j.id} cx={p.x} cy={p.y} rx={48} ry={19} h={28} rackLeds stroke={badgeColors.violet} status={st}>{pill}</IsoPrism>;
              return <IsoPrism key={j.id} cx={p.x} cy={p.y} rx={44} ry={17} h={16} stroke={badgeColors.blue} status={st}>{pill}</IsoPrism>;
            })}
          </svg>
        ) : (
          <svg viewBox={`0 0 ${flatW} ${flatH}`} className="block h-auto w-full min-w-[500px]">
            <ArrowDefs prefix="dagflat" />
            {edges.map((e, i) => {
              const p1 = flatPos.get(e.from);
              const p2 = flatPos.get(e.to);
              if (!p1 || !p2) return null;
              return <IsoEdge key={`pf-${e.from}-${e.to}-${i}`} markerPrefix="dagflat" status={e.status} d={elbowPathV(p1.x + 86, p1.y + 62, p2.x + 86, p2.y)} animate={false} />;
            })}
            {jobs.map((j) => {
              const p = flatPos.get(j.id);
              if (!p) return null;
              const st = j.status ?? 'same';
              const stroke = st === 'added' ? badgeColors.green : st === 'removed' ? badgeColors.red : st === 'modified' ? badgeColors.amber : 'var(--border)';
              const fill = st === 'added' ? 'color-mix(in oklab, #22c55e 12%, var(--surface-1))' : st === 'removed' ? 'color-mix(in oklab, #ef4444 12%, var(--surface-1))' : 'var(--surface-1)';
              const ribbon = st === 'added' ? '⊕ Added' : st === 'removed' ? '⊖ Removed' : st === 'modified' ? '~ Modified' : null;
              return (
                <g key={j.id} transform={`translate(${p.x}, ${p.y})`}>
                  <rect width="172" height={ribbon ? 66 : 56} rx="8" fill={fill} stroke={stroke} strokeWidth={st === 'same' ? 1.2 : 1.4} strokeDasharray={st === 'removed' ? '4 3' : undefined} />
                  <text x="12" y="20" fill="var(--muted-foreground)" fontSize="10" textDecoration={st === 'removed' ? 'line-through' : undefined}>Job{j.shards ? ` · ${j.shards} shards` : j.sub ? ` · ${j.sub}` : ''}</text>
                  <text x="12" y="40" fill="var(--foreground)" fontSize="12" fontWeight="600" fontFamily="ui-monospace, monospace" textDecoration={st === 'removed' ? 'line-through' : undefined}>
                    {j.label.length > 20 ? `${j.label.slice(0, 18)}…` : j.label}
                  </text>
                  {ribbon ? (
                    <>
                      <rect x="0" y="50" width="172" height="16" fill={stroke} fillOpacity="0.28" />
                      <text x="86" y="61.5" textAnchor="middle" fill={stroke} fontSize="10" fontWeight="600">{ribbon}</text>
                    </>
                  ) : null}
                </g>
              );
            })}
          </svg>
        )}
      </ProjectionsCanvas>
    </figure>
  );
}

// ── 5. ServiceWiringDiffView (Toggleable Isometric 3D ↔ Flat 2D; 3D shape encodes DI lifetime) ──

export function ServiceWiringDiffView({ title, defaultView, services, edges }: ServiceWiringProps) {
  const shape = useShape();
  const [view, setView] = useState<ProjectionViewMode>(defaultView ?? 'isometric');
  const { layers } = useMemo(() => layoutDagLayers(services.map((s) => s.id), edges), [services, edges]);
  const maxPerTier = Math.max(1, ...layers.map((l) => l.length));
  const tiers = Math.max(1, layers.length);

  const isoW = Math.max(640, 120 + maxPerTier * 260);
  const isoH = Math.max(300, 120 + tiers * 150);
  const flatW = Math.max(640, 80 + maxPerTier * 230);
  const flatH = Math.max(260, 48 + tiers * 134);

  const isoPos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((row, ti) => {
      const rowW = (row.length - 1) * 260;
      const startX = (isoW - rowW) / 2;
      row.forEach((id, ci) => m.set(id, { x: startX + ci * 260, y: 74 + ti * 148 }));
    });
    return m;
  }, [layers, isoW]);

  const flatPos = useMemo(() => {
    const m = new Map<string, { x: number; y: number }>();
    layers.forEach((row, ti) => {
      const rowW = row.length * 204 + Math.max(0, row.length - 1) * 28;
      const startX = (flatW - rowW) / 2;
      row.forEach((id, ci) => m.set(id, { x: startX + ci * 232, y: 18 + ti * 132 }));
    });
    return m;
  }, [layers, flatW]);

  const addedCount = services.filter((s) => s.status === 'added').length;
  const removedCount = services.filter((s) => s.status === 'removed').length;

  return (
    <figure data-block-type="ServiceWiringDiff" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          {addedCount > 0 ? <Badge size="compact" color="green">+{addedCount} added</Badge> : null}
          {removedCount > 0 ? <Badge size="compact" color="red">−{removedCount} removed</Badge> : null}
        </div>
        <ViewModeToggle view={view} onChange={setView} />
      </figcaption>

      <ProjectionsCanvas
        footer={
          <>
            <span>{services.length} services {addedCount > 0 ? <span style={{ color: badgeColors.green }}>+{addedCount}</span> : null} {removedCount > 0 ? <span style={{ color: badgeColors.red }}>−{removedCount}</span> : null}</span>
            <span>·</span>
            <span>{edges.length} dependencies</span>
            <span className="ml-auto">{view === 'isometric' ? 'Floating Prism = Transient · Hex Drum = Scoped · Grounded Tower = Singleton' : '│ Singleton · ┆ Scoped · ⋮ Transient'}</span>
          </>
        }
      >
        {view === 'isometric' ? (
          <svg viewBox={`0 0 ${isoW} ${isoH}`} className="block h-auto w-full min-w-[600px]">
            <ArrowDefs prefix="diiso" />
            {edges.map((e, i) => {
              const p1 = isoPos.get(e.from);
              const p2 = isoPos.get(e.to);
              if (!p1 || !p2) return null;
              return <IsoEdge key={`${e.from}-${e.to}-${i}`} markerPrefix="diiso" status={e.status ?? 'same'} d={elbowPathV(p1.x, p1.y + 34, p2.x, p2.y - 34)} />;
            })}
            {services.map((s) => {
              const p = isoPos.get(s.id);
              if (!p) return null;
              const st = s.status ?? 'same';
              const life = s.lifetime ?? 'scoped';
              const sub = st === 'added' ? `⊕ Added · ${life}` : st === 'removed' ? `⊖ Removed · ${life}` : st === 'modified' ? `~ ${life} · deps changed` : s.iface ? `${life} · ${s.iface}` : life;
              const subCol = st === 'added' ? badgeColors.green : st === 'removed' ? badgeColors.red : st === 'modified' ? badgeColors.amber : undefined;
              const pill = <IsoLabelPill y={36} title={s.label} sub={sub} subColor={subCol} strike={st === 'removed'} borderColor={subCol ?? 'var(--border)'} />;

              if (life === 'transient') return <IsoPrism key={s.id} cx={p.x} cy={p.y} rx={48} ry={18} h={18} floatY={10} stroke={badgeColors.amber} status={st}>{pill}</IsoPrism>;
              if (life === 'singleton') return <IsoPrism key={s.id} cx={p.x} cy={p.y} rx={46} ry={18} h={38} rackLeds stroke={badgeColors.blue} status={st}>{pill}</IsoPrism>;
              return <IsoHexDrum key={s.id} cx={p.x} cy={p.y} rx={46} ry={17} h={20} stroke={badgeColors.teal} status={st} chevrons={st === 'added'}>{pill}</IsoHexDrum>;
            })}
          </svg>
        ) : (
          <svg viewBox={`0 0 ${flatW} ${flatH}`} className="block h-auto w-full min-w-[600px]">
            <ArrowDefs prefix="diflat" />
            {edges.map((e, i) => {
              const p1 = flatPos.get(e.from);
              const p2 = flatPos.get(e.to);
              if (!p1 || !p2) return null;
              return <IsoEdge key={`df-${e.from}-${e.to}-${i}`} markerPrefix="diflat" status={e.status ?? 'same'} d={elbowPathV(p1.x + 102, p1.y + 82, p2.x + 102, p2.y)} animate={false} />;
            })}
            {services.map((s) => {
              const p = flatPos.get(s.id);
              if (!p) return null;
              const st = s.status ?? 'same';
              const life = s.lifetime ?? 'scoped';
              const stroke = st === 'added' ? badgeColors.green : st === 'removed' ? badgeColors.red : st === 'modified' ? badgeColors.amber : 'var(--border)';
              const fill = st === 'added' ? 'color-mix(in oklab, #22c55e 12%, var(--surface-1))' : st === 'removed' ? 'color-mix(in oklab, #ef4444 12%, var(--surface-1))' : st === 'modified' ? 'color-mix(in oklab, #f59e0b 10%, var(--surface-1))' : 'var(--surface-1)';
              const lifeDash = life === 'transient' ? '2 3' : life === 'scoped' ? '5 3' : undefined;
              const hasDelta = Boolean((s.dropped && s.dropped.length > 0) || (s.gained && s.gained.length > 0));
              const h = hasDelta ? 90 : st === 'same' ? 62 : 76;
              const ribbon = st === 'added' ? '⊕ Added' : st === 'removed' ? '⊖ Removed' : st === 'modified' ? '~ Dependencies changed' : null;
              return (
                <g key={s.id} transform={`translate(${p.x}, ${p.y})`}>
                  <rect width="204" height={h} rx="8" fill={fill} stroke={stroke} strokeWidth={st === 'same' ? 1.2 : 1.5} strokeDasharray={st === 'removed' ? '4 3' : undefined} />
                  <line x1="12" y1="14" x2="12" y2={h - (ribbon ? 24 : 14)} stroke={st === 'same' ? 'var(--muted-foreground)' : stroke} strokeWidth="2" strokeDasharray={lifeDash} />
                  <text x="22" y="21" fill="var(--muted-foreground)" fontSize="9.5" fontFamily="ui-monospace, monospace" textDecoration={st === 'removed' ? 'line-through' : undefined}>{s.iface ?? 'Service'}</text>
                  <text x="192" y="21" textAnchor="end" fill="var(--muted-foreground)" fontSize="9.5" className="capitalize">{life}</text>
                  <text x="22" y="40" fill="var(--foreground)" fontSize="12" fontWeight="700" fontFamily="ui-monospace, monospace" textDecoration={st === 'removed' ? 'line-through' : undefined}>
                    {s.label.length > 22 ? `${s.label.slice(0, 20)}…` : s.label}
                  </text>
                  {s.dropped?.[0] ? <text x="22" y="54" fill={badgeColors.red} fontSize="9.5" fontFamily="ui-monospace, monospace" textDecoration="line-through">− {s.dropped[0]}</text> : null}
                  {s.gained?.[0] ? <text x="22" y="66" fill={badgeColors.green} fontSize="9.5" fontFamily="ui-monospace, monospace">+ {s.gained[0]}</text> : null}
                  {ribbon ? (
                    <>
                      <rect x="0" y={h - 18} width="204" height="18" fill={stroke} fillOpacity="0.26" />
                      <text x="102" y={h - 5.5} textAnchor="middle" fill={stroke} fontSize="10" fontWeight="600">{ribbon}</text>
                    </>
                  ) : null}
                </g>
              );
            })}
          </svg>
        )}
      </ProjectionsCanvas>
    </figure>
  );
}
