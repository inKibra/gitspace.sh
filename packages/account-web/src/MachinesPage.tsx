import type { DeploymentStatusView } from '@gitspace/protocol';
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import { commandSandboxDetail, commandSandboxLabel, commandSandboxWarns, homeCopiesDetail, reportedCommandSandbox, reportedDocker, reportedHomeCopies, reportedOlder, reportedOutside } from '@gitspace/protocol/deployment';
import { Badge, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@gitspace/ui';
import { Monitor01, Server01, Settings01 } from '@untitledui/icons';
import { Fragment, useState, type ReactElement, type ReactNode } from 'react';
import { EmptyState, PageCanvas, PageHeader, StatusDot } from './GitSpaceShell.js';
import { glyph } from './glyph.js';
import { OutOfStepNotice } from './OutOfStep.js';
import { machineReleaseText } from './release.js';
import { machineRuns, type MachineRun, type PlacedWorkspaces } from './machine-runs.js';
import { ScopeBadge } from './settings/scope.js';

type MachineState = FleetMachineDefinition['state'];
const STATE_LABEL: Record<MachineState, string> = {
  provisioning: 'Provisioning', online: 'Online', sleeping: 'Stopped', offline: 'Offline', resuming: 'Starting', deleting: 'Deleting', error: 'Error',
};
const STATE_COLOR: Record<MachineState, 'green' | 'blue' | 'dim' | 'red'> = {
  provisioning: 'blue', online: 'green', sleeping: 'dim', offline: 'dim', resuming: 'blue', deleting: 'dim', error: 'red',
};
type MetricTone = 'good' | 'warn' | 'bad' | 'muted';
const METRIC_TONE: Readonly<Record<MetricTone, string>> = { good: '#17b26a', warn: '#dc6803', bad: '#d92d20', muted: '#98a2b3' };
const GIB = 1024 ** 3;
function formatGiB(bytes: number): string {
  const gib = bytes / GIB;
  return gib >= 100 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`;
}
function formatBytesPair(usedBytes: number, totalBytes: number): string | undefined {
  if (totalBytes <= 0) return undefined;
  return `${formatGiB(usedBytes)} / ${formatGiB(totalBytes)}`;
}
/** One of a machine's resources, `percent` of it in use. */
export function ResourceGauge({ label, percent, detail }: { label: string; percent: number; detail?: string }): ReactElement {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const tone: MetricTone = clamped >= 92 ? 'bad' : clamped >= 80 ? 'warn' : 'good';
  return <div className="flex min-w-0 flex-col gap-1" title={detail ? `${label}: ${detail}` : undefined}>
    <span className="flex items-baseline justify-between gap-2 text-caption">
      <span className="text-muted-foreground">{label}</span>
      <span className="tabular-nums text-foreground">{clamped}%</span>
    </span>
    <span aria-label={`${label} ${clamped}%`} className="relative block h-1.5 overflow-hidden rounded-full bg-muted">
      <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${clamped}%`, background: METRIC_TONE[tone] }} />
    </span>
    {detail ? <span className="truncate text-[11px] text-muted-foreground">{detail}</span> : null}
  </div>;
}
function LoadSparkline({ values, tone, label }: { values: readonly number[]; tone: MetricTone; label: string }): ReactElement {
  const width = 120;
  const height = 22;
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const points = values.map((value, index) => `${(index * step).toFixed(1)},${(height - 2 - (Math.min(100, Math.max(0, value)) / 100) * (height - 4)).toFixed(1)}`).join(' ');
  return <svg role="img" aria-label={label} viewBox={`0 0 ${width} ${height}`} width={width} height={height} className="shrink-0 overflow-visible">
    <polyline points={`0,${height} ${points} ${width},${height}`} fill={METRIC_TONE[tone]} fillOpacity={0.1} stroke="none" />
    <polyline points={points} fill="none" stroke={METRIC_TONE[tone]} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
  </svg>;
}

export interface MachinesPageProps extends PlacedWorkspaces {
  /** Undefined while the directory loads. */
  machines: readonly FleetMachineDefinition[] | undefined;
  /** The MCP servers pinned to machines that the viewer sees: their own, and the team's they manage or lead a project
   * of; `projects`: where a team server is on, by name, among those. */
  servers: readonly { id: string; label: string; machineId: string; scope: 'team' | 'personal'; projects: readonly string[] }[];
  /** Null when this install reports no deployment status; each machine's release then reads unknown. */
  deployment: DeploymentStatusView | null;
  error: string | null;
  onOpenWorkspace(projectId: string, workspaceId: string | null): void;
  onConfigure(): void;
  /** Has a machine end at once what it started before its sandbox applied; absent for a viewer who may not. */
  onEndEarlier?(machineId: string): Promise<void>;
  /** The viewer's principal, and the names of the people whose machines the viewer sees (Owners and Admins see
   * everyone's): each card says whose its machine is. */
  viewerId: string | null;
  people: readonly { principalId: string; name: string }[];
  /** The machine profiles waiting for the viewer's decision on their machines and each machine's state for them. */
  decisions?: ReactNode;
}

