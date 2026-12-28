// A person's choices for the agent wait in the composer as chips (decisions, answers, review batches, messages,
// comments) and go with their next message. ComposerStagingProvider is mounted once per open workspace, around the
// conversation and the Inspector, so a block in either stages into the same composer. Sending puts the message's text
// first, then one line per chip ("Decided: …", "Answered: …", "Review batch: …"), and hands the staged decisions to the
// send, which carries them to the workspace: it journals each as a `decision` entry citing the message once the message
// is in the conversation. Comments and answers to the workspace's questions are staged in the workspace (its staged
// comments and answers, comments/CommentLayer.tsx and `stageAnswer`), not here: their chips show what the workspace
// staged, and the send carries them for the workspace to add to the message; it answers the questions as it takes it.
// In a workspace nobody holds an answer waits here instead, and is staged there once the send made the workspace the
// sender's (`take`), so what somebody only tried on goes with nobody else's message.
// So are the workspace notes a holder included (notes.tsx): each chip holds the holder's edit of its note, which the
// workspace keeps as they type, and the send carries the notes and those texts for the account to add as "Note from
// <writer>" lines. A proposed plan is not staged: its Approve plan answers at once, with the composer's draft as the
// approval's note (`draft`).
import { Button } from '@gitspace/ui';
import { questionClosedAs, questionState } from '@gitspace/protocol-runtime';
import { answerShown, answersMessage, commentExcerpt, commentsMessage, notesMessage, type CommentAnchor, type IncludedNote, type SentAnswer, type SentComment, type StagedAnswer, type TakenAnswer } from '@gitspace/protocol-runtime/comments';
import { RuntimeMessageDecisionSchema, type RuntimeMessageDecision } from '@gitspace/protocol-runtime/session-controls';
import { Annotation, CheckCircle, GitPullRequest, InfoCircle, MessageChatCircle, MessageQuestionCircle, StickerSquare, XClose } from '@untitledui/icons';
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ComponentType, type ReactNode, type SVGProps } from 'react';
import { BlockActionsProvider, type BlockActions, type BlockState } from '../blocks/BlockActions.js';
import { CommentLayer } from '../comments/context.js';
import { WorkspaceNotes, type IncludedNoteDraft } from '../notes-context.js';
import { QuestionCardsContext } from '../QuestionCards.js';

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface StagedChip {
  /** One chip per key: staging the same key again replaces the chip in place. */
  key: string;
  /** comment: a staged comment of the workspace; its key is the comment's id. question: the workspace's staged answer
   * to one of its questions; its key is the question's id. note: a workspace note the person included; its key is the
   * note's id. */
  kind: 'decision' | 'answer' | 'review' | 'message' | 'comment' | 'question' | 'note';
  label: string;
  detail?: string;
  /** Sent with the chip's line as JSON when not null. */
  payload: JsonValue;
  /** A note's chip: the text the message carries for it, and how the person changes it. */
  edit?: { text: string; set(text: string): void };
}

/** The block a chip came from, and the key its `/staged/<key>` and `/sent/<key>` state use. */
export interface StagedBlock {
  state: BlockState;
  key: string;
  /** The chip answers the agent's question: once sent, the block's /answered is set too. */
  answers?: boolean;
}

/** A staged answer as a send carries it: the answer, and its question's prompt for the message's line. */
export interface ShownAnswer { prompt: string; sent: SentAnswer }

/** An included note as a send carries it: the note and the text the person sends for it, its writer, and what it is on
 * (`notesMessage`). */
export interface ShownNote extends IncludedNote { writer: string; anchor: CommentAnchor | null }

/** The composer's draft as a card that sends it reads it: its text, and how the composer empties. */
export interface ComposerDraft { text: string; clear(): void }

/** Approves a proposed plan at once through `approve`, the composer's draft its note when it has text. The draft that
 * went empties once it did; text typed since stays. */
export async function approveWithDraft(staging: ComposerStaging | null, approve: (note: string | null) => Promise<void>): Promise<void> {
  const note = staging?.draft.current?.text.trim() || null;
  await approve(note);
  const draft = staging?.draft.current;
  if (draft && note !== null && draft.text.trim() === note) draft.clear();
}

/** What stands in the composer beside its text at one moment: the chips, and the comments, answers and notes the message
 * carries. `waiting`: the answers among them the workspace doesn't have yet. */
