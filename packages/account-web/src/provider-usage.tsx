// How much of a provider account's limits is used: a window's amount and reset in words, and its meter.
import type { ProviderUsageLimit } from '@gitspace/protocol';
import { formatRelativeTime } from './relative-time.js';

const COMPACT_NUMBER = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const UNIT_SUFFIX: Readonly<Record<string, string>> = { tokens: ' tokens', requests: ' requests', minutes: ' min', bytes: ' bytes' };

function formatAmount(value: number, unit: string): string {
  if (unit === 'usd') return `$${value.toFixed(2)}`;
  if (unit === 'percent') return `${Math.round(value)}%`;
  return COMPACT_NUMBER.format(value);
}
export function formatUsageAmount(limit: ProviderUsageLimit): string {
  const suffix = UNIT_SUFFIX[limit.unit] ?? '';
  // Percent windows are already a share of the limit; "62% / 100%" says nothing "62% used" doesn't.
  if (limit.unit === 'percent' && limit.used !== null) return `${Math.round(limit.used)}% used`;
  if (limit.used !== null && limit.limit !== null) return `${formatAmount(limit.used, limit.unit)} / ${formatAmount(limit.limit, limit.unit)}${suffix}`;
  if (limit.remaining !== null && limit.limit !== null) return `${formatAmount(limit.remaining, limit.unit)} of ${formatAmount(limit.limit, limit.unit)}${suffix} left`;
  if (limit.remaining !== null) return `${formatAmount(limit.remaining, limit.unit)}${suffix} left`;
  if (limit.used !== null) return `${formatAmount(limit.used, limit.unit)}${suffix} used`;
  if (limit.remainingFraction !== null) return `${Math.round(limit.remainingFraction * 100)}% left`;
  return limit.status ?? '—';
}
export function formatUsageReset(resetsAt: string | null, now = Date.now()): string | null {
  if (resetsAt === null) return null;
  const at = new Date(resetsAt);
  if (Number.isNaN(at.getTime())) return null;
  if (at.getTime() - now < 60_000) return 'resets now';
  return `resets ${formatRelativeTime(at, now)}`;
}

/** How much of a window is used, 0–1: the share it reports, else what is left subtracted from the whole. */
export function usedShare(limit: ProviderUsageLimit): number | null {
  const share = limit.unit === 'percent' && limit.used !== null ? limit.used / 100
    : limit.used !== null && limit.limit ? limit.used / limit.limit
    : limit.remainingFraction === null ? null : 1 - limit.remainingFraction;
  return share === null ? null : Math.min(1, Math.max(0, share));
}

/** A window used this much or more reads as nearly out. */
export const USAGE_HIGH_SHARE = 0.9;

export function UsageMeter({ limit, now }: { limit: ProviderUsageLimit; now: number }) {
  const share = usedShare(limit);
  const reset = formatUsageReset(limit.resetsAt, now);
  const label = limit.window && limit.window !== limit.label ? `${limit.label} · ${limit.window}` : limit.label;
  const high = share !== null && share >= USAGE_HIGH_SHARE;
  return <div className="flex min-w-0 flex-col gap-1" data-usage-limit={limit.id}>
    <div className="flex items-baseline justify-between gap-2 text-caption">
      <span className="min-w-0 truncate text-foreground">{label}</span>
      <span className={`shrink-0 tabular-nums ${high ? 'text-destructive' : 'text-muted-foreground'}`}>{formatUsageAmount(limit)}</span>
    </div>
    {share === null ? null
      // FLUID-GAP: progress meter (no meter/progress component in the registry) — a 4px track on Fluid tokens.
      : <div role="meter" aria-label={`${label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} className="h-1 w-full overflow-hidden rounded-full bg-muted">
          <div className={`h-full ${high ? 'bg-destructive' : 'bg-foreground'}`} style={{ width: `${share * 100}%` }} />
        </div>}
    {reset ? <span className="text-[11px] text-muted-foreground">{reset}</span> : null}
  </div>;
}
