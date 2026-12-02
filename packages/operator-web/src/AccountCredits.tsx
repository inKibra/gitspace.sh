import { usdToMicros } from '@gitspace/protocol/credits';
import type { CreditsView } from '@gitspace/protocol/credits';
import { Badge, Button } from '@gitspace/ui';
import { useState } from 'react';

/** An operator account's credits, as `GET /v1/operator/accounts` serves them from the platform. */
export interface AccountCreditsState {
  creditsView: CreditsView | null;
  grants: Array<{ id: string; amountMicros: number; reason: string; grantedBy: string; createdAt: string }>;
  ledger: Array<{ id: string; resource: string; quantity: string; debitMicros: number; createdAt: string }>;
  allowanceMissing: boolean;
  defaultAllowance: { amountMicros: number; period: 'month' } | null;
}

/** The body of `POST /v1/operator/accounts/<u-…>/credits`; the operator worker adds `grantedBy`. */
export type CreditsAction =
  | { action: 'grant'; amountMicros: number; reason: string }
  | { action: 'allowance'; amountMicros: number; period: 'week' | 'month' }
  | { action: 'caps'; monthMicros: number | null; weekMicros: number | null; chatDayMicros: number | null };

const USD_PATTERN = /^\d+(?:\.\d{1,6})?$/u;

/** Dollars typed in a field to micros; null when the text is not a dollar amount. */
function dollarsToMicros(text: string): number | null {
  const amount = text.trim().replace(/^\$/u, '');
  return USD_PATTERN.test(amount) ? usdToMicros(Number(amount)) : null;
}

export function formatMicros(micros: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(micros / 1_000_000);
}

const fieldClass = 'min-h-11 w-full rounded-lg bg-surface-3 px-3 text-body outline-none shadow-surface-1 focus:ring-2 focus:ring-[color:var(--focus-ring)]';
const CAP_LABELS = { month: 'Month', week: 'Week', 'chat-day': 'Chat per day' } as const;

/**
 * The credits part of the operator's account view: balance and allowance, the Grant, Allowance and Caps forms, and the
 * account's grants and newest ledger rows.
 */