export interface ComposerCarried {
  readonly staged: readonly Staged[];
  readonly comments: readonly SentComment[];
  readonly answers: readonly ShownAnswer[];
  readonly notes: readonly ShownNote[];
  readonly waiting: readonly StagedAnswer[];
}

export interface ComposerStaging {
  chips: readonly StagedChip[];
  stage(chip: StagedChip, block?: StagedBlock): void;
  /** Removes the chip; its block shows it as no longer staged. A comment's chip takes the comment back, an answer's
   * chip the answer, and its question's card opens again; a note's chip takes the note back. A taken answer's key hides
   * its note. */
  unstage(key: string): void;
  /** The staged answers to the workspace's open questions. */
  answers: readonly StagedAnswer[];
  /** Answers that left the message unsent because the agent replaced or withdrew their question. */
  taken: readonly TakenAnswer[];
  /** Stages an answer to the workspace's open question `questionId` for the next message, replacing one staged before. */
  stageAnswer(questionId: string, answer: SentAnswer['answer']): Promise<void>;
  /** What stands in the composer now. A send takes it when it is pressed: what a co-holder adds or changes while the
   * message is on its way isn't in it. */
  carries(): ComposerCarried;
  /** The message a send of `text` with `carried` (what stands there now when absent) delivers: the text, the chips'
   * lines, the included notes' lines, the staged answers' lines and data, then the staged comments' lines and data. */
  message(text: string, carried?: ComposerCarried): string;
  /** Sends `text` with `carried` as one message through `send`, with its decisions, comments, answers and notes; once it
   * went, the chips leave the composer and their blocks show them sent. A failed send keeps the chips. */
  deliver(text: string, carried: ComposerCarried, send: (message: string, decisions: RuntimeMessageDecision[], comments: readonly SentComment[], answers: readonly ShownAnswer[], notes: readonly ShownNote[]) => Promise<void>): Promise<void>;
  /** The draft of the workspace's composer, which the composer keeps current while it is mounted (null with none). A
   * proposed plan's Approve plan reads it when pressed: its text is the approval's note. */
  draft: { current: ComposerDraft | null };
  /** Runs before a message leaves the composer: makes a workspace nobody holds the sender's, and rejects, naming who holds
   * it, in one they may not drive; null when nothing stands in the way. */
  take: (() => Promise<void>) | null;
  /** Nobody holds the workspace, and `take` makes it the sender's. */
  free: boolean;
}

const SENT: Record<StagedChip['kind'], string> = { decision: 'Decided', answer: 'Answered', review: 'Review batch', message: 'Message', comment: 'Comment', question: 'Answer', note: 'Note' };
const CHIP: Record<StagedChip['kind'], { label: string; icon: ComponentType<SVGProps<SVGSVGElement>> }> = {
  decision: { label: 'Decision', icon: CheckCircle },
  answer: { label: 'Answer', icon: MessageQuestionCircle },
  review: { label: 'Review batch', icon: GitPullRequest },
  message: { label: 'Message', icon: MessageChatCircle },
  comment: { label: 'Comment', icon: Annotation },
  question: { label: 'Answer', icon: MessageQuestionCircle },
  note: { label: 'Note', icon: StickerSquare },
};
/** Why an answer left the message, as the composer says it. */
const TAKEN: Record<TakenAnswer['why'], string> = {
  replaced: 'The agent replaced this question with a newer one.',
  withdrawn: 'The agent withdrew this question.',
};
const NO_ANSWERS: readonly StagedAnswer[] = [];
const NO_TAKEN: readonly TakenAnswer[] = [];
const NO_NOTES: readonly IncludedNoteDraft[] = [];
const ID = /^[A-Za-z0-9._:-]{1,128}$/u;

function chipHead(chip: StagedChip): string {
  return `${SENT[chip.kind]}: ${chip.label}${chip.detail ? ` (${chip.detail})` : ''}`;
}

/** The message a send delivers: the person's text, then each chip's line, with its payload as JSON when it has one.
 * Comment and note chips have no line here: the workspace adds the comments, the account the notes. */
export function stagedMessage(text: string, chips: readonly StagedChip[]): string {
  const lines = chips.flatMap((chip) => chip.kind === 'comment' || chip.kind === 'note' ? [] : [chip.payload === null ? chipHead(chip) : `${chipHead(chip)}\n~~~json\n${JSON.stringify(chip.payload, null, 2)}\n~~~`]);
  return [text.trim(), lines.join('\n')].filter(Boolean).join('\n\n');
}

