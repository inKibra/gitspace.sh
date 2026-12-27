# Project Environment — Design Doc

> **Status: design, decided 2026-11-28. Not built yet.** The locked visual reference is the mock in
> `packages/account-web/src/teams-mock/` (Project settings › Environment in `flows/env-page.tsx`, machine profiles in
> `settings/machine-profiles.tsx` and `flows/profiles.tsx`, approved scripts in `settings/scripts.tsx` and
> `flows/scripts.tsx`). Examples use the mock's invented team, Crumb & Co. Roles, secrets and the approved-script
> library are defined in `TEAMS-DESIGN.md`; this doc covers how a project describes the environment its agents work in.

Today a repository describes its workspace environment in `.gitspace/`: a `bundle.json` of profiles, checks, values and
secret names, ordered lifecycle scripts run per phase, a services list, and approvals of each script's content. A new
workspace runs an automatic prepare turn. This design replaces that with project configuration held by GitSpace,
machine profiles held by the team, and approved scripts.

## 1. What is removed

- **Per-workspace setup, select and service scripts.**
- **The services list.** Agents start the services they need themselves.
- **Environment profiles and draft environments.**
- **Lifecycle-script approvals.**
- **GitSpace-run checks gating Review.**
- **The automatic prepare turn.** A new workspace waits for the first message.

## 2. Project settings › Environment

Environment is a section of Project settings. It holds:

- **Instructions** ("How to work on this project"), section 3.
- **The machine profiles the project needs**, section 4.
- **The secrets it uses**, each with its rule (who, holding, delivery; see `TEAMS-DESIGN.md` › Secrets).
- **Browser origins and network:** the sites the project's browsers may use and the network destinations allowed.

### Revisions and proposals

- Every change makes a **revision**. The section keeps **revision history with a diff and roll back**.
- **Leads** edit directly, and so do the team's **Owners and Admins** in every project, members of it or not.
  **Any project member can propose a change.** Proposals go to the project's Leads in Needs you.
- A proposal made against an older revision is **re-applied and re-diffed against the current revision** before
  approval. It never silently replaces the current revision.

## 3. Instructions

- **"How to work on this project"**: the text agents read before working in the project.
- **Written by "Set up with an agent"**: an agent inspects the repositories and writes the first Instructions, listing
  the approved scripts to use and, before pushing, the tests CI runs.
- **Edited by Leads, Owners and Admins**, proposed by any member (section 2). There are no team-wide Instructions.
- **Variants**: besides Base (at most 256 KiB), a revision holds optional sections of at most 32 KiB each: one for
  the project agent, one for workspace agents and their subagents, and one per phase (Plan, Code, Review, Ship).
  Base applies everywhere; a section applies to that kind of agent, or while the workspace is in that phase. A
  proposal is re-applied section by section. A save without `variants` (a page from before them, or the import,
  which writes everything into Base) keeps the current revision's.
- **Delivery**: a conversation's system instructions are built on its first request, from the current revision and
  the repository's root instructions at the branch's commit, and stay byte-identical for the rest of the conversation
  (restarts and compactions included), so the prompt cache holds. A revision saved later reaches new conversations
  in full; a running conversation gets it once as a message, "Instructions changed", with the revision's diff
  against the one it started on (a pointer to the Environment page when the diff passes 8 KiB).
  The system instructions hold Base, then the section for the agent's kind: the project agent's (its subagents'
  too) or the workspace agents' (their subagents' too). A phase section comes as a message, "Phase: Review." with
  that phase's section, when a workspace conversation starts and again whenever the workspace moves phase; a phase
  with no section still gets the line. The project agent gets no phase message.

## 4. Machine profiles

A **machine profile** is a team library entry (Settings › Machine profiles) describing what a machine must have for a
kind of work, for example **Web**, **iOS** or **Data**. Each profile has versions, and each version has:

- **checks**, each with an install line;
- **setup and teardown scripts**;
- **a cloud image**.

Approvals (built, not deployed; SIMPLIFICATION 469, 478, 480). A profile's checks and setup run on a machine only for
the version approved there, never because of a workspace's lifecycle hash approval:

- **Leads propose** a new profile or a new version (`machine.profiles.propose`); the proposal waits in the Owners' and
  Admins' Needs you. **Owners and Admins approve** it with a passkey, which saves it as the next version and approves
  it for team machines (Q-F1), or decline it with a reason, which the proposer is told. A proposal written against an
  older version is approved against the current one. An Owner's or Admin's own save also approves the version it
  leaves current for team machines; **Approve for team machines** covers a version saved before.
- **A team machine** runs only the version approved for team machines.
- **A personal machine's owner approves or declines each version** on their machine; an approval takes their passkey
  and covers exactly that version, so each new version waits for them again. They are asked in Needs you when a
  workspace first claims a run there or placement first picks the machine with the version undecided, one row per
  version, never for team machines (Q-F2). The row opens the decision on Settings › Machines.
