# Stacks — Design Doc

How workspaces relate to each other: what a stack is, the phase rule that keeps one in order, the state each member
shows, how the sidebar draws it (step 1), how a stack's head leads its stack (step 2), how archiving a workspace
reorganizes its stack (step 3), and how a head leaves, disbands or collapses its stack (§9).

## 1. Two kinds of relation

A workspace's relations (`WorkspaceRelationsSchema`, `protocol-workspace/src/relations.ts`) are of two kinds.

- **Stacked on** (`stackedOn`) is merge order and branch content: the workspace merges after the one it is stacked on
  and builds on its branch. It is the only relation that constrains anything.
- **Waits on** (`dependsOn`), its reverse **blocks**, and **related to** (`relatedTo`) are planning labels. They never
  block a stack, a phase change or a merge, and stacking never adds them.

`normalizeRelations` keeps the two apart: the stack parent is never also a waits-on. Before this, stacking folded the
parent into `dependsOn`; rows stored that way read back without it (`ProjectAuthorityDO.listWorkspaceRelations`), so no
migration runs.

## 2. Stacks and heads

A stack is a workspace stacked on nothing, its **head**, and every workspace stacked on it directly or through another,
its **members**. The sidebar draws every member one level under the head, depth-first, a fork's branches one after
another (`sidebar/graph.ts` `stackTree`). Workspaces stacked on the same one are in **sibling order**
(`stackSiblingOrder`): furthest phase first (Ship, Review, Code, Plan), then by name, so the member right under a head
is the one that would head the stack next (§8). A head is tagged "head" once it has members. Stack loops are refused on
write (`WORKSPACE_STACK_CYCLE`).

## 3. The phase rule

A workspace is never in a later phase than the workspace it is stacked on (Plan < Code < Review < Ship). A workspace in
Review stays in Review while it fixes review feedback.

| Write | Refused when | Refusal (names the workspace in the way) |
| --- | --- | --- |
| Stack X on Y (`stackOnRefusal`) | X is further along than Y | "X can't stack on Y: X is in Review and Y only in Code. Move Y forward first, or move X back." |
| Move a member (`phaseMoveRefusal`) | past its parent | "X can't move to Review: it is stacked on Y, which is in Code. Move Y forward first, or unstack X." |
| Move a parent (`phaseMoveRefusal`) | back behind a member | "Y can't move to Plan: X is in Code and stacked on it. Move X back first, or unstack it." |

Enforcement points:

- **Relations:** `ProjectAuthorityDO.setWorkspaceRelations` → `resolveWorkspaceRelations`. Every relation write goes
  through it: the person's `workspace.setRelations` RPC, the project agent's `space_workspace setRelations`
  (`changeAgentWorkspace`), and creation from a workspace source (`createCloudWorkspace`, which also checks before it
  records the definition).
- **Phases:** `SpaceAuthorityDO.setWorkspacePhase` against `ProjectAuthorityDO.workspaceStackPhases`. Every phase change
  goes through it: the person's phase control (the `setWorkspacePhase` session command, for any workspace), the agent's
  `space_phase`, and plan approval moving to Code (`session-controls.ts`, `runtime.ts` answer path). Automations change
  phases only through an agent's `space_phase`.
- Only a *new* stack parent is checked. A stack that already breaks the rule (possible only from before it) stays; the
  project view reports it as an `ahead-of-parent` finding and the row says "ahead of its parent". Nothing is forced.
- Archived workspaces weigh nothing in the rule.

Undo needs its own guard: `workspace.setRelations` takes `expected` (the relations the writer last read) and
`setWorkspacePhase` takes `expectedPhase`; a write over a value that changed since is refused, so an Undo never takes
back someone else's change.

## 4. Stack state per member

Each stacked workspace's position against its parent is published in the project view
(`SpaceView.workspaces[].stack.position`, a `StackStatus`), read by `readCloudStackPositions`
(`account-worker/src/cloud-stack-status.ts`) from stored checkpoints and Artifacts history: no runtime opens and no
machine is asked. The same reading answers `workspace.stackStatus`.

