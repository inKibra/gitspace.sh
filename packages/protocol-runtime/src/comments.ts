// Comments on what an agent wrote (docs/BLOCK-DOCUMENTS-DESIGN.md §3–§4). A person stages a comment against an anchor;
// it waits in the workspace's staged comments (a runtime document) and goes with their next message as a "Comment: …"
// line followed by its data; the agent answers it with a gitspace-ui Reply block naming its id. Comments live in those
// messages only: the runtime's lookup (comment → anchor → message, reply → comment) is derived from the transcript.
// A person's answer to an open question waits beside them (a staged answer) and goes with their next message as an
// "Answer to …" line followed by its data; the runtime records it as the question's answer in the commit that takes
// the message.
import { z } from 'zod';
import { RuntimeApprovalAnswerSchema, RuntimeJsonSchema, askAnswerParts } from './base.js';
import { RuntimeBrowserCommentBoxSchema } from './browser-comments.js';

/** What a comment quotes, as people read it. */
export const COMMENT_QUOTE_MAX = 280;
/** A selection a text anchor finds again: at most this many characters. */
export const COMMENT_EXACT_MAX = 2000;
/** Characters of text kept on each side of a text anchor's selection. */
export const COMMENT_CONTEXT = 32;
export const COMMENT_NOTE_MAX = 4000;
/** Of the lines of a repository file a comment is on, at most this many characters are kept, and of each line. */
const KEPT_LINES_MAX = 4000;
const KEPT_LINE_MAX = 400;
/** Comments staged at once in a workspace. */
export const STAGED_COMMENTS_MAX = 64;

/** `cm-` and 12 hex digits, made by the runtime when the comment is staged. */
export const CommentIdSchema = z.string().regex(/^cm-[0-9a-f]{12}$/u);
const Reference = z.string().min(1).max(512);

/** The document a comment is in: a chat turn (`turnId`, the transcript's turn row id), the workspace Goal at a revision,
 * a Review Guide revision, or a drive doc (a Markdown file of a drive) at a version: `path`, the file's drive URL
 * (`drive://workspace/…`, `drive://base/…`, as the drive lists it), and `hash`, the version's content hash as the drive
 * reports it (`sha256:…`); or a file of the workspace's repositories, `path` as Files names it, at `commit`, the head of
 * its repository then. A conversation's comments go on the turns of its comment window: from the turn of the newest
 * message a person or the project agent sent on (automated inputs open turns inside it); the Goal's, the Guide's and a
 * file's never lock. */
export const CommentDocumentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('turn'), conversationId: z.string().min(1), turnId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('goal'), revision: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal('guide'), revision: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('drive'), path: z.string().min(1).max(4096), hash: z.string().min(1).max(128) }).strict(),
  z.object({ kind: z.literal('repo'), path: z.string().min(1).max(4096), commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u) }).strict(),
]);
export type CommentDocument = z.infer<typeof CommentDocumentSchema>;
/** The documents whose comments stay open across turns. */
export const OPEN_DOCUMENT_KINDS = ['goal', 'guide', 'drive', 'repo'] as const;
export type OpenDocumentKind = (typeof OPEN_DOCUMENT_KINDS)[number];
/** Files of a kind one lookup of comments takes; a page that shows more asks in parts. */
export const COMMENT_LOOKUP_FILES = 256;

/** Lines as they read when they were commented on: their text (its beginning, of many or long ones), and the line above
 * and below, null where the file ends. */
const KeptLinesSchema = z.object({ above: z.string().max(KEPT_LINE_MAX).nullable(), lines: z.string().max(KEPT_LINES_MAX), below: z.string().max(KEPT_LINE_MAX).nullable() }).strict();
export type KeptLines = z.infer<typeof KeptLinesSchema>;