/** A staged decision as the send carries it: what was decided (the chip's detail, else its label), the choice, and the
 * guide section its payload names. */
function messageDecision(chip: StagedChip): RuntimeMessageDecision {
  const payload = chip.payload;
  const sectionId = typeof payload === 'object' && payload !== null && !Array.isArray(payload) && 'sectionId' in payload && typeof payload.sectionId === 'string' && ID.test(payload.sectionId) ? payload.sectionId : undefined;
  const detail = chip.detail?.trim().slice(0, 512);
  return RuntimeMessageDecisionSchema.parse({
    title: (detail || chip.label).slice(0, 512),
    ...(detail ? { choice: chip.label.slice(0, 512) } : {}),
    ...(sectionId ? { sectionId } : {}),
    ...(payload === null ? {} : { payload }),
  });
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value === 'object') return Object.values(value).every(isJsonValue);
  return false;
}

interface Staged { chip: StagedChip; block?: StagedBlock }

const ComposerStagingContext = createContext<ComposerStaging | null>(null);

/** `answers`: the workspace's staged answers, and `taken` those taken out (the snapshot's `gitspace.comments`). `take`,
 * `free` as in `ComposerStaging`. */
export function ComposerStagingProvider({ children, answers = NO_ANSWERS, taken = NO_TAKEN, take = null, free = false }: { children: ReactNode; answers?: readonly StagedAnswer[]; taken?: readonly TakenAnswer[]; take?: ComposerStaging['take']; free?: boolean }) {
  const [staged, setStaged] = useState<readonly Staged[]>([]);
  const current = useRef(staged);
  current.current = staged;
  const draft = useRef<ComposerDraft | null>(null);
  // The workspace's staged comments, as the send names them.
  const layer = useContext(CommentLayer);
  const comments = useMemo(() => (layer?.notes ?? []).flatMap((note): SentComment[] => note.state === 'staged' && note.note !== null ? [{ id: note.id, anchor: note.anchor, note: note.note, ...(note.by === undefined ? {} : { by: note.by }) }] : []), [layer?.notes]);
  const latestComments = useRef(comments);
  latestComments.current = comments;
  const remove = layer?.remove;
  // The staged answers to the questions the workspace has, as the send carries them: the workspace's, and those that wait
  // here because nobody holds it.
  const cards = useContext(QuestionCardsContext);
  const request = cards?.request;
  const [held, setHeld] = useState(NO_ANSWERS);
  const waiting = useMemo(() => held.filter(({ questionId }) => cards?.questions.some((question) => question.id === questionId && questionState(question) === 'open')), [held, cards?.questions]);
  const out = useMemo(() => [...taken, ...held.flatMap(({ questionId, answer }): TakenAnswer[] => {
    const question = cards?.questions.find((item) => item.id === questionId), why = question?.closed && questionClosedAs(question.closed);
    return question && (why === 'replaced' || why === 'withdrawn') ? [{ questionId, answer, prompt: question.prompt, why }] : [];
  })], [taken, held, cards?.questions]);
  const latestWaiting = useRef(waiting);
  latestWaiting.current = waiting;
  const latestHeld = useRef(held);
  latestHeld.current = held;
  const every = useMemo(() => waiting.length ? [...answers.filter((answer) => !waiting.some(({ questionId }) => questionId === answer.questionId)), ...waiting] : answers, [answers, waiting]);
  const shown = useMemo(() => every.flatMap((answer): ShownAnswer[] => {
    const question = cards?.questions.find((item) => item.id === answer.questionId);
    return question ? [{ prompt: question.prompt, sent: { questionId: answer.questionId, answer: answer.answer } }] : [];
  }), [every, cards?.questions]);
  const latestAnswers = useRef(shown);
  latestAnswers.current = shown;
  // The workspace notes the person included, with the text they send for each, as the send carries them.
  const workspaceNotes = useContext(WorkspaceNotes);
  const included = workspaceNotes?.included ?? NO_NOTES;
  const notes = useMemo(() => included.map(({ note, writer, text }): ShownNote => ({ noteId: note.noteId, text, writer, anchor: note.anchor })), [included]);
  const latestNotes = useRef(notes);
  latestNotes.current = notes;
  const takeBack = workspaceNotes?.takeBack;
  const setIncludedText = workspaceNotes?.setIncludedText;
  const flushEdits = workspaceNotes?.flushEdits;

  const stage = useCallback((chip: StagedChip, block?: StagedBlock) => {
    const previous = current.current.find((item) => item.chip.key === chip.key);
    if (previous?.block && previous.block.state !== block?.state) previous.block.state.setStaged(previous.block.key, null);
    block?.state.setStaged(block.key, chip.label);
    block?.state.setSent(block.key, null);
    const next = { chip, block };
    current.current = previous ? current.current.map((item) => item === previous ? next : item) : [...current.current, next];
    setStaged(current.current);
  }, []);

  const stageAnswer = useCallback(async (questionId: string, answer: SentAnswer['answer']) => {
    if (!request) throw new Error('Answering is not available here.');
    if (!free) await request({ type: 'stageAnswer', questionId, answer });
    setHeld((current) => [...current.filter((item) => item.questionId !== questionId), ...free ? [{ questionId, answer, stagedAt: new Date().toISOString(), deviceId: null }] : []]);
  }, [request, free]);

  const unstage = useCallback((key: string) => {
    if (remove && latestComments.current.some((comment) => comment.id === key)) { void remove(key); return; }
    if (takeBack && latestNotes.current.some((note) => note.noteId === key)) { void takeBack(key); return; }
    if (latestHeld.current.some(({ questionId }) => questionId === key)) { setHeld((held) => held.filter(({ questionId }) => questionId !== key)); return; }
    if (request && (latestAnswers.current.some((answer) => answer.sent.questionId === key) || taken.some((answer) => answer.questionId === key))) { void request({ type: 'unstageAnswer', questionId: key }); return; }
    const item = current.current.find((candidate) => candidate.chip.key === key);
    if (!item) return;
    item.block?.state.setStaged(item.block.key, null);
    current.current = current.current.filter((candidate) => candidate !== item);
    setStaged(current.current);
  }, [remove, request, takeBack, taken]);

  const carries = useCallback((): ComposerCarried => ({ staged: current.current, comments: latestComments.current, answers: latestAnswers.current, notes: latestNotes.current, waiting: latestWaiting.current }), []);

  const message = useCallback((text: string, carried: ComposerCarried = carries()) => {
    const lines = stagedMessage(text, carried.staged.map((item) => item.chip));
    return commentsMessage(answersMessage(carried.notes.length ? notesMessage(lines, carried.notes) : lines, carried.answers), carried.comments);
  }, [carries]);

  const deliver = useCallback(async (text: string, carried: ComposerCarried, send: (message: string, decisions: RuntimeMessageDecision[], comments: readonly SentComment[], answers: readonly ShownAnswer[], notes: readonly ShownNote[]) => Promise<void>) => {
    const going = carried.staged;
    if (carried.notes.some((note) => !note.text.trim())) throw new Error('A note in your message has no text: write it, or remove the note');
    // The workspace keeps the notes' edits before the message marks the notes sent.
    await flushEdits?.();
    for (const { questionId, answer } of carried.waiting) await request?.({ type: 'stageAnswer', questionId, answer });
    const decisions = going.flatMap((item) => item.chip.kind === 'decision' ? [messageDecision(item.chip)] : []);
    await send(stagedMessage(text, going.map((item) => item.chip)), decisions, carried.comments, carried.answers, carried.notes);
    for (const { chip, block } of going) {
      block?.state.setStaged(block.key, null);
      block?.state.setSent(block.key, chip.label);
      if (block?.answers) block.state.setAnswered(chip.label);
    }
    current.current = current.current.filter((item) => !going.includes(item));
    setStaged(current.current);
    // What the message carried goes, and so do the notes on answers whose question the agent took back meanwhile.
    setHeld((held) => held.filter((answer) => !carried.waiting.includes(answer) && latestWaiting.current.includes(answer)));
  }, [flushEdits, request]);

  const chips = useMemo(() => [
    ...staged.map((item) => item.chip),
    ...shown.map(({ prompt, sent }): StagedChip => ({ key: sent.questionId, kind: 'question', label: commentExcerpt(answerShown(sent.answer), 60), detail: `to “${commentExcerpt(prompt, 40)}”`, payload: null })),
    ...comments.map((comment): StagedChip => ({ key: comment.id, kind: 'comment', label: commentExcerpt(comment.note, 60), detail: `on “${commentExcerpt(comment.anchor.quote, 40)}”`, payload: null })),
    ...notes.map((note): StagedChip => ({
      key: note.noteId, kind: 'note', label: `${note.writer}: ${commentExcerpt(note.text, 60)}`, ...(note.anchor?.quote ? { detail: `on “${commentExcerpt(note.anchor.quote, 40)}”` } : {}), payload: null,
      ...(setIncludedText ? { edit: { text: note.text, set: (text: string) => setIncludedText(note.noteId, text) } } : {}),
    })),
  ], [staged, shown, comments, notes, setIncludedText]);
  const value = useMemo<ComposerStaging>(() => ({ chips, stage, unstage, answers: every, taken: out, stageAnswer, carries, message, deliver, draft, take, free }), [chips, stage, unstage, every, out, stageAnswer, carries, message, deliver, take, free]);
  return <ComposerStagingContext.Provider value={value}>{children}</ComposerStagingContext.Provider>;
}

