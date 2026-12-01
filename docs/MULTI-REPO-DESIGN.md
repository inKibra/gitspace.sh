# Multi-Repo Projects — Design Doc

> **Status: design, decided 2026-11-28, revised 2026-11-30 (no path migration). Not built yet**, except "Copying
> through a machine" (section 10), which is built and described for reference. The locked visual reference is the mock in
> `packages/account-web/src/teams-mock/` (Project settings › Repositories and the new-project "Connect repositories"
> step in `project-setup.tsx` and `flows/project.tsx`). Examples use the mock's invented team, Crumb & Co.

Today a project has one repository and a workspace is one checkout of it. This design lets a project list several
repositories, keeps each one's sync as it works today, and adds one record that ties their states together.

## 1. Repositories

A project lists several repositories. Each entry has:

- **URL**;
- **subfolder path** in new workspaces;
- **base branch**;
- **how it is reached:** the team's GitHub App, a machine with SSH, or **not reachable**, shown with the fix.

A new project ends with a **"Connect repositories"** step. **Project settings › Repositories → Add** runs the same step.

## 2. Layout

- **Each workspace records where each of its repositories sits** (its mount path), in its state row (section 3). The
  layout belongs to the workspace, not the project.
- **Existing workspaces are one repository at `.`**: they keep today's layout and today's storage names
  (`project-<id>`, `workspace-<id>`, the origin cache, the base branch) as the one entry of their list. Nothing is
  moved; there is no path migration.
- **New workspaces in a multi-repo project put every repository in its own subfolder.** The workspace root is then a
  plain folder, not a git repository; the Instructions tell agents to work inside the repository's folder.
- **Every reader and writer is written against the list**, so a one-repo workspace is the list of one, not a second
  format.
- **Out of scope for now:** a one-repo project gaining a second repository. A repository at `.` can't hold another
  inside its worktree; when this is needed, the project's base workspace is re-created in the subfolder layout and its
  existing workspaces stay one-repo.
- **No submodules on disk.** Plain clones side by side.

## 3. Cross-repo state

A **state row in the workspace's SQLite store** records the workspace's state across repositories:

- **version N**, mapping each repository to `{path, branch, head, checkpoint}`. A workspace with no row yet is its one
  repository at `.`, from today's checkpoint.
- **Advanced by compare-and-swap** after each repository's checkpoint has been pushed to its own Artifacts ref
  (`refs/gitspace/spaces/<space>/checkpoints/<revision>` today). A writer reads version N, pushes the checkpoint, then
  writes N+1 only if the row is still at N.
- **Today's per-repository sync is unchanged.** The row is added on top of it.
- **Pinned runs, checks, Review and change guides record the state version**, so each names the exact commit of every
  repository it saw.

## 4. Sync and conflicts

- Each repository syncs on its own, as today.
- **Conflicts resolve per repository against version N**: a conflict in one repository does not hold the others.
- The state row advances once each conflict is resolved and its checkpoint pushed.

## 5. Cloud readers

