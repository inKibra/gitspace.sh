import type { TranscriptRow } from '@gitspace/blocks';
import { questionState, type RuntimeQuestion } from '@gitspace/protocol-runtime';
import { Button, ThinkingIndicator } from '@gitspace/ui';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { QuestionCardsContext } from '../QuestionCards.js';
import { CommentMarginLayout } from '../comments/CommentMargin.js';
import { TranscriptContentCache } from '../transcriptContentCache.js';
import type { TranscriptHistory } from '../useTranscriptHistory.js';
import { TranscriptItemView, type TranscriptItemState } from './TranscriptItemView.js';

/** Pages of older messages read to find the one a question is in. */
const PAGES_BACK = 5;

/** Whether `row` holds the card of `question`: in a message, as an ask of its own, or at the call that waits for it. */
function holds(row: TranscriptRow, question: RuntimeQuestion): boolean {
  if (question.id.startsWith(`block-ask:${row.id}:`)) return true;
  if (row.item.type === 'ask') return row.item.questionId === question.id;
  const call = question.takeover ?? question.site ?? question.lifecycle ?? question.secureInput ?? question.mcpElicitation;
  return row.item.type === 'tool-call' && call !== undefined && row.item.toolCallId === call.callId;
}

/** What a person reads to answer: the agent's last message, and every open question's card with what the agent wrote
 * before it in that turn. */
function toAnswer(rows: readonly TranscriptRow[], open: readonly RuntimeQuestion[]): Set<string> {
  const shown = new Set<string>(), written = (row: TranscriptRow) => row.item.type === 'message' && row.item.role === 'assistant' && row.item.text.trim() !== '';
  const last = rows.findLast(written);
  if (last) shown.add(last.id);
  for (const [index, row] of rows.entries()) {
    if (!open.some((question) => holds(row, question))) continue;
    shown.add(row.id);
    const before = written(row) ? undefined : rows.slice(0, index).findLast((earlier) => earlier.turnId === row.turnId && written(earlier));
    if (before) shown.add(before.id);
  }
  return shown;
}

/**
 * The agent's last message, whole, with the cards that wait in it, drawn by the conversation's own rows, and the
 * comments on it in its text. What came after the reader opened it follows: what they sent, and what the agent writes and
 * asks next. `tail`: their messages still being sent.
 */
export function LastMessage({ history, running, tail }: { history: TranscriptHistory; running: boolean; tail?: ReactNode }) {
  const cards = useContext(QuestionCardsContext);
  const [states, setStates] = useState<Readonly<Record<string, TranscriptItemState>>>({}), [, drawn] = useState(0);
  const [content] = useState(() => new TranscriptContentCache(history.generation));
  useEffect(() => content.subscribe(() => drawn((value) => value + 1)), [content]);
  const open = (cards?.questions ?? []).filter((question) => questionState(question) === 'open');
  // The first complete reading settles what was there; everything later is new.
  const first = useRef<{ ids: Set<string>; last: number } | null>(null);
  const missing = open.filter((question) => question.id.startsWith('block-ask:') && !history.rows.some((row) => holds(row, question)));
  const back = useRef(0);
  const reading = history.initialLoading || missing.length > 0 && history.hasBefore && back.current < PAGES_BACK;
  useEffect(() => {
    if (history.initialLoading || history.loading || !missing.length || !history.hasBefore || back.current >= PAGES_BACK) return;
    back.current += 1;
    history.loadOlder();
  }, [history.initialLoading, history.loading, history.rows, missing.length]);
  if (!reading && !history.saved && first.current === null && history.rows.length) first.current = { ids: toAnswer(history.rows, open), last: history.rows.at(-1)?.ordinal ?? 0 };
  const settled = first.current, now = toAnswer(history.rows, open);
  const rows = history.rows.filter((row) => now.has(row.id) || settled !== null && (settled.ids.has(row.id) || row.ordinal > settled.last && row.item.type === 'message'));
  const shown = rows.map((row) => row.id).join(' ');
  useEffect(() => { content.setNeeded(rows, history.content); }, [content, shown, history.rows, history.content]);
  if (!rows.length) return reading ? <ThinkingIndicator aria-label="Reading the last message…" /> : <p className="text-body text-muted-foreground">Its agent hasn’t written anything yet.</p>;
  return <CommentMarginLayout columnMax={null}><div data-last-message="" className="flex min-w-0 flex-col gap-4">
    {rows.map((row) => {
      const whole = row.truncated ? content.get(row) : { item: row.item, error: undefined };
      return <div key={row.id} data-transcript-row={row.id} className="min-w-0">
        <TranscriptItemView item={whole.item ?? row.item} active={row.turnStatus === 'running'} state={states[row.id]} onStateChange={(patch) => setStates((current) => ({ ...current, [row.id]: { ...current[row.id], ...patch } }))} />
        {whole.error ? <p role="alert" className="text-caption text-destructive">{whole.error}<Button variant="ghost" size="compact" onClick={() => content.retry(row)}>Read it again</Button></p> : null}
      </div>;
    })}
    {tail}
    {running ? <ThinkingIndicator aria-label="Its agent is working" /> : null}
  </div></CommentMarginLayout>;
}
