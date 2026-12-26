// The approved-script libraries (TEAMS-DESIGN §14, approvals map §4a, §4g): Team › Approved scripts (the team's, the
// project ones the viewer can see behind a filter, and everyone else's personal ones), You › Approved scripts (the viewer's own),
// a bot's approved scripts under "Settings for", and a project's list in its Environment. `scripts.list` answers only
// what the viewer may see; each page picks its part. Each row opens the script: its versions with who approved each and
// for which scope, its usage, Edit (a new pending version, or the pending one replaced), Revoke (typed name and
// passkey), Promote (the approved version for a wider scope) and the approval page of a pending version.
import { Button } from '@gitspace/ui';
import { Building07, Code02, Fingerprint01, FolderClosed } from '@untitledui/icons';
import { Fragment, useEffect, useState } from 'react';
import { SCRIPT_USAGE_MAX, undeclaredVariables, widerScope, type ApprovedScriptView, type ScriptReview, type ScriptScopeKind, type ScriptUsage, type ScriptVersionView } from '@gitspace/protocol/approved-scripts';
import { PROJECT_HOME_SCRIPT, type ProjectHomeResult } from '@gitspace/protocol/project-home';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { procedureStepUp, whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { formatBytes } from '../inspector/artifact-upload.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { scriptApprovalUrl } from '../routes.js';
import { liveScriptActions, type ScriptCardActions } from '../scripts/ScriptApprovalCard.js';
import { useViewer } from '../SynchronizationProvider.js';
import { personName, useConfirmedChange } from './team-flows.js';
import { Act, ChipPicker, ChoiceCards, FlowDialog, FlowError, FlowSuccess, Hint, Note, Pill, Row, Rows, Section, Summary, refusalOf, type Choice } from './team-kit.js';

/** Revoke version `n`, or the whole script; `projectId` for a project script. */
interface RevokeInput { scriptId: string; scope: ScriptScopeKind; projectId?: string; n?: number }
/** A new body for the script's newest version. */
interface EditInput { scriptId: string; scope: ScriptScopeKind; projectId?: string; body: string }

/** The calls the library makes. Each answers with the refusal's own words, or the value. */
export interface ScriptLibraryActions {
  list(): Promise<readonly ApprovedScriptView[] | string>;
  people(): Promise<readonly PersonView[] | string>;
  /** `proof`: the `script.revoke` step-up naming the script and the version (or `all`). */
  revoke(input: RevokeInput, proof: string | null): Promise<ApprovedScriptView | string>;
  edit(input: EditInput): Promise<ApprovedScriptView | string>;
  /** A version as the approval card reads it, and its approval: Promote approves the approved version for a wider scope. */
  review: ScriptCardActions['review'];
  approve: ScriptCardActions['approve'];
  /** The script's last `SCRIPT_USAGE_MAX` runs in projects the viewer sees, newest first. */
  usage(scriptId: string): Promise<readonly ScriptUsage[] | string>;
}

const valueOr = <T,>(result: { status: 'ok'; value: T } | { status: 'error'; error: unknown }, operation: string): T | string =>
  result.status === 'ok' ? result.value : refusalOf(result.error, operation);

export const liveLibraryActions: ScriptLibraryActions = {
  list: async () => valueOr(await rpcClient.scripts.list({}), 'Read the approved scripts'),
  people: async () => valueOr(await rpcClient.people.list({}), 'Read people'),
  revoke: async (input, proof) => valueOr(await (proof ? stepUpRpcClient(proof) : rpcClient).scripts.revoke(input), 'Revoke the script'),
  edit: async (input) => valueOr(await rpcClient.scripts.edit(input), 'Edit the script'),
  review: liveScriptActions.review,
  approve: liveScriptActions.approve,
  usage: async (scriptId) => {
    const found = await rpcClient.scripts.get({ scriptId });
    return found.status === 'ok' ? found.value.runs : refusalOf(found.error, 'Read the script’s usage');
  },
};

/** Names a page shows: people by principal id, projects by id. */
interface Names { person(principalId: string): string; project(projectId: string): string }
/** The viewer, the account's people and the names a page shows. */
interface LibraryContext { viewer: { principalId: string; accountRole: AccountRole }; people: readonly PersonView[]; names: Names; actions: ScriptLibraryActions }

/** The scripts the viewer may see and the account's people; `replace` puts in a script as a call answered it. */
function useLibrary(actions: ScriptLibraryActions) {
  const [scripts, setScripts] = useState<readonly ApprovedScriptView[] | null>(null);
  const [people, setPeople] = useState<readonly PersonView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = async (): Promise<void> => {
    const [listed, found] = await Promise.all([actions.list(), actions.people()]);
    if (typeof listed === 'string') { setError(listed); return; }
    setScripts(listed);
    setPeople(typeof found === 'string' ? [] : found);
    setError(null);
  };
  useEffect(() => { void load(); }, [actions]);
  const replace = (script: ApprovedScriptView): void => setScripts((current) => current === null ? current
    : current.some((entry) => entry.id === script.id) ? current.map((entry) => entry.id === script.id ? script : entry) : [script, ...current]);
  return { scripts, people, error, reload: load, replace };
}

function namesFor(people: readonly PersonView[], projects: ReadonlyArray<{ id: string; name: string }>): Names {
  return {
    person: (principalId) => { const found = people.find((person) => person.principalId === principalId); return found ? personName(found) : principalId; },
    project: (projectId) => projects.find((project) => project.id === projectId)?.name ?? projectId,
  };
}

const HOW = 'An agent submits a script with its content, the secrets it needs by name, typed inputs, what it may ask people while it runs, the network destinations it declares (declared, not enforced) and the machine profile it needs; an approval covers the content and all it declares. An edit is a new version that needs approval, and the approved one stays in use until then; editing while a version waits replaces it. Approving a new version offers to revoke the old one.';

/** The newest approved version, in use; null when none is. */
function inUse(script: ApprovedScriptView): ScriptVersionView | null {
  return script.versions.find((version) => version.state === 'approved') ?? null;
}
function waiting(script: ApprovedScriptView): ScriptVersionView | null {
  return script.versions.find((version) => version.state === 'pending') ?? null;
}
function scopeLabel(script: ApprovedScriptView, names: Names): string {
  return script.scope === 'team' ? 'Team' : script.scope === 'project' ? names.project(script.scopeId) : `For ${names.person(script.scopeId)}`;
}
function scopePhrase(script: ApprovedScriptView, names: Names): string {
  return script.scope === 'team' ? 'for the team' : script.scope === 'project' ? `for ${names.project(script.scopeId)}` : `for ${names.person(script.scopeId)} only`;
}
const shortHash = (hash: string): string => `#${hash.replace('sha256:', '').slice(0, 8)}`;
const day = (iso: string): string => new Date(iso).toLocaleDateString();
const STATE_LABEL: Readonly<Record<ScriptVersionView['state'], string>> = { pending: 'Waiting for approval', approved: 'Approved', declined: 'Declined', changes: 'Changes asked', revoked: 'Revoked' };
const STATE_TONE: Readonly<Record<ScriptVersionView['state'], 'gray' | 'blue' | 'amber'>> = { pending: 'amber', approved: 'blue', declined: 'gray', changes: 'gray', revoked: 'gray' };

/** Why the viewer may not revoke or edit `script`, as far as the page knows: a personal one is its owner's or its bot
 * owner's sponsor's, a team one is Owners' and Admins'. A project one is its Leads', Owners' and Admins'; the page
 * doesn't know the viewer's project role, so the cloud decides. */
function keeperRefusal(script: ApprovedScriptView, context: LibraryContext): string | null {
  const { viewer, people, names } = context;
  if (script.scope === 'personal') {
    const sponsor = people.find((person) => person.principalId === script.scopeId)?.bot?.sponsor?.principalId ?? null;
    return script.scopeId === viewer.principalId || sponsor === viewer.principalId ? null : `Only ${names.person(script.scopeId)} revokes or edits their own script`;
  }
  if (script.scope === 'team') return whyAccount(viewer.accountRole, 'account.credentials') === null ? null : 'Only Owners and Admins revoke or edit team scripts';
  return null;
}

/** The library rows of `scripts`: scope, the version in use and who approved it, a waiting version, revoked. */
export function ScriptRows({ scripts, label, context, onChanged }: { scripts: readonly ApprovedScriptView[]; label: string; context: LibraryContext; onChanged(script: ApprovedScriptView): void }) {
  const [open, setOpen] = useState<string | null>(null);
  const { names } = context;
  const opened = scripts.find((script) => script.id === open);
  return <>
    <Rows label={label}>{scripts.map((script, index) => {
      const current = inUse(script);
      const pending = waiting(script);
      return <Row key={script.id} index={index}
        title={<span data-script-row={script.id} className="inline-flex flex-wrap items-center gap-2"><Code02 width={14} height={14} strokeWidth={1.75} className="text-muted-foreground" /><span className="font-mono">{script.name}</span>
          <Pill tone={script.scope === 'team' ? 'gray' : script.scope === 'project' ? 'blue' : 'violet'}>{scopeLabel(script, names)}</Pill>
          {script.revokedAt !== null ? <Pill tone="amber">Revoked</Pill> : pending ? <Pill tone="amber">v{pending.n} waiting for approval</Pill> : null}
          {script.revokedAt === null && !current && !pending ? <Pill>Not approved</Pill> : null}</span>}
        description={<>{script.description}<br />{script.revokedAt !== null ? `Revoked by ${names.person(script.revokedBy ?? '')} ${day(script.revokedAt)}` : current ? `v${current.n} ${shortHash(current.contentHash)} · approved by ${names.person(current.decidedBy ?? '')}${current.decidedAt ? ` ${day(current.decidedAt)}` : ''}` : 'No approved version'}</>}>
        <Button variant="secondary" size="compact" onClick={() => setOpen(script.id)}>Open</Button>
      </Row>;
    })}</Rows>
    {opened ? <ScriptDetailDialog script={opened} context={context} onChanged={onChanged} onClose={() => setOpen(null)} /> : null}
  </>;
}

/** A script's detail: scope, versions with who approved each, usage, Edit, Revoke, Promote and Review. */
export function ScriptDetailDialog({ script, context, onChanged, onClose }: { script: ApprovedScriptView; context: LibraryContext; onChanged(script: ApprovedScriptView): void; onClose(): void }) {
  const [flow, setFlow] = useState<'revoke' | 'edit' | 'promote' | null>(null);
  const { names } = context;
  const current = inUse(script);
  const pending = waiting(script);
  const revoked = script.revokedAt !== null;
  const keeper = keeperRefusal(script, context);
  const editRefusal = revoked ? `${script.name} is revoked; an agent submits it again` : keeper;
  const revokeRefusal = revoked ? `${script.name} is already revoked` : keeper ?? (current || pending ? null : 'Nothing approved or waiting to revoke');
  const promoteRefusal = revoked ? `${script.name} is revoked` : current === null ? 'Only an approved version is promoted' : null;
  // Owners and Admins promote to the team. Anyone else promotes only a personal script, to its project, where the
  // cloud's review of the version says their project role may; until it answers, Promote isn't shown.
  const staff = whyAccount(context.viewer.accountRole, 'account.credentials') === null;
  const [leads, setLeads] = useState(false);
  useEffect(() => {
    if (staff || script.scope !== 'personal' || current === null) return;
    let live = true;
    void context.actions.review(script.id, current.n).then((found) => {
      if (live) setLeads(typeof found !== 'string' && found.scopes.some((entry) => entry.scope === 'project' && (entry.refusal === null || entry.secretBlock)));
    });
    return () => { live = false; };
  }, [script.id, script.scope, current?.n, staff]);
  if (flow === 'revoke') return <RevokeDialog script={script} context={context} onChanged={onChanged} onClose={() => setFlow(null)} />;
  if (flow === 'edit') return <EditScriptDialog script={script} context={context} onChanged={onChanged} onClose={() => setFlow(null)} />;
  if (flow === 'promote' && current) return <PromoteDialog script={script} version={current} context={context} onChanged={onChanged} onClose={() => setFlow(null)} />;
  return <FlowDialog id="script-detail" wide title={<span className="font-mono">{script.name}</span>} description={script.description} onClose={onClose}
    footer={<>
      <Button variant="ghost" onClick={onClose}>Close</Button>
      {/* Who keeps the script decides Edit and Revoke: everyone else doesn't see them. */}
      {keeper ? null : <>
        <Act reason={editRefusal} variant="secondary" onClick={() => setFlow('edit')}>Edit</Act>
        <Act reason={revokeRefusal} variant="secondary" onClick={() => setFlow('revoke')}>Revoke</Act>
      </>}
      {script.scope !== 'team' && (staff || leads) ? <Act reason={promoteRefusal} variant="secondary" onClick={() => setFlow('promote')}>Promote</Act> : null}
      {pending && !revoked ? <a data-script-review={pending.n} href={scriptApprovalUrl(script.id, pending.n).pathname}><Button variant="primary">Review v{pending.n}</Button></a> : null}
    </>}>
    <Summary rows={[
      ['Scope', `${scopeLabel(script, names)}${script.scope === 'personal' ? ' · only their agents run it, while they hold the workspace' : ''}`],
      ['In use', revoked ? `Revoked by ${names.person(script.revokedBy ?? '')} ${day(script.revokedAt ?? '')}${script.revokeReason ? `: “${script.revokeReason}”` : ''}` : current ? `v${current.n} ${shortHash(current.contentHash)} · approved by ${names.person(current.decidedBy ?? '')} ${scopePhrase(script, names)}` : 'No approved version'],
      ['Waiting', pending ? `v${pending.n} ${shortHash(pending.contentHash)} · submitted by ${names.person(pending.submittedBy)}${current ? `; v${current.n} stays in use until it is approved` : ''}` : 'Nothing'],
    ]} />
    <div data-script-versions="" className="flex flex-col gap-2">
      <span className="text-caption font-medium text-foreground">Versions</span>
      {script.versions.map((version) => <div key={version.n} data-script-version={version.n} data-script-state={version.state} className="flex flex-col gap-1 rounded-xl px-3 py-2 shadow-[inset_0_0_0_1px_var(--border)]">
        <span className="flex flex-wrap items-center gap-2 text-[12.5px]"><span className="font-medium">v{version.n}</span><span className="font-mono text-muted-foreground">{shortHash(version.contentHash)}</span>
          <span data-version-label=""><Pill tone={STATE_TONE[version.state]}>{version.state === 'approved' ? version === current ? 'In use' : 'Approved · kept until revoked' : STATE_LABEL[version.state]}</Pill></span></span>
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-[8px] bg-muted px-2 py-1 font-mono text-[11px]">{version.body}</pre>
        <span className="text-[11.5px] text-muted-foreground">Submitted by {names.person(version.submittedBy)}{version.submittedVia ? ` (${version.submittedVia})` : ''} {day(version.submittedAt)}
          {version.decidedBy && (version.state === 'approved' || version.state === 'revoked') ? ` · approved by ${names.person(version.decidedBy)} ${scopePhrase(script, names)}` : ''}
          {version.decidedBy && version.state !== 'approved' && version.state !== 'revoked' && version.state !== 'pending' ? ` · ${STATE_LABEL[version.state].toLowerCase()} by ${names.person(version.decidedBy)}` : ''}
          {' '}· secrets {version.manifest.secrets.join(', ') || 'none'} · inputs {version.manifest.inputs.map((input) => input.name).join(', ') || 'none'} · network {version.manifest.network.join(', ') || 'none'} (declared, not enforced)</span>
        {version.note ? <span className="text-[11.5px] text-muted-foreground">“{version.note}”</span> : null}
      </div>)}
    </div>
    <ScriptUsageTable scriptId={script.id} actions={context.actions} />
  </FlowDialog>;
}

const RUN_STATE: Readonly<Record<ScriptUsage['state'], string>> = { 'waiting-sponsor': 'Waiting for its sponsor', running: 'Running', paused: 'Paused', ended: 'Ended', failed: 'Failed', refused: 'Refused' };

/** How long a run took ("2m 5s"), or that it hasn't ended. */
function duration(run: ScriptUsage): string {
  if (run.endedAt === null) return 'Not ended';
  const seconds = Math.max(0, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** What a run made for the project home: its size and the commits it ran on, or that new workspaces keep the last one;
 * what was left out for holding a secret; and the end of what it printed. */
function HomeResult({ result }: { result: ProjectHomeResult }) {
  const { made, leftOut, leftOutMore } = result;
  const commits = Object.values(result.commits).map((commit) => commit.slice(0, 7)).join(', ');
  return <div className="flex flex-col gap-1">
    <span>{made ? `New workspaces there start with ${formatBytes(made.bytes)} in ${made.files.toLocaleString()} ${made.files === 1 ? 'file' : 'files'}, made from ${commits}.`
      : `Changed nothing: new workspaces there keep what the last good run made, if there was one.${result.error ? ` Why: ${result.error}` : ''}`}</span>
    {leftOut.length ? <span className="break-all">Not shared, because they held a secret or were private to their owner: {leftOut.join(', ')}{leftOutMore ? ` and ${leftOutMore} more` : ''}.</span> : null}
    {result.output ? <details><summary className="cursor-pointer">Output</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-[8px] bg-muted px-2 py-1 font-mono text-[11px]">{result.output}</pre></details> : null}
  </div>;
}

/** A script's usage history: its last runs in projects the viewer sees, newest first. */
function ScriptUsageTable({ scriptId, actions }: { scriptId: string; actions: ScriptLibraryActions }) {
  const [runs, setRuns] = useState<readonly ScriptUsage[] | string | null>(null);
  useEffect(() => {
    let live = true;
    void actions.usage(scriptId).then((found) => { if (live) setRuns(found); });
    return () => { live = false; };
  }, [scriptId, actions]);
  return <div data-script-runs="" className="flex flex-col gap-1">
    <span className="text-caption font-medium text-foreground">Usage</span>
    {typeof runs === 'string' ? <FlowError>{runs}</FlowError>
      : runs === null ? <Hint>Reading its runs…</Hint>
      : runs.length === 0 ? <Hint>No runs yet in the projects you can see.</Hint>
      : <>
        <table className="w-full text-left text-[12px]"><thead className="text-muted-foreground"><tr>
          <th className="py-1 pr-2 font-normal">Who</th><th className="pr-2 font-normal">Where</th><th className="pr-2 font-normal">Version</th><th className="pr-2 font-normal">State</th><th className="pr-2 font-normal">Exit code</th><th className="pr-2 font-normal">Started</th><th className="font-normal">Duration</th>
        </tr></thead>
          <tbody>{runs.map((run) => <Fragment key={run.runId}>
            <tr data-script-run={run.runId} className="border-t border-border">
              <td className="py-1 pr-2">{run.home ? `GitSpace, as ${run.by.name}` : run.by.name}</td><td className="pr-2">{run.home ? run.home.machine : run.workspace.name}</td><td className="pr-2">v{run.n}</td>
              <td className="pr-2"><Pill tone={run.state === 'ended' && run.exitCode === 0 ? 'blue' : run.state === 'failed' || run.state === 'refused' || (run.exitCode ?? 0) !== 0 ? 'amber' : 'gray'}>{RUN_STATE[run.state]}</Pill></td>
              <td className="pr-2 font-mono">{run.exitCode ?? '—'}</td><td className="pr-2">{new Date(run.startedAt).toLocaleString()}</td><td>{duration(run)}</td>
            </tr>
            {run.home?.result ? <tr data-script-home={run.runId}><td colSpan={7} className="pb-2 pr-2 text-muted-foreground"><HomeResult result={run.home.result} /></td></tr> : null}
          </Fragment>)}</tbody></table>
        {runs.length >= SCRIPT_USAGE_MAX ? <Hint>Showing the last {SCRIPT_USAGE_MAX} runs.</Hint> : null}
      </>}
  </div>;
}

/** Revoke one approved version or the whole script, after typing its name, with a passkey. */
function RevokeDialog({ script, context, onChanged, onClose }: { script: ApprovedScriptView; context: LibraryContext; onChanged(script: ApprovedScriptView): void; onClose(): void }) {
  const approved = script.versions.filter((version) => version.state === 'approved');
  const [what, setWhat] = useState<string>(approved.length > 1 ? String(approved.at(-1)?.n ?? 'all') : 'all');
  const [step, setStep] = useState(0);
  const [typed, setTyped] = useState('');
  const [typedError, setTypedError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const all = what === 'all';
  const input: RevokeInput = { scriptId: script.id, scope: script.scope, ...(script.scope === 'project' ? { projectId: script.scopeId } : {}), ...(all ? {} : { n: Number(what) }) };
  const confirmed = typed.trim() === script.name;
  const revoke = useConfirmedChange(step === 1 && confirmed && !done ? procedureStepUp('scripts.revoke', input)?.action ?? null : null, async (proof) => {
    const answer = await context.actions.revoke(input, proof);
    if (typeof answer === 'string') return answer;
    onChanged(answer);
    setDone(true);
    return null;
  });
  const choices: readonly Choice[] = [
    ...approved.map((version) => ({ id: String(version.n), title: `Version ${version.n} only · ${shortHash(version.contentHash)}`,
      detail: approved.length > 1 ? `Agents use v${approved.find((other) => other.n !== version.n)?.n ?? ''} from then on.` : 'It is the only approved version: agents can’t run the script until a new version is approved.' })),
    { id: 'all', title: 'The whole script', detail: 'Every approved version stops working, and a waiting one is declined. Agents that ask for it are told it was revoked and by whom.' },
  ];
  const next = (): void => {
    if (step === 0) { setStep(1); return; }
    if (!confirmed) { setTypedError(`Type ${script.name} exactly to confirm; you typed “${typed.trim() || 'nothing'}”.`); return; }
    revoke.confirm();
  };
  return <FlowDialog id="script-revoke" title={`Revoke ${script.name}`} steps={['What', 'Confirm']} step={step} done={done} onClose={onClose}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      {step === 0 ? <Button variant="ghost" onClick={onClose}>Cancel</Button> : <Button variant="ghost" disabled={revoke.busy} onClick={() => { setStep(0); setTypedError(null); }}>Back</Button>}
      <Button variant="primary" leadingIcon={step === 1 ? glyph(Fingerprint01) : undefined} loading={revoke.busy} disabled={revoke.busy || (step === 1 && confirmed && !revoke.ready)} onClick={next}>{step === 0 ? 'Continue' : 'Revoke with passkey'}</Button>
    </>}>
    {done ? <FlowSuccess title={all ? `${script.name} is revoked` : `v${what} of ${script.name} is revoked`}>{all ? 'Agents can’t run it; it stays in the library, revoked, with its history.' : approved.length > 1 ? 'The other approved version stays in use.' : 'No approved version is left.'} Recorded in the audit log.</FlowSuccess>
      : step === 0 ? <ChoiceCards label="Revoke" value={what} onChange={setWhat} choices={choices} />
      : <>
        <Summary rows={[['Revoking', all ? 'Every version' : `v${what}`], ['Scope', scopeLabel(script, context.names)]]} />
        {!all && approved.length === 1 ? <Hint>v{what} is the only approved version: agents can’t run {script.name} until a new version is approved.</Hint> : null}
        <label className="flex flex-col gap-1 text-caption text-muted-foreground">Type {script.name} to confirm
          <input aria-label={`Type ${script.name} to confirm`} value={typed} onChange={(event) => { setTyped(event.target.value); setTypedError(null); }}
            className="rounded-lg bg-transparent px-2.5 py-1.5 font-mono text-body text-foreground shadow-[inset_0_0_0_1px_var(--border)] outline-none" /></label>
        {revoke.prompt}
        {typedError ?? revoke.error ? <FlowError>{typedError ?? revoke.error}</FlowError> : null}
      </>}
  </FlowDialog>;
}

/** Edit the content of the newest version: an approved one gets a new pending version beside it; a pending one is
 * replaced. Secrets, inputs and the rest stay; changing them is an agent's new submission. */
function EditScriptDialog({ script, context, onChanged, onClose }: { script: ApprovedScriptView; context: LibraryContext; onChanged(script: ApprovedScriptView): void; onClose(): void }) {
  const [replaced] = useState(() => waiting(script));
  const [current] = useState(() => inUse(script));
  const base = replaced ?? current ?? script.versions[0];
  const [body, setBody] = useState(base?.body ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<ScriptVersionView | null>(null);
  if (base === undefined) return null;
  const save = async (): Promise<void> => {
    if (body.trim() === base.body.trim()) { setError(`Nothing changed: the content is the same as v${base.n}.`); return; }
    const extra = undeclaredVariables({ body, manifest: base.manifest });
    if (extra.length) { setError(`The script reads ${extra.map((name) => `$${name}`).join(', ')}, which ${extra.length > 1 ? 'aren’t' : 'isn’t'} among its secrets or typed inputs. An edit keeps what the script declares; an agent submits a script that declares more.`); return; }
    setBusy(true);
    const answer = await context.actions.edit({ scriptId: script.id, scope: script.scope, ...(script.scope === 'project' ? { projectId: script.scopeId } : {}), body });
    setBusy(false);
    if (typeof answer === 'string') { setError(answer); return; }
    onChanged(answer);
    setMade(waiting(answer));
  };
  return <FlowDialog id="script-edit" wide title={`Edit ${script.name}`} done={made !== null} onClose={onClose}
    description={made ? undefined : replaced ? `v${replaced.n} is waiting for approval. Saving replaces it: approvers see only the new content.` : `Saving makes v${(script.versions[0]?.n ?? 0) + 1}, waiting for approval.${current ? ` v${current.n} stays in use until it is approved.` : ''}`}
    footer={made ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>Submit for approval</Button>
    </>}>
    {made ? <FlowSuccess title={`v${made.n} is waiting for approval`}>It is in its approvers’ Needs you. {current ? `v${current.n} stays in use until v${made.n} is approved; approving it offers to revoke v${current.n}.` : 'Agents can run it once it is approved.'}</FlowSuccess> : <>
      <label className="flex flex-col gap-1.5"><span className="text-caption font-medium text-foreground">Content</span>
        <textarea aria-label="Content" rows={6} value={body} onChange={(event) => { setBody(event.target.value); setError(null); }}
          className="w-full resize-y rounded-lg bg-background px-3 py-2 font-mono text-caption shadow-[inset_0_0_0_1px_var(--border)] focus:outline-none" /></label>
      <Hint>Secrets ({base.manifest.secrets.join(', ') || 'none'}) and typed inputs ({base.manifest.inputs.map((input) => input.name).join(', ') || 'none'}) stay as they are.</Hint>
      {error ? <FlowError>{error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

const SCOPE_ICON = { project: FolderClosed, team: Building07 } as const;

/** Approve the version in use for a wider scope (Q-V5): a copy lands in that scope's script of the same name, and this
 * one stays. The scopes offered are the viewer's to decide, as the approval card reads them. */
function PromoteDialog({ script, version, context, onChanged, onClose }: { script: ApprovedScriptView; version: ScriptVersionView; context: LibraryContext; onChanged(script: ApprovedScriptView): void; onClose(): void }) {
  const [review, setReview] = useState<ScriptReview | string | null>(null);
  const [scope, setScope] = useState<'project' | 'team' | null>(null);
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void context.actions.review(script.id, version.n).then((found) => {
      if (!live) return;
      setReview(found);
      if (typeof found !== 'string') setScope(found.scopes.find((entry) => entry.scope !== 'personal' && widerScope(entry.scope, script.scope) && entry.refusal === null)?.scope === 'team' ? 'team' : 'project');
    });
    return () => { live = false; };
  }, [script.id, version.n]);
  const loaded = typeof review === 'string' || review === null ? null : review;
  const offered = loaded?.scopes.filter((entry) => entry.scope !== 'personal' && widerScope(entry.scope, script.scope)) ?? [];
  const chosen = offered.find((entry) => entry.scope === scope);
  const input = { scriptId: script.id, n: version.n, versionHash: version.versionHash, scope: scope ?? 'team', revokeOld: false, ...(scope === 'project' ? { projectId: version.projectId } : {}) };
  const approval = useConfirmedChange(chosen && chosen.refusal === null && done === null ? procedureStepUp('scripts.approve', input)?.action ?? null : null, async (proof) => {
    const refused = await context.actions.approve(input, proof);
    if (refused !== null) return refused;
    const listed = await context.actions.list();
    if (typeof listed !== 'string') listed.filter((entry) => entry.name === script.name).forEach(onChanged);
    setDone(scope === 'team' ? 'for the team' : `for ${loaded?.projectName ?? 'the project'}`);
    return null;
  });
  const choices: Choice[] = offered.map((entry) => ({
    id: entry.scope, icon: entry.scope === 'team' ? SCOPE_ICON.team : SCOPE_ICON.project, disabled: entry.refusal,
    title: entry.scope === 'team' ? 'For the team' : `For ${loaded?.projectName ?? 'the project'}`,
    detail: entry.scope === 'team' ? 'Every project’s agents may run it.' : `Every agent in ${loaded?.projectName ?? 'the project'} may run it.`,
  }));
  return <FlowDialog id="script-promote" title={`Promote ${script.name} v${version.n}`} done={done !== null} onClose={onClose}
    description={done ? undefined : `Approves v${version.n} for a wider scope. ${script.name} ${scopePhrase(script, context.names)} stays as it is; a narrower scope is revoke and resubmit.`}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      <Button variant="secondary" disabled={approval.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={approval.busy} disabled={approval.busy || !approval.ready || !chosen || chosen.refusal !== null} onClick={approval.confirm}>Approve with passkey</Button>
    </>}>
    {done ? <FlowSuccess title={`${script.name} is approved ${done}`}>Recorded in the audit log.</FlowSuccess>
      : typeof review === 'string' ? <FlowError>{review}</FlowError>
      : review === null ? <Hint>Reading who may approve it…</Hint>
      : <>
        {choices.length ? <ChoiceCards label="Approve for" value={scope ?? ''} onChange={(id) => setScope(id === 'team' ? 'team' : 'project')} choices={choices} /> : <Hint>No wider scope.</Hint>}
        {chosen?.refusal ? <Hint>{chosen.refusal}.</Hint> : null}
        {approval.prompt}
        {approval.error ? <FlowError>{approval.error}</FlowError> : null}
      </>}
  </FlowDialog>;
}

/** The viewer and the library, or what to show while they load. */
function useLibraryContext(actions: ScriptLibraryActions, projects: ReadonlyArray<{ id: string; name: string }>) {
  const viewer = useViewer();
  const library = useLibrary(actions);
  const context: LibraryContext | null = viewer === null ? null
    : { viewer: { principalId: viewer.principalId, accountRole: viewer.accountRole }, people: library.people, names: namesFor(library.people, projects), actions };
  const placeholder = library.error ? <FlowError>{library.error}</FlowError> : viewer === null || library.scripts === null ? <Note>Loading approved scripts…</Note> : null;
  return { context, library, placeholder };
}

/** Team › Approved scripts: the team's, behind a filter the projects' ones the viewer can see, and under Everyone
 * the personal ones of others the viewer sees (the bots they sponsor; every bot's for Owners and Admins). */
export function TeamScriptsPage({ projects, actions = liveLibraryActions }: { projects: ReadonlyArray<{ id: string; name: string }>; actions?: ScriptLibraryActions }) {
  const { context, library, placeholder } = useLibraryContext(actions, projects);
  const [also, setAlso] = useState<ReadonlySet<string>>(new Set());
  if (placeholder !== null || context === null || library.scripts === null) return placeholder;
  const scripts = library.scripts;
  const team = scripts.filter((script) => script.scope === 'team');
  const projectIds = [...new Set(scripts.filter((script) => script.scope === 'project').map((script) => script.scopeId))];
  const filters = projectIds.map((id) => ({ id, label: context.names.project(id) }));
  const more = scripts.filter((script) => script.scope === 'project' && also.has(script.scopeId));
  const everyone = scripts.filter((script) => script.scope === 'personal' && script.scopeId !== context.viewer.principalId);
  return <>
    <Section title="Team scripts" scope="Team" description={`Approved for every project by an Owner or Admin. ${HOW}`}>
      {team.length ? <ScriptRows scripts={team} label="Team scripts" context={context} onChanged={library.replace} /> : <Note>No team scripts yet.</Note>}
    </Section>
    <Section title="Also show" description="Project scripts you can see. Each project’s list is also in its Environment settings.">
      {filters.length ? <ChipPicker label="Also show" options={filters} picked={also} onChange={setAlso} /> : null}
      {more.length ? <ScriptRows scripts={more} label="Project scripts" context={context} onChanged={library.replace} />
        : <Note>{filters.length ? 'Pick a project to list its scripts here.' : 'No project scripts you can see.'}</Note>}
    </Section>
    {everyone.length ? <Section title="Everyone" description="Scripts approved For a person or bot: only their agents run them, while they hold the workspace.">
      <ScriptRows scripts={everyone} label="Everyone’s scripts" context={context} onChanged={library.replace} />
    </Section> : null}
  </>;
}

/** A principal's approved scripts: the viewer's own (`principalId` null, You › Approved scripts), or a bot's under
 * "Settings for". */
export function PrincipalScriptsPage({ principalId, botName = null, projects, actions = liveLibraryActions }: { principalId: string | null; botName?: string | null; projects: ReadonlyArray<{ id: string; name: string }>; actions?: ScriptLibraryActions }) {
  const { context, library, placeholder } = useLibraryContext(actions, projects);
  if (placeholder !== null || context === null || library.scripts === null) return placeholder;
  const owner = principalId ?? context.viewer.principalId;
  const own = library.scripts.filter((script) => script.scope === 'personal' && script.scopeId === owner);
  const usable = library.scripts.filter((script) => script.scope !== 'personal');
  return <>
    <Section title={botName ? `${botName}’s approved scripts` : 'Approved for me'}
      description={botName ? `Scripts approved For ${botName} while it held the workspace: only its agents run them. Bots never approve; its sponsor does.` : 'Scripts approved “For me”: only your agents run them, while you hold the workspace.'}>
      {own.length ? <ScriptRows scripts={own} label={botName ? `${botName}’s scripts` : 'My scripts'} context={context} onChanged={library.replace} />
        : <Note>{botName ? `None yet. When ${botName}’s agent submits a script, its sponsor can approve it For ${botName} while it holds the workspace.` : 'None yet. When an agent in a workspace you hold submits a script, its card offers For me.'}</Note>}
    </Section>
    {botName ? null : <Section title="Your agents may also run" description="Team scripts, and the scripts of the projects you can see; a project’s scripts run only in that project.">
      {usable.length ? <ScriptRows scripts={usable} label="Team and project scripts" context={context} onChanged={library.replace} /> : <Note>None.</Note>}
    </Section>}
  </>;
}

/** Project settings › Environment, Approved scripts: the scripts approved for `projectId`. */
export function ProjectScriptsSection({ projectId, projectName, actions = liveLibraryActions }: { projectId: string; projectName: string; actions?: ScriptLibraryActions }) {
  const { context, library, placeholder } = useLibraryContext(actions, [{ id: projectId, name: projectName }]);
  const list = library.scripts?.filter((script) => script.scope === 'project' && script.scopeId === projectId) ?? [];
  return <Section title="Approved scripts" scope="Project" description={`Approved for ${projectName} by its Leads, Owners or Admins, each only with secrets they may use themselves. ${HOW}`}>
    {placeholder !== null || context === null ? placeholder
      : list.length ? <ScriptRows scripts={list} label={`${projectName} scripts`} context={context} onChanged={library.replace} /> : <Note>No scripts approved for {projectName} yet.</Note>}
    {placeholder !== null || list.some((script) => script.name === PROJECT_HOME_SCRIPT) ? null
      : <Note>To give new workspaces a head start, ask an agent for a script named <code className="font-mono">{PROJECT_HOME_SCRIPT}</code> that downloads what {projectName} installs. GitSpace runs it once you approve it, and each new workspace starts with a copy of what it downloaded.</Note>}
  </Section>;
}
