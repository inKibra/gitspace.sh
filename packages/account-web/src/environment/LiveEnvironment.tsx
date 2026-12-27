import { useState } from 'react';
import { useResultQuery } from 'result-rpc/react';
import { filesLeftOnMachines, filesLeftText, LIFECYCLE_APPROVAL_CHOICES, RuntimeIdentitySchema, RuntimeMachineIdSchema, type RuntimeLifecycleApprovalAnswer, type RuntimeSyncRequestInput, type RuntimeSyncRequestResult } from '@gitspace/protocol-runtime';
import { BROWSER_SITE_LEVELS, BrowserSiteLevelSchema, EnvironmentBundleSchema, PROFILE_EXECUTION_PREFIX, executionHash, isLifecycleRunActive, latestExecutionRun, lifecycleExecutionOutcome, lifecyclePhaseRetired, parseServiceIngressContent, projectEnvironmentState, type BrowserSiteLevel, type LifecycleRunPhase } from '@gitspace/protocol-environment';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@gitspace/ui';
import { rpcClient } from '../rpc-client.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { navigateProductUrl, settingsOfProjectUrl } from '../routes.js';
import { useAccountMachines, useEnvironmentSynchronization, useViewer } from '../SynchronizationProvider.js';
import { useToasts } from '../toasts.js';
import { useRetainedQueryValue, useRetainedRead } from '../useRetainedRead.js';
import { useWorkspaceRunMachine } from '../useWorkspaceRunMachine.js';
import { workspaceMachines, workspaceStatus } from '../workspace-status.js';
import { runtimeLfsHeldBack, useLfsTransition } from '../LfsTransition.js';
import { useMachineRefusals } from '../machine-refusals.js';
import type { RuntimeInspectorContext } from '../RuntimeWorkspace.js';
import { EnvironmentView } from './EnvironmentView.js';
import { LifecycleLogDialog } from './LifecycleLogDialog.js';
import { BROWSER_SITE_LEVEL_LABEL, OPTIONAL_STEPS, SETUP_STEPS, STEP_LABEL } from './lifecycle.js';
import { ServiceTokens } from './ServiceTokens.js';
import type { EnvironmentMachine, EnvironmentScript, EnvironmentViewModel, EnvironmentViewProps, ScriptRun } from './types.js';
import { PayerLine } from '../PayerLine.js';
import { ClearedShells } from './ClearedShells.js';

const CONFIGURE_ENVIRONMENT_PROMPT = 'Use the workspace-lifecycle skill to help me configure this repository. Inspect the repository and our shared environment ledger, then discuss the local preparation and cloud resources this project needs. Propose the lifecycle phases and profiles. Do not edit files or run lifecycle scripts until I review the plan; approval to edit is not approval to execute.';
const PLATFORM: Record<string, string> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

/** The live Environment tab: the gitspace.status document for machines and sync, lifecycle run records for setup, and the
 * workspace's secrets and values. */