| State | Read as |
| --- | --- |
| N behind | `parentAhead`: commits the parent has that the member lacks |
| base rewritten | `baseRewritten`: the parent's history no longer holds the commit the member was built on, and the member's still does |
| merged — restack onto *base* | `parentMerged: 'merged'`: the parent has commits of its own (its tip is past the commit it started from) and the base branch holds its tip. A parent with no commits of its own is contained in the base it came from without having merged |

"Built on" (`builtOn` in the stored comparison) starts as the merge base when a member is first compared on a parent and
moves to each later merge base while the parent's history still holds the earlier one. When the parent's history drops
it (an amend, a rebase) and the member still carries it, the base was rewritten; once the member drops it too (it was
rebased), the current merge base is what it is built on.

Comparisons are kept per workspace by the project (`stack_comparisons`) and reused while the commits and branches they
compared are unchanged, so a view read walks history only after something moved. A member whose position can't be read
(shallow history, a failing object) has none; the view never fails for it.

## 5. Restack

Restack is a hint: it changes what "behind" is measured against and never touches a branch.

- **merged — restack onto *base*:** Restack unstacks the member (`stackedOn: null`, its labels kept). Its Base line
  (`readCloudWorkspaceBase`) then measures against the base branch.
- **base rewritten:** there is no relation to change, so the state is shown and nothing more. Rebasing the branch is the
  agent's optional git step (`StackStatus.instruction` gives the command). A later step could let Restack acknowledge a
  rewrite by moving `builtOn` to the current merge base.

## 6. The sidebar

- A row: what it does (a chip), its project and since when; what it asks or is about; then its last words, "↳ on X", the
  pull request, the stack state ("3 behind", "base rewritten", "merged — restack onto main", "ahead of
  its parent" as a warning), "↑ waits on X" / "↓ blocks Y", and the last-message preview.
- Always by phase (SIMPLIFICATION 765), from Ship down to Plan. Each stack stands whole under its head's phase; a heading
  counts only the workspaces whose own phase matches it, so it agrees with the filters. Filters keep a stack whole while
  any member matches, the rest faded. Within a phase a stack stands where its most urgent member would. A pinned head
  takes its stack along; a pinned member heads what sits on it.
- On the Board, from Plan to Ship side by side, a stack is a pile in its head's column until it is unfolded (`stood`):
  the head's card, under it the cards of the members that need somebody, and the others in the tray of §9. Unfolded, all
  stand under the head as cards. A member in another phase than its head says which.
- Stack on…, Remove from stack, Restack, Waits on… and Related to… pick in the list itself: a mode bar takes the nav
  slot, rows show refusals with reasons and rings, a stack applies on click (or a drop) with a landing preview, and
  waits-on and related are a draft that Done applies. Each change shows an Undo toast.
- A head's menu adds Leave the stack…, Disband the stack and Collapse the stack (§9).
- The phase controls (row menu and the pane header) list every phase and say why a refused one is refused before it is
  chosen.
- The Relations card has a Stack section (Stacked on, Stacked on this) and a Planning labels section (Waits on, Blocks,
  Related to).

## 7. A head leads its stack (step 2)

A stack's head leads its stack with the project agent's existing tools, scoped to the stack. No tool is new.

- **Head:** a workspace stacked on nothing with at least one open (not archived, not deleting) workspace stacked on it,
  directly or through another. **Its stack:** every open workspace whose stack chain reaches it, a chain through an
  archived workspace included. **A member** is any stacked workspace; it keeps a workspace agent's abilities (`list`,
  `board`, `status`, its own questions, the Base line). **The project agent** (the base workspace) keeps everything.