/**
 * Where in its document a comment is. In a chat turn a message is `message:<row id>`, a tool call `tool-call:<row id>`,
 * and a gitspace-ui block `<message row id>#<element id>` (its root element's id), or `<message row id>#@<hash>` for a
 * block whose root has no id. In the Goal and a Review Guide an entity is `requirement:<id>`, `decision:<entry id>`,
 * `section:<id>` or `exhibit:<section id>:<path>`, and a block in one of its Markdown fields `<entity>#<element id>`. A
 * drive doc is the one entity `drive`: a passage is within `drive`, a block `drive#<element id>`. A repository file is
 * the one entity `repo`.
 * `item`: a row, step, line or frame of a block (`path` as `rows/2`, `label` as people read it). `text`: a text-quote
 * selector inside `within` (a message, an entity or a block), found again by `findTextQuote`. `lines`: lines of an
 * exhibit's diff, or of a repository file, on one side, at the file's blob there; a repository file's keep their `text`,
 * by which `findLines` finds them in a later version. `time`: a moment of a video; `frame`: a frame of a Sequence.
 * `area`: a place on a picture or page, in parts of its width and height from the top left (a point has no width and
 * height); on a drive file its block is `drive`, on a repository's `repo`. `page`: the PDF page it is on; `seconds`:
 * the moment of a recording; `layout`: the width in CSS pixels a web page was laid out at, which its places move with;
 * `cutout`: the drive URL of a JPEG of what is around it.
 */
export const CommentTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('block'), id: Reference }).strict(),
  z.object({ kind: z.literal('item'), block: Reference, path: z.string().min(1).max(200), label: z.string().min(1).max(120) }).strict(),
  z.object({ kind: z.literal('entity'), ref: Reference }).strict(),
  z.object({ kind: z.literal('text'), within: Reference.nullable(), exact: z.string().min(1).max(COMMENT_EXACT_MAX), prefix: z.string().max(COMMENT_CONTEXT), suffix: z.string().max(COMMENT_CONTEXT) }).strict(),
  z.object({ kind: z.literal('lines'), exhibit: Reference, side: z.enum(['base', 'head']), start: z.number().int().positive(), end: z.number().int().positive(), blobId: z.string().min(1).max(128).nullable(), text: KeptLinesSchema.optional() }).strict()
    .refine((target) => target.end >= target.start, { message: 'A line range ends at or after its start', path: ['end'] }),
  z.object({ kind: z.literal('time'), block: Reference, seconds: z.number().nonnegative() }).strict(),
  z.object({ kind: z.literal('frame'), block: Reference, index: z.number().int().nonnegative() }).strict(),
  z.object({
    kind: z.literal('area'), block: Reference, area: RuntimeBrowserCommentBoxSchema,
    page: z.number().int().positive().optional(), seconds: z.number().nonnegative().optional(), layout: z.number().int().positive().optional(), cutout: z.string().min(1).max(4096).optional(),
  }).strict(),
]);

/** `quote`: what the person saw where they commented; for an area, the words under it, else the file's name. */
export const CommentAnchorSchema = z.object({ document: CommentDocumentSchema, target: CommentTargetSchema, quote: z.string().max(COMMENT_QUOTE_MAX) }).strict();
export type CommentAnchor = z.infer<typeof CommentAnchorSchema>;
export type CommentTarget = z.infer<typeof CommentTargetSchema>;

export const CommentNoteSchema = z.string().trim().min(1).max(COMMENT_NOTE_MAX);

/** A comment as a message carries it. `by`: the name of who wrote it, a holder or somebody whose note a holder sent on;
 * absent on one made before comments kept it. */
export const SentCommentSchema = z.object({ id: CommentIdSchema, anchor: CommentAnchorSchema, note: CommentNoteSchema, by: z.string().trim().min(1).max(200).optional() }).strict();
export type SentComment = z.infer<typeof SentCommentSchema>;

/** A comment waiting for the person's next message; `deviceId`: the device that staged it. */
export const StagedCommentSchema = SentCommentSchema.extend({ stagedAt: z.iso.datetime(), deviceId: z.string().min(1).nullable() });
export type StagedComment = z.infer<typeof StagedCommentSchema>;

/** A person's answer to an open question as a message carries it: an ask's parts (`{ id, selectedOptions,
 * customInput }` per question it asks), a plan approval's `{ approved, note }`. */
export const SentAnswerSchema = z.object({ questionId: z.string().min(1).max(512), answer: RuntimeJsonSchema }).strict();
export type SentAnswer = z.infer<typeof SentAnswerSchema>;
/** An answer waiting for the person's next message, one per question: staging another answer replaces it. */
export const StagedAnswerSchema = SentAnswerSchema.extend({ stagedAt: z.iso.datetime(), deviceId: z.string().min(1).nullable() });
export type StagedAnswer = z.infer<typeof StagedAnswerSchema>;
/** Answers staged at once in a workspace. */
export const STAGED_ANSWERS_MAX = 32;

/** An answer taken out of the next message because the agent replaced (`replaced`) or withdrew (`withdrawn`) the
 * question it was staged for, whose `prompt` it keeps: it was never sent. It is shown until a person's next message goes,
 * or somebody removes it (`unstageAnswer`). */
