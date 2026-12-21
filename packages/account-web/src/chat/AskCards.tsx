import { APPROVAL_DECISION, APPROVAL_NOTE, APPROVE, REJECT, askAnswererName, type AskAnswerer, type AskBlock, type ToolCallBlock } from '@gitspace/blocks';
import type { PendingAskAnswer } from '@gitspace/protocol';
import { askAnswerParts, questionState, RuntimeApprovalAnswerSchema, type RuntimeApprovalAnswer, type RuntimeQuestion } from '@gitspace/protocol-runtime';
import { AskUserQuestions, Badge, Button, badgeColors, useShape, type AskUserAnswer } from '@gitspace/ui';
import { Check, Lock01, MessageQuestionCircle } from '@untitledui/icons';
import { useContext, useEffect, useRef, useState } from 'react';
import { answerShown } from '@gitspace/protocol-runtime/comments';
import { useComposerStaging } from './staging.js';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { RecordBlockDocument } from '../blocks/BlockDocument.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { LifecycleApprovalCard } from '../LifecycleApprovalCard.js';
import { CLOSED_REASON, QuestionCardsContext } from '../QuestionCards.js';
import { TakeoverCard } from '../TakeoverCard.js';
import { SecureInputCard } from '../SecureInputCard.js';
import { McpElicitationCard } from '../McpElicitationCard.js';
import { CodemodeApprovalCard } from '../codemode/CodemodeApprovalCard.js';
import { ToolGroup } from './ToolGroup.js';
import type { ItemInteractionProps, TranscriptItemState } from './TranscriptItemView.js';
import type { TurnTranscriptProps } from './TurnTranscript.js';

function ChosenMark() {
  const shape = useShape();
  return <span role="img" aria-label="Chosen" className="inline-flex size-7 shrink-0 items-center justify-center">
    <span className={`inline-flex size-5 items-center justify-center bg-foreground text-background ${shape.bg}`}><Check width={12} height={12} strokeWidth={2} aria-hidden /></span>
  </span>;
}

/** What the card asks and of whom, above it: an open one waits for the person; one the project agent or a stack's head
 * answered says which (and for whom); any other says how it ended. */
function AskOrigin({ item, waiting, answeredBy, ended }: { item: AskBlock; waiting: boolean; answeredBy: AskAnswerer | undefined; ended: string }) {
  return <p className="flex min-w-0 flex-wrap items-center gap-2 text-caption text-muted-foreground" data-ask-origin>
    <span className="flex size-5 items-center justify-center rounded-full" style={{ color: badgeColors.orange, background: `color-mix(in oklab, ${badgeColors.orange} 14%, transparent)` }}><MessageQuestionCircle width={12} height={12} strokeWidth={1.75} aria-hidden /></span>
    <span className="text-foreground">{item.kind === 'plan' ? 'Plan approval' : item.questions.length > 1 ? 'Questions' : 'Question'}</span>
    <span>asked by the workspace agent</span>
    {waiting ? <Badge size="compact" variant="dot" color="orange">Waiting for you</Badge> : answeredBy ? <span title={answeredBy.at}>· Answered by {askAnswererName(answeredBy)}{answeredBy.for ? ` for ${answeredBy.for}` : ''}</span> : <span>· {ended}</span>}
  </p>;
}

/** A plan's prompt: its leading Markdown heading is the card's title, at the display size; the rest is the plan. */
function PlanPrompt({ prompt }: { prompt: string }) {
  const heading = /^\s*#{1,6}[ \t]+(.+?)[ \t#]*(?:\n|$)/u.exec(prompt);
  return <>
    {heading ? <h2 className="mb-2 text-display font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">{heading[1]}</h2> : null}
    <GitSpaceMarkdown>{heading ? prompt.slice(heading[0].length) : prompt}</GitSpaceMarkdown>
  </>;
}

