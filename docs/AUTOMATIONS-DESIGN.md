# Automations: when something happens in a project, do something

> **Status: A0 and A1 built (2026-10-27), A4 built (2026-10-30, not launched); A2 and A3 planned. Decisions from 2026-10-20; subject links, mentions, label triggers and replay decided 2026-10-27; a started workspace's mode and model role decided 2026-10-28.** Decisions from the 2026-10-20 and 2026-10-27 discussions; the UI follows the Oct 17 mock (`packages/account-web/mock-automations.html`, `src/AutomationsMock.tsx`; see SIMPLIFICATION Batch 20 for where it differs from this design).

## 1. Summary

An **automation** belongs to a project: *when* a trigger fires and *only if* its conditions pass, *then* GitSpace sends the event to an agent. Each firing is a **run**, recorded even when it is skipped. Runs execute in the cloud: they message the project agent, an existing workspace, or a new workspace, which attaches a machine only if its work needs one.

Examples: review every pull request into `main`; triage new issues; tell the pull request's workspace when CI fails so its agent fixes it; a nightly dependency audit.

## 2. Scope

In scope (first version):
- triggers: GitHub events, schedules, manual, and watching a repository's releases, tags and deployments (§4a);
- conditions on the event;
- actions: start a workspace for the subject, message the subject's workspace, message the project agent, or ask the project agent to decide;
- trust, loop limits, concurrency, run history;
- project crons become schedule automations (one-time migration);
- automations are defined in the UI.

Out of scope: automations defined in repository files; non-GitHub event sources; automations across projects.

## 3. What exists today

