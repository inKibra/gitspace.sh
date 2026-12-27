# Block documents and comments

Status: slices A–E built (D, the Goal and Change Guide: SIMPLIFICATION 287, 2026-11-17; E, drive docs and the sidebar preview: SIMPLIFICATION 292, 2026-11-17). Decided with the user: one document model for chat turns, the Goal, the Change Guide
and drive docs; comments are the one way a person responds to what an agent wrote; threads reuse chat comments;
requirements stay the agent's to track (the optional acceptance button stays as it is, nothing waits on it); every
Change Guide gets a walkthrough.

## 1. Model

A **document** is something an agent wrote that a person reads: a chat turn, the workspace Goal, a Change Guide
revision, or a drive doc. A document is a sequence of **blocks**: prose (paragraphs, headings, list items, quotes) and
`gitspace-ui`, `svg` and `mermaid` fences, as today. Some documents also have **entities** with ids the system already
keeps: requirements (`requirement:<id>`), journal decisions (`decision:<entryId>`), plan steps (`step:<id>`), Guide
sections (`section:<id>`) and their exhibits (`exhibit:<sectionId>:<path>`), and tool calls (`tool-call:<id>`).

| Document | Id | Lifespan | Comments |
|---|---|---|---|
| Chat turn | conversation id + turn id | fixed once the next input arrives | what the agent wrote since the last message (§4); lock when sent |
| Goal | workspace + goal revision | revised in place (`SpaceContextDO.putGoal`) | stay open across turns |
| Change Guide | workspace + guide revision | immutable revisions (`putChangeGuide`) | stay open; carry forward unchanged sections |
| Drive doc | drive path + content hash | versioned files | stay open; outdated when the file changes |

**No storage migration.** Goal, Guide, journal and plan keep their tables in `SpaceContextDO` and their writers and
readers. "Block document" is how they are drawn and anchored: the renderer walks the record's fields and Markdown into
blocks, gives every block an id, and draws the entities as typed blocks (`Requirement`, `Decision`, `Evidence`,
`GuideSection`, exhibits). Agents keep writing through `space_goal`, `space_guide` and `space_journal`.

## 2. Block ids

