import { useEffect, useMemo, useState } from 'react';
import type { z } from 'zod';
import { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import { Badge, Button, badgeColors, useShape } from '@gitspace/ui';
import {
  AlertCircle,
  CheckCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy01,
  PauseCircle,
  Play,
  SearchSm,
  XClose,
} from '@untitledui/icons';
import {
  IsoCylinder,
  IsoHexDrum,
  IsoPrism,
  IsoScreenSlab,
  ViewModeToggle,
  type ProjectionViewMode,
} from './isoPrimitives.js';

type SpanWaterfallProps = z.output<typeof gitspaceUiCatalog.components.SpanWaterfall.props>;
type TimedSequenceProps = z.output<typeof gitspaceUiCatalog.components.TimedSequence.props>;

const SERVICE_PALETTE: ReadonlyArray<keyof typeof badgeColors> = [
  'violet', 'amber', 'teal', 'blue', 'green', 'rose', 'indigo', 'orange', 'cyan',
];

function assignServiceColors(services: readonly string[]): Map<string, keyof typeof badgeColors> {
  const map = new Map<string, keyof typeof badgeColors>();
  for (const svc of services) {
    if (!map.has(svc)) {
      map.set(svc, SERVICE_PALETTE[map.size % SERVICE_PALETTE.length]!);
    }
  }
  return map;
}

// ── 1. SpanWaterfallView ──

export function SpanWaterfallView({ title, traceId, totalMs: explicitTotalMs, spans }: SpanWaterfallProps) {
  const shape = useShape();
  const [query, setQuery] = useState('');
  const [serviceFilter, setServiceFilter] = useState<string | null>(null);
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [onlySlow, setOnlySlow] = useState(false);
  const [onlyCritical, setOnlyCritical] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const firstErr = spans.find((s) => s.status === 'error' || s.status === 'retry');
    return firstErr?.id ?? spans[0]?.id ?? null;
  });
  const [detailTab, setDetailTab] = useState<'attributes' | 'events' | 'error'>('attributes');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const totalMs = useMemo(
    () => Math.max(1, explicitTotalMs ?? 0, ...spans.map((s) => s.startMs + s.durationMs)),
    [explicitTotalMs, spans],
  );
  const slowThresholdMs = useMemo(() => Math.max(10, Math.round(totalMs * 0.14)), [totalMs]);
  const serviceColorMap = useMemo(() => assignServiceColors(spans.map((s) => s.service)), [spans]);
  const services = useMemo(() => Array.from(serviceColorMap.entries()), [serviceColorMap]);

  const byId = useMemo(() => new Map(spans.map((s) => [s.id, s])), [spans]);
  const childrenMap = useMemo(() => {
    const m = new Map<string, SpanWaterfallProps['spans'][number][]>();
    for (const s of spans) {
      if (!s.parentId || !byId.has(s.parentId)) continue;
      const arr = m.get(s.parentId) ?? [];
      arr.push(s);
      m.set(s.parentId, arr);
    }
    return m;
  }, [spans, byId]);

  const depthOf = (id: string): number => {
    let d = 0;
    const seen = new Set<string>([id]);
    let cur = byId.get(id);
    while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      d += 1;
      cur = byId.get(cur.parentId);
    }
    return d;
  };

  const selfTimeOf = (span: SpanWaterfallProps['spans'][number]): number => {
    const kids = childrenMap.get(span.id) ?? [];
    if (kids.length === 0) return span.durationMs;
    const intervals = kids
      .map((k) => [Math.max(span.startMs, k.startMs), Math.min(span.startMs + span.durationMs, k.startMs + k.durationMs)] as const)
      .filter(([a, b]) => b > a)
      .sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let curStart = -1;
    let curEnd = -1;
    for (const [a, b] of intervals) {
      if (a > curEnd) {
        if (curEnd > curStart) covered += curEnd - curStart;
        curStart = a;
        curEnd = b;
      } else {
        curEnd = Math.max(curEnd, b);
      }
    }
    if (curEnd > curStart) covered += curEnd - curStart;
    return Math.max(0, Math.round((span.durationMs - covered) * 10) / 10);
  };

  const errCount = useMemo(() => spans.filter((s) => s.status === 'error' || s.status === 'retry').length, [spans]);
  const slowCount = useMemo(() => spans.filter((s) => s.durationMs >= slowThresholdMs).length, [spans, slowThresholdMs]);
  const hasCritical = useMemo(() => spans.some((s) => s.critical), [spans]);

  const q = query.trim().toLowerCase();
  const hasFilter = Boolean(q || serviceFilter || onlyErrors || onlySlow || onlyCritical);

  const matchingIds = useMemo(() => {
    const set = new Set<string>();
    for (const s of spans) {
      const st = s.status ?? 'ok';
      if (serviceFilter && s.service !== serviceFilter) continue;
      if (onlyErrors && st === 'ok') continue;
      if (onlySlow && s.durationMs < slowThresholdMs) continue;
      if (onlyCritical && !s.critical) continue;
      if (q) {
        const tagStr = s.tags ? Object.entries(s.tags).map(([k, v]) => `${k}=${v}`).join(' ') : '';
        const evStr = (s.events ?? []).map((e) => `${e.name} ${e.detail ?? ''}`).join(' ');
        const hay = `${s.service} ${s.operation} ${st} ${tagStr} ${evStr}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      set.add(s.id);
    }
    return set;
  }, [spans, q, serviceFilter, onlyErrors, onlySlow, onlyCritical, slowThresholdMs]);

  const visibleSpans = useMemo(() => {
    const ancestors = new Set<string>();
    if (hasFilter) {
      for (const id of matchingIds) {
        let cur = byId.get(id);
        const seen = new Set<string>([id]);
        while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
          seen.add(cur.parentId);
          ancestors.add(cur.parentId);
          cur = byId.get(cur.parentId);
        }
      }
    }
    return spans.filter((s) => {
      let cur = s.parentId ? byId.get(s.parentId) : undefined;
      const seen = new Set<string>([s.id]);
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (collapsed[cur.id]) return false;
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      if (!hasFilter) return true;
      return matchingIds.has(s.id) || ancestors.has(s.id);
    });
  }, [spans, hasFilter, matchingIds, collapsed, byId]);

  const selectSpan = (id: string) => {
    setSelectedId(id);
    const sp = byId.get(id);
    if (sp && detailTab === 'error' && !sp.error) setDetailTab('attributes');
  };

  const selected = selectedId ? byId.get(selectedId) ?? null : null;
  const selectedIdx = selected ? visibleSpans.findIndex((s) => s.id === selected.id) : -1;
  const selectedSelfMs = selected ? selfTimeOf(selected) : 0;
  const selectedChildMs = selected ? Math.max(0, Math.round((selected.durationMs - selectedSelfMs) * 10) / 10) : 0;
  const selectedParent = selected?.parentId ? byId.get(selected.parentId) ?? null : null;

  const copySpanId = (id: string) => {
    const full = traceId ? `${traceId}:${id}` : id;
    navigator.clipboard?.writeText(full).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1400);
  };

  const ticks = [0, Math.round(totalMs * 0.25), Math.round(totalMs * 0.5), Math.round(totalMs * 0.75), Math.round(totalMs)];

  return (
    <figure data-block-type="SpanWaterfall" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          <Badge size="compact" color="blue">{spans.length} spans · {Math.round(totalMs)} ms</Badge>
          {errCount > 0 ? <Badge size="compact" color="red">{errCount} error / retry</Badge> : null}
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">
          {hasFilter ? `${matchingIds.size} matching` : `${services.length} services · click a span to inspect`}
        </span>
      </figcaption>

      {/* Search + quick filter toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <SearchSm width={13} height={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search spans, services, tags, events..."
            className="w-full rounded-md border border-border bg-surface-2 py-1.5 pr-7 pl-8 text-[12px] text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <XClose width={12} height={12} />
            </button>
          ) : null}
        </div>
        {errCount > 0 ? (
          <Button type="button" size="compact" variant={onlyErrors ? 'primary' : 'secondary'} onClick={() => setOnlyErrors((v) => !v)}>
            Errors / Retries ({errCount})
          </Button>
        ) : null}
        {slowCount > 0 ? (
          <Button type="button" size="compact" variant={onlySlow ? 'primary' : 'secondary'} onClick={() => setOnlySlow((v) => !v)}>
            Slow ≥{slowThresholdMs}ms ({slowCount})
          </Button>
        ) : null}
        {hasCritical ? (
          <Button type="button" size="compact" variant={onlyCritical ? 'primary' : 'secondary'} onClick={() => setOnlyCritical((v) => !v)}>
            Critical path
          </Button>
        ) : null}
      </div>

      {/* Service pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setServiceFilter(null)}
          className={`rounded-full border px-2 py-0.5 font-mono text-[11px] transition ${serviceFilter === null ? 'border-foreground/40 bg-surface-2 font-semibold text-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`}
        >
          all services ({spans.length})
        </button>
        {services.map(([svc, color]) => (
          <button
            key={svc}
            type="button"
            onClick={() => setServiceFilter(serviceFilter === svc ? null : svc)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[11px] transition ${serviceFilter === svc ? 'border-foreground/40 bg-surface-2 font-semibold text-foreground' : 'border-border text-muted-foreground hover:text-foreground'}`}
          >
            <span className="size-2 rounded-full" style={{ background: badgeColors[color] }} />
            {svc}
          </button>
        ))}
      </div>

      {/* Waterfall Table */}
      <div className={`${shape.item} overflow-hidden border border-border bg-[#0d1014]`}>
        <div className="grid grid-cols-[minmax(220px,36%)_1fr] border-b border-border bg-surface-2/80 text-[10.5px] font-medium text-muted-foreground">
          <div className="border-r border-border px-3 py-1.5">SERVICE &amp; SPAN OPERATION</div>
          <div className="relative flex items-center justify-between px-3 py-1.5 font-mono">
            {ticks.map((t, idx) => <span key={`${t}-${idx}`}>{t} ms</span>)}
          </div>
        </div>

        {visibleSpans.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-muted-foreground">No spans match that filter.</div>
        ) : (
          <div className="divide-y divide-border/50">
            {visibleSpans.map((span) => {
              const depth = depthOf(span.id);
              const kids = childrenMap.get(span.id) ?? [];
              const isCollapsed = Boolean(collapsed[span.id]);
              const isMatch = !hasFilter || matchingIds.has(span.id);
              const isSelected = selected?.id === span.id;
              const leftPct = (span.startMs / totalMs) * 100;
              const widthPct = Math.max(1.5, (span.durationMs / totalMs) * 100);
              const svcColor = serviceColorMap.get(span.service) ?? 'blue';
              const st = span.status ?? 'ok';
              const barColor = st === 'error' ? badgeColors.red : st === 'retry' ? badgeColors.amber : badgeColors[svcColor];

              return (
                <div
                  key={span.id}
                  role="button"
                  tabIndex={0}
                  data-span-row={span.id}
                  onClick={() => selectSpan(span.id)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectSpan(span.id); } }}
                  className={`grid cursor-pointer grid-cols-[minmax(220px,36%)_1fr] items-center transition ${isSelected ? 'bg-primary/12' : 'hover:bg-surface-2/50'} ${!isMatch ? 'opacity-40' : ''}`}
                >
                  <div className="flex min-w-0 items-center gap-1.5 border-r border-border/60 py-2 pr-2" style={{ paddingLeft: `${10 + depth * 14}px` }}>
                    {kids.length > 0 ? (
                      <button
                        type="button"
                        aria-label={isCollapsed ? `Expand ${span.operation}` : `Collapse ${span.operation}`}
                        onClick={(e) => { e.stopPropagation(); setCollapsed((prev) => ({ ...prev, [span.id]: !prev[span.id] })); }}
                        className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                      >
                        {isCollapsed ? <ChevronRight width={11} height={11} /> : <ChevronDown width={11} height={11} />}
                      </button>
                    ) : <span className="size-4 shrink-0" />}
                    <span className="size-2 shrink-0 rounded-full" style={{ background: badgeColors[svcColor] }} />
                    <span className="shrink-0 font-mono text-[11px] font-semibold text-muted-foreground">{span.service}</span>
                    <span className={`min-w-0 truncate font-mono text-[11.5px] ${isSelected ? 'font-semibold text-foreground' : 'text-foreground/90'}`}>{span.operation}</span>
                    {st === 'error' ? <AlertCircle width={12} height={12} className="shrink-0 text-red-400" /> : null}
                  </div>

                  <div className="relative h-8 px-3">
                    <div className="pointer-events-none absolute inset-y-0 right-3 left-3 flex justify-between">
                      {ticks.map((t, idx) => <span key={`${t}-${idx}`} className="h-full w-px bg-border/30" />)}
                    </div>
                    <div className="relative h-full w-full">
                      <div
                        className="absolute top-1/2 h-3.5 -translate-y-1/2 rounded-[3px] transition-all"
                        style={{
                          left: `${leftPct}%`,
                          width: `${widthPct}%`,
                          background: `color-mix(in oklab, ${barColor} ${isSelected ? 92 : 76}%, transparent)`,
                          boxShadow: isSelected ? `0 0 0 1.5px ${barColor}` : undefined,
                        }}
                      >
                        {(span.events ?? []).map((ev, i) => {
                          const evPct = span.durationMs > 0 ? Math.min(98, Math.max(2, (ev.offsetMs / span.durationMs) * 100)) : 50;
                          const evColor = ev.level === 'error' ? '#fca5a5' : ev.level === 'warn' ? '#fde68a' : '#f8fafc';
                          return (
                            <span
                              key={`${ev.name}-${i}`}
                              title={`+${ev.offsetMs}ms ${ev.name}`}
                              className="absolute top-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border border-black/50"
                              style={{ left: `${evPct}%`, background: evColor }}
                            />
                          );
                        })}
                      </div>
                      <span
                        className="absolute top-1/2 -translate-y-1/2 font-mono text-[10px] whitespace-nowrap text-muted-foreground"
                        style={leftPct + widthPct > 78
                          ? { right: `${100 - leftPct + 1.2}%` }
                          : { left: `${leftPct + widthPct + 1}%` }}
                      >
                        {span.durationMs}ms{st === 'error' ? ' · err' : st === 'retry' ? ' · retry' : ''}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Expandable Span Detail Drawer */}
      {selected ? (
        <div data-span-detail-drawer className={`${shape.item} overflow-hidden border border-border bg-[#0d1014]`}>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2/80 px-3.5 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {(selected.status ?? 'ok') === 'error'
                ? <AlertCircle width={14} height={14} className="shrink-0 text-red-400" />
                : (selected.status ?? 'ok') === 'retry'
                  ? <AlertCircle width={14} height={14} className="shrink-0 text-amber-400" />
                  : <CheckCircle width={14} height={14} className="shrink-0 text-emerald-400" />}
              <span className="size-2 shrink-0 rounded-full" style={{ background: badgeColors[serviceColorMap.get(selected.service) ?? 'blue'] }} />
              <span className="font-mono text-[12px] font-semibold text-foreground">{selected.service} · {selected.operation}</span>
              {selected.critical ? <Badge size="compact" color="blue">Critical path</Badge> : null}
              <Badge size="compact" color={(selected.status ?? 'ok') === 'error' ? 'red' : (selected.status ?? 'ok') === 'retry' ? 'amber' : 'green'}>
                {(selected.status ?? 'ok').toUpperCase()}
              </Badge>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => copySpanId(selected.id)}
                className="inline-flex items-center gap-1 rounded border border-border bg-surface-1 px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground hover:text-foreground"
              >
                <Copy01 width={11} height={11} />
                {copiedId === selected.id ? 'Copied' : traceId ? `${traceId.slice(0, 10)}…:${selected.id}` : selected.id}
              </button>
              <button
                type="button"
                aria-label="Previous span"
                disabled={selectedIdx <= 0}
                onClick={() => { if (selectedIdx > 0) selectSpan(visibleSpans[selectedIdx - 1]!.id); }}
                className="rounded border border-border bg-surface-1 p-1 text-muted-foreground hover:text-foreground disabled:opacity-35"
              >
                <ChevronUp width={12} height={12} />
              </button>
              <button
                type="button"
                aria-label="Next span"
                disabled={selectedIdx < 0 || selectedIdx >= visibleSpans.length - 1}
                onClick={() => { if (selectedIdx >= 0 && selectedIdx < visibleSpans.length - 1) selectSpan(visibleSpans[selectedIdx + 1]!.id); }}
                className="rounded border border-border bg-surface-1 p-1 text-muted-foreground hover:text-foreground disabled:opacity-35"
              >
                <ChevronDown width={12} height={12} />
              </button>
              <button
                type="button"
                aria-label="Close span details"
                onClick={() => setSelectedId(null)}
                className="rounded border border-border bg-surface-1 p-1 text-muted-foreground hover:text-foreground"
              >
                <XClose width={12} height={12} />
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-2 border-b border-border/70 px-3.5 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>start <strong className="text-foreground">+{selected.startMs}ms</strong></span>
                <span>total <strong className="text-foreground">{selected.durationMs}ms</strong> ({((selected.durationMs / totalMs) * 100).toFixed(1)}%)</span>
                <span>self <strong className="text-foreground">{selectedSelfMs}ms</strong></span>
                <span>children <strong className="text-foreground">{selectedChildMs}ms</strong></span>
              </div>
              {selectedParent ? (
                <button type="button" onClick={() => selectSpan(selectedParent.id)} className="text-primary hover:underline">
                  Parent: {selectedParent.service} · {selectedParent.operation} ↑
                </button>
              ) : <span>Root span</span>}
            </div>
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-surface-2">
              <div
                style={{
                  width: `${selected.durationMs > 0 ? (selectedSelfMs / selected.durationMs) * 100 : 100}%`,
                  background: badgeColors[serviceColorMap.get(selected.service) ?? 'blue'],
                }}
              />
              {selectedChildMs > 0 ? (
                <div
                  style={{
                    width: `${(selectedChildMs / selected.durationMs) * 100}%`,
                    background: `color-mix(in oklab, ${badgeColors[serviceColorMap.get(selected.service) ?? 'blue']} 32%, transparent)`,
                  }}
                />
              ) : null}
            </div>
          </div>

          <div className="flex items-center gap-1 border-b border-border/70 bg-surface-2/40 px-3.5 py-1.5 text-[11.5px]">
            <button
              type="button"
              onClick={() => setDetailTab('attributes')}
              className={`rounded px-2.5 py-1 font-medium transition ${detailTab === 'attributes' ? 'bg-surface-1 font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              Attributes ({Object.keys(selected.tags ?? {}).length})
            </button>
            <button
              type="button"
              onClick={() => setDetailTab('events')}
              className={`rounded px-2.5 py-1 font-medium transition ${detailTab === 'events' ? 'bg-surface-1 font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              Events &amp; Logs ({selected.events?.length ?? 0})
            </button>
            {selected.error ? (
              <button
                type="button"
                onClick={() => setDetailTab('error')}
                className={`rounded px-2.5 py-1 font-medium transition ${detailTab === 'error' ? 'bg-surface-1 font-semibold text-red-400' : 'text-red-400/80 hover:text-red-400'}`}
              >
                {(selected.status ?? 'ok') === 'error' ? 'Error & Stack (1)' : 'Retry Recovery'}
              </button>
            ) : null}
          </div>

          <div className="px-3.5 py-3">
            {detailTab === 'attributes' ? (
              selected.tags && Object.keys(selected.tags).length > 0 ? (
                <div className="grid grid-cols-1 gap-x-6 gap-y-1.5 sm:grid-cols-2">
                  {Object.entries(selected.tags).map(([k, v]) => (
                    <div key={k} className="flex items-baseline justify-between gap-3 border-b border-border/40 pb-1 font-mono text-[11.5px]">
                      <span className="text-muted-foreground">{k}</span>
                      <span className="truncate font-medium text-foreground">{v}</span>
                    </div>
                  ))}
                </div>
              ) : <div className="text-[12px] text-muted-foreground">No attributes recorded on this span.</div>
            ) : null}

            {detailTab === 'events' ? (
              selected.events && selected.events.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {selected.events.map((ev, i) => {
                    const dot = ev.level === 'error' ? badgeColors.red : ev.level === 'warn' ? badgeColors.amber : badgeColors.blue;
                    return (
                      <div key={`${ev.name}-${i}`} className="flex flex-wrap items-baseline gap-2.5 rounded border border-border/60 bg-surface-1/60 px-2.5 py-1.5 font-mono text-[11.5px]">
                        <span className="w-14 shrink-0 text-muted-foreground">+{ev.offsetMs}ms</span>
                        <span className="size-1.5 shrink-0 self-center rounded-full" style={{ background: dot }} />
                        <span className="font-semibold text-foreground">{ev.name}</span>
                        {ev.detail ? <span className="min-w-0 flex-1 text-muted-foreground">{ev.detail}</span> : null}
                      </div>
                    );
                  })}
                </div>
              ) : <div className="text-[12px] text-muted-foreground">No timestamped events recorded on this span.</div>
            ) : null}

            {detailTab === 'error' && selected.error ? (
              <div className="flex flex-col gap-2">
                <div
                  className="rounded-md border px-3 py-2"
                  style={{
                    borderColor: `color-mix(in oklab, ${(selected.status ?? 'ok') === 'error' ? badgeColors.red : badgeColors.amber} 45%, transparent)`,
                    background: `color-mix(in oklab, ${(selected.status ?? 'ok') === 'error' ? badgeColors.red : badgeColors.amber} 10%, transparent)`,
                  }}
                >
                  <div className="font-mono text-[12px] font-semibold text-foreground">{selected.error.type}</div>
                  <p className="mt-0.5 text-[12px] text-foreground/90">{selected.error.message}</p>
                  {selected.error.location ? <div className="mt-1 font-mono text-[11px] text-muted-foreground">{selected.error.location}</div> : null}
                </div>
                {selected.error.snippet ? (
                  <pre className="overflow-x-auto rounded border border-border bg-surface-2/80 px-3 py-2 font-mono text-[11px] text-foreground">
                    {selected.error.snippet}
                  </pre>
                ) : null}
                {selected.error.retrySpanId && byId.has(selected.error.retrySpanId) ? (
                  <div>
                    <Button
                      type="button"
                      size="compact"
                      variant="secondary"
                      onClick={() => {
                        selectSpan(selected.error!.retrySpanId!);
                        setDetailTab('error');
                      }}
                    >
                      Jump to retry span →
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </figure>
  );
}

// ── 2. TimedSequenceView (Isometric 3D ↔ Flat 2D) ──

function actorColor(idx: number): string {
  const keys: ReadonlyArray<keyof typeof badgeColors> = ['blue', 'violet', 'amber', 'green', 'teal', 'rose'];
  return badgeColors[keys[idx % keys.length]!];
}

function renderIsoActorHead(
  kind: 'app' | 'service' | 'worker' | 'data' | 'external' | null | undefined,
  x: number,
  y: number,
  color: string,
  label: string,
) {
  const resolved = kind ?? 'service';
  const titleEl = (
    <text x="0" y="31" textAnchor="middle" fill="var(--foreground)" fontSize="10.5" fontWeight="700">
      {label.length > 18 ? `${label.slice(0, 16)}…` : label}
    </text>
  );
  if (resolved === 'app') return <IsoScreenSlab cx={x} cy={y} rx={42} ry={15} stroke={color}>{titleEl}</IsoScreenSlab>;
  if (resolved === 'worker') return <IsoHexDrum cx={x} cy={y} rx={38} ry={14} h={16} stroke={color} chevrons>{titleEl}</IsoHexDrum>;
  if (resolved === 'data') return <IsoCylinder cx={x} cy={y + 2} rx={32} ry={12} h={24} stroke={color}>{titleEl}</IsoCylinder>;
  if (resolved === 'external') return <IsoPrism cx={x} cy={y + 2} rx={34} ry={13} h={22} stroke={color} dashed>{titleEl}</IsoPrism>;
  return <IsoPrism cx={x} cy={y + 2} rx={36} ry={14} h={26} stroke={color} rackLeds>{titleEl}</IsoPrism>;
}

export function TimedSequenceView({ title, defaultView, actors, messages }: TimedSequenceProps) {
  const shape = useShape();
  const [view, setView] = useState<ProjectionViewMode>(defaultView ?? 'isometric');
  const [step, setStep] = useState<number>(1);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (!playing) return;
    const t = setInterval(() => {
      setStep((s) => {
        if (s >= messages.length) { setPlaying(false); return s; }
        return s + 1;
      });
    }, 1500);
    return () => clearInterval(t);
  }, [playing, messages.length]);

  const totalMs = useMemo(
    () => Math.max(1, ...messages.map((m) => m.startMs + m.durationMs)),
    [messages],
  );
  const actorIndex = useMemo(() => new Map(actors.map((a, i) => [a.id, i])), [actors]);

  // Compute each actor's active span range from first to last message touching it
  const activations = useMemo(() => {
    const res: Array<{ actorIdx: number; firstMsg: number; lastMsg: number; color: string }> = [];
    for (let i = 0; i < actors.length; i++) {
      let first = -1;
      let last = -1;
      messages.forEach((m, mi) => {
        if (actorIndex.get(m.from) === i || actorIndex.get(m.to) === i) {
          if (first === -1) first = mi;
          last = mi;
        }
      });
      if (first !== -1 && last > first) {
        res.push({ actorIdx: i, firstMsg: first, lastMsg: last, color: actorColor(i) });
      }
    }
    return res;
  }, [actors, messages, actorIndex]);

  const activeMsg = messages[Math.min(messages.length - 1, Math.max(0, step - 1))]!;
  const msgColor = (change: string | null | undefined) =>
    change === 'added' ? badgeColors.green : change === 'changed' ? badgeColors.amber : change === 'removed' ? badgeColors.red : 'var(--muted-foreground)';

  const laneSpanX = 560;
  const actorStepX = actors.length > 1 ? laneSpanX / (actors.length - 1) : 0;
  const isoActors = actors.map((a, i) => ({
    ...a,
    color: actorColor(i),
    x: 112 + i * actorStepX,
    y: 52 + i * 24,
  }));
  const flatActors = actors.map((a, i) => ({
    ...a,
    color: actorColor(i),
    x: 108 + i * actorStepX,
  }));

  const rowGap = 48;
  const isoRailY = (aIdx: number, mIdx: number) => isoActors[aIdx]!.y + 84 + mIdx * rowGap;
  const isoSvgHeight = Math.max(360, isoActors[isoActors.length - 1]!.y + 116 + messages.length * rowGap);
  const flatSvgHeight = Math.max(260, 116 + messages.length * rowGap);

  return (
    <figure data-block-type="TimedSequence" className={`${shape.container} flex flex-col gap-3 border border-border bg-surface-1 p-3.5 shadow-surface-1`}>
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {title ? <span className="text-[13px] font-semibold text-foreground">{title}</span> : null}
          <Badge size="compact" color="blue">{Math.round(totalMs)} ms · {messages.length} calls</Badge>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1"><span className="h-0.5 w-3.5" style={{ background: badgeColors.green }} /> added</span>
          <span className="inline-flex items-center gap-1"><span className="h-0.5 w-3.5" style={{ background: badgeColors.amber }} /> changed</span>
          <span className="inline-flex items-center gap-1"><span className="h-0.5 w-3.5 border-t border-dashed border-muted-foreground" /> return</span>
        </div>
      </figcaption>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ViewModeToggle view={view} onChange={setView} />
          <Button type="button" size="compact" variant="secondary" onClick={() => { if (!playing && step >= messages.length) setStep(1); setPlaying((p) => !p); }}>
            {playing ? <PauseCircle width={14} height={14} /> : <Play width={14} height={14} />}
            {playing ? 'Pause' : 'Play trace'}
          </Button>
          <Button type="button" size="icon-compact" variant="ghost" aria-label="Previous step" disabled={step <= 1} onClick={() => { setPlaying(false); setStep((s) => Math.max(1, s - 1)); }}><ChevronLeft width={14} height={14} /></Button>
          <Button type="button" size="icon-compact" variant="ghost" aria-label="Next step" disabled={step >= messages.length} onClick={() => { setPlaying(false); setStep((s) => Math.min(messages.length, s + 1)); }}><ChevronRight width={14} height={14} /></Button>
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">Step {step} / {messages.length}</span>
      </div>

      <div
        className={`${shape.item} overflow-x-auto border border-border bg-[#0d1014] p-3`}
        style={{
          backgroundImage: 'radial-gradient(color-mix(in oklab, var(--muted-foreground) 20%, transparent) 1px, transparent 1px)',
          backgroundSize: '18px 18px',
        }}
      >
        {view === 'isometric' ? (
          <svg viewBox={`0 0 940 ${isoSvgHeight}`} className="block h-auto w-full min-w-[760px]" role="img" aria-label="Isometric 3D timed sequence diagram">
            <defs>
              {(['green', 'amber', 'red', 'muted'] as const).map((k) => {
                const fill = k === 'green' ? badgeColors.green : k === 'amber' ? badgeColors.amber : k === 'red' ? badgeColors.red : 'var(--muted-foreground)';
                return <marker key={k} id={`tseq-iso-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill={fill} /></marker>;
              })}
            </defs>

            <polygon
              points={`46,${isoActors[0]!.y + 16} 710,${isoActors[isoActors.length - 1]!.y + 32} 710,${isoSvgHeight - 16} 46,${isoSvgHeight - 16 - (isoActors.length - 1) * 24}`}
              fill="rgba(255,255,255,0.014)"
              stroke="var(--border)"
              strokeOpacity="0.28"
              strokeWidth="1"
            />

            <line x1="744" y1="14" x2="744" y2={isoSvgHeight - 14} stroke="var(--border)" strokeWidth="1" />
            <text x="758" y="34" fill="var(--muted-foreground)" fontSize="10.5" fontWeight="700" fontFamily="ui-monospace, monospace">SPAN TIMING (0 → {Math.round(totalMs)}ms)</text>
            <line x1="758" y1="48" x2="926" y2="48" stroke="var(--border)" strokeOpacity="0.55" />

            {isoActors.map((actor, idx) => {
              const railTop = actor.y + 38;
              const railBot = isoRailY(idx, messages.length - 1) + 22;
              return (
                <g key={actor.id}>
                  <line x1={actor.x} y1={railTop} x2={actor.x} y2={railBot} stroke={actor.color} strokeOpacity="0.35" strokeWidth="1.6" strokeDasharray="4 4" />
                  <polygon points={`${actor.x},${railBot - 4} ${actor.x + 7},${railBot} ${actor.x},${railBot + 4} ${actor.x - 7},${railBot}`} fill={actor.color} fillOpacity="0.35" />
                </g>
              );
            })}

            {activations.map((bar) => {
              const ax = isoActors[bar.actorIdx]!.x;
              const y1 = isoRailY(bar.actorIdx, bar.firstMsg) - 6;
              const y2 = isoRailY(bar.actorIdx, bar.lastMsg) + 8;
              return (
                <g key={`act-${bar.actorIdx}`}>
                  <polygon points={`${ax - 7},${y1} ${ax},${y1 + 3} ${ax},${y2 + 3} ${ax - 7},${y2}`} fill={bar.color} fillOpacity="0.28" stroke={bar.color} strokeWidth="1" />
                  <polygon points={`${ax + 7},${y1} ${ax},${y1 + 3} ${ax},${y2 + 3} ${ax + 7},${y2}`} fill={bar.color} fillOpacity="0.45" stroke={bar.color} strokeWidth="1" />
                  <polygon points={`${ax},${y1 - 3} ${ax + 7},${y1} ${ax},${y1 + 3} ${ax - 7},${y1}`} fill={bar.color} fillOpacity="0.7" />
                </g>
              );
            })}

            {isoActors.map((actor) => (
              <g key={`head-${actor.id}`}>{renderIsoActorHead(actor.kind, actor.x, actor.y, actor.color, actor.label)}</g>
            ))}

            {messages.map((m, idx) => {
              const fi = actorIndex.get(m.from) ?? 0;
              const ti = actorIndex.get(m.to) ?? Math.min(1, actors.length - 1);
              const dir = ti >= fi ? 1 : -1;
              const x1 = isoActors[fi]!.x + dir * 8;
              const y1 = isoRailY(fi, idx);
              const x2 = isoActors[ti]!.x - dir * 8;
              const y2 = isoRailY(ti, idx);
              const midX = (x1 + x2) / 2;
              const midY = (y1 + y2) / 2;
              const isSel = idx + 1 === step;
              const col = msgColor(m.change);
              const mKey = m.change === 'added' ? 'green' : m.change === 'changed' ? 'amber' : m.change === 'removed' ? 'red' : 'muted';
              const wfY = 80 + idx * Math.min(58, (isoSvgHeight - 100) / Math.max(1, messages.length));
              const wfLeft = 758 + (m.startMs / totalMs) * 162;
              const wfWidth = Math.max(8, (m.durationMs / totalMs) * 162);
              const pillW = Math.min(260, (m.label.length + 4) * 6.8 + 20);

              return (
                <g key={`${m.from}-${m.to}-${idx}`} className="cursor-pointer" onClick={() => { setPlaying(false); setStep(idx + 1); }}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={col}
                    strokeWidth={isSel ? 2.6 : 1.7}
                    strokeDasharray={m.kind === 'return' ? '5 4' : undefined}
                    markerEnd={`url(#tseq-iso-${mKey})`}
                    opacity={isSel ? 1 : 0.72}
                  />
                  {isSel ? (
                    <circle r="4.2" fill={col}>
                      <animateMotion dur="1.15s" repeatCount="indefinite" path={`M ${x1} ${y1} L ${x2} ${y2}`} />
                    </circle>
                  ) : null}
                  <g transform={`translate(${midX}, ${midY - 14})`}>
                    <rect x={-pillW / 2} y="-10" width={pillW} height="19" rx="5" fill="#0d1014" fillOpacity="0.94" stroke={isSel ? col : 'var(--border)'} strokeWidth={isSel ? 1.4 : 0.9} />
                    <text x="0" y="3" textAnchor="middle" fill={isSel ? col : 'var(--foreground)'} fontSize="10" fontFamily="ui-monospace, monospace" fontWeight={isSel ? 700 : 400}>
                      #{idx + 1} {m.label.length > 34 ? `${m.label.slice(0, 32)}…` : m.label}
                    </text>
                  </g>
                  <g transform={`translate(0, ${wfY})`}>
                    {isSel ? <rect x="752" y="-17" width="178" height="42" rx="6" fill="var(--primary)" fillOpacity="0.1" stroke={col} strokeOpacity="0.45" strokeWidth="1" /> : null}
                    <text x="758" y="-4" fill={isSel ? 'var(--foreground)' : 'var(--muted-foreground)'} fontSize="10" fontFamily="ui-monospace, monospace" fontWeight={isSel ? 700 : 400}>#{idx + 1} +{m.startMs}ms</text>
                    <text x="920" y="-4" textAnchor="end" fill={isSel ? col : 'var(--muted-foreground)'} fontSize="10" fontFamily="ui-monospace, monospace" fontWeight={isSel ? 700 : 400}>{m.durationMs}ms</text>
                    <rect x="758" y="4" width="162" height="11" rx="3" fill="var(--surface-1)" stroke="var(--border)" strokeOpacity="0.45" />
                    <rect x={wfLeft} y="4" width={wfWidth} height="11" rx="3" fill={col} fillOpacity={isSel ? 0.9 : 0.5} />
                  </g>
                </g>
              );
            })}
          </svg>
        ) : (
          <svg viewBox={`0 0 920 ${flatSvgHeight}`} className="block h-auto w-full min-w-[760px]" role="img" aria-label="Flat 2D timed sequence diagram">
            <defs>
              {(['green', 'amber', 'red', 'muted'] as const).map((k) => {
                const fill = k === 'green' ? badgeColors.green : k === 'amber' ? badgeColors.amber : k === 'red' ? badgeColors.red : 'var(--muted-foreground)';
                return <marker key={k} id={`tseq-flat-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill={fill} /></marker>;
              })}
            </defs>
            <line x1="735" y1="10" x2="735" y2={flatSvgHeight - 10} stroke="var(--border)" strokeWidth="1" />
            <text x="748" y="28" fill="var(--muted-foreground)" fontSize="10.5" fontWeight="700" fontFamily="ui-monospace, monospace">SPAN TIMING (0 → {Math.round(totalMs)}ms)</text>
            <line x1="748" y1="54" x2="908" y2="54" stroke="var(--border)" strokeOpacity="0.6" />

            {flatActors.map((actor) => (
              <g key={actor.id}>
                <line x1={actor.x} y1="60" x2={actor.x} y2={flatSvgHeight - 12} stroke="var(--border)" strokeWidth="1.5" strokeDasharray="4 4" />
                <rect x={actor.x - 66} y="10" width="132" height="46" rx="8" fill="var(--surface-1)" stroke={actor.color} strokeOpacity="0.65" strokeWidth="1.4" />
                <text x={actor.x} y={actor.sub ? 30 : 37} textAnchor="middle" fill="var(--foreground)" fontSize="11.5" fontWeight="600">{actor.label}</text>
                {actor.sub ? <text x={actor.x} y="45" textAnchor="middle" fill="var(--muted-foreground)" fontSize="9.5" fontFamily="ui-monospace, monospace">{actor.sub}</text> : null}
              </g>
            ))}

            {activations.map((sp) => {
              const ax = flatActors[sp.actorIdx]!.x;
              const yStart = 92 + sp.firstMsg * rowGap - 6;
              const yEnd = 92 + sp.lastMsg * rowGap + 8;
              return <rect key={`fsp-${sp.actorIdx}`} x={ax - 5} y={yStart} width="10" height={yEnd - yStart} rx="3" fill={sp.color} fillOpacity="0.28" stroke={sp.color} strokeWidth="1.2" />;
            })}

            {messages.map((m, idx) => {
              const fi = actorIndex.get(m.from) ?? 0;
              const ti = actorIndex.get(m.to) ?? Math.min(1, actors.length - 1);
              const y = 92 + idx * rowGap;
              const x1 = flatActors[fi]!.x + (ti >= fi ? 6 : -6);
              const x2 = flatActors[ti]!.x + (ti >= fi ? -6 : 6);
              const midX = (x1 + x2) / 2;
              const isSel = idx + 1 === step;
              const col = msgColor(m.change);
              const mKey = m.change === 'added' ? 'green' : m.change === 'changed' ? 'amber' : m.change === 'removed' ? 'red' : 'muted';
              const wfLeft = 748 + (m.startMs / totalMs) * 155;
              const wfWidth = Math.max(8, (m.durationMs / totalMs) * 155);
              const pillW = Math.min(256, m.label.length * 7 + 20);

              return (
                <g key={`fm-${idx}`} className="cursor-pointer" onClick={() => { setPlaying(false); setStep(idx + 1); }}>
                  {isSel ? <rect x="14" y={y - 22} width="898" height="38" rx="6" fill="var(--primary)" fillOpacity="0.08" /> : null}
                  <circle cx="24" cy={y} r="9" fill={isSel ? col : 'var(--surface-1)'} stroke={col} strokeWidth="1.2" />
                  <text x="24" y={y + 3.5} textAnchor="middle" fill={isSel ? 'var(--background)' : 'var(--foreground)'} fontSize="9.5" fontWeight="700" fontFamily="ui-monospace, monospace">{idx + 1}</text>
                  <line x1={x1} y1={y} x2={x2} y2={y} stroke={col} strokeWidth={isSel ? 2.5 : 1.7} strokeDasharray={m.kind === 'return' ? '5 4' : undefined} markerEnd={`url(#tseq-flat-${mKey})`} opacity={isSel ? 1 : 0.78} />
                  {isSel ? <circle r="4" fill={col}><animateMotion dur="1.1s" repeatCount="indefinite" path={`M ${x1} ${y} L ${x2} ${y}`} /></circle> : null}
                  <rect x={midX - pillW / 2} y={y - 20} width={pillW} height="16" rx="4" fill="var(--surface-1)" stroke={isSel ? col : 'var(--border)'} strokeWidth="0.9" />
                  <text x={midX} y={y - 9} textAnchor="middle" fill={isSel ? col : 'var(--foreground)'} fontSize="10.5" fontFamily="ui-monospace, monospace" fontWeight={isSel ? 600 : 400}>{m.label}</text>
                  <rect x="748" y={y - 6} width="155" height="12" rx="3" fill="var(--surface-1)" stroke="var(--border)" strokeOpacity="0.4" />
                  <rect x={wfLeft} y={y - 6} width={wfWidth} height="12" rx="3" fill={col} fillOpacity={isSel ? 0.85 : 0.45} />
                  <text x="904" y={y - 10} textAnchor="end" fill={isSel ? 'var(--foreground)' : 'var(--muted-foreground)'} fontSize="9.5" fontFamily="ui-monospace, monospace">+{m.startMs}ms ({m.durationMs}ms)</text>
                </g>
              );
            })}
          </svg>
        )}
      </div>

      <div className={`${shape.item} flex flex-wrap items-center justify-between gap-2 border border-border bg-surface-2 px-3 py-2 text-caption`}>
        <span>
          <span className="font-mono font-semibold text-foreground">
            #{step} · {actors[actorIndex.get(activeMsg.from) ?? 0]?.label} → {actors[actorIndex.get(activeMsg.to) ?? 0]?.label}:{' '}
          </span>
          <span className="text-muted-foreground">{activeMsg.detail ?? activeMsg.label}</span>
        </span>
        <span className="font-mono text-[11px] font-semibold text-primary">{activeMsg.durationMs} ms</span>
      </div>
    </figure>
  );
}