- **An Owner or Admin can decline** a profile on any machine, with a reason, and lift a decline on a team machine. A
  decline holds across versions until someone allowed approves there again. Decisions are audited, except a personal
  machine owner's own. Declining a profile that is already set up runs no teardown.
- **Readiness:** a machine is ready for a profile only where its current version is approved and its checks passed.
  Settings › Machines, the Machines page and Settings › Machine profiles show each machine's state ("Approved by …",
  "Waits for … to approve it here", "Declined by …: reason") with Approve and Decline for whoever may decide; a
  project's Environment shows why a machine isn't ready and offers **Run setup** only where the version is approved.
- **Placement** and `on: { profile }` dispatch skip machines where the version is declined or undecided.

## 5. Approved scripts

Approved scripts replace lifecycle scripts for anything that needs secrets or must be done the same way each time. The
library, approval scopes (For me, For the project, For the team), versions and Revoke are in `TEAMS-DESIGN.md` ›
Approved scripts. In short:

- An agent **submits** a script through its `script` tool with its body, the secrets it needs by name, typed inputs
  (enums or whole-value patterns, never free text), network destinations (declared, not enforced), the machine profile
  it needs, and the prompts it may ask.
- The approver sees all of it on the approval card. Nobody approves a script that uses a secret they couldn't use
  themselves; a script refused only for that reason can be forwarded to someone who can approve it.
- Agents **run it by name, in the agent's working copy**. The approval covers the body and its whole manifest; files
  it calls are the agent's code, by decision. Secrets go only into that process, and its output is redacted.

### Interactive prompts

A script may declare prompts it asks while running: **code**, **password**, **choice**, or **open-a-link** (for example
an AWS MFA code or an SSO device code). Built, not deployed (SIMPLIFICATION 479); a machine needs the release that
reports `script-prompts`, and older machines are refused with an update message.

- The run's `PATH` starts with a `gitspace` command that does only `gitspace prompt NAME`, `gitspace prompt-link NAME`
  (a device-login command piped into it) and `gitspace unlock NAME` (below), for names the version declares; anything
  else exits 2.
- The run **pauses** and a Needs-you row goes to the answerers: for a holder prompt, the workspace's holders (a bot's
  sponsor in its place); for a scope prompt, the project's members and the Owners. It opens GitSpace's prompt page
  beside the secure-input page; code and password answers take a passkey, choice and link answers a signed-in browser.
  The same row stands over the composer of the workspace the script runs in (`SignInCards`).
- **The answer goes straight to the process** that asked, never into the transcript or to the model, and later echoes
  are redacted. GitSpace records who answered and when, never the answer.
- A decline, or 15 minutes without an answer, stops the process and ends the run as failed.
- **Over MCP**, a task paused on a prompt elicits its page's URL.
- **A login** (SIMPLIFICATION 705): a version may declare `unlocks` (`{name, variables, until}`). `gitspace unlock NAME`
  takes `VARIABLE=value` lines, blacks them out on that machine and gives them to the account, which keeps them for the
  person the run is for as an unlocked secret (`TEAMS-DESIGN.md` › Secrets), until the time `until` names and 12 hours at
  most. That person alone gets the run's prompts, and only a run they answered, or signed in on a page of, unlocks
  anything. A machine needs the release that reports `script-unlock`.

## 6. Secret delivery

Secrets reach work only by the delivery their rule allows (`TEAMS-DESIGN.md` › Secrets):

- **only to approved scripts**, the default for sensitive secrets: the value goes into that script's process only;
- **browser autofill on named sites**: the browser fills the login form; the transcript reads "Filled X on site · value
  not shown";
- **commands once a person unlocks it with a passkey**, for 1 minute to 12 hours, unless an Admin forbids that for the
  secret; never for bots;
- **for a bot's secrets**, the sponsor approves each use with a passkey through Needs you.

There is no network-secret or proxy delivery. Known values are redacted from command output, best effort: values derived
from a secret are not covered.

## 7. Phases and CI

- **Phases are lanes.** Plan, Code, Review and Ship say where a workspace is; a person or its agent moves it.
- **CI is not connected to phases.** GitSpace does not start, wait for or block GitHub CI when a workspace changes phase,
  and a CI result does not move a workspace.
- **Automations can target a lane**: an automation may run only for workspaces in the phases it names, as automations do
  today.

## 8. Importing `.gitspace/`

A repository's existing `.gitspace/`, `AGENTS.md` or `CLAUDE.md` is **imported once, as a proposal**, the first time
someone with a role in the project opens Project settings › Environment, never replacing the current revision directly.
The proposal carries the Instructions text, browser origins and command environment; checks, setup scripts, values and
secret names are listed with it as suggestions, and nothing is made from them. It is read at the base branch of the
project's first repository; with several repositories the proposal names the others as not read. A Lead approves or
declines it in the Environment section like any other proposal (section 2). GitSpace does not read the repository again
on its own; a Lead may run "Import from AGENTS.md or CLAUDE.md" at any time for a new proposal.

