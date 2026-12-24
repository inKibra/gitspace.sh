import { useMemo, useState } from 'react';
import type { z } from 'zod';
import { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import { Badge, Button, badgeColors, useShape } from '@gitspace/ui';
import { Copy01, PauseCircle, PlayCircle, RefreshCcw01, ShieldTick } from '@untitledui/icons';

type HopRaceProps = z.output<typeof gitspaceUiCatalog.components.HopRace.props>;
type ConfigDiffProps = z.output<typeof gitspaceUiCatalog.components.ConfigDiff.props>;

const CHANGE_TONE: Record<'added' | 'removed' | 'changed' | 'same', string | null> = {
  added: badgeColors.green,
  removed: badgeColors.red,
  changed: badgeColors.amber,
  same: null,
};

const LANE_COLOR: Record<HopRaceProps['lanes'][number]['tone'], string> = {
  before: badgeColors.red,
  current: badgeColors.amber,
  after: badgeColors.green,
  target: badgeColors.blue,
};

function formatTime(value: number, unit: 'ms' | 'seconds'): string {
  const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${rounded} ${unit === 'seconds' ? 's' : 'ms'}`;
}

/**
 * Continuous Ping-Pong Bouncing-Ball SpeedRace comparator:
 * Each lane bounces continuously left ↔ right between endpoints at the real cadence of its duration
 * so reviewers physically feel the speed difference (slow slog vs rapid ping-pong), with glowing comet
 * trails, wall impact flashes, and live round-trip bounce counters.
 */
export function HopRaceView({ title, unit = 'ms', targetBudget, targetLabel, lanes }: HopRaceProps) {
  const shape = useShape();
  const resolvedUnit = unit ?? 'ms';
  const laneMeta = useMemo(() => lanes.map((lane) => {
    const total = lane.hops.reduce((sum, hop) => sum + hop.duration, 0);
    const leftNode = lane.nodes[0] ?? 'Client';
    const rightNode = lane.nodes[lane.nodes.length - 1] ?? 'Server';
    return { lane, total: Math.max(0.1, total), leftNode, rightNode };
  }), [lanes]);

  const maxTotal = useMemo(() => Math.max(1, ...laneMeta.map((m) => m.total), targetBudget ?? 0), [laneMeta, targetBudget]);
  // Visual cycle: the slowest lane makes one full left->right->left round-trip in ~3.2 s at 1x speed.
  const SLOW_RT_WALL_MS = 3200;

  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState<0.5 | 1 | 2>(1);
  const [resetEpoch, setResetEpoch] = useState(0);
  const [trips, setTrips] = useState<Record<string, number>>({});

  const speedup = laneMeta.length === 2 && laneMeta[0]!.total > 0 && laneMeta[1]!.total > 0
    ? laneMeta[0]!.total / laneMeta[1]!.total
    : null;
  const hopReduction = laneMeta.length === 2
    ? `${laneMeta[0]!.lane.hops.length} → ${laneMeta[1]!.lane.hops.length} hops`
    : `${laneMeta[0]?.lane.hops.length ?? 0} hops`;

  return (
    <figure data-block-type="HopRace" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          {speedup !== null && speedup >= 1.15 ? (
            <Badge size="compact" color="green">
              {speedup >= 10 ? `${Math.round(speedup)}×` : `${speedup.toFixed(1)}×`} faster · {hopReduction}
            </Badge>
          ) : (
            <Badge size="compact" color="blue">{hopReduction}</Badge>
          )}
          {targetBudget ? (
            <span className="font-mono text-[11px] text-muted-foreground">
              Budget: {formatTime(targetBudget, resolvedUnit)}{targetLabel ? ` (${targetLabel})` : ''}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="compact" variant="secondary" onClick={() => setPlaying((p) => !p)}>
            {playing ? <PauseCircle width={14} height={14} /> : <PlayCircle width={14} height={14} />}
            <span>{playing ? 'Pause' : 'Play'}</span>
          </Button>
          <Button type="button" size="compact" variant="ghost" aria-label="Reset counters" onClick={() => { setTrips({}); setResetEpoch((n) => n + 1); }}>
            <RefreshCcw01 width={13} height={13} />
          </Button>
          <div className="inline-flex rounded-md border border-border bg-surface-2 p-0.5 font-mono text-[10.5px]">
            {([0.5, 1, 2] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setSpeed(s)}
                className={`rounded px-1.5 py-0.5 ${speed === s ? 'bg-foreground text-background font-semibold' : 'text-muted-foreground hover:text-foreground'}`}
              >
                {s}×
              </button>
            ))}
          </div>
        </div>
      </figcaption>

      {/* Continuous GPU-Composited Ping-Pong Chambers (zero per-frame React re-renders) */}
      <style>{`@keyframes gs-pingpong{0%{left:5%}100%{left:95%}}`}</style>
      <div className="flex flex-col gap-2.5">
        {laneMeta.map(({ lane, total, leftNode, rightNode }) => {
          const color = LANE_COLOR[lane.tone];
          const halfTripWallMs = Math.max(210, (total / maxTotal) * (SLOW_RT_WALL_MS / 2)) / speed;
          const completedTrips = trips[lane.id] ?? 0;

          return (
            <div key={`${lane.id}-${resetEpoch}`} className={`${shape.item} flex flex-col gap-2 border border-border bg-[#0d1014] p-3`}>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                <div className="flex items-center gap-2">
                  <span className="size-2.5 rounded-full" style={{ background: color }} />
                  <span className="font-semibold text-foreground">{lane.label}</span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {formatTime(total, resolvedUnit)} / trip · {lane.hops.length} hop{lane.hops.length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="flex items-center gap-2 font-mono text-[11.5px] tabular-nums">
                  <span className="rounded-full px-2 py-0.5 font-semibold" style={{ color, background: `color-mix(in oklab, ${color} 16%, transparent)` }}>
                    {completedTrips} trip{completedTrips === 1 ? '' : 's'}
                  </span>
                </div>
              </div>

              {/* Horizontal Ping-Pong Track */}
              <div className="grid grid-cols-[minmax(70px,110px)_1fr_minmax(70px,110px)] items-center gap-2.5">
                <div className="truncate rounded-md border border-border bg-surface-1 px-2 py-1 text-center font-mono text-[11px] text-foreground">
                  {leftNode}
                </div>

                <div className="relative h-8 overflow-hidden rounded-full border border-border/80 bg-surface-2/60">
                  {lane.nodes.length > 2 ? lane.nodes.slice(1, -1).map((mid, i) => {
                    const pct = ((i + 1) / (lane.nodes.length - 1)) * 100;
                    return (
                      <span
                        key={`${lane.id}-mid-${mid}`}
                        title={mid}
                        className="absolute top-1/2 h-3 w-px -translate-y-1/2 bg-border"
                        style={{ left: `${pct}%` }}
                      />
                    );
                  }) : null}
                  <div className="absolute top-1/2 right-3 left-3 h-px -translate-y-1/2 border-t border-dashed border-border/60" />

                  <div
                    onAnimationIteration={() => setTrips((prev) => ({ ...prev, [lane.id]: (prev[lane.id] ?? 0) + 1 }))}
                    className="absolute top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full"
                    style={{
                      left: '5%',
                      background: color,
                      boxShadow: `0 0 12px ${color}, 0 0 22px color-mix(in oklab, ${color} 45%, transparent)`,
                      animationName: 'gs-pingpong',
                      animationDuration: `${Math.round(halfTripWallMs)}ms`,
                      animationTimingFunction: 'ease-in-out',
                      animationIterationCount: 'infinite',
                      animationDirection: 'alternate',
                      animationPlayState: playing ? 'running' : 'paused',
                    }}
                  />
                </div>

                <div className="truncate rounded-md border border-border bg-surface-1 px-2 py-1 text-center font-mono text-[11px] text-foreground">
                  {rightNode}
                </div>
              </div>

              {/* Compact hop breakdown chips */}
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-muted-foreground">
                {lane.hops.map((hop, idx) => (
                  <span key={`${lane.id}-hop-${idx}`} className="rounded border border-border/60 bg-surface-1/70 px-1.5 py-0.5">
                    {hop.label} <span className="text-foreground/80">({formatTime(hop.duration, resolvedUnit)})</span>
                  </span>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </figure>
  );
}

/**
 * Cross-Environment Truth Matrix ConfigDiff (also handles policy/permission/flag diffs):
 * Renders environments/scopes as columns and config keys as rows so reviewers scan what changed
 * vs what stayed UNTOUCHED at a glance, with blast-radius badges and a copyable rollback command.
 */
export function ConfigDiffView({ title, rollback, scopes }: ConfigDiffProps) {
  const shape = useShape();
  const [copiedRollback, setCopiedRollback] = useState(false);

  const counts = useMemo(() => {
    let added = 0;
    let changed = 0;
    let removed = 0;
    let untouched = 0;
    for (const s of scopes) {
      if (s.status === 'untouched') untouched++;
      for (const e of s.entries) {
        if (e.change === 'added') added++;
        else if (e.change === 'changed') changed++;
        else if (e.change === 'removed') removed++;
      }
    }
    return { added, changed, removed, untouched };
  }, [scopes]);

  // Unique union of keys in appearance order across all scopes
  const allKeys = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const s of scopes) {
      for (const e of s.entries) {
        if (!seen.has(e.key)) {
          seen.add(e.key);
          ordered.push(e.key);
        }
      }
    }
    return ordered;
  }, [scopes]);

  const scopeEntryMaps = useMemo(
    () => scopes.map((s) => new Map(s.entries.map((e) => [e.key, e]))),
    [scopes],
  );

  const copyRollback = () => {
    if (!rollback) return;
    navigator.clipboard?.writeText(rollback).catch(() => {});
    setCopiedRollback(true);
    setTimeout(() => setCopiedRollback(false), 1400);
  };

  return (
    <figure data-block-type="ConfigDiff" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          {counts.added ? <Badge size="compact" color="green">+{counts.added} added</Badge> : null}
          {counts.changed ? <Badge size="compact" color="amber">~{counts.changed} changed</Badge> : null}
          {counts.removed ? <Badge size="compact" color="red">−{counts.removed} removed</Badge> : null}
          {counts.untouched ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              <ShieldTick width={11} height={11} className="text-emerald-400" />
              {counts.untouched} untouched
            </span>
          ) : null}
        </div>
      </figcaption>

      {/* Truth Matrix Table */}
      <div className={`${shape.item} overflow-x-auto border border-border bg-[#0d1014]`}>
        <table className="w-full border-collapse text-left font-mono text-[12px]">
          <thead>
            <tr className="border-b border-border bg-surface-2/80">
              <th className="min-w-[170px] border-r border-border/70 px-3.5 py-2.5 font-sans text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Setting / Key
              </th>
              {scopes.map((scope) => {
                const isUntouched = scope.status === 'untouched';
                const stripe = scope.status === 'added'
                  ? badgeColors.green
                  : scope.status === 'removed'
                    ? badgeColors.red
                    : scope.status === 'changed'
                      ? badgeColors.amber
                      : 'var(--border)';
                return (
                  <th
                    key={scope.name}
                    className="min-w-[180px] border-r border-border/50 px-3.5 py-2.5 last:border-r-0"
                    style={{ boxShadow: `inset 0 2.5px 0 0 ${stripe}` }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[12px] font-semibold text-foreground">{scope.name}</span>
                      <span
                        className="shrink-0 rounded-full px-2 py-0.5 font-sans text-[10px] font-semibold uppercase tracking-wide"
                        style={
                          isUntouched
                            ? { color: 'var(--muted-foreground)', background: 'var(--surface-1)' }
                            : { color: stripe, background: `color-mix(in oklab, ${stripe} 16%, transparent)` }
                        }
                      >
                        {isUntouched ? 'Untouched' : scope.blastRadius ?? scope.status}
                      </span>
                    </div>
                    {scope.subtitle ? (
                      <div className="mt-0.5 font-sans text-[10.5px] font-normal text-muted-foreground">{scope.subtitle}</div>
                    ) : null}
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody className="divide-y divide-border/50">
            {allKeys.length === 0 ? (
              <tr>
                <td colSpan={scopes.length + 1} className="px-4 py-4 text-center font-sans text-[12px] text-muted-foreground">
                  No configuration keys changed across these scopes.
                </td>
              </tr>
            ) : allKeys.map((key) => (
              <tr key={key} className="hover:bg-surface-2/30">
                <td className="border-r border-border/70 px-3.5 py-2.5 font-medium text-foreground">{key}</td>
                {scopes.map((scope, idx) => {
                  const entry = scopeEntryMaps[idx]?.get(key);
                  if (!entry) {
                    return (
                      <td key={`${scope.name}-${key}`} className="border-r border-border/50 px-3.5 py-2.5 text-[11px] text-muted-foreground/60 last:border-r-0">
                        {scope.status === 'untouched' ? 'unchanged' : '—'}
                      </td>
                    );
                  }
                  const tone = CHANGE_TONE[entry.change];
                  const bg = tone ? `color-mix(in oklab, ${tone} 9%, transparent)` : undefined;
                  return (
                    <td
                      key={`${scope.name}-${key}`}
                      className="border-r border-border/50 px-3.5 py-2.5 align-top last:border-r-0"
                      style={bg ? { background: bg } : undefined}
                    >
                      <div className="flex flex-wrap items-baseline gap-1.5 text-[11.5px]">
                        {entry.before !== null && entry.before !== undefined ? (
                          <span className={entry.change === 'same' ? 'text-muted-foreground' : 'text-muted-foreground line-through'}>
                            {entry.before}
                          </span>
                        ) : null}
                        {entry.change === 'changed' && entry.before !== undefined && entry.after !== undefined ? (
                          <span className="text-muted-foreground">→</span>
                        ) : null}
                        {entry.after !== null && entry.after !== undefined ? (
                          <span className="font-semibold" style={{ color: tone ?? 'var(--foreground)' }}>
                            {entry.after}
                          </span>
                        ) : null}
                      </div>
                      {entry.note ? (
                        <div className="mt-0.5 font-sans text-[11px] text-muted-foreground">{entry.note}</div>
                      ) : null}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {rollback ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-2/70 px-3 py-1.5 text-[11.5px]">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">Rollback:</span>
            <code className="truncate font-mono text-[11px] text-foreground/90">{rollback}</code>
          </div>
          <button
            type="button"
            onClick={copyRollback}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-surface-1 px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground hover:text-foreground"
          >
            <Copy01 width={11} height={11} />
            {copiedRollback ? 'Copied' : 'Copy'}
          </button>
        </div>
      ) : null}
    </figure>
  );
}