- **Fenced blocks:** an element may carry `id` (1–64 characters, unique within its document; the validator checks
  uniqueness per Markdown field and per document). `BlockRef { id }` draws another block of the same document; a
  reference may name another document as `<document>#<id>` (a chat turn's block shown in the Guide).
- **Prose blocks:** no stored id. Their anchor is a text-quote selector (below), so rewording elsewhere never moves it.
- **Entities:** their existing ids.

## 3. Comment anchors

```ts
type CommentAnchor = {
  document:
    | { kind: 'turn'; conversationId: string; turnId: string }
    | { kind: 'goal'; revision: number }
    | { kind: 'guide'; revision: number }
    | { kind: 'drive'; path: string; hash: string };
  target:
    | { kind: 'block'; id: string }                                    // a fenced block with an id
    | { kind: 'item'; block: string; path: string; label: string }     // a row, step, line or frame inside a block
    | { kind: 'entity'; ref: string }                                  // requirement:…, section:…, tool-call:…
    | { kind: 'text'; within: string | null; exact: string; prefix: string; suffix: string } // selection or paragraph
    | { kind: 'lines'; exhibit: string; side: 'base' | 'head'; start: number; end: number; blobId: string | null }
    | { kind: 'time'; block: string; seconds: number }                 // video or Sequence frame start
    | { kind: 'frame'; block: string; index: number }
    | { kind: 'area'; block: string; area: { x: number; y: number; w: number; h: number }; page?: number; seconds?: number; layout?: number; cutout?: string };
  quote: string;                                                       // what the person saw, ≤ 280 characters
};
```

- `text` is a W3C-style text-quote selector inside `within` (a block id or entity ref, or the whole document). Its
  prefix and suffix (up to 32 characters each) come only from the paragraph, list item, heading or fenced block the
  quote starts and ends in, so editing a neighbouring paragraph never moves or outdates it. It is found again by exact
  match with prefix and suffix under the same bound; when it is gone the comment is **outdated** and shows its quote.
- A comment on a Guide revision carries forward to the next revision when its section's `contentHash` is unchanged;
  otherwise it stays on its revision, shown as outdated on the new one with a link to the old.
- `lines` replaced review threads' `line` and `hunk` anchors. A Guide's exhibits take them as the repository file's own
  comments (§4); those made on a Guide revision before that keep their `exhibit:…` and show under the exhibit.
- `area` is a place on a picture or page, in parts of its width and height from the top left; a point has `w` and `h` 0.
  On a drive file its `block` is `drive`, and it belongs to the version `hash` names. `layout`: the width a web page was
  laid out at. `cutout`: a JPEG in the drive of what is around it, for the agent.
- A reader leaves out a staged comment whose place it doesn't know, and keeps the others. A new kind of place is read one
  release before anything writes it, so going back a release loses nothing.

## 4. Lifecycle (comments live in the transcript)

Comments are transcript things. A sent comment is part of the person's message, and an answer is part of the agent's
message; nothing else stores them, and they exist exactly as long as those messages do (a rewind or a fork that drops
the messages drops the comments with them).

1. **Stage.** A comment is written against an anchor and kept with the composer draft (a durable runtime document, so
   it survives reloads and shows in every tab). Until it is staged, its words and place are kept in the browser it is
   written in; one whose place is not on the screen stands above the message box, to be finished there
   (`written-words.ts`). Staged, it shows as a chip above the composer and a pill in the margin. A
   chat comment goes on what the agent wrote since the newest message from a person (including one that only sends
   staged answers or comments) or the project agent: the **comment window**. Automated inputs (background job, PR or
   CI batch, machine, wake-up and watch notices; the hidden block-fix step) open turns inside the window, not a new
   one, so the agent's replies to them take comments and comments staged before them stay. Before the first such
   message nothing takes comments. The runtime's `commentWindow` (`runtime-core/src/comments.ts`) decides both the
   check on `stageComment` and, published as `window` in the snapshot's `gitspace.comments`, the browser's lock.
2. **Send.** The next message carries every staged comment: the person's text, plus each comment as its quote, note
   and anchor in the structured data the composer already uses for staged choices.
3. **Reply.** The agent answers a comment with a `Reply { comment, … }` block in its message. The reply shows in the
   chat and under the comment in the document.
4. **Follow up.** A further comment on the same anchor is a new staged comment; the document shows the anchor's
   comments and replies in order as its thread.
5. **Lookup.** To draw a document's comments without scanning the whole transcript, the runtime keeps a lookup
   derived from it (comment id → anchor → message, reply → comment). It holds pointers only, is updated as messages
   are stored, is never written to directly, and can be rebuilt from the transcript at any time.
6. **Age.** A chat-turn comment's blocks lock once sent. A Goal, Guide or drive thread has no resolved state: when the
   agent changes the anchored block the thread shows **outdated** next to the change; otherwise it stays with its
   replies, and older threads fold to one line.

Review threads (`inspector_review_*`, `space_review`) are retired: new comments use this layer. Files lists the older
ones never settled, whatever they were on, and a file shows its own beside its comments, to read only
(`inspector/OlderComments.tsx`).

**Notes are comments by people who don't hold the workspace** (docs/TEAMS-DESIGN.md §6). They use the same anchors
(a `turn`, a `drive` or a `repo` document) and the same gestures, labelled "+ Note" on the rows of the comment window, and show in
the margin like comments. They are not transcript things: a note and its person-to-person thread live in the workspace
object (`turn_notes`, `turn_note_replies`), keep the turn they were written on, and reach the agent only when a holder
includes one in a message, as the holder's edited text after "Note from <writer>" (`notesMessage`), before the staged
answers' and comments' lines. One on a file goes as a comment that names its writer (`by`, its id made from the
note's, `noteCommentId`): the agent answers it with a `Reply` like any other, the answer shows at its place, and the
writer gets the notice `note.answered`, whose Show opens the file at the comment (`?note=<id>`).

**Comments on a picture or page** (`account-web/src/viewer/marks.tsx`) are made in the Inspector's viewer: **Comment**,
then a click for a point or a drag for an area; the words are written beside the picture, or under it where the viewer is
narrower than 640 px. Marks are orange with the writer's initial, hollow once answered. Those on another version of the
file are listed without a mark, with **Show that version**. While its comments show, a page is laid out at exactly 1280 or
390 px, so a place is the same on every screen, and marks made at the other width are left out until one is looked at,
which changes the width. A sealed page is asked by message for its size, its scroll and
the words under a place, by a script put before its own (`page-marks.ts`); a page whose policy blocks scripts takes none.

**Comments on a table** (`viewer/item-marks.tsx`) are made the same way: a click marks a cell, a row by its number, or a
column by its name, as an `item` of the entity `drive`: `rows/<n>/<column>`, `rows/<n>`, `columns/<n>`, counted from 0
with the first row under the names. The mark stands in the cell. A value of a JSON file is an `item` too, its `path` the
JSON pointer.

**A PDF's pages** (`viewer/PdfPages.tsx`) take places as a picture does, each with its `page`. The quote is the text in the
place, or the nearest to it, from the page's text layer.

**A recording** (`viewer/Recording.tsx`) takes comments on moments: a sound `time`, a video an `area` with `seconds`, the
whole picture where only the moment is meant, so that its `cutout` can go along. The marks stand on a line under it, and
over a video's picture within a second of their moment.

**Comments on text** (`viewer/CodeText.tsx`), a file's own or the source of a drawn one, are on `lines` of the exhibit
`drive`, side `head`, without a blob id: the drive document names the version. The mark stands under the last line.

**Comments on a repository file** are on the document `repo`: its `path` as Files names it and the head `commit` of its
repository. Its places are `lines` of the exhibit `repo`, side `head` or `base`, with the file's blob id and the lines'
`text` with what stood beside them, or the entity `repo` for the whole file. `findLines`
(`protocol-runtime/src/comments.ts`) says where the lines stand in another version, or what is left of them, or that they
stand nowhere: never on a guess. Files takes them on the file and on both sides of its changes
(`viewer/CodeText.tsx`), and lists apart those on lines not shown and those whose lines are gone (`viewer/standing.ts`).

## 5. Typed blocks

- `Requirement`: title, description (Markdown), status, evidence; drawn from the requirement row. The agent marks it
  done through `space_goal` as today and covers it in the Guide (`requirementIds` on sections, as today). The optional
  acceptance button is unchanged.
- `Decision`: a journal decision entry, with citations and `supersedes`.
- `Evidence`: a reference (commit/blob, artifact hash, run id, review comment) drawn as a link card.
- `GuideSection`, exhibits: the Guide's section and exhibit records; exhibit diffs are computed on read as today.
- `Sequence`, `Image`, `Video`, `CallDiff`, `StateFlow`, `SchemaDiff`, `MetricDelta`, `Timeline`, … join the
  `gitspace-ui` catalog (today they exist only in the private mock).

### Pointing at a picture

An `Image`'s `callouts` are the agent's, not a comment: one to five places in parts of the picture, each with a few
words, held by the block alone. They are numbered as read, from top to bottom, and the viewer shows them at the version
of the file the block shows (`viewer/callouts.tsx`). The agent finds a place by looking at the file; the `gitspace-ui`
reference says how, and to leave out what it can't find.

### Media in messages

A message shows each drive file it embeds as the file was when the message was stored, however often the file is
written again under its name. Embedded means drawn: a Markdown image `![…](drive://…)`, a gitspace-ui `Image`'s or
`Video`'s `src` and a `Video`'s `poster`, in the spec's elements or a `Sequence` frame. A plain link stays live: it opens
the file as it is now.

- **When:** a reply's versions are read in the generation's `afterResponse` hook, before pi stores the reply and before
  any of its tool calls runs, so a call in the same reply writing the file cannot change what the reply shows. A
  person's message is pinned in the commit that takes it.
- **What is kept:** `MediaPinsDoc` (`runtime-core/src/documents.ts`), a rewindable conversation document that forks as
  of the fork point: `{ [driveUrl]: 'sha256:…' }` per message, a person's by its request id, a reply by its model
  message's `timestamp`. A file that does not exist then is not pinned and stays live. Nothing can rebuild it: the
  drive keeps when each version was written, and not which one a message was looking at.
- **Reading:** the transcript reader puts a message's pins on its event (`payload.pins`) and its row (`pins`); the
  page asks `inspector.artifacts.file` for `pins[url]` (or the current version without one), and a pinned image whose
  file has changed since shows an "updated since" mark that opens the file as it is now. Messages from before pins
  stay live.
- **Drive cleanup:** any future removal of drive versions (old manifests' objects, superseded blobs) must keep every
  version a `MediaPinsDoc` of any conversation names, or those messages lose what they showed. The viewer's **What
  changed** reads the old lists too, and ends where they do.

## 6. Change Guide walkthrough

`space_guide.put` takes an optional `walkthrough`: a `Sequence` whose frames are the guide at a glance (`overview`) and
the sections, their diagrams and exhibits by reference, each with a spoken line. The `review-guide-narrator` skill
writes it with every Guide, and gives every section a diagram chosen by what changed (CallDiff, StateFlow or FlowMap,
a numbered StateFlow or Sequence, MetricDelta or Stats, ChangeSet, SchemaDiff); only a section that is purely a list of
decisions goes without one. A put is never refused for lacking them: its result leads with `toAdd`, one line per gap
(the sections without a diagram, a missing walkthrough) saying what to add, so the writer adds them in the same turn
(`guideVisualGaps`). A Guide without one (older revisions, or a writer that ignored the rule) plays a walkthrough built
from it (`builtWalkthrough`): the overview, drawn as the sections in lanes by kind with their files and lines; then
each section's diagram; else, with several exhibits, the section's card (its files, the lines they add and remove or
its slow reads, its callouts) and its key exhibit (the first with ranges, else the first slow read, else the first),
saying the exhibit's note; with one exhibit, that exhibit; with none, the section's card of its callouts or why. An
exhibit frame shows its note and, without ranges, its first 16 lines of changes. A StateFlow in a frame plays its steps
while the frame plays. The player makes the next frames' clips while one plays, and a frame whose clip fails, is
refused or is late shows its line on its reading time with a note that the voice is off. Shares carry the
walkthrough; they still carry no comments.

A guide is written whole once (`put`) and then edited a section at a time: `space_guide.putSection` adds or replaces
one section by id (optionally placed `first`, `last` or `{ after }` a section), `removeSection` and `moveSection`
remove or move one. Each is one new revision at the caller's expected revision, built from the latest revision with
every other section and the intro, captures, map and walkthrough carried over, and stored through the same write as
`put` (`SpaceContextDO.editChangeGuide`), so a large guide never has to be re-sent to fix one section. People's clients
reach the same edits as `inspector.guide.putSection`, `removeSection` and `moveSection`.

## 7. Build order

| Slice | Contents | Depends on |
|---|---|---|
| A. Block foundation | ids, `BlockRef`, required asks as durable questions, `Image`/`Video`, `Sequence`, the explain components in the real catalog and renderers | — |
| B. Chat comments | anchors (§3), staged comments, sending, the derived lookup (§4), `Reply`, locking, the margin; agent instructions | A's ids |
| C. Speech | Speech service row (Cloudflare Aura, voice choice in onboarding and settings), player voice menu, stored clips | — |
| D. Goal and Guide | typed blocks (§5), comments on them, carry-forward, retiring review threads, the walkthrough (§6) | A, B |
| E. Drive docs and sidebar | drive docs drawn as block documents with comments; the sidebar's last-message preview | B, D |

## 8. Open points

- Whether the project agent sees other workspaces' comments (through their transcripts, as it reads history today).
- Media anchors for PDFs (page and region) and images (region): later, same `target` union.