/** The open workspace's staging; null where no workspace composer is (a shared guide page). */
export function useComposerStaging(): ComposerStaging | null {
  return useContext(ComposerStagingContext);
}

/** The chips above the composer's input, each removable; a note's chip opens a box for the text the message carries
 * for it. Under them, the answers the agent's own change to its question took out, and why. */
export function StagedChips({ staging, disabled }: { staging: ComposerStaging; disabled?: boolean }) {
  const [editing, setEditing] = useState<string | null>(null);
  if (!staging.chips.length && !staging.taken.length) return null;
  const edited = staging.chips.find((chip) => chip.key === editing)?.edit;
  return <div className="flex flex-col gap-1.5">
    {staging.chips.length ? <ul aria-label="Staged in your message" className="flex flex-wrap gap-1.5">{staging.chips.map((chip) => {
      const { label, icon: Icon } = CHIP[chip.kind];
      const face = <>
        <Icon className="shrink-0" width={13} height={13} aria-hidden />
        <strong className="shrink-0 font-medium">{label}</strong>
        <span className="min-w-0 truncate">· {chip.label}</span>
        {chip.detail ? <span className="min-w-0 truncate text-muted-foreground">· {chip.detail}</span> : null}
      </>;
      return <li key={chip.key} aria-label={`${label} ${chip.label}`} className="flex min-w-0 max-w-full items-center gap-1">
        {chip.edit
          ? <button type="button" aria-label={`Edit ${label.toLowerCase()} ${chip.label}`} aria-expanded={editing === chip.key} onClick={() => setEditing((key) => key === chip.key ? null : chip.key)}
              className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-caption hover:bg-hover ${editing === chip.key ? 'border-foreground/40 bg-surface-2' : 'border-border bg-surface-1'}`}>{face}</button>
          : <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border bg-surface-1 px-2 py-1 text-caption">{face}</span>}
        <Button variant="ghost" size="icon-compact" aria-label={`Remove ${label.toLowerCase()} ${chip.label}`} disabled={disabled} onClick={() => staging.unstage(chip.key)}><XClose width={14} height={14} /></Button>
      </li>;
    })}</ul> : null}
    {edited ? <textarea aria-label="What the agent reads for this note" value={edited.text} rows={3} onChange={(event) => edited.set(event.currentTarget.value)}
      className="w-full resize-y rounded-md border border-border bg-surface-2 px-2 py-1 text-caption text-foreground outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]" /> : null}
    {staging.taken.length ? <ul aria-label="Taken out of your message" className="flex flex-col gap-1">{staging.taken.map((answer) => {
      const given = commentExcerpt(answerShown(answer.answer), 60);
      return <li key={answer.questionId} className="flex min-w-0 items-start gap-1.5 text-caption text-muted-foreground">
        <InfoCircle className="mt-0.5 shrink-0" width={13} height={13} aria-hidden />
        <span className="min-w-0 flex-1">{TAKEN[answer.why]} Your answer “{given}” to “{commentExcerpt(answer.prompt, 80)}” is no longer in your message.</span>
        <Button variant="ghost" size="icon-compact" aria-label={`Hide the note about ${given}`} disabled={disabled} onClick={() => staging.unstage(answer.questionId)}><XClose width={14} height={14} /></Button>
      </li>;
    })}</ul> : null}
  </div>;
}

/** What a workspace surface (the chat, the Goal, the Review Guide) does with its blocks' actions. */
export interface WorkspaceBlockActionDeps {
  staging: ComposerStaging | null;
  /** Accepts or reopens a goal requirement at once (`inspector.requirement.setAcceptance`). */
  setAcceptance?: (requirementId: string, accepted: boolean) => Promise<void>;
  openGuideSection?: (sectionId: string) => void;
}

/** Opens the Inspector's Review Guide at a section; null where there is no Inspector. */
export const GuideSectionNavigation = createContext<((sectionId: string) => void) | null>(null);
/** Accepts or reopens a goal requirement of the open workspace; null where a person cannot. */
export const RequirementAcceptance = createContext<((requirementId: string, accepted: boolean) => Promise<void>) | null>(null);

/** Blocks in the agent's chat messages act on the open workspace. */
export function AgentMessageActions({ children }: { children: ReactNode }) {
  const staging = useComposerStaging();
  const openGuideSection = useContext(GuideSectionNavigation);
  const setAcceptance = useContext(RequirementAcceptance);
  const actions = useMemo(() => workspaceBlockActions({ staging, ...(setAcceptance ? { setAcceptance } : {}), ...(openGuideSection ? { openGuideSection } : {}) }), [staging, setAcceptance, openGuideSection]);
  return <BlockActionsProvider actions={actions}>{children}</BlockActionsProvider>;
}

const blockIds = new WeakMap<BlockState, number>();
let blockCount = 0;

/** A block's chip keys are its own: the same key from two blocks makes two chips. */
function chipKey(block: BlockState, key: string): string {
  let id = blockIds.get(block);
  if (id === undefined) {
    blockCount += 1;
    id = blockCount;
    blockIds.set(block, id);
  }
  return `block-${id}:${key}`;
}

/** Choices stage into the composer; sign-offs act at once; links and guide sections open. */
export function workspaceBlockActions({ staging, setAcceptance, openGuideSection }: WorkspaceBlockActionDeps): BlockActions {
  const accept = setAcceptance ? async (id: string, accepted: boolean, block: BlockState, checkedPath?: string | null): Promise<void> => {
    try {
      await setAcceptance(id, accepted);
    } catch (failure) {
      if (checkedPath) block.set(checkedPath, !accepted);
      throw failure;
    }
  } : undefined;
  const put = (block: BlockState, key: string, chip: Omit<StagedChip, 'key'>, answers?: boolean): void => {
    staging?.stage({ ...chip, key: chipKey(block, key) }, { state: block, key, ...(answers ? { answers } : {}) });
  };
  return {
    ...(staging ? {
      stage: async (params, block) => {
        const key = params.key ?? params.kind;
        if (params.kind !== 'requirement') {
          put(block, key, { kind: params.kind, label: params.label, ...(params.detail ? { detail: params.detail } : {}), payload: isJsonValue(params.payload) ? params.payload : null });
          return;
        }
        // Accepting a requirement is a sign-off, not a choice: it is recorded at once.
        const id = typeof params.payload === 'object' && params.payload !== null && 'id' in params.payload && typeof params.payload.id === 'string' ? params.payload.id : null;
        if (!accept || id === null) throw new Error('accepting a requirement needs accept_requirement with the requirement id');
        await accept(id, true, block);
        block.setSent(key, params.label);
      },
      record_decision: (params, block) => put(block, `decision:${params.question}`, { kind: 'decision', label: params.choice, detail: params.question, payload: params.rationale ? { rationale: params.rationale } : null }),
      send_to_agent: (params, block) => put(block, 'message', { kind: 'message', label: params.message, payload: isJsonValue(params.data) ? params.data : null }),
      answer_question: (params, block) => put(block, params.questionId, { kind: 'answer', label: params.label, detail: params.question, payload: { questionId: params.questionId, answer: params.answer } }, true),
    } : {}),
    ...(accept ? { accept_requirement: (params, block) => accept(params.id, params.accepted, block, params.checkedPath) } : {}),
    ...(openGuideSection ? { open_guide_section: (params) => openGuideSection(params.section) } : {}),
    open_url: (params) => {
      const url = URL.canParse(params.url) ? new URL(params.url) : null;
      if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new Error(`${params.url} is not a web link`);
      window.open(url.href, '_blank', 'noopener,noreferrer');
    },
  };
}
