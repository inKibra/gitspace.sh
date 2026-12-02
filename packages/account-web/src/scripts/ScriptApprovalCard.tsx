// The approved-script approval card (TEAMS-DESIGN §14, approvals map §4c–§4e) and its standalone page
// `/approve/<scriptId>/<n>`. The card shows a version's facts (`ScriptFacts`) and, while it is pending, lets the viewer
// approve it for a scope their role decides and whose secrets they could use (with their passkey, naming the version's
// hash), decline it with a reason, ask the agent for changes, or forward it to someone who could approve it when a
// secret refused them. Approving a new version revokes the older approved one unless unticked.
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@gitspace/ui';
import { Building07, Check, Code02, FolderClosed, Fingerprint01, User01 } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import type { ApprovedScriptView, ScriptApproverSchema, ScriptReview, ScriptScopeKind } from '@gitspace/protocol/approved-scripts';
import { procedureStepUp } from '@gitspace/protocol/teams';
import type { z } from 'zod';
import { glyph } from '../glyph.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { useConfirmedChange } from '../settings/team-flows.js';
import { ChoiceCards, FlowError, FlowSuccess, Hint, Pill, refusalOf, type Choice } from '../settings/team-kit.js';
import { STANDALONE_PAGE } from '../standalonePage.js';
import { ScriptFacts } from './ScriptFacts.js';

type ScriptApprover = z.infer<typeof ScriptApproverSchema>;
/** A version and the scope a decision names; `projectId` for a project scope. */
interface ScriptTarget { scriptId: string; n: number; scope: ScriptScopeKind; projectId?: string }

/** The calls the card makes. Each answers with the refusal's own words, or the value. */
export interface ScriptCardActions {
  /** `n`: null for the newest version. */
  review(scriptId: string, n: number | null): Promise<ScriptReview | string>;
  approvers(target: ScriptTarget): Promise<readonly ScriptApprover[] | string>;
  /** `proof`: the `script.approve` step-up naming the version and scope. */
  approve(input: ScriptTarget & { versionHash: string; revokeOld: boolean }, proof: string | null): Promise<string | null>;
  decline(input: ScriptTarget & { reason: string }): Promise<string | null>;
  requestChanges(input: ScriptTarget & { note: string }): Promise<string | null>;
  forward(input: ScriptTarget & { to: string[] }): Promise<string | null>;
}

const refusalOr = <T,>(result: { status: 'ok'; value: T } | { status: 'error'; error: unknown }, operation: string): T | string =>
  result.status === 'ok' ? result.value : refusalOf(result.error, operation);
const decided = (result: { status: 'ok'; value: ApprovedScriptView } | { status: 'error'; error: unknown }, operation: string): string | null =>
  result.status === 'ok' ? null : refusalOf(result.error, operation);

/** The card's calls through the account's RPC, the approval with its passkey step-up. */
export const liveScriptActions: ScriptCardActions = {
  review: async (scriptId, n) => {
    if (n !== null) return refusalOr(await rpcClient.scripts.review({ scriptId, n }), 'Read the script');
    const script = await rpcClient.scripts.get({ scriptId });
    if (script.status === 'error') return refusalOf(script.error, 'Read the script');
    const newest = script.value.versions[0];
    return newest === undefined ? `${script.value.name} has no version` : refusalOr(await rpcClient.scripts.review({ scriptId, n: newest.n }), 'Read the script');
  },
  approvers: async (target) => refusalOr(await rpcClient.scripts.approvers(target), 'List who could approve it'),
  approve: async (input, proof) => decided(await (proof ? stepUpRpcClient(proof) : rpcClient).scripts.approve(input), 'Approve the script'),
  decline: async (input) => decided(await rpcClient.scripts.decline(input), 'Decline the script'),
  requestChanges: async (input) => decided(await rpcClient.scripts.requestChanges(input), 'Ask for changes'),
  forward: async (input) => decided(await rpcClient.scripts.forward(input), 'Forward the script'),
};

