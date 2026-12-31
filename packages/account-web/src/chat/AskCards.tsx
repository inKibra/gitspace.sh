import { APPROVAL_DECISION, APPROVAL_NOTE, APPROVE, REJECT, askAnswererName, type AskAnswerer, type AskBlock, type ToolCallBlock } from '@gitspace/blocks';
import type { PendingAskAnswer } from '@gitspace/protocol';
import { askAnswerParts, questionClosedAs, questionState, RuntimeApprovalAnswerSchema, type RuntimeApprovalAnswer, type RuntimeQuestion } from '@gitspace/protocol-runtime';
import { AskUserQuestions, Badge, Button, ChatMessage, badgeColors, useShape, type AskUserAnswer } from '@gitspace/ui';
import { Check, Lock01, MessageQuestionCircle } from '@untitledui/icons';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { answerShown } from '@gitspace/protocol-runtime/comments';
import { AgentMessageActions, approveWithDraft, useComposerStaging } from './staging.js';
import { ItemTime } from './time.js';
import { MessageBlockDocument } from '../blocks/BlockDocument.js';
import { CommentMessage } from '../comments/CommentLayer.js';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { LinePartContext } from '../inbox/line-part.js';
import { LifecycleApprovalCard } from '../LifecycleApprovalCard.js';
import { WorkspaceNotes } from '../notes-context.js';
import { CLOSED_REASON, QuestionCardsContext } from '../QuestionCards.js';
import { TakeoverCard } from '../TakeoverCard.js';
import { SecureInputCard } from '../SecureInputCard.js';
import { McpElicitationCard } from '../McpElicitationCard.js';
import { CodemodeApprovalCard } from '../codemode/CodemodeApprovalCard.js';
import { SiteCard } from './SiteCard.js';
import { ToolGroup } from './ToolGroup.js';
import type { ItemInteractionProps, TranscriptItemState } from './TranscriptItemView.js';
import type { TurnTranscriptProps } from './TurnTranscript.js';

function ChosenMark() {
  const shape = useShape();
  return <span role="img" aria-label="Chosen" className="inline-flex size-7 shrink-0 items-center justify-center">
    <span className={`inline-flex size-5 items-center justify-center bg-foreground text-background ${shape.bg}`}><Check width={12} height={12} strokeWidth={2} aria-hidden /></span>
  </span>;
}

/** Who answers in place of the viewer, by first name: the workspace's holders when others hold it, as the note bar in
 * place of the composer has it. Null where the viewer may answer. */
function useAnswerers(): string | null {
  const notes = useContext(WorkspaceNotes);
  return notes?.writing ? new Intl.ListFormat('en', { type: 'conjunction' }).format(notes.holders.map((principalId) => notes.nameOf(principalId).split(/\s+/u)[0] ?? '')) : null;
}

/** Under a card the viewer reads and may not answer: why, and what they can do. */
function OthersAnswer({ answerers }: { answerers: string }) {
  return <p data-others-answer="" className="px-1 text-caption text-muted-foreground">Only {answerers} can answer. Ask for the handle, or leave a note below.</p>;
}

/** Any other card of a question: as it is for the holders and once it ended; while it is open, read only for others. */
function HoldersCard({ question, children }: { question: RuntimeQuestion; children: ReactNode }) {
  const answerers = useAnswerers(), shut = answerers !== null && questionState(question) === 'open';
  return <div className="flex min-w-0 flex-col gap-1.5">
    <div inert={shut} className={shut ? 'opacity-60' : undefined}>{children}</div>
    {shut ? <OthersAnswer answerers={answerers} /> : null}
  </div>;
}

/** What the card asks and of whom, above it: an open one waits for the person, or for the holders (`answerers`); one the
 * project agent or a stack's head answered says which (and for whom); any other says how it ended. A plan has this line
 * only while it waits, in its approval bar, and the line says so itself. */
