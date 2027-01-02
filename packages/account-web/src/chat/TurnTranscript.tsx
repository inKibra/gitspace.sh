import type { TransportBlock, TurnBlock } from '@gitspace/blocks';
import type { PendingAskAnswer } from '@gitspace/protocol';
import { Fragment, useContext, type ReactNode } from 'react';
import { QuestionCardsContext } from '../QuestionCards.js';
import { SideAgents } from './ExecutionCard.js';
import { PresenceRow } from './PresenceRow.js';
import { ToolGroup, toolRuns } from './ToolGroup.js';
import { TranscriptItemView } from './TranscriptItemView.js';
import { dayBreaks, DayDivider, fullTime, itemAt } from './time.js';

export interface TurnTranscriptProps {
  turns: TurnBlock[];
  transport: TransportBlock[];
  /** Answers a pending ask card that posted no workspace question; a card with one answers through `QuestionCards`. */
  onAnswer?(answers: PendingAskAnswer[]): Promise<void>;
  /** Shown after the last turn: the person's messages still being sent. */
  tail?: ReactNode;
  /** Shown at the end of the last turn: whose account paid its latest model request. */
  payer?: ReactNode;
}

export function TransportNotice({ block }: { block: TransportBlock }) {
  return <p className="flex min-w-0 flex-wrap items-center gap-2 text-caption text-muted-foreground [overflow-wrap:anywhere]">
    <span className="status-dot shrink-0 text-muted-foreground" data-pulse={block.status === 'reconnecting' || undefined} />
    <span className="text-foreground">{block.title}</span>
    {block.durationMs ? <span className="tabular-nums">{(block.durationMs / 1000).toFixed(1)}s</span> : null}
    {block.detail ? <span>{block.detail}</span> : null}
  </p>;
}

/** The transcript reads like the registry's chat demo: one column, messages stacked with gap-2, reasoning and tools
 * inline between them; consecutive tool calls of a turn show as one group. A divider names the day above the first
 * turn with a time and wherever the day changes between turns. */
export function TurnTranscript({ turns, transport, onAnswer, tail, payer }: TurnTranscriptProps) {
  const cards = useContext(QuestionCardsContext);
  const started = turns.map((turn) => ({ id: turn.id, at: turn.startedAt ?? turn.user?.at ?? turn.items.map(itemAt).find((at) => at !== undefined) }));
  const breaks = dayBreaks(started);
  return <div className="mx-auto flex min-w-0 w-full max-w-3xl flex-col gap-6 px-6 pb-[calc(var(--composer-overlay-height,0px)+1.5rem)] pt-6">
    {transport.length ? <div className="flex min-w-0 flex-col gap-1">{transport.map((block) => <TransportNotice block={block} key={block.id} />)}</div> : null}
    {turns.map((turn, index) => {
      const divider = breaks.get(turn.id);
      const at = fullTime(started[index]!.at);
      return <Fragment key={turn.id}>
        {divider ? <DayDivider date={divider} /> : null}
        <article className="flex min-w-0 flex-col gap-2" data-status={turn.status} title={at ? `Turn started ${at}` : undefined}>
          {turn.user ? <TranscriptItemView item={turn.user} active={false} /> : null}
          {toolRuns(turn.items.flatMap((item) => item.type !== 'message' || item.role !== 'user' ? [{ item, turnId: turn.id }] : []), cards).map((run) => run.tools
            ? <ToolGroup calls={run.entries.flatMap(({ item }) => item.type === 'tool-call' ? [{ block: item, complete: true }] : [])} key={run.entries[0]!.item.id} />
            : run.entries.length > 1 ? <PresenceRow items={run.entries.map(({ item }) => item)} key={run.entries[0]!.item.id} />
            : run.entries.map(({ item }) => <TranscriptItemView item={item} active={turn.status === 'running'} onAnswer={onAnswer} key={item.id} />))}
          {turn.sideAgents.length ? <SideAgents agents={turn.sideAgents} /> : null}
          {index === turns.length - 1 ? payer : null}
        </article>
      </Fragment>;
    })}
    {tail}
  </div>;
}
