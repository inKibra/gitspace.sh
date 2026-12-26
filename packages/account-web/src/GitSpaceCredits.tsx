import type { ProviderUsageLimit } from '@gitspace/protocol';
import { creditRefusalSentence, GITSPACE_PROVIDER, type CreditCapWindow, type CreditsView } from '@gitspace/protocol/credits';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@gitspace/ui';
import { UsageMeter } from './provider-usage.js';

/** `credits.view`'s answer: the platform's view while it offers credits, else why not. */
export type CreditsAnswer = { offered: boolean; reason: string | null; view: CreditsView | null };

/** The roles "Use GitSpace's models" gives the profile (map Q-M1); `taste` and any other role keep their model. */
export const GITSPACE_DEFAULT_ROLES: Readonly<Record<'default' | 'deep' | 'fast', string>> = {
  default: `${GITSPACE_PROVIDER}/claude-sonnet-5-5`,
  deep: `${GITSPACE_PROVIDER}/claude-opus-5-5`,
  fast: `${GITSPACE_PROVIDER}/claude-haiku-5-5`,
};

const CAP_LABEL: Readonly<Record<CreditCapWindow, string>> = { 'chat-day': 'Chat today', week: 'This week', month: 'This month' };
const DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Micro-dollars as dollars to the cent; a balance below zero keeps its sign. */
export function creditDollars(micros: number): string {
  return `${micros < 0 ? '−' : ''}$${(Math.abs(micros) / 1_000_000).toFixed(2)}`;
}

/** "Free this month: $3.10 of $5.00 left, resets Jan 1 00:00 UTC". */
export function allowanceLine(allowance: NonNullable<CreditsView['allowance']>): string {
  return `Free this ${allowance.period}: ${creditDollars(allowance.leftMicros)} of ${creditDollars(allowance.amountMicros)} left, resets ${DAY.format(new Date(allowance.endsAt))} 00:00 UTC`;
}

/** A cap as a usage window, for `UsageMeter`. */
export function capLimit(cap: CreditsView['caps'][number]): ProviderUsageLimit {
  return { id: `gitspace-${cap.window}`, label: CAP_LABEL[cap.window], scope: 'account', window: null, unit: 'usd', used: cap.usedMicros / 1_000_000, limit: cap.capMicros / 1_000_000, remaining: null, remainingFraction: null, resetsAt: cap.resetsAt, status: null };
}

/** Balance, allowance and the platform-set caps of one credits view. */
export function CreditsSummary({ view, now }: { view: CreditsView; now: number }) {
  const account = view.account;
  return <div className="flex flex-col gap-3" data-credits-summary>
    {account ? <p className="text-body text-foreground"><span className="tabular-nums">Balance {creditDollars(account.balanceMicros)}</span>{account.reservedMicros > 0 ? <span className="text-muted-foreground tabular-nums"> · {creditDollars(account.reservedMicros)} held for requests in flight</span> : null}</p>
      : <p className="text-body text-foreground">{creditRefusalSentence({ kind: 'unconfigured' })}</p>}
    {account?.status === 'quarantined' ? <p role="alert" className="text-caption text-destructive">Paused by the GitSpace operator{account.quarantineReason ? `: ${account.quarantineReason.replace(/[.\s]+$/u, '')}` : ''}.</p> : null}
    {view.allowance ? <p className="text-caption text-muted-foreground tabular-nums" data-credits-allowance>{allowanceLine(view.allowance)}</p> : null}
    {view.caps.length ? <div className="flex flex-col gap-2">{view.caps.map((cap) => <UsageMeter key={cap.window} limit={capLimit(cap)} now={now} />)}</div> : null}
    <p className="text-caption text-muted-foreground">The GitSpace operator sets the caps and grants credits; the free allowance spends first, then the balance.</p>
  </div>;
}

/** The Usage page's GitSpace credits section: balance, allowance, spend against each cap's period, and 30 days by
 * model; or the sentence saying the platform offers none. */
export function CreditsUsageSection({ answer, error, now }: { answer: CreditsAnswer | undefined; error: string | null; now: number }) {
  const view = answer?.view ?? null;
  const byModel = new Map<string, number>();
  for (const row of view?.spend ?? []) byModel.set(row.model ?? row.service, (byModel.get(row.model ?? row.service) ?? 0) + row.micros);
  return <section className="flex flex-col gap-3" aria-label="GitSpace credits">
    <div className="flex flex-col gap-1">
      <h2 className="text-subtitle font-semibold text-foreground">GitSpace credits</h2>
      <p className="text-caption text-muted-foreground">Models GitSpace pays for, charged to this team at cost plus 10%.</p>
    </div>
    {error ? <p role="alert" className="text-caption text-destructive">GitSpace credits: {error}</p>
      : answer === undefined ? <p className="text-caption text-muted-foreground">Reading GitSpace credits…</p>
      : !answer.offered || !view ? <p className="text-caption text-muted-foreground">{answer.reason ?? 'GitSpace’s models aren’t offered here.'}</p>
      : <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <CreditsSummary view={view} now={now} />
        <section className="flex min-w-0 flex-col gap-2" aria-label="By model">
          <h3 className="text-body font-semibold text-foreground">By model, since {DAY.format(new Date(view.since))}</h3>
          {byModel.size === 0 ? <p className="text-caption text-muted-foreground">Nothing spent yet.</p> : <Table size="compact">
            <TableHeader><TableRow><TableHead>Model</TableHead><TableHead className="text-right">Spent</TableHead></TableRow></TableHeader>
            <TableBody>{[...byModel].sort((left, right) => right[1] - left[1]).map(([model, micros], index) => <TableRow key={model} index={index} data-credits-model={model}>
              <TableCell>{model}</TableCell><TableCell className="text-right tabular-nums">{creditDollars(micros)}</TableCell>
            </TableRow>)}</TableBody>
          </Table>}
        </section>
      </div>}
  </section>;
}