const STATE_LABEL = { pending: 'Waiting for approval', approved: 'Approved', declined: 'Declined', changes: 'Changes asked', revoked: 'Revoked' } as const;
const SCOPE_ICON = { personal: User01, project: FolderClosed, team: Building07 } as const;

/** "for the team", "for Crumb", "for Sam". */
function scopePhrase(review: ScriptReview, scope: ScriptScopeKind): string {
  return scope === 'team' ? 'for the team' : scope === 'project' ? `for ${review.projectName}` : `for ${review.personalFor?.name ?? 'the holder'}`;
}

/** The scope the picker starts on: the requested one when the viewer may decide it, else the narrowest they may. */
export function initialScope(review: ScriptReview, requested: ScriptScopeKind): ScriptScopeKind {
  const allowed = review.scopes.filter((entry) => entry.refusal === null).map((entry) => entry.scope);
  return allowed.includes(requested) ? requested : allowed[0] ?? requested;
}

/** The card for `review`. `decide`: draw the decision controls while the version is pending (the confirmation page
 * shows the card without them, its own button confirming). `onDecided`: after a decision lands, with what happened. */
export function ScriptApprovalCard({ review, actions, decide = true, onDecided }: { review: ScriptReview; actions: ScriptCardActions; decide?: boolean; onDecided?(label: string): void }) {
  const version = review.script.versions.find((entry) => entry.n === review.n);
  if (version === undefined) return null;
  const pending = version.state === 'pending';
  const where = [review.workspaceName === null ? null : `from ${review.workspaceName}`, `in ${review.projectName}`].filter((part) => part !== null).join(' ');
  return <section data-script-card={review.script.id} data-script-version={review.n} className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card px-3.5 py-3" style={{ boxShadow: 'inset 3px 0 0 color-mix(in oklab, #f79009 70%, transparent)' }}>
    <div className="flex flex-col gap-1">
      <p className="flex flex-wrap items-center gap-2 text-[13px] text-foreground"><Code02 width={15} height={15} strokeWidth={1.75} className="text-[#dc6803]" />
        <span className="font-mono font-semibold">{review.script.name}</span><Pill>v{review.n}</Pill>
        <Pill tone={pending ? 'amber' : version.state === 'approved' ? 'blue' : 'gray'}>{STATE_LABEL[version.state]}</Pill></p>
      <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]" data-script-submitted="">{review.script.description} · submitted by {review.submittedBy}{version.submittedVia ? ` (${version.submittedVia})` : ''} {where} · asked {scopePhrase(review, version.requestedScope)}</p>
    </div>
    <ScriptFacts review={review} />
    {pending && decide ? <Decision review={review} actions={actions} onDecided={onDecided} />
      : version.note ? <p data-script-outcome={version.state} className="text-caption text-muted-foreground">{STATE_LABEL[version.state]}: “{version.note}”</p> : null}
  </section>;
}

