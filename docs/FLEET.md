# GitSpace fleet architecture and historical design record

## Current runtime boundary

The current implementation lives in `packages/`. Pi Session state, inference and
provider authentication run in the cloud through `runtime-core`,
`runtime-workspace-do`, and the tenant Worker. Machines provide signed,
generation-fenced tool execution; `supervisor` owns their processes and PTYs.
There is no active OMP runtime or machine inference fallback.

Code repositories use Artifacts and Git LFS. Optional ArtifactFS attachments are
distinct from `drive://` evidence. Runner tasks pin source snapshots;
delegated work uses separate branches and explicit integration tasks. Uncertain
unsafe effects are not replayed automatically.

The active account release targets are Worker, frontend and machine. A native-v1
host rejects native-v2 before draining; authenticated host recovery/bootstrap
must precede activation. Local checks do not prove real provider egress,
Artifacts/FUSE behavior, predecessor migration, tenant activation or a long soak.

Use [README](../README.md) and [current user documentation](../packages/docs/src/)
for current operation. The sections below preserve earlier design decisions and
implementation reports, originally captured in August 2026. Their OMP, WalGit,
local inference, legacy command and package references are historical, not
current requirements or executable instructions.

## Historical design and progress record

---

## 1. Thesis

**Don't hide machines. Name them, and make crossing between them cheap.**

Seven primitives:

1. **Possession** — one writer per thing (workspace tree, goal folder, session,
   deployment environment). Movement is explicit, never ambient.
2. **Git** — code, declarations, goals, reviews, specs, and release refs live
   in repositories the user owns.
3. **Blobs** — artifacts, checkpoints, and large payloads go through the account
   Worker into its bucket. Machines hold no storage key; how the bucket's
   objects are encrypted depends on the install (section 10).
4. **Transactional state** — one local SQLite database per machine; one
   coordination database per cloud atom (RelayDO SQLite, platform control DB).
   Mutable application state does not sprawl across JSON files.
5. **Signals** — the relay routes live ciphertext, tunnel streams, enrollment,
   and coordination events. It is a stateful rendezvous, not a data authority.
6. **Names** — work lands on an explicit machine, environment, process,
   deployment, and user-owned relay.
7. **Facts → agent; promotion → user** — the system measures and presents
   facts. Agents may replace isolated development environments. A user signs
   promotion into the environment they currently depend on.

GitSpace 1.0 is the first stable architecture; 0.x is the prototype. Clean
cutovers are the default. Compatibility exists only where a current,
evidence-backed consumer requires it.

## 2. Rejected alternatives (do not relitigate without new evidence)

| Rejected | Why |
|---|---|
| Network filesystem mounts for code | Metadata-storm syscall tax; owner death bricks consumers; watchers and SQLite semantics do not cross safely |
| Ambient multi-master state sync | Conflict soup; possession plus namespaced replication gives durability without merges |
| Migrating a mid-turn process | Kernel/model/tool state is not serializable; drain at a boundary, persist, reopen |
| Per-command remote execution product | Whole-environment placement + declared checks covers the need without a second shell product |
| A meta-project type for self-development | GitSpace is a normal project with normal package scripts |
| Separate development and production replacement engines | Dev would prove the wrong mechanism; both must share artifacts, drains, health, migrations, and rollback |
| A platform-owned fixed relay | Users must be able to modify their protocol, tunnel behavior, Worker, and RelayDO |
| WfP-only or standalone-only relay code | One portable relay artifact supports both deployment envelopes |
| A full product CLI | Humans use web; agents use code mode. Keep only bootstrap, setup, recovery, diagnostics, and headless hosting |
| SDK-to-CLI fallbacks and deprecation shims | They preserve dead parsing/formatting surfaces and hide incomplete cutovers |
| One global Durable Object | Wrong coordination atom and cross-tenant bottleneck |
| Shared raw cloud bindings separated by key prefixes | Prefixes organize data; they do not isolate malicious user code |
| Hiding relay/security code | Account owners can inspect deployed code; security must come from crypto and capability isolation |
| Treating compatibility as a product value by itself | Preserve identities/data only when the current user journey needs them; otherwise rebuild, rescan, or cut over |

## 3. Audited 0.x facts (replacement inputs, not 1.0 promises)