export const TakenAnswerSchema = SentAnswerSchema.extend({ prompt: z.string(), why: z.enum(['replaced', 'withdrawn']) });
export type TakenAnswer = z.infer<typeof TakenAnswerSchema>;

/** The staged comments a reader knows: one whose place a later release added is left out, and the others stay. */
const KnownStagedCommentsSchema = z.array(z.unknown()).max(STAGED_COMMENTS_MAX).transform((items) => items.flatMap((item): StagedComment[] => {
  const known = StagedCommentSchema.safeParse(item);
  return known.success ? [known.data] : [];
}));
/** The snapshot's `gitspace.comments` document: the staged comments and answers, oldest first, the answers taken out of
 * the next message (`taken`), the lookup's revision, which moves whenever a sent comment or a reply joins the lookup, and
 * `window`, the turn where the main conversation's comment window starts (null before its first message): rows of that
 * turn and later turns take comments. */
export const CommentsDocumentSchema = z.object({ staged: KnownStagedCommentsSchema, answers: z.array(StagedAnswerSchema).max(STAGED_ANSWERS_MAX).default([]), taken: z.array(TakenAnswerSchema).max(STAGED_ANSWERS_MAX).default([]), lookupRevision: z.number().int().nonnegative(), window: z.string().min(1).nullable().default(null) });
export type CommentsDocument = z.infer<typeof CommentsDocumentSchema>;

/** A sent comment in the lookup: its anchor, and the person's message row that carries it. */
export const CommentPointerSchema = z.object({ id: CommentIdSchema, conversationId: z.string().min(1), message: z.string().min(1), anchor: CommentAnchorSchema });
export type CommentPointer = z.infer<typeof CommentPointerSchema>;
/** An agent message row that answers `comment` with a Reply block. */
export const CommentReplyPointerSchema = z.object({ row: z.string().min(1), comment: CommentIdSchema });
export type CommentReplyPointer = z.infer<typeof CommentReplyPointerSchema>;
/** The lookup's comments on some turns and the replies to them. */
export const CommentLookupSchema = z.object({ comments: z.array(CommentPointerSchema), replies: z.array(CommentReplyPointerSchema) });
export type CommentLookup = z.infer<typeof CommentLookupSchema>;