function Decision({ review, actions, onDecided }: { review: ScriptReview; actions: ScriptCardActions; onDecided: ((label: string) => void) | undefined }) {
  const version = review.script.versions.find((entry) => entry.n === review.n);
  const requested = version?.requestedScope ?? 'project';
  const [scope, setScope] = useState<ScriptScopeKind>(() => initialScope(review, requested));
  const [mode, setMode] = useState<'decide' | 'decline' | 'changes'>('decide');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [revokeOld, setRevokeOld] = useState(true);
  const [approvers, setApprovers] = useState<readonly ScriptApprover[] | string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const chosen = review.scopes.find((entry) => entry.scope === scope);
  const refusal = chosen?.refusal ?? null;
  const forwards = refusal !== null && (chosen?.secretBlock === true || review.canForward);
  const target: ScriptTarget = { scriptId: review.script.id, n: review.n, scope, ...(scope === 'project' && version ? { projectId: version.projectId } : {}) };
  const approveInput = { ...target, versionHash: version?.versionHash ?? '', revokeOld: review.previous !== null && revokeOld };
  const finish = (label: string): void => { setDone(label); onDecided?.(label); };
  const approval = useConfirmedChange(refusal === null && done === null ? procedureStepUp('scripts.approve', approveInput)?.action ?? null : null, async (proof) => {
    const refused = await actions.approve(approveInput, proof);
    if (refused === null) finish(`Approved ${review.script.name} v${review.n} ${scopePhrase(review, scope)}`);
    return refused;
  });
  useEffect(() => {
    if (!forwards) { setApprovers(null); return; }
    let live = true;
    void actions.approvers(target).then((found) => { if (live) setApprovers(found); });
    return () => { live = false; };
  }, [scope, forwards]);
  if (version === undefined) return null;
  if (done !== null) return <FlowSuccess title={done}>The agent is told in its conversation.</FlowSuccess>;
  const run = async (call: () => Promise<string | null>, label: string): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const refused = await call();
      if (refused === null) finish(label); else setError(refused);
    } finally { setBusy(false); }
  };
  if (mode !== 'decide') {
    const send = (): void => {
      const note = text.trim();
      if (!note) { setError(mode === 'decline' ? 'Say why, so the agent knows what to do instead.' : 'Say what to change; the agent revises the script and submits a new version.'); return; }
      void run(() => mode === 'decline' ? actions.decline({ ...target, scope: requested, reason: note }) : actions.requestChanges({ ...target, scope: requested, note }),
        mode === 'decline' ? `Declined ${review.script.name} v${review.n}` : `Asked for changes to ${review.script.name} v${review.n}`);
    };
    return <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-caption text-muted-foreground">{mode === 'decline' ? 'Why decline?' : 'What should the agent change?'}
        <textarea rows={3} value={text} onChange={(event) => { setText(event.target.value); setError(null); }} data-script-note=""
          className="rounded-lg bg-transparent px-2.5 py-1.5 text-body text-foreground shadow-[inset_0_0_0_1px_var(--border)] outline-none focus:shadow-[inset_0_0_0_1.5px_#6B97FF]" /></label>
      {error ? <FlowError>{error}</FlowError> : null}
      <div className="-mx-1 flex flex-wrap justify-end gap-1.5">
        <Button variant="ghost" size="compact" disabled={busy} onClick={() => { setMode('decide'); setError(null); }}>Back</Button>
        <Button variant="primary" size="compact" loading={busy} disabled={busy} onClick={send}>{mode === 'decline' ? 'Decline' : 'Send to the agent'}</Button>
      </div>
    </div>;
  }
  const choices: Choice[] = review.scopes.map((entry) => ({
    id: entry.scope, icon: SCOPE_ICON[entry.scope], disabled: entry.refusal,
    title: entry.scope === 'team' ? 'For the team' : entry.scope === 'project' ? `For ${review.projectName}` : review.personalFor !== null && review.personalFor.name !== review.viewer ? `For ${review.personalFor.name}` : 'For me',
    detail: entry.scope === 'team' ? 'Every project’s agents may run it.' : entry.scope === 'project' ? `Every agent in ${review.projectName} may run it.` : `Only ${review.personalFor?.name ?? 'the holder'}’s agents run it, while they hold the workspace.`,
  }));
  const names = typeof approvers === 'string' || approvers === null ? [] : approvers.map((person) => person.name);
  const list = names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
  let forward: ReactNode = null;
  if (forwards) {
    forward = <Button variant="primary" size="compact" loading={busy} disabled={busy || names.length === 0}
      onClick={() => void run(() => actions.forward({ ...target, to: typeof approvers === 'string' || approvers === null ? [] : approvers.map((person) => person.principalId) }), `Forwarded to ${list}`)}>
      {approvers === null ? 'Finding who can approve…' : names.length ? `Forward to ${list}` : 'No one can approve this scope'}</Button>;
  }
  return <div className="flex flex-col gap-2.5">
    <ChoiceCards label="Approve for" value={scope} onChange={(id) => { const next = review.scopes.find((entry) => entry.scope === id); if (next) setScope(next.scope); }} choices={choices} />
    {refusal === null ? null : chosen?.secretBlock ? <FlowError>{refusal}. {names.length ? `Forward it to ${list}, who can approve it ${scopePhrase(review, scope)}.` : ''}</FlowError>
      : <Hint>{refusal}.{forwards && names.length ? ` Forward it to ${list}, who can.` : ''}</Hint>}
    {typeof approvers === 'string' ? <FlowError>{approvers}</FlowError> : null}
    {review.previous !== null && refusal === null ? <button type="button" role="checkbox" aria-checked={revokeOld} data-revoke-old={review.previous.n} onClick={() => setRevokeOld(!revokeOld)}
      className="flex items-center gap-2 self-start text-left text-caption text-foreground">
      <span aria-hidden className={`flex size-4 shrink-0 items-center justify-center rounded ${revokeOld ? 'bg-[#6B97FF] text-white' : 'shadow-[inset_0_0_0_1.5px_var(--border)]'}`}>{revokeOld ? <Check width={12} height={12} strokeWidth={3} /> : null}</span>
      <span>Revoke version {review.previous.n} when this is approved <span className="text-muted-foreground">· {revokeOld ? `agents run only v${review.n}` : `v${review.previous.n} and v${review.n} both stay approved`}</span></span>
    </button> : null}
    {approval.prompt}
    {error ?? approval.error ? <FlowError>{error ?? approval.error}</FlowError> : null}
    <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
      <Button variant="ghost" size="compact" disabled={busy || approval.busy} onClick={() => setMode('changes')}>Ask for changes</Button>
      <Button variant="secondary" size="compact" disabled={busy || approval.busy} onClick={() => setMode('decline')}>Decline</Button>
      {refusal !== null ? forward
        : <Button variant="primary" size="compact" leadingIcon={glyph(Fingerprint01)} loading={approval.busy} disabled={approval.busy || !approval.ready} onClick={approval.confirm}>Approve with passkey</Button>}
    </div>
  </div>;
}