Cloud readers (anything in the cloud that reads a workspace's files) **look up each repository's commit from the state
row**, then read that commit from the repository's Artifacts ref.

## 6. Agents' repository access

- **The project agent and workspace agents get every repository, writable.**
- **Creating a workspace may pick a subset.** The subset only decides which folders are cloned; it is not a permission.

## 7. New checkouts

- **New checkouts share git objects with the base checkout on that machine.** Built for Git-mode checkouts (SIMPLIFICATION 380): the donor is a checkout of the same project and repository (the base one first) or the origin cache; its objects are hardlinked, not borrowed through alternates, so removing it breaks nothing. `git clone --local` is not used because it copies from a shallow donor, and machine checkouts are shallow. ArtifactFS checkouts don't share.
- **Deferred:** copy-on-write working files and cloning dependencies.
- **Rejected:** Twig (copy-on-write worktrees), because it needs APFS or XFS.

## 8. Ship

- **Ship is a phase lane.** People move workspaces into it; moving a workspace there does nothing else. GitSpace does
  not push branches or open pull requests.
- **Pull requests are pinned to a workspace**, from any repository in the project: a link names the pull request's
  repository (`owner/name`) when it is not the project's first, and the workspace's links list each under its
  repository.

## 9. Storage

Storage stays on Artifacts. Swapping in GitSpace's own git object store is not part of this design; another project of
ours already has one.

**Repository names** (decided 2026-11-30, `artifactsRepositoryOf` in `runtime-workspace-do/src/artifacts.ts`):

- A workspace's **first repository** keeps `workspace-<workspaceId>`. Nothing is renamed or migrated.
- **Every other repository** is `repo-<digest>`: the first 32 hex digits (128 bits) of the SHA-256 of the JSON pair
  `[workspaceId, repoId]`, 37 characters in all. Artifacts names are letters, digits, `.`, `_` and `-`, starting with a
  letter or digit; its limits give namespace names 2–63 characters and no separate bound for repository names, so the
  name stays within 63.
- **A name carries no identity.** Only `workspace-<id>` and `project-<id>` are read by prefix. A request about any other
  repository names its workspace (`runtime.repository.credentials` takes `workspaceId`), and the account finds the
  repository by matching the name against the workspace's list; a `repo-` name without a workspace is refused. A
  `workspace-` name is never split into a workspace and a repository, so `workspace-a-b` is always workspace `a-b`.
- The cloud checks out only the first repository until the state row (section 3) holds a checkpoint per repository.

## 10. Copying through a machine (built, for reference)

A project the cloud can't read (no GitHub App) is read through a **bridge** machine attached to its base workspace:

- **Check origin** uses `project.remote.branches` with the branches `github.projectAccess` names (the base branch and
  the live workspaces' branches); the machine returns only those, so neither request grows with the origin's branches.
- **Update base** uses `project.seed`, a background operation from a per-machine origin cache
  (`origins/<projectId>.git`), with progress and a 10-minute no-progress watchdog.
- With `then: updateBase`, the machine finishes Update base itself through the control op `project.base.update`.

In a multi-repo project this applies per repository whose access is "a machine with SSH".

## 11. Backlog

- **Copy-on-write** working files and dependency cloning for new checkouts (section 7).
- **#254: a Quint model** of checkout ↔ Artifacts ↔ origin sync.

## 12. Open questions

1. ~~How existing one-repo workspaces with uncommitted work go through the path migration.~~ No path migration
   (section 2).
2. ~~Whether the bridge machine's origin cache becomes one cache per repository, and how it is named.~~ One per
   repository: the first keeps `origins/<projectId>.git` and its `.copy.json` / `.copies.json` records; another's is
   `origins/<projectId>/<repoId>.git`, a checkout's last object donor. Only the first is copied through a machine:
   workspace creation refuses an extra repository the cloud cannot read.
3. What a workspace created with a subset does when an agent needs a repository that wasn't cloned (clone on demand, or
   refuse) is not decided.
4. ~~How CI combines several pull requests at Review.~~ Not a question: phases and CI are not connected
   (`ENVIRONMENT-DESIGN.md` §7).

## 13. Build order

1. **Repositories list** in the project model, Project settings › Repositories and the "Connect repositories" step,
   with reachability and the fix. A project gets several repositories only at creation: the step connects the extras
   (each one the cloud reads itself), the project records the list, and its base workspace holds every repository in
   its own folder from the start. An existing one-repository project never gains another; Settings lists a
   multi-repository project's repositories read-only.
2. **Mount paths:** every path reader and writer (file tools, Change Guide paths, comments on files, Drive transfers to
   and from machines, LFS) resolves through the workspace's repository list; existing workspaces are one entry at `.`.
3. **State row** in the workspace's SQLite store with compare-and-swap after each checkpoint push.
4. **Per-repository conflicts** against version N; pinned runs, checks, Review and guides record the state version.
5. **Cloud readers** resolve commits from the state row.
6. **Workspace creation with a subset** of repositories.
7. **Shared git objects** for new checkouts.
8. **Pull request links** keyed by repository, so a workspace pins pull requests from any repository in the project.
9. **Backlog:** copy-on-write checkouts; the Quint model (#254).
