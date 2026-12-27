import { Badge, Button, Card, CardContent, CardDescription, CardGroup, CardHeader, CardTitle, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownContent, DropdownMenu, DropdownTrigger, InputField, InputGroup, MenuItem, ScrollArea, Select, SelectContent, SelectItem, SelectTrigger, Tooltip } from '@gitspace/ui';
import { DotsHorizontal, FileCode02, Key01, Play, Plus, RefreshCw01, Terminal, XClose } from '@untitledui/icons';
import { Fragment, useState, type ReactNode } from 'react';
import { BROWSER_SITE_LEVELS, BrowserSiteLevelSchema, type LifecycleRunPhase } from '@gitspace/protocol-environment';
import type { WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import { Refusal } from '../AppSidebar.js';
import { StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { OutOfStepNotice } from '../OutOfStep.js';
import { BROWSER_SITE_LEVEL_LABEL, STEP_LABEL } from './lifecycle.js';
import type { EnvironmentMachine, EnvironmentScript, EnvironmentStep, EnvironmentViewProps, ScriptRun } from './types.js';

const TerminalIcon = glyph(Terminal);
const PlayIcon = glyph(Play);
const PlusIcon = glyph(Plus);
const RefreshIcon = glyph(RefreshCw01);
const FileIcon = glyph(FileCode02);
const KeyIcon = glyph(Key01);
const DetachIcon = glyph(XClose);

const RUN_DOT: Record<ScriptRun['status'], WorkspaceStatusColor> = { succeeded: 'green', failed: 'red', running: 'blue', interrupted: 'orange', 'not-started': 'dim', never: 'dim' };
const RUN_TEXT: Record<Exclude<ScriptRun['status'], 'succeeded' | 'failed'>, string> = { running: 'running', interrupted: 'interrupted', 'not-started': 'waiting', never: 'not run' };
const SETUP_TEXT = { pending: 'waiting', 'waiting-for-approval': 'needs approval', running: 'running', succeeded: 'succeeded', failed: 'failed' } as const;
const SETUP_DOT = { pending: 'dim', 'waiting-for-approval': 'orange', running: 'blue', succeeded: 'green', failed: 'red' } as const;
/** Why a workspace got no copy of the project home (`RuntimeWorkspaceHome`). */
const EMPTY_HOME = { slow: 'the copy of the project home wasn’t ready in 20 seconds', disk: 'this machine’s disk is nearly full', failed: 'the project home could not be copied' } as const;

function Section({ title, label, action, children }: { title: ReactNode; label: string; action?: ReactNode; children: ReactNode }) {
  return <section aria-label={label} className="flex flex-col gap-2">
    <div className="flex min-h-10 items-center justify-between gap-2"><h3 className="text-caption font-medium text-muted-foreground">{title}</h3>{action}</div>
    {children}
  </section>;
}

function ScriptRow({ script, phase, machineId, busy, refused, onApprove, onRevoke, onOpenScript, onOpenLog, onRunPhase }: { script: EnvironmentScript; phase: EnvironmentStep['phase']; machineId: string | null; refused: boolean } & Pick<EnvironmentViewProps, 'busy' | 'onApprove' | 'onRevoke' | 'onOpenScript' | 'onOpenLog' | 'onRunPhase'>) {
  const run = script.lastRun;
  return <li aria-label={`Script ${script.label}`} className="flex min-h-10 flex-wrap items-center gap-2 text-caption">
    <StatusDot color={script.profile || script.approval.approved ? RUN_DOT[run.status] : 'orange'} pulse={run.status === 'running'} />
    <Button variant="ghost" size="compact" className="min-w-0 flex-1 justify-start font-mono" onClick={() => onOpenScript(script.id)}><span className="truncate">{script.label}</span></Button>
    {script.interactive ? <Badge className="shrink-0" size="compact" color="amber">Interactive</Badge> : null}
    {script.profile ? <Badge className="shrink-0" size="compact" color="gray">Machine profile</Badge> : null}
    {!script.profile && !script.approval.approved
      ? <><Badge size="compact" color="amber">Needs approval</Badge><Button variant="secondary" size="compact" disabled={busy} onClick={() => onApprove(script.id)}>Review & approve</Button></>
      : <>
        {run.status === 'succeeded' || run.status === 'failed' ? <span className={`max-w-40 truncate tabular-nums ${run.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{run.detail}</span> : script.interactive && run.status === 'never' ? null : <span className="shrink-0 text-muted-foreground">{RUN_TEXT[run.status]}</span>}
        {script.interactive && run.status !== 'running' ? <Button variant="secondary" size="compact" leadingIcon={TerminalIcon} disabled={busy || refused || !machineId} onClick={() => { if (machineId) onRunPhase(machineId, phase, { interactive: true, rerun: true }); }}>Run in terminal</Button> : null}
        {run.status !== 'never' ? <Button variant="ghost" size="compact" onClick={() => onOpenLog(run.runId, { id: script.id, label: script.label })}>Log</Button> : null}
        {/* A machine profile's checks and setup are approved per version in Settings › Machine profiles. */}
        {script.profile ? null : <Button variant="ghost" size="compact" disabled={busy} onClick={() => onRevoke(script.id)}>Revoke</Button>}
      </>}
  </li>;
}

/** `refused`: the viewer may not run it; the section says why. */
function StepBlock({ step, machineId, busy, refused, onRetire, ...actions }: { step: EnvironmentStep; machineId: string | null; busy: boolean; refused: boolean; onRetire(): void } & Pick<EnvironmentViewProps, 'onApprove' | 'onRevoke' | 'onOpenScript' | 'onOpenLog' | 'onRunPhase'>) {
  const needsApproval = step.scripts.some(script => !script.profile && !script.approval.approved);
  const ran = step.scripts.some(script => script.lastRun.status !== 'never');
  const running = step.scripts.some(script => script.lastRun.status === 'running');
  const run = (): void => {
    if (!machineId) return;
    if (step.phase === 'cloud/destroy') onRetire();
    else actions.onRunPhase(machineId, step.phase, ran ? { rerun: true } : undefined);
  };
  return <div aria-label={`Setup step ${step.label}`} className="flex flex-col">
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-2 text-caption font-medium">{step.label}{needsApproval ? <Badge size="compact" color="amber">Needs approval</Badge> : null}</span>
      <span className="flex items-center gap-2"><code className="font-mono text-caption text-muted-foreground">{step.phase}</code>
        {step.scripts.length ? <Button variant="ghost" size="compact" leadingIcon={step.phase === 'checks' ? RefreshIcon : PlayIcon} loading={running} disabled={busy || refused || !machineId || running} onClick={run}>
          {step.phase === 'checks' ? 'Run checks' : step.phase === 'cloud/destroy' ? 'Retire…' : ran ? 'Run again' : 'Run'}
        </Button> : null}
      </span>
    </div>
    {step.scripts.length
      ? <ul className="flex flex-col">{step.scripts.map(script => <ScriptRow key={script.id} script={script} phase={step.phase} machineId={machineId} busy={busy} refused={refused} {...actions} />)}</ul>
      : <p className="text-caption text-muted-foreground">No {step.phase === 'checks' ? 'checks' : 'scripts'} for this profile.</p>}
  </div>;
}

function MachineCard({ machine, index, busy, props }: { machine: EnvironmentMachine; index: number; busy: boolean; props: EnvironmentViewProps }) {
  const failed = machine.setup.find(step => step.state === 'failed');
  const running = machine.setup.some(step => step.state === 'running');
  const { sync } = machine;
  const drive = props.model.driveRefusal;
  const again = (phase: LifecycleRunPhase) => <Button variant="secondary" size="compact" leadingIcon={PlayIcon} disabled={busy || !machine.online || drive !== null} onClick={() => props.onRunPhase(machine.id, phase, { rerun: true })}>Run setup again</Button>;
  return <Card size="compact" index={index} aria-label={`Machine ${machine.name}`}>
    <CardHeader>
      <CardTitle><span className="flex items-center gap-2">{machine.name}<span role="status" className="ml-auto flex items-center gap-2 text-caption font-normal"><StatusDot color={machine.color} />{machine.status}</span>
        <DropdownMenu size="compact">
          <DropdownTrigger render={<Button variant="ghost" size="icon-compact" type="button" aria-label={`${machine.name} actions`}><DotsHorizontal width={16} height={16} strokeWidth={1.5} /></Button>} />
          <DropdownContent align="end" sideOffset={6} className="min-w-[220px]">
            {props.onOpenTerminal && machine.ready ? <><MenuItem index={0} icon={TerminalIcon} label="Open terminal" disabled={machine.terminalRefusal !== null} onSelect={() => props.onOpenTerminal?.(machine.id)} />{machine.terminalRefusal === null ? null : <Refusal why={machine.terminalRefusal} />}</> : null}
            {machine.online ? <><MenuItem index={1} icon={RefreshIcon} label="Run checks" disabled={drive !== null} onSelect={() => props.onRunPhase(machine.id, 'checks')} />{drive === null ? null : <Refusal why={drive} />}</> : null}
            <MenuItem index={2} icon={DetachIcon} label="Detach" disabled={machine.detachRefusal !== null} onSelect={() => props.onDetach(machine.id)} />
            {machine.detachRefusal === null ? null : <Refusal why={machine.detachRefusal} />}
          </DropdownContent>
        </DropdownMenu>
      </span></CardTitle>
      <CardDescription><span className="tabular-nums">Last sync {sync.lastSyncAt ? new Date(sync.lastSyncAt).toLocaleString() : 'not yet'}</span></CardDescription>
    </CardHeader>
    <CardContent>
      <div className="flex flex-col gap-3">
        <ul aria-label="Setup results" className="flex flex-col">{machine.setup.length ? machine.setup.map(step => <li key={step.phase} className="flex min-h-10 flex-wrap items-center gap-2 text-caption">
          <StatusDot color={SETUP_DOT[step.state]} pulse={step.state === 'running'} />
          <span className="shrink-0">{STEP_LABEL[step.phase]}</span>
          <span className={`min-w-0 flex-1 truncate text-right ${step.state === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{SETUP_TEXT[step.state]}{step.error && step.state === 'failed' ? ` · ${step.error}` : ''}</span>
          {step.runId ? <Button variant="ghost" size="compact" onClick={() => props.onOpenLog(step.runId!, { id: step.phase, label: STEP_LABEL[step.phase] })}>Log</Button> : null}
        </li>) : <li className="text-caption text-muted-foreground">Setup has not run on this machine yet.</li>}</ul>
        {machine.home ? <p aria-label="Home folder" className="text-caption text-muted-foreground">{machine.home.state === 'copying' ? 'Getting a copy of the project home…'
          : machine.home.state === 'copied' ? `Its home folder started as a copy of the project home made ${new Date(machine.home.madeAt).toLocaleString()}.`
            : `Its home folder started empty, so its first install downloads everything: ${EMPTY_HOME[machine.home.why]}.`}</p> : null}
        {failed && !running ? <div className="flex">{drive === null ? again(failed.phase) : <Tooltip content={drive}>{again(failed.phase)}</Tooltip>}</div> : null}
        <div aria-label="Sync" className="flex flex-col gap-1 text-caption">
          <p className="tabular-nums text-muted-foreground">{sync.unsent === null ? 'Unsent changes not reported yet' : `${sync.unsent} unsent ${sync.unsent === 1 ? 'change' : 'changes'}`}{sync.unapplied ? ' · cloud changes not yet on this machine' : ''}</p>
          {sync.outOfStep ? <OutOfStepNotice machine={machine.name} state={sync.outOfStep} />
            : sync.problem ? <p role="status" className="break-words text-warning">Sync problem · {sync.problem}</p> : null}
          <div className="flex flex-wrap gap-1">
            <Button variant="ghost" size="compact" leadingIcon={RefreshIcon} disabled={busy || !machine.online} onClick={() => props.onSyncNow(machine.id)}>Sync now</Button>
            <Button variant="ghost" size="compact" disabled={busy || !machine.online || sync.unsent === 0} onClick={() => props.onShowUnsent(machine.id)}>Show unsent changes</Button>
          </div>
        </div>
        {machine.kept ? <div role="status" aria-label="Kept files" className="flex flex-col gap-1 break-words text-caption">
          <p>{machine.name} had files of its own, which Git ignores there, where the workspace now has files. The workspace’s are in place; {machine.name}’s are kept beside them, on that machine only. Take what you need from them, then delete them there.</p>
          <ul className="flex flex-col gap-1 font-mono">{machine.kept.files.map(file => <li key={file.kept} className="break-all">{file.path} → {file.kept}</li>)}</ul>
          {machine.kept.more ? <p className="tabular-nums text-muted-foreground">and {machine.kept.more} more, each named with <code className="font-mono">.gitspace-kept-</code></p> : null}
        </div> : null}
        {machine.waiting ? <div role="status" aria-label="Waiting files" className="flex flex-col gap-1 break-words text-caption">
          <p>{machine.name} has not sent files it was ignoring until someone else changed <code className="font-mono">.gitignore</code>. To send one, run <code className="font-mono">git add -f</code> on it on {machine.name}; to keep it there, ignore it again.</p>
          <ul className="flex flex-col gap-1">{machine.waiting.files.map(file => <li key={file.path} className="break-words"><span className="break-all font-mono">{file.path}</span>{file.named ? <> · <code className="font-mono">.gitignore</code> names it, so <code className="font-mono">git add -A</code> on {machine.name} sends it too</> : null}</li>)}</ul>
          {machine.waiting.more ? <p className="tabular-nums text-muted-foreground">and {machine.waiting.more} more</p> : null}
        </div> : null}
        {machine.onlyHere ? <div role="status" aria-label="Files only here" className="flex flex-col gap-1 break-words text-caption">
          <p className="text-warning">{machine.onlyHere.files.length + machine.onlyHere.more === 1 ? '1 large file is' : `${machine.onlyHere.files.length + machine.onlyHere.more} large files are`} only on {machine.name} until {machine.onlyHere.files.length + machine.onlyHere.more === 1 ? 'it is' : 'they are'} committed. Everybody else has there what was last committed, or nothing.</p>
          <ul className="flex flex-col gap-1 font-mono">{machine.onlyHere.files.map(file => <li key={file} className="break-all">{file}</li>)}</ul>
          {machine.onlyHere.more ? <p className="tabular-nums text-muted-foreground">and {machine.onlyHere.more} more</p> : null}
        </div> : null}
        {machine.runs.length ? <details className="text-caption">
          <summary className="min-h-10 cursor-pointer py-2 text-muted-foreground">Recent runs · last {machine.runs.length}</summary>
          <ul className="flex flex-col">{machine.runs.map(run => <li key={run.id} className="flex min-h-10 flex-wrap items-center gap-2">
            <StatusDot color={run.status === 'failed' ? 'red' : run.active ? 'blue' : run.status === 'succeeded' ? 'green' : 'dim'} />
            <span className="flex-1">{STEP_LABEL[run.phase]} · {run.terminalName ? 'Running in terminal' : run.status}</span>
            <span className="tabular-nums text-muted-foreground">{new Date(run.startedAt).toLocaleString()}</span>
            <Button variant="ghost" size="compact" onClick={() => props.onOpenLog(run.id, { id: run.phase, label: STEP_LABEL[run.phase] })}>Logs</Button>
            {run.terminalName && props.onOpenRunTerminal ? <Button variant="ghost" size="compact" onClick={() => { if (run.terminalName) props.onOpenRunTerminal?.(machine.id, run.terminalName); }}>Open terminal</Button> : null}
            {run.active ? <Button variant="ghost" size="compact" disabled={busy} onClick={() => props.onCancelRun(run.id)}>Cancel</Button> : null}
          </li>)}</ul>
        </details> : null}
      </div>
    </CardContent>
  </Card>;
}

function EditValueDialog({ value, onClose, onSave }: { value: { name: string; value: string }; onClose(): void; onSave(value: string): void }) {
  const [draft, setDraft] = useState(value.value);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent size="sm">
      <DialogHeader><DialogTitle>Edit {value.name}</DialogTitle><DialogDescription>Saved for this workspace. Setup scripts receive it on their next run.</DialogDescription></DialogHeader>
      <InputGroup><InputField index={0} label={value.name} value={draft} onChange={setDraft} /></InputGroup>
      <DialogFooter><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={draft === value.value} onClick={() => { onSave(draft); onClose(); }}>Save</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** The Environment tab: Overview, Machines (status, setup results, sync), Setup (steps and their scripts) and Values. */
export function EnvironmentView(props: EnvironmentViewProps) {
  const { model, busy = false } = props;
  const [editing, setEditing] = useState<{ name: string; value: string } | null>(null);
  const [retiring, setRetiring] = useState(false);
  const setupMachine = model.machines.find(machine => machine.id === model.setupMachineId) ?? null;
  const approvals = model.steps.flatMap(step => step.scripts).filter(script => !script.profile && !script.approval.approved).length + model.browserSites.filter(site => site.state === 'needs-approval').length + model.signedCallers.filter(entry => !entry.approved).length;
  const ready = model.machines.filter(machine => machine.ready).length;
  const outOfStep = model.machines.filter(machine => machine.sync.outOfStep !== null).length;
  const scriptActions = { onApprove: props.onApprove, onRevoke: props.onRevoke, onOpenScript: props.onOpenScript, onOpenLog: props.onOpenLog, onRunPhase: props.onRunPhase };
  return <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full">
    <div className="flex flex-col gap-5 p-4">
      <Section label="Overview" title="Overview">
        <span className="text-caption text-muted-foreground">{model.project} · {model.workspace}</span>
        <p role="status" className="flex flex-wrap items-center gap-2 text-caption tabular-nums">
          <StatusDot color={approvals || outOfStep ? 'orange' : ready ? 'green' : 'dim'} />
          {model.machines.length ? `${ready} of ${model.machines.length} ${model.machines.length === 1 ? 'machine' : 'machines'} ready` : 'No machine'}
          {outOfStep ? ` · ${outOfStep} out of step` : ''}
          {approvals ? ` · ${approvals} ${approvals === 1 ? 'needs' : 'need'} approval` : ''}
        </p>
        {model.profile.options.length > 1 ? <Select value={model.profile.selected} onValueChange={props.onProfileChange} disabled={busy}>
          <SelectTrigger aria-label="Runtime profile" />
          <SelectContent>{model.profile.options.map((name, index) => <SelectItem key={name} value={name} index={index}>{name}</SelectItem>)}</SelectContent>
        </Select> : null}
        {!model.configured ? <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted-foreground">
          <p className="max-w-prose text-pretty">This repository has no setup scripts yet.</p>
          {props.onConfigure ? <Button variant="ghost" size="compact" disabled={busy || model.driveRefusal !== null} onClick={props.onConfigure}>Configure with agent</Button> : null}
          {props.onConfigure && model.driveRefusal !== null ? <Refusal why={model.driveRefusal} /> : null}
        </div> : null}
        <details className="text-caption">
          <summary className="flex min-h-10 cursor-pointer items-center gap-2 text-muted-foreground"><FileIcon size={16} strokeWidth={1.5} />About this setup</summary>
          <div className="flex flex-col gap-2 pt-1 text-muted-foreground text-pretty">
            {model.notes ? <p>{model.notes}</p> : null}
            {Object.keys(model.bindings).length ? <dl aria-label="Resource bindings" className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-1">{Object.entries(model.bindings).map(([name, value]) => <div className="contents" key={name}><dt className="break-all font-mono">{name}</dt><dd className="break-all font-mono text-foreground">{value}</dd></div>)}</dl> : null}
            <p>Approved scripts run in this workspace’s command sandbox, with its own home folder and the secrets GitSpace gives them. On a machine without a sandbox (its card says so) they run as its user and can use every login there. A machine profile’s setup always runs as the machine’s user.</p>
          </div>
        </details>
      </Section>

      <Section label="Machines" title={`Machines · ${model.machines.length}`} action={<DropdownMenu size="compact">
        <DropdownTrigger render={<Button variant="secondary" size="compact" leadingIcon={PlusIcon} disabled={busy || model.changeRefusal !== null || !model.attachable.length}>Attach machine</Button>} />
        <DropdownContent align="end" sideOffset={6} className="min-w-[240px]">
          {model.attachable.map((machine, index) => <Fragment key={machine.id}>
            <MenuItem index={index} label={machine.label} disabled={machine.refusal !== null} onSelect={() => props.onAttach(machine.id)} />
            {machine.refusal === null ? null : <Refusal why={machine.refusal} />}
          </Fragment>)}
        </DropdownContent>
      </DropdownMenu>}>
        {model.changeRefusal === null ? null : <Refusal why={model.changeRefusal} />}
        {model.machines.length
          ? <div className="flex flex-col gap-3">{model.machines.map((machine, index) => <MachineCard key={machine.id} machine={machine} index={index} busy={busy} props={props} />)}</div>
          : <p role="status" className="flex items-center gap-2 text-caption text-muted-foreground"><StatusDot color="dim" />No machine. Attach one so setup and commands can run.</p>}
        {props.machinesFooter}
        {model.conflicts.length ? <div role="alert" aria-label="Sync conflicts" className="flex flex-col gap-1 text-caption">
          <p className="font-medium text-destructive">Conflicts · choose which version to keep. The other is backed up first.</p>
          <ul className="flex flex-col">{model.conflicts.map(path => <li key={path} className="flex min-h-10 flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 break-all font-mono">{path}</code>
            <Button variant="ghost" size="compact" disabled={busy || model.changeRefusal !== null} onClick={() => props.onResolveConflict(path, 'cloud')}>Keep cloud</Button>
            <Button variant="ghost" size="compact" disabled={busy || model.changeRefusal !== null} onClick={() => props.onResolveConflict(path, 'machine')}>Keep machine</Button>
          </li>)}</ul>
        </div> : null}
      </Section>

      <Section label="Setup" title={setupMachine ? `Setup · ${setupMachine.name}` : 'Setup'} action={model.machines.length > 1 ? <select aria-label="Setup machine" className="min-h-10 rounded-md bg-surface-3 px-3 text-caption" value={model.setupMachineId ?? ''} disabled={busy} onChange={event => props.onSelectSetupMachine(event.target.value)}>
        <option value="">Choose a machine</option>
        {model.machines.map(machine => <option key={machine.id} value={machine.id}>{machine.name}</option>)}
      </select> : null}>
        {!model.setupMachineId ? <p className="text-caption text-muted-foreground">{model.machines.length ? 'Choose a machine to see its results and run setup there.' : 'Attach a machine to run setup. Approvals and logs stay available.'}</p> : null}
        {model.driveRefusal === null ? null : <Refusal why={model.driveRefusal} />}
        <div className="flex flex-col gap-3">
          {model.steps.map(step => <StepBlock key={step.phase} step={step} machineId={model.setupMachineId} busy={busy} refused={model.driveRefusal !== null} onRetire={() => setRetiring(true)} {...scriptActions} />)}
          <div aria-label="Setup step Agent setup" className="flex min-h-10 flex-wrap items-center justify-between gap-2">
            <span className="flex flex-col"><span className="text-caption font-medium">Agent setup</span><span className="text-caption text-muted-foreground">Agents, skills and rules this repository defines.</span></span>
            {props.onOpenAgentSetup ? <Button variant="ghost" size="compact" onClick={props.onOpenAgentSetup}>Open Agent setup</Button> : null}
          </div>
          {props.onOpenBrowser ? <div aria-label="Setup step Browser" className="flex min-h-10 flex-wrap items-center justify-between gap-2">
            <span className="flex flex-col"><span className="text-caption font-medium">Browser</span><span className="text-caption tabular-nums text-muted-foreground">{!props.browser ? 'Your Chromes and the cloud browser, with their tabs.' : props.browser.open ? `${props.browser.open} ${props.browser.open === 1 ? 'browser' : 'browsers'}${props.browser.running ? `, ${props.browser.running} running` : ''}` : 'No open tabs'}</span></span>
            <Button variant="ghost" size="compact" onClick={props.onOpenBrowser}>Open Browser</Button>
          </div> : null}
          {model.browserSites.length ? <div aria-label="Setup step Browser access" className="flex flex-col">
            <span className="flex min-h-10 items-center text-caption font-medium">Browser access</span>
            <ul className="flex flex-col">{model.browserSites.map(site => <li key={site.pattern} aria-label={`Site ${site.pattern}`} className="flex min-h-10 flex-wrap items-center gap-2 text-caption">
              <StatusDot color={site.state === 'approved' ? 'green' : site.state === 'needs-approval' ? 'orange' : 'dim'} /><code className="min-w-0 flex-1 break-all font-mono">{site.pattern}</code>
              {site.state === 'approved' ? <>
                <select aria-label={`Level for ${site.pattern}`} className="min-h-10 rounded-md bg-surface-3 px-3 text-caption" value={site.level} disabled={busy} onChange={event => props.onBrowserLevel(site.hash, BrowserSiteLevelSchema.parse(event.target.value))}>
                  {BROWSER_SITE_LEVELS.map(level => <option key={level} value={level}>{BROWSER_SITE_LEVEL_LABEL[level]}</option>)}
                </select>
                <Button variant="ghost" size="compact" disabled={busy} onClick={() => props.onRevoke(site.hash)}>Revoke</Button>
              </> : site.state === 'needs-approval'
                ? <><Badge size="compact" color="amber">Needs approval</Badge><Button variant="secondary" size="compact" disabled={busy} onClick={() => props.onApprove(site.hash)}>Review & approve</Button></>
                : <span className="text-muted-foreground">In your working copy, not committed — commit to approve</span>}
            </li>)}</ul>
          </div> : null}
          {model.signedCallers.length ? <div aria-label="Setup step Signed callers" className="flex flex-col">
            <span className="flex min-h-10 items-center text-caption font-medium">Signed callers</span>
            <ul className="flex flex-col">{model.signedCallers.map(entry => <li key={entry.id} className="flex min-h-10 flex-wrap items-center gap-2 text-caption">
              <StatusDot color={entry.approved ? 'green' : 'orange'} /><span className="min-w-0 flex-1">Routes open to registered credentials in <code className="font-mono">{entry.source}</code></span>
              {entry.approved ? <><Button variant="ghost" size="compact" disabled={busy} onClick={() => props.onOpenScript(entry.id)}>View</Button><Button variant="ghost" size="compact" disabled={busy} onClick={() => props.onRevoke(entry.id)}>Revoke</Button></> : <><Badge size="compact" color="amber">Needs approval</Badge><Button variant="secondary" size="compact" disabled={busy} onClick={() => props.onApprove(entry.id)}>Review & approve</Button></>}
            </li>)}</ul>
          </div> : null}
          {props.serviceTokens}
        </div>
      </Section>

      <Section label="Values" title="Values" action={<Button variant="ghost" size="compact" leadingIcon={KeyIcon} onClick={props.onOpenSecrets}>Open Secrets & values</Button>}>
        {model.secrets.length || model.values.length ? <CardGroup border="outlined" separated proximityHover={false}>
          {model.secrets.map((secret, index) => <Card size="compact" index={index} key={`secret:${secret.name}`} aria-label={`Secret ${secret.name}`}>
            <CardHeader className="py-2.5"><CardTitle><span className="flex items-center gap-2"><KeyIcon size={16} strokeWidth={1.5} className="text-muted-foreground" /><code className="min-w-0 truncate font-mono text-body">{secret.name}</code><Badge className="ml-auto" size="compact" color={secret.granted ? 'green' : 'red'}>{!secret.granted ? 'missing' : secret.source === 'personal' ? 'your value' : `${secret.source} secret`}</Badge></span></CardTitle></CardHeader>
          </Card>)}
          {model.values.map((value, index) => <Card size="compact" index={model.secrets.length + index} key={`value:${value.name}`} aria-label={`Value ${value.name}`}>
            <CardHeader className="py-2.5"><CardTitle><span className="flex items-center gap-2"><code className="min-w-0 truncate font-mono text-body">{value.name}</code><Badge className="ml-auto" size="compact" color={value.source === 'default' ? 'gray' : 'blue'}>{value.source}</Badge><Button variant="ghost" size="compact" disabled={busy} onClick={() => setEditing(value)}>Edit</Button></span></CardTitle></CardHeader>
          </Card>)}
        </CardGroup> : <p className="text-caption text-muted-foreground">This profile declares no secrets or values.</p>}
      </Section>

      {props.clearedShells}

      {model.asked.length ? <Section label="Asked of you" title="Asked of you" action={<Button variant="ghost" size="compact" leadingIcon={KeyIcon} onClick={props.onOpenMySecrets}>Open your secrets</Button>}>
        <p className="text-caption text-muted-foreground">{model.project} asks each holder for their own value of these. Yours is used instead of the project’s or the team’s secret of the same name, only while you hold the workspace and only for your own runs.</p>
        <CardGroup border="outlined" separated proximityHover={false}>
          {model.asked.map((entry, index) => <Card size="compact" index={index} key={`asked:${entry.name}`} aria-label={`Asked ${entry.name}`}>
            <CardHeader className="py-2.5"><CardTitle><span className="flex items-center gap-2"><KeyIcon size={16} strokeWidth={1.5} className="text-muted-foreground" /><code className="min-w-0 truncate font-mono text-body">{entry.name}</code><Badge className="ml-auto" size="compact" color={entry.filled ? 'green' : 'amber'}>{entry.filled ? 'set by you' : 'not set'}</Badge></span></CardTitle>
              <CardDescription>{entry.description}</CardDescription></CardHeader>
          </Card>)}
        </CardGroup>
      </Section> : null}

      {editing ? <EditValueDialog value={editing} onClose={() => setEditing(null)} onSave={value => props.onEditValue(editing.name, value)} /> : null}
      <Dialog open={retiring} onOpenChange={setRetiring}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>Retire this workspace’s cloud resources?</DialogTitle><DialogDescription>Runs the approved cloud/destroy scripts to delete the resources recorded for this workspace. Check the bindings and script content first; deletion may be irreversible.</DialogDescription></DialogHeader>
          <DialogFooter><Button variant="secondary" onClick={() => setRetiring(false)}>Cancel</Button><Button variant="primary" disabled={busy || !model.setupMachineId || model.driveRefusal !== null} onClick={() => { if (model.setupMachineId) props.onRunPhase(model.setupMachineId, 'cloud/destroy', { retire: true }); setRetiring(false); }}>Retire resources</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  </ScrollArea>;
}