/** Loads version `n` of `scriptId` (null: its newest) as the card shows it to the viewer; `reload` reads it again.
 * Nothing loads while `scriptId` is null. */
export function useScriptReview(scriptId: string | null, n: number | null, actions: ScriptCardActions): { review: ScriptReview | null; error: string | null; reload(): void } {
  const [state, setState] = useState<{ review: ScriptReview | null; error: string | null }>({ review: null, error: null });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (scriptId === null) return;
    let live = true;
    void actions.review(scriptId, n).then((found) => { if (live) setState(typeof found === 'string' ? { review: null, error: found } : { review: found, error: null }); });
    return () => { live = false; };
  }, [scriptId, n, round]);
  return { ...state, reload: () => setRound((value) => value + 1) };
}

/**
 * The approval page, `/approve/<scriptId>/<n>` on a signed-in GitSpace browser: one version's card, where a link or an
 * MCP client's URL elicitation sends whoever could decide it. Only someone who can see the script sees it.
 */
export function ScriptApprovalPage({ scriptId, n, actions = liveScriptActions }: { scriptId: string; n: number; actions?: ScriptCardActions }) {
  const { review, error, reload } = useScriptReview(scriptId, n, actions);
  return <main className={`${STANDALONE_PAGE} items-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-6`}>
    <Card className="w-full max-w-2xl shrink-0 sm:my-auto">
      <CardHeader>
        <CardTitle>Approve a script</CardTitle>
        <CardDescription>An agent asked to run this by name. Only a person decides it, here.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error !== null ? <p role="alert" className="text-body text-destructive [overflow-wrap:anywhere]">{error}</p>
          : review === null ? <p role="status" className="text-body text-muted-foreground">Loading the script…</p>
            : <ScriptApprovalCard review={review} actions={actions} onDecided={reload} />}
      </CardContent>
    </Card>
  </main>;
}