/** How many of a machine's workspaces its card names before the rest fold behind "Show all". */
const WORKSPACES_SHOWN = 3;

/** The workspaces a machine runs: the first few by name, the rest behind "Show all N". One out of step there comes first
 * and is never folded. */
function MachineWorkspaces({ machine, runs, onOpen }: { machine: string; runs: readonly MachineRun[]; onOpen: MachinesPageProps['onOpenWorkspace'] }) {
  const [all, setAll] = useState(false);
  const outOfStep = runs.filter((run) => run.outOfStep !== null);
  const ordered = [...outOfStep, ...runs.filter((run) => run.outOfStep === null)];
  const folded = Math.max(WORKSPACES_SHOWN, outOfStep.length);
  const shown = all ? ordered : ordered.slice(0, folded);
  return <>
    <span className="font-medium text-foreground">{runs.length ? `Runs ${runs.length} ${runs.length === 1 ? 'workspace' : 'workspaces'}` : 'No workspace on it now'}</span>
    {shown.map((run) => <Fragment key={`${run.projectId}/${run.workspaceId ?? ''}`}>
      <button type="button" className="truncate text-left text-foreground hover:underline" onClick={() => onOpen(run.projectId, run.workspaceId)}>{run.name}</button>
      {run.outOfStep ? <OutOfStepNotice machine={machine} state={run.outOfStep} /> : null}
    </Fragment>)}
    {runs.length > folded ? <button type="button" aria-expanded={all} className="text-left text-muted-foreground hover:text-foreground hover:underline" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${runs.length}`}</button> : null}
  </>;
}

interface ProgramNames { features: readonly string[]; runs: readonly MachineRun[]; projects: readonly { id: string; name: string }[] }
const workspaceName = (runs: ProgramNames['runs'], id: string) => runs.find((run) => (run.workspaceId ?? run.projectId) === id)?.name ?? 'another workspace';
const dockerOf = ({ features, projects }: ProgramNames, kind: 'outside' | 'older') => reportedDocker(features, kind).map((id) => `Docker of ${projects.find((project) => project.id === id)?.name ?? 'another project'}`);
const counted = (count: number, one: string) => count === 0 ? [] : [`${count} ${one}${count === 1 ? '' : 's'}`];

/** Asks a machine once, and says that it was asked or why not. */
function AskMachine({ ask, label, idle, asked }: { ask(): Promise<void>; label: string; idle: string; asked: string }) {
  const [state, setState] = useState<'idle' | 'asking' | 'asked'>('idle');
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setState('asking');
    try { await ask(); setState('asked'); setError(null); } catch (cause) { setState('idle'); setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <>
    <Button variant="secondary" size="compact" aria-label={`${idle} on ${label}`} disabled={state !== 'idle'} loading={state === 'asking'} onClick={() => void send()}>{state === 'asked' ? asked : idle}</Button>
    {error ? <span role="alert" className="text-destructive">{error}</span> : null}
  </>;
}

/** What a machine still runs outside its sandbox, or by rules that keep in less, and is ending. What the viewer doesn't
 * see is counted, not named. */
export function EarlierPrograms({ onEnd, label, ...names }: ProgramNames & { onEnd: (() => Promise<void>) | null; label: string }) {
  const outside = [...reportedOutside(names.features).map(({ workspaceId, programs }) => `${programs} ${programs === 1 ? 'program' : 'programs'} of ${workspaceName(names.runs, workspaceId)}`), ...dockerOf(names, 'outside')];
  return <div data-earlier-programs="" className="flex flex-col items-start gap-1">
    {outside.length ? <span className="text-foreground">Still outside: {outside.join(', ')}</span> : null}
    {onEnd ? <AskMachine ask={onEnd} label={label} idle="End them now" asked="Ending them" /> : null}
  </div>;
}

/** What goes on by the sandbox rules of an earlier release, which keep in as much, and how to renew it. `onRenew`: null
 * for someone who may not have all of it renewed at once. */
export function OlderPrograms({ onRenew, label, ...names }: ProgramNames & { onRenew: (() => Promise<void>) | null; label: string }) {
  const older = [...reportedOlder(names.features).map(({ workspaceId, services, terminals, others }) => `${workspaceName(names.runs, workspaceId)}: ${[...counted(services, 'service'), ...counted(terminals, 'terminal'), ...counted(others, 'other program')].join(', ')}`), ...dockerOf(names, 'older')];
  if (!older.length) return null;
  return <div data-older-programs="" className="flex flex-col items-start gap-1">
    <span className="text-foreground">Started by an earlier release’s sandbox rules</span>
    <ul className="flex list-disc flex-col gap-0.5 pl-4 text-muted-foreground">{older.map((entry, index) => <li key={index} className="[overflow-wrap:anywhere]">{entry.charAt(0).toUpperCase()}{entry.slice(1)}</li>)}</ul>
    <span className="text-muted-foreground">Nothing has to be done: they are in a sandbox too. To renew them, restart the services and open new terminals. Docker renews itself 15 minutes after its last container stopped, and a database in it keeps its data.</span>
    {onRenew ? <>
      <span className="text-muted-foreground">Renewing all of it now ends the terminals and other programs, and starts the services and Docker’s containers again.</span>
      <AskMachine ask={onRenew} label={label} idle="Renew them now" asked="Renewing them" />
    </> : <span className="text-muted-foreground">An Owner or Admin can renew all of it at once.</span>}
  </div>;
}

/** The account's machines as a live page: each machine's state, release, the workspaces placed on it and the MCP
 * servers pinned to it that the viewer sees. Configuring a machine happens in Settings → Machines. */
export function MachinesPage({ machines, placements, workspaces, projects, servers, deployment, error, onOpenWorkspace, onConfigure, onEndEarlier, viewerId, people, decisions }: MachinesPageProps): ReactElement {
  const configure = <Button variant="secondary" leadingIcon={glyph(Settings01)} onClick={onConfigure}>Machines settings</Button>;
  const runs = (machineId: string) => machineRuns(machineId, { placements, workspaces, projects });
  // Online: running, meant to run, and reachable at an endpoint.
  const online = (machines ?? []).filter((machine) => machine.state === 'online' && machine.desiredState === 'online' && machine.rpcEndpoint !== null);
  return <PageCanvas>
    <PageHeader kicker="Yours and the team’s" title="Machines" description="What each machine is doing now: whose it is, its state, its release and the workspaces it runs." actions={configure} />
    {error ? <p role="alert" className="pb-4 text-caption text-destructive">{error}</p> : null}
    {machines === undefined ? <p className="text-body text-muted-foreground">Loading machines…</p>
      : machines.length === 0 ? <EmptyState icon={<Server01 width={24} height={24} strokeWidth={1.5} />} title="No machines" description="Add a computer or a cloud machine in Settings → Machines." action={configure} />
        : <>
          {(() => {
            const diskTight = online.filter((machine) => (machine.telemetry?.disk.percent ?? 0) >= 80);
            const outOfStep = machines.reduce((sum, machine) => sum + runs(machine.id).filter((run) => run.outOfStep !== null).length, 0);
            return <p className="pb-4 text-caption text-muted-foreground">
              {online.length} of {machines.length} online · {online.reduce((sum, machine) => sum + runs(machine.id).length, 0)} workspaces running
              {diskTight.length ? <span className="ml-2 font-medium text-warning">· {diskTight.length} {diskTight.length === 1 ? 'machine' : 'machines'} ≥80% disk</span> : null}
              {outOfStep ? <span className="ml-2 font-medium text-warning">· {outOfStep} {outOfStep === 1 ? 'copy' : 'copies'} out of step</span> : null}
            </p>;
          })()}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] gap-3">
            {machines.map((machine) => {
              const placed = runs(machine.id);
              const release = machineReleaseText(deployment, machine.id);
              const Icon = machine.kind === 'sandbox' ? Server01 : Monitor01;
              const isOnline = online.includes(machine);
              const telemetry = machine.telemetry;
              const features = deployment?.machineFeatures?.[machine.id] ?? [];
              const sandbox = reportedCommandSandbox(features), copies = reportedHomeCopies(features), shared = machine.owner === undefined;
              return <Card key={machine.id} size="compact" data-machine={machine.id} className={!isOnline ? 'opacity-75' : undefined}>
                <CardHeader>
                  <CardTitle><span className="inline-flex min-w-0 items-center gap-2"><Icon width={16} height={16} strokeWidth={1.5} /><span className="truncate">{machine.label}</span></span></CardTitle>
                  <CardDescription>
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <ScopeBadge whose={machine.owner === undefined ? 'team' : machine.owner === viewerId ? 'yours' : { name: people.find((person) => person.principalId === machine.owner)?.name ?? 'Someone' }} />
                      <Badge size="compact" color={machine.kind === 'sandbox' ? 'blue' : 'gray'}>{machine.kind === 'sandbox' ? 'Cloud' : 'Computer'}</Badge>
                      <span className="inline-flex items-center gap-1.5"><StatusDot color={STATE_COLOR[machine.state]} pulse={online.includes(machine)} />{STATE_LABEL[machine.state]}</span>
                    </span>
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="flex flex-col gap-1 text-caption">
                    {machine.error ? <span role="alert" className="text-destructive">{machine.error}</span> : null}
                    <span role={release.tone === 'warning' ? 'alert' : undefined} className={release.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'}>{release.text}</span>
                    <span role={commandSandboxWarns(sandbox, shared) ? 'alert' : undefined} className={commandSandboxWarns(sandbox, shared) ? 'text-warning' : 'text-muted-foreground'}>Command sandbox: {commandSandboxLabel(sandbox, shared)}. {commandSandboxDetail(sandbox, shared)}{sandbox === 'restricted' ? <> <a className="underline" href="https://docs.gitspace.sh/security/remote-access#the-whole-sandbox-on-ubuntu" target="_blank" rel="noreferrer">What that does</a></> : null}</span>
                    {sandbox === 'earlier' ? <EarlierPrograms features={features} runs={placed} projects={projects} onEnd={onEndEarlier && isOnline ? () => onEndEarlier(machine.id) : null} label={machine.label} />
                      : isOnline ? <OlderPrograms features={features} runs={placed} projects={projects} onRenew={onEndEarlier ? () => onEndEarlier(machine.id) : null} label={machine.label} /> : null}
                    {copies ? <span data-home-copies={copies} className="text-muted-foreground">{homeCopiesDetail(copies)}{copies === 'full' ? <> <a className="underline" href="https://docs.gitspace.sh/environment#instant-copies" target="_blank" rel="noreferrer">How to set that up</a></> : null}</span> : null}
                    {telemetry ? <div data-machine-telemetry="" className="my-1.5 flex flex-col gap-2 rounded-lg bg-surface-2 p-2.5 shadow-[inset_0_0_0_1px_var(--border)]">
                      <div className="grid grid-cols-3 gap-2.5">
                        <ResourceGauge label="CPU" percent={telemetry.cpu.percent} detail={`${telemetry.cpu.load1m.toFixed(2)} · ${telemetry.cpu.cores}c`} />
                        <ResourceGauge label="Memory" percent={telemetry.memory.percent} detail={formatBytesPair(telemetry.memory.usedBytes, telemetry.memory.totalBytes)} />
                        <ResourceGauge label="Disk" percent={telemetry.disk.percent} detail={formatBytesPair(telemetry.disk.usedBytes, telemetry.disk.totalBytes)} />
                      </div>
                      {telemetry.loadHistory && telemetry.loadHistory.length >= 2 ? <div className="flex min-w-0 items-center justify-between gap-2 pt-0.5">
                        <span className="text-[11px] text-muted-foreground">Load history</span>
                        <LoadSparkline values={telemetry.loadHistory} tone={!isOnline ? 'muted' : telemetry.cpu.percent >= 80 ? 'warn' : 'good'} label={`${machine.label} CPU load history`} />
                      </div> : null}
                    </div> : null}
                    <MachineWorkspaces machine={machine.label} runs={placed} onOpen={onOpenWorkspace} />
                    {servers.some((server) => server.machineId === machine.id) ? <div data-machine-servers="" className="flex flex-col gap-1 pt-2">
                      <span className="font-medium text-foreground">MCP servers</span>
                      {servers.filter((server) => server.machineId === machine.id).map((server) => <span key={`${server.scope}:${server.id}`} data-server={server.id} className="inline-flex flex-wrap items-center gap-1.5 text-muted-foreground">
                        <span className="text-foreground">{server.label}</span>
                        <Badge size="compact" color={server.scope === 'team' ? 'gray' : 'blue'}>{server.scope === 'team' ? 'Team' : 'Yours'}</Badge>
                        {server.scope === 'team' ? <span>{server.projects.length ? `On in ${server.projects.join(', ')}` : 'Not on in any project'}</span> : null}
                      </span>)}
                    </div> : null}
                  </div>
                </CardContent>
                <CardFooter>
                  <Button variant="ghost" size="compact" aria-label={`Configure ${machine.label}`} onClick={onConfigure}>Configure</Button>
                </CardFooter>
              </Card>;
            })}
          </div>
          {decisions ? <div className="pt-6">{decisions}</div> : null}
        </>}
  </PageCanvas>;
}