- **Project crons** (`ProjectCronsDO`, `@gitspace/protocol/cron-contract`): a schedule and a prompt sent to the project agent or a given workspace. A run is submitted to the workspace runtime with request id `cron:<run>`, so a lost reply cannot submit twice; runs that wait past the queue limit are withdrawn as "Skipped: workspace busy".
- **The GitHub App** (`GitHubAppDO`): receives signed webhooks and records every delivery (event, action, installation, repository, outcome). A `push` moves the project's origin head; installation events change what it covers; the events automations start on are kept trimmed with the delivery and sent to the automations of every project using the repository (A1).
- **Projects** name their repository (`repositoryReference`); workspaces have a branch and start in Plan, Code, Review or Ship.
- **Cost protection** (SIMPLIFICATION #32): the storage breaker, the watchdog and the spend digest cover every run's objects.

## 4. Concepts

- **Automation:** name, enabled, trigger, conditions and action. Automations start new work; activity on a subject that already has a workspace goes to it through its subject link (below), with no automation.
- **Trigger:** a GitHub event with chosen actions (`pull_request` `opened`/`ready_for_review`/`synchronize`/..., `issues`, `issue_comment`, `pull_request_review`, `push`, `check_suite`), a **label** added to an issue or pull request (the starter automations use `gitspace:plan`, `gitspace:code` and `gitspace:review`, starting a workspace in that mode; `gitspace:ship` starts none, since Ship takes a person), a schedule (a cron expression in UTC), or manual only.
- **Conditions (filters):** each event offers its own filters, at most one of each: a pull request has base branch, head branch, people, bots, draft, labels and changed files; an issue or comment has people, bots and labels; a push has branch, people, bots and changed files; a check suite has branch and conclusion; a review has base branch, people, bots and review state. Branches are *one of* / *not one of* a list, labels *any of* / *none of*, changed files *touch any of* / *touch none of*; values may be patterns (`release/*`, `docs/**`) and are suggested from the repository through the GitHub App. All must pass. The editor reads them back as a sentence ("Runs for pull requests into main, not drafts, from bots except dependabot[bot].").
- **People and bots** (decided 2026-11-13): who wrote an event is two conditions, each in a section of its own in the editor. *People* reads authors whose login does not end in `[bot]`, *Bots* those that do (`coderabbitai[bot]`, `github-actions[bot]`); each is *All* (no condition), *None*, *Only these* or *All except these* a list of logins or patterns, and an author of the other kind, or an event with none (a check suite), passes it. Checks and cards read them as "people: only dana", "no bots", "bots: not github-actions[bot]". Each section suggests the people or bots who wrote the project's last 100 recorded deliveries of the trigger's events (`automations.authors`), with how many each wrote and when last. The single `author` condition these replaced is rewritten in each automations object when it starts: its values split into people and bots (a pattern ending in `*` goes to both); a side *one of* nothing becomes *None*, and a value matching every login of a side (`*`, `*[bot]`) makes *one of* *All* and *none of* *None*.
- **Subject:** what an event is about: a pull request, an issue, or a branch (a commit's or a check's subject is its branch, or the pull requests GitHub names on it).
- **Subject link:** per project, a subject has at most one workspace. A link is made, strongest first:
  1. by a workspace's agent or the project agent, with a tool (link this workspace, or a named one, to a pull request, issue or branch; unlink), or by a person on the workspace (**Link a pull request or issue**);
  2. when GitSpace starts a workspace for the subject (an automation, a label, the project agent);
  3. by branch: a pull request whose head branch is a workspace's branch, and an issue the pull request closes ("Fixes #388").

  A stronger link replaces a weaker one; two workspaces on one branch resolve to the one active most recently, and the run records the choice. A link to a closed workspace reopens it. A workspace started for a subject works on its own branch, named after its mode and subject (`review-pr-1143`, `plan-issue-391`); a start for a subject that already has a workspace is skipped.
- **Linked workspaces get events through automations** (decided 2026-10-27; review bots and PR comments 2026-11-13): *Send to the linked workspace* is an action, either waking its agent or adding a notice that leaves it asleep, and *linked* is a filter. Every project the GitHub App covers gets the default automations, each offered once: when the App is installed, when a project is created on a covered repository, and for projects covered before a default existed, on the next automations overview or delivery, editable and removable like any other: feedback on a linked pull request (reviews, review comments and comments on its conversation, from people and review bots alike) wakes the agent; failed checks on a linked branch wake it; comments mentioning the tenant's bot wake it; merged or closed adds a notice. A default no person changed follows its current definition, and one no longer offered is deleted; a default a person changed or deleted stays as they left it. An event on a linked subject that no automation matches is not sent, and one that several automations send to the same workspace is sent once.
- **The agent's own posts never come back** (decided 2026-11-06, 2026-11-08): agents post on GitHub as the person or as the account's App, so what the person's login or the App posted reaches no workspace through any automation. Every other author's comment, a bot's included, is delivered.
- **Mentions:** the tenant's own bot (`@gitspace-<handle>`, e.g. `@gitspace-bradleat`; there is no shared GitSpace bot). *Mentions the bot* is a filter on comment and review events; the default mentions automation sends the comment to the subject's linked workspace, or to the project agent when it has none, which may start or link one.
- **Action:**
  - *Start a workspace for the subject*: mode (Plan, Code, Review), model role and an instruction; a label trigger can start in the label's mode. The rendered instruction plus the event is the workspace's first message. The workspace's own agent runs it, its first run with the chosen role of the project's inference profile (none chosen: the profile's default role).
  - **Mode and model role, not an agent** (decided 2026-10-28): the action chooses the mode and the model role; it does not choose an agent, since agent definitions describe subagents and a workspace's main agent is its own. The role is set on the new workspace's session as a person switching role sets it, so later runs keep it until someone switches. It must be one of the roles the project's profile offers when the automation is saved (refused naming the roles it offers) and again when the run starts the workspace: a role removed from the profile since fails that run ("Failed: model role reviewer is no longer in the project's inference profile; …"), with no fallback. The run's timeline names the mode and role ("Started workspace review-pr-12 in Review with model role Deep").
- **Instructions** (decided 2026-10-27): plain text with placeholders naming a field of the event, `{{pull_request.html_url}}`, `{{pull_request.base.ref}}`; no helpers. The editor's **Insert a field** lists the chosen event's fields; a placeholder naming a field the event does not have is refused when the automation is saved. Test with a past event shows the rendered instruction.
  - *Send to the linked workspace* (wakes its agent, or a notice), *message a workspace*, or *message the project agent*.
  - **If the agent is busy** (decided 2026-11-14): these three take `when`. `steer`, the default, sends the message into the agent's running turn at its next tool boundary; `queue` waits for that turn to end. For *Send to the linked workspace* it matters only when the message wakes an agent (the linked workspace's, or the project agent's for a subject with none); a notice wakes none. A stored automation without `when` steers. A GitHub event's batch takes later events while its message waits in the workspace's inbox, so a steered batch closes at the running turn's next tool boundary and a queued one when the turn ends; later events open a new batch. The project agent's own `space_workspace start` also steers unless it passes `when: 'queue'`.
  - *Ask the project agent*: the event and its provenance (§6) go to the project agent, which decides with its tools to start a workspace, message one, or skip. For judgement calls ("is this release worth a blog post?"); it costs one agent turn per event.
- **Run:** one event as seen by one automation or by a subject link: the event, which conditions passed, the outcome (started, sent, queued, skipped and why, failed and why) and a timeline. Every event is recorded, skipped ones included.
- **Replay:** **Test with a past event** runs an automation's trigger and conditions against a recorded delivery and shows the run it would make (rendered instruction, target workspace) without acting; **Run it** acts on that event once.

## 4a. Watching a repository (decided 2026-10-30)

A **watch** trigger runs an automation when a repository publishes something: `{ kind: 'watch', repository, on }`.

- **`repository`**: blank means the project's own repository, or its upstream parent when it is a fork. It can also be
  any `owner/name` the account can read, which is how a project follows another project (the GitSpace project
  following `earendil-works/pi`, whose releases publish pi-durable). The automation lives in the project where the work
  happens.
- **`on`**:

  | Watch for | Fires on | Conditions | Fields for the instruction |
  |---|---|---|---|
  | Release | a GitHub Release published | tag (one of / none of, patterns), prerelease, people, bots | `release.tag`, `release.name`, `release.url`, `release.notes`, `release.published_at` |
  | Tag | a new tag | tag | `tag.name`, `tag.commit`, `tag.url` |
  | Deployment | a deployment status | environment, state (`success`, `failure`, `error`, …), people, bots | `deployment.environment`, `deployment.state`, `deployment.sha`, `deployment.ref`, `deployment.url`, `deployment.creator` |

- **How it arrives** depends on the repository. It is the same automation either way, and the editor names the path:

  | Repository | Path | Editor says |
  |---|---|---|
  | Covered by the account's GitHub App, which receives the event | Webhook: `release`, `push` for `refs/tags/*` (already received), `deployment_status` | "Arrives instantly through your GitHub App" |
  | Covered, but the App does not receive the event yet (every App made before 2026-10-30 lacks `release` and the `deployments: read` permission) | Check | "Checked once a day. Turn on Release in your GitHub App's settings for instant delivery." GitHub has no API to change an App's events, and its owner accepts a new permission on each installation. |
  | Public, not covered | Check: the Releases API, tag refs (`git/matching-refs/tags`), or deployments with their statuses | "Checked once a day" |
  | Private, not covered | None | Refused when saved: install the App on it, or choose a public repository. |

- **Check interval:** once a day by default, like every check GitSpace makes on its own, and adjustable per automation
  from 15 minutes to daily. A check uses a token of one of the account's App installations, which can read any public
  repository; an unchanged answer (ETag) costs no rate limit. An account with no App checks anonymously, under GitHub's
  limit per address, and the editor says so.
- **Seen:** the automations object keeps, per automation and repository, the releases, tags (a bounded set of names: tag
  refs are not ordered by time) and deployment statuses it has seen. Creating or switching on a watch records what
  exists then, so it fires only on what comes after; **Run it** acts on the latest once. A release that arrives by both
  paths fires once.
- **Trust:** a watch on another repository runs as trusted: choosing to watch it is trusting what its maintainers
  publish, and the editor says so ("Releases of earendil-works/pi reach the agent as trusted"). An agent's watch
  automation is Proposed like any other (§5a), so a person makes that choice. A watch on the project's own repository
  follows §5: the author or deployment creator must have write access or be on the trust list.
- **Loops** (§6): a release, tag or deployment of a commit a run pushed is caused by that run.
- **The GitSpace project** starts with one watch automation: Release of `inKibra/gitspace.sh` (its upstream parent
  when the project tracks a fork) → message the project agent. The instruction depends on what the project tracks:
  - **Upstream:** offer to launch the release's build, which the release names.
  - **A fork:** offer to merge the tag into the fork's branch in a workspace and open a pull request, then launch it once
    merged.

  `docs/TENANT-RELEASES-DESIGN.md` §5 has the release side.

## 4b. Starting on the board (built 2026-12-24)

A **board** trigger runs an automation when a workspace of the project comes to something on the board:
`{ kind: 'board', on, workspaceIds }`.

- **`on`**: one of the board's states (`{ kind: 'state', states }`, in the words of `WORKSPACE_STATES`) or phases
  (`{ kind: 'phase', phases }`). It is the condition `gitspace_wait_for` waits for (`protocol` `board-watch.ts`): a wait
  is for once, an automation is for every time.
- **`workspaceIds`**: which workspaces, at most 50; null for any of the project's.
- **Once per arrival.** The object that receives every workspace's status and phase (`UserProjectIndexDO`) keeps, per
  automation, which workspaces meet its trigger. A workspace that newly does starts it; one that stays, asks another
  question or sends another message does not. What met it when it was switched on does not start it.
- **Actions:** message the project agent, message one workspace, or a script (`onEvent` gets `{ kind: 'board', workspace,
  at }`, its channel is the workspace). There is no pull request, issue or branch to start a workspace for or send to.
  Instructions may name `{{workspace.name}}`, `{{workspace.id}}`, `{{workspace.url}}`, `{{workspace.state}}`,
  `{{workspace.phase}}` and `{{workspace.waiting_on}}`.
- **Loops.** A change is a run's doing when that run is working in the workspace, or ended there less than a minute
  before, and no person has prompted the workspace since it began; so is a phase its script moved it to. An automation
  never starts on its own run's doing. A change caused by a run the board started is a second hop and is refused by the
  loop guard. Every other wake counts against a webhook's limits, per automation and workspace: 30 s apart, 20 an hour,
  five in a row with no person prompting that workspace (their next prompt clears it). Each refusal is a skipped run that
  says which.
- **Trust and approval** are unchanged: the event is the team's own, and an automation the project agent makes is
  Proposed until a person switches it on.

A script may read the board whatever starts it: `allow.board: 'read'` gives it `ctx.board()`, the open workspaces of its
own project (id, name, phase, state, what each waits on, since when) and of no other. It is off unless granted and is
shown on the approval card. A workspace's Space API cannot have it, since that answers whoever may call it.

`allow.gitspace: { machines: 'read' }` gives it `ctx.gitspace.machines()` in the same way: GitSpace's own computers with
their state, CPU, memory and disk, the team's and those of whoever switched the automation on. Everybody in the project
sees what a script makes of them, so nobody else's own computers are among them.

`allow.gitspace: { workspaces: { projects } }` gives it `ctx.gitspace.workspaces()`: the board's own rows, with goals,
steps, holders and pull requests, and the first lines of the last messages where `lastMessages` is granted. It reads as
whoever switched the automation on, by what they may see at that moment; when that is none of the projects any more, the
run fails and says so, and writes nothing. Of any project but its own it gets names, phases and states only, again
because everybody in the project sees what it makes of them. A Space API's script reads none of this. Its route in
`allow.gitspace.show` answers each reader with what they may see themselves, and nobody but a person.

`allow.gitspace: { act }` gives it `await ctx.gitspace.act(name, input)`: start, message, move, rename, put off or archive a
workspace of the project, as whoever switched the automation on and with their rights then. It moves none into Ship, and a
message is held to the limits of a wake (`BOARD_WAKE_LIMITS`), counted per workspace.

A schedule whose script writes a workspace's values (`allow.data.write`) runs once as soon as it is switched on, then as
planned: what shows the values would be empty until then.

## 5. Trust

Outsiders' text must not reach an agent that has write tools, secrets or your machine.

- An event runs only if its **actor** has write access to the repository (checked through the GitHub App when the event arrives), is on the project's **trust list** (GitHub logins kept in GitSpace), or is an app (decided 2026-11-13): a `<name>[bot]` login is a GitHub App installed on the repository or the repository's own workflows, which someone with admin access chose.
- The actor is the author for an issue or pull request, and the commenter for a comment: a comment on a trusted pull request from an untrusted account is untrusted. Labeling, closing or reopening is the act of whoever did it; a push is the pusher's. A check suite carries only GitHub's result and is not checked, and events GitSpace's own App identity sent are trusted (they reach no workspace, §4).
- An untrusted event matches no automation (decided 2026-10-27: there is no approval step). It appears in recent runs as "Skipped: author not trusted"; to let that author's events run, add them to the trust list.
- Schedules and manual runs are trusted.

## 5a. Agents and automations (decided 2026-10-27)

- The project agent manages automations with its own tools (below). A workspace's agent links and unlinks subjects, and may propose one kind of automation: a script that writes its own workspace's values and neither reaches another workspace nor writes to the drive. A person approves it like any other. For every other automation it asks the project agent, so a workspace an automation started cannot make a chain of them.
- An automation the project agent creates is **Proposed**: it does nothing until a person switches it on. Its card names the agent, its reason and a link to the conversation. An agent's edit to an approved automation is a **Proposed change** beside it: the approved one goes on until a person uses the new version. Turning one off or deleting it needs no approval.
- People act directly, through the web app or the GitSpace MCP server (decided 2026-10-27): the account operations `automations.list`, `create`, `update`, `delete`, `runNow`, `test` and `history` take effect at once, with no Proposed step, because an MCP client acts as the person who connected it. They replace `crons.*` in the account operations and as MCP tools (descriptions and annotations alongside the current ones in `packages/mcp-server`), and the `crons.*` tools are removed in the same cutover. The Proposed step applies only to agents running inside GitSpace.
- Only people (the web app, MCP) change the trust list and the limits (concurrency, daily run cap, rounds per subject). Every automation runs under them, whoever made it.
- A mention of the tenant's bot by a trusted person ("audit dependencies nightly") reaches the project agent, which may propose an automation.
- The project agent's tools: `automations.list`, `automations.propose` (a new automation, or a change to an existing one; both arrive as Proposed), `automations.test` (replay against recent recorded events, §4) and `automations.delete` / switching one off. You ask for an automation in the project agent's conversation like anything else; the page has no separate place to describe one. A proposal carries what was asked, the agent's explanation and its test results (which events would run, which would be skipped and why).

## 6. Loops

Some loops are the point (CI fails, the agent fixes it, pushes, CI runs again); others must be cut (a release triggers a blog post whose publication is itself a release).

- **Provenance.** Every workspace an automation starts works on its own branch. An event is *caused by* run R when it is on R's branch, comes from a commit pushed from it, or is a release or tag whose commit came from it. Events from GitSpace's own App identity are caused by the run that acted. The sender field alone is not enough: agents may push as you.
- **Continuing the same subject** is allowed, up to a cap of rounds per subject per day (5 by default). Past it the run is "Skipped: round limit" and the workspace is told to ask you.
- **Starting a new subject from our own output** is skipped by default ("Skipped: caused by run #123"); an automation can allow it explicitly.
- *Ask the project agent* receives the provenance (caused by run #123, round 3 on this subject) and decides within these limits; it cannot exceed them.
- Every automation has a daily run cap (50 by default).

## 7. Execution

- Runs execute in the cloud runtime: the project agent, an existing workspace, or a new workspace. A workspace that needs a machine (a build, a browser on your Chrome) attaches one as usual.
- **Concurrency:** at most N runs work at once per project (2 by default). A run holds a slot only while its agent works; a workspace waiting for you does not. Further runs queue; a queued run older than 24 hours is skipped.
- **Batches** (decided 2026-11-06; built 2026-11-08 and 2026-11-15, SIMPLIFICATION 186 and 272): GitHub events for one automation, subject and target collect into one run and one message, delivered 90 s after the latest event and at most 10 minutes after the first; an empty review that only wraps comments folds into them. A pull request's batch then settles on the pull request's head commit, read from GitHub through the account's App:
  - **Checks:** check results wait until every check suite GitHub lists for the head commit has completed, and the message lists each suite's result in place of the check events collected. A suite still `queued` with no check runs once the batch went quiet never started (an app not set up for the repository): it is not waited for, and the message names it.
  - **A new push** (`synchronize`) drops the batches' check results for the commit before; a batch left with none is skipped, one with reviews or comments keeps them, and the new commit's check results open a new batch. Check results for an earlier commit than the head are also dropped at delivery.
  - **Review bots:** reviews and comments wait while a review bot works on the head commit: a bot (a `[bot]` login, a `Bot` account, or the app that owns a check run) whose check run or latest commit status there is `queued`, `in_progress` or `pending`, and that reviewed the pull request before, is requested to, or wrote one of the batch's events. A CI app that does not review holds no feedback.
  - A held batch reads GitHub again every 30 s; 10 minutes after its first event it is delivered as it stands. Its timeline says what it waited for ("Waiting for 1 of 2 check suites on abc1234 (Vercel)", "Waited for 2 of 2 check suites on abc1234", "Waited for coderabbitai", "Delivered at the 10-minute limit: …"). A batch whose pull request GitHub cannot be read for is delivered without waiting.
- Submission reuses the cron path: the run's request id makes a submission idempotent.
- **Cost:** no cap per run (decided 2026-10-27); each new workspace is a runtime object plus inference. Runs count toward the storage watchdog and appear in the spend digest; the concurrency limit bounds them.

## 8. Lifecycle

- When the subject closes (pull request merged or closed, issue closed) its workspace gets a notice and stays open.
- An automation-made workspace with no activity for 7 days after its subject closed is closed, and its machine checkout is released.

## 9. Crons are deleted (decided 2026-10-27)

No project has a cron, so nothing migrates: `ProjectCronsDO` is deleted (a `deleted_classes` migration), with `project-crons.ts`, `cron-contract.ts`, the `crons.*` operations and MCP tools, and the Crons page. Cron runs carried read and write scopes that admitted only file and drive tools (no bash, so no builds or tests); automations have no scopes, and the scope machinery in runtime-core (`CronScopeDoc`, generation binding, `authorizeCronTool`) is deleted with them. Request tracking (idempotent submission by request id, status, withdraw, cancel) stays, renamed for automation runs. A run learns that its turn ended from the workspace (as a project agent's `start` does), never by polling.

**Schedules** are five-field cron expressions in UTC (`0 6 * * *`), with presets in the editor (every hour, every day at, every week on, custom), a plain-words readback and the next run time.

## 10. Storage

- `ProjectAutomationsDO` (one per project) replaces `ProjectCronsDO`: automations, runs (the last N per automation), the trust list, per-subject round counts and the subject links. One alarm drives schedules and the queue.
- `GitHubAppDO` keeps recording deliveries and routes each one to the projects whose `repositoryReference` matches the delivery's repository.
- Runs hold their event payload trimmed to the fields conditions and templates read; replay reads the delivery GitHubAppDO recorded.

## 11. UI

A top-level page that replaces Crons in the sidebar, with the project chosen in its header; **All projects** shows the summary and recent runs of every project, and choosing a project shows its automations, links, trust list and runs. The sidebar item shows a count of runs that failed. As the mock: summary (on, working now, queued, failed today), automation cards (when / only if / then, last run), recent runs with a detail dialog (checks and timeline), and the editor (When, Only if, Then with a started workspace's Mode and Model role, instruction). Additions: the trust list; **Test with a past event** in the editor; a workspace's linked pull requests and issues, with **Link a pull request or issue**. The page groups automations into Start work and Sent to linked workspaces (the defaults), and adds a Linked pull requests and issues section (links and how each was made) and a Trusted authors section; at phone width its tables become stacked lists.

## 12. Milestones

| ID | Milestone | Exit criteria |
|---|---|---|
| **A0** | Schedules | `ProjectAutomationsDO`; crons migrated; schedule and manual triggers; message the project agent / a workspace; runs and history; Automations page replaces Crons. |
| **A1** | GitHub events | Deliveries routed to projects; triggers (events and labels) and conditions; start a workspace for the subject; subject links (tool, start, branch); Send to the linked workspace and the default automations; mentions of the tenant's bot; trust; concurrency and queue; replay. Golden test: a trusted PR into `main` starts a Review workspace; an outsider's PR is skipped as not trusted; a PR opened from a workspace's branch links to it and a review comment reaches its agent; `gitspace:plan` on an issue starts a Plan workspace. |
| **A2** | Loops and decisions | Provenance; round and daily caps; *ask the project agent*. Golden test: CI fails on a run's PR, the workspace is told, the fix pushes, CI passes; a release produced by a run does not start a new run. |
| **A3** | Lifecycle | Subject-closed notices; 7-day auto-close and checkout release. |
| **A4** | Watching repositories (built 2026-10-30) | Watch trigger for releases, tags and deployments; webhook where the App receives the event, otherwise a check (daily by default, adjustable); seen records; trust for other repositories; the GitSpace project's release automation. Golden test: a release of a watched public repository starts one run within the interval and never a second; a release on a covered repository arrives by webhook; a fork's GitSpace project is offered the upstream tag as a pull request. Tested in `automations-github.test.ts` (*watch automations*): one run per release whether the check or the webhook sees it first, nothing for releases that existed before; another repository's release reaches only its watch; a fork's watch follows its upstream parent. |

## 13. Open questions

1. Pull requests as the requester: author mode (`docs/GITHUB-INTEGRATION-DESIGN.md` §6) is decided but not built, so every pull request is the bot's; its tenant default and per-project setting need a place in the UI (Settings → GitHub).

Decided since: a started workspace's agent and model (2026-10-28, §4 *Mode and model role, not an agent*).