/** The steps a plan proposes, numbered, each with where it works; a step's detail opens on request. */
function ProposedSteps({ steps }: { steps: NonNullable<AskBlock['steps']> }) {
  const [open, setOpen] = useState<string | null>(null);
  return <section aria-label="Proposed steps" className="mt-3 flex flex-col gap-1">
    <span className="text-[12px] text-muted-foreground">Proposed steps · {steps.length}</span>
    <ol className="flex flex-col">
      {steps.map((step, index) => <li key={step.id} className="flex flex-col border-b border-border py-1.5 last:border-b-0">
        <button type="button" aria-expanded={step.detail ? open === step.id : undefined} disabled={!step.detail} onClick={() => setOpen(open === step.id ? null : step.id)} className="flex min-w-0 items-start gap-2 text-left disabled:cursor-default">
          <span className="w-5 shrink-0 pt-px text-right text-[12px] tabular-nums text-muted-foreground">{index + 1}.</span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] leading-snug text-foreground [overflow-wrap:anywhere]">{step.title}</span>
            {step.where?.length ? <span className="flex flex-wrap gap-1 pt-0.5">{step.where.map((where) => <code key={where} className="rounded-[5px] bg-surface-2 px-1 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{where}</code>)}</span> : null}
          </span>
        </button>
        {open === step.id && step.detail ? <div className="pl-7 pt-1 text-[13px] text-muted-foreground"><GitSpaceMarkdown>{step.detail}</GitSpaceMarkdown></div> : null}
      </li>)}
    </ol>
  </section>;
}

/**
 * An answered or closed ask, kept in the conversation as the question card it was, read only: every question, the
 * options picked marked and (once answered) the rest struck through, written answers in the written row. A plan's card
 * shows its decision. `ended` says how it ended: answered, or why it closed.
 */
function AnsweredAsk({ item, ended, answered }: { item: AskBlock; ended: string; answered: boolean }) {
  const shape = useShape();
  const title = item.kind === 'plan' ? 'Plan approval' : item.questions.length > 1 ? 'Questions' : 'Question';
  const isPlan = item.kind === 'plan';
  const decision = isPlan ? item.questions.find((question) => question.id === APPROVAL_DECISION)?.answer : undefined;
  return <section aria-label={`${title}, ${ended}`} className={`relative w-full overflow-hidden border border-border bg-card ${isPlan ? '' : 'max-w-[520px]'} ${shape.container}`}>
    <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3.5 text-[12px] text-muted-foreground sm:px-5 sm:pt-4">
      <span className="inline-flex items-center gap-1.5"><Lock01 width={12} height={12} strokeWidth={1.5} />{title} · {ended}</span>
      {decision === APPROVE ? <Badge variant="dot" size="compact" color="green">Approved</Badge> : decision === REJECT ? <Badge variant="dot" size="compact" color="red">Rejected</Badge> : null}
    </div>
    <div className="flex flex-col gap-4 px-4 pb-3 sm:px-5">
      {item.questions.map((question, index) => {
        const given = question.answer === undefined ? [] : Array.isArray(question.answer) ? question.answer : [question.answer];
        const options = question.options ?? [];
        const written = given.filter((answer) => !options.some((option) => option.id === answer));
        if (question.optional && !given.length) return null;
        return <div key={question.id} className="flex flex-col gap-2">
          {item.questions.length > 1 ? <span className="text-[12px] text-muted-foreground">Question {index + 1} of {item.questions.length}</span> : null}
          <div className={`w-full text-[14px] leading-relaxed text-foreground ${isPlan ? '' : 'max-h-64 overflow-y-auto'}`}>
            {isPlan && question.id === APPROVAL_DECISION ? <RecordBlockDocument markdown={[question.prompt]}><PlanPrompt prompt={question.prompt} /></RecordBlockDocument> : <GitSpaceMarkdown>{question.prompt}</GitSpaceMarkdown>}
          </div>
          {isPlan && question.id === APPROVAL_DECISION && item.steps?.length ? <ProposedSteps steps={item.steps} /> : null}
          <ul className="-mx-3 flex flex-col">
            {options.map((option, optionIndex) => {
              const chosen = given.includes(option.id);
              return <li key={option.id} className={`flex min-h-10 items-center gap-3 py-1.5 pl-3 pr-1.5 ${shape.item} ${chosen ? 'bg-card ring-1 ring-inset ring-border' : ''}`}>
                <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 leading-snug">
                  <span className={`text-[14px] ${chosen ? 'text-foreground' : answered ? 'text-muted-foreground line-through decoration-border' : 'text-muted-foreground'}`}>{option.title}</span>
                  {option.description ?? option.preview ? <span className="text-[12px] text-muted-foreground">{option.description ?? option.preview}</span> : null}
                </span>
                {chosen ? <ChosenMark /> : <span className="inline-flex size-7 shrink-0 items-center justify-center text-[11px] text-muted-foreground">{optionIndex + 1}</span>}
              </li>;
            })}
            {written.map((answer) => <li key={answer} className={`flex min-h-10 items-center gap-3 bg-active py-1.5 pl-3 pr-1.5 ${shape.item}`}>
              <span className="min-w-0 flex-1 whitespace-pre-wrap text-[14px] leading-snug text-foreground [overflow-wrap:anywhere]">{answer}</span>
              <ChosenMark />
            </li>)}
            {answered && !given.length ? <li className="px-3 py-1.5 text-[14px] text-muted-foreground">Skipped</li> : null}
          </ul>
        </div>;
      })}
    </div>
  </section>;
}

/** The card's questions holding the answer its workspace question stored: an approval's decision and note, or a plain
 * ask's chosen options and written text, question by question. */
function storedAnswers(item: AskBlock, question: RuntimeQuestion): AskBlock['questions'] {
  if (question.kind === 'approval') {
    const approval = RuntimeApprovalAnswerSchema.safeParse(question.answer);
    if (!approval.success) return item.questions;
    const { approved, note } = approval.data;
    return item.questions.map((entry) => entry.id === APPROVAL_DECISION ? { ...entry, answer: approved ? APPROVE : REJECT } : entry.id === APPROVAL_NOTE && note ? { ...entry, answer: note } : entry);
  }
  const parts = askAnswerParts(question.answer);
  return item.questions.map((entry, index) => {
    const part = parts[index];
    return part ? { ...entry, answer: part.customInput ? [...part.selectedOptions, part.customInput] : part.selectedOptions } : entry;
  });
}

/** A staged answer as the card's picks: an approval's decision and note, or an ask's chosen options and written text,
 * question by question. */
function stagedPicks(item: AskBlock, answer: unknown): Record<string, AskUserAnswer> {
  const approval = RuntimeApprovalAnswerSchema.safeParse(answer);
  if (approval.success) return {
    [APPROVAL_DECISION]: { questionId: APPROVAL_DECISION, selectedIds: [approval.data.approved ? APPROVE : REJECT] },
    ...(approval.data.note ? { [APPROVAL_NOTE]: { questionId: APPROVAL_NOTE, selectedIds: [], otherText: approval.data.note } } : {}),
  };
  const parts = askAnswerParts(answer);
  return Object.fromEntries(item.questions.flatMap((question, index) => {
    const part = parts[index];
    return part ? [[question.id, { questionId: question.id, selectedIds: part.selectedOptions, ...(part.customInput ? { otherText: part.customInput } : {}) }]] : [];
  }));
}

/**
 * An ask or propose_plan card. One that posted a workspace question (`questionId`) shows that question's state: open,
 * the interactive card with Dismiss, where a pick stages the answer for the person's next message (a plan as
 * `{ approved, note }`, an ask as its parts), which answers it; the card stays whole with the staged picks marked, and
 * a new pick replaces them. A tool's approval (a machine-attach request, the project agent's batch) is a permission
 * prompt, answered at once. Answered, read only with its stored answer; closed, read only with why. A question not in
 * the snapshot yet was just posted and shows open. A card without one settled by its call's result. `plainPrompt`: the
 * prompts are plain text, shown with their line breaks.
 */
export function AskBlockView({ item, onAnswer, plainPrompt = false, state, onStateChange }: { item: AskBlock; onAnswer?: TurnTranscriptProps['onAnswer']; plainPrompt?: boolean } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const staging = useComposerStaging();
  const [local, setLocal] = useState<TranscriptItemState>({});
  const interaction = state ?? local;
  const { submitting = false, error = null } = interaction;
  const update = (patch: Partial<TranscriptItemState>): void => {
    if (onStateChange) onStateChange(patch);
    else setLocal((previous) => ({ ...previous, ...patch }));
  };
  const { questionId } = item;
  const question = questionId === undefined ? undefined : cards?.questions.find((entry) => entry.id === questionId);
  // The picks being made give way to the staged answer whenever it changes: staged, replaced (here or in another tab),
  // or taken back, which opens the card again.
  const stagedAt = questionId === undefined ? undefined : staging?.answers.find((entry) => entry.questionId === questionId)?.stagedAt;
  const shownStage = useRef(stagedAt);
  useEffect(() => {
    if (shownStage.current === stagedAt) return;
    shownStage.current = stagedAt;
    if (onStateChange) onStateChange({ answers: undefined });
    else setLocal((previous) => ({ ...previous, answers: undefined }));
  }, [stagedAt, onStateChange]);
  if (cards && question?.kind === 'approval' && (question.tool?.name === 'space_api' || question.tool?.name === 'space_automations')) {
    return <CodemodeApprovalCard question={question} cards={cards} />;
  }
  const stored = question ? questionState(question) : 'open';
  if (question && stored !== 'open') {
    const ended = stored === 'closed' && question.closed ? CLOSED_REASON[question.closed.reason] : 'answered';
    return <div className="flex min-w-0 flex-col gap-1.5"><AskOrigin item={item} waiting={false} answeredBy={question.answeredBy} ended={ended} /><AnsweredAsk item={stored === 'answered' ? { ...item, questions: storedAnswers(item, question) } : item} ended={ended} answered={stored === 'answered'} /></div>;
  }
  if (questionId === undefined && item.status !== 'pending') return <div className="flex min-w-0 flex-col gap-1.5"><AskOrigin item={item} waiting={false} answeredBy={item.answeredBy} ended={item.status} /><AnsweredAsk item={item} ended={item.status} answered={item.status === 'answered'} /></div>;
  const approval = (question?.kind ?? (item.kind === 'plan' ? 'approval' : 'ask')) === 'approval';
  const permission = question?.kind === 'approval' && question.tool !== undefined;
  const staged = questionId === undefined || permission ? undefined : staging?.answers.find((entry) => entry.questionId === questionId);
  const approvalReply = (answers: PendingAskAnswer[]): RuntimeApprovalAnswer => {
    const decision = answers.find((entry) => entry.id === APPROVAL_DECISION)?.selectedOptions[0];
    if (decision !== APPROVE && decision !== REJECT) throw new Error('Choose Approve or Reject.');
    return { approved: decision === APPROVE, note: answers.find((entry) => entry.id === APPROVAL_NOTE)?.customInput?.trim() || null };
  };
  const answer = questionId === undefined || !cards ? onAnswer
    : permission ? async (answers: PendingAskAnswer[]) => { await cards.answer(questionId, approvalReply(answers)); }
    : staging ? async (answers: PendingAskAnswer[]) => {
      await staging.stageAnswer(questionId, approval ? approvalReply(answers) : answers.map((entry) => ({ id: entry.id, selectedOptions: [...entry.selectedOptions], customInput: entry.customInput })));
      update({ submitting: false });
    }
    : undefined;
  const complete = (answers: Record<string, AskUserAnswer>): void => {
    if (!answer || submitting) return;
    update({ submitting: true, error: null });
    void answer(item.questions.map((question) => ({
      id: question.id,
      selectedOptions: answers[question.id]?.selectedIds ?? [],
      customInput: answers[question.id]?.otherText ?? null,
    }))).catch((failure) => {
      update({ submitting: false, error: rpcErrorMessage(failure, 'Answer agent questions') });
    });
  };
  const dismiss = (): void => {
    if (questionId === undefined || !cards || submitting) return;
    update({ submitting: true, error: null });
    void cards.request({ type: 'dismissQuestion', id: questionId }).catch((failure) => {
      update({ submitting: false, error: rpcErrorMessage(failure, 'Dismiss') });
    });
  };
  const isPlan = item.kind === 'plan';
  const decisionPrompt = isPlan ? item.questions.find((question) => question.id === APPROVAL_DECISION)?.prompt : undefined;
  // The picks shown: the ones being made, else the staged answer's, else what the card was asked with.
  const picks = interaction.answers ?? (staged ? stagedPicks(item, staged.answer) : Object.fromEntries(item.questions.flatMap((question) => question.answer === undefined ? [] : [[question.id, { questionId: question.id, selectedIds: Array.isArray(question.answer) ? question.answer : [question.answer] }]])));
  return <div className={`flex min-w-0 flex-col gap-3 ${submitting ? 'pointer-events-none opacity-60' : ''}`} aria-busy={submitting || undefined} data-ask-staged={staged ? '' : undefined}>
    <AskOrigin item={item} waiting answeredBy={undefined} ended="pending" />
    {/* Proposed plans render as a full-width visual document (supporting Sequence, FlowMap, StateFlow, MediaCompare, HtmlFrame, ServiceFrame) above the approval decision controls. */}
    {isPlan && decisionPrompt && !plainPrompt ? (
      <RecordBlockDocument markdown={[decisionPrompt]}>
        <div className="flex flex-col gap-4">
          <PlanPrompt prompt={decisionPrompt} />
          {item.steps?.length ? <ProposedSteps steps={item.steps} /> : null}
        </div>
      </RecordBlockDocument>
    ) : null}
    <AskUserQuestions
      questions={item.questions.map((question) => ({
        id: question.id,
        title: isPlan && !plainPrompt && question.id === APPROVAL_DECISION ? 'Plan decision' : question.prompt,
        options: (question.options ?? []).map((option) => ({ id: option.id, title: option.title, description: option.description ?? option.preview })),
        multiSelect: question.multiple,
        allowOther: question.written !== false,
        skippable: question.written === false ? question.optional === true : question.optional,
        freeText: !(question.options?.length),
        layout: question.options?.some((option) => option.description || option.preview) ? 'stacked' : 'inline',
      }))}
      answers={picks}
      onAnswersChange={(answers) => update({ answers })}
      currentIndex={interaction.questionIndex}
      onCurrentIndexChange={(questionIndex) => update({ questionIndex })}
      onComplete={answer ? complete : undefined}
      renderTitle={(prompt) => <div className={isPlan && !plainPrompt ? '' : 'max-h-80 overflow-y-auto'}>{plainPrompt ? <p className="whitespace-pre-wrap text-[14px] leading-relaxed text-foreground [overflow-wrap:anywhere]">{prompt}</p> : <GitSpaceMarkdown>{prompt}</GitSpaceMarkdown>}</div>}
    />
    {staged ? <span className="flex flex-wrap items-center gap-2 px-1 text-caption"><span className="text-foreground [overflow-wrap:anywhere]">{answerShown(staged.answer)}</span><Badge size="compact" variant="dot" color="amber">staged · in your message</Badge></span> : null}
    {questionId !== undefined && cards && !permission ? <span className="px-1 text-caption text-muted-foreground">Your answer goes with your next message.</span> : null}
    {questionId !== undefined && cards ? <div className="flex justify-end"><Button variant="ghost" size="sm" disabled={submitting} onClick={dismiss}>Dismiss</Button></div> : null}
    {error ? <p role="alert" className="mt-2 text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
  </div>;
}

/** An ask_takeover call shows as its card while the workspace has the card's question; otherwise (a refusal, another
 * surface) as the tool call it is. */
export function AskTakeoverCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const question = cards?.questions.find(item => item.kind === 'takeover' && item.takeover?.callId === block.toolCallId);
  return cards && question?.takeover ? <TakeoverCard question={question} card={question.takeover} cards={cards} /> : <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
}

/** An ask_secure_input call shows as its card while the workspace has the card's question; otherwise (a refusal, another
 * surface) as the tool call it is. */
export function AskSecureInputCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const question = cards?.questions.find(item => item.kind === 'secure-input' && item.secureInput?.callId === block.toolCallId);
  return cards && question?.secureInput ? <SecureInputCard question={question} card={question.secureInput} cards={cards} /> : <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
}

/** A tool call a person's MCP server paused for input (the script's codemode call, or a direct MCP call) shows as the
 * call it is, followed by a card for each of the server's requests, in the order the server asked. */
export function McpElicitationCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const asked = cards?.questions.filter(item => item.kind === 'mcp-elicitation' && item.mcpElicitation?.callId === block.toolCallId).toSorted((left, right) => (left.mcpElicitation?.askedAt ?? '').localeCompare(right.mcpElicitation?.askedAt ?? '')) ?? [];
  const call = <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
  return cards && asked.length ? <div className="flex min-w-0 flex-col gap-2">{call}{asked.map(question => question.mcpElicitation ? <McpElicitationCard key={question.id} question={question} card={question.mcpElicitation} cards={cards} /> : null)}</div> : call;
}

/** An `environment` call that waits, or waited, on a lifecycle approval card shows the card above the call. */
export function EnvironmentCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const question = cards?.questions.find(item => item.kind === 'lifecycle-approval' && item.lifecycle?.callId === block.toolCallId);
  const call = <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
  return cards && question?.lifecycle ? <div className="flex min-w-0 flex-col gap-2"><LifecycleApprovalCard question={question} card={question.lifecycle} cards={cards} />{call}</div> : call;
}