- One Bun daemon (`src/lib/tmux-lite/server.ts`) owns PTYs (in-process
  `Bun.Terminal` fds), agent workers (anonymous IPC + ppid watchdog kill),
  and `proc:` service sessions. Everything dies with it. (#126's premise.)
- **Worker** = `agent-worker.ts`, OUR code, hosting the OMP SDK in-process
  (`LocalSessionHost`, cwd = workspacePath, agentDir = `<root>/.pi`).
- **OMP hub has two halves**: the process broker (project-scoped Unix socket,
  crosses workers) and messaging/jobs (`IrcBus`/`AgentRegistry` per-process
  singletons — do NOT cross workers). One-worker-per-agent means no
  agent↔agent hub chat today.
- **OMP broker** (`launch/broker.ts`): PTY/pipe/detached modes, readiness
  (log regex + port poll, sticky readyAt), restart w/ backoff (generation-
  guarded), log rotation + cursors + PTY re-render, killTree signals, atomic
  meta persist, `#recoverRecords` re-adopts live detached daemons across
  broker restarts, idle self-shutdown, broker lease. It already implements
  the #126 ownership-inversion pattern at process scope.
- **Dead code**: `startProcessScheduler` / `autostartProcesses` have no
  production callers → `restart.policy` in processes.json never fires.
- **drive://** binds to `artifactsScope(cwd).rootDir` — the artifacts mount
  (`<workspace>/.gitspace/artifacts`), goal subfolder when a goal exists.
  The `.sessions/<sid>` machinery (exclude, walk-skip, classify-guard, GC)
  exists but nothing binds to it. Header comment in `makeLocalProtocolOptions`
  is stale (says `.sessions`), contradicts its own body.
- **Script phases**: `pre` is formally deprecated in code (warning at
  `run-workspace-scripts.ts:223`). `select` is fingerprinted like setup
  (manifest + setupFingerprint + setupStatus) — NOT attach-scoped; its only
  real value is "re-run the cheap tail," better expressed by effect targets.
- **OMP task isolation** (`task/isolation-runner.ts`, `pi-natives` iso PAL):
  CoW worktree per subagent, dirty-tree baseline (untracked via
  `/dev/null` no-index diffs), delta capture, check-then-apply patch merge
  (never leaves conflict markers; refusal → `.patch` artifact), nested-repo
  stash discipline. `task.isolation.mode` defaults to `none`.
- **OMP pause gate** (`pi-agent-core` pause): every agent loop polls it
  before each model call and each tool call — freeze at a safe boundary in
  seconds. `pi-busy.integration.test.ts` already covers kill-server-mid-busy
  → reopen → resume.
- **Artifacts invariants**: `goals/<id>/**` has exactly one writer
  (`assertGoalScopeWrite`); canon write-through mirrors goal.md/rubric.json
  to the artifacts branch; goal records/chains are machine-local JSON;
  planned goals have no workspaceName (goal = unmaterialized workspace).
- GitHub App exists (verify `checks:write`, `deployments:write`; private key
  custody with gitspace.sh → delegate mints installation tokens via API).
- Embedded OMP packages are 18.0.6 (`f061638`); native `askDialog` replaced
  one patch, while queue removal, role-only models, flat `drive://`, and
  missing-image fallback remain explicit patches.
- Skinny-event cut `b972282` replaces recurring whole-fleet agent snapshots
  with workspace snapshots and growing text blocks with append deltas.
- Session `019fed50` moved Mac→WSL by copying JSONL/blobs/memory and preserving
  `/Users/bradleat` via symlink. It proves boundary resume and exposes the
  missing first-class manifest/path/final-sync machinery.

## 4. Sandbox (#135 filed; #116 is its research arm)

- OS-enforced sandbox at the `WorkerSessionHost.boot` seam — the single
  chokepoint; the worker and every descendant inherit it.
- Policy portable; enforcement compiled per-OS at boot (Seatbelt on macOS,
  Landlock/bwrap on Linux). Recompiled on arrival after any move.
- Writable set: workspace tree, artifacts mount, session temp, narrow OMP
  session dir. Deny: other workspaces, `~/gitspace/.identity`, `.relay/`,
  `~/.ssh`, `.git/config|hooks`, capability-granting config.
- Denied ops surface the constraint in the tool result (Cursor lesson:
  agents retry blindly unless the failure names the boundary).
- OMP task isolation = CHANGE isolation; the OS sandbox = PROCESS isolation.
  Complementary, both wanted. Enable `task.isolation.mode: apfs` (zero-code
  win for subagent write isolation).
- **Container lane**: Docker VMM (Desktop ≥4.86) makes containers the check/
  service substrate on macOS; same container definitions run native on Linux
  engine-room boxes. Abstraction = "any Docker engine endpoint" (OrbStack/
  Colima substitutable). The agent body is NEVER containerized — mac-native
  capabilities live with it. Watch: Docker Sandboxes (SBX) "agent support
  coming next" — buy-vs-build check before investing in exec-in-container.
- CPU quotas: cgroups where the heavy work runs (Linux boxes / containers).
  Never contort macOS.

## 5. Processes & services

- Adopt the OMP broker under `space.processes.*`: broker owns spawn, PTY,
  readiness, restart, logs, persistence, and re-adoption. GitSpace owns
  workspace names, port/hostname allocation, environment interpolation,
  correlated events, policy, and panels.
- **One owner rule** — broker replaces tmux-lite `proc:` and the dead
  watchdog/autostart path; never run two supervisors for one process.
- Namespace broker processes by workspace identity, not whichever agent first
  launched them. Agents in a workspace intentionally share named processes.
- Raw interactive input latency is the gate for moving terminal PTYs to the
  broker. Once broker-held, terminals survive daemon replacement.
- Repository development remains repository-owned: `bun run dev`, `bun run
  test`, and project-specific package scripts. GitSpace does not invent
  `space.dev`.

## 6. Agent topology

- **One writer agent per workspace** (mirrors one-writer-per-goal artifacts
  invariant), one project agent (drive:// = tree root, `goals/**` denied).
- **Side agents**: read tier only (deny bash/eval/task/write/edit), drive://
  bound to `<mount>/.sessions/<sid>` (guards/GC already exist; only the
  binding is missing). Promotion of side output is the main agent's act.
- **Crons/triggers**: the daemon-side scheduler routes to the project agent
  or the workspace's agent by declared scope. Never agent→agent (IrcBus
  doesn't cross workers). Depends on #125 session policy work.
- Singleton = resolution policy ("get or create the workspace's agent"),
  not a hard cap — #125's `named`/`reuse-by-trigger`/`target-existing`.

## 7. Repository lifecycle

The current packages stack uses the existing Environment manager, bundle v1,
profiles, approvals, and runner. The executable reference lives in
`packages/docs/src/lifecycle-reference.mdx`; the human setup and migration guide
lives in `packages/docs/src/workspace-lifecycle.mdx`.

The path declares the phase. Each directory contains ordered scripts such as
`10-tools.sh` or `20-preview.preview.sh`:

```text
.gitspace/lifecycle/
  cloud/provision          once per durable workspace; explicit rerun only
  machine/prepare          account + project + machine + profile + approved hashes
  workspace/materialize    each fresh checkout generation
  workspace/dematerialize  local flush/release before checkpoint and eviction
  cloud/destroy            explicit retirement only
```

The cloud ledger owns profiles, values, content approvals, policy, bindings,
successful provisioning identity, runs, and log chunks. Local SQLite is not
the provisioning authority. Successful provision does not repeat after a
move, local cache loss, or a script change. Failed reruns preserve the previous
success and partial bindings. Uncertain cloud effects require explicit
recovery, never a background retry.

Creating or selecting a workspace does not run setup. The normal workspace
agent uses the built-in `workspace-lifecycle` skill to inspect the repository
and propose configuration. Human approval to edit is separate from approval
to execute. Explicit setup enables approved automatic local preparation.
Content approval authorizes repository code as the machine user, not a sandbox.

Close and move drain services, dematerialize, and publish the complete Git,
conversation, artifact, and manifest checkpoint before releasing cloud ownership.
Only after that commit does the source remove its checkout, agent/runtime files,
and workspace database rows. It removes project caches and rows only when no
local sibling needs them. A failed checkpoint leaves local state intact.

A committed close leaves no recoverable local workspace. Cleanup errors leave a
durable retry record, separate from workspace and project rows. Startup and Close
retries finish that work. If the commit reply was lost, cleanup requires a cloud
receipt matching the exact checkpoint revision, manifest key, and hash; an older
checkpoint cannot authorize deletion. An unresolved result blocks local recovery.
Archive and reopen use cloud definitions and checkpoints, even with no local rows.
Startup cannot recreate deleted projects or unarchive cloud workspace definitions.
Same-machine native runtime replacement preserves owned workspaces instead of
running destructive Close.

Ignored files and machine-local packages are disposable and must be recreated on
arrival. Neither eviction nor archive authorizes cloud destruction.

Cloud phases run on an authorized machine, not arbitrary shell in a Worker.
Bindings hold non-secret IDs or URLs, or named secret references. They live
outside the checkout and survive local eviction. Adopted/shared resources
must not acquire a destroy hook merely because their IDs were recorded.

Legacy `pre`, `setup`, `select`, and `remove` hooks require an explicit
effect-by-effect migration. Split cloud creation into provision, machine
tools into prepare, and checkout-local work into materialize. Move remote
deletion only into destroy, never dematerialize. Adopt existing resource IDs
before execution; there is no silent legacy alias.


## 8. State, declarations, bundle, and identity

- Mutable local GitSpace state converges into `~/gitspace/gitspace.db`:
  projects, workspaces, machine metadata, settings, deployments, endpoint
  trust, events, outbox, process/service metadata, shares, and cloud resource
  references. WAL + ordinary schema migrations; rebuilding by scanning git
  roots and the cloud endpoint is a first-class recovery path.
- Machine notes are canonical shared fleet metadata, synchronized into the
  local database cache rather than trapped in one browser or machine. They
  describe purpose, installed tools, constraints, and credential boundaries;
  they are visible in machine settings and agent placement context. Notes are
  not a secret store and the editor warns against putting credentials in them.
- Secrets never enter SQLite: user/device private keys, provider refresh
  tokens, Cloudflare credentials, and delegated integration credentials remain
  in the OS keychain or provider-owned credential store.
- Large bytes never enter SQLite: git owns source/history; local blob files or
  the account's bucket own artifacts, sessions, reports, and bundles. SQLite stores
  manifests, hashes, offsets, and ownership.
- Versioned repository declarations remain files because agents and humans must
  edit/review them through git: lifecycle code, bundle requirements, workflow
  specs, goals, checks, and project package scripts. These are source, not
  application state.
- Bundle requirements declare capabilities, platforms, secrets by name, checks,
  and lifecycle entrypoints. No secret values. Preflight resolves every
  capability before work starts and routes human action to the live seat.
- Provider login remains a live-seat action. The durable refresh authority can
  be a per-user `CredentialVaultDO`: root-signed device grants authorize access,
  refresh credentials are sealed at rest, the DO leases and atomically commits
  rotating refresh operations, and returned access tokens are X25519/HKDF/
  AES-GCM sealed to the requesting machine. Hosted refresh is an explicit trust
  boundary: the Worker necessarily decrypts a refresh credential while calling
  the provider; Cloudflare/GitSpace are not content-blind at that moment.
- Root identity anchors machine enrollment, credential-device grants, signed
  cloud deployments, promotion approvals, and
  user-owned subdomain reservations.

## 9. Checks, CI, placement

- **Placement is per workspace-mission and phase, not per command.**
  Residency = f(mission, phase); **phase gates are both the validation
  points and the relocation points** — one boundary, two meanings.
  Least-capable-fit (scarcity weight = 1/machines-with-cap) is only the
  tiebreak within eligible machines.
- **Checks**: daemon-as-runner, warm per-host caches, dispatch over relay
  (we originate push events — no webhooks), verdict store with measured
  timings per (check, host). **Pull, not push**: verdicts NEVER enter agent
  context uninvited; agents ask at gates. Forcing green on intermediate
  states is Goodhart — it's why agents write transient appeasement code.
- **GHA as frontend**: parse `.github/workflows` into check units
  (runs-on → labels) rather than maintaining a parallel checks.json for
  repos that have CI. Report via existing GitHub App: Statuses v0 →
  Check runs with annotations v1. Required-status contexts let our fleet
  gate merges. Provenance: machine Ed25519 signature, snapshot sha, log
  artifact link. Fidelity tiers: run:-steps native; complex marketplace
  actions → container shims or punt; OIDC actions blocked until delegate
  OIDC issuer. Deploys run locally EXCEPT: environment protection maps to
  GitSpace gates/seat approvals; concurrency = env lease (possession, 4th
  appearance); Deployments API records keep GitHub as scoreboard. Hosted
  GH demotes to nightly hermetic calibrator.
- Blacksmith-style per-invocation offload and Nx-style wrappers were
  studied: the durable ideas are content-addressed check caching (needs
  declared inputs; stale-hit is the worst failure — earn it per check) and
  intent-vs-facts split (agent supplies intent, scheduler placement).

## 10. Replication, moves, and the drain doctrine

- **Code replication** = git refs. Each machine writes only its own WIP
  namespace (`refs/gitspace/<machine>/<workspace>/wip`); tracked releases use
  user-owned refs and read-only machine deploy keys.
- **Blob replication** = the account's bucket. Drive files, LFS objects,
  checkpoints and their manifests travel in plain text over TLS through signed
  `data.*` requests, which the account binds to the object's scope and plaintext
  SHA-256. Machines hold no storage key and seal nothing.
- **Object size**: a drive file, LFS object or checkpoint is one object whatever
  its size; a machine sends a large one in multipart parts of 32 MiB. Release
  objects have a 64 MiB limit; a larger one is refused with
  `413 OBJECT_TOO_LARGE`, its size and the limit.
- **Encryption at rest** depends on the install. `TenantStore` sends a key with
  every tenant object: one random key per scope (`space:<workspace>`,
  `lfs:<project>`), created and stored wrapped by `CredentialVaultDO`; the wrap
  key never leaves the vault.
  - On Cloudflare, GitSpace's own service and a direct install alike, R2 encrypts
    the object with that key (SSE-C) and reads it only with it. Deleting a
    workspace or project forgets its scope keys, which leaves what its objects
    hold unreadable. An empty object has no key.
  - On an inkibra Cell install the key is accepted and not applied. Objects have
    only the encryption of the install's own store (S3, R2, Google Cloud Storage),
    and whoever can read the bucket reads them. Forgetting a scope key changes
    nothing there: what a deleted workspace or project leaves in the bucket, its
    drive files and images for certain, stays readable until the operator deletes it.
  - On every install, workspace mail and its attachments (`BLOBS`) and release
    objects have the store's own encryption only. Mail is deleted with its
    workspace. Secrets and provider credentials are not files: the account
    encrypts them itself (AES-GCM) in its Durable Objects.
  The account Worker and its vault are part of the trust boundary; this is not
  zero-knowledge hosting.
- **Per-request authentication** never calls `CredentialVaultDO` or
  `AccountStateDO`. Each isolate (Worker or Durable Object) caches one snapshot of
  the vault's device registry (machine keys, capabilities and generations;
  browser/client grants with their issuer chains) plus the account authorization,
  refreshes it single-flight every 30 seconds, and fails closed with a 503 once
  its last successful refresh is two minutes old. Machine controls, signed device
  requests and relay authorizations are verified there with a 60-second clock
  window (`data.put` keeps its upload window); signers correct their clocks from
  `Date` and retry an expired request once. There are no replay nonce tables.
  A revocation reaches every isolate within one refresh. Long-lived sockets and
  streams (machine relay, settings, directory, environment SSE, service tunnels)
  recheck their admitted credential and generation against the same cache and
  close when it is revoked or replaced. Socket proofs travel in
  `Sec-WebSocket-Protocol` (`gitspace-device.` / `gitspace-control.`), never in
  URLs.
- **Move** = drain at a safe boundary → publish git/blob state → materialize on
  target → reopen. The successful Mac→WSL move of session `019fed50` proves the
  current manual shape; 1.0 makes path translation, manifests, and final sync
  explicit.
- **Upgrade-in-place is the same replacement engine**, target = same
  environment, next generation. A component survives only when its interface
  is external/stable enough to cross the generation boundary.
- Survive: stable bootloader/promoter, OMP broker processes/PTYs, stored
  blobs, immutable artifact manifests, and externally owned services.
- Drain and replace: our daemon, agent worker, offload worker, web generation,
  relay Worker, RelayDO code, platform Worker, and schemas they own.
- Every entrypoint has one policy: build, dependencies, drain, replace, health,
  rollback. Import-graph hashes choose the affected set; there is no curated
  “files that need restart” map.
- Compatibility is not assumed. Multi-machine promotion either drains and
  updates the participating fleet as one approved plan or marks offline
  machines as requiring bootloader-assisted convergence when they return.

## 11. Self-development (GitSpace on GitSpace)

- GitSpace is a normal project in the same monorepo, with normal workspaces,
  goals, reviews, artifacts, and package scripts. No meta-project type.
- Installed stable `gssh` creates/opens isolated environment B. Inside B, an
  agent develops exactly as in another repository with package scripts owned by
  this repo. GitSpace has no product-level “dev mode”: B and current environment
  A use the same `ReplacementEnvironment`, machine runtime, frontend generation
  server, Result RPC transport, database migrations, drain, health, pointer
  switch, and rollback mechanics. Sandbox vs current is target root, resources,
  authority, and promotion policy—not another implementation.
- Account-owned releases name four targets: `worker`, `frontend`, `machine`,
  and `omp`. OMP artifacts include resolved dependencies, native modules,
  upstream version, ordered patches, and machine-runtime compatibility.
  Activation verifies the complete artifact, not only its entrypoint.
- OMP runs behind child-process IPC. Selecting a new OMP generation does not
  restart the machine process: a busy session, including a pending question,
  finishes on its original child before migration. Session identity survives.
  Replacement keeps rollback material until every target has committed.
- This repository's `bun run dev` is only a source watcher that builds immutable
  machine and frontend artifacts and submits sandbox-authorized replacement
  plans into B. Edits arriving mid-deployment coalesce into the next generation.
  It does not launch Vite or a development-only machine server.
- B has isolated SQLite, sockets/ports, OMP session storage, and artifact
  generations. OMP obtains provider access through the account credential
  broker rather than copying refresh credentials into each environment.
- Promotion uses the exact artifacts proven in B; it never rebuilds source.
  Environment configuration is injected at activation.
- The agent may prepare a promotion: immutable artifact hashes, affected
  entrypoints, drain/migration/reconnect impact, evidence, and rollback plan.
  Only the user can sign promotion into A. Approval is invalidated by any plan,
  target-generation, migration, or artifact change.
- A stable executor outside replaceable generations runs approved promotion.
  Automatic rollback is covered by the approval; destructive/forward-only
  database or DO migrations must say plainly that rollback is unavailable.

## 12. Routing & client (#126-B rider)

- `backendKey` in the hash route is a HINT, not identity (comment posted on
  #126): resolve workspace → current residency at rehydrate; redirect on
  mismatch; layout keyed primarily by workspaceId; tombstone only when
  unresolvable.
- OMP /collab (#130): host-authoritative E2E session mirror; worker-as-host
  + detached workers would make transcripts survive daemon restarts for
  free; open question is our relay speaking the pi-wire envelope. NOTE:
  under §10's stability rule, collab-in-OUR-worker is version-safe only via
  the same drain/recycle path — guests reconnect after a flip.
- Browser routing uses the cloud space directory, not a machine's local
  checkouts. Project routes resolve through the base space; session lookup
  follows the current holder. The managed sandbox RPC proxy supports browser
  preflight and exposes the Result RPC contract header; device signatures,
  not cookies or CORS, authorize calls.

## 13. UX architecture (Gooey Pi + OpenSession references; GitSpace semantics)

- One persistent main agent per canonical space. Every project owns exactly one
  `kind=base` space; worktree spaces are its indented children.
  `agent_sessions.space_id` is unique, artifacts are indexed by `space_id`, and
  machine paths/generations live only in `space_placements`. Project routes
  resolve to the base space; workspace routes resolve to worktree spaces. Side
  agents belong to a main turn and surface as nested activity/reports, never
  peer navigation.
- Machine bootstrap creates metadata and placements only; it never creates an
  agent. Code-generation replacement persists live sessions with
  `stopForRestart(close=false)`. The successor recovers opening/active/draining
  rows, plus failed rows with an outstanding `resume_pending` obligation. Each
  must have a positive-generation open placement owned by this machine.
  Cleanup receipts, Close, and remote ownership block recovery. Ordinary task
  failures without a resume obligation do not retry user work.
  `space.reopen` also repairs an agent within existing ownership, without a
  repository restore or a new canonical session. The backend checks cloud
  ownership; manual and automatic recovery share the same opening claim.
- `resume_pending` means recovery is required, not running. The existing recovery
  health operation records its attempt ID, runtime ID, machine, workspace
  generation, deadline, and terminal outcome. An attempt has 30 seconds to attach
  the canonical session and accept continuation, including an idle result.
  Automatic recovery tries once per session and generation in each runtime.
  A failed or expired attempt exposes Retry. Its successor must wait until the
  old worker exits. Late completion cannot settle a newer operation.
- Mid-turn replacement records draining and the resume obligation before
  calling OMP's existing internal handoff. That interruption flushes the session
  and is not a task failure. Persistence waits for an in-flight OMP migration
  before checking worker availability; genuine persistence errors keep their
  operation stage and cause. Recovery uses OMP's continuation mechanism, never
  resends the last user request, and preserves both canonical and OMP identities.
  Controls return when the recovered session is usable. The UI shows Recovering
  only for a matching, unexpired attempt; an unclaimed obligation does not hide
  Retry, and deadline expiry clears progress without waiting for another event.
- No global top bar. The left app panel owns navigation, search, projects,
  inbox, settings, and active work. The project row is the base-project agent;
  its separately toggled, indented children are workspace agents. Agent focus
  occupies the main canvas. Kanban/project/review views widen into the canvas
  while the main agent contracts into a floating dock.
- The right inspector is a resizable workbench sibling, not a transcript
  overlay. Its 42px strip owns Summary, Subagents, Changes, Browser, Files, and
  Artifacts. When closed, a reserved accessory lane shows workspace status,
  deterministic subagent blobvatars, and artifact counts without covering the
  centered transcript or composer. Subagent rows are read-only observability:
  status, role, resolved model, summary, and the complete child OMP transcript.
  Selecting a child replays its persisted events, then follows the same
  ordinal stream until dismissal; completed children therefore remain
  inspectable while running children update without polling in the browser.
  Workspace action menus render through a fixed body portal so neither the
  inspector nor the left panel can clip them.
- Agent activity has one shared projection. Turns, compaction, queued messages,
  and work still owed by subagents render green. Compaction keeps the green
  pulse and shows its detail; reduced-motion settings disable the pulse.
  An actionable question or permission request renders orange. Execution
  failures and retries render red even when an older question remains.
  Idle agents render blue; closed, dormant, and archived agents contribute
  nothing. Agent precedence is red, orange, green, blue, then dim; service and
  terminal failures render red when there is no active agent state.
  The header and sidebar use the same status, holder, and freshness rules.
  Current workspace sorts first, then orange/red, blue, green; other dim
  workspaces stay hidden.
- Inspector file listings have no silent file or directory count cap.
  Comparisons distinguish current files, unstaged changes (index to worktree),
  staged changes (HEAD to index), and all changes since base (merge base to
  worktree). Comparison listings include added, deleted, and renamed paths.
  File and Change Guide comments anchor to the displayed content's blob and
  comparison, not an assumed HEAD blob. Comments on other or unverified content
  remain available separately. Failed writes retain the draft and show an
  error; replies and resolution use the current thread revision.
- Inspector artifact and session-resource reads stream metadata followed by
  chunks of at most 48 KiB decoded bytes. The browser accepts a preview only
  after the stream completes and the declared byte count matches. Audio,
  video, images, and PDFs use Blob URLs, released when their preview owner is
  disposed. Resources are limited to 16 MiB; UTF-8 text previews remain limited
  to 128 KiB after line selection. Binary media does not use the text-preview
  limit. Published artifact reads also work from saved cloud artifacts while
  a workspace is closed.
- `packages/blocks` owns a stable reducer and schema: first-class turns,
  messages, thinking, tool calls/groups, distinct ask and permission blocks,
  todos, nested side agents/reports, interruptions, coalesced transport state,
  service-backed previews, rich content, and application reference blocks.
  Raw `message_update`/advisor lifecycle noise is not persisted into the
  product transcript; only committed semantic events produce replay facts.
- Goal/workflow/review documents open in context or wide application surfaces;
  transcript references point to them rather than embedding document editors.
  Inline `.gssh.html` blocks are removed in favor of `drive://apps/<id>` plus a
  named OMP workspace-hub service and preview reference.
- OpenSession provides reference patterns for turn grouping, compact tool
  lifecycles, asks, turn footers, diffs, and virtualization. Gooey Pi provides
  reference patterns for quiet timelines, progressive detail, scroll behavior,
  changes summaries, terminal drawers, and the composer. Existing GitSpace
  remains authoritative for OMP event semantics, permissions, TTSR, artifacts,
  phase, possession, and workspace status.
- Highlight terminal output → attach to the next prompt. Browser annotations →
  prompt attachments. Queue-vs-steer remains explicit through OMP
  `streamingBehavior`.
- **FTUE + settings pages**: `UserSettingsDO`, keyed by user identity, owns the
  versioned profile, onboarding completion, Git author defaults, placement, and
  composer behavior. Mutations use expected revisions. `HandleRegistryDO`,
  keyed by normalized handle, provides globally serialized `gitspace.sh`
  namespace claims. The saved Queue/Steer choice maps directly to OMP
  `followUp`/`steer` prompt behavior. A missing or incomplete record opens FTUE;
  completion returns to the workspace. Settings opens at `?view=settings`.
- **OMP settings**: OMP remains the schema and persistence authority. GitSpace
  renders the installed `SETTINGS_SCHEMA` instead of maintaining a parallel
  catalog. `UserSettingsDO` stores the exact managed `config.yml` with a
  generation, SHA-256 checksum, writer, and update time. Each machine keeps a
  writable local cache at OMP's normal path. Native OMP or GitSpace writes are
  watched and published with compare-and-swap; stale writes are rejected and
  replaced by the newer cloud generation. A hibernation-safe Durable Object
  WebSocket broadcasts generation changes to every authenticated machine;
  reconnect uses bounded backoff and there is no settings poller. Machines
  replace newer files atomically, call `Settings.reloadFromDisk()`, fan reloads
  into active OMP sessions, and retain the last cache for offline startup.
- **Git identity**: the user fleet owns one generated Ed25519 SSH identity in
  canonical cloud storage. Each enrolled machine materializes the same key with
  `0600` permissions. GitSpace checkouts receive the shared author name/email
  and the route to their project origin the account decides
  (`runtime.repository.originAccess`): a repository an installation of the
  account's GitHub App covers keeps an HTTPS origin and a `https://github.com`
  credential helper carrying only the checkout's attachment and generation,
  which asks the account for a fresh installation token
  (`runtime.repository.githubToken`, `write` once the checkout is ready) on
  every fetch, push and LFS request and stores nothing; any other origin gets
  the key's `core.sshCommand` and the HTTPS-to-SSH GitHub rewrite. A coverage
  change sends machines the `settings` notice, which re-applies both. Existing
  non-GitSpace repositories are untouched.
  A command an agent runs gets its GitHub token and its cleared shells only
  while it runs (`toolDispatchOver`): until its machine answers, it is told to
  stop, or its deadline passes. What it leaves running then asks in vain.
- Physical/self-hosted machines join through the 1.x machine enrollment path.
  Every fleet definition carries a provider ID (`physical` or
  `cloudflare-sandbox`) in addition to presentation kind and shared notes. The
  generic lifecycle RPC resolves that provider record; no sandbox branch exists
  in machine control. The physical adapter owns daemon-specific behavior. The
  Cloudflare adapter calls package-local `@gitspace/sandbox-worker`, which owns
  container stop/restart/destroy and RPC re-exposure.
- Create sandbox requires provisioned user Git storage, generates an
  Ed25519/X25519 managed-machine identity, records its scoped grant, and passes
  private runtime material only through the internal service binding. The image
  contains the package-only 1.x runtime, OMP native addon, migrations, OpenSSH,
  WalGit, and an actual Result RPC probe. Runtime startup resolves the user's R2
  binding and mints project-scoped WalGit credentials dynamically. A machine is
  registered online only after its readiness log, TCP port, and RPC query pass.
  Sleep or destroy is rejected while the machine owns an open space; destroy
  removes the fleet record and managed grant only after provider teardown.
- WalGit is selected by the tenant's machine release, independently of OMP and
  the cloud image. `packages/account-machine/native.json` is the explicit source
  declaration: `{ "version": 1, "walgit": { "source": "pinned-walgit" } }`
  builds and includes the maintained binary. `source: "release"` instead takes
  `artifact: { location, sha256, size, abi }`: `location` is a checkout-relative
  file, an absolute regular file, or an HTTPS URL (no redirects), authenticated
  by its exact SHA-256 and byte count. `source: "environment"` takes an absolute
  `path`, `sha256`, `size`, and `abi`; that host/image-provided executable is
  verified but never copied over or replaced. There is no PATH lookup or
  `GITSPACE_WALGIT_BINARY` precedence. Missing declarations fail the build.
- Native `abi` is `{ platform: "linux" | "darwin", arch: "x64" | "arm64",
  minimumVersion }`. Linux requires glibc, not musl; builders inspect every
  shipped machine ELF/addon to record its actual GLIBC floor. Darwin
  conservatively requires the build host's Darwin kernel version. Machine
  bundles remain host-specific because they also contain pi-natives; exact Bun,
  OS, architecture and ABI are checked rather than relabeling a host build for
  another platform. Custom payload declarations must match the build target.
- `native-build.ts` is the single maintained helper for source deployments,
  native distributions and Docker. It pins WalGit
  `6465bf578d0bc9686019bc6d4537861ab162ee6a`, which includes
  [S3 transient-error classification](https://github.com/tobi/walgit/pull/18),
  and snapshots/applies `patches/walgit/conditional-multipart.patch`. The
  executable, patch snapshot and exact source/toolchain/patch provenance become
  part of the machine's authenticated, chunked complete tree. A machine source
  release therefore updates its selected WalGit through the existing account
  release flow; an OMP-only release does not. This is the last revision before
  [the incompatible packfile migration](https://github.com/tobi/walgit/pull/53);
  moving the stock pin requires a coordinated storage migration.
- Native packaging compiles nothing: it downloads hash-pinned official binaries
  (Bun, git-lfs, ripgrep) and unpacks them with `unzip` and `tar`; on Linux it
  needs binutils (`readelf`, `strip`) to record the shipped ELFs' glibc floor.
  Release CI installs only those on its Linux runners and nothing on macOS.
  The helper caches verified downloads under `GITSPACE_NATIVE_CACHE` or
  `~/.cache/gitspace/native`; an installed older binary is never substituted.
- `machine-native.json` binds the selection to its immutable generation.
  Release-managed tools live at `<generation>/native/walgit`; environment tools
  remain at their declared path. The host verifies and executes `--version`
  before draining a healthy predecessor, then verifies again before starting
  the selected machine. The successor checks before opening its database.
  Existing checkpoint, health gate, pointer commit and rollback mechanics
  preserve state on failed activation. Native distribution/bootstrap and cloud
  images no longer supply a fixed global WalGit path.
- A machine artifact includes `machine.js`, `machine-worker.js`, native assets,
  migrations, `host-runtime.js`, `machine-update.js`, and `machine-bootstrap.js`.
  The executable manifest covers the whole application. Normal source launch
  starts the running release's temporary updater, which survives the old host's
  exit (up to rc.130, the candidate's).
  It retires and drains the old machine, checkpoints runtime and deployment
  databases, starts the complete replacement, and checks health before commit.
  Application requests and agent recovery wait until the update commits.
  The machine stops event producers before flushing its cloud outbox, so active
  sessions cannot keep the shutdown queue growing.
- Retirement for a same-machine replacement never waits on canonical session
  uploads. Local session state is already durable, so queued publications go to
  `canonical-session-outbox.json` in the environment root. After recovery, the
  successor republishes them from local state in the background, together with
  recovered sessions; admission does not wait. An entry leaves the outbox only
  after its publication succeeds. Failures retry with backoff and on the next
  start. Close, move, and release still wait for the cloud, and first publish
  that workspace's outbox entries. Machine requests rejected with
  `REQUEST_EXPIRED` are re-signed and sent exactly once more.
- `machine-update.json` records the handoff and checkpoint boundary;
  `host-selection.json` selects the complete application for the next start.
  Bootstrap resumes an interrupted update. Failed activation stops the candidate
  before restoring its predecessor and database checkpoint. Process-owned locks
  prevent two hosts or updaters from writing at once. The updater exits after
  activation or rollback; it is not a permanent service.
- A machine that starts asks the account for the team's Git key and its own
  definition. While the account does not answer (it can't be reached, fails with
  a 5xx, or says it is finishing an update) the machine asks again, 1 s later and
  then twice as long each time, 30 s at most (`untilAnswered`, `account-wait.ts`).
  Only a refusal ends the start. The host records the wait in
  `host-waiting.json`, and neither it nor the updater counts it as a failed
  start; `gitspace machine status` shows it, and `gitspace machine stop` ends it.
- The updater goes back when the candidate waited for 15 minutes. That says
  nothing about the release, nor does an update that was cut short or that the
  running machine did not acknowledge. The machine tries it again and reports it
  as failed the third time in a row; then it waits until the release is launched
  again. The way back is repeated, up to a minute apart, until the predecessor
  runs.
- Up to rc.130 an update ran in the updater of the release it went to; now it
  runs in that of the release that runs, so going back never depends on a former
  release's updater. The cost: what a release changes in its updater applies from
  the update after it. The machine can't pick the newer of the two: a release's
  record says when the account got it, not how old it is.
- The updater writes the new release's files to the disk before it stops
  anything. A host refuses every request while an update is pending, so it looks
  every 10 s whether an updater still holds the update lock. When none does, the
  host the update started starts its own generation's (`replaceGoneUpdater`),
  which finishes the update once this host serves and goes back when it fails; the
  host the update was to replace drops the update, and its machine reports it
  (`machineUpdatePending`). An updater that is killed between stopping the one and
  starting the other leaves nothing running until `gitspace machine start`.
- `gitspace machine start` and the bootstrap settle an interrupted update first
  (`settleInterruptedUpdate`): the client does it itself, because the bootstrap is
  as old as the computer's installation. The update lock says whether an updater
  runs. A recorded pid counts only when its process was started with this
  machine's environment root (`isMachineProcess`); others are cleared, so nothing
  waits for or signals another process. When a power cut damaged the new
  release's files, the update is undone, the old release starts, and the files are
  removed so that the next try fetches them again.
- After an account release, a Durable Object can run the former code for some
  minutes. What a machine asks is then answered at once from the methods that
  code has (`onEitherRelease`, `release-worker.ts`), logged as
  `answered_from_previous_release`. A method a machine's request needs is added
  with such an older way, and one that former Workers call stays, because a team
  can go back to an earlier release.
- A launch that replaces the Worker selects the computers and the web app only
  once the platform runs that Worker (`workerLive`, `tenant-releases.ts`). When
  it is refused or rolled back they stay on their release, and the launch's
  error says so.
- The first upgrade authenticates the old parent process before handing off.
  Native installations retain their original distribution bytes and select a
  derived bootstrap that loads the committed application. Provider installations
  update their writable bootstub. Channel builds without complete-host files
  fail before drain; GitSpace does not mix a new host with an old machine and
  report that combination as the channel. The cloud Worker deployer is unchanged.
- Deployment SQLite failures emit `deployment_sqlite_failure` JSON to host
  stderr, not to SQLite. The journal, legacy-journal migration, and runtime
  snapshot connections label each SQL operation. Events include deployment,
  release, target, attempt, and phase when available, plus PID, connection ID,
  elapsed time, database paths and file identities, cached journal mode and
  busy timeout, transaction state, and bounded error stack/cause/code fields.
  SQL text, bindings, and row contents are not part of the event payload.
- For `SQLITE_BUSY` or `SQLITE_LOCKED`, the event also includes the last 64
  instrumented operation/transaction events and up to 64 active transaction
  records from that process. Transaction boundaries come from the actual
  SQLite transaction callback and its completion. This is evidence of overlap,
  not proof of which transaction holds the lock; other processes and
  uninstrumented connections are outside its scope. File identities and PRAGMA
  settings are captured at open or explicit refresh, not queried on failure.
- To investigate contention, use `gitspace machine status` to locate the host
  log. Retain the failure event and matching `native_replacement` records,
  including the host version and release. Compare connection IDs and database
  device/inode identities before inferring a shared database. The diagnostics
  do not change busy timeouts, retries, transaction modes, or activation rules.
  A complete machine release now updates this host instrumentation too.
- If an old launcher cannot build the required source release, use:
  `gitspace machine recover --source <ready-GitSpace-cache> --workspace <id>`.
  From this source checkout the same CLI is
  `bun packages/cli/src/index.ts machine recover --source <checkout> --workspace <id>`.
  Run it on an Owner's own computer: a team machine's key launches only what
  someone asked it to launch from GitSpace.
  Run machine replacement outside a managed agent/terminal that the old machine
  will drain. Use a linked native CLI or a provider console supplied with the
  machine environment; managed workspace terminals do not inherit those credentials.
  Keep the old host running.
  The recovery command uses its installed Bun and machine authority, reads the
  executor's canonical cache attachment journal through genuine readonly SQLite
  (no create, migrations or persistent initialization), closes that reader, and
  invokes the same `DeploymentLauncher` transaction. The durable attachment must
  name this machine and workspace, be a ready/live cache with completed setup,
  and resolve to the supplied source path. Lost, detached, paused, reclaimed,
  runner-only, and incomplete checkouts cannot build a release. Recovery does
  not require a fresh heartbeat from the old host or a legacy workspace-holder row.
  It emits ordinary account-owned launch progress without writing the machine's
  legacy project event table. The default target remains `machine`; use
  `--targets worker,frontend` to recover those targets without replacing a machine.
  Recovery waits for each selected target to be applied, verifies the running
  Worker/machine revision where applicable, and rejects superseded selections.
  The command stages account selection; the candidate updater performs the
  host handoff. It does not substitute stock code for selected tenant code.
  Failure leaves the predecessor under the existing rollback contract. For
  this initial build, use real compilation prerequisites or the maintained
  verified cache; the old image's unverified global binary is not reused.
- `DeploymentLauncher` runs a fresh Bun subprocess importing builders from the
  selected source checkout on every build. Packaging changes and transitive
  source edits no longer depend on the launcher's compiled builder version or
  module cache. Install/build/upload/stage/launch and project progress remain
  one account-managed operation. Ordinary **Launch GitSpace from here** uses
  this path and updates host activation code with the machine application.
  Missing native contracts fail closed; there is no indefinite legacy-binary
  shim, stock-code fallback, or implicit storage migration.
- Machine-only recovery builds the entire selected checkout, including pending
  protocol edits; it does not isolate the change that motivated recovery.
  Passing the machine health gate does not prove browser wire compatibility.
  Before selecting only `machine`, check shared RPC/schema changes against the
  deployed frontend and worker. Breaking shared-contract changes require a
  coordinated frontend, worker, and machine rollout, not machine-only recovery.
- Custom `wire.serializable` codec identities participate in the RPC contract
  digest; their validation functions do not. Extending a strict schema breaks
  older readers even when the new field is optional. Recovery `attempt` evidence
  therefore uses `gitspace/agent-health/v2`. Keep that evidence and strict
  validation intact. A differing digest lets result-rpc classify an incompatible
  unary response as `client/stale` rather than an unexplained
  `client/decode-failure`; stream handshakes require matching digests.
  Repository diff side identities use `gitspace/repository-diff-view/v2`.
  Each file carries nullable `oldBlobId` and `newBlobId`; a missing identity
  stays unknown rather than borrowing HEAD. This strict schema change also
  requires a coordinated frontend, worker, and machine rollout.
  New frontend source alone does not update served assets. Publish compatible
  targets through an authorized rollout, verify the served bundle and target
  contract versions, then reload the browser. Reloading an unchanged bundle
  cannot repair a schema mismatch. Source preparation is not deployment
  authorization, and client skew is not a reason to restart a healthy agent.
- Machine immutable object uploads check signed `data.head` metadata before each
  PUT. An existing object is reused only when both its SHA-256 and byte length
  match; missing or conflicting metadata fails closed. A 404 proceeds to PUT.
  This also recovers a PUT that committed before its response connection broke,
  and lets a subsequent launch reuse completed chunks without retransmitting them.
  Uploads have ten attempt cycles total, with exponential backoff starting at
  250 ms and capped at five seconds. HEAD and PUT each use a fresh signed nonce.
  Only transient transport/HTTP failures are retried; authentication, certificate,
  integrity, and immutable-conflict failures remain fatal. Chunk sizes and the
  manifest format are unchanged, and the manifest is still published last.
- Machine `data.head` checks and actual `data.put` requests emit
  `artifact_sync_request` start and completion records, including uploads outside
  artifact synchronization. `uploadId` groups retries of one object;
  `requestId` is each request's signed
  nonce. Records include `objectKey`, `byteCount`, `attempt`, `maxAttempts`, and
  `targetOrigin`, plus status and Cloudflare Ray ID when available.
  `elapsedMs` measures the attempt; `responseHeadersMs` measures the fetch call
  through receipt of response headers, not separate DNS, TCP, or TLS timing.
  A reset before headers has no `responseHeadersMs`. Signed headers, payloads,
  credentials, and raw error messages are not logged. These records come from
  the running uploader: changing source alone does not instrument an existing
  daemon. Use the source-recovery command above to bootstrap this uploader when
  the running daemon still uses the older upload policy.
- Shared S3 configuration uses a 64 MiB threshold and 16 MiB parts, with two
  concurrent part uploads. Immutable creates use `If-None-Match: *` on multipart
  completion; CAS updates remain conditional single PUTs. Qualify conditional
  completion against each deployed S3-compatible backend. Container publication
  runs `/opt/gitspace/probe-image.js`, which authenticates the initial machine
  tree and checks its selected WalGit and OMP. Publication does not activate it.
- The maintained WalGit patch reports failed multipart part number, byte count,
  and elapsed SDK-call time (including SDK retries). Transport diagnostics expose
  connector categories, typed I/O kinds and OS codes, and fixed labels for known
  TLS, DNS, and connection failures. Unknown causes are redacted; source-chain
  depth and inspected message prefixes are bounded. Request URLs, credentials,
  upload IDs, and raw SDK request/response dumps are not included. The SDK error
  does not expose an executed-attempt count, so none is reported.
- Publisher fan-out preserves the original error category: a retryable upload
  failure remains retryable rather than becoming a corruption error. This does
  not add upload retries or change multipart sizes. These diagnostics require a
  machine release containing the updated patch; source changes alone do not
  update a running WalGit process or recover causes discarded by older binaries.
- Cloud cards show exact ownership/cost/trust facts: deployment target,
  account/platform owner, relay artifact hash, RelayDO migration, R2 encryption
  state, hosted credit reserve, and whether tunnel traffic is plaintext at
  Cloudflare or E2E. Physical enrollment remains a root-signed two-machine
  ceremony. Managed sandboxes instead require an authenticated owner-machine
  control request; the control vault records the generated scoped device grant
  before private runtime material crosses the internal sandbox service binding.
- OMP workspace-hub process mechanics are internal. Users see Services: state,
  readiness, logs, ports/routes, restart, and preview. Machine-global browser
  relay remains separate.
- Seat apps (parked, shell choice DELIBERATELY OPEN — Electron vs Tauri
  desktop; Expo/RN vs Tauri-mobile). Facts both ways, recorded so the
  eventual decision doesn't re-derive them:
  - the `.tsx` + `.web.tsx` split is the RN-style architecture (shared
    hooks, per-surface renders) — favors Expo/RN mobile over one-webview
    Tauri sharing
  - Electron-only multi-`<webview>` matters iff the embedded agent-browser
    pane matters (gooey's best feature); bundled Chromium removes the
    ghostty-web/WKWebView risk — that spike is required only on the Tauri
    path
  - Tauri: smaller footprint, Rust core competency cost, mobile still young
  - mobile is a viewer seat either way (few screens; push approvals =
    killer feature)
  Deferral is FREE as long as the invariant holds: capabilities live on
  machines, never in shells. The moment product logic lands in a shell,
  the choice is being made implicitly — don't.

## 14. Extensions, specs, and self-modification

- **Tier 0 — data conventions**: block schemas, artifact kinds, workflow/goal
  formats, and local-backed mini-app descriptors.
- **Mini-app reset**: a mini-app is a `drive://apps/<app-id>/` artifact tree
  (source, assets, manifest, durable app data) plus a named OMP broker process.
  The process owns build/dev-server lifetime, logs, readiness, ports, restart,
  and re-adoption; GitSpace supplies workspace capability policy, hostname/
  development-tunnel routing, and a transcript block that references the app
  id/process/route. Do not inline an entire `.gssh.html` program into transcript
  state. Promotion/share captures an immutable artifact version; the live app
  remains an ordinary workspace process.
- **Tier 1 — OMP extensions + GitSpace renderers**: agent tools and display
  behavior on OMP-owned extension surfaces.
- **Tier 2 — replacement-unit packages**: in-tree `protocol`, `relay`,
  `deployment`, `machine`, and platform packages. Their interfaces may churn
  until 1.0; no speculative plugin API freezes them.
- **Specs** remain the distribution mechanism for features: intent + substrate
  contract + teaching + agent-runnable rubric + reference implementation. An
  agent implements a spec into the user’s fork, validates it in B, and the user
  promotes it.
- Self-modification is primary. Extensions organize capabilities and on/off
  boundaries; they do not replace the user-owned fork.
- The user relay is itself a self-modifiable extension boundary: the user owns
  Worker source, RelayDO source/migrations, tunnel protocol, and private cloud
  routes. The platform owns only admission, tenant routing, binding allocation,
  limits, billing, and suspension.
- In-tree features double as reference implementations of their specs.
  Divergence is expected; upstream adoption is a separate user choice.

## 15. Workspace email

- Hosted addresses are human-readable:
  `<project>.<workspace>@<user>.gssh.dev` (normalized like workspace names).
  Owning the platform zone makes routing and tenant attribution deterministic.
- CF Email Routing → account Worker → DKIM/SPF alignment → allowlist → the
  message and its attachments in the account's bucket, with the store's own
  encryption only (section 10). Email is another inbox/tunnel channel.
- `.gitspace/email.jsonc` remains a versioned declaration with exact senders
  and `@domain` entries. Empty/missing = receive nothing. Effective policy is
  synced only from the project default branch so a workspace agent cannot
  widen its own ingress without review.
- Email is inert untrusted data, never auto-injected into an agent turn.
- The receiving service and the account Worker see mail in plain text.
  Outbound email needs a sending provider and is outside receive-only 1.0.

## 16. GitSpace 1.0 monorepo and bootloader

Replacement-unit packages:

```text
packages/
  protocol/          portable messages, crypto, identities, frame rules
  core/              local SQLite + domain handlers
  machine/           daemon, broker consumers, tunnel endpoint
  sdk/               space.* / gitspace.* code-mode bindings
  blocks/            transcript/block model
  web/               browser product
  cli/               bootstrap/setup/recovery/headless-host binary
  deployment/        shared planner, drain, replace, health, rollback
  relay/             portable user Worker + user-authored RelayDO
  relay-deployment/  canonical manifest + standalone/WfP adapters
  platform/          optional trusted WfP dispatch/control/billing plane
```

- `relay` never imports `platform`. One artifact, DO class, migration chain,
  binding contract, and protocol run standalone or inside WfP.
- `deployment` owns mechanics shared by `bun run dev` in B and signed promotion
  into A. Callers differ only in source immutability, target, authority, and
  failure policy.
- Stable `gssh` is firmware: start/setup/status/doctor/update/recover, identity,
  enrollment, and headless machine hosting. Routine project/workspace/goal/
  review/artifact/process/cloud commands disappear after web + SDK parity.
- No CLI compatibility period, aliases, SDK-to-CLI calls, or duplicated command
  handlers. Each domain cutover migrates every caller and deletes its old tree.
- Recovery floor = channel-installed previous bootloader generation plus a
  rebuildable local DB. Self-modification may replace everything above it.

## 17. Shared replacement engine

Entrypoints:

```text
bootloader, cli, daemon, agent-worker, offload-worker, web,
relay-worker, relay-do, platform-dispatch, platform-api,
local-database, cloud-schema
```

Each declares artifact/build/dependency/drain/replace/health/rollback policy.
`Bun.build` import-graph hashes identify changed entrypoints.

- Web: atomic asset-generation swap → code-version event → client reload.
- Agent worker: stop admissions → finish turn/tool boundary → persist → recycle.
- Offload worker: stop queue intake → finish jobs → recycle.
- Daemon: stop admissions/RPC mutations → successor generation socket/health →
  handoff. Broker-held PTYs/processes survive.
- Bootloader: stage, hash/signature verify, health probe, atomic pointer swap;
  previous generation retained.
- Relay Worker/RelayDO: stop enrollment/new tunnels → persist → reconnect notice
  → deploy code/migration → machines/clients reconnect. Session/PTY authority
  remains on endpoints.
- Database/schema: checkpoint first; run exact migration proven in B; declare
  forward-only effects. Never claim rollback that cannot restore data.

Development and production consume the same content-addressed artifacts and
executor. B allows dirty source and agent authority; A requires immutable
artifacts and a user signature.

## 18. Multi-machine updates

- Release transport is git fetch from a user-owned follow repository; relay
  traffic never carries source/update bytes. N machines have read-only deploy
  keys; human/user authority pushes.
- No current machine is special. Promotion names the fleet/environment targets
  and their expected generations.
- We do not preserve arbitrary mixed-version protocol compatibility. An
  approved fleet update drains online participants; offline machines are fenced
  and converge through the stable bootloader before rejoining.
- Fork-on-first-self-mod provisions a user-owned follow repo; no maintainer
  concept and no requirement that users host git servers.

## 19. Portable Cloudflare relay and optional Workers for Platforms

`packages/relay` is a portable Cloudflare application:

```text
standalone: route → Relay Worker → user RelayDO → user R2
hosted:     dispatch Worker → same relay artifact as WfP User Worker
                            → user RelayDO → tenant bindings
```

- RelayDO is the tunnel: one outbound machine WebSocket multiplexes terminal,
  agent, machine control, enrollment, development HTTP/WebSockets, and
  coordination channels. Hibernation attachments restore socket identity.
- Users may modify and redeploy Worker code, RelayDO code/migrations, routing,
  and custom tunnel protocols. The WfP Upload Worker API supports exported DO
  classes, SQLite migrations, limits, and subsequent rename/delete steps.
- Standalone target: user Cloudflare account, direct Wrangler deployment, user
  pays Cloudflare, no GitSpace credit system.
- WfP target: GitSpace dispatch namespace, tenant-scoped script/DO/resources,
  GitSpace supplies domain/resources and bills credits. Platform code is
  optional and never imported by relay runtime.
- WfP isolation is untrusted mode + hostname-derived tenant dispatch + signed
  deployment admission + tenant-only raw bindings (or mediated shared
  resources). Key prefixes are not isolation.
- Platform-controlled limits work for the dispatched User Worker: four external
  subrequests succeeded, six failed at a configured limit of five; CPU burn was
  terminated. These limits DO NOT contain user-authored Durable Objects:
  25 Worker→DO invocations succeeded, DO-originated `fetch()` bypassed the
  Outbound Worker, and a DO alarm rescheduled independently of dispatch.
- External GraphQL/Logpush metrics DO attribute DO requests/CPU/duration/rows by
  script/class/namespace and R2 operations by bucket. The implemented credit
  prototype provides a versioned gross-list-price microdollar rate card,
  idempotent CreditDO ledger, dispatch reservations, risk reserve, automatic
  quarantine, and `force=true` deletion; beta remained healthy throughout
  alpha exhaustion/deletion.
  Usage capture must stream into platform-owned immutable ledger storage before
  destructive suspension: after force-deleting alpha, a later namespace query
  no longer returned its rows, while the pre-delete capture remained usable.
- **Blocking result**: Cloudflare exposes no externally enforced per-tenant DO
  instance count or aggregate burn-rate cap. Metrics are delayed; a malicious
  DO can create more objects/alarms during that window. Therefore maximum
  uncollected exposure for arbitrary public user-authored DO code is NOT
  finitely bounded with current controls.
- Standalone BYO remains safe economically because Cloudflare bills the user.
  Hosted WfP may allow arbitrary RelayDO code only after one of: Cloudflare
  supplies a hard aggregate tenant cap/subaccount boundary; users post a
  platform-acceptable externally enforceable reserve; or hosted mode constrains
  DO code behind a platform-owned state capability. Do not paper over this with
  delayed analytics.
- The account's bucket holds artifacts/session segments/reports and exposes
  object sizes, hashes, access timing, and billing. The account Worker reads
  every object, and encryption at rest depends on the install (section 10). Do
  not describe this custody model as operator-blind.
- Normal HTTPS development tunnels terminate TLS at Cloudflare and are not
  content-blind; encrypted GitSpace protocol channels remain E2E. Document the
  distinction.
- Trusted product/control origins use `gitspace.com`; untrusted user relay/app
  origins use `gssh.dev`, exact-audience auth, and `__Host-` cookies.

## 20. Code-mode SDK, typed handlers, broker, and event doctrine

- Agents retain the full capability surface they had through CLI, but as code:
  `space.*` is the current workspace; `gitspace.*` covers projects, workspaces,
  machines, users, cloud, deployments, and fleet administration.
- One canonical typed handler owns each operation. Web RPC and code mode are
  adapters. The remaining recovery CLI adapts only bootloader operations.
- Every fallible operation returns `Promise<Result<T, E>>` through the single
  workspace `better-result` v3 runtime. Browser RPC uses `result-rpc`: the
  browser-safe contract owns codecs and declared public error definitions;
  core/machine own handlers and routers. Browser code never imports a router.
  Expected failures cross as rehydrated tagged values; broken invariants and
  undeclared exceptions become sanitized internal failures plus private
  incident signals.
- No public generic exec, argv construction, stdout parsing, CLI fallback, or
  CLI-only agent capability at completed cutover.
- `space.processes.*` uses OMP broker; GitSpace owns meaning/policy/events while
  broker owns bytes/process lifetime. Raw-stdin latency gates PTY ownership.
- **Push facts, pull bytes**: full snapshots only for connect/resync; normal
  updates are workspace/block scoped; streaming text uses append deltas; large
  live payloads truncate while committed history remains authoritative.
  OMP 18 + commit `b972282` implement the first skinny-event cut.
- Browser Relay connects the extension directly to the account Worker and uses
  signed workspace/group/origin grants. Headless runs in cloud Browser Rendering
  or private-pipe machine Chromium. Logged-in browser access is never ambient.
- Browser RPC stays on result-rpc's native transport for queries, mutations,
  and active-pane streams. One synchronization owner shares each resource
  channel; components subscribe to its cache rather than opening transports.
  Committed SQLite change logs provide monotonic cursors, bounded retention,
  replay, and explicit resynchronization when a cursor is expired or ahead.
  Private DO watches return an owned `{ stream, lifetime }` RPC result;
  consumers dispose the entire result, not just the byte reader. The explicit
  `RpcTarget` lifetime removes the idle producer's listener and settles its
  pending pull. Byte-stream cancellation alone does not reliably do this
  across RPC. Platform, tenant, and sandbox provider Workers enable
  `enable_request_signal` and `request_signal_passthrough` so HTTP disconnects
  also reach stream consumers. Cloud machine RPC streams (terminal output,
  events) never cross Durable Object RPC, where an AbortSignal cannot be
  serialized: the platform Worker resolves the placement and fetches the
  sandbox Worker itself, and the sandbox Worker reaches its machine object
  through `stub.fetch`, so a browser disconnect cancels the container stream.
- The sidebar shares one `account-directory` channel for projects, machines,
  workspace definitions, and placements. `GET /v1/directory/events` uses a
  signed, origin-checked WebSocket accepted through `ctx.acceptWebSocket` in
  the existing `UserProjectIndexDO`. Its snapshot/change envelopes contain the
  compact account projection, not workspace contents or transcript payloads.
  Project, space, and fleet authorities publish through transactional,
  coalescing durable outboxes. Retry/delivery alarms exist only while work is
  pending; the directory never holds source HTTP watches or polls idle sources.
  One-time hydration and subsequent publications are source-cursor fenced;
  deletion tombstones prevent late native state from resurrecting removed rows.
  Reconnect replays the durable cursor or explicitly resynchronizes. Grant
  chains, revocation, and account availability are rechecked before disclosure.
  Native sidebar enrichment is a finite read for changed projects/holders;
  late responses must still match the current holder and space generation.
- Local HTTP goes directly to the machine. Remote HTTP/streaming HTTP is
  tunneled through RelayDO over the machine's required outbound WebSocket.
  An `e2eFetch` wrapper encrypts ordered request/response stream records with
  the browser↔machine session key, so RelayDO routes opaque bytes while
  result-rpc still sees ordinary Fetch requests and responses.
- WebSockets carry interactive transports and hibernating push channels, not
  application RPC calls: terminal, CDP/browser control, service WebSockets, the
  account directory, and the machine's outbound NAT tunnel. Static assets,
  RPC, transcript ranges, and artifact bytes use HTTP. Fact queues are
  bounded/coalesced; overflow closes with an explicit resync requirement
  rather than accumulating memory.
- ReflectDB is deferred. Possession deliberately prevents ambient multi-master
  writes; result-rpc subscriptions/cache cover current live-state needs.
  Reconsider offline sync only for low-risk personal UI state such as notes,
  read markers, and saved views.

## 21. GitSpace 1.0 build spine

1. Land this rewrite and create the minimal Bun workspace skeleton:
   `protocol`, `relay`, `relay-deployment`, `platform`.
2. Extract protocol/crypto without semantic change; preserve known-answer and
   authorization tests.
3. Build portable Relay Worker + RelayDO; deploy standalone in our Cloudflare
   account. Prove hibernating machine/browser sockets and custom HTTP tunnel.
4. Build one relay artifact once; deploy the identical hash through WfP for two
   tenants. Prove DO migration/state preservation and cross-tenant isolation.
5. Hostile-tenant/credit spike: completed. Attribution, encrypted tenant R2,
   ledger/reservation/quarantine/force-delete work; arbitrary user DO burn is
   unbounded across the analytics delay because no instance/aggregate cap exists.
6. **Architecture gate**: choose/obtain an externally enforceable hosted DO
   containment boundary. Standalone arbitrary RelayDO remains valid. Do not
   public-launch arbitrary WfP RelayDO code before this gate passes.
7. Build shared `deployment` engine; `bun run dev` replaces B through it, and
   user-approved promotion installs the exact proven artifacts into A.
8. Consolidate mutable local state into `gitspace.db`; make rescan/rebuild a
   supported recovery path.
9. Build canonical typed handlers + `better-result`, then full
   `space.*`/`gitspace.*` parity and web adoption domain by domain.
10. Adopt OMP broker for processes/PTYS; delete tmux-lite process ownership.
11. Rebuild mini-apps as `drive://` artifact trees backed by named broker
    processes and development-tunnel routes; remove inline `.gssh.html` state.
12. Add R2 artifacts/session mirrors, shares, and move/resume.
13. Delete routine CLI, local relay/cloudflared architecture, scattered state
    files, old handlers, and compatibility shims.
14. Add platform email, settings sync, checks/placement, and remaining fleet UX
    on the proven substrate.

Already completed: OMP SDK 18.0.6 migration (`f061638`), first skinny-event
cut and atomic local takeover (`b972282`), OS sandbox issue #135, delegate
issue #136, transcript-images issue #146.

## 22. Operations / issue sequence

Execute one by one; each ticket must name the package/replacement unit it owns.

1. DONE “FLEET 1.0 rewrite” — stale local-relay/D1/full-CLI/dev-promote
   assumptions replaced.
2. DONE “GitSpace 1.0 monorepo substrate” — Bun workspaces + minimal packages.
3. DONE “Portable relay standalone spike” — Worker + user RelayDO + hibernating
   sockets + encrypted frame echo + custom dev HTTP tunnel.
4. DONE “Canonical relay deployment manifest” — one artifact/migration/binding
   declaration renders Wrangler and WfP metadata, including tenant R2.
5. DONE “WfP two-tenant relay spike” — same artifact hash, user-authored DO
   migration, binding/hostname/R2 isolation.
6. DONE “WfP hostile tenant + credit ledger” — encrypted tenant R2, external
   attribution, rate card, idempotent ledger, admission reserve, exhaustion
   quarantine, and force deletion. Result: no finite arbitrary-DO exposure bound.
7. GATE “Hosted user-authored DO containment” — obtain Cloudflare aggregate
   tenant limit/subaccount isolation, or choose a constrained hosted state
   capability. Standalone arbitrary RelayDO remains supported.
8. DONE “Shared replacement engine core” — signed immutable plans, dependency
   expansion, SQLite journal/recovery, drain-all/stage/activate/health/commit,
   reverse rollback, frontend pointer swap, machine socket handoff with database
   checkpoint/migrate/restore, OMP worker drain, and broker PTY fence. Wiring
   real hosts belongs to operations 9/13/14.
9. IN PROGRESS “GitSpace B package-script self-development” — root `bun run dev`
   is now a thin watcher/plan submitter. The same exported
   `ReplacementEnvironment` mechanics can host sandbox B or current A. It builds
   content-addressed machine and frontend artifacts, invokes the shared engine,
   checkpoints/migrates SQLite, health-gates successors, switches stable RPC and
   asset endpoints, preserves the OMP session, emits `code-version`, reloads the
   browser, and coalesces source changes. User-signed immutable B→A promotion,
   auth-broker-isolated OMP configuration, and sandbox relay/R2 allocation remain.
10. IN PROGRESS “One local GitSpace SQLite” — Drizzle Kit now owns the first
    `packages/core` schema and migrations for projects, possessed workspaces,
    artifact scopes/cache, OMP sessions/transcript offsets, and promotions.
    Restart recovery is proven across a closed/reopened database. Repository
    rescan and migration/deletion of the 0.x stores remain.
11. IN PROGRESS “Canonical handlers + better-result/result-rpc” — browser-safe
    contracts, reified tagged errors, bootstrap/possession/session handlers,
    Fetch router, bounded fact log, live React client, and encrypted unary/
    streaming adapters are proven through real HTTP wire tests. Complete every
    remaining domain and the SDK adapter before calling parity.
12. NEW “Full code-mode parity + CLI removal” — `space.*`, `gitspace.*`, migrate
    every caller, delete routine Commander tree.
13. Rewrite #131 as OMP broker adoption; raw-stdin gate; delete process runner,
    watchdog, scheduler, and tmux-lite PTY ownership when proven.
14. IN PROGRESS under the shared deployment engine: machine and frontend
    generations both drain/stage/activate/health/commit through common
    environment hosts. Machine replacement switches the stable RPC endpoint;
    frontend replacement switches the stable asset generation and reloads the
    browser; the same OMP session survives. Stable bootloader promotion and
    wiring installed `gssh web` to the common current-environment host remain.
15. IN PROGRESS “R2 artifacts + session mirrors” — the first
    capability-scoped `drive://` projection now provides base/current/sibling
    views, lazy object fetch, local materialization,
    generation-CAS manifests, and explicit workspace→base
    promotion. Shares, chunked large blobs, remote ref authority, eviction
    policy, and fleet move/resume remain.
16. NEW “Workspace email on platform domain” — default-branch allowlist,
    DKIM/SPF gate, plaintext-at-MX disclosure, sealed MIME in R2.
17. NEW “Broker-backed local mini-apps” — `drive://apps/<id>` artifact tree,
    named OMP process, readiness/logs/route reference block, immutable promote/
    share snapshot; delete inline `.gssh.html` program state.
18. DONE “First local 1.0 vertical slice” — `packages/machine` enforces and
    reopens one main agent per possessed workspace plus one project agent at the
    base repository. Project and workspace sessions keep isolated OMP identities,
    transcripts, and writable artifact scopes; scope migration preserves existing
    workspace transcripts. Semantic transcript events survive database/machine
    replacement. `packages/blocks` reduces OMP history into turns, nested side
    agents, typed interactions/content, and coalesced transport blocks.
    `packages/web` now uses the panel-first shell: no top bar, left app
    navigation with status-sorted active work and an indented project/workspace
    hierarchy, agent focus plus floating context capsule, combined right context,
    wide Kanban/project canvases, and mobile bottom navigation. Desktop project/
    workspace agent routing, agent/context/Kanban, and mobile agent surfaces are
    browser-verified.
19. IN PROGRESS “Worker credential authority” — `packages/auth-worker` proves a
    Worker-compatible per-user CredentialVaultDO, root-signed machine grants,
    signed/replay-protected access requests, at-rest vault sealing, per-request
    refresh leases, revision-CAS token rotation, refresh-uncertain fail-closed
    state, and machine-sealed access responses. Anthropic and OpenAI Codex
    refresh under Workers and pass
    local DO simulations. None are copied now: one narrow
    `@oh-my-pi/pi-ai` patch adds a Worker-only bounded HTTP/error core plus
    provider-specific portable refresh modules; each original OMP adapter calls
    the same module and maps portable errors back into its existing `OAuthError`
    contract. A pristine `bun install --force` applies the patch. Upstream these
    modules and delete the patch once released. The DO now exposes OMP's native
    auth-broker health/snapshot/conditional-fetch/refresh routes; self-development
    imports existing local OAuth rows into the DO, then launches OMP with only
    `OMP_AUTH_BROKER_URL` and `OMP_AUTH_BROKER_TOKEN`. A real Codex turn completed
    through `RemoteAuthCredentialStore` while the refresh token remained absent
    from the client snapshot. Live deployment, scoped incarnation bearer grants,
    remaining providers, SSE snapshot streaming, and uncertain-refresh recovery
    remain.
    Provider quota lookup is machine-owned, including Anthropic and Codex:
    the maintained OMP patch leaves aggregate usage, per-account ranking, and
    response-header quota updates on AuthStorage's local provider/cache path.
    The broker owns credentials and coordinated OAuth refresh, not provider
    quota polling; the account Worker does not expose `/v1/usage`. Successful
    local reports use OMP's five-minute cache with jitter and per-process
    in-flight coalescing. This cutover requires the patched OMP runtime together
    with the account Worker change; an old runtime still calls the removed route.
    Cloud credential writes bypass the machine's provider coordinator. Provider,
    model, and usage reads therefore revalidate its AuthStorage against the
    backing store; concurrent reads share that refresh. A changed credential
    generation is propagated through the existing OMP auth-reload path before
    returning the refreshed view. Failed propagation is not acknowledged, so
    the next read retries it even if the machine cache is already current.
    Adding, replacing, or removing a vault key does not require restarting
    live sessions to refresh their credentials.
20. DONE “Portable space checkpoint substrate” — one versioned manifest and one
    hierarchical key builder keep repository state at `projects/<project>/repo`
    and agent/artifact/checkpoint state under its owning space. The machine uses
    temporary Git indexes to preserve HEAD, staged and unstaged trees, modes,
    symlinks, and policy-approved untracked files without touching visible
    history; a supervised per-project walgit process publishes immutable refs.
    Application-data objects carry OMP, transcript, and artifact
    manifests through the signed Worker API into the dedicated `DATA` R2
    binding. `SpaceAuthorityDO` generation-fences close/open. Git storage is a
    separate bucket: walgit uses S3 against RustFS in development and R2 in
    production. `bun run dev` runs that exact topology with programmatic
    Miniflare, persistent local R2/DO state, RustFS, and a packaged walgit
    binary. Result RPC delegates close/open only to `PortableSpaceLifecycle`;
    there is no direct local stop/release/start path. The live integration test
    deletes repository and OMP state, reconstructs an empty target, restores
    staged/unstaged/non-ignored untracked state, excludes ignored secrets,
    resumes the canonical agent, and accepts another prompt.
    Destructive close also requires the repository root to be beneath the
    machine's managed-space root; self-development source checkouts and other
    externally owned paths fail closed before deletion.
    Activating a retained creation with no published initial checkpoint first
    retries the retained-checkout release/open path, fenced by local and
    authoritative ownership and generation—even if its definition already says
    active. Only a published, reopened checkpoint permits activation; storage
    failure leaves the definition unchanged.
    Restore returns the post-recovery generation and does not delete the checkout.
    The move demo adds a user-scoped `FleetCatalogDO`, separate per-machine
    SQLite projections, and client-orchestrated source close plus target open.
    `bun run demo:move` runs two isolated machines behind one browser transport
    directory. Verification moved generation 1 on Machine A to generation 3 on
    Machine B, deleted the complete Machine A root, preserved the canonical
    agent and OMP ids, restored staged/unstaged/untracked Git state, and accepted
    a new target prompt while rejecting the stale source generation.
    The prototype database history was intentionally reset at this boundary:
    the fresh schema has only `projects`, `spaces`, `space_placements`, and
    space-owned agent/artifact rows; no legacy project/workspace session columns
    or local-only workspace lifecycle RPC remain.
    Machine/control transport is one canonical signed envelope: device key,
    capability grant, timestamp, UUID nonce, operation, payload, and Ed25519
    signature. The Worker verifies it against its isolate-cached device registry
    within a 60-second clock window (no replay nonces) before routing
    generation-checked space operations to `SpaceAuthorityDO`; the machine
    implements the same authority interface through `CloudSpaceCheckpointAuthority`.
    Managed Cloudflare image replacement now uses durable account-scoped
    objects, cloud restart markers, and generation-fenced recovery
    into an empty machine root. Artifact manifests are restored before agents
    start. Agent artifact synchronization applies changes against its mounted
    baseline; an older mount cannot erase newer Inspector additions or edits.
    Managed containers stay awake until explicitly slept or destroyed. Resume
    waits for the replacement container's control port before using SDK sessions.
    Provider image choice is tenant-owned in Settings → Machines. Choose a
    platform default or any compatible registry-qualified OCI image pinned
    `@sha256:<64 lowercase hex>`. The account default pins the resolved digest
    for future provisioning; it never follows platform changes automatically.
    Initial default lookup does not block an explicit selection or overwrite
    one that has finished verification. On first use, the provider waits up to
    60 seconds for the image Worker's container namespace, then up to 60 seconds
    for its immutable Container Application to report prepared image capacity
    (`health.instances.healthy > 0`) before making one startup compatibility check.
    Cloudflare's [generated application health contract](https://github.com/cloudflare/workers-sdk/blob/main/packages/containers-shared/src/client/models/ApplicationHealthInstances.ts)
    defines `healthy` as prepared instances for a Durable Object-bound application;
    neither active containers nor the declared `instances: 0` is a readiness gate.
    Other instances may still be scheduling or starting. Every readiness read
    rechecks the application identity, namespace, image, and resources.
    A readiness timeout returns `COMPUTE_APPLICATION_PENDING` (503), leaves the
    deployment unready, and retains its identities for reconciliation without
    another upload or application allocation. API errors and failed compatibility
    checks are not retried or hidden. [First-time image provisioning can take
    several minutes](https://developers.cloudflare.com/containers/guides/deploy/#deploy-from-your-machine),
    so the bounded wait is not a guarantee that every image provisions in one request.
    Each existing machine has its own Change image action and durable progress,
    failure, retry, and safe-cancellation controls. Image and native/runtime
    release selection remain independent; inheriting our image is optional.
    The account SDK exposes `machine.createSandbox({ image?: selection })`,
    `machine.image.defaults.get/set`, `machine.image.list/events`,
    `machine.image.set({ machineId, operationId, selection })`, and
    `machine.image.retry/cancel({ machineId, operationId })`. Selection is
    `{ kind: 'platform-default' }` or `{ kind: 'custom', image: digest }`;
    omission at provisioning uses the account's pinned default.
    Image mutations require an account-scoped `deployment.control` device grant.
    Settings no longer creates SDK keys (API clients, TEAMS-DESIGN §10); an
    existing version-2 key works until 30 days after the account's cutover.
    A script signs in as a bot with a client secret instead. `createGitSpaceClient({ key })` signs
    requests and supplies that identity without caller-added routing headers.
    The platform's `CF_API_TOKEN` needs **Workers Scripts Write** and
    **Workers Containers Write** for its Cloudflare account. The provider uses
    that credential to provision immutable Worker/container slots; it never
    passes the credential into tenant image Workers or containers.
    The account pre-stages the provider image before fencing the selected
    machine, checkpoints its workspaces, selects only that machine's provider
    deployment with the operation UUID, resumes it, and verifies the running
    digest plus restored workspace identities before lifting admission.
    Registry rejection leaves the existing image untouched. Checkpoint and
    recovery failures remain durable. Retry with the same operation UUID;
    cancellation is refused once a provider switch may have happened. No
    shared container application or another tenant's machine is updated.
    A bad immutable candidate is not a retry-only dead end: choose **Recover
    with another image** (preselected to the last confirmed digest), or call
    `machine.image.recover({ machineId, operationId, recoveryOperationId,
    selection, discardUncheckpointedCandidate?: boolean })`. The new UUID
    supersedes the failed operation without lifting its admission barrier.
    Recovery prepares the selected image and checkpoints the actual candidate.
    A provider may reuse inherited source checkpoints only with durable proof
    that no candidate container start was attempted, including custom
    ENTRYPOINT/CMD execution—not merely a failed readiness probe. Ambiguous
    start/pull failures require checkpointing or explicit discard. If a started
    candidate cannot checkpoint, recovery remains
    blocked unless the user explicitly enables discard and confirms data loss.
    That consent records the authenticated device and time. The provider must
    return an idempotent stopped-candidate receipt bound to the old and recovery
    UUIDs before account authority fences stale workspace generations and
    restores their last committed manifests. This last resort loses
    uncheckpointed candidate work; it never claims that work was preserved.
    Failed stop receipts or incomplete workspace recovery retain the barrier.
    Production verification replaced the entire container disk, advanced space
    generation 3 to 5, preserved HEAD, staged/unstaged/untracked bytes, symlinks,
    executable modes, binary artifact bytes, and canonical agent/OMP identities.
    The resumed agent recalled its pre-replacement conversation marker.
    Ignored files remain excluded. This protects planned, drained replacement,
    not uncheckpointed edits lost in an abrupt disk failure. Legacy beta cloud
    machines without complete checkpoints were intentionally reset.
21. Keep: side-agent read tier; checks/placement; runtime/fleet view;
    browser-relay grant; subagent report/blame capture; worker wedge capture;
    isolinear pilot. Sequence them after the 1.0 substrate they consume.

The portable relay data plane is proven standalone and under WfP. Hosted
arbitrary user-authored DO containment is not. Local DB/SDK and standalone work
may proceed; public hosted RelayDO execution waits at operation 7.