/** At most `max` characters of `value` on one line. */
export function commentExcerpt(value: string, max: number): string {
  const line = value.replace(/\s+/gu, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** A sent comment's line and its data: the line is what people read, the data what the agent reads. */
const COMMENT_DATA = /^Comment on [^\n]*\n~~~json\n([\s\S]*?)\n~~~$/gmu;
const CommentDataSchema = z.object({ comment: SentCommentSchema });

/** A moment of a recording as people read it: "0:34". */
export function momentLabel(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

/** An area's place as a comment's line says it: "on page 2, at 29% across and 16% down", "from 10% across and 20% down to
 * 40% across and 50% down"; '' for the whole of a picture. */
function areaPlace({ area, page, seconds }: Extract<CommentTarget, { kind: 'area' }>): string {
  const corner = (x: number, y: number): string => `${Math.round(x * 100)}% across and ${Math.round(y * 100)}% down`;
  const whole = area.w === 1 && area.h === 1;
  return [
    ...(page === undefined ? [] : [`on page ${page}`]),
    ...(seconds === undefined ? [] : [`at ${momentLabel(seconds)}`]),
    ...(whole ? [] : [area.w === 0 && area.h === 0 ? `at ${corner(area.x, area.y)}` : `from ${corner(area.x, area.y)} to ${corner(area.x + area.w, area.y + area.h)}`]),
  ].map((place) => `, ${place}`).join('');
}

/** Where in a file a comment is, as its line says it after the file; '' where the quote says enough. */
function filePlace(target: CommentTarget): string {
  switch (target.kind) {
    case 'area': return areaPlace(target);
    case 'time': return `, at ${momentLabel(target.seconds)}`;
    case 'item': return `, ${target.label}`;
    case 'lines': return `${target.start === target.end ? `, line ${target.start}` : `, lines ${target.start} to ${target.end}`}${target.side === 'base' ? ' before the change' : ''}`;
    default: return '';
  }
}

/** The message a send delivers with staged comments: the person's text, then each comment's line and data. A file's
 * comment line names the file and the place in it, and one from somebody else says from whom. */
export function commentsMessage(text: string, comments: readonly SentComment[]): string {
  const lines = comments.map(({ id, note, by, anchor }) => {
    const { document, target, quote } = anchor;
    const where = `${document.kind === 'drive' || document.kind === 'repo' ? ` in ${document.path}${filePlace(target)}` : ''}${by === undefined ? '' : `, from ${commentExcerpt(by, 80)}`}`;
    return `Comment on “${commentExcerpt(quote, 80)}”${where}: ${commentExcerpt(note, 160)}\n~~~json\n${JSON.stringify({ comment: { id, note, ...(by === undefined ? {} : { by }), anchor } }, null, 2)}\n~~~`;
  });
  return [text.trim(), lines.join('\n')].filter(Boolean).join('\n\n');
}

/** Notes a message carries at once. */
export const MESSAGE_NOTES_MAX = 50;
/** A note a holder included in their message (TEAMS-DESIGN §6): the note's id and the text the holder sends for it,
 * their edit of the writer's. */
export const IncludedNoteSchema = z.object({ noteId: z.string().min(1).max(128), text: CommentNoteSchema }).strict();
export type IncludedNote = z.infer<typeof IncludedNoteSchema>;

/** A staged comment as a message names it, with the text that stood in the message box when it was sent: a co-holder may
 * change a staged comment until then. */
export const CarriedCommentSchema = z.object({ id: CommentIdSchema, note: CommentNoteSchema }).strict();
export type CarriedComment = z.infer<typeof CarriedCommentSchema>;

/** The comment a note on a file becomes when a holder sends it on: the agent answers it as any other, and the answer is
 * found from the note. */
export function noteCommentId(noteId: string): string {
  return `cm-${noteId.replace(/^note-/u, '').replaceAll('-', '').slice(0, 12)}`;
}

/** The message a send delivers with included notes, each with the text the holder sends for it: the person's text, then
 * each note's line, "Note from <writer>" and the quote it was left on; then those on files of the drive and of the
 * repositories, as comments from their writers. */
export function notesMessage(text: string, notes: readonly { noteId: string; writer: string; anchor: CommentAnchor | null; text: string }[]): string {
  const lines: string[] = [];
  const onFiles: SentComment[] = [];
  for (const note of notes) {
    const { anchor } = note;
    if (anchor?.document.kind === 'drive' || anchor?.document.kind === 'repo') onFiles.push({ id: noteCommentId(note.noteId), anchor, note: note.text.trim(), by: note.writer.slice(0, 200) });
    else lines.push(`Note from ${note.writer}${note.anchor?.quote ? ` on “${commentExcerpt(note.anchor.quote, 80)}”` : ''}:\n${note.text.trim()}`);
  }
  return commentsMessage([text.trim(), ...lines].filter(Boolean).join('\n\n'), onFiles);
}

/** An answer as people read it: a plan approval's decision and note, an ask's chosen options and written text. */
export function answerShown(answer: unknown): string {
  const approval = RuntimeApprovalAnswerSchema.safeParse(answer);
  if (approval.success) return [approval.data.approved ? 'Approve' : 'Reject', approval.data.note].filter(Boolean).join(' · ');
  return askAnswerParts(answer).map((part) => [...part.selectedOptions, ...part.customInput?.trim() ? [part.customInput.trim()] : []].join('; ')).filter(Boolean).join(' · ');
}

/** The message a send delivers with staged answers: the person's text, then each answer's line (the question's
 * prompt and the answer, as people read them) and data. */
export function answersMessage(text: string, answers: readonly { prompt: string; sent: SentAnswer }[]): string {
  const lines = answers.map(({ prompt, sent }) => `Answer to “${commentExcerpt(prompt, 80)}”: ${commentExcerpt(answerShown(sent.answer), 160)}\n~~~json\n${JSON.stringify({ answer: sent }, null, 2)}\n~~~`);
  return [text.trim(), lines.join('\n')].filter(Boolean).join('\n\n');
}

/** The comments a sent message carries, in order. */
export function messageComments(text: string): SentComment[] {
  const found: SentComment[] = [];
  for (const match of text.matchAll(COMMENT_DATA)) {
    let data: unknown;
    try {
      data = JSON.parse(match[1] ?? '');
    } catch {
      continue;
    }
    const parsed = CommentDataSchema.safeParse(data);
    if (parsed.success) found.push(parsed.data.comment);
  }
  return found;
}

/** The message as people read it above its comments: without the comments' lines and data, which close it. */
export function withoutComments(text: string): string {
  const stripped = text.replace(COMMENT_DATA, (line, data: string) => {
    try {
      return CommentDataSchema.safeParse(JSON.parse(data)).success ? '' : line;
    } catch {
      return line;
    }
  });
  return stripped === text ? text : stripped.trimEnd();
}

/** A text-quote selector: the selected text and up to `COMMENT_CONTEXT` characters on each side, from within the block
 * it starts or ends in. */
export interface TextQuote { exact: string; prefix: string; suffix: string }

/** The selector for `text[start, end)`. `breaks`: the offsets in `text` where a block (a paragraph, list item, heading
 * or fenced block) starts; the prefix starts no earlier than the block `start` is in, the suffix ends no later than the
 * block `end` is in, without the spaces between that block and the next. */
export function textQuoteAt(text: string, start: number, end: number, breaks: readonly number[] = []): TextQuote {
  let from = 0;
  let to = text.length;
  for (const at of breaks) {
    if (at <= start) from = Math.max(from, at);
    else if (at >= end) to = Math.min(to, at);
  }
  while (to > end && text[to - 1] === ' ') to--;
  return { exact: text.slice(start, end), prefix: text.slice(Math.max(from, start - COMMENT_CONTEXT), start), suffix: text.slice(end, Math.min(to, end + COMMENT_CONTEXT)) };
}

/**
 * Where `quote` is in `text`: of the places its exact text appears, the one whose surroundings within their blocks
 * (`breaks`, as for `textQuoteAt`) agree longest with its prefix and suffix (the first on a tie), so text changed
 * elsewhere never moves it. Null when the exact text is gone: the comment is outdated.
 */
export function findTextQuote(text: string, quote: TextQuote, breaks: readonly number[] = []): { start: number; end: number } | null {
  if (!quote.exact) return null;
  let best: { start: number; score: number } | null = null;
  for (let start = text.indexOf(quote.exact); start !== -1; start = text.indexOf(quote.exact, start + 1)) {
    const around = textQuoteAt(text, start, start + quote.exact.length, breaks);
    let before = 0;
    while (before < quote.prefix.length && before < around.prefix.length && around.prefix[around.prefix.length - 1 - before] === quote.prefix[quote.prefix.length - 1 - before]) before++;
    let after = 0;
    while (after < quote.suffix.length && after < around.suffix.length && around.suffix[after] === quote.suffix[after]) after++;
    if (best === null || before + after > best.score) best = { start, score: before + after };
  }
  return best === null ? null : { start: best.start, end: best.start + quote.exact.length };
}

/** Lines `start` to `end` of a file as a comment on them keeps them. */
export function keepLines(file: string, start: number, end: number): KeptLines {
  const all = file.split(/\r?\n/u).map((line) => line.slice(0, KEPT_LINE_MAX));
  let lines = all[start - 1] ?? '';
  for (const line of all.slice(start, end)) {
    if (lines.length + 1 + line.length > KEPT_LINES_MAX) break;
    lines += `\n${line}`;
  }
  return { above: all[start - 2] ?? null, lines, below: all[end] ?? null };
}

/**
 * Where in `file`, another version, the lines `start` to `end` of a comment stand: where they read as they did (`text`),
 * with the line above and below, if that is in one place only. Null otherwise: a comment is never shown on a guess.
 * `sameChange`: the file's change is the one that was commented on, only moved, so the lines are in it: of several places
 * the nearest is theirs, and the lines beside them may differ.
 */
export function findLines(file: string, { start, end, text }: { start: number; end: number; text: KeptLines }, sameChange = false): { start: number; end: number } | null {
  const all = file.split(/\r?\n/u).map((line) => line.slice(0, KEPT_LINE_MAX));
  const kept = text.lines.split('\n');
  const span = end - start;
  const reads: number[] = [];
  for (let at = 0; at + span < all.length; at += 1) if (kept.every((line, index) => all[at + index] === line)) reads.push(at);
  const whole = reads.filter((at) => (all[at - 1] ?? null) === text.above && (all[at + span + 1] ?? null) === text.below);
  const places = sameChange && !whole.length ? reads : whole;
  if (!sameChange && places.length > 1) return null;
  const [found] = places.toSorted((one, other) => Math.abs(one + 1 - start) - Math.abs(other + 1 - start));
  return found === undefined ? null : { start: found + 1, end: found + 1 + span };
}
