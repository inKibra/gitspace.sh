// A version of an approved script where an agent asked for it (the chat), on its own page `/approve/<scriptId>/<n>` and on
// the confirmation page: the parts of its panel in Settings › Approved scripts, in one card.
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@gitspace/ui';
import { Code02 } from '@untitledui/icons';
import { useState } from 'react';
import type { ScriptReview, ScriptVersionState } from '@gitspace/protocol/approved-scripts';
import { FlowSuccess, Pill } from '../settings/team-kit.js';
import { STANDALONE_PAGE } from '../standalonePage.js';
import { liveScriptActions, type ScriptActions } from './script-actions.js';
import { approvedFor, ScriptDecision } from './ScriptDecision.js';
import { ScriptOrigin, ScriptReach, ScriptRuns, ScriptUnlockWarning, useScriptVersion, type ScriptVersionRead } from './ScriptVersion.js';

export const VERSION_STATE: Readonly<Record<ScriptVersionState, string>> = { pending: 'Waiting for approval', approved: 'Approved', declined: 'Declined', changes: 'Changes asked', revoked: 'Stopped' };

/** `read`: the version (`useScriptVersion`), its review loaded. `decide` false: without the decision, which the
 * confirmation page's own button makes. */
export function ScriptApprovalCard({ read, review, actions, decide = true }: { read: ScriptVersionRead; review: ScriptReview; actions: ScriptActions; decide?: boolean }) {
  const [done, setDone] = useState<string | null>(null);
  const version = review.script.versions.find((entry) => entry.n === review.n);
  if (version === undefined) return null;
  const pending = version.state === 'pending';
  const where = [review.workspaceName === null ? null : `from ${review.workspaceName}`, `in ${review.projectName}`].filter((part) => part !== null).join(' ');
  return <section data-script-card={review.script.id} data-script-version={review.n} className="flex min-w-0 flex-col gap-4 rounded-2xl border border-border bg-card px-3.5 py-3" style={pending ? { boxShadow: 'inset 3px 0 0 color-mix(in oklab, #f79009 70%, transparent)' } : undefined}>
    <div className="flex flex-col gap-1">
      <p className="flex flex-wrap items-center gap-2 text-[13px] text-foreground"><Code02 width={15} height={15} strokeWidth={1.75} className="text-muted-foreground" />
        <span className="font-mono font-semibold">{review.script.name}</span><Pill>v{review.n}</Pill>
        <Pill tone={pending ? 'amber' : version.state === 'approved' ? 'blue' : 'gray'}>{VERSION_STATE[version.state]}</Pill></p>
      <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]" data-script-submitted="">The agent says: {review.script.description} · submitted by {review.submittedBy} {where}, for {approvedFor(version.requestedScope, review)}</p>
    </div>
    {done === null ? null : <FlowSuccess title={done} />}
    {decide ? <ScriptDecision read={read} review={review} version={version} actions={actions} onDone={(text) => setDone(text)}>{({ callouts, who, footer, missing, decides }) => <>
      {callouts}
      <ScriptRuns read={read} review={review} version={version} decides={decides} />
      <ScriptReach review={review} version={version} missing={missing} />
      {who}
      {footer === null ? null : <div className="flex flex-wrap items-center gap-1.5">{footer}</div>}
    </>}</ScriptDecision> : <>
      <ScriptUnlockWarning review={review} version={version} />
      <ScriptRuns read={read} review={review} version={version} decides={pending} />
      <ScriptReach review={review} version={version} />
    </>}
    {version.note ? <p data-script-outcome={version.state} className="text-caption text-muted-foreground">{VERSION_STATE[version.state]}: “{version.note}”</p> : null}
  </section>;
}

/**
 * The approval page, `/approve/<scriptId>/<n>` on a signed-in GitSpace browser: one version's card, where a link or an
 * MCP client's URL elicitation sends whoever could decide it. Only someone who can see the script sees it.
 */
export function ScriptApprovalPage({ scriptId, n, actions = liveScriptActions }: { scriptId: string; n: number; actions?: ScriptActions }) {
  const read = useScriptVersion(scriptId, n, actions);
  return <main className={`${STANDALONE_PAGE} items-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-6`}>
    <Card className="w-full max-w-2xl shrink-0 sm:my-auto">
      <CardHeader>
        <CardTitle>An approved script</CardTitle>
        <CardDescription>A command an agent runs by name once a person approves it.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {read.review !== null ? <><ScriptOrigin review={read.review} /><ScriptApprovalCard read={read} review={read.review} actions={actions} /></>
          : read.error !== null ? <p role="alert" className="text-body text-destructive [overflow-wrap:anywhere]">{read.error}</p>
            : <p role="status" className="text-body text-muted-foreground">Loading the script…</p>}
      </CardContent>
    </Card>
  </main>;
}