function AskOrigin({ item, waiting, answerers = null, answeredBy, ended }: { item: AskBlock; waiting: boolean; answerers?: string | null; answeredBy: AskAnswerer | undefined; ended: string }) {
  return <p className="flex min-w-0 flex-wrap items-center gap-2 text-caption text-muted-foreground" data-ask-origin>
    <span className="flex size-5 items-center justify-center rounded-full" style={{ color: badgeColors.orange, background: `color-mix(in oklab, ${badgeColors.orange} 14%, transparent)` }}><MessageQuestionCircle width={12} height={12} strokeWidth={1.75} aria-hidden /></span>
    <span className="text-foreground">{item.kind === 'plan' ? answerers ? `Plan waiting for ${answerers}` : 'Plan waiting for your approval' : item.questions.length > 1 ? 'Questions' : 'Question'}</span>
    <span>asked by the workspace agent</span>
    {item.kind === 'plan' ? null : waiting ? <Badge size="compact" variant="dot" color="orange">Waiting for {answerers ?? 'you'}</Badge> : answeredBy ? <span title={answeredBy.at}>· Answered by {askAnswererName(answeredBy)}{answeredBy.for ? ` for ${answeredBy.for}` : ''}</span> : <span>· {ended}</span>}
  </p>;
}

/**
 * A proposed plan (`prompt`, Markdown) as the agent's message, at the conversation's width and its whole length: its
 * leading Markdown heading is its title, at the display size, and the rest draws as a message's text does, so its
 * blocks act on the workspace and it takes comments while its row is in the comment window. The steps it proposes
 * follow.
 */
