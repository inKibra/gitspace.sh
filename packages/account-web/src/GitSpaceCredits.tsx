import type { ProviderUsageLimit, ProviderView } from '@gitspace/protocol';
import { creditRefusalSentence, GITSPACE_PROVIDER, type CreditCapWindow, type CreditsView } from '@gitspace/protocol/credits';
import { Badge, Button, Card, CardDescription, CardFooter, CardGroup, CardHeader, CardMedia, CardTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, type IconComponentProps } from '@gitspace/ui';
import { useState } from 'react';
import { UsageMeter } from './ProvidersSection.js';
import { rpcErrorMessage } from './rpc-error-message.js';

/** `credits.view`'s answer: the platform's view while it offers credits, else why not. */
export type CreditsAnswer = { offered: boolean; reason: string | null; view: CreditsView | null };

/** The roles "Use GitSpace's models" gives the profile (map Q-M1); `taste` and any other role keep their model. */
export const GITSPACE_DEFAULT_ROLES: Readonly<Record<'default' | 'deep' | 'fast', string>> = {
  default: `${GITSPACE_PROVIDER}/claude-sonnet-5-5`,
  deep: `${GITSPACE_PROVIDER}/claude-opus-5-5`,
  fast: `${GITSPACE_PROVIDER}/claude-haiku-5-5`,
};

export interface GitSpaceCreditsProps {
  /** `credits.view`'s answer; undefined while it loads or when it failed. */
  answer: CreditsAnswer | undefined;
  /** Why `credits.view` could not be read. */
  error: string | null;
  /** Why the viewer cannot turn credits on (a Member); null for Owners and Admins. */
  refusal: string | null;
  /** Onboarding's wording: the one-click choice beside connecting a provider. */
  onboarding?: boolean;
  /** Adds the GitSpace credits account to the profile (`providers.credits.enable`). */
  onEnable(): Promise<void>;
  /** Opens the Usage page. */
  onOpenUsage?(): void;
}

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

/** The `gitspace` row of a profile's provider list when it is shown: offered, or the profile holds its account. */
export function creditsProvider(providers: readonly ProviderView[]): ProviderView | null {
  const provider = providers.find((entry) => entry.id === GITSPACE_PROVIDER);
  return provider && (provider.credits?.offered === true || provider.accounts.length > 0) ? provider : null;
}

function GitSpaceMark({ className }: IconComponentProps) { return <span aria-hidden className={`text-[12px] font-semibold leading-none ${className ?? ''}`}>G</span>; }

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

/** The GitSpace card in a team profile's Providers: one click to use GitSpace's models while offered, then the
 * account's balance, allowance and caps. Members see it read-only. */
export function GitSpaceCreditsCard({ provider, credits, now }: { provider: ProviderView; credits: GitSpaceCreditsProps; now: number }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offered = provider.credits?.offered === true;
  const enabled = provider.hasAuth;
  const view = credits.answer?.view ?? null;
  const enable = async (): Promise<void> => {
    setPending(true);
    setError(null);
    try { await credits.onEnable(); } catch (cause) { setError(rpcErrorMessage(cause, 'Turn on GitSpace credits')); } finally { setPending(false); }
  };
  const free = view?.allowance ? ` (${creditDollars(view.allowance.amountMicros)} free this ${view.allowance.period})` : '';
  return <CardGroup orientation="inline" border="outlined" proximityHover={false}>
    <Card size="compact" index={0} className="flex-wrap" data-provider={GITSPACE_PROVIDER}>
      <CardMedia icon={GitSpaceMark} />
      <CardHeader>
        <CardTitle>{enabled ? 'GitSpace credits' : 'Use GitSpace’s models'}{enabled && offered ? <Badge size="compact" color="green">In use</Badge> : null}</CardTitle>
        <CardDescription>{!offered ? provider.credits?.reason ?? 'GitSpace’s models aren’t offered here.' : enabled ? 'Claude, GPT and open models, paid from this account’s GitSpace credits.' : `Agents run on Claude, GPT and open models, paid from this account’s GitSpace credits${free}.`}</CardDescription>
      </CardHeader>
      <CardFooter>
        {offered && !enabled ? credits.refusal === null
          ? <Button variant={credits.onboarding ? 'primary' : 'secondary'} size="compact" loading={pending} disabled={pending} onClick={() => void enable()}>{credits.onboarding ? 'Use GitSpace’s models' : 'Turn on'}</Button>
          : <span className="text-caption text-muted-foreground">{credits.refusal}</span> : null}
        {enabled && credits.onOpenUsage ? <Button variant="ghost" size="compact" onClick={credits.onOpenUsage}>Usage</Button> : null}
      </CardFooter>
      {offered ? <div className="basis-full pb-2 pl-[42px] pr-3">
        {view ? <CreditsSummary view={view} now={now} />
          : credits.error ? <p role="alert" className="text-caption text-destructive">Balance unavailable: {credits.error}</p>
          : credits.answer ? null
          : <p className="text-caption text-muted-foreground">Reading the balance…</p>}
      </div> : null}
      {error ? <p role="alert" className="basis-full pb-2 pl-[42px] pr-3 text-caption text-destructive">{error}</p> : null}
    </Card>
  </CardGroup>;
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
      <p className="text-caption text-muted-foreground">Models GitSpace pays for, charged to this account at cost plus 10%.</p>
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