## 9. Migration from today's lifecycle

### Today's format

Read from `packages/protocol-environment` and this repository's own `.gitspace/`:

- **`.gitspace/bundle.json`**, `version: 1` (`EnvironmentBundleSchema`):
  - `defaultProfile` and `profiles`, each with `checks`, `secrets` (names), `values` (names) and `notes`. A `base`
    profile is required; a selected profile adds its entries to base's.
  - `checks`: `built-in` (`bun`, `gh`, `git`, `postgres`, `vercel`, `node`) or `command` checks with a label,
    description, `installUrl` and `confirmPrompt`.
  - `values` with a default, description and `required`.
  - `browser.origins`: allowed browser origin patterns.
  - `terminal`: `path` entries and plain `env` values for agent commands, services and terminals.
- **Lifecycle scripts** named `<order>-<name>[.<profile>].sh`, per phase: `cloud/provision`, `machine/prepare`,
  `workspace/materialize`, `workspace/dematerialize`, `cloud/destroy`, plus `checks`. The built-in skill places them
  under `.gitspace/lifecycle/<phase>/`; this repository still has an older `.gitspace/scripts/setup/` and
  `.gitspace/scripts/select/` layout.
- **Approvals** of each execution by hash (`sha256` of kind and command), at project or workspace level, and a
  `policy.automatic` flag.
- **Services** in `.gitspace/services.json` (named ports, supervised by the machine), and in this repository a
  `.gitspace/processes.json` and `.gitspace/events.json`.

### Mapping

| Today | New |
|---|---|
| `profiles[*].notes`, `AGENTS.md`, `CLAUDE.md` | Instructions (proposal) |
| `checks` (built-in and command) | Checks on a machine profile, with an install line from `installUrl` or the command |
| `machine/prepare` scripts | Setup scripts on a machine profile, approved by hash |
| `workspace/materialize` scripts | Instructions text and, where they need secrets, approved scripts submitted by an agent |
| `cloud/provision`, `cloud/destroy` scripts | Approved scripts submitted by an agent |
| `workspace/dematerialize` scripts | Teardown scripts on a machine profile, where they are machine-level; otherwise Instructions |
| `profiles[*].secrets` | The project's secrets, each needing a rule |
| `values` | Values the project asks each holder for (set in My secrets), or project secrets |
| `browser.origins` | Browser origins and network |
| `services.json`, `processes.json` | Removed; mentioned in Instructions so agents start them |
| `services.json` `ingress` routes | Signed callers in the revision (same routes and approval hash; imported) |
| Lifecycle approvals, `policy.automatic` | Removed |
| Environment profiles beyond `base` | Removed; their checks inform which machine profiles the project needs |

### Steps

1. On first open of Project settings › Environment for an existing project, GitSpace reads `.gitspace/`, `AGENTS.md`
   and `CLAUDE.md` from the base branch and creates a proposal using the mapping above.
2. Leads review and approve it. Machine-profile and script entries it suggests go through their own approvals.
3. Once the project has an approved revision, lifecycle runs and the prepare turn stop for its new workspaces.
4. The `.gitspace/` reader, lifecycle runner, lifecycle approvals and the services manager are deleted when no project
   depends on them.

## 10. Open questions

1. `terminal.path` and `terminal.env` in `bundle.json` have no named place in the new Environment section. Do they
   become part of a machine profile, Instructions, or are they dropped?
2. Does `.gitspace/bundle.json` declaring plugins (mentioned in the earlier Teams doc) survive, or is it imported into
   Project settings › Plugins?
3. Are existing workspaces' recorded cloud resources (lifecycle bindings from `cloud/provision`) still destroyed by
   something when a workspace is retired, once `cloud/destroy` scripts are gone?
4. Which mapping rows above are done automatically by the importer and which are left for "Set up with an agent" is not
   decided; the mapping is a proposal of this doc.
5. ~~Whether the importer reads `.gitspace/` again when the repository's copy changes later, or only once.~~ Decided: once,
   at migration (section 8).

## 11. Build order

1. **Environment section** with revisions, diff, roll back and proposals to Leads (with re-apply against the current
   revision).
2. **Instructions** delivered to agents, and "Set up with an agent".
3. **Import** of `.gitspace/`, `AGENTS.md` and `CLAUDE.md` as a proposal.
4. **Machine profiles:** library, approvals, per-machine approve or decline, readiness and Run setup, placement.
   Approvals, per-machine decisions, readiness and placement built, not deployed (SIMPLIFICATION 478, 480; they ship
   together); teardown on decline is not built.
5. **Approved scripts with interactive prompts** (after the library in `TEAMS-DESIGN.md`), including the MCP URL
   elicitation. Built, not deployed (SIMPLIFICATION 470–476, 479).
6. **Stop the prepare turn and lifecycle runs** for projects with an approved revision.
7. **Delete** the lifecycle runner, lifecycle approvals, environment profiles and drafts, and the services manager.