- `ProjectAuthorityDO.workspaceStackRole(id)` answers who a workspace is, from relation rows and definitions, at every
  call: its name, what it is stacked on, and the members of the stack it heads in stack order (`stackBelow`, the
  sidebar's own order, now in `protocol-workspace` and shared with `sidebar/graph.ts`).

### Who instructs whom

`space_workspace start`, `questions` and `answer` (`runtime-services.ts`, `leader`):

| Caller | Target | Result |
| --- | --- | --- |
| The project agent | any workspace | allowed, as before |
| A head | a member of its stack | allowed |
| A head | any other workspace | "Billing export can't start Zeta: Zeta isn't in your stack. …" |
| A member | any workspace | "Ledger can't start Invoices: members don't instruct other workspaces. …" |
| A workspace in no stack | any workspace | "Search index can't start Invoices: only a stack's head can instruct its members, …" |

Instructions so only flow down a stack: the project agent is no workspace's target, members instruct no one, and a head
reaches only workspaces stacked on it, none of which can instruct it back. No chain of starts and answers returns to the
workspace that began it, so agents can't keep each other going in a loop without a person. Automations stay the project
agent's.

### Reports go to the starter

The watch a start arms (`ProjectWatch`, `project-watch.ts`) records who sent the instruction (`from`: the base workspace
or the head; watches armed before this have none and are the project agent's). The watched turn's report goes to that
workspace's runtime (`account-runtime-host.ts` → `SpaceAuthorityDO.runtimeWorkspaceReport`, no longer base-only) with the
same text and the same `quiet`/`wake`: `wake` starts the receiver's turn from its own alarm, never inside the report
call, so the subrequest-depth rule holds for heads too. A newer instruction, from either, replaces the watch. The
instruction reads "Instruction from Billing export, the head of your stack:" where the project agent's reads
"Instruction from the project agent:".

### Answers on the head's card

A head's `answer` posts the same approval card (`project-answers.ts`) in its own conversation; the card keeps who answers
(`by`, `AskAnswerSource` in `@gitspace/blocks`) and says "Billing export (stack head) asks to answer this question for
you". Approved, each answer is recorded as `answeredBy: { by: 'stack-head', workspaceId, name, at, for }`; the member's
chat card reads "Answered by Billing export (stack head) for Ada" (`AskCards.tsx`, `askAnswererName`), the asking agent
hears "Billing export, the head of your stack, answered your question … for Ada", and a later answer is refused "(by
Billing export (stack head))".

### The stack board

A head's turns start with a stack board, by the project board's logic (`boardForTurn`, `ProjectBoardDoc`,
`BOARD_CHANGES_CHARACTERS`, `boardAfterCompaction`): a full board first, after a compaction and when the changes would
pass the budget, otherwise the lines that changed. Its rows (`stackBoard` in `runtime-services.ts`) are the stack's
members only, in stack order, each line also carrying what it is stacked on and its stack state from the step 1 position
(`readCloudStackPositions` for the members and their parents):

```
Stack board, 2026-11-19 10:00:00 UTC (2 workspaces):
- Ledger (ledger) · on Billing export · 3 behind · code · idle · since 09:40
- Invoices (invoices) · on Ledger · base rewritten · parent merged · plan · working · since 09:52
```

- A workspace that stops being a head (unstacked, merged, its members archived) reads null: no board, and its board
  state starts over, so once it heads a stack again its next turn gets a full board.
- `STACK_BOARD_INSTRUCTION` joins a head's instructions while its board state holds members. The sections render before
  the turn's board is read, so the sentence arrives from the second request of its first turn as head and leaves on the
  turn after it stops; the board message itself says what it is.
- A head also keeps its Base line, after the board.
- The project agent's board is unchanged except its order: stack by stack in the sidebar's order (`stackTree` over the
  open workspaces in `readProjectWorkspaces`), one line per workspace. `space_workspace list` reads the same order.

### When a head has members sync

The `space-chain` skill says it: a member syncs when it enters Review or before it ships, or when its Base line shows
files overlapping its own changes, and never mid-turn (queued). The head syncs itself first. Members in Plan, or in Code
without overlapping files, are left alone.

## 8. Archiving reorganizes a stack (step 3)

Archiving a workspace never leaves it the parent of an open one. In the same write that records it archived
(`ProjectAuthorityDO.commitWorkspaceLifecycle` → `restackArchived`, computed by `archiveRestack` in
`protocol-workspace`), the open workspaces stacked on it directly move; those stacked on them stay where they are.
GitSpace does no merging and asks nothing first.

| Archived | Its members move | Example |
| --- | --- | --- |
| A head (stacked on nothing, or on a workspace no longer open) | The first in sibling order is promoted: stacked on nothing, measured against the base branch, the new head (leader tools, stack board). The others move onto it | Billing export archived: "Billing emails is the head now; Billing docs is on it" |
| A member | Each moves onto its parent, in sibling order | Invoices archived: "Refunds and Receipts are on Ledger now" |
| A workspace nothing open is stacked on | Nothing changes | |

**The phase rule after a move.** Siblings are ordered furthest phase first, so the promoted head is at least as far
along as each sibling moved onto it, and a member is never further along than its old parent, which is no further along
than its own parent. The one case left is a stack that broke the rule before it (only possible from before the rule):
a workspace further along than its new parent is stacked on nothing instead, never ahead of a parent. Its own members
stay on it.

Every archive reorganizes, the person's and an MCP client's alike (agents have no archive tool): all of them run
`workspace.archive` (`runWorkspaceArchive` → `SpaceAuthorityDO.archiveWorkspace` → `commitWorkspaceLifecycle`). The
same write records the moves on the archive operation as its `restack` (`{ moved, kept }`, each move
`{ workspaceId, from, to }`), which `project.operation`, the project's operation list and the account directory carry.
A moved workspace is compared with its new parent from scratch (a stored comparison keys on its parent).

### The pill and Undo

Archive from the sidebar reports in the stack pill at once, "Archiving Billing export…", with Undo. When the archive
operation ends, the project's relations are read again (`useProjectGraphs` `refresh`), so the rows already show the
moves, and the pill says what moved, from its `restack`: "Billing export archived. Billing emails is the head now;
Billing docs is on it." A promoted workspace with anything stacked on it after the moves (its own members included) is
"the head now"; one with nothing is "at the top level now". A failed archive shows its error instead. Undo lives as
long as the pill (each rewrite starts its time over); its result is reported the same way, after the same read.

Undo puts it back: `workspace.restore` with `undoArchive` (the archive operation's id). The restore queues behind the
archive when that still runs (`queueOperation`'s `after`), so an Undo clicked before the archive ended waits for it, and
then:

1. restores the workspace, as Restore does;
2. puts back the archive's moves, newest first, in one write (`ProjectAuthorityDO.undoArchiveRestack`): only a workspace
   still stacked where the archive put it moves back (compare-and-set, as the picker's Undo), through the same checks as
   any relation write. One moved, archived or deleted since, or refused by the phase rule or a stack loop, stays,
   recorded in `kept` with why.

The pill then says "Billing export restored" or "Billing export restored. Not put back: Billing docs was moved since."
Restoring later from Archived brings the workspace back alone: it keeps what it was stacked on, and its old members stay
where the archive put them.

## 9. Leaving, disbanding and collapsing a stack

A head's menu offers three more items while it heads a stack (§7: stacked on nothing, with an open member):
**Leave the stack…**, **Disband the stack** and **Collapse the stack** (Expand once collapsed). Members and workspaces
in no stack have none of them. Leave and Disband are a person's sidebar actions; agents' `space_workspace` has neither.

### Leave the stack

Leave opens the list's picker (§6) with "Who heads Billing export's stack next?" in the mode bar.

- Every open member of the stack is a choice, a member of a member included. The member archiving would promote (the
  first of the head's direct members in sibling order, §8) is marked "next in line".
- Picking X (`leaveStack` in `protocol-workspace`): X is stacked on nothing and heads the stack; the head's other open
  direct members move onto X, in sibling order; every workspace's own members stay on it. The old head stays open,
  stacked on nothing, with nothing stacked on it. Planning labels, branches and phases stay.
- A choice that would put a moved member ahead of X is refused in the picker with the phase rule's reason
  (`leaveStackRefusal`): "Refunds is in Plan; Invoices and Ledger are in Code". A workspace outside the stack reads "not
  in Billing export's stack".
- Hovering a choice previews what moves, on its row and in the mode bar: "heads the stack · Ledger moves onto it".
- The pill: "Billing export left its stack. Invoices is the head now; Ledger is on it.", with Undo.

### Disband the stack

Disband applies at once, with no confirm (`disbandStack`): every open member of the stack, at any depth, is stacked on
nothing; the head already is. Planning labels, branches and phases stay. The pill: "Billing export's stack is
disbanded. Invoices, Ledger and Refunds are at the top level.", with Undo.

### One write each, and Undo

| Procedure | Writes |
| --- | --- |
| `workspace.leaveStack {workspaceId, newHeadId, expected?}` | `ProjectAuthorityDO.changeStack(head, newHead)` |
| `workspace.disbandStack {workspaceId, expected?}` | `ProjectAuthorityDO.changeStack(head, null)` |
| `workspace.undoStackChange {workspaceId, moved}` | `ProjectAuthorityDO.undoStackChange` → `putBack` |

- Each is one write in the project's authority, each move through `resolveWorkspaceRelations` as every relation write
  (§3), and each returns `{ moved, kept }` as an archive's `restack` does (§8).
- Leave refuses a new head the phase rule refuses, naming the members in the way: "Refunds can't head Billing export's
  stack: Refunds is in Plan; Invoices and Ledger are in Code. Move Refunds forward first, or pick another member."
  Nothing is written.
- `expected` is the moves the list computed from what it last read (the same functions, over every workspace of the
  project, archived ones included: `restackItems`). A stack that changed since is refused "Billing export's stack changed
  since; nothing was changed".
- Undo sends back the change's `moved`. In one write, `putBack` (shared with an archive's Undo,
  `undoArchiveRestack`) puts each workspace still stacked where the change put it back, newest move first
  (compare-and-set), through the same checks. One moved, archived or deleted since stays, and the pill says "Not put
  back: Ledger was moved since."
- The project role policy is `workspace.setRelations`'s (`workspace.claim`); each writes a `phase` audit row as a
  relation write does. MCP clients get them as tools (`workspace.leaveStack`, `workspace.disbandStack`,
  `workspace.undoStackChange`).
- `archiveRestack`, `leaveStack` and `disbandStack` share their moves: a head promoted to stacked on nothing first, then
  the others onto it (`handOver`), so no write on the way closes a stack loop.

### Collapse the stack

- A head row has a fold chevron left of its words (`StackFold`, the group heading's chevron), and the menu item
  "Collapse the stack" / "Expand the stack".
- Collapsed, the head row keeps its place and its members' rows give way to a pile under it (`StackPile`): a rounded
  tray with two edges behind it, holding "+N" (the members hidden) and a chip for each member.
- Chips are ordered by status: what needs you first (red, then orange, then blue), then what works (green), then the
  rest (`pileOf`, `PILE_ORDER`). Up to three chips carry a status dot and a name; past three, the first two do and
  the rest are status dots, each named in its title.
- Clicking the tray expands the stack. Clicking a chip opens that workspace and leaves the stack collapsed; its chip is
  ringed while it is open.
- Opening a hidden member any other way (its URL, search, a pill, the board) expands its stack.
- Filters keep the pile whole: chips that match are bright and the rest faded, as rows fade (§6).
- While choosing in the list (Stack on…, Leave…), every stack shows its rows, so no choice sits in a pile. A dragged row
  changes no line of the list: the browser ends a drag whose row moves away.
- The state is this browser's, in `localStorage` (`gitspace.sidebar.collapsedStacks`, `<projectId>/<headId>`). The
  Board keeps the stacks it unfolds, in the same form, in `gitspace.board.openStacks`.
- A workspace with no open member has nothing to collapse: no chevron, no menu item.
