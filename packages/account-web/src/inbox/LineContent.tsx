import { useContext, useState, type ReactNode } from 'react';
import { AccountRow, ApprovalGroupCard } from './rows.js';
import { liveScriptActions } from '../scripts/script-actions.js';
import { ScriptDecision } from '../scripts/ScriptDecision.js';
import { ScriptReach, ScriptRuns, useScriptVersion } from '../scripts/ScriptVersion.js';
import { useRefreshNeedsYou } from './data.js';
import { FlowError, Hint } from '../settings/team-kit.js';
import type { InboxLine, LineBody } from './lines.js';
import { LineWorkspaceContext } from './line-part.js';

/** A waiting version of an approved script, with what Settings › Approved scripts shows of it: every file it runs, what
 * it can reach, whom it is for, and the decision, with the passkey. */
function LineScript({ scriptId, n }: { scriptId: string; n: number }) {
  const read = useScriptVersion(scriptId, n, liveScriptActions), refresh = useRefreshNeedsYou();
  const [done, setDone] = useState<string | null>(null);
  const version = read.review?.script.versions.find((entry) => entry.n === n);
  if (done !== null) return <p role="status" className="text-body text-foreground">{done}</p>;
  if (!read.review || !version) return read.error ? <FlowError>{read.error}</FlowError> : <Hint>Reading the script…</Hint>;
  const { review } = read;
  return <ScriptDecision read={read} review={review} version={version} actions={liveScriptActions} onDone={(text, script) => { if (script) setDone(`${text}.`); void refresh(); }}>{({ callouts, who, footer, missing, decides }) => <div className="flex min-w-0 flex-col gap-4 text-body">
    <p className="text-foreground">{review.script.description}</p>
    {callouts}
    <ScriptRuns read={read} review={review} version={version} decides={decides} />
    <ScriptReach review={review} version={version} missing={missing} />
    {who}
    {footer ? <div className="flex flex-wrap items-center gap-2">{footer}</div> : null}
  </div>}</ScriptDecision>;
}

/** One part of what opens under a line: the part of its workspace that waits, a script to decide, or its own row. */
export function LineContent({ line: { projectId, workspaceId }, body, onOpenWorkspace }: { line: InboxLine; body: LineBody; onOpenWorkspace(projectId: string, workspaceId: string): void }): ReactNode {
  const workspace = useContext(LineWorkspaceContext);
  switch (body.kind) {
    case 'workspace': return projectId === null || workspaceId === null ? null : workspace({ projectId, workspaceId, part: body.part });
    case 'script': return <LineScript scriptId={body.scriptId} n={body.n} />;
    case 'scripts': return <ApprovalGroupCard group={body.group} />;
    case 'account': return <AccountRow item={body.item} onOpen={onOpenWorkspace} />;
  }
}