export function AccountCredits({ account, pending, onAction }: { account: AccountCreditsState; pending: boolean; onAction: (action: CreditsAction) => Promise<void> }) {
  const [grantUsd, setGrantUsd] = useState('');
  const [grantReason, setGrantReason] = useState('');
  const [allowanceUsd, setAllowanceUsd] = useState('');
  const [allowancePeriod, setAllowancePeriod] = useState<'week' | 'month'>('month');
  const [caps, setCaps] = useState({ month: '', week: '', chatDay: '' });
  const [formError, setFormError] = useState<string | null>(null);
  const view = account.creditsView;
  const missingAllowance = account.allowanceMissing ? account.defaultAllowance : null;

  const submit = async (action: CreditsAction | string, reset: () => void): Promise<void> => {
    if (typeof action === 'string') { setFormError(action); return; }
    setFormError(null);
    await onAction(action);
    reset();
  };
  const grant = (): CreditsAction | string => {
    const amountMicros = dollarsToMicros(grantUsd);
    if (amountMicros === null || amountMicros === 0) return 'Grant an amount in dollars above $0, like 10 or 12.50.';
    if (!grantReason.trim()) return 'Say why you grant these credits.';
    return { action: 'grant', amountMicros, reason: grantReason.trim() };
  };
  const allowance = (): CreditsAction | string => {
    const amountMicros = dollarsToMicros(allowanceUsd);
    if (amountMicros === null || amountMicros > 100_000_000) return 'An allowance is $0 to $100 per period.';
    return { action: 'allowance', amountMicros, period: allowancePeriod };
  };
  const capsAction = (): CreditsAction | string => {
    const parsed = [caps.month, caps.week, caps.chatDay].map((text) => text.trim() === '' ? null : dollarsToMicros(text));
    if (parsed.some((cap, index) => cap === null && [caps.month, caps.week, caps.chatDay][index]!.trim() !== '')) return 'Caps are dollar amounts; leave one empty for the platform default.';
    return { action: 'caps', monthMicros: parsed[0] ?? null, weekMicros: parsed[1] ?? null, chatDayMicros: parsed[2] ?? null };
  };
  const rows = [
    ...account.grants.map((row) => ({ id: row.id, at: row.createdAt, kind: 'Grant' as const, micros: row.amountMicros, detail: `${row.reason} · ${row.grantedBy}` })),
    ...account.ledger.map((row) => ({ id: row.id, at: row.createdAt, kind: row.id.startsWith('reconcile:') ? 'Reconciliation' as const : 'Debit' as const, micros: -row.debitMicros, detail: `${row.resource} · ${row.quantity}` })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  return <section aria-label="Credits" className="mt-8 border-t border-border pt-6">
    <h3 className="text-title font-semibold">Credits</h3>
    <dl className="mt-4 grid gap-x-8 gap-y-4 sm:grid-cols-2">
      <div><dt className="text-caption text-muted-foreground">Balance</dt><dd className="mt-1 text-body tabular-nums">{view?.account ? `${formatMicros(view.account.balanceMicros)} · ${view.account.status}` : 'No credit account yet'}</dd></div>
      <div><dt className="text-caption text-muted-foreground">Allowance</dt><dd className="mt-1 text-body tabular-nums">{view?.allowance ? `${formatMicros(view.allowance.leftMicros)} of ${formatMicros(view.allowance.amountMicros)} left this ${view.allowance.period}` : 'None'}</dd></div>
    </dl>
    {missingAllowance ? <div role="status" className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-3 p-4 shadow-surface-1">
      <span className="text-body"><Badge color="yellow">Allowance not applied</Badge> <span className="ml-2 text-muted-foreground">The default {formatMicros(missingAllowance.amountMicros)} a month was not set when this account was made.</span></span>
      <Button variant="secondary" disabled={pending} onClick={() => void onAction({ action: 'allowance', amountMicros: missingAllowance.amountMicros, period: missingAllowance.period })}>Retry</Button>
    </div> : null}
    {formError ? <p role="alert" className="mt-4 text-body text-red-700">{formError}</p> : null}
    <div className="mt-6 grid gap-6 xl:grid-cols-3">
      <form aria-label="Grant" className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit(grant(), () => { setGrantUsd(''); setGrantReason(''); }); }}>
        <h4 className="text-body font-medium">Grant</h4>
        <label className="block"><span className="mb-1 block text-caption">Amount (USD)</span><input value={grantUsd} onChange={(event) => setGrantUsd(event.target.value)} inputMode="decimal" placeholder="10.00" className={fieldClass} /></label>
        <label className="block"><span className="mb-1 block text-caption">Reason</span><input value={grantReason} onChange={(event) => setGrantReason(event.target.value)} maxLength={500} placeholder="Why these credits" className={fieldClass} /></label>
        <Button type="submit" variant="primary" disabled={pending} className="w-full">Grant credits</Button>
      </form>
      <form aria-label="Allowance" className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit(allowance(), () => setAllowanceUsd('')); }}>
        <h4 className="text-body font-medium">Allowance</h4>
        <label className="block"><span className="mb-1 block text-caption">Amount per period (USD, up to $100)</span><input value={allowanceUsd} onChange={(event) => setAllowanceUsd(event.target.value)} inputMode="decimal" placeholder="5.00" className={fieldClass} /></label>
        <label className="block"><span className="mb-1 block text-caption">Period</span><select value={allowancePeriod} onChange={(event) => setAllowancePeriod(event.target.value === 'week' ? 'week' : 'month')} className={fieldClass}><option value="month">Month</option><option value="week">Week</option></select></label>
        <Button type="submit" variant="secondary" disabled={pending} className="w-full">Set allowance</Button>
      </form>
      <form aria-label="Caps" className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit(capsAction(), () => setCaps({ month: '', week: '', chatDay: '' })); }}>
        <h4 className="text-body font-medium">Caps</h4>
        <p className="text-caption text-muted-foreground">Empty uses the platform default.</p>
        {view?.caps.length ? <ul className="text-caption text-muted-foreground tabular-nums">{view.caps.map((cap) => <li key={cap.window}>{CAP_LABELS[cap.window]}: {formatMicros(cap.usedMicros)} of {formatMicros(cap.capMicros)}</li>)}</ul> : null}
        <label className="block"><span className="mb-1 block text-caption">Month (USD)</span><input value={caps.month} onChange={(event) => setCaps({ ...caps, month: event.target.value })} inputMode="decimal" className={fieldClass} /></label>
        <label className="block"><span className="mb-1 block text-caption">Week (USD)</span><input value={caps.week} onChange={(event) => setCaps({ ...caps, week: event.target.value })} inputMode="decimal" className={fieldClass} /></label>
        <label className="block"><span className="mb-1 block text-caption">Chat per day (USD)</span><input value={caps.chatDay} onChange={(event) => setCaps({ ...caps, chatDay: event.target.value })} inputMode="decimal" className={fieldClass} /></label>
        <Button type="submit" variant="secondary" disabled={pending} className="w-full">Set caps</Button>
      </form>
    </div>
    <h4 className="mt-8 text-body font-medium">Ledger</h4>
    {rows.length === 0 ? <p className="mt-2 text-body text-muted-foreground">No grants or debits yet.</p> : <ul aria-label="Ledger" className="mt-2 divide-y divide-border">{rows.map((row) => <li key={`${row.kind}:${row.id}`} className="flex items-center justify-between gap-4 py-2 text-caption">
      <span className="min-w-0"><Badge color={row.kind === 'Grant' ? 'green' : row.kind === 'Reconciliation' ? 'yellow' : 'gray'}>{row.kind}</Badge> <span className="ml-2 text-muted-foreground">{row.detail}</span></span>
      <span className="shrink-0 tabular-nums">{row.micros >= 0 ? '+' : '−'}{formatMicros(Math.abs(row.micros))} · {new Date(row.at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}</span>
    </li>)}</ul>}
  </section>;
}
