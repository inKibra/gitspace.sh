import type { CredentialSpendRow, ProviderUsage, ProviderView, ServiceUsageRow } from '@gitspace/protocol';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { Badge, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@gitspace/ui';
import { AlertCircle, Settings01 } from '@untitledui/icons';
import type { ReactElement, ReactNode } from 'react';
import { PageCanvas, PageHeader } from './GitSpaceShell.js';
import { glyph } from './glyph.js';
import { usd } from './inspector/UsageView.js';
import { USAGE_HIGH_SHARE, UsageMeter, usedShare } from './provider-usage.js';
import { accountProviderName } from './provider-views.js';
import { CreditsUsageSection, type CreditsAnswer } from './GitSpaceCredits.js';

const SERVICE_LABEL: Readonly<Record<ServiceUsageRow['service'], string>> = { ghost: 'Ghosts', decision: 'Decisions', assistant: 'Personal agents' };
/** Days of Service usage the page reads: today (UTC) and the six days before it. */
export const USAGE_PAGE_DAYS = 7;

/** One inference profile's usage reads: its providers (for their names), its accounts' usage windows
 * (`providers.usage`), what its Services spent and what paid for its model requests (`providers.serviceUsage`); or why
 * they could not be read. */
export type ProfileUsage = { id: string; name: string } & (
  | { error: string }
  | { error: null; providers: readonly ProviderView[]; usage: ProviderUsage; services: readonly ServiceUsageRow[]; payers: readonly CredentialSpendRow[] }
);

export interface UsagePageProps {
  /** Undefined while the profiles' usage loads. */
  profiles: readonly ProfileUsage[] | undefined;
  /** Why the inference profiles could not be read. */
  error: string | null;
  /** The account's GitSpace credits (`credits.view`): `answer` is undefined while it loads or when it failed. */
  credits: { answer: CreditsAnswer | undefined; error: string | null };
  workspaces: readonly { id: string; projectId: string }[];
  projects: readonly { id: string; name: string }[];
  now: number;
  /** A person's name, for whose own accounts paid. */
  nameOf(principalId: string): string;
  /** Settings → Inference, on the profile's Providers when one is named. */
  onOpenInference(profileId: string | null): void;
  onOpenProject(projectId: string): void;
}

type Spend = { key: string; name: ReactNode; today: number; week: number };

function spendBy(rows: ReadonlyArray<{ key: string; name: ReactNode; row: ServiceUsageRow }>, today: string): Spend[] {
  const groups = new Map<string, Spend>();
  for (const { key, name, row } of rows) {
    const group = groups.get(key) ?? { key, name, today: 0, week: 0 };
    group.week += row.costUsd;
    if (row.day === today) group.today += row.costUsd;
    groups.set(key, group);
  }
  return [...groups.values()].sort((left, right) => right.week - left.week);
}

function SpendTable({ label, head, rows }: { label: string; head: string; rows: readonly Spend[] }) {
  return <section className="flex min-w-0 flex-col gap-2" aria-label={label}>
    <h3 className="text-body font-semibold text-foreground">{label}</h3>
    <Table size="compact">
      <TableHeader><TableRow><TableHead>{head}</TableHead><TableHead className="text-right">Today</TableHead><TableHead className="text-right">Last {USAGE_PAGE_DAYS} days</TableHead></TableRow></TableHeader>
      <TableBody>
        {rows.map((row, index) => <TableRow key={row.key} index={index} data-spend={row.key}>
          <TableCell>{row.name}</TableCell>
          <TableCell className="text-right tabular-nums">{usd(row.today)}</TableCell>
          <TableCell className="text-right tabular-nums">{usd(row.week)}</TableCell>
        </TableRow>)}
      </TableBody>
    </Table>
  </section>;
}

type Paid = { key: string; name: string; requests: number; tokens: number; today: number; week: number };

/** Model requests across profiles, one row per `group` of each spend row: its key and name. */
function PaidTable({ label, head, rows, today, group }: { label: string; head: string; rows: readonly CredentialSpendRow[]; today: string; group(row: CredentialSpendRow): { key: string; name: string } }) {
  const groups = new Map<string, Paid>();
  for (const row of rows) {
    const { key, name } = group(row);
    const paid = groups.get(key) ?? { key, name, requests: 0, tokens: 0, today: 0, week: 0 };
    paid.requests += row.requests;
    paid.tokens += row.input + row.output;
    paid.week += row.costUsd;
    if (row.day === today) paid.today += row.costUsd;
    groups.set(key, paid);
  }
  return <section className="flex min-w-0 flex-col gap-2" aria-label={label}>
    <h3 className="text-body font-semibold text-foreground">{label}</h3>
    <Table size="compact">
      <TableHeader><TableRow><TableHead>{head}</TableHead><TableHead className="text-right">Requests</TableHead><TableHead className="text-right">Tokens</TableHead><TableHead className="text-right">Today</TableHead><TableHead className="text-right">Last {USAGE_PAGE_DAYS} days</TableHead></TableRow></TableHeader>
      <TableBody>
        {[...groups.values()].sort((left, right) => right.week - left.week || right.tokens - left.tokens).map((paid, index) => <TableRow key={paid.key} index={index} data-paid={paid.key}>
          <TableCell>{paid.name}</TableCell>
          <TableCell className="text-right tabular-nums">{paid.requests.toLocaleString('en-US')}</TableCell>
          <TableCell className="text-right tabular-nums">{paid.tokens.toLocaleString('en-US')}</TableCell>
          <TableCell className="text-right tabular-nums">{usd(paid.today)}</TableCell>
          <TableCell className="text-right tabular-nums">{usd(paid.week)}</TableCell>
        </TableRow>)}
      </TableBody>
    </Table>
  </section>;
}

/** The account's GitSpace credits, how much of the account's plans is used, who paid for model requests and what GitSpace's own Services spent: every
 * profile's signed-in accounts with their usage windows, each payer's requests (a person's own accounts while they hold
 * a workspace, TEAMS-DESIGN §7, or the team's) and each turn starter's, and the ghosts', decisions' and assistant's spend today and
 * this week, by project, service and profile. Profiles and providers are configured in Settings → Inference. */
export function UsagePage({ profiles, error, credits, workspaces, projects, now, nameOf, onOpenInference, onOpenProject }: UsagePageProps): ReactElement {
  const today = new Date(now).toISOString().slice(0, 10);
  const read = (profiles ?? []).flatMap((profile) => profile.error === null ? [profile] : []);
  const reports = read.flatMap((profile) => profile.usage.reports.map((report) => ({ profile, report })));
  const failures = read.flatMap((profile) => profile.usage.errors.map((failure) => ({ profile, failure })));
  const limits = reports.flatMap(({ report }) => report.limits);
  const high = limits.filter((limit) => (usedShare(limit) ?? 0) >= USAGE_HIGH_SHARE).length;
  const spent = read.flatMap((profile) => profile.services.map((row) => ({ profile, row })));
  const paid = read.flatMap((profile) => profile.payers);
  const place = (workspaceId: string): { key: string; name: ReactNode } => {
    if (workspaceId === '') return { key: ':account', name: <span className="text-muted-foreground">No workspace</span> };
    const projectId = workspaces.find((workspace) => workspace.id === workspaceId)?.projectId ?? workspaceId;
    const project = projects.find((candidate) => candidate.id === projectId);
    return project ? { key: project.id, name: <button type="button" className="text-left text-foreground hover:underline" onClick={() => onOpenProject(project.id)}>{project.name}</button> }
      : { key: ':gone', name: <span className="text-muted-foreground">Workspaces no longer listed</span> };
  };
  const weekSpend = spent.reduce((sum, { row }) => sum + row.costUsd, 0);
  const todaySpend = spent.reduce((sum, { row }) => row.day === today ? sum + row.costUsd : sum, 0);
  return <PageCanvas>
    <PageHeader kicker="Team" title="Usage" description="This team’s GitSpace credits, how much of each signed-in plan is used now, and what GitSpace’s own services spent today and this week." actions={<Button variant="secondary" leadingIcon={glyph(Settings01)} onClick={() => onOpenInference(null)}>Inference settings</Button>} />
    {error ? <p role="alert" className="pb-2 text-caption text-destructive">{error}</p> : null}
    {(profiles ?? []).flatMap((profile) => profile.error === null ? [] : [<p key={profile.id} role="alert" className="pb-2 text-caption text-destructive">{profile.name}: {profile.error}</p>])}
    {profiles === undefined ? error ? null : <p className="text-body text-muted-foreground">Reading usage…</p> : <div className="flex flex-col gap-10">
      <p className="text-caption text-muted-foreground">
        {high} of {limits.length} plan {limits.length === 1 ? 'window' : 'windows'} at {Math.round(USAGE_HIGH_SHARE * 100)}% or more · ghosts, decisions and personal agents {usd(todaySpend)} today, {usd(weekSpend)} in the last {USAGE_PAGE_DAYS} days
      </p>
      <CreditsUsageSection answer={credits.answer} error={credits.error} now={now} />
      <section className="flex flex-col gap-3" aria-label="Plan usage">
        <div className="flex flex-col gap-1">
          <h2 className="text-subtitle font-semibold text-foreground">Plan usage</h2>
          <p className="text-caption text-muted-foreground">Each signed-in account’s windows: how much of its limit is used and when it resets. API keys report none.</p>
        </div>
        {reports.length === 0 && failures.length === 0 ? <p className="text-caption text-muted-foreground">No signed-in account reports its usage.</p>
          : <div className="grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] gap-3">
            {reports.map(({ profile, report }) => <Card key={`${profile.id}:${report.credentialId}`} size="compact" data-usage-account={report.credentialId}>
              <CardHeader>
                <CardTitle>{accountProviderName(profile.providers, report.credentialId) ?? report.provider}</CardTitle>
                <CardDescription><span className="inline-flex flex-wrap items-center gap-2">{report.account ? <span className="truncate">{report.account}</span> : null}<Badge size="compact" color="gray">{profile.name}</Badge></span></CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex flex-col gap-3">
                  {report.limits.length ? report.limits.map((limit) => <UsageMeter key={limit.id} limit={limit} now={now} />) : <span className="text-caption text-muted-foreground">No usage windows reported.</span>}
                  {report.notes.map((note) => <p key={note} className="text-caption text-muted-foreground">{note}</p>)}
                </div>
              </CardContent>
              <CardFooter><Button variant="ghost" size="compact" aria-label={`Connections of ${profile.name}`} onClick={() => onOpenInference(profile.id)}>Connections</Button></CardFooter>
            </Card>)}
            {failures.map(({ profile, failure }) => <Card key={`${profile.id}:${failure.credentialId}`} size="compact" data-usage-account={failure.credentialId}>
              <CardHeader>
                <CardTitle>{accountProviderName(profile.providers, failure.credentialId) ?? failure.provider}</CardTitle>
                <CardDescription><span className="inline-flex flex-wrap items-center gap-2">{failure.account ? <span className="truncate">{failure.account}</span> : null}<Badge size="compact" color="gray">{profile.name}</Badge></span></CardDescription>
              </CardHeader>
              <CardContent><p className="flex items-start gap-1.5 text-caption text-muted-foreground"><AlertCircle className="mt-px shrink-0" width={14} height={14} strokeWidth={1.5} /><span>Usage unavailable: {failure.message}</span></p></CardContent>
              <CardFooter><Button variant="ghost" size="compact" aria-label={`Connections of ${profile.name}`} onClick={() => onOpenInference(profile.id)}>Connections</Button></CardFooter>
            </Card>)}
          </div>}
      </section>
      <section className="flex flex-col gap-3" aria-label="Who paid">
        <div className="flex flex-col gap-1">
          <h2 className="text-subtitle font-semibold text-foreground">Who paid</h2>
          <p className="text-caption text-muted-foreground">Whose accounts paid for model requests: a holder’s own while they hold a workspace, else the team’s; and who started the turns they ran for, whoever paid. A subscription’s requests cost nothing here; its plan pays. Owners and Admins see each person; a Member sees their own, and everyone else’s as one total.</p>
        </div>
        {paid.length === 0 ? <p className="text-caption text-muted-foreground">No model request was paid in the last {USAGE_PAGE_DAYS} days.</p>
          : <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <PaidTable label="By payer" head="Paid by" rows={paid} today={today}
              group={(row) => row.others ? { key: ':others', name: 'Everyone else' } : row.principalId === null ? { key: ':team', name: 'Team’s accounts' } : { key: row.principalId, name: `${nameOf(row.principalId)} · own accounts` }} />
            <PaidTable label="By person" head="Started by" rows={paid} today={today}
              group={(row) => row.others ? { key: ':others', name: 'Everyone else' } : row.actorId === undefined || row.actorId === null ? { key: ':unknown', name: 'Not recorded' }
                : row.actorId === SYSTEM_ACTOR ? { key: SYSTEM_ACTOR, name: 'GitSpace automation' } : { key: row.actorId, name: nameOf(row.actorId) }} />
          </div>}
      </section>
      <section className="flex flex-col gap-3" aria-label="Ghosts, decisions and personal agents">
        <div className="flex flex-col gap-1">
          <h2 className="text-subtitle font-semibold text-foreground">Ghosts, decisions and personal agents</h2>
          <p className="text-caption text-muted-foreground">What GitSpace’s own services spent: ghosts’ answers, the Decisions service’s and personal agents’, priced from the model catalog (an estimate, not your bill).</p>
        </div>
        {spent.length === 0 ? <p className="text-caption text-muted-foreground">Nothing spent in the last {USAGE_PAGE_DAYS} days.</p>
          : <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <SpendTable label="By project" head="Project" rows={spendBy(spent.map(({ row }) => ({ ...place(row.workspaceId), row })), today)} />
            <SpendTable label="By service" head="Service" rows={spendBy(spent.map(({ row }) => ({ key: row.service, name: SERVICE_LABEL[row.service], row })), today)} />
            <SpendTable label="By profile" head="Profile" rows={spendBy(spent.map(({ profile, row }) => ({ key: profile.id, name: profile.name, row })), today)} />
          </div>}
      </section>
    </div>}
  </PageCanvas>;
}