function PlanMessage({ item, prompt }: { item: AskBlock; prompt: string }) {
  const heading = /^\s*#{1,6}[ \t]+(.+?)[ \t#]*(?:\n|$)/u.exec(prompt);
  const text = heading ? prompt.slice(heading[0].length) : prompt;
  return <ChatMessage from="assistant" data-plan-message>
    <AgentMessageActions><MessageBlockDocument messageId={item.id} text={text} pending={false}><CommentMessage row={item.id}>
      {heading ? <h2 className="mb-2 text-display font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">{heading[1]}</h2> : null}
      <GitSpaceMarkdown>{text}</GitSpaceMarkdown>
    </CommentMessage></MessageBlockDocument></AgentMessageActions>
    {item.steps?.length ? <ProposedSteps steps={item.steps} /> : null}
  </ChatMessage>;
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
 * options picked marked and (once answered) the rest struck through, written answers in the written row. `ended` says
 * how it ended: answered, or why it closed.
 */
function AnsweredAsk({ item, ended, answered }: { item: AskBlock; ended: string; answered: boolean }) {
  const shape = useShape();
  const title = item.questions.length > 1 ? 'Questions' : 'Question';
  return <section aria-label={`${title}, ${ended}`} className={`relative w-full max-w-[520px] overflow-hidden border border-border bg-card ${shape.container}`}>
    <div className="flex items-center gap-2 px-4 pb-2 pt-3.5 text-[12px] text-muted-foreground sm:px-5 sm:pt-4">
      <span className="inline-flex items-center gap-1.5"><Lock01 width={12} height={12} strokeWidth={1.5} />{title} · {ended}</span>
    </div>
    <div className="flex flex-col gap-4 px-4 pb-3 sm:px-5">
      {item.questions.map((question, index) => {
        const given = question.answer === undefined ? [] : Array.isArray(question.answer) ? question.answer : [question.answer];
        const options = question.options ?? [];
        const written = given.filter((answer) => !options.some((option) => option.id === answer));
        if (question.optional && !given.length) return null;
        return <div key={question.id} className="flex flex-col gap-2">
          {item.questions.length > 1 ? <span className="text-[12px] text-muted-foreground">Question {index + 1} of {item.questions.length}</span> : null}
          <div className="max-h-64 w-full overflow-y-auto text-[14px] leading-relaxed text-foreground"><GitSpaceMarkdown>{question.prompt}</GitSpaceMarkdown></div>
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

/** A staged answer as the card's picks: an ask's chosen options and written text, question by question. */
function stagedPicks(item: AskBlock, answer: unknown): Record<string, AskUserAnswer> {
  const parts = askAnswerParts(answer);
  return Object.fromEntries(item.questions.flatMap((question, index) => {
    const part = parts[index];
    return part ? [[question.id, { questionId: question.id, selectedIds: part.selectedOptions, ...(part.customInput ? { otherText: part.customInput } : {}) }]] : [];
  }));
}

/**
 * An ask card. One that posted a workspace question (`questionId`) shows that question's state: open, the interactive
 * card with Dismiss, where a pick stages the answer for the person's next message, which answers it; the card stays
 * whole with the staged picks marked, and a new pick replaces them. A tool's approval (a machine-attach request, the
 * project agent's batch) is a permission prompt, answered at once. Answered, read only with its stored answer; closed,
 * read only with why. A question not in the snapshot yet was just posted and shows open. A card without one settled by
 * its call's result. `plainPrompt`: the prompts are plain text, shown with their line breaks.
 */
function AskCard({ item, onAnswer, plainPrompt = false, state, onStateChange }: { item: AskBlock; onAnswer?: TurnTranscriptProps['onAnswer']; plainPrompt?: boolean } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const answerers = useAnswerers();
  const staging = useComposerStaging();
  const [local, setLocal] = useState<TranscriptItemState>({});
  const interaction = state ?? local;
  const { submitting = false, error = null } = interaction;
  const update = (patch: Partial<TranscriptItemState>): void => {
    if (onStateChange) onStateChange(patch);
    else setLocal((previous) => ({ ...previous, ...patch }));
  };
  const inLine = useContext(LinePartContext) !== null;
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
    return <HoldersCard question={question}><CodemodeApprovalCard question={question} cards={cards} /></HoldersCard>;
  }
  const stored = question ? questionState(question) : 'open';
  if (question && stored !== 'open') {
    const ended = stored === 'closed' && question.closed ? CLOSED_REASON[questionClosedAs(question.closed)] : 'answered';
    return <div className="flex min-w-0 flex-col gap-1.5"><AskOrigin item={item} waiting={false} answeredBy={question.answeredBy} ended={ended} /><AnsweredAsk item={stored === 'answered' ? { ...item, questions: storedAnswers(item, question) } : item} ended={ended} answered={stored === 'answered'} /></div>;
  }
  if (questionId === undefined && item.status !== 'pending') return <div className="flex min-w-0 flex-col gap-1.5"><AskOrigin item={item} waiting={false} answeredBy={item.answeredBy} ended={item.status} /><AnsweredAsk item={item} ended={item.status} answered={item.status === 'answered'} /></div>;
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
      await staging.stageAnswer(questionId, answers.map((entry) => ({ id: entry.id, selectedOptions: [...entry.selectedOptions], customInput: entry.customInput })));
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
  // The picks shown: the ones being made, else the staged answer's, else what the card was asked with.
  const picks = interaction.answers ?? (staged ? stagedPicks(item, staged.answer) : Object.fromEntries(item.questions.flatMap((question) => question.answer === undefined ? [] : [[question.id, { questionId: question.id, selectedIds: Array.isArray(question.answer) ? question.answer : [question.answer] }]])));
  return <div className={`flex min-w-0 flex-col gap-3 ${submitting ? 'pointer-events-none opacity-60' : ''}`} aria-busy={submitting || undefined} data-ask-staged={staged ? '' : undefined}>
    <AskOrigin item={item} waiting answerers={answerers} answeredBy={undefined} ended="pending" />
    <div inert={answerers !== null} className={answerers === null ? 'contents' : 'opacity-60'}>
    {/* In a line of the Inbox a question doesn't take the keyboard: the composer is under it. */}
    <AskUserQuestions
      focusFreeText={!inLine}
      questions={item.questions.map((question) => ({
        id: question.id,
        title: question.prompt,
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
      renderTitle={(prompt) => <div className="max-h-80 overflow-y-auto">{plainPrompt ? <p className="whitespace-pre-wrap text-[14px] leading-relaxed text-foreground [overflow-wrap:anywhere]">{prompt}</p> : <GitSpaceMarkdown>{prompt}</GitSpaceMarkdown>}</div>}
    />
    </div>
    {staged ? <span className="flex flex-wrap items-center gap-2 px-1 text-caption"><span className="text-foreground [overflow-wrap:anywhere]">{answerShown(staged.answer)}</span><Badge size="compact" variant="dot" color="amber">staged · in your message</Badge></span> : null}
    {answerers !== null ? <OthersAnswer answerers={answerers} /> : questionId !== undefined && cards ? <>
      {permission ? null : <span className="px-1 text-caption text-muted-foreground">Your answer goes with your next message.</span>}
      <div className="flex justify-end"><Button variant="ghost" size="sm" disabled={submitting} onClick={dismiss}>Dismiss</Button></div>
    </> : null}
    {error ? <p role="alert" className="mt-2 text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
  </div>;
}

/** What a decided plan's line says: the decision, or how its question closed; who answered, when it was not the
 * person; when; and the note that went with the decision. */
interface PlanOutcome { headline: string; color: 'green' | 'red' | 'gray'; detail: string | null; by: AskAnswerer | undefined; at: string | undefined; note: string | null }

/**
 * How a plan was decided, or null while it waits. One that posted a workspace question follows it: its `{ approved,
 * note }` answer, or why it closed (a reply in chat leaves it unapproved for the agent to revise); a question not in
 * the snapshot yet was just posted and waits. One without a question (a call that held its answer) was settled by its
 * call's result, which left the decision and the note on the card's two questions (`planQuestions`).
 */
function planOutcome(item: AskBlock, question: RuntimeQuestion | undefined): PlanOutcome | null {
  const verdict = (approved: boolean | undefined): Pick<PlanOutcome, 'headline' | 'color'> => approved === undefined ? { headline: 'Answered', color: 'gray' } : approved ? { headline: 'Approved', color: 'green' } : { headline: 'Not approved', color: 'red' };
  if (question) {
    if (question.answer === null) {
      if (!question.closed) return null;
      const { reason, at } = question.closed;
      return reason === 'replied' ? { ...verdict(false), detail: CLOSED_REASON.replied, by: undefined, at, note: null } : { headline: CLOSED_REASON[reason], color: 'gray', detail: null, by: undefined, at, note: null };
    }
    const approval = RuntimeApprovalAnswerSchema.safeParse(question.answer);
    return { ...verdict(approval.success ? approval.data.approved : undefined), detail: null, by: question.answeredBy, at: question.answeredAt ?? question.answeredBy?.at, note: approval.success ? approval.data.note : null };
  }
  if (item.questionId !== undefined || item.status === 'pending') return null;
  if (item.status === 'dismissed') return { headline: CLOSED_REASON.dismissed, color: 'gray', detail: null, by: undefined, at: undefined, note: null };
  const given = (id: string): string | undefined => {
    const answer = item.questions.find((entry) => entry.id === id)?.answer;
    return Array.isArray(answer) ? answer[0] : answer;
  };
  const decision = given(APPROVAL_DECISION);
  return { ...verdict(decision === APPROVE ? true : decision === REJECT ? false : undefined), detail: null, by: item.answeredBy, at: item.answeredBy?.at, note: given(APPROVAL_NOTE) ?? null };
}

/**
 * A proposed plan (`propose_plan`): the plan as the agent's message (`PlanMessage`), then one line under it. While the
 * plan waits, the line is its approval bar: Approve plan answers `{ approved: true, note }` at once, the note being the
 * composer's draft when it has text, which then empties; Dismiss closes the question unanswered. Nothing is staged. A
 * message sent instead of approving closes the question as replied: nothing is approved, and the agent revises from the
 * message. Once decided, the line says how (`planOutcome`) and quotes the note. Without a workspace question (a
 * transcript with no question cards) the approval goes through `onAnswer` as the decision question's first option,
 * Approve, and the note.
 */
function PlanView({ item, onAnswer, state, onStateChange }: { item: AskBlock; onAnswer?: TurnTranscriptProps['onAnswer'] } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const answerers = useAnswerers();
  const staging = useComposerStaging();
  const shape = useShape();
  const [local, setLocal] = useState<TranscriptItemState>({});
  const { submitting = false, error = null } = state ?? local;
  const update = (patch: Partial<TranscriptItemState>): void => {
    if (onStateChange) onStateChange(patch);
    else setLocal((previous) => ({ ...previous, ...patch }));
  };
  const { questionId } = item;
  // The question of the card that carries the plan: `planQuestions`' decision, the first.
  const decision = item.questions.find((entry) => entry.id === APPROVAL_DECISION) ?? item.questions[0];
  const message = <PlanMessage item={item} prompt={decision?.prompt ?? ''} />;
  const outcome = planOutcome(item, questionId === undefined ? undefined : cards?.questions.find((entry) => entry.id === questionId));
  if (outcome) return <div className="flex min-w-0 flex-col gap-2" data-plan="decided">
    {message}
    <div className="flex min-w-0 flex-col gap-1 text-caption text-muted-foreground" data-plan-outcome>
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <Badge variant="dot" size="compact" color={outcome.color}>{outcome.headline}{outcome.by ? ` by ${askAnswererName(outcome.by)}${outcome.by.for ? ` for ${outcome.by.for}` : ''}` : ''}</Badge>
        {outcome.detail ? <span>· {outcome.detail}</span> : null}
        {outcome.at ? <><span aria-hidden>·</span><ItemTime at={outcome.at} /></> : null}
      </p>
      {outcome.note ? <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-2 text-body text-foreground [overflow-wrap:anywhere]">{outcome.note}</blockquote> : null}
    </div>
  </div>;
  const send = questionId !== undefined && cards ? async (note: string | null): Promise<void> => {
    const reply: RuntimeApprovalAnswer = { approved: true, note };
    await cards.answer(questionId, reply);
  } : onAnswer && decision ? (note: string | null): Promise<void> => onAnswer(item.questions.map((entry) => ({ id: entry.id, selectedOptions: entry === decision ? [entry.options?.[0]?.id ?? APPROVE] : [], customInput: entry.id === APPROVAL_NOTE ? note : null }))) : undefined;
  const approve = (): void => {
    if (!send || submitting) return;
    update({ submitting: true, error: null });
    void approveWithDraft(staging, send).catch((failure) => {
      update({ submitting: false, error: rpcErrorMessage(failure, 'Approve plan') });
    });
  };
  const dismiss = (): void => {
    if (questionId === undefined || !cards || submitting) return;
    update({ submitting: true, error: null });
    void cards.request({ type: 'dismissQuestion', id: questionId }).catch((failure) => {
      update({ submitting: false, error: rpcErrorMessage(failure, 'Dismiss') });
    });
  };
  return <div className="flex min-w-0 flex-col gap-2" data-plan="waiting">
    {message}
    <div role="group" aria-label="Plan approval" aria-busy={submitting || undefined} className={`flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border border-border bg-card px-3 py-2 ${shape.container} ${submitting ? 'pointer-events-none opacity-60' : ''}`}>
      <AskOrigin item={item} waiting answerers={answerers} answeredBy={undefined} ended="pending" />
      {answerers === null ? <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {questionId !== undefined && cards ? <Button variant="ghost" size="sm" disabled={submitting} onClick={dismiss}>Dismiss</Button> : null}
        {send ? <Button variant="primary" size="sm" disabled={submitting} onClick={approve}>Approve plan</Button> : null}
      </span> : null}
    </div>
    {answerers !== null ? <OthersAnswer answerers={answerers} /> : null}
    {error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
  </div>;
}

/** An agent's question in the conversation: a proposed plan as its message and approval bar (`PlanView`), any other as
 * its question card (`AskCard`). */
export function AskBlockView({ item, onAnswer, plainPrompt, state, onStateChange }: { item: AskBlock; onAnswer?: TurnTranscriptProps['onAnswer']; plainPrompt?: boolean } & ItemInteractionProps) {
  return item.kind === 'plan'
    ? <PlanView item={item} onAnswer={onAnswer} state={state} onStateChange={onStateChange} />
    : <AskCard item={item} onAnswer={onAnswer} plainPrompt={plainPrompt} state={state} onStateChange={onStateChange} />;
}

/** An ask_takeover call shows as its card while the workspace has the card's question; otherwise (a refusal, another
 * surface) as the tool call it is. */
export function AskTakeoverCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const question = cards?.questions.find(item => item.kind === 'takeover' && item.takeover?.callId === block.toolCallId);
  return cards && question?.takeover ? <HoldersCard question={question}><TakeoverCard question={question} card={question.takeover} cards={cards} /></HoldersCard> : <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
}

/** An ask_secure_input call shows as its card while the workspace has the card's question; otherwise (a refusal, another
 * surface) as the tool call it is. */
export function AskSecureInputCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const question = cards?.questions.find(item => item.kind === 'secure-input' && item.secureInput?.callId === block.toolCallId);
  return cards && question?.secureInput ? <HoldersCard question={question}><SecureInputCard question={question} card={question.secureInput} cards={cards} /></HoldersCard> : <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
}

/** An ask_site call shows as its card while the workspace has the card's question; otherwise (a refusal, another surface)
 * as the tool call it is. */
export function AskSiteCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const question = cards?.questions.find(item => item.site?.callId === block.toolCallId);
  return cards?.sites && question?.site ? <HoldersCard question={question}><SiteCard question={question} site={question.site} sites={cards.sites} /></HoldersCard> : <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
}

/** A tool call a person's MCP server paused for input (the script's codemode call, or a direct MCP call) shows as the
 * call it is, followed by a card for each of the server's requests, in the order the server asked. */
export function McpElicitationCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const asked = cards?.questions.filter(item => item.kind === 'mcp-elicitation' && item.mcpElicitation?.callId === block.toolCallId).toSorted((left, right) => (left.mcpElicitation?.askedAt ?? '').localeCompare(right.mcpElicitation?.askedAt ?? '')) ?? [];
  const call = <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
  return cards && asked.length ? <div className="flex min-w-0 flex-col gap-2">{call}{asked.map(question => question.mcpElicitation ? <HoldersCard key={question.id} question={question}><McpElicitationCard question={question} card={question.mcpElicitation} cards={cards} /></HoldersCard> : null)}</div> : call;
}

/** An `environment` call that waits, or waited, on a lifecycle approval card shows the card above the call. */
export function EnvironmentCall({ block, state, onStateChange }: { block: ToolCallBlock } & ItemInteractionProps) {
  const cards = useContext(QuestionCardsContext);
  const question = cards?.questions.find(item => item.kind === 'lifecycle-approval' && item.lifecycle?.callId === block.toolCallId);
  const call = <ToolGroup calls={[{ block, complete: true }]} state={state} onStateChange={onStateChange} />;
  return cards && question?.lifecycle ? <div className="flex min-w-0 flex-col gap-2"><HoldersCard question={question}><LifecycleApprovalCard question={question} card={question.lifecycle} cards={cards} /></HoldersCard>{call}</div> : call;
}
