# GitSpace Development Guide

GitSpace is a browser workspace for coding agents across local and cloud machines. The current implementation lives in `packages/`.

## Current CLI and agent interfaces

- The current CLI is **`gitspace`**, implemented in `packages/cli/src/index.ts` and exposed by `packages/cli/package.json` and `bin/gitspace`.
- The old `gssh` product has been removed. Its command tree and configuration paths are not supported by the current CLI.
- Embedded Pi agents use the cloud runtime's typed tools, including `environment`, `space_workspace`, retained workflow tools, and project-granted MCP connections. Check their current schemas and matching skills rather than translating old CLI commands into invented APIs.
- Verify commands against `packages/cli/src/index.ts`, `gitspace --help`, and [the current CLI reference](packages/docs/src/cli-reference.mdx). Label proposed commands as proposals until implemented.
- [README.md](README.md) describes current onboarding and development. User documentation lives in `packages/docs/src/`.

## Hot tenant deployments

GitSpace supports hot tenant deployments as a first-class development workflow.
Before deployment work or advice, MUST read
[the tenant deployment skill](.agents/skills/gitspace-tenant-deployment/SKILL.md).
This account release flow governs tenant source deployments.

- Use the canonical tenant launch flow, not manual process restarts, deployment
  pointer edits, or host/image replacement.
- Shared-contract changes determine the compatible release target set. Apply
  that set through the normal launch flow; do not treat it as a separate
  deployment project or a reason to stop at a compatibility warning.
- Honor deployment authorization already given for the current tenant and
  task without asking again. Code-only or documentation-only requests do not
  authorize a live launch. Do not bypass product approval gates or expand the
  authorized scope to other tenants, platform releases, or destructive actions.
- Follow launch progress through activation or failure. Report the tenant,
  source workspace, release, targets, and observed result. A successful build
  or accepted launch is not proof that the tenant runs the new code.

## Keep GitSpace tenant- and company-agnostic

`gitspace.sh` is a multi-tenant product. Never hardcode any single company's or repository's workflow, review rubric, PR label convention, environment naming, or internal tooling into GitSpace's built-in agents, default skills, phase addenda, or worker prompts.

- Put **generic, reusable primitives** in `gitspace.sh` (e.g. `slack_post`, per-project review instructions, project skills, automations, generic hooks).
- Put **company- or repo-specific policy** (PR review rubrics, evidence checklists, preview-label rules, Slack channel conventions, internal URLs) in that project's own **Project Skills**, **Project Environment instructions**, or **Project Automations** — never in `gitspace.sh`.
- Use **invented names** in code, tests, tool texts, docs, specs and commit messages: Crumb & Co, Riverbend Bakery, Maya. Never a real customer, person, company domain, repository or workspace. This repository is public, and a pushed commit stays public after a later one removes the name.
- Before every push, run `bun run check:private-names`. It reads the names to look for from `.private-names` at the root, one per line, or from the variable `PRIVATE_NAMES`. Git ignores that file; never commit it or paste it anywhere. With no list the check fails: ask for one.

## Platform and tenant split

Accounts upgrade their own GitSpace through releases; anything in the platform (`packages/platform`, the platform
Worker, platform-level scripts and bindings) is frozen for every tenant until the operator changes it. Keep the platform
as thin as possible.

- The platform owns only what needs the operator's Cloudflare credentials or must hold across tenants: routing hosts to
  tenants, uploading a tenant script with its bindings and migrations (then health check and revert), provisioning
  storage and Artifacts, scoped storage credentials, suspend, quarantine, credits and billing, compute-provider secrets,
  and usage and storage watchdogs.
- Everything else ships in the tenant release, including new workers (load them with the tenant's Worker Loader, not
  as platform scripts), routes, file serving and compatibility checks.
- A new platform resource source, route or platform-level script needs the user's explicit approval.
- The platform deploys releases it does not fully understand: it ignores resource sources it does not know rather than
  refusing the release.

## Browser-first workflow

