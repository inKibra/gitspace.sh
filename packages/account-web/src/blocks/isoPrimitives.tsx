import { badgeColors, useShape } from '@gitspace/ui';
import type { ReactNode } from 'react';

export type ProjectionViewMode = 'isometric' | 'flat';

/** Shared Isometric 3D | Flat 2D pill switch used across all architecture/flow blocks. */
export function ViewModeToggle({
  view,
  onChange,
}: {
  view: ProjectionViewMode;
  onChange(next: ProjectionViewMode): void;
}) {
  return (
    <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5 text-[11.5px]" role="group" aria-label="Projection view mode">
      <button
        type="button"
        onClick={() => onChange('isometric')}
        className={`rounded px-2.5 py-0.5 font-medium transition ${view === 'isometric' ? 'bg-surface-1 font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
      >
        Isometric 3D
      </button>
      <button
        type="button"
        onClick={() => onChange('flat')}
        className={`rounded px-2.5 py-0.5 font-medium transition ${view === 'flat' ? 'bg-surface-1 font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
      >
        Flat 2D
      </button>
    </div>
  );
}

/** Shared dotted-grid Projections canvas + bottom summary footer bar. */
export function ProjectionsCanvas({ children, footer }: { children: ReactNode; footer: ReactNode }) {
  const shape = useShape();
  return (
    <div className={`${shape.item} overflow-hidden border border-border bg-[#0d1014]`}>
      <div
        className="overflow-x-auto p-3.5"
        style={{
          backgroundImage: 'radial-gradient(color-mix(in oklab, var(--muted-foreground) 22%, transparent) 1px, transparent 1px)',
          backgroundSize: '18px 18px',
        }}
      >
        {children}
      </div>
      <footer className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-surface-2/80 px-3.5 py-2 font-mono text-[11px] text-muted-foreground">
        {footer}
      </footer>
    </div>
  );
}

/** Shared SVG arrowhead marker definitions for green/red/amber/muted edges. */
export function ArrowDefs({ prefix }: { prefix: string }) {
  return (
    <defs>
      {(['green', 'red', 'amber', 'muted'] as const).map((k) => {
        const fill = k === 'green' ? badgeColors.green : k === 'red' ? badgeColors.red : k === 'amber' ? badgeColors.amber : 'var(--muted-foreground)';
        return (
          <marker key={k} id={`${prefix}-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" fill={fill} />
          </marker>
        );
      })}
    </defs>
  );
}

/**
 * Cycle-safe topological layer assignment: maps node IDs into columns/tiers 0..K
 * from directed edges (`from -> to`), preserving input order within each layer.
 */
export function layoutDagLayers(
  ids: readonly string[],
  edges: ReadonlyArray<{ from: string; to: string }>,
): { layerOf: Map<string, number>; layers: string[][] } {
  const idSet = new Set(ids);
  const incoming = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
  const outgoing = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
  for (const e of edges) {
    if (!idSet.has(e.from) || !idSet.has(e.to) || e.from === e.to) continue;
    incoming.get(e.to)!.add(e.from);
    outgoing.get(e.from)!.add(e.to);
  }

  const indeg = new Map<string, number>(ids.map((id) => [id, incoming.get(id)!.size]));
  const layerOf = new Map<string, number>(ids.map((id) => [id, 0]));
  const queue: string[] = ids.filter((id) => (indeg.get(id) ?? 0) === 0);
  const visited = new Set<string>();

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const curLayer = layerOf.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      layerOf.set(next, Math.max(layerOf.get(next) ?? 0, curLayer + 1));
      const rem = (indeg.get(next) ?? 1) - 1;
      indeg.set(next, rem);
      if (rem <= 0) queue.push(next);
    }
  }

  // Fallback for any cycle nodes: place them cleanly after their max visited predecessor
  for (const id of ids) {
    if (visited.has(id)) continue;
    let maxPred = 0;
    for (const p of incoming.get(id) ?? []) {
      if (visited.has(p)) maxPred = Math.max(maxPred, (layerOf.get(p) ?? 0) + 1);
    }
    layerOf.set(id, maxPred);
  }

  const maxLayer = Math.max(0, ...layerOf.values());
  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of ids) {
    layers[layerOf.get(id) ?? 0]!.push(id);
  }
  return { layerOf, layers };
}

// ── GitHub-Dark TypeScript Syntax Tokenizer (for ApiDiff & Migration Snippets) ──

const TS_KEYWORDS = new Set([
  'const', 'let', 'var', 'if', 'else', 'return', 'async', 'await', 'new', 'type', 'interface', 'export', 'function', 'readonly', 'true', 'false', 'null',
]);
const TS_PRIMITIVES = new Set([
  'string', 'number', 'boolean', 'void', 'unknown', 'undefined', 'never', 'any', 'object', 'bigint', 'symbol',
]);

const TS_TOKEN_RE = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b|\?:|=>|[(){}\[\]<>,:;|.=])/gu;

export function TsSyntax({ code, dimPunctuation = true }: { code: string; dimPunctuation?: boolean }) {
  const nodes: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  TS_TOKEN_RE.lastIndex = 0;

  while ((m = TS_TOKEN_RE.exec(code)) !== null) {
    if (m.index > last) {
      nodes.push(<span key={`ws-${last}`}>{code.slice(last, m.index)}</span>);
    }
    const tok = m[0];
    const nextChar = code[m.index + tok.length] ?? '';
    let color = '#e6edf3';

    if (tok.startsWith('"') || tok.startsWith("'")) {
      color = '#a5d6ff';
    } else if (/^\d/u.test(tok)) {
      color = '#79c0ff';
    } else if (TS_KEYWORDS.has(tok)) {
      color = '#ff7b72';
    } else if (TS_PRIMITIVES.has(tok)) {
      color = '#79c0ff';
    } else if (/^[A-Z][A-Za-z0-9_]*$/u.test(tok)) {
      color = '#ffa657';
    } else if (/^[a-z_$][A-Za-z0-9_$]*$/u.test(tok) && nextChar === '(') {
      color = '#d2a8ff';
    } else if (/^[(){}\[\]<>,:;|.=?:]+$/u.test(tok) || tok === '=>') {
      color = dimPunctuation ? '#8b949e' : '#c9d1d9';
    }

    nodes.push(<span key={`t-${m.index}`} style={{ color }}>{tok}</span>);
    last = m.index + tok.length;
  }
  if (last < code.length) {
    nodes.push(<span key={`tail-${last}`}>{code.slice(last)}</span>);
  }
  return <>{nodes}</>;
}

// ── Shared Isometric 3D Colors & Primitives ──

export function isoPalette(stroke: string, status: 'same' | 'added' | 'removed' | 'modified' = 'same') {
  const c = status === 'added' ? badgeColors.green : status === 'removed' ? badgeColors.red : status === 'modified' ? badgeColors.amber : stroke;
  return {
    stroke: c,
    top: `color-mix(in oklab, ${c} ${status === 'same' ? 16 : 24}%, #181d25)`,
    left: `color-mix(in oklab, ${c} ${status === 'same' ? 10 : 14}%, #11151b)`,
    right: `color-mix(in oklab, ${c} ${status === 'same' ? 13 : 18}%, #141920)`,
  };
}

/** Floating crisp dark label pill beneath an isometric 3D shape. */
export function IsoLabelPill({
  y = 40,
  title,
  sub,
  subColor,
  strike = false,
  width,
  borderColor = 'var(--border)',
}: {
  y?: number;
  title: string;
  sub?: string;
  subColor?: string;
  strike?: boolean;
  width?: number;
  borderColor?: string;
}) {
  const h = sub ? 32 : 22;
  const computedWidth = width ?? Math.max(114, Math.min(186, Math.max(title.length * 7.1, (sub?.length ?? 0) * 5.8) + 22));
  const clippedTitle = title.length > 24 ? `${title.slice(0, 22)}…` : title;
  const clippedSub = sub && sub.length > 28 ? `${sub.slice(0, 26)}…` : sub;
  return (
    <g transform={`translate(0, ${y})`}>
      <rect x={-computedWidth / 2} y={-11} width={computedWidth} height={h} rx="6" fill="#0d1014" fillOpacity="0.93" stroke={borderColor} strokeWidth="1" />
      <text
        x="0"
        y="3"
        textAnchor="middle"
        fill={strike ? 'var(--muted-foreground)' : 'var(--foreground)'}
        fontSize="11"
        fontWeight="600"
        fontFamily="ui-monospace, monospace"
        textDecoration={strike ? 'line-through' : undefined}
      >
        {clippedTitle}
      </text>
      {clippedSub ? (
        <text x="0" y="16" textAnchor="middle" fill={subColor ?? 'var(--muted-foreground)'} fontSize="9.5" fontWeight="600">
          {clippedSub}
        </text>
      ) : null}
    </g>
  );
}

/** Reusable isometric 3D rectangular prism (Services, Crates, Wafers, Shard Stacks, Floating Transient Handlers). */
export function IsoPrism({
  cx,
  cy,
  rx = 46,
  ry = 20,
  h = 26,
  floatY = 0,
  stroke,
  status = 'same',
  dashed = false,
  shards = 0,
  rackLeds = false,
  dimmed = false,
  selected = false,
  onClick,
  children,
}: {
  cx: number;
  cy: number;
  rx?: number;
  ry?: number;
  h?: number;
  floatY?: number;
  stroke: string;
  status?: 'same' | 'added' | 'removed' | 'modified';
  dashed?: boolean;
  shards?: number;
  rackLeds?: boolean;
  dimmed?: boolean;
  selected?: boolean;
  onClick?(): void;
  children?: ReactNode;
}) {
  const pal = isoPalette(stroke, status);
  const dash = dashed || status === 'removed' ? '4 3' : undefined;
  const sw = selected ? 2.1 : 1.4;
  const topY = -h - floatY;
  const botY = -floatY;

  return (
    <g transform={`translate(${cx}, ${cy})`} opacity={dimmed ? 0.28 : 1} onClick={onClick} style={onClick ? { cursor: 'pointer' } : undefined}>
      <ellipse cx="0" cy={ry + 6} rx={rx * 0.92} ry={ry * 0.65} fill="#000" fillOpacity={floatY > 0 ? 0.45 : 0.32} />
      <polygon points={`0,${topY - ry} ${rx},${topY} 0,${topY + ry} ${-rx},${topY}`} fill={pal.top} stroke={pal.stroke} strokeWidth={sw} strokeDasharray={dash} />
      <polygon points={`${-rx},${topY} 0,${topY + ry} 0,${botY + ry} ${-rx},${botY}`} fill={pal.left} stroke={pal.stroke} strokeWidth={sw} strokeDasharray={dash} />
      <polygon points={`${rx},${topY} 0,${topY + ry} 0,${botY + ry} ${rx},${botY}`} fill={pal.right} stroke={pal.stroke} strokeWidth={sw} strokeDasharray={dash} />

      {shards > 1 ? Array.from({ length: Math.min(5, shards) - 1 }, (_, i) => {
        const frac = (i + 1) / Math.min(5, shards);
        const yOff = topY + h * frac;
        return (
          <g key={i} stroke={pal.stroke} strokeOpacity="0.48" strokeWidth="1">
            <line x1={-rx} y1={yOff} x2="0" y2={yOff + ry} />
            <line x1="0" y1={yOff + ry} x2={rx} y2={yOff} />
          </g>
        );
      }) : null}

      {rackLeds ? [0.22, 0.5, 0.78].map((frac, i) => {
        const yOff = topY + h * frac;
        return (
          <g key={i}>
            <line x1="7" y1={yOff + ry - 3} x2={rx - 8} y2={yOff + 3} stroke={pal.stroke} strokeOpacity="0.55" strokeWidth="1.3" />
            <circle cx={rx - 5} cy={yOff + 2} r="1.7" fill={pal.stroke} />
          </g>
        );
      }) : null}

      {children}
    </g>
  );
}

/** Reusable isometric 3D hexagonal drum (Workers / Queues / Scoped Services / Agent Brain). */
export function IsoHexDrum({
  cx,
  cy,
  rx = 48,
  ry = 18,
  h = 18,
  stroke,
  status = 'same',
  dashed = false,
  chevrons = false,
  dimmed = false,
  selected = false,
  onClick,
  children,
}: {
  cx: number;
  cy: number;
  rx?: number;
  ry?: number;
  h?: number;
  stroke: string;
  status?: 'same' | 'added' | 'removed' | 'modified';
  dashed?: boolean;
  chevrons?: boolean;
  dimmed?: boolean;
  selected?: boolean;
  onClick?(): void;
  children?: ReactNode;
}) {
  const pal = isoPalette(stroke, status);
  const dash = dashed || status === 'removed' ? '4 3' : undefined;
  const sw = selected ? 2.1 : 1.4;
  const kx = rx * 0.45;
  const ty = -h;

  return (
    <g transform={`translate(${cx}, ${cy})`} opacity={dimmed ? 0.28 : 1} onClick={onClick} style={onClick ? { cursor: 'pointer' } : undefined}>
      <ellipse cx="0" cy={ry + 6} rx={rx * 0.9} ry={ry * 0.65} fill="#000" fillOpacity="0.34" />
      <polygon points={`${-kx},${ty - ry} ${kx},${ty - ry} ${rx},${ty} ${kx},${ty + ry} ${-kx},${ty + ry} ${-rx},${ty}`} fill={pal.top} stroke={pal.stroke} strokeWidth={sw} strokeDasharray={dash} />
      <polygon points={`${-rx},${ty} ${-kx},${ty + ry} ${-kx},${ry} ${-rx},0`} fill={pal.left} stroke={pal.stroke} strokeWidth={sw} strokeDasharray={dash} />
      <polygon points={`${-kx},${ty + ry} ${kx},${ty + ry} ${kx},${ry} ${-kx},${ry}`} fill={pal.right} stroke={pal.stroke} strokeWidth={sw} strokeDasharray={dash} />
      <polygon points={`${kx},${ty + ry} ${rx},${ty} ${rx},0 ${kx},${ry}`} fill={pal.left} stroke={pal.stroke} strokeWidth={sw} strokeDasharray={dash} />
      {chevrons ? (
        <g stroke={pal.stroke} strokeWidth="1.5" fill="none">
          <polyline points={`${-12},${ty - 4} ${-5},${ty} ${-12},${ty + 4}`} />
          <polyline points={`${-1},${ty - 4} ${6},${ty} ${-1},${ty + 4}`} />
          <polyline points={`${10},${ty - 4} ${17},${ty} ${10},${ty + 4}`} />
        </g>
      ) : null}
      {children}
    </g>
  );
}

/** Reusable isometric 3D Cylinder (Databases / Singletons / Gated Pedestals). */
export function IsoCylinder({
  cx,
  cy,
  rx = 40,
  ry = 14,
  h = 34,
  stroke,
  status = 'same',
  dimmed = false,
  selected = false,
  onClick,
  children,
}: {
  cx: number;
  cy: number;
  rx?: number;
  ry?: number;
  h?: number;
  stroke: string;
  status?: 'same' | 'added' | 'removed' | 'modified';
  dimmed?: boolean;
  selected?: boolean;
  onClick?(): void;
  children?: ReactNode;
}) {
  const pal = isoPalette(stroke, status);
  const sw = selected ? 2.1 : 1.4;
  return (
    <g transform={`translate(${cx}, ${cy})`} opacity={dimmed ? 0.28 : 1} onClick={onClick} style={onClick ? { cursor: 'pointer' } : undefined}>
      <ellipse cx="0" cy={ry + 5} rx={rx * 0.95} ry={ry * 0.72} fill="#000" fillOpacity="0.34" />
      <path d={`M ${-rx} ${-h} V 0 A ${rx} ${ry} 0 0 0 ${rx} 0 V ${-h} Z`} fill={pal.left} stroke={pal.stroke} strokeWidth={sw} />
      <path d={`M ${-rx} ${-h / 2} A ${rx} ${ry} 0 0 0 ${rx} ${-h / 2}`} fill="none" stroke={pal.stroke} strokeOpacity="0.42" strokeWidth="1" />
      <ellipse cx="0" cy={-h} rx={rx} ry={ry} fill={pal.top} stroke={pal.stroke} strokeWidth={sw} />
      <ellipse cx="0" cy={-h} rx={rx * 0.52} ry={ry * 0.5} fill="none" stroke={pal.stroke} strokeOpacity="0.38" strokeWidth="1" />
      {children}
    </g>
  );
}

/** Reusable isometric angled screen slab (Frontend Apps / Caller Device). */
export function IsoScreenSlab({
  cx,
  cy,
  rx = 50,
  ry = 19,
  stroke,
  status = 'same',
  dimmed = false,
  selected = false,
  onClick,
  children,
}: {
  cx: number;
  cy: number;
  rx?: number;
  ry?: number;
  stroke: string;
  status?: 'same' | 'added' | 'removed' | 'modified';
  dimmed?: boolean;
  selected?: boolean;
  onClick?(): void;
  children?: ReactNode;
}) {
  const pal = isoPalette(stroke, status);
  const sw = selected ? 2.1 : 1.4;
  return (
    <g transform={`translate(${cx}, ${cy})`} opacity={dimmed ? 0.28 : 1} onClick={onClick} style={onClick ? { cursor: 'pointer' } : undefined}>
      <ellipse cx="0" cy={ry + 7} rx={rx * 0.9} ry={ry * 0.65} fill="#000" fillOpacity="0.34" />
      <polygon points={`0,${-ry - 10} ${rx},-10 0,${ry - 10} ${-rx},-10`} fill={pal.top} stroke={pal.stroke} strokeWidth={sw} />
      <polygon points={`${-rx},-10 0,${ry - 10} 0,${ry} ${-rx},0`} fill={pal.left} stroke={pal.stroke} strokeWidth={sw} />
      <polygon points={`${rx},-10 0,${ry - 10} 0,${ry} ${rx},0`} fill={pal.right} stroke={pal.stroke} strokeWidth={sw} />
      <polygon points={`0,${-ry - 3} ${rx - 14},-10 0,${ry - 17} ${-(rx - 14)},-10`} fill="none" stroke={pal.stroke} strokeOpacity="0.45" strokeWidth="1" />
      <circle cx={-15} cy={-16} r="2" fill={badgeColors.red} />
      <circle cx={-8} cy={-13} r="2" fill={badgeColors.amber} />
      <circle cx={-1} cy={-10} r="2" fill={badgeColors.green} />
      {children}
    </g>
  );
}

/** Smooth orthogonal rounded-elbow path between (x1, y1) and (x2, y2). */
export function elbowPathH(x1: number, y1: number, x2: number, y2: number): string {
  if (Math.abs(y1 - y2) < 2) return `M ${x1} ${y1} H ${x2}`;
  const midX = x1 + (x2 - x1) * 0.5;
  const r = Math.min(8, Math.abs(y2 - y1) / 2, Math.abs(x2 - x1) / 3);
  const dirY = y2 > y1 ? 1 : -1;
  const dirX = x2 >= x1 ? 1 : -1;
  return `M ${x1} ${y1} H ${midX - dirX * r} Q ${midX} ${y1} ${midX} ${y1 + dirY * r} V ${y2 - dirY * r} Q ${midX} ${y2} ${midX + dirX * r} ${y2} H ${x2}`;
}

/** Vertical top-to-bottom orthogonal rounded-elbow path between (x1, y1) and (x2, y2). */
export function elbowPathV(x1: number, y1: number, x2: number, y2: number): string {
  if (Math.abs(x1 - x2) < 2) return `M ${x1} ${y1} V ${y2}`;
  const midY = y1 + (y2 - y1) * 0.5;
  const r = Math.min(8, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 3);
  const dirX = x2 > x1 ? 1 : -1;
  const dirY = y2 >= y1 ? 1 : -1;
  return `M ${x1} ${y1} V ${midY - dirY * r} Q ${x1} ${midY} ${x1 + dirX * r} ${midY} H ${x2 - dirX * r} Q ${x2} ${midY} ${x2} ${midY + dirY * r} V ${y2}`;
}

/** Animated stepped orthogonal edge between two points. */
export function IsoEdge({
  d,
  status = 'same',
  markerPrefix,
  dimmed = false,
  animate = true,
}: {
  d: string;
  status?: 'same' | 'added' | 'removed' | 'modified';
  markerPrefix: string;
  dimmed?: boolean;
  animate?: boolean;
}) {
  const stroke = status === 'added' ? badgeColors.green : status === 'removed' ? badgeColors.red : status === 'modified' ? badgeColors.amber : 'var(--muted-foreground)';
  const marker = status === 'added' ? `url(#${markerPrefix}-green)` : status === 'removed' ? `url(#${markerPrefix}-red)` : status === 'modified' ? `url(#${markerPrefix}-amber)` : `url(#${markerPrefix}-muted)`;
  return (
    <g opacity={dimmed ? 0.18 : 1}>
      <path
        d={d}
        fill="none"
        stroke={stroke}
        strokeWidth={status === 'same' ? 1.5 : 2.2}
        strokeDasharray={status === 'removed' ? '5 4' : undefined}
        markerEnd={marker}
      />
      {animate && !dimmed && (status === 'added' || status === 'modified') ? (
        <circle r="3.2" fill={stroke}>
          <animateMotion dur="2s" repeatCount="indefinite" path={d} />
        </circle>
      ) : null}
    </g>
  );
}
