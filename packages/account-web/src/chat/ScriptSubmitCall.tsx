// An agent's `script submit` call in its conversation: the call, then the version's approval card (TEAMS-DESIGN §14),
// so whoever may decide it does so where the agent asked. Someone who can't see the script sees the call and, while the
// version waits, who it waits on.
import type { ToolCallBlock } from '@gitspace/blocks';
import { useContext, useEffect, useRef } from 'react';
import { QuestionCardsContext } from '../QuestionCards.js';
import { liveScriptActions, ScriptApprovalCard, useScriptReview, type ScriptCardActions } from '../scripts/ScriptApprovalCard.js';
import { scriptSubmission, waitingScripts } from './script-submission.js';
import { ToolGroup } from './ToolGroup.js';
import type { ItemInteractionProps } from './TranscriptItemView.js';

export function ScriptSubmitCall({ block, state, onStateChange, actions = liveScriptActions }: { block: ToolCallBlock; actions?: ScriptCardActions } & ItemInteractionProps) {
  const submitted = scriptSubmission(block);
  const cards = useContext(QuestionCardsContext);
  const waiting = submitted !== null && waitingScripts(cards?.questions ?? []).some((script) => script.scriptId === submitted.scriptId && script.n === submitted.n);
  const { review, error, reload } = useScriptReview(submitted?.scriptId ?? null, submitted?.n ?? null, actions);
  // A decision made elsewhere (the Inbox, the approval page, another person) closes the version's question: the card
  // reads the version again.
  const shown = useRef(waiting);
  useEffect(() => {
    if (shown.current === waiting) return;
    shown.current = waiting;
    reload();
  }, [waiting]);
  return <div className="flex min-w-0 flex-col gap-2">
    <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />
    {review ? <ScriptApprovalCard review={review} actions={actions} onDecided={reload} />
      : error !== null && waiting && submitted ? <p data-script-waiting={submitted.scriptId} className="px-1 text-caption text-muted-foreground">Waiting on {submitted.approvers.length ? submitted.approvers.join(', ') : 'an approver'} to approve this script.</p>
        : null}
  </div>;
}