Create and recover accounts at [platform.gitspace.sh](https://platform.gitspace.sh). Manage projects, workspaces, agents, and releases in the browser. Cloud-only use requires no local CLI.

To connect a computer, use **Settings > Machines > Add a computer** and the browser-generated pairing command:

```sh
gitspace machine setup --pair <token>
```

The client downloads the verified account-managed runtime. It does not require a source checkout or separately installed Bun. Local machine commands include:

```sh
gitspace machine status
gitspace machine start
gitspace machine stop
gitspace doctor
gitspace open
```

These commands operate a linked machine; they are not the agent's workspace-management API. See the CLI reference for options and restrictions.

## Current source map

| Area | Source |
| --- | --- |
| Local client | `packages/cli/` |
| Account browser app | `packages/account-web/` |
| Tenant control plane and durable authorities | `packages/account-worker/` |
| Machine attachments, lifecycle runner, workspace recovery | `packages/account-machine/` |
| Cloud Pi harness and durable workspace runtime | `packages/runtime-core/`, `packages/runtime-workspace-do/` |
| Signed machine effects and process supervision | `packages/runtime-machine/`, `packages/supervisor/` |
| Runtime contracts, provider authentication and model catalog | `packages/protocol-runtime/`, `packages/provider-auth/`, `packages/catalog/` |
| Shared RPC and credential contracts | `packages/protocol/` |
| Agent, environment, workspace, and synchronization contracts | `packages/protocol-agent/`, `packages/protocol-environment/`, `packages/protocol-workspace/`, `packages/protocol-sync/` |
| Core persistence | `packages/core/` |
| UI and transcript blocks | `packages/ui/`, `packages/blocks/` |
| MCP server | `packages/mcp-server/` |
| Release tooling | `packages/deployment/` |
| Platform, operator, and cloud provider services | `packages/platform/`, `packages/operator-worker/`, `packages/operator-web/`, `packages/sandbox-worker/` |
| Current user documentation | `packages/docs/src/` |

Follow existing package boundaries and typed contracts.

## Lifecycle, sessions, and artifacts

- Before repository setup or lifecycle work, read the `workspace-lifecycle` skill. Use `.gitspace/bundle.json` and the existing `.gitspace/lifecycle/` phases, not the old pre/setup/select/remove hooks.
- Preserve content approvals, durable run identities, machine/placement fencing, cancellation, and uncertain-effect recovery. Authentication or user input does not approve code or authorize a cloud rerun.
- Checkpoints preserve supported Git changes, references to cloud conversation state, and GitSpace evidence. Code repositories use Artifacts; `drive://` evidence is separate. Checkpoints do not preserve installed packages, ignored files, arbitrary home-directory state, or machine credentials.
- Do not assume a workspace move copies the machine disk. Keep project state separate from disposable machine state.
- Use the `workspace-services` skill for services and `space-artifacts` for artifact publication. Do not substitute legacy CLI commands for these interfaces.
- Pi session state, inference, login, refresh and account selection belong to the cloud. Machines execute authorized effects; do not add a machine inference fallback. Preserve bounded history and durable recovery when modifying these paths.
- **No polling.** Never schedule a wake, alarm, timer or retry to check whether something has happened yet. Wake work from the event that finishes what it waits for: a run ending, a message arriving, a commit. A Durable Object alarm exists only for (1) a deadline the work itself names (a job's timeout, a sleep until a time); (2) the heartbeat that resumes in-flight work after the object is evicted; (3) a retry after a failure, with backoff and a point where it gives up and tells someone. A wake that re-arms itself when there is nothing due is a bug: an idle object must hold no alarm, timer or open request, and is billed for every hour it stays awake.
- **A conversation entry holds only what the model reads.** pi rebuilds a turn's context by reading every entry since the conversation's last compaction, whole, so every byte stored in that range is read, parsed and held again on each cold turn, and counts toward the workspace object's 128 MB, whether or not the request carries it. Anything the model never receives does not go in an entry at full size: an entry hidden by an `omit` edit (a codemode child's output: a stub and a `result://` reference, the whole text in the tool-result store), payloads only the UI shows, copies kept for later. Put it in the tool-result store, a document or a side table, and keep in the entry only what the model is sent. Check a change with the `workspace_entry_sizes` log: a turn reads its range's bytes, and its fields (`rangeFields`) show where they are. Known exception, open: an assistant reply's `diagnostics` (pi-ai's provider notes, such as Anthropic's input transformations, a strict-tools fallback or a transport failure; about 9 KB a reply on Anthropic, never sent to a model, read by nothing in GitSpace) still ride in its entry; a side table keyed by reply would keep them without the per-turn read. Usage and cost are the reply's `usage`, not its diagnostics.

## Security

The current production RPC path is not fully end-to-end encrypted. Account Worker, relay, and machine hosts are part of the documented trust boundary. Do not repeat the legacy claim that the relay cannot decrypt any application traffic.

Device signatures authorize requests. Machine credentials are sealed to machine keys. Stored files are encrypted with the account's scope keys on Cloudflare only: a Cell install ignores those keys (`docs/FLEET.md` §10), so never say stored files are encrypted, or unreadable after a deletion, without saying where. Check the actual capability and project/workspace scope for each operation; transport encryption alone is not authorization.

See the current [security documentation](https://docs.gitspace.sh/security/remote-access). The local client stores identity/runtime state under `~/.config/gitspace/`; use current code and docs for specific paths rather than the old `~/gitspace/.identity/` layout.

## Development and verification

From a development checkout:

```sh
bun install --frozen-lockfile
bun run dev
bun run typecheck
```

Root build, test, and typecheck commands target the current packages. Use package-local scripts for focused checks.

Bun module mocks leak between test files in a shared process. Use isolated processes for trusted results, for example:

```sh
bun scripts/test-isolated.ts packages/account-machine/test packages/core/test
```

A single `bun test <one.test.ts>` is also valid. Worker packages use their own Vitest/Cloudflare test commands. Do not treat a broad bare `bun test` run as reliable.

For CLI changes, exercise the actual current entrypoint, for example `bun packages/cli/src/index.ts --help`. For UI changes, verify the actual browser surface. Do not run setup, lifecycle, or deployment effects merely to inspect them.

Use TypeScript ESM and existing package-local error, logging, authorization, and validation patterns. Check current manifests for dependencies instead of copying assumptions from the legacy root implementation. For all TypeScript work, read [the type-system skill](.agents/skills/type-system/SKILL.md): owner-connected types, zod at boundaries, `better-result` errors, no laundering casts, and `*.typecheck.ts` type tests.

## Documentation

- [README.md](README.md): current onboarding, development, deployment boundaries, and recovery limits.
- [CLI reference](packages/docs/src/cli-reference.mdx): supported client commands.
- [Workspace lifecycle](packages/docs/src/workspace-lifecycle.mdx) and [lifecycle reference](packages/docs/src/lifecycle-reference.mdx): environment behavior and approval contracts.
- [Fleet architecture](docs/FLEET.md): native runtime and fleet details.
- Relevant skills provide task-specific agent interfaces. Keep this file short; do not duplicate a large command reference that can drift from its implementation.

<!-- polylane:start -->
## Investigate production with Polylane

[Polylane](https://polylane.com/?ref=github.onboarding-pr) is an AI production engineer. It monitors deploys, telemetry, provider incidents, and your infrastructure. It records suspected problems as Issues. It investigates them and proposes fixes as pull requests. It connects to this repository and serves coding agents through the [Polylane MCP server](https://mcp.polylane.com/mcp).

- For a production question about an error, spike, deploy, or missing signal, query Polylane through its MCP tools before you inspect code.
- When debugging a failure, start from the Issue Polylane recorded. It carries the evidence from its investigation.
- Polylane assesses pull requests in this repository for production impact. Read the impact assessment comment before you merge a change to a production path.
<!-- polylane:end -->