export function LiveEnvironment({ projectId, projectName, workspaceName, spaceId, workspace, onAskAgent, onOpenAgent, onOpenAgentSetup, browser, onOpenBrowser, runtimeContext }: {
  projectId: string; projectName: string; workspaceName: string; spaceId: string; workspace: boolean;
  onAskAgent?: (text: string) => Promise<void>; onOpenAgent(): void; onOpenAgentSetup?(): void; runtimeContext?: Pick<RuntimeInspectorContext, 'snapshot' | 'onOpenTerminal' | 'controls' | 'providers'>;
} & Pick<EnvironmentViewProps, 'browser' | 'onOpenBrowser'>) {
  const identity = RuntimeIdentitySchema.parse({ projectId, workspaceId: spaceId });
  const query = useResultQuery(rpcClient.environment.get, { spaceId });
  const viewer = useViewer();
  const machinesQuery = useAccountMachines();
  const refusals = useMachineRefusals()(spaceId);
  // Keyed by the request: generation or machine changes do not change what environment.get returns.
  const retained = useRetainedRead(query, spaceId);
  const synchronized = useEnvironmentSynchronization(spaceId);
  const read = { ...retained, value: retained.value && synchronized.value ? { ...retained.value, ...projectEnvironmentState(synchronized.value, retained.value.browserOriginsRevision, retained.value.lifecycleRetired) } : retained.value };
  const directory = useRetainedQueryValue(machinesQuery, 'machines');
  const runtime = useResultQuery(rpcClient.runtime.snapshot, identity, { enabled: !runtimeContext });
  const savedRuntime = useRetainedQueryValue(runtime, spaceId);
  const snapshot = runtimeContext?.snapshot ?? savedRuntime;
  const runMachine = useWorkspaceRunMachine(snapshot);
  const machineId = runMachine.machine?.id;
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [readingEvidence, setReadingEvidence] = useState(false);
  /** `level` is the level a browser site is approved at, chosen in the dialog; scripts have none. */
  const [evidence, setEvidence] = useState<{ title: string; output: string; approvalHash?: string; level?: BrowserSiteLevel } | null>(null);
  const [logSelection, setLogSelection] = useState<{ runId: string; script: { id: string; label: string } } | null>(null);
  const [unsent, setUnsent] = useState<{ machine: string; result: Extract<RuntimeSyncRequestResult, { method: 'diff' }> } | null>(null);
  const lfsTransition = useLfsTransition();
  const refreshError = read.value && read.error ? rpcErrorMessage(read.error, 'environment.get') : null;
  const directoryError = read.value && machinesQuery.state === 'failure' ? rpcErrorMessage(machinesQuery.error, 'Load machine directory') : null;
  const runtimeError = read.value && !runtimeContext && runtime.state === 'failure' ? rpcErrorMessage(runtime.error, 'Load workspace machines') : null;
  useToasts([
    refreshError === null ? null : { key: `environment-read:${refreshError}`, tone: 'error', persistent: true, message: `Environment refresh failed; showing the last accepted state. ${refreshError}`, action: { label: 'Retry environment', onClick: () => void query.refetch() } },
    directoryError === null ? null : { key: `environment-machine-directory:${directoryError}`, tone: 'error', persistent: true, message: directoryError },
    runtimeError === null ? null : { key: `environment-workspace-machines:${runtimeError}`, tone: 'error', persistent: true, message: runtimeError, action: { label: 'Retry machines', onClick: () => void runtime.refetch() } },
    actionError === null ? null : { key: `environment-action:${actionError}`, tone: 'error', message: <span className="whitespace-pre-wrap">{actionError}</span>, onDismiss: () => setActionError(null) },
    notice === null ? null : { key: `environment-notice:${notice}`, tone: 'info', message: notice, onDismiss: () => setNotice(null) },
  ]);
  if (!read.value) return read.error ? <div className="flex flex-col gap-2 p-4"><p role="alert" className="text-caption text-destructive">{rpcErrorMessage(read.error, 'environment.get')}</p><Button variant="ghost" size="compact" onClick={() => void query.refetch()}>Retry environment</Button></div> : <p className="p-4 text-caption text-muted-foreground" role="status">Loading environment…</p>;
  const remote = read.value;
  const bundle = EnvironmentBundleSchema.parse(JSON.parse(remote.bundleJson));
  const committedSites = remote.browserSites.flatMap(site => site.state === 'uncommitted' ? [] : [site]);
  const attached = workspaceMachines(snapshot);
  const mutate = (operation: () => Promise<unknown>): void => {
    if (busy) return;
    setActionError(null); setNotice(null); setBusy(true);
    void operation().then(() => query.refetch()).catch((error: unknown) => setActionError(rpcErrorMessage(error, 'Update environment'))).finally(() => setBusy(false));
  };
  const sync = async (args: RuntimeSyncRequestInput['args']): Promise<RuntimeSyncRequestResult> => {
    const result = await rpcClient.runtime.sync({ ...identity, requestId: crypto.randomUUID(), args });
    if (result.status === 'error') throw result.error;
    return result.value;
  };
  const openExecution = (targetId: string, approve: boolean): void => {
    if (readingEvidence) return;
    setReadingEvidence(true); setActionError(null);
    void (async () => {
      const site = committedSites.find(entry => entry.hash === targetId);
      if (site) {
        setEvidence({ title: `Browser origin: ${site.pattern}`, output: `Allow logged-in Chrome access to ${site.pattern}.\nOnly tabs in this workspace's browser group are accessible.\nRead: agents may open, observe and screenshot this site, never click, type or run scripts on it.\nInteract: agents also click and type, one step at a time; scripts are refused (for a bank or a production admin).\nFull: agents may also run Playwright scripts on this site.`, ...(approve ? { approvalHash: site.hash, level: 'full' } : {}) });
        return;
      }
      const execution = remote.executions.find(item => item.id === targetId);
      if (!execution) throw new Error('This script is no longer present. Refresh the environment.');
      if (await executionHash({ kind: execution.kind, command: execution.content }) !== execution.hash) throw new Error('Script content changed. Refresh and review the new content before approval.');
      setEvidence({ title: execution.label, output: execution.content, ...(approve ? { approvalHash: execution.hash } : {}) });
    })().catch((error: unknown) => setActionError(rpcErrorMessage(error, 'Read environment evidence'))).finally(() => setReadingEvidence(false));
  };
  /** Approval is keyed by content hash: approved for the project, it covers every workspace with the same content. */
  const approveEvidence = (scope: Exclude<RuntimeLifecycleApprovalAnswer, 'not-now'>): void => {
    const executionHash = evidence?.approvalHash;
    if (!executionHash) return;
    const level = evidence.level;
    mutate(async () => {
      const result = await rpcClient.environment.approve({ spaceId, scope, executionHash, ...(level ? { level } : {}) });
      if (result.status === 'error') throw result.error;
      setEvidence(null);
    });
  };
  const lastRun = (hash: string, executionId: string): ScriptRun => {
    const run = latestExecutionRun(remote.lifecycle, hash, { profile: remote.selectedProfile, machineId });
    if (!run) return { status: 'never' };
    const step = run.results.find(result => result.id === executionId);
    const status = lifecycleExecutionOutcome(run, executionId);
    if (status !== 'succeeded' && status !== 'failed') return { status, runId: run.id };
    const exit = step?.exitCode ?? run.exitCode;
    const output = step?.output.trim().split('\n').at(-1);
    return { status, runId: run.id, detail: status === 'succeeded' ? step?.startedAt && step.finishedAt ? `${(Math.max(0, Date.parse(step.finishedAt) - Date.parse(step.startedAt)) / 1000).toFixed(1)}s` : 'done' : [exit !== null && exit !== undefined ? `exit ${exit}` : 'failed', output].filter(Boolean).join(' · ') };
  };
  const script = (item: typeof remote.executions[number]): EnvironmentScript => {
    const approval = remote.lifecycle.approvals.find(entry => entry.executionHash === item.hash && entry.scope === item.approval);
    return { id: item.id, label: item.label, interactive: item.interactive ?? false, approval: approval ? { approved: true, by: approval.approvedBy, at: approval.approvedAt } : { approved: false }, profile: item.id.startsWith(PROFILE_EXECUTION_PREFIX), lastRun: lastRun(item.hash, item.id) };
  };
  const machines = attached.map((machine): EnvironmentMachine => {
    const fleet = directory?.find(entry => entry.id === machine.id);
    const platform = machine.attachment.cache?.platform;
    const where = platform ? PLATFORM[platform] ?? platform : null;
    return {
      id: machine.id, name: fleet?.label ?? machine.id,
      status: !machine.status.online ? fleet?.state === 'sleeping' ? 'Paused' : 'Offline' : [where, !machine.ready ? 'starting' : machine.status.sync.outOfStep ? 'out of step' : 'online'].filter(Boolean).join(' · '),
      color: !machine.status.online ? 'dim' : machine.color,
      online: machine.status.online, ready: machine.ready, setup: machine.status.setup, sync: machine.status.sync, kept: machine.status.kept, waiting: machine.status.waiting, home: machine.status.home, onlyHere: machine.status.onlyHere, detachRefusal: refusals.letGo(machine.id), terminalRefusal: refusals.terminal(machine.id),
      runs: remote.lifecycle.runs.filter(run => run.machineId === machine.id).toSorted((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 5)
        .map(run => ({ id: run.id, phase: run.phase, status: run.status, startedAt: run.startedAt, active: isLifecycleRunActive(run), terminalName: isLifecycleRunActive(run) && run.interactive ? run.terminalName : null })),
    };
  });
  const model: EnvironmentViewModel = {
    project: projectName, workspace: workspaceName,
    profile: { selected: remote.selectedProfile, options: Object.keys(bundle.profiles) },
    configured: remote.lifecycle.bundleJson !== null || remote.executions.length > 0,
    notes: remote.effective.notes.join(' '),
    bindings: remote.lifecycle.bindings,
    machines, changeRefusal: refusals.change, driveRefusal: refusals.drive,
    attachable: snapshot ? (directory ?? []).filter(entry => !snapshot.attachments.some(attachment => attachment.state !== 'detached' && attachment.machineId === entry.id)).map(entry => ({ id: entry.id, label: `${entry.label} · ${entry.state}`, refusal: refusals.start(entry.id) })) : [],
    setupMachineId: machineId ?? null,
    // A retired workspace shows only the steps its project's machine profiles supply.
    steps: [...SETUP_STEPS, ...OPTIONAL_STEPS.filter(phase => remote.executions.some(item => item.phase === phase))].filter(phase => !lifecyclePhaseRetired(phase, remote.lifecycleRetired))
      .map((phase: LifecycleRunPhase) => ({ phase, label: STEP_LABEL[phase], scripts: remote.executions.filter(item => phase === 'checks' ? item.kind === 'check' : item.kind === 'script' && item.phase === phase).map(script) })),
    browserSites: remote.browserSites,
    signedCallers: remote.executions.filter(item => item.kind === 'ingress').map(item => ({ id: item.id, label: item.label, source: item.command, approved: item.approval !== null })),
    conflicts: workspaceStatus(snapshot).cloud.conflicts,
    secrets: remote.effective.secrets.map(name => ({ name, source: remote.secretMetadata.find(secret => secret.name === name)?.source ?? 'project', granted: remote.configuredSecrets.includes(name) })),
    asked: remote.askedSecrets,
    values: Object.entries(remote.values.effective).map(([name, value]) => ({ name, value, source: name in remote.values.workspace ? 'workspace' : name in remote.values.project ? 'project' : name in remote.values.global ? 'account' : 'default' })),
  };
  /** Services whose approved ingress has a route that admits GitSpace-signed tokens. */
  const tokenServices = [...new Set(remote.executions.filter(item => item.kind === 'ingress' && item.approval !== null)
    .flatMap(item => parseServiceIngressContent(item.content)).filter(group => group.routes.some(route => route.tokens)).map(group => group.service))];
  const selectedLogRun = logSelection && remote.lifecycle.runs.find(run => run.id === logSelection.runId);
  const heldBack = runtimeLfsHeldBack(snapshot);
  const elsewhere = filesLeftOnMachines(snapshot?.attachments ?? []).filter(({ attachment }) => attachment.state === 'detached');
  const commitLfs = async () => { if (onAskAgent) await onAskAgent('Help me review and commit the uncommitted Git LFS changes before continuing.'); else onOpenAgent(); };
  return <div className="flex min-h-0 flex-1 flex-col">
    {read.refreshing ? <p role="status" className="sr-only">Refreshing environment…</p> : null}
    {runtimeContext?.controls?.payer ? <section aria-label="Who pays" className="flex flex-col gap-1 border-b border-border px-4 py-3">
      <span className="text-caption font-medium uppercase tracking-wide text-muted-foreground">Inference · who pays this turn</span>
      <PayerLine payer={runtimeContext.controls.payer} providers={runtimeContext.providers} />
    </section> : null}
    <EnvironmentView
      model={model}
      busy={busy}
      machinesFooter={elsewhere.length ? <div role="status" aria-label="Files on other computers" className="flex flex-col gap-1 break-words text-caption text-warning">{elsewhere.map(({ attachment, left }) => <p key={attachment.attachmentId}>{filesLeftText(left, directory?.find(entry => entry.id === attachment.machineId)?.label ?? attachment.machineId)}</p>)}</div>
        : heldBack.length && !model.machines.some(machine => machine.onlyHere) ? <p role="alert" className="text-caption text-warning">Uncommitted Git LFS changes are held back on their machine. Commit them before detaching.</p> : null}
      serviceTokens={tokenServices.map(service => <ServiceTokens key={service} spaceId={spaceId} service={service} />)}
      clearedShells={<ClearedShells projectId={projectId} workspaceId={spaceId} viewerId={viewer?.principalId ?? null} shells={remote.shells} offers={remote.shellOffers} onChanged={() => void query.refetch()} />}
      onProfileChange={profile => mutate(async () => { const result = await rpcClient.environment.setProfile({ spaceId, profile }); if (result.status === 'error') throw result.error; })}
      onConfigure={onAskAgent ? () => mutate(() => onAskAgent(CONFIGURE_ENVIRONMENT_PROMPT)) : undefined}
      onAttach={id => mutate(async () => { const result = await rpcClient.runtime.attachment.cache.request({ ...identity, machineId: RuntimeMachineIdSchema.parse(id) }); if (result.status === 'error') throw result.error; })}
      onDetach={id => mutate(async () => {
        const machine = attached.find(item => item.id === id);
        if (!machine || !await lfsTransition.confirm(heldBack, commitLfs)) return;
        const result = await rpcClient.runtime.attachment.detach({ ...identity, machineId: machine.status.machineId, attachmentId: machine.status.attachmentId, generation: machine.status.generation });
        if (result.status === 'error') throw result.error;
      })}
      onOpenTerminal={runtimeContext ? id => mutate(async () => {
        const result = await rpcClient.terminals.create({ spaceId, machineId: id });
        if (result.status === 'error') throw result.error;
        runtimeContext.onOpenTerminal(id, result.value.name);
      }) : undefined}
      onOpenRunTerminal={runtimeContext ? (id, name) => runtimeContext.onOpenTerminal(id, name) : undefined}
      onSelectSetupMachine={runMachine.select}
      onRunPhase={(id, phase, options) => mutate(async () => {
        if (phase === 'checks') {
          const result = await rpcClient.environment.runChecks({ spaceId, machineId: id, runId: crypto.randomUUID() });
          if (result.status === 'error') throw result.error;
          return;
        }
        if (phase === 'workspace/dematerialize' && !await lfsTransition.confirm(heldBack, commitLfs)) return;
        if (phase === 'cloud/destroy' && !options?.retire) throw new Error('Retiring cloud resources needs your explicit confirmation.');
        const result = await rpcClient.environment.runPhase({ spaceId, machineId: id, runId: crypto.randomUUID(), phase, rerun: options?.rerun ?? null, interactive: options?.interactive });
        if (result.status === 'error') throw result.error;
        // The prompts are in the run's terminal on that machine; show it so they can be answered.
        if (options?.interactive && result.value.terminalName) runtimeContext?.onOpenTerminal(result.value.machineId, result.value.terminalName);
      })}
      onApprove={targetId => openExecution(targetId, true)}
      onRevoke={targetId => {
        const hash = committedSites.find(site => site.hash === targetId)?.hash ?? remote.executions.find(item => item.id === targetId)?.hash;
        const approval = remote.lifecycle.approvals.find(entry => entry.executionHash === hash && entry.scope === 'project')
          ?? remote.lifecycle.approvals.find(entry => entry.executionHash === hash && entry.scope === 'workspace');
        if (approval) mutate(async () => { const result = await rpcClient.environment.revokeApproval({ spaceId, scope: approval.scope, executionHash: approval.executionHash }); if (result.status === 'error') throw result.error; });
      }}
      onBrowserLevel={(hash, level) => mutate(async () => {
        // Every approval of the site takes the level: an origin is at the most restrictive level any approval says.
        for (const approval of remote.lifecycle.approvals.filter(entry => entry.executionHash === hash)) {
          const result = await rpcClient.environment.approve({ spaceId, scope: approval.scope, executionHash: hash, level });
          if (result.status === 'error') throw result.error;
        }
      })}
      onOpenScript={scriptId => openExecution(scriptId, false)}
      onOpenLog={(runId, target) => {
        const run = remote.lifecycle.runs.find(item => item.id === runId);
        if (!run) { setActionError('The machine reported this setup run, but its log has not arrived. Refresh the environment and try again.'); return; }
        const step = run.results.find(result => result.id === target.id) ?? run.results[0];
        setLogSelection({ runId, script: step && step.id !== target.id ? { id: step.id, label: step.id } : target });
      }}
      onCancelRun={runId => mutate(async () => { const result = await rpcClient.environment.cancelRun({ spaceId, runId }); if (result.status === 'error') throw result.error; })}
      onSyncNow={id => mutate(async () => {
        const result = await sync({ method: 'now', on: RuntimeMachineIdSchema.parse(id) });
        if (result.method === 'now') setNotice(`Synced ${directory?.find(entry => entry.id === id)?.label ?? id}${result.conflicts.length ? `; ${result.conflicts.length} ${result.conflicts.length === 1 ? 'conflict needs' : 'conflicts need'} a choice` : ''}.`);
      })}
      onShowUnsent={id => mutate(async () => {
        const result = await sync({ method: 'diff', on: RuntimeMachineIdSchema.parse(id) });
        if (result.method === 'diff') setUnsent({ machine: directory?.find(entry => entry.id === id)?.label ?? id, result });
      })}
      onResolveConflict={(path, keep) => mutate(async () => {
        const result = await sync({ method: 'resolve', path, keep });
        if (result.method === 'resolve') setNotice(`Kept the ${keep} version of ${path}; the other is backed up at ${result.backup}.`);
      })}
      onOpenSecrets={() => navigateProductUrl(settingsOfProjectUrl('secrets', projectId))}
      onOpenMySecrets={() => navigateProductUrl(settingsOfProjectUrl('my-secrets', projectId))}
      onEditValue={(name, value) => mutate(async () => { const result = await rpcClient.environment.putValue({ spaceId, scope: workspace ? 'workspace' : 'project', name, value }); if (result.status === 'error') throw result.error; })}
      onOpenAgentSetup={onOpenAgentSetup}
      browser={browser}
      onOpenBrowser={onOpenBrowser}
    />
    {lfsTransition.dialog}
    {selectedLogRun && logSelection ? <LifecycleLogDialog key={`${spaceId}:${selectedLogRun.id}:${logSelection.script.id}`} run={selectedLogRun} script={logSelection.script} revision={remote.lifecycle.revision} loadPage={async (runId, offset, signal) => { const result = await rpcClient.environment.runLog({ spaceId, runId, offset }, { signal }); if (result.status === 'error') throw result.error; return result.value; }} onClose={() => setLogSelection(null)} /> : null}
    <Dialog open={unsent !== null} onOpenChange={open => { if (!open) setUnsent(null); }}>
      <DialogContent size="sm">
        <DialogHeader><DialogTitle>Unsent changes on {unsent?.machine}</DialogTitle><DialogDescription>Changes on the machine the cloud does not have yet, and cloud changes the machine has not applied.</DialogDescription></DialogHeader>
        <section aria-label="Unsent changes" className="flex flex-col gap-1 text-caption">
          <h4 className="font-medium">On the machine · {unsent?.result.unsent.length ?? 0}{unsent?.result.unsentTruncated ? '+' : ''}</h4>
          {unsent?.result.unsent.length ? <ul className="max-h-48 overflow-auto font-mono">{unsent.result.unsent.map(change => <li key={change.path} className="break-all">{change.status} {change.path}</li>)}</ul> : <p className="text-muted-foreground">Nothing unsent.</p>}
          <h4 className="font-medium">In the cloud, not on the machine · {unsent?.result.notOnMachine.length ?? 0}{unsent?.result.notOnMachineTruncated ? '+' : ''}</h4>
          {unsent?.result.notOnMachine.length ? <ul className="max-h-48 overflow-auto font-mono">{unsent.result.notOnMachine.map(change => <li key={change.path} className="break-all">{change.status} {change.path}</li>)}</ul> : <p className="text-muted-foreground">Up to date.</p>}
        </section>
        <DialogFooter><Button variant="secondary" onClick={() => setUnsent(null)}>Close</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={evidence !== null} onOpenChange={open => { if (!open) setEvidence(null); }}>
      <DialogContent size="lg"><DialogHeader><DialogTitle>{evidence?.approvalHash ? `Review ${evidence.title}` : evidence?.title}</DialogTitle><DialogDescription>{evidence?.approvalHash ? `Approves only this exact content. Changed content needs a new approval. Approving does not run anything.${workspace ? ' Approved for the project, it covers every workspace with the same content.' : ''}` : 'Script content as the machine runs it.'}</DialogDescription></DialogHeader>
        {evidence?.approvalHash ? <code className="break-all font-mono text-caption text-muted-foreground">{evidence.approvalHash}</code> : null}
        <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-words font-mono text-caption">{evidence?.output || 'No content.'}</pre>
        {evidence?.approvalHash && evidence.level ? <select aria-label="Site level" className="min-h-10 rounded-md bg-surface-3 px-3 text-caption" value={evidence.level} disabled={busy} onChange={event => setEvidence({ ...evidence, level: BrowserSiteLevelSchema.parse(event.target.value) })}>
          {BROWSER_SITE_LEVELS.map(level => <option key={level} value={level}>{BROWSER_SITE_LEVEL_LABEL[level]}</option>)}
        </select> : null}
        {actionError ? <p role="alert" className="text-caption text-destructive">{actionError}</p> : null}
        <DialogFooter><Button variant="secondary" onClick={() => setEvidence(null)}>Close</Button>{evidence?.approvalHash ? <>
          {workspace ? <Button variant="secondary" disabled={busy} onClick={() => approveEvidence('workspace')}>{LIFECYCLE_APPROVAL_CHOICES.workspace}</Button> : null}
          <Button variant="primary" disabled={busy} onClick={() => approveEvidence('project')}>{LIFECYCLE_APPROVAL_CHOICES.project}</Button>
        </> : null}</DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
