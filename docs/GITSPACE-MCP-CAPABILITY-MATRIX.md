# GitSpace MCP capability matrix

Status: implementation in this checkout. No live deployment is authorized by this document. The matrix records operation coverage and the checks required before release.

## Goal and coverage

An authenticated MCP client can inspect and control GitSpace through the same in-scope operations as an authorized browser user, within the dedicated backing API client's grant. Bootstrap, enrollment, account recovery, OAuth flows, and protected authentication terminal streams are excluded. Workspace lifecycle recovery remains in scope.

The original inventory contained **195 procedures: 56 queries, 18 subscriptions, and 121 mutations**. The current contract contains **205 procedures: 59 queries, 19 subscriptions, and 127 mutations**, including the browser-only protected terminal subscription. JSON descriptions preserve the existing codec implementations and validation semantics. The separate authority change versions five Inspector codecs to record authenticated client actors; it changes six existing procedure signatures: `inspector.view`, `inspector.overview`, `inspector.workflow.put`, `inspector.workflow.waiveGate`, `inspector.rubric.put`, and `inspector.rubric.appendJudgment`. These changes and the added procedures change the contract fingerprint and require compatible frontend, Worker, and machine builds. Offline availability remains operation-specific.

Existing foundations:

- [Canonical RPC contract](../packages/protocol/src/rpc-contract.ts#L2024): schemas, result types, procedure kinds, and routes.
- [Typed client](../packages/protocol/src/client.ts): signed requests and placement-aware routing. Its package is currently private; this is not yet a published external SDK.
- [Workspace code-mode adapter](../packages/account-machine/src/space-eval-sdk.ts): an existing scoped agent surface, not the whole account API.
- [Frontend actions](../packages/account-web/src/LiveApp.tsx) and [settings](../packages/account-web/src/SettingsPage.tsx): current browser behavior.

## Reading the matrix

R = `readOnlyHint`; D = `destructiveHint`; I = `idempotentHint`; O = `openWorldHint`. T/F are explicit booleans. A dash means D/I is inapplicable to a read-only tool and is omitted. The values mirror the reviewed [annotation table](../packages/mcp-server/src/annotations.ts), audited against each handler's behavior rather than its RPC kind. They are hints, not a substitute for backend authorization.

- **Tool:** named MCP operation backed by the existing signed SDK.
- **Bounded:** finite page, bounded wait, or resource adapter; never an endless ordinary tool result.
- **Split:** existing query has caller-visible effects. MCP requires write authority and advertises those effects rather than claiming read-only behavior.
- **Excluded:** identity bootstrap/enrollment/account recovery, OAuth, or browser-only protected authentication streams.
- **Provenance:** approval authority and actor identity must come from the authenticated grant, not tool arguments.
- **Internal:** transport/context operations retained where needed for frontend parity.

MCP annotations are hints, not an authorization system; see the [MCP specification](https://modelcontextprotocol.io/specification/2025-11-25/schema#toolannotations). The annotation table applies these policies:

- **Read-only** means no caller-visible change. Internal housekeeping such as cache refresh, lease renewal, reconciliation toward recorded desired state, or one-time initialization and migration does not count, so `machines`, `project.list`, `inference.list`, `inference.events`, and `providers.list` are R=T.
- **Destructive** means the call can overwrite, delete, or interrupt existing state. Anything that runs an agent turn or arbitrary code is D=T and O=T because of its possible downstream effects. Reversible selections and toggles (model, thinking level, workspace phase, active profile) and purely additive records are D=F.
- **Open-world** means the call can reach third parties: Git remotes, model and OAuth providers, external MCP servers, or Composio. GitSpace's own Worker, machines, and Cloudflare infrastructure are not open-world.
- **Idempotent** means repeating the same request is expected to leave the same end state as one call, for example deleting a record, stopping a process, or accepting an environment run with the same space/run identity. I=F means **no safe-retry promise is advertised**, not that every repeated call necessarily changes state. Do not infer I=T from a PUT-like name, an expected revision, an operation ID field, a busy check, or nonce replay protection. An optimistic-concurrency failure after a successful write is not an instruction to fetch a new revision and repeat the mutation.

## Permissions and scope

The permission column reports the **current base backend capability**, not a proposed new permission. [`requiredCapability`](../packages/protocol/src/device-grant.ts#L329) supplies it. All requests also require valid authenticated identity, tenant ownership, and scope checks. Tool discovery must hide unauthorized tools, and calls must independently enforce permission even when a caller knows the name.

| Current capability | Meaning and additional checks |
|---|---|
| `rpc.read` | Current query/subscription permission. It does not establish semantic read-only behavior; the Split row is a counterexample. |
| `rpc.write` | Broad ordinary mutation permission. It currently includes sensitive settings, secrets, integration grants, terminal operations, and approval-related inputs. Do not describe it as a narrow workspace-edit permission. |
| `session.prompt` | Required for prompting agents. A prompt may cause arbitrary tool execution. Answering an agent's question also needs `operator.decide`. |
| `fleet.control` | Machine mutations other than image operations. Explicit image selection on sandbox creation additionally requires `deployment.control`. |
| `deployment.control` | GitSpace release changes and machine image mutations. It does not grant platform administration. |
| `devices.manage` | Device revocation and device-management policy. Delegating a new credential also requires a valid delegation chain. |
| `account.admin` | Explicit API-client authority for account administration previously restricted to browser identity. Requires account scope and `rpc.write`. |
| `lifecycle.control` | Explicit API/MCP-client authority for lifecycle approval, including browser origins, revocation, cancellation, recovery, and cloud destruction. Requires account scope and `rpc.write`. Project origin approval applies only where the workspace's committed bundle lists that origin. |
| `operator.decide` | Deciding as the person: answering agents (`runtime.answer`, `answerAsk`; approvals also need `account.admin`), accepting requirements, approving Change Guides, Everything, take over, share links and comments as the person on their Chrome, filing and sharing QA reports, the GitHub accounts the App serves and the person's own login, and pausing, resuming and inspecting storage. Browsers hold it; a client or MCP connection only when granted it, off by default. The account refuses these calls at admission without it ([`requiresOperatorDecision`](../packages/protocol/src/device-grant.ts)); MCP lists them only for a connection that holds it. |

**Account role.** Beside the device's capability, every account RPC batch needs the account action its procedures name in [`PROCEDURE_POLICY`](../packages/protocol/src/teams.ts), checked against the account role of the person the device acts for (TEAMS-DESIGN §3). An MCP connection acts for the person whose device chain issued it, so a Member's connection is refused what a Member is refused, with the role named ("Your account role (Member) can't edit inference profiles"). The account checks the role, and the device's `account.admin` or `lifecycle.control` ([`requiredAdministrativeCapability`](../packages/protocol/src/device-grant.ts)), before it answers a batch or forwards one to a machine.

Only what a browser alone can carry out stays outside MCP for every connection: sign-in redirects and device codes, the GitHub App's manifest and install forms and private key upload, recording an install request the browser made on GitHub, pairing a Chrome (`runtime.browserTrust`), and protected terminal bytes (`terminals.live`).

Scope rules and gaps:

- Account-cloud authorization currently requires an account/user-scoped device. Do not promise that a project-scoped key can call every cloud-backed project/Inspector operation: on the account, a project-scoped grant reaches the `runtime.*` procedures of its projects' workspaces only. See [account device authorization](../packages/account-worker/src/application.ts) and [cloud routing](../packages/account-worker/src/account-cloud-rpc.ts#L497).
- A grant can name **several projects** (`{ kind: 'projects', projectIds }`, two or more; one project is `{ kind: 'project' }`). It reaches exactly those projects wherever a project grant reaches its one: machine-side target checks ([`inputWithinScope`](../packages/protocol/src/device-grant.ts)), the account's runtime procedures, browser watch and dictation ([`scopeAllowsWorkspace`](../packages/protocol/src/device-grant.ts)), and delegation ([`scopeContains`](../packages/protocol/src/device-grant.ts)). Machines on older builds drop such records and so refuse them.
- Machine-side authorization resolves top-level, nested Inspector, and session-only targets to their canonical project/workspace before comparing the grant. Unknown or foreign targets fail closed. A workspace grant cannot write project/global configuration. See [signed RPC](../packages/account-machine/src/signed-rpc.ts).
- The MCP adapter never replaces a narrow backing grant with an account-wide credential. Cloud-backed operations that require account scope remain unavailable to narrow grants.
- Actor labels, reviewer IDs, `actorKind: human`, resource IDs, and workspace paths are input data, not proof of authority. Bind provenance to authenticated identity.
- MCP uses a separate bearer access key on the front and a dedicated existing GitSpace API-client signing key on the back. The signing key stays in protected server storage.
- A read-only backing key cannot invoke queries annotated as non-read-only (currently `mcp.discover`); MCP requires additional write authority for them. `machines` additionally requires fleet control in MCP because listing reconciles the fleet. Read-only mutation RPCs keep their `rpc.write` requirement. Safety annotations do not grant permission.

## Authentication and connection

```text
Standard MCP client + MCP bearer key
  -> tenant /mcp endpoint verifies access and current backing grant
  -> MCP server invokes the existing GitSpace SDK
  -> SDK signs RPC requests with a dedicated API-client key
  -> existing account/machine handlers enforce permissions and execute
```

The endpoint uses the official TypeScript MCP SDK and Streamable HTTP. Clients do not install a GitSpace-specific operation SDK.

### Add an MCP connection

On **Settings › MCP clients**, choose **Connect a client…** and **With a token**, name it, and select its client's scope, permissions, and lifetime. An account-scoped browser with device-management and delegation authority must approve setup. Decide as you, Account administration, Lifecycle control, Device management and Deployment also take a passkey step-up (`mcp-token.create`, docs/PASSKEYS-DESIGN.md), or the recovery key while no passkey is enrolled. An account has any number of connections, for example one per computer or tool; each has its own token, backing client, permissions, and revocation.

The browser signs a dedicated API-client invitation. The account vault generates the signing key, enrolls the client under the connection's label, and stores the key encrypted. It also generates a random 32-byte bearer token and stores only its SHA-256 hash. Setup does not expose the signing key to the browser or MCP client.

Copy the bearer token when setup completes. It appears once, alongside a copyable client configuration:

```text
Transport: Streamable HTTP
URL: https://<account>.gitspace.sh/mcp
Authorization: Bearer <generated-token>
```

A token connection's bearer is its MCP access key: no token exchange, OAuth login, or GitSpace-specific SDK is needed in the MCP client. Keep the token out of repository files, logs, and shared conversations. Clients that sign in with OAuth use the next section instead.

All callers using one connection's token share its API client's authority and audit identity. This is not a multi-user privilege broker; give each client its own connection to tell them apart and revoke them separately. Full in-scope account control requires `rpc.read`, `rpc.write`, `session.prompt`, `fleet.control`, `devices.manage`, `deployment.control`, `account.admin`, and `lifecycle.control`. Administrative permissions remain opt-in. A narrow grant does not gain account authority.

**Replace token…** on a client makes a replacement and immediately invalidates its old token for new requests. Copy the replacement once. Replacing keeps the signing client and its permissions, and other clients are unaffected. If you lose a token, replace it; the server cannot retrieve its original value.

**Revoke…** on a client invalidates its token, revokes its signing client, and removes its stored signing key and bearer hash. Other connections keep working. Revoking the client or any issuer in its grant chain also prevents MCP access. The endpoint checks the current backing grant on every request, including discovery. Requests already executing are subject to their existing cancellation and authorization behavior. A connection whose grant was revoked or expired shows as expired; revoke it and add a new one.

Status reads reveal metadata only. Setup, rotation, and disable use signed browser-only endpoints outside the MCP tool catalog. Every change advances one revision for the account's connections, and a change based on an older revision is rejected instead of silently replacing another browser's work. After an ambiguous setup or rotation failure, refresh status and rotate deliberately rather than retrying automatically.

An account that enabled MCP before connections existed keeps its grant as a connection named "GitSpace MCP", with its token unchanged.

### Connect with OAuth

MCP clients that connect only through OAuth (Claude.ai and ChatGPT custom connectors, Claude Code, other agents) sign in per the [MCP authorization specification (2026-07-28)](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). The account origin is the authorization server and `<origin>/mcp` its one protected resource ([`mcp-authorization.ts`](../packages/account-worker/src/mcp-authorization.ts), loaded only on these routes).

| Endpoint | What it is |
|---|---|
| `401` from `/mcp` | `WWW-Authenticate: Bearer realm="GitSpace MCP", resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"` (with `error="invalid_token"` when a token was sent) |
| `GET /.well-known/oauth-protected-resource/mcp` (also without `/mcp`) | Protected resource metadata (RFC 9728): `resource` `<origin>/mcp`, `authorization_servers` `[<origin>]`, `scopes_supported` `rpc.read rpc.write session.prompt` (what a client asks for by default) |
| `GET /.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414): issuer `<origin>`, every scope, `code_challenge_methods_supported: [S256]`, `authorization_response_iss_parameter_supported: true`, `client_id_metadata_document_supported: true`, token endpoint auth `none`, `client_secret_post`, `client_secret_basic` |
| `POST /oauth/register` | Dynamic Client Registration (RFC 7591), at most 20 per ten minutes per account; unused registrations beyond 200 are dropped, oldest first |
| `GET /oauth/authorize` | Authorization code with PKCE (S256 only), `resource` must be `<origin>/mcp` (RFC 8707); answers go back with `state` and `iss` (RFC 9207) |
| `POST /oauth/token` | `authorization_code` and `refresh_token`, form-encoded; `client_credentials` for a bot's client secret only |
| `/oauth/consent?request=<id>` | The consent page (never framed) and its signed API `POST /v1/mcp-oauth/consent/(view\|decide)` |

**Scopes** are the capability ids, one to one: `rpc.read`, `rpc.write`, `session.prompt`, `fleet.control`, `devices.manage`, `deployment.control`, `account.admin`, `lifecycle.control`, `operator.decide`. Unknown scopes (such as `offline_access`) are ignored. The token response's `scope` is what the person granted, which can differ from what the client asked.

**Clients.** A client whose `client_id` is an https URL with a path is identified by its Client ID Metadata Document: fetched over https on the default port from a public host (no IP literals in private ranges, no `localhost`, `.local` or `.internal`), no redirects, at most 8 KB in 5 seconds, its `client_id` equal to its URL, `token_endpoint_auth_method` `none`; cached in the vault for its `Cache-Control: max-age` between 5 minutes and 24 hours (one hour without one), 64 documents at most. Other clients register dynamically; the consent page marks them unverified. Redirect URIs match exactly, https, or `http` on `localhost`, `127.0.0.1` or `[::1]` for native clients, where any port matches the registered one (RFC 8252 §7.3). A client or redirect URI GitSpace cannot verify ends on a GitSpace page, never at the redirect URI.

**Consent.** The authorization request waits ten minutes for the consent page, which needs a signed-in GitSpace browser (an unconnected browser sees the connect page first, then the request). It shows the app's name, logo and host from its metadata, or "Unverified" for a registered app, and the redirect host prominently, with a warning when that is this computer. Permissions are checkboxes, the requested ones ticked; projects are the whole account, or one or more existing projects, or a new project named on the page (no repository); lifetime is 7, 30 or 90 days or until revoked. Allow signs a client invitation with the browser's key for exactly that choice; the vault makes the client's key, enrolls it and records the connection, as for a token connection. **Decide as you, Account administration, Lifecycle control, Device management and Deployment** also take a passkey step-up (`mcp-oauth.grant`, target: the request id, [PASSKEYS-DESIGN](PASSKEYS-DESIGN.md#purposes)); an account with no passkey answers it with the recovery key, as every non-bootstrap step-up does. Deny answers `access_denied`.

**Tokens.** Codes (`gsoc_…`) are single-use and last 60 seconds. Access tokens (`gsoa_…`) last an hour or until the grant ends. Refresh tokens (`gsor_…`) last as long as the grant and rotate on every use. A code or refresh token presented a second time revokes the grant and every token of it. Dynamic client secrets are `gscs_…`. Codes, tokens and secrets are 256 random bits, and the vault keeps only their SHA-256.

**Bots.** An Owner or Admin who manages bots sees "Connect as" on the consent page: themselves, or one of the account's sponsored bots. Connecting as a bot signs a client invitation naming the bot (issuer `principal`, this browser its signer), bounded by the bot's own roles; the connection is the bot's and its calls are the bot's, logged with its sponsor. A headless client signs in with a bot's client secret, made on the bot's Sign-ins in Settings › People & roles: a client id `gsc_…` and a secret `gscs_…` shown once, exchanged with `grant_type=client_credentials` (Basic or `client_secret_post`) for an access token that lasts an hour, with no refresh token; each token acts with the client secret's current slice. Creating, widening or rotating a client secret takes a `bot.client-secret` passkey step-up; narrowing and revoking take none. Rotating ends the old secret and its tokens at once. A bot with no sponsor gets no token, and nothing is made for it.

**Settings.** OAuth connections are listed in **Settings > Connections > MCP** with an OAuth badge, the app's host (or that it registered itself), the redirect host, permissions, projects and expiry. **Revoke** revokes the client grant, removes the connection and invalidates its access and refresh tokens; revoking the client under Devices does the same for access. They have no token to rotate.

**Rollout.** The OAuth routes call new vault methods through `acrossRelease`, which retries "does not implement the method" for about four seconds while the vault still runs the previous build; after that they answer `503 temporarily_unavailable` (or a "try again" page) and nothing else changes. `/mcp` itself calls only `resolveMcpAccess`, which older vaults have: they refuse OAuth tokens (401) and keep serving token connections.

#### Add GitSpace to Claude.ai

1. In Claude.ai, open **Settings > Connectors** and choose **Add custom connector**.
2. Name it (for example "GitSpace") and paste `https://<account>.gitspace.sh/mcp` as the server URL. Leave the OAuth client ID and secret empty, then **Add**.
3. Choose **Connect**. Claude opens `https://<account>.gitspace.sh/oauth/consent?…` in the browser: "Connect Claude to GitSpace?", confirmed by its metadata document on `claude.ai`, returning to `claude.ai`, set to work through your personal agent. Sign in to GitSpace there first if that browser is not connected.
4. Choose how it works with GitSpace, where, and until when, then **Connect** (with your passkey if you switched on a permission that needs it). Claude shows the connector as connected and lists the tools it was given.
5. To end it, **Revoke** the connection in **Settings > Connections > MCP**.

Claude Code and other clients follow the same flow from their own "add MCP server" command with the same URL.

### Deployment

MCP ships inside the tenant Worker through the normal GitSpace source launch. Compatible Worker, frontend, and machine builds are required for the shared contract changes. The browser's **Launch GitSpace from here** action launches all four targets.

Deployment never enables MCP or grants permissions. The first enable is an explicit browser action after activation. Configuration lives in the account credential vault and survives Worker restarts and source releases. No MCP environment variables, manually installed Worker secrets, separate service, or platform release are required.

The signing key intentionally lives on the MCP server. A server compromise exposes that key's authority, so use a dedicated revocable grant with the shortest practical lifetime and scope. No root key, browser private key, or new Worker impersonation authority is needed.

Do not retry a mutation automatically after an ambiguous timeout. Query its state or durable run ID first.

## Capability matrix

Each dotted path below is an RPC identifier. MCP tool names use prefix `gitspace_`, replace dots with underscores, and convert camelCase to snake_case: `workspace.setRelations` becomes `gitspace_workspace_set_relations`. One is named otherwise: `runtime.submit` is `gitspace_workspace_prompt`. The full-capability catalog contains 193 tools: the 205 contract procedures minus five excluded OAuth procedures, the browser-only protected terminal stream, and six finite streams (`transcript`, `subagents.transcript`, `inspector.transcript`, `inspector.repository.tree`, `inspector.artifacts.read`, `inspector.resources.read`) that MCP serves only through their page tools. Discovery filters tools by the backing grant, and execution checks authority again. There is no generic method dispatcher or unrestricted eval tool.

Every exposed operation has a reviewed entry in the [annotation table](../packages/mcp-server/src/annotations.ts) and an explicit description in the [tool guidance catalog](../packages/mcp-server/src/descriptions.ts); the server throws rather than registering a tool without either, so there is no fallback annotation. Descriptions explain purpose, returned data, distinctions from related tools, and relevant effects or follow-up reads. Resource templates describe how to encode input and continue content reads. Shared server instructions explain result envelopes, permission filtering, and completion semantics; they do not replace operation-specific guidance.

### Sessions and transcript

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `space.view`<br>`transcriptPage`<br>`transcriptContent`<br>`subagents.page`<br>`subagents.content`<br>`placements`<br>`session.history`<br>`session.locate`<br>`session.control`<br>`session.usage`<br>`session.agents` | `rpc.read` | T | - | - | F | Tool | Bounded inspection; preserve resource ownership and generation checks. Never implicitly open a space or start its runtime. `session.control` reports `renderState` and `activity`; `activity.active` is false once the turn has finished. |
| `subagents.events` | `rpc.read` | T | - | - | F | Bounded | Live stream: bounded wait/page with cursor and cancellation; preserve expiration/resync signals and recheck grants. |
| `session.create`<br>`session.createProject` | `rpc.write` | F | F | T | F | Tool | Starts or recovers the main agent runtime, reusing a live session when one exists. Returns lifecycle and activity state; no work runs until a prompt is sent. |
| `session.prompt`<br>`session.answerAsk` | `session.prompt`; `answerAsk` also `operator.decide` | F | T | F | T | Tool | May execute or release arbitrary code/model work, including destructive tools. Answering an ask decides as the person. Never auto-retry prompts, terminal input, or queue promotion. A prompt's `attachments` (also `rpc.write`) are files given to the agent as if pasted (Files over MCP, below). |
| `session.compact` | `rpc.write` | F | T | F | T | Tool | Runs a model inference over the agent context and replaces it with a summary. Never auto-retry. |
| `session.promoteQueuedMessage`<br>`session.setGoal` | `rpc.write` | F | T | T | T | Tool | Moves queued input to steering priority, or enables, replaces, or disables runtime Goal mode; either can release agent work, including destructive tools. Queue promotion is index-based; read current controls first. |
| `session.saveAgent`<br>`session.clearQueue`<br>`session.removeQueuedMessage`<br>`session.stop` | `rpc.write` | F | T | T | F | Tool | Overwrites agent definitions, discards queued input, or interrupts the active turn. Preserve current revision/identity; queue removal is index-based. Stopping does not undo work already performed. |
| `session.setApproval` | `rpc.write` + `account.admin` for clients | F | T | T | F | Provenance | Changes future agent permission policy. API clients require account scope and explicit administration authority. |
| `session.setThinking`<br>`session.setFast`<br>`session.setModel`<br>`session.navigateTree` | `rpc.write` | F | F | T | F | Tool | Reversible selections of session controls or the active conversation-tree branch. Refresh transcript pages after navigating. |
| `session.cycleRole` | `rpc.write` | F | F | F | F | Tool | Steps through the configured role cycle; each call moves again, so it is not idempotent. Read current controls before cycling. |

### machine

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `machines` | `rpc.read` + `fleet.control` in MCP | T | - | - | F | Tool | Listing reconciles managed machines toward their recorded desired state; that housekeeping changes no caller-visible desired state, so the tool is advertised read-only. MCP still requires fleet control. Follow `machine.events` instead of polling. |
| `machine.events` | `rpc.read` | T | - | - | F | Tool | Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. |
| `machine.updateNotes` | `fleet.control` | F | T | T | F | Tool | Replaces a machine's notes; power state and image are unchanged. |
| `machine.updateAgentAttach` | `fleet.control` | F | F | T | F | Tool | Allows or forbids agents to attach the machine on their own; forbidden, an agent's attach becomes an approval question. |
| `machine.setOwner` | `fleet.control` + `account.admin` | F | T | T | F | Tool | Gives a machine to an active person or bot, or to the team (`owner: null`); Owners and Admins only. A machine's owner manages it (notes, agent attach, stop, start, destroy, remove) with no account role; it joins only workspaces its owner holds and uses its owner's SSH key. |
| `machine.sleep`<br>`machine.destroy` | `fleet.control` | F | T | T | F | Tool | Checkpoints and stops, or removes, a managed machine. Destroy requires no open spaces and no active image operation; an already absent machine reports removal. |
| `machine.createSandbox`<br>`machine.resume` | `fleet.control` | F | F | F | F | Tool | Provisions a new sandbox or brings a machine online. Returns while provisioning continues; accepted is not ready. Sandbox creation with image selection also requires deployment.control. |
| `machine.image.list`<br>`machine.image.defaults.get` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. |
| `machine.image.events` | `rpc.read` | T | - | - | F | Tool | Observe an existing operation; do not start or advance it. Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. |
| `machine.image.set`<br>`machine.image.cancel` | `deployment.control` | F | T | T | T | Tool | Replaces a machine image or cancels its image operation; preserve operation IDs and lifecycle gates. Accepted is not activated. |
| `machine.image.recover` | `deployment.control` | F | T | T | T | Tool | Recovery may discard an uncheckpointed candidate. The recorded approving identity is the authenticated device; it is not proof of a human browser. |
| `machine.image.retry` | `deployment.control` | F | F | F | T | Tool | Resumes a stalled image operation under its existing machine and operation IDs; a finished operation stays finished. Follow image events. |
| `machine.image.defaults.set` | `deployment.control` | F | F | F | F | Tool | Replaces the account default for future provisioning, not existing machine images. |
| `machine.profiles.list` | `rpc.read` | T | - | - | F | Tool | The team's machine profile library (versions newest first, each with checks, setup, teardown and a content hash), each machine's readiness for a profile's current version, from checks runs in workspaces of projects whose revision names it, the version of each profile approved for team machines, the proposals and the latest decision on each machine for each profile (`decisions`). Anyone in the account. |
| `machine.profiles.save` | `fleet.control` | F | F | T | F | Tool | Creates a profile or saves a new version (`expected`: the current version n) and approves the version it leaves current for team machines, confirmed with a passkey (`hash`: the content's hash). New content gets a new hash and clears the profile's readiness; equal content only renames. No secret values. A team machine runs a profile's checks and setup only for its team-approved version, a personal machine only for the version its owner approved there. Owners and Admins only. |
| `machine.profiles.remove` | `fleet.control` | F | T | F | F | Tool | Removes a profile, its versions, readiness, team approval, per-machine decisions and proposals; a revision naming it keeps the id and its workspaces stop running its checks and setup. Owners and Admins only. |
| `machine.profiles.propose` | `fleet.control` | F | F | F | F | Tool | A project Lead proposes a new profile or a new version of one (`base`: the version changed); it waits in the Owners' and Admins' Needs you. |
| `machine.profiles.approve` | `fleet.control` + `operator.decide` | F | T | F | F | Tool | Approves an open proposal with a passkey: saved as the proposer's next version on top of the current one (`against`) and approved for team machines. Owners and Admins only. |
| `machine.profiles.decline` | `fleet.control` + `operator.decide` | F | T | F | F | Tool | Declines an open proposal with a reason; the proposer gets a notice. Owners and Admins only. |
| `machine.profiles.approveForTeam` | `fleet.control` + `operator.decide` | F | T | T | F | Tool | Approves a profile's current version for team machines with a passkey: a version saved before saves approved it. Owners and Admins only. |
| `machine.profiles.machineDecision` | `fleet.control` + `operator.decide` | F | T | T | F | Tool | Records the latest decision on one machine for a profile's current version: its owner approves (a `machine-profile.machine` step-up) or declines a personal machine's; an Owner or Admin declines on any machine and lifts a decline on a team machine. A decline (reason ≤80 characters) holds across versions; an approval covers exactly that version. Audited `machine-profile.machine-approve`/`machine-decline`, except a personal machine owner's own decision. Resolves the owner's `profile-machine` Needs-you row. |
| `scripts.list` | `rpc.read` | T | - | - | F | Tool | The approved scripts the caller sees: the team's, their projects' (every project's for Owners and Admins), their own and their bots' (every bot's for Owners and Admins), each with its versions, bodies, hashes and manifests. |
| `scripts.get` | `rpc.read` | T | - | - | F | Tool | One approved script the caller sees, by id, with its last 50 runs (`SCRIPT_USAGE_MAX`) in projects the caller sees: who ran it, the workspace, version, state, exit code and times. |
| `scripts.approvers` | `rpc.read` | T | - | - | F | Tool | Who could approve a version for a scope: their role decides it and they may use every secret it needs in its submitting project. Bots never. |
| `scripts.review` | `rpc.read` | T | - | - | F | Tool | One pending or decided version as the approval card shows it to the caller: each scope with the caller's refusal (role, or the first secret they couldn't use, `secretBlock`), each secret with theirs and its rule line, the newest other approved version's body, and whether they may forward it. |
| `scripts.approve` | `rpc.write` + `operator.decide` | F | T | F | F | Tool | Approves a version for a scope (`SCRIPT_SCOPE_POLICY`: team Owners and Admins; a project's Leads, and Owners and Admins; personal a holder or a bot holder's sponsor); refuses a decider a needed secret's rule refuses, naming it; refuses until the caller opened every file the version runs (`scripts.openFile`); spends a `script.approve` step-up; `revokeOld` revokes earlier approved versions. Audited `script.approve`. |
| `scripts.decline` | `rpc.write` + `operator.decide` | F | T | F | F | Tool | Declines a pending version with a reason, by the scope's deciders. Audited `script.decline`. |
| `scripts.requestChanges` | `rpc.write` + `operator.decide` | F | T | F | F | Tool | Sends a pending version back with a note, by the scope's deciders. Audited `script.changes`. |
| `scripts.forward` | `rpc.write` + `operator.decide` | F | F | F | F | Tool | Forwards a pending version to approvers of a scope, by a holder of the submitting workspace or a decider a secret refuses. Audited `script.forward`. |
| `scripts.standing` | `rpc.read` | T | - | - | F | Tool | What surrounds one version for the caller: each file it runs with its hash, how it changed since the version in use and whether the caller opened it (`files` null: from before files were kept), what people asked about it, whom the caller may ask, and why their agent is stuck on it. |
| `scripts.asks` | `rpc.read` | T | - | - | F | Tool | The requests about waiting scripts the caller sent or got, the versions their agents are stuck on with who can help, and the project scripts a secret keeps them from running. |
| `scripts.openFile` | `rpc.write` + `operator.decide` | F | F | T | F | Tool | One file a version runs, as submitted, with what it held in the version in use; records that the caller opened it, which approving needs. |
| `scripts.ask` | `rpc.write` + `operator.decide` | F | F | F | F | Tool | Asks colleagues in the project about a waiting version: to check it (`check`, by who may approve it), to help (`help`, by the holder whose agent is stuck or someone only a secret refuses, to who may approve it), or for a value it asks for (`value`). They see the script while asked. Audited `script.ask`. |
| `scripts.answer` | `rpc.write` + `operator.decide` | F | F | F | F | Tool | Answers a request to the caller, yes or no with a note; decides nothing about the script. Audited `script.answer`. |
| `scripts.revoke` | `rpc.write` + `operator.decide` | F | T | F | F | Tool | Revokes a version, or the whole script (pending versions declined); spends a `script.revoke` step-up. Audited `script.revoke`. |
| `scripts.edit` | `rpc.write` | F | F | F | F | Tool | Replaces the newest version's body: a pending version in place, else a new pending version while the approved one stays. Audited `script.edit`. |

### settings

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `settings.get`<br>`settings.git.get`<br>`settings.omp.get` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. |
| `settings.update`<br>`settings.reserveHandle` | `rpc.write` | F | T | T | F | Tool | Changes, replaces, or removes saved state/permissions. Revision checks are not a general retry guarantee. Configuration can affect later execution; describe that effect. |
| `settings.omp.set` | `rpc.write` | F | T | F | F | Tool | Changes, replaces, or removes saved state/permissions. Revision checks are not a general retry guarantee. Configuration can affect later execution; describe that effect. |
| `settings.agent.get` | `rpc.read` | T | - | - | F | Tool | The caller's own agent preferences (text, revision, last save); revision 0 before the first save. A manager reads a bot's through `as` ("Settings for"). |
| `settings.agent.set` | `rpc.write` | F | T | F | F | Tool | Replaces the caller's own agent preferences at `expectedRevision` (`SettingsConflict` when stale); at most 4,096 bytes; text with a secret-looking value (`credentialLooking`) is refused. Audited `settings.agent.set` with the revision and byte length, never the text. A bot's sponsor, or an Owner or Admin, sets a bot's through `as`. |
| `settings.steps.get`<br>`settings.steps.set` | `rpc.read`<br>`rpc.write` | T/F | -/F | -/T | F | Excluded | A person's first steps in Settings: each leads to a page and is read from what it is about, so there is nothing for a client to do with the list. `set` begins it, leaves a step as it is, or dismisses it. |
| `settings.square.get`<br>`settings.square.set` | `rpc.read`<br>`rpc.write` | T/F | -/F | -/T | F | Excluded | The caller's square of setup steps, news and tips in the browser: each step is read from what it is about, and `set` only remembers what they closed or saw. |
| `settings.joining.get`<br>`settings.joining.set` | `rpc.read`<br>`rpc.write` | T/F | -/F | -/T | F | Excluded | The caller's pages after joining a team, in the browser; `ask` leaves the Owners and Admins a notice. |
| `settings.events` | `rpc.read` | T | - | - | F | Tool | Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. |

### inference

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `inference.list` | `rpc.read` | T | - | - | F | Tool | Returns profiles and assignments without credential values. The read can initialize or migrate canonical inference state; that one-time housekeeping is not a caller-visible change. |
| `inference.events` | `rpc.read` | T | - | - | F | Tool | Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. The first read can initialize or migrate inference state as housekeeping. |
| `inference.update`<br>`inference.delete` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Replaces or deletes a profile. Account-scoped API clients need explicit administration authority. Existing browser administration remains supported. |
| `inference.assign` | `rpc.write` + `account.admin` for clients | F | F | T | F | Tool | Reversible selection of a project's profile. Account-scoped API clients need explicit administration authority. |
| `inference.create` | `rpc.write` + `account.admin` for clients | F | F | F | F | Tool | Creates a profile copied from another; credentials are not copied. Account-scoped API clients need explicit administration authority. |
| `inference.team` | `rpc.read` | T | - | - | F | Tool | The profiles as they are, each project's, the default for new projects and the assistant's profile and model; no credential values. |
| `inference.models` | `rpc.read` | T | - | - | F | Tool | Every model a profile could name, by provider, allowed or not; loaded catalogs only. |
| `inference.profile.create` | `rpc.write` + `account.admin` for clients | F | F | F | F | Tool | Makes a profile and gives it to the named projects; it has no connections yet. |
| `inference.profile.save` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Replaces a profile's name and form at the revision that was read. |
| `inference.profile.default`<br>`inference.profile.project`<br>`inference.assistant.set` | `rpc.write` + `account.admin` for clients | F | F | T | F | Tool | Which profile new projects, one project, or the assistant uses; reversible. |
| `inference.role.change` | `rpc.write` + `account.admin` for clients | F | T | F | F | Tool | Renames or deletes a role, in the profile, people's own choices and the automations of the projects that use the profile; returns the projects it could not reach. |

### providers

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `providers.list` | `rpc.read` | T | - | - | F | Tool | Provider snapshots can initialize or refresh managed provider context as housekeeping; no secret values are returned. |
| `providers.login.start`<br>`providers.login.respond`<br>`providers.login.cancel` | `rpc.write` + `account.admin` for clients | F | T | F | T | Excluded | Interactive provider authorization is outside this effort. Existing browser behavior is unchanged. |
| `providers.login.events` | `rpc.read` + `account.admin` for clients | T | - | - | F | Excluded | Part of the excluded provider authorization workflow. |
| `providers.logout`<br>`providers.account.disable`<br>`providers.account.enable` | `rpc.write` + `account.admin` for clients | F | F | T | F | Tool | Explicit account administration authority; reversible: sign-out disables every active account of the provider, disable and enable change one account and keep its credential and id; credential values must not enter responses or logs. |
| `providers.account.remove` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Explicit account administration authority; permanently deletes one account's credential; credential values must not enter responses or logs. |
| `providers.apiKey.set` | `rpc.write` + `account.admin` for clients | F | T | F | F | Tool | Explicit account administration authority; credential values must not enter responses or logs. |
| `providers.keys.list` | `rpc.read` + `account.admin` for clients | T | - | - | F | Tool | Every key and sign-in the team stored, once each, with the profiles that keep a copy, deleted ones too: a key's last four characters or an account, never a value. |
| `providers.keys.replace` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Writes a new API key over every copy of an old one; credential values must not enter responses or logs. |
| `providers.keys.remove` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Permanently deletes every copy of a key or sign-in. |
| `providers.usage` | `rpc.read` | T | - | - | T | Tool | Reads may contact external provider/catalog APIs; retain filtering, byte limits and safe output handling. |
| `providers.models` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. |

### personal.providers

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `personal.providers.list` | `rpc.read` | T | - | - | F | Tool | The caller's own provider accounts only, under `personal:<principalId>`; no one else's, Owners included. No secret values are returned. A profile pays with them while the caller holds the workspace or starts its turn: of any provider on its list of allowed models, or only of the kinds in its `providers.personal`. |
| `personal.providers.login.start`<br>`personal.providers.login.respond`<br>`personal.providers.login.cancel` | `rpc.write` | F | T | F | T | Excluded | Interactive provider authorization stays in the browser, as for `providers.login.*`. |
| `personal.providers.login.events` | `rpc.read` | T | - | - | F | Excluded | Part of the excluded provider authorization workflow. |
| `personal.providers.account.disable`<br>`personal.providers.account.enable` | `rpc.write` | F | F | T | F | Tool | The caller's own account only; reversible, keeps the credential and id. |
| `personal.providers.account.remove` | `rpc.write` | F | T | T | F | Tool | The caller's own account only; permanently deletes its credential. |
| `personal.providers.apiKey.set` | `rpc.write` | F | T | F | F | Tool | Stores a key as the caller's own account; the key never enters responses or logs. |
| `personal.providers.usage` | `rpc.read` | T | - | - | T | Tool | The caller's own accounts; reads may contact provider APIs. |

### personal.models

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `personal.models.list` | `rpc.read` | T | - | - | F | Tool | The caller's own model per role, everywhere or in one project; no one else's. |
| `personal.models.set` | `rpc.write` | F | F | T | F | Tool | The caller's own choice; null returns to the profile's. It widens nothing: a model the project's profile doesn't allow counts for nothing. |

### github.person

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `github.person.get` | `rpc.read` | T | - | - | F | Tool | The caller's own GitHub: saved login and connected tokens (kind, login, connected at), never a token value. |
| `github.person.email` | `rpc.read` | T | - | - | T | Tool | The private address GitHub gives the caller's connected account; asks GitHub with their token, which never enters responses or logs. |
| `github.person.set` | `rpc.write` | F | F | T | F | Tool | Saves the caller's own login (requires `operator.decide` and `account.admin`); automations skip what any saved login authored. |
| `github.person.signIn`<br>`github.person.connect` | `rpc.write` | F | F | F | T | Excluded | Signing in with the App is a browser redirect; `connect` finishes only the caller's own sign-in state. |
| `github.person.token.set` | `rpc.write` | F | T | T | T | Tool | Stores a fine-grained token as the caller's after GitHub names its login; the token never enters responses or logs. |
| `github.person.disconnect` | `rpc.write` | F | T | T | F | Tool | Forgets one of the caller's tokens; GitHub keeps the authorization. |

### github.app

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `github.app.remove` | `rpc.write` + `account.admin` + `operator.decide` for clients | F | T | F | T | Tool | Uninstalls the team's App from every account, ends the sign-ins made through it and deletes its keys. GitHub deletes the App itself only on its own page, which the answer links. |

### slack

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `slack.get` | `rpc.read` | T | - | - | F | Tool | The team's Slack app: manifest link, client ID, installation and channels; never a secret. |
| `slack.credentials.set`<br>`slack.install` | `rpc.write` | F | T | F | T | Excluded | Pasting the app's secrets and the OAuth install redirect stay in the browser (Settings › Slack); requires `account.admin`. |
| `slack.disconnect` | `rpc.write` | F | T | T | T | Tool | Revokes the bot token with Slack's `auth.revoke` and forgets the app and its channels (requires `account.admin`). |
| `slack.channels.set` | `rpc.write` | F | F | T | T | Tool | Adds or replaces a channel's projects and kinds of posts; refused unless the bot is a member (requires `account.admin`). |
| `slack.channels.remove` | `rpc.write` | F | T | T | F | Tool | Stops posting to a channel (requires `account.admin`). |
| `slack.assistantView.set` | `rpc.write` | F | F | T | F | Tool | Turns Slack's Agents & AI Apps surface on or off (off by default); stored on the app. On, the manifest adds the assistant panel, `assistant:write` and the `assistant_thread_started` / `assistant_thread_context_changed` events, and an install without that scope is listed as needing an update (Owners' and Admins' Needs-you row) until it is reinstalled from Settings › Slack. Requires `account.admin`. |
| `slack.links.get` | `rpc.read` | T | - | - | F | Tool | The caller's own Slack links: each Slack user, its workspace and when it was linked. |
| `slack.link.preview`<br>`slack.link.confirm` | `rpc.read` / `rpc.write` | T/F | -/F | -/F | F | Excluded | The one-time link an @GitSpace reply sends a Slack user it does not know (10 minutes, one use) is confirmed in a signed-in browser on Settings › Profile: preview names the Slack user and workspace and binds nothing; confirm, from a browser only, binds that Slack user to the caller, refused while it is linked to another active person. Audited `slack.link`. |
| `slack.link.remove` | `rpc.write` | F | T | T | F | Tool | Unlinks one of the caller's own Slack users; @GitSpace stops answering it as them at once. Audited `slack.unlink`. |

### assistant

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `assistant.ask` | `session.prompt` | F | T | F | T | Tool (`gitspace_ask`) | The person's own assistant does what `question` asks, as them, within this connection's grant: the agent of Cmd+K and Slack, with the same tools (`find_tools`, `call_tool`, `find_changes`, `make_change`, `browse`, the plugins the connection was given). A status question gets sentences from GitSpace's records. `changes` lists what it changed: `done`, `failed` with the reason, or `confirm`, which waits for the person's passkey at `confirmUrl`. `agents` lists the workspaces whose agents it set to work, with what each last said. A call holds 45 s, then answers `state: 'working'`; the answer is written on in the thread's object. `thread` continues a thread of the same person; without it the request's `mcp-session-id`, else a new thread. Forgotten after 14 days. Spend is `service_usage` `assistant`. Not audited itself: each change it makes is a call of its own, recorded as the person's. |
| `assistant.wait` | `rpc.read` | T | - | - | F | Tool (`gitspace_wait`) | Waits for the last question of `thread`: its answer, then the agents it set to work, until none works or one needs the person. Changes nothing. |
| `assistant.browse` | `session.prompt` | F | F | F | T | Tool (`gitspace_browse`) | One page of a cloud browser with nobody's logins, for a connection that works straight with the tools: steps, then the page as text and a picture. Open for five minutes. |
| `assistant.chat.read`<br>`assistant.chat.search`<br>`assistant.chat.follow`<br>`assistant.chat.ask`<br>`assistant.chat.started`<br>`assistant.chat.delete`<br>`assistant.chat.clear` | `rpc.read` / `session.prompt` (`ask`) / `rpc.write` | T/F | -/T | -/F | F | Excluded | A person's own chat with GitSpace (Cmd+K), whose answers make the changes they ask for as them. Only their signed-in browser is answered: no MCP client or script that acts as them reads it. |

### devices

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `devices.list` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. Owners and Admins see every person's devices; anyone else sees only their own. |
| `devices.revoke` | `devices.manage` | F | T | T | F | Tool | Revokes access, potentially including delegated descendants. Require devices.manage and explicit target. Anyone revokes their own devices; another person's needs an Owner or Admin, and an Owner's needs an Owner. |

### people, project members, project roles, team domains and invitations

Every change here appends a row to the vault's account audit table. Account-scoped API clients need `account.admin` for each mutation, beside the caller's account role (TEAMS-DESIGN §3).

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `people.list` | `rpc.read` | T | - | - | F | Tool | Every person and bot of the account with kind, account role, status, email and passkey count, and a bot's handle, description and sponsor; no credential material. |
| `people.get` | `rpc.read` | T | - | - | F | Tool | One person and the projects they are in that the caller sees. A Member reads only themself. |
| `people.setAccountRole` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Owner or Admin; an Owner's change, or making an Owner, needs an Owner. A promotion and any Owner's change need a passkey step-up (`team.account-role.set`), which only a browser can give. The last active Owner cannot be demoted. |
| `people.remove` | `rpc.write` + `account.admin` for clients | F | T | F | F | Tool | Owner or Admin; revokes the person's devices and passkeys and cancels their pending invitations, keeping their row; their automations pause, handles, share links and paired Chromes end, and with `stopAgents` turns in workspaces nobody else drives stop. They can't join again with GitHub (`githubLogin` names an account GitSpace doesn't know). Removing an Owner needs an Owner and a `team.person.remove` step-up; the last active Owner cannot be removed. |
| `people.left.list` | `rpc.read` | T | - | - | F | Tool | Owner or Admin. Who left and what waits: machines, paused automations, undriven workspaces, projects without a Lead, and names of what they stored, never contents. An Admin reads of the projects they are in. |
| `people.left.leaveWorkspaces`<br>`people.left.leaveProject`<br>`people.left.deleteStored` | `rpc.write` + `account.admin` for clients | F | F/F/T | T | F | Tool | Owner or Admin. Settles what somebody who left: their workspaces stay free, a project stays without a Lead, or their stored scripts, skills and secrets are deleted for good. |
| `people.signInLink` | `devices.manage` + `account.admin` for clients | F | T | F | F | Excluded | Owner only. A link that signs a person without a passkey in, once, within a day; the caller's browser signs it and a `team.sign-in-link.create` step-up names it. For three days after somebody else ended the person's last passkey, another Owner than who ended it, or the recovery key. Tells every Owner and the person. |
| `people.cutOff` | `devices.manage` | F | T | T | F | Tool | Own, or anyone's for an Owner or Admin, an Owner's for an Owner only. Revokes the devices, passkeys, MCP clients, computers and Chromes named, all or none, on one `team.device.lost` step-up over exactly that list; the requesting device is refused. |
| `people.disconnectApps` | `devices.manage` | F | T | T | T | Tool | Own, or for an Owner or Admin everybody's and the team's plugins. Revokes every MCP client at once, the caller's with them, and takes back what plugins sign in with, the bots' when asked; a plugin stays and waits for a new sign-in, and one that uses a stored key is turned off. An Owner's stay when an Admin asks, and the answer names them. Each is audited. |
| `people.news`<br>`people.clearNews` | `rpc.read`<br>`rpc.write` | T/F | -/F | -/T | F | Tool | Owner or Admin. Who joined, left or changed projects by GitHub, until the caller clears it. |
| `people.presence` | `rpc.read` | T | - | - | F | Tool | Online while a tab holds the account directory socket open. Full presence (since, the workspace the newest tab shows when the caller sees its project, last connect) for the caller and people sharing a project with them; online or offline only for anyone else. |
| `people.connections` | `rpc.read` | T | - | - | F | Tool | A person's devices, passkeys, MCP clients and plugin sign-ins; no credential material. `signInLink` adds why a sign-in link for them waits. Own, or anyone's for an Owner or Admin. |
| `people.revoke` | `devices.manage` | F | T | F | F | Tool | Revokes one device, passkey, MCP client or plugin sign-in of a person. Own, or another's for an Owner or Admin, an Owner's for an Owner only. Devices and passkeys need a `team.credential.revoke` step-up, which only a browser can give; the requesting device is never revoked. Writes a person notice beside the audit row. |
| `people.notices` | `rpc.read` | T | - | - | F | Tool | The caller's own notices: revocations of what they connected, their own provider accounts a provider refused, handle requests, and bots they were made the sponsor of. `signInLinks` adds the sign-in links made for them, and for an Owner every one. |
| `bots.create` | `rpc.write` + `account.admin` for clients | F | F | F | F | Tool | Owner or Admin (`account.bots`). A bot: account role Member, a unique `-bot` handle, a sponsor who is an active Owner or Admin (noticed when not the caller), project roles within the caller's own. Seeds its commit author `<handle>@bots.<account host>`. Spends a `bot.create` step-up naming the handle and sponsor; a client's call waits as a pending confirmation. |
| `bots.update` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Owner or Admin; renames a bot or changes its description. Audited `bot.update`. |
| `bots.reassign` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Owner or Admin; makes an active Owner or Admin the bot's sponsor, who gets a notice when not the caller. Audited `bot.reassign`. |
| `bots.secretRequests.list` | `rpc.read` | T | - | - | F | Tool | The open requests of the bots the caller sponsors to use one of their own `sponsor`-delivered secrets once: the bot, the secret's name (never its value), the workspace, the use (a command, an approved script run with its version, or an MCP binding) and its expiry, an hour after it was asked. |
| `bots.secretRequests.decide` | `rpc.write` + `operator.decide` | F | F | F | F | Tool | The bot's current sponsor approves one request, spending a `secret.sponsor.approve` step-up (target: the request id), which lets exactly that one use have the secret; or denies it with a reason, which fails the use with it. Resolves the sponsor's `bot-secret` Needs-you row. Audited `secret.sponsor.approve`/`secret.sponsor.deny`. |
| `board` | `rpc.read` | T | - | - | F | Tool | `gitspace_board`: every open workspace the caller sees, in one project (`projectId`) or all their active ones, each with its state in one of seven values and words (`WORKSPACE_STATES`), what it waits on, since when, holders, goal and plan step, last message, stack parent, pull requests and address. Stored rows only: no workspace object is called. A project-scoped device gets the projects of its scope. Archived workspaces are counted, not listed. A page is at most 30 rows and 24,000 bytes; `nextOffset` continues. |
| `waitFor` | `rpc.read` | T | - | - | F | Tool or task | `gitspace_wait_for`: ask once to hear when the board comes to something (`until`: a state, a phase, `needsYou`, any `change`, or a `script` over its rows), or what changed when the time is up (`until` left out). `projectId`, `workspaceIds` and `all` narrow it. `timeoutSeconds` is 600, at most 86,400. The answer has every changed workspace before and now in the board's words. A call holds at most 25 s and then answers `still waiting` with a `handle` for the next; `{ handle, cancel: true }` ends it. It watches what the caller sees at the time, in their device's scope; a script reads only those rows and has no network, model or secret, so it needs no approval. At most 20 open a person. It stores a wait and acts on nothing, so it is a query. |
| `needsYou.list` | `rpc.read` | T | - | - | F | Tool | The caller's open Needs-you rows (failing automations, for the Owners, the Admins, the project's Leads and whoever enabled it, read against current roles), their notices not yet cleared, those about sign-in links with `signInLinks`, and what waits for them in Settings (`settings`), read from its causes at each call. `unread` names the parts that could not be read. |
| `needsYou.clear` | `rpc.write` | F | F | T | F | Tool | Clears the caller's own notices from the Inbox; the People page keeps listing them. |
| `needsYou.workspaces` | `rpc.read` | T | - | - | F | Tool | Open requests for the handle of workspaces the caller holds, or a bot they sponsor holds, and the workspaces the caller put off on their Board. |
| `needsYou.putOff` | `rpc.write` | F | F | T | F | Tool | Puts a workspace off in the caller's own Board, until a time or until its board row's `since` changes, or brings it back. |
| `projects.members.list` | `rpc.read` | T | - | - | F | Tool | Members of a project the caller is in; Owners are listed as its implicit Leads. |
| `projects.members.add`<br>`projects.members.remove` | `rpc.write` + `account.admin` for clients | F | F/T | F | F | Tool | Manage members in the project, or an Owner or Admin who is in it; an Admin outside it joins first. A Lead cannot change an Admin or an Owner; Owners are never added. Remove is destructive. |
| `projects.members.setRole` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | As `add`, for an existing member. |
| `projects.members.followGitHub` | `rpc.write` + `account.admin` for clients | F | T | T | T | Tool | As `setRole`, for somebody who joined with GitHub: their role is what GitHub gives again, or they are out. |
| `projects.members.join` | `rpc.write` + `account.admin` for clients | F | F | F | F | Tool | An Admin joins a project they are not in, as Lead. |
| `projects.sites.get` | `rpc.read` | T | - | - | F | Tool | The sites a project's agents may open in people's Chromes, and those that wait for a Lead. |
| `projects.sites.put`<br>`projects.sites.decide`<br>`projects.sites.remove`<br>`projects.sites.answer` | `rpc.write` + `operator.decide` | F | F/T/T/F | T/F/T/F | F | Tool | Whoever changes the project's settings allows a site; anybody else in it proposes one and withdraws their own. `answer` answers an agent's `ask_site` as the person whose Chrome it is about. |
| `projects.testPeople.get`<br>`projects.testPeople.change` | `rpc.read`<br>`rpc.write` | T/F | -/T | -/F | F | Tool | A project's made-up users and its pretend sign-ins (Google, Microsoft, Okta, Apple, GitHub, Slack). Whoever changes the project's settings changes them. With `workspaceId`, `get` gives each person's address there and makes the workspace its mail address if it has none. |
| `settings.sites.get`<br>`settings.sites.change` | `rpc.read`<br>`rpc.write` + `operator.decide` | T/F | -/T | -/T | F | Tool | The caller's own list: a site opens in their Chrome only when it is on it and the project allows it. |
| `projectRoles.list` | `rpc.read` | T | - | - | F | Tool | Lead, the defaults with their edits, and custom roles, each with its holders. |
| `projectRoles.create`<br>`projectRoles.update`<br>`projectRoles.delete` | `rpc.write` + `account.admin` for clients | F | F/T/T | F/T/F | F | Tool | Owner or Admin. Lead is fixed; defaults may be edited, not deleted; a custom role is deleted only while no membership holds it. |
| `team.name.set` | `rpc.write` + `account.admin` for clients | F | F | T | F | Tool | Owner or Admin. Names the team, or takes its name away (null); no address and no handle changes. Audited `team.name`. |
| `team.onboarding.get`<br>`team.onboarding.set`<br>`team.onboarding.people`<br>`team.onboarding.remind` | `rpc.read`<br>`rpc.write` | T/F | -/F | -/T | F | Excluded | What somebody new is asked, on its page in Settings. Owners and Admins change all of it, a Lead the entries for a project they lead. Changes are audited `team.onboarding`; `remind` leaves a notice. |
| `team.domains.list` | `rpc.read` | T | - | - | F | Tool | The email domains invitations may go to. |
| `team.domains.add`<br>`team.domains.remove` | `rpc.write` + `account.admin` for clients | F | F/T | F | F | Tool | Owner or Admin. Public email providers and duplicates are refused. Removing a domain revokes its pending invitations; the last domain stays while any invitation is pending. |
| `team.join.get`<br>`team.join.preview` | `rpc.read` | T | - | - | F/T | Tool | Owner or Admin. The GitHub organizations with the App and whether their members may join; who would get what, read from GitHub now. An Admin sees the projects they are in. |
| `team.join.set` | `devices.manage` + `account.admin` for clients | F | F | T | T | Excluded | Owner or Admin. Lets an organization's members join, or stops it. A `team.github-join.set` step-up names the organization and who, and the caller's browser signs the rule, which other browsers check. |
| `team.join.keepPeople` | `rpc.write` + `account.admin` for clients | F | F | T | F | Tool | Owner or Admin. Leaves the people who joined from an organization the App is gone from on the team. |
| `team.join.waiting`<br>`team.join.admit` | `rpc.read` / `devices.manage`, + `account.admin` for clients | T/F | -/F | -/T | F/T | Excluded | An Owner's or Admin's browser reads who asked to join with GitHub, checks the signed rule they join by itself, and signs for each: a new Member with the passkey they made. GitHub is asked again before they are in. |
| `team.join.letBack` | `rpc.write` + `account.admin` for clients | F | F | T | F | Tool | Owner only. Somebody removed by hand may join with GitHub again. |
| `team.join.settle` | `rpc.write` + `account.admin` + `operator.decide` for clients | F | F | T | T | Tool | Owner or Admin. Says whose account on GitHub keeps out somebody who was removed, where GitHub has no number for the login; or that nobody can say. Until then nobody new joins. Audited `github.kept-out`. |
| `team.repositories.list` | `rpc.read` | T | - | - | F | Tool | Owner or Admin. Each project repository whose name belongs to a different repository on GitHub now, with that one's number; and each repository in an organization that is let in which no Owner or Admin has accepted for its project. |
| `team.repositories.confirm` | `rpc.write` + `account.admin` + `operator.decide` for clients | F | F | T | T | Tool | Owner or Admin. Says that the repository which has the name now, by its number, is the project's. Refused when the name answers with another number. |
| `team.repositories.preview` | `rpc.read` | T | - | - | T | Tool | Owner or Admin. Who is not on the team and could join a project with GitHub once its repository is another one, and that one's number. Of a project an Admin is not in, only for the change that waits. |
| `team.repositories.decide` | `rpc.write` + `account.admin` + `operator.decide` for clients | F | T | T | T | Tool | Owner or Admin. Accepts or declines a change that waits. Accepting names the number `preview` gave, and is refused when GitHub answers with another. |
| `invites.list` | `rpc.read` | T | - | - | F | Tool | Owner or Admin. Invitations with email, account role, projects, status and expiry; never their links. |
| `invites.create`<br>`invites.resend` | `rpc.write` + `account.admin` for clients | F | F/T | F | F | Tool | Owner or Admin; an Owner invitation needs an Owner. The caller's browser signs a delegating browser invite (at most seven days) and a `team.invite.create` step-up names it, so an MCP client cannot send one. The address must be at an allowed domain and not on the team; a removed address returns as the same principal. Returns the single-use `#join=` link; a resend's old link stops working. |
| `invites.revoke` | `rpc.write` + `account.admin` for clients | F | T | T | F | Tool | Owner or Admin; an Owner invitation needs an Owner. The link stops working and the invited person leaves the team before joining. |
| `audit.list` | `rpc.read` | T | - | - | F | Tool | Owner or Admin (`account.audit`). The account audit log, newest first, filtered by actor, group, project, time and text, with a cursor. An Admin reads account-wide rows and rows of projects they are in; other projects' rows are redacted. Kept a year. |
| `audit.export` | `rpc.read` | T | - | - | F | Tool | As `audit.list`, the filtered log as CSV or JSON in parts under the RPC size limit (a cursor continues it), ending after 100,000 rows with `truncated` when more matched. |

### deployment

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `deployment.status` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. |
| `deployment.launch`<br>`deployment.backToDefault`<br>`deployment.launchPublished`<br>`deployment.launchRelease` | `deployment.control` | F | T | F | F | Tool | Launches running GitSpace release targets. `launch` builds on exactly the named online enrolled machine (`machineId`), with no available-machine fallback; resume a paused build cache first. `backToDefault`, `launchPublished` (by tag, from the channel) and `launchRelease` (one the account holds, by sha, to the chosen targets) run in the account with no machine. A release whose record carries a `refusal` is refused before anything changes. Preserve launch IDs and the target set. Accepted is not activated. |

### secrets

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `secrets.list`<br>`secrets.account.list`<br>`secrets.rule.get` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. A rule's reader needs its scope's policy (`SECRET_RULE_POLICY`). |
| `secrets.put`<br>`secrets.account.put` | `rpc.write` | F | T | F | F | Tool | Changes, replaces, or removes saved state/permissions. A new project secret is for everyone in the project and a new team secret is on in no project (`legacyRule`); replacing one keeps its rule. Revision checks are not a general retry guarantee. |
| `secrets.delete`<br>`secrets.account.delete`<br>`secrets.account.revoke` | `rpc.write` | F | T | T | F | Tool | Changes, replaces, or removes saved state/permissions. Revision checks are not a general retry guarantee. Configuration can affect later execution; describe that effect. |
| `secrets.account.grant` | `rpc.write` | F | F | T | F | Tool | Turns an existing team secret on in a project without disclosing its value: for everyone there, or, once somebody has limited it, only as limited (`turnedOn`). Non-destructive does not mean safe to auto-approve: it widens where the secret goes. |
| `secrets.rule.set` | `rpc.write` | F | T | T | F | Tool | Sets a team or project secret's rule, or forbids or allows unlocking it, by its scope's policy (`SECRET_RULE_POLICY`); spends a `secret.rule.set` step-up and records `confirmedWith`. The rule applies from the next delivery of the secret to a lifecycle script or an MCP connection. |
| `secrets.uses` | `rpc.read` | T | - | - | F | Tool | What uses each secret, among the scripts, connections, webhooks and repository setups the caller sees, in projects whose secrets they see. Other people's own scripts are never named. |
| `secrets.personal.list`<br>`secrets.asks.list` | `rpc.read` | T | - | - | F | Tool | The caller's own values for what their projects ask (metadata, never a value; nobody else's, Owners included), and a project's asks with how many people set theirs (any member). |
| `secrets.personal.set` | `rpc.write` | F | T | F | F | Tool | Sets the caller's own value for a project's ask, in a project they are in. It replaces the project's or team's secret of that name only in workspaces they hold and for their own runs. The value is redacted from the tool's output and errors. |
| `secrets.personal.delete`<br>`secrets.personal.rule.set` | `rpc.write` | F | T | T | F | Tool | Deletes the caller's own value, or narrows the project's rule for it (`narrowRule`; never wider) or returns it to the project's rule. No passkey: a narrowing only takes reach away. |
| `secrets.personal.asked` | `rpc.read` | T | - | - | F | Tool | Whether each value the caller's projects ask for is asked of them, by whom, and what they said if they have none. |
| `secrets.personal.decline` | `rpc.write` | F | F | T | F | Tool | The caller tells whoever asks that they have no value. A note that looks like a credential is refused. |
| `secrets.asks.set` | `rpc.write` | F | F | T | F | Tool | A project's Leads (`secrets.rules`) ask each holder for a value, or change what the ask says. A new ask is for every project role that may hold a workspace (`askRule`). |
| `secrets.asks.delete` | `rpc.write` | F | T | T | F | Tool | A project's Leads (`secrets.rules`) stop asking for a value, which deletes every person's value for it. |
| `secrets.asks.rule.set` | `rpc.write` | F | T | T | F | Tool | A project's Leads (`secrets.rules`) set the rule that bounds every holder's value for an ask, such as browser autofill on named sites (`fill_secret`, Save as secret); forbidding or allowing its shell is Owners' and Admins'. Spends a `secret.rule.set` step-up targeting `ask`, the project and the name, and records `confirmedWith`. A holder's narrowing that would widen the new rule is dropped (`cleared`). |
| `secrets.asks.people` | `rpc.read` | T | - | - | F | Tool | A project's Leads (`secrets.rules`) read who still owes a value, by name, and who said they have none. Never a value. |
| `secrets.asks.waiting` | `rpc.read` | T | - | - | F | Tool | Who told the caller they have no value; the asker's alone, or every Lead's once the asker no longer manages the project's secrets. |
| `secrets.asks.answer` | `rpc.write` | F | F | T | F | Tool | A project's Leads (`secrets.rules`) answer them: where to get one, that they need none, or ask someone excused again. |
| `secrets.bot.list` | `rpc.read` | T | - | - | F | Tool | The calling bot's own secrets: name, what each unlocks, value revision and update time (never the value) and rule. Its sponsor, Owners and Admins manage them under Settings for the bot; a person calling it is refused. |
| `secrets.bot.set` | `rpc.write` | F | T | F | F | Tool | Adds or replaces one of the calling bot's own secrets, keeping its rule; a new one starts only while holding, only to approved scripts. Only the bot's own turns get it. A person calling it is refused. |
| `secrets.bot.delete`<br>`secrets.bot.rule.set` | `rpc.write` | F | T | T | F | Tool | Deletes one of the calling bot's own secrets, or sets its rule: only while holding, and `scripts` or `sponsor` delivery (each use asks its sponsor, `bots.secretRequests.decide`). No roles and never a shell. A person calling it is refused. |

### configuration

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `configuration.values.get` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. |
| `configuration.values.put`<br>`configuration.values.delete` | `rpc.write` | F | T | T | F | Tool | Changes, replaces, or removes saved state/permissions. Revision checks are not a general retry guarantee. Configuration can affect later execution; describe that effect. |

### environment

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `environment.events` | `rpc.read` | T | - | - | F | Tool | Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. |
| `environment.get`<br>`environment.runLog` | `rpc.read` | T | - | - | F | Tool | Bounded inspection; preserve resource ownership and generation checks. Never implicitly open a space or start its runtime. |
| `environment.putBundle`<br>`environment.putValue`<br>`environment.deleteValue` | `rpc.write` | F | T | T | F | Tool | Changes, replaces, or removes saved state/permissions. Revision checks are not a general retry guarantee. Configuration can affect later execution; describe that effect. |
| `environment.setProfile` | `rpc.write` | F | F | T | F | Tool | Reversible selection of the workspace environment profile; changes configuration without starting checks or provisioning resources. |
| `environment.approve`<br>`environment.revokeApproval` | `rpc.write` + `lifecycle.control` for clients | F | F | T | F | Tool | Records or withdraws approval for exact execution content or browser-origin hashes without running or cancelling anything. API/MCP keys with `lifecycle.control` may approve browser origins. Project origin approval applies only where the workspace's committed bundle lists that origin. Content-hash preconditions remain required. |
| `environment.runChecks`<br>`environment.runPhase` | `rpc.write` | F | T | T | T | Tool | Requires `machineId`, accepted in the cloud and dispatched only to the named attached ready or resumable cache. Missing attachment is a typed attach error, never an arbitrary-online fallback. Same spaceId/runId is deduplicated by durable acceptance; preserve machineId and all inputs and reconcile results. `cloud/destroy` additionally requires lifecycle authority. |
| `environment.cancelRun` | `rpc.write` + `lifecycle.control` for clients | F | T | T | T | Tool | Records cancellation, not proof of process exit. Poll the durable run to terminal state. |
| `environment.serviceTokens` | `rpc.read` | T | - | - | F | Tool | One service's managed key fingerprints and lifetimes and its unexpired issued tokens. Never the private key, never a token. |
| `environment.mintServiceToken` | `rpc.write` | F | F | F | F | Tool | Signs an app token (and a refresh token when asked) for a service whose approved routes set `tokens: true`; the token appears only in this answer. Each call issues a new token. |
| `environment.rotateServiceTokenKey` | `rpc.write` | F | T | F | F | Tool | A new key signs from now; every earlier key stops verifying at once, ending the tokens it signed. |
| `environment.revokeServiceToken` | `rpc.write` | F | T | T | F | Tool | Ends one issued token and, when it came with a refresh token, its refresh chain. |
| `environment.serviceShares` | `rpc.read` | T | - | - | F | Tool | One service URL's shares, who made each, whether this person may end it, and why they may not make each kind. |
| `environment.createServiceShare` | `rpc.write` | F | F | F | F | Tool | Claim workspaces; a public link, a private link, and GitHub access while no repository is known to be private also take the project permission `services.share`. Opens a running service to people outside the team. |
| `environment.revokeServiceShare` | `rpc.write` | F | T | T | F | Tool | Whoever made the share, or `services.share`. Its cookies and open connections end at once. |
| `environment.revisions.list`<br>`environment.revisions.get` | `rpc.read` | T | - | - | F | Tool | A project's Environment revisions (whole snapshots: Instructions as Base plus optional `variants` for the project agent, workspace agents and each phase, machine profile ids, browser origins, terminal) and its current saved one, for anyone with a role in the project. Agents read the current saved revision's Instructions; workspaces take its browser origins, terminal and machine profiles (their checks and setup replace the repository's). A project with no saved revision keeps reading its repository's files. |
| `environment.revisions.save`<br>`environment.revisions.rollBack` | `rpc.write` | F | T | F | F | Tool | Edit project settings. Makes the next numbered revision current; `expected` (the current `n`, or null) refuses a stale write. A save without `variants` keeps the current revision's; `{}` clears them. A roll back copies an earlier saved snapshot; history is kept. Each call makes a revision. |
| `environment.revisions.propose` | `rpc.write` | F | F | F | F | Tool | Anyone with a role in the project. Records a proposal against the current revision (without `variants`, it keeps the current ones); changes nothing current. Each call makes a proposal. |
| `environment.revisions.approve` | `rpc.write` | F | T | F | F | Tool | Edit project settings. Re-applies the proposal's own changes to the current revision when a newer one was saved, section by section (Base and each variant); refuses when the lines it edits changed. No Needs-you item or notification. |
| `environment.revisions.decline` | `rpc.write` | F | T | T | F | Tool | Edit project settings. Ends the proposal with a required reason. |
| `environment.revisions.import` | `rpc.write` | F | F | T | F | Tool | Anyone with a role in the project. While the project's import is pending, reads `AGENTS.md`, `CLAUDE.md` and `.gitspace/` at its first repository's base branch in GitSpace and records one proposal (or that nothing was found); afterwards it reads and records nothing. Checks, scripts, values and secret names are listed with the proposal, inert. |
| `environment.revisions.reimport` | `rpc.write` | F | F | F | F | Tool | Edit project settings. The same read at any time; each call records a proposal unless an import's proposal is open, which refuses it. |

### mcp

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `mcp.connections.list`<br>`mcp.connections.status`<br>`mcp.composio.setup.get`<br>`mcp.grants.list`<br>`mcp.grants.own` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata. Secrets/private keys must not enter outputs; status is not a live probe unless explicitly documented. The list holds the caller's own connections and the team's, each with its `scope`. `mcp.grants.own` answers where the caller turned their own on in a project, which nobody else is told. |
| `mcp.connections.create` | `rpc.write` | F | F | F | T | Tool | Registers a new integration connection without granting it to projects or proving a handshake. Granted connections can launch or contact external servers. `scope: 'team'` (here and on every connection or Composio change below) needs `account.connections`; `scope: 'personal'` is the caller's own. |
| `mcp.connections.update`<br>`mcp.connections.setEnabled`<br>`mcp.connections.delete` | `rpc.write` | F | T | T | T | Tool | Changes executable integration configuration; machine path can reload live sessions. `setEnabled` turns any connection, a Composio plugin too, off for every project or on again where it was. Account persistence alone does not bound transitive runtime effects. |
| `mcp.connections.test` | `rpc.write` | F | F | T | T | Tool | Starts a server not yet saved on the machine it is pinned to, through the relay, and returns its tools; saves nothing. It starts without its secret bindings. A personal server is tested on one of the caller's machines, a team server on a team machine; an offline machine answers `McpHostOffline`, and a machine whose release doesn't report `mcp-test` is refused. |
| `mcp.assistant.get`<br>`mcp.assistant.set` | `rpc.read`<br>`rpc.write` + `operator.decide` | T/F | -/F | -/T | F | Tool | Which of the caller's own connections their assistant and their apps over MCP use; all of them until they keep one from it. |
| `mcp.tools.list`<br>`mcp.tools.call` | `rpc.read` | T/F | -/T | -/F | T | Excluded | The tools of the plugins a connection that works straight with the tools was given. The adapter calls these two itself: each plugin's tool is in `tools/list` under a name of its own (`linear_create_issue`), and its server's answer goes back as it came. The account makes the call and holds the login. A tool that changes something needs the plugin on `change`; `look` lists and calls only tools that read. |
| `mcp.grants.put`<br>`mcp.grants.delete` | `rpc.write` | F | T | T | F | Tool | Turns an existing connection on or off in a project: the team's with the project's `connections.edit`, the caller's own (`scope: 'personal'`) with being in the project; machine path can reload live sessions. Turning on a server pinned to an offline machine is refused (`McpHostOffline`) unless `confirmOffline` is true. |
| `mcp.composio.setup.put`<br>`mcp.composio.updateTools`<br>`mcp.composio.disconnect` | `rpc.write` | F | T | T | T | Tool | Changes integration credentials, Composio tool policies (group settings plus per-tool exceptions), or connection state; external calls and live-session refresh may occur. |
| `mcp.composio.setup.delete` | `rpc.write` | F | T | T | F | Tool | Removes the account Composio API key; a platform fallback can keep setup configured. Does not disconnect external accounts. |
| `mcp.composio.refresh` | `rpc.write` | F | T | F | T | Tool | Refreshes authorization status from the external connected account and persists it; `expired` when Composio reports the account expired or revoked. |
| `mcp.composio.catalog`<br>`mcp.composio.tools` | `rpc.read` | T | - | - | T | Tool | Reads may contact external provider/catalog APIs; retain filtering, byte limits and safe output handling. |
| `mcp.composio.authorize`<br>`mcp.composio.reconnect` | `rpc.write` | F | T | F | T | Excluded | External provider consent is outside the agreed scope. Reconnect starts a fresh authorization for an existing plugin's toolkit; the signed `/v1/mcp/composio/callback` switches the plugin to the new connected account only once Composio reports it active. |
| `mcp.connections.signIn` | `rpc.write` | F | F | F | T | Excluded | Starts OAuth sign-in for a Streamable HTTP or SSE plugin whose server answers with a Bearer challenge; the person completes it in their browser and the account Worker's `/v1/mcp/oauth/callback` stores the grant in the credential vault. Changing the plugin's URL or deleting it forgets the grant. |
| `mcp.discover` | `rpc.read` + `rpc.write` in MCP | F | T | F | T | Split | Reloads a live integration session or creates a temporary one. Configured stdio integrations may launch processes, so it is treated like other code execution: destructive and open-world. |

### browserRelay

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `browserRelay.status` | `rpc.read` | T | - | - | F | Excluded | Read relay status and paired-key fingerprint, not logged-in tabs. Browser Relay routes are not MCP tools. |
| `browserRelay.test` | `rpc.write` | T | - | - | F | Excluded | Checks the relay's browser connection only; keeps its mutation permission. |
| `browserRelay.setup`<br>`browserRelay.start`<br>`browserRelay.stop` | `rpc.write` | F | T | T | F | Excluded | Installs/configures/starts/stops browser tooling. Browser control requires a separate workspace grant and user consent. |
| `browserRelay.unpair` | `rpc.write`, account-scoped browser | F | T | F | F | Excluded | Human-only Forget paired browser action. Deletes the saved public key, disconnects the old identity, and issues fresh pairing details. Client devices and agent callers cannot invoke this route. |

### automations

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `automations.list`<br>`automations.runs`<br>`automations.events`<br>`automations.authors`<br>`automations.overview` | `rpc.read` | T | - | - | F | Tool | Read saved state or metadata: automations, limits, trust list and subject links; runs with their checks; the repository's recorded GitHub deliveries, and the people and bots who wrote the latest ones of given events. The overview reads the account index's pushed summaries and opens no project object. |
| `automations.test` | `rpc.read` | T | - | - | T | Tool | Validates a draft and returns its next three UTC run times, or that a manual automation runs only when started, or what a GitHub or label trigger would do with recent recorded deliveries or one chosen delivery (its trust and condition checks), and the instruction rendered. Trust is read from GitHub through the App. Saves and runs nothing. |
| `automations.create` | `rpc.write` | F | F | F | F | Tool | Adds an automation that takes effect at once; its later runs message an agent and can modify the workspace and external systems. |
| `automations.approve` | `rpc.write` | F | F | T | F | Tool | Switches on an automation the project agent proposed, at the revision the person reviewed; a stale revision is refused. Its later runs message an agent and can modify the workspace and external systems. |
| `automations.settlePaused` | `rpc.write` | F | F | F | F | Tool | Decides an automation paused when the person who turned it on left, at the revision reviewed: on in the caller's name, or off. Needs what turning one on needs. |
| `automations.update`<br>`automations.delete` | `rpc.write` | F | T | T | F | Tool | Replaces or removes an automation, changing delayed effects. Deleting skips its queued runs; a run already working in its workspace finishes. |
| `automations.runNow` | `rpc.write` | F | T | F | T | Tool | Queues a manual run of a schedule or manual automation that messages an agent and can modify the workspace and external systems. Returns a run record, not completed output. |
| `automations.runOnEvent` | `rpc.write` | F | T | F | T | Tool | Runs a saved automation once on a recorded GitHub delivery, its trust and conditions checked as on arrival; it may start a workspace or message an agent, which can modify the workspace and external systems. Returns a run record, not completed output. |
| `automations.link`<br>`automations.unlink` | `rpc.write` | F | T | T | F | Tool | Links a pull request, issue or branch to a workspace (replacing its previous link, reopening a closed workspace) or removes the link, changing where its later events are sent. |
| `automations.cancelRun` | `rpc.write` | F | T | T | F | Tool | Skips a queued run, or withdraws a submission its workspace has not started; once its agent has started, stops the shared workspace agent and its children. |
| `automations.updateSettings` | `rpc.write` | F | F | T | F | Tool | Changes the project's concurrency, daily run cap and trusted GitHub logins, which every automation runs under. |

At most `concurrency` runs work at once per project; more queue, and a run queued for 24 hours is recorded as "Skipped: waited more than a day for a slot". Past the daily run cap (per automation, per UTC day) a run is recorded as "Skipped: daily run cap". A run's submission carries request id `automation:<run>`, so a lost reply cannot submit twice; its workspace reports when the run's turn starts and ends (or stops to ask a person), and nothing polls it. GitHub deliveries for the project's repository reach its automations from the GitHub App; an event whose author has no write access and is not on the trust list is recorded as "Skipped: author not trusted". People act at once through these tools; only the project agent's own `space_automations` tool proposes, and a proposal does not run until approved. Agents link subjects with `space_workspace` (`links`, `link`, `unlink`).

### skills

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `skills.library` | `rpc.read` | T | - | - | F | Tool | The team's list or the caller's own: built-in and written skills, where each is on, who wrote it, whether it is offered; never the text. Named `gitspace_skills_list`. A project-scoped connection gets only offered skills that are on in its projects. |
| `skills.read` | `rpc.read` | T | - | - | F | Tool | A skill's instructions, under the same limit for a project-scoped connection. |
| `skills.create`<br>`skills.edit`<br>`skills.configure`<br>`skills.delete` | `rpc.write` | F | T | T | F | Tool | Write, change, turn on or off everywhere, offer or delete a skill of the team's list (`account.connections`) or the caller's own. Agents are told of the change on their next turn. `create` is not destructive or idempotent. |
| `skills.assign` | `rpc.write` | F | T | T | F | Tool | Turns a team skill on or off in one project with the project's `connections.edit`; every other project stays as it is. |
| `skills.list`<br>`skills.update` | `rpc.read`<br>`rpc.write` | F | T | T | F | Excluded | The same for the built-in skills only, for tabs opened before `skills.library`. |

### inspector

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `inspector.view`<br>`inspector.transcriptPage`<br>`inspector.transcriptContent`<br>`inspector.availability`<br>`inspector.overview`<br>`inspector.journal.list`<br>`inspector.review.list`<br>`inspector.repository.status`<br>`inspector.repository.file`<br>`inspector.repository.diff`<br>`inspector.artifacts.list`<br>`inspector.artifacts.shares.list` | `rpc.read` | T | - | - | F | Tool | Bounded inspection; preserve resource ownership and generation checks. Never implicitly open a space or start its runtime. |
| `inspector.artifacts.file` | `rpc.read` | T | - | - | F | Tool | Mints an absolute `https://<account>/files/<token>` URL and `downloadUrl` (`format: "uri"`), valid two to three hours, serving one drive file version with byte ranges and no credentials. The result carries a `resource_link` content block (uri, name, mimeType, size) beside its JSON. After expiry, call again. |
| `inspector.artifacts.versions` | `rpc.read` | T | - | - | F | Tool | The versions a drive file had before its current one (or before `before`), newest first, at most 10 at a time: hash, size and the time each was written. Read one with its hash through the calls beside it. |
| `inspector.repository.treePage`<br>`inspector.resources.readPage`<br>`inspector.artifacts.readPage` | `rpc.read` | T | - | - | F | Tool | Native finite-source pages with `cursor` and `limit` (1-16 frames). Cursors bind resource identity and snapshot content. A changed source rejects continuation; restart with null. Existing repository/artifact readers materialize the source on each call, but no RPC stream prefix is replayed. |
| `inspector.goal.put`<br>`inspector.workflow.put`<br>`inspector.rubric.put`<br>`inspector.guide.put`<br>`inspector.guide.putSection`<br>`inspector.guide.removeSection`<br>`inspector.artifacts.write` | `rpc.write` | F | T | F | F | Tool | Replaces state or writes content. Preserve revision/hash/actor provenance; no generic retry promise. A section edit writes a new guide revision at the expected one. |
| `inspector.guide.moveSection` | `rpc.write` | F | F | F | F | Tool | Reorders one Review Guide section as a new revision at the expected one; no section's content changes. |
| `inspector.artifacts.copyToProject`<br>`inspector.artifacts.shares.revoke` | `rpc.write` | F | T | T | F | Tool | Copies artifact versions into project scope against expected destination hashes, or revokes a share. |
| `inspector.artifacts.import` | `rpc.write` | F | T | F | F | Tool | Fetches a public https URL into `folder` (default `uploads`) of the space's writable drive in one call, stored as it streams (no 512 KiB body cap), up to 1 GiB within 25 seconds, and returns the artifact as `inspector.artifacts.write` does. The guarded fetch refuses http, private and local addresses (checked per DNS answer, every redirect), more than 3 redirects, 206, oversize bodies and a `sha256` mismatch. Replaces a file at the same path. |
| `inspector.artifacts.delete` | `rpc.write` | F | T | F | F | Tool | Removes files from the space's own writable drive (`drive://workspace/` from a worktree, `drive://base/` from the project space) in one scope generation; every URL must name a file still listed, and another drive's files are refused. Stored bytes stay, since other generations and copies may name them. |
| `inspector.goal.attachEvidence`<br>`inspector.journal.append`<br>`inspector.review.create`<br>`inspector.review.reply` | `rpc.write` | F | F | F | F | Tool | Additive evidence/journal/message records only; no command execution. Duplicate submission can create additional records, so do not retry blindly. |
| `inspector.guide.markSectionRead`<br>`inspector.review.resolve` | `rpc.write` | F | F | F | F | Tool | Records reviewer read state, or resolves/reopens a review thread. Neither says anything of the change. |
| `inspector.journal.startPhase`<br>`inspector.journal.endPhase` | `rpc.write` | F | F | F | F | Tool | Opens or closes a journal phase and records its boundary entry; not merely appending free text. Supply unique phase-run and entry IDs. |
| `inspector.artifacts.uploadBegin` | `rpc.write` | F | F | F | F | Tool | Starts a chunked upload of one file (1 byte to 1 GiB) into `folder` of the space's writable artifact mount (`workspace` for worktrees, `base` for project spaces): `uploads/` when `folder` is absent, the drive's root when it is empty. Requires a live holder machine. Reserves the name (` (n)` before the extension on collision, never overwriting) and returns `chunkBytes` (256 KiB, sized for the 1 MiB client and 512 KiB Worker request caps). Uploads idle for 30 minutes are discarded. |
| `inspector.artifacts.uploadChunk`<br>`inspector.artifacts.uploadCommit` | `rpc.write` | F | F | T | F | Tool | Chunks are base64 with a per-chunk SHA-256 and strictly sequential offsets; only resending the last stored chunk is a no-op. Commit registers the file through the normal artifact store and publishes to the cloud in the background; nothing is posted to the agent transcript. |
| `inspector.artifacts.uploadAbort` | `rpc.write` | F | T | T | F | Tool | Discards an uncommitted upload's staged bytes; a committed or unknown upload reports `aborted: false`. |
| `inspector.workflow.waiveGate`<br>`inspector.rubric.appendJudgment` | `rpc.write` + `account.admin` for clients | F | F | F | F | Provenance | The server derives actor identity from the verified device. Client decisions are recorded as client decisions. Agent code mode cannot claim human approval; recording a judgment does not execute its command or model. |
| `inspector.artifacts.shares.create` | `rpc.write` | F | F | F | F | Tool | Creates a disclosure capability for stored content. Non-destructive does not mean safe to auto-approve; require explicit sharing authority and expiry. |
| `inspector.traces.list` | `rpc.read` | T | - | - | F | Tool | The newest 100 transcripts synced to a workspace from outside, by commit or note, each with what was scrubbed, without their text. |
| `inspector.traces.get` | `rpc.read` | T | - | - | F | Tool | One synced transcript whole, by its ID, its Journal entry or its commit. The assistant never gets it. |
| `inspector.traces.bootstrap` | `rpc.write` | F | F | F | F | Tool | Claim workspaces. Mints a token and the files a local agent installs to sync its transcripts by commit. Each push is checked for the connection that minted it, its person, their projects and role as they are then; revoking the connection ends the token. |
| `inspector.traces.attach` | `rpc.write` | F | F | F | F | Tool | Claim workspaces. Writes a scrubbed transcript under a note into the workspace's Journal and a notice into its main conversation, without its handle. Someone else's note is refused; your own is replaced. |

### ghost

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `ghost.ask` | `session.prompt` | T | - | - | F | Tool | Asks a read-only Ghost about one workspace, which spends inference; its answer cites the conversation, Drive, Journal and synced traces. A follow-up names the `ghostId`, which only the same person may continue, on the same workspace. |

### mail

On an install without a mail domain every path but `mail.config` answers `MailUnavailable`. On one with several, `mail.addresses.create` takes which.

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `mail.config`<br>`mail.contacts.list`<br>`mail.addresses.list`<br>`mail.messages.list`<br>`mail.messages.read`<br>`mail.blocked.list` | `rpc.read` | T | - | - | F | Tool | The install's mail settings, who may exchange mail, and one workspace's addresses and mail, for its project's members. Mail is untrusted content. |
| `mail.contacts.upsert` | `rpc.write` | F | F | T | F | Tool | The team's contacts take an Owner or Admin (`account.admin` for clients); a project's take its settings permission. |
| `mail.contacts.remove` | `rpc.write` | F | T | T | F | Tool | As `mail.contacts.upsert`. |
| `mail.addresses.create` | `rpc.write` | F | F | F | F | Tool | Claim workspaces. Each call makes an address, at most 20 open ones per workspace. |
| `mail.addresses.close` | `rpc.write` | F | T | T | F | Tool | Claim workspaces. Later mail to it is rejected. |
| `mail.messages.send` | `rpc.write` | F | F | F | T | Tool | Claim workspaces. Every recipient must be a contact for sending; at most 30 an hour per workspace. |
| `mail.messages.saveAttachment`<br>`mail.blocked.dismiss` | `rpc.write` | F | F | T | F | Tool | Claim workspaces. |

### project

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `project.events`<br>`project.directoryEvents` | `rpc.read` | T | - | - | F | Tool | Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. |
| `project.list` | `rpc.read` | T | - | - | F | Tool | The cloud read may create the built-in GitSpace project record before listing; that one-time setup is housekeeping, so the tool is advertised read-only. |
| `project.create` | `rpc.write` | F | F | F | T | Tool | Creates a project from a remote or new managed repository plus its canonical agent. Returns lifecycle and operation records, not proof of readiness. |
| `project.open` | `rpc.write` | F | F | T | T | Tool | Materializes a cloud-only project's repository on a machine; returns null when no operation is needed. |
| `project.ensureGitSpace`<br>`project.restore` | `rpc.write` | F | F | T | F | Tool | Ensures the built-in project exists, or returns an archived project to active lifecycle without restoring workspace runtimes. |
| `project.setBaseBranch` | `rpc.write` | F | T | T | T | Tool | Replaces an active user project's base branch, in the cloud with no machine; the branch must exist in the project's cloud repository. Existing workspaces keep their branches; the base workspace definition and new base-sourced workspaces follow. Requires the current project revision. |
| `project.setRepository` | `rpc.write` | F | T | T | T | Tool | Points an active project at another repository address. Made by somebody who is no Owner or Admin, it waits for one where the repository belongs to a GitHub organization whose members can join, or GitHub doesn't say whose it is: the call answers so, and nothing changes. Requires the current project revision. |
| `project.repositoryChange` | `rpc.read` | T | - | - | F | Tool | The change of the project's repository that waits, or was declined, and who may decide it. |
| `project.withdrawRepositoryChange` | `rpc.write` | F | F | T | F | Tool | Takes back the change that waits, or puts away one that was declined. |
| `project.uncommittedFiles` | `rpc.read` | T | - | - | F | Tool | What the project's large files that no commit holds take in the cloud, and what they may take together. |
| `project.archive`<br>`project.delete` | `rpc.write` | F | T | T | F | Tool | Can stop work, checkpoint, remove materialization, or delete records. Preserve revisions/generations and distinguish archive from permanent deletion. |

### space

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `space.events` | `rpc.read` | T | - | - | F | Tool | Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. |
| `space.close` | `rpc.write` | F | T | T | F | Tool | Can stop work, checkpoint, remove materialization, or delete records. Preserve revisions/generations and distinguish archive from permanent deletion. |
| `space.reopen` | `rpc.write` | F | F | T | T | Tool | Opens a closed space from saved state or recovers its canonical agent on the matching holder. Returns lifecycle state and generation, not completed-work claims. |

### workspace

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `workspace.create` | `rpc.write` | F | F | F | T | Tool | Creates a branch workspace in the cloud with no machine: source resolved in the project's cloud repository, workspace repository forked and its branch set at the source commit. Its agent starts when the workspace is first opened. Return accepted operation identity, not completed-work claims. |
| `workspace.retryCreate` | `rpc.write` | F | F | T | T | Tool | Resumes a failed or interrupted cloud creation, repeating each idempotent step with the recorded source commit, repository and branch. |
| `workspace.restore` | `rpc.write` | F | F | T | T | Tool | Reactivates an archived workspace in the cloud; its runtime and agent resume when it is next opened. |
| `workspace.archive`<br>`workspace.delete` | `rpc.write` | F | T | T | F | Tool | Can stop work, checkpoint, remove materialization, or delete records. Preserve revisions/generations and distinguish archive from permanent deletion. |
| `workspace.setPhase`<br>`workspace.setRelations` | `rpc.write` | F | F | T | F | Tool | Reversible phase/dependency selections, subject to dependency phase constraints. The agent is informed of phase changes. |
| `workspace.leaveStack`<br>`workspace.disbandStack`<br>`workspace.undoStackChange` | `rpc.write` | F | F | F | F | Tool | A stack head hands its stack to a member or disbands it, and its Undo puts back what nobody moved since; one relation write each, through `workspace.setRelations`' checks (project action `workspace.claim`). Returns `{ moved, kept }`. A person's sidebar actions; agents' `space_workspace` has none of them. |
| `workspace.stackStatus` | `rpc.read` | T | - | - | F | Tool | Bounded inspection; preserve resource ownership and generation checks. Never implicitly open a space or start its runtime. |
| `workspace.peek` | `rpc.read` | T | - | - | F | Tool | A workspace at a glance, for the panel beside its card: its main agent's last reply and open question, its goal's requirements, its pull request's most changed files and its computer. Read from stored rows and GitHub, without opening its runtime. Membership in its project only. |
| `workspace.saves.list`<br>`workspace.saves.read` | `rpc.read` | T | - | - | F | Tool | How long saving takes: the caller's workspaces with the median of their newest saves, and one workspace's last 50 saves by step. Read from stored rows, without starting a runtime. Membership in its project only. |
| `workspace.handle.read` | `rpc.read` | T | - | - | F | Tool | Who holds a workspace's handle, oldest first (none means free), and its open requests. Membership in its project only. |
| `workspace.handle.claim` | `rpc.write` | F | F | F | F | Tool | Claim a free workspace (project action `workspace.claim`; a held one is refused naming its holders). The handle belongs to the person, so an MCP client claims for its person. Writes a `handle` audit row ahead of the call and fails closed when it cannot. Not enforced on prompts yet. |
| `workspace.handle.release`<br>`workspace.handle.takeOver` | `rpc.write` | F | T | F | F | Tool | Let go of one's own handle, or with `principalId` another person's (project action `workspace.assign`, Q-H3; they get a notice); or take over a held workspace (project action `workspace.takeover`): its holders let go and are told, and a running turn goes on with its starter. Removing a person from a project or the account lets go of their handles there and cancels their requests. Each writes a `handle` audit row ahead of the call and fails closed. |
| `workspace.handle.assign` | `rpc.write` | F | F | F | F | Tool | Give a project member whose role may claim workspaces the handle alongside any holders (project action `workspace.assign`); they get a notice. Writes a `handle` audit row with them as subject ahead of the call and fails closed. |
| `workspace.handle.ask`<br>`workspace.handle.decide` | `rpc.write` | F | T | F | F | Tool | Ask the holders for the handle with a note (project action `workspace.ask`; one open request per person and workspace; holders get a notice), or, as a holder, answer a request: `add`, `hand-over` (the decider lets go) or `decline` (the asker gets a notice). A request expires about a day after it was made and is cancelled when the asker leaves the project or every holder lets go. Each writes a `handle` audit row ahead of the call and fails closed. |
| `workspace.notes.list` | `rpc.read` | T | - | - | F | Tool | A workspace's notes (comments by people who don't hold the handle) with their threads, oldest first; `turnId` limits it to one turn. Each names the turn it was written on and its state (open, included, sent, dismissed, closed). Membership in its project only. |
| `workspace.notes.add`<br>`workspace.notes.edit`<br>`workspace.notes.reply` | `rpc.write` | F | F | F | F | Tool | Leave a note for the holders on the turn its optional anchor is in (in the comment window), else the newest turn (project action `chatter.post`; a holder writes none; up to 4000 characters; 50 open per workspace, 10 notes and replies a minute per person; none on an archived workspace), edit one's own while it is open, or reply under any note (`chatter.post`, holders too). Not audited: each names its writer. |
| `workspace.notes.delete` | `rpc.write` | F | T | F | F | Tool | The writer deletes their own open note without a trace; a holder, or project action `notes.delete` (Lead), deletes any other, writing a `note.delete` audit row with an excerpt before the note goes, failing closed. Replies go with it. |
| `workspace.notes.dismiss`<br>`workspace.notes.include`<br>`workspace.notes.takeBack` | `rpc.write` | F | F | T | F | Tool | A holder dismisses an open note (a `note.dismiss` audit row first; the writer gets a notice), includes one in their next message (returns the writer's name; a `runtime.session` prompt's `notes: [{noteId, text}]` sends it as "Note from <writer>" with the holder's text and credits the writer on the turn's commits), or takes back one they included. |
| `workspace.search` | `rpc.read` | T | - | - | F | Tool | The workspaces that have the context of `query`, archived ones too, best first (10, at most 30), of the active projects the caller sees and the connection's scope covers: by goal, first message, Review Guide headline and files, reviewed files, titles of linked pull requests and issues, name and branch. A pull request or issue it names (`#12`, `issue 12`, a GitHub address) wins outright. Read from words the project index keeps; a workspace's own objects are read once after a change, without opening its runtime. No model runs. |
| `workspace.review.list`<br>`workspace.review.get`<br>`workspace.review.since`<br>`workspace.review.owners` | `rpc.read` | T | - | - | F | Tool | The reviews the caller is asked for and those of workspaces they hold, from the project index alone; or one workspace's: the version asked about (each repository's head and base, its files), who is asked, whose word stands, who still has how many files to look at, and what each line of the base branch's `CODEOWNERS` still needs; or what changed in the caller's files since the version they last spoke of; or who owns what is committed now, before anybody is asked. Read from the cloud copy without a runtime, GitHub or a Review Guide. Membership in its project only. |
| `workspace.review.ask` | `rpc.write` | F | F | T | F | Tool | A holder asks people of the project to look at what is committed, in place of whoever was asked; `[]` takes the request back. New commits make a new version; an `lgtm` stands over it while that person's files read the same. Never the asker, a bot, somebody outside the project, or who made all of the changes. Writes a `phase` audit row ahead of the call and fails closed. |
| `workspace.review.mark` | `rpc.write` + `operator.decide` | F | F | F | F | Tool | What the person thinks of a version: `lgtm`, or `changes` with a note, which is left as a workspace note in the same write and starts no agent (`chatter.post`; never a holder). Anyone who sees the workspace, never a bot; an earlier version is refused. Writes an `approval` audit row ahead of the call and fails closed. |

### terminals

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `terminals.events` | `rpc.read` | T | - | - | F | Tool | Cursor query: returns only the changes after `after`, bounded; read again from the newest cursor. Browsers learn when to read from a live notice. |
| `terminals.live` | Browser session + `rpc.read` | T | - | - | F | Excluded | Protected lifecycle output is live-only, with no persistent log or replay. Never expose authentication output to MCP. |
| `terminals.list`<br>`terminals.read` | `rpc.read` | T | - | - | F | Tool | Bounded inspection; preserve resource ownership and generation checks. Never implicitly open a space or start its runtime. |
| `terminals.create` | `rpc.write` | F | F | F | F | Tool | Starts a new shell on the named `machineId`, which must be a ready cache of a cloud workspace; nothing runs until input is sent. Every terminal call names its machine. |
| `terminals.send` | `rpc.write` | F | T | F | T | Tool | May execute or release arbitrary code/model work. Protected lifecycle input additionally requires a browser session. Never auto-retry terminal input after uncertain delivery. |
| `terminals.stop` | `rpc.write`; lifecycle cancellation also requires `lifecycle.control` | F | T | T | F | Tool | Lifecycle terminals route through durable environment cancellation; stopping a terminal is not permission to bypass run ownership. Ordinary terminals stop their supervised process. |

### incidents

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `incidents.record` | `rpc.write` | F | F | T | F | Internal | Appends a diagnostic incident or recovery record; bind caller provenance and redact secrets. |

### events

| Existing RPC path(s) | Current base permission | R | D | I | O | Adapter | Behavior and constraints |
|---|---|---|---|---|---|---|---|
| `events` | `rpc.read` | T | - | - | F | Bounded | Live stream: bounded wait/page with cursor and cancellation; preserve expiration/resync signals and recheck grants. |

## Non-RPC frontend capabilities

These remain in the parity inventory outside the RPC contract. Browser-only gestures are not invented server operations; enrollment and OAuth are excluded. Dedicated interactive transports remain separate from MCP.

| Frontend capability | Current surface | Proposed external treatment | Proposed R/D/I/O |
|---|---|---|---|
| Account bootstrap, root recovery, initial enrollment | Root/invite-authorized account and device HTTP flows | Human setup/recovery, outside routine MCP control. Do not request a root recovery secret in a model conversation. Distinguish recovery discovery reads from provisioning writes. | No blanket annotation; do not publish one combined tool. |
| Create an API client | None: GitSpace no longer creates API clients (TEAMS-DESIGN §10); enrollment refuses a browser's client invitation outside MCP sign-in | A script signs in as a bot with a client secret. Existing API clients are revoked 30 days after the account's cutover. | Not advertised. |
| Enroll another browser or pair a machine | Browser-invitation and machine-pairing routes | Enrollment is excluded; existing routes and proof requirements remain unchanged. | Not advertised. |
| Account directory updates | Signed `/v1/directory/events` WebSocket | The browser retains its interactive transport. MCP uses bounded project, space, placement, and machine RPC reads/events for the corresponding account state. | See the corresponding operation rows. |
| Terminal and service interaction | Terminal RPCs plus interactive transports/service URLs | MCP create/send/read/stop tools as above; SDK may also offer dedicated interactive transport. Terminal output is untrusted data, not instructions. Do not send terminal commands to implement unrelated API methods. | See terminal/service rows; raw control is F/T/F/T. |
| Browser/CDP assistance | Workspace-granted browser relay and broker transport | Status is separate from control. Use a workspace capability and explicit access to the chosen browser/session. No ambient access to logged-in tabs. | Status T/-/-/F; arbitrary control F/T/F/T. |
| Provider and Composio consent | Provider login flow and signed Composio callback | Excluded from this implementation; keep existing browser flows unchanged. | Not advertised through this MCP server. |
| Open/download shared artifacts or service URLs | Artifact share links and tenant service routes | Resource links with bounded content reads; creating/revoking a share is a separate operation. URLs and secret-bearing links must be handled as capabilities. | Reading stored content T/-/-/F; disclosure changes use share rows. |
| Navigation, appearance and local UI actions | Browser route/viewport/editor state, copy/download gestures | Do not invent server mutations for local gestures. Expose their underlying data and persisted settings, where present. | Depends on the underlying operation, not the UI gesture. |

Sources: [browser device enrollment](../packages/account-web/src/device.ts#L85), [Connections UI](../packages/account-web/src/SettingsPage.tsx#L331), [account directory transport](../packages/account-web/src/account-directory-transport.ts#L19), [account HTTP routes](../packages/account-worker/src/application.ts), [browser relay doctrine](FLEET.md#L928).

## Authorization and operational constraints

### 1. Current reads can perform writes or execution

These are observed implementation behaviors, not hypothetical naming concerns:

| Path | Evidence | MCP enforcement |
|---|---|---|
| `machines` | [Account handler](../packages/account-worker/src/account-cloud-rpc.ts) calls fleet reconciliation, which can destroy, resume, or stop machines. | Reconciliation converges on recorded desired state, which is housekeeping; advertised read-only. MCP requires `rpc.read` and `fleet.control`. |
| `project.list` | [Handler](../packages/account-worker/src/account-cloud-rpc.ts) ensures the built-in project before listing. | One-time setup is housekeeping; advertised read-only and requires `rpc.read`. |
| `inference.list`, `inference.events`, `providers.list` | [Inference and provider handlers](../packages/account-worker/src/account-cloud-rpc.ts) can initialize or migrate inference state. | One-time initialization and migration are housekeeping; advertised read-only and require `rpc.read`, including for bounded events. |
| `mcp.discover` | [Discovery](../packages/account-machine/src/local-mcp.ts) reloads a live session or creates a temporary one. Stdio integrations may launch processes. | Requires read and write authority; advertised as non-read-only, destructive, and open-world. |

The annotation table classifies these by caller-visible effect: one-time initialization, migration, and reconciliation toward recorded desired state stay read-only, while reloading or launching integrations on the caller's behalf (`mcp.discover`) does not. Inspect the complete effect chain, including event-driven work and delayed automation runs, before changing an annotation.

### 2. Human provenance is not an input enum

**Explicit delegated administration:** account-scoped API clients may perform account administration with `account.admin` and lifecycle approval, cancellation, recovery, and destruction with `lifecycle.control`. Both require `rpc.write`. API/MCP keys with `lifecycle.control` may approve browser origins. Project origin approval applies only where the workspace's committed bundle lists that origin; older branches gain it after merging or rebasing the base branch. Existing clients gain no new authority automatically. The lifecycle actor records its actual kind and verified control authority instead of claiming `human: true`.

**Excluded flows:** provider OAuth and Composio consent, identity bootstrap, enrollment, and account recovery retain their existing paths and authorization.

**Image recovery:** `approvedBy` identifies the actual authenticated device. Do not describe an API-client decision as human attestation.

**Inspector provenance:** cloud and machine adapters derive waiver actors, guide reviewers, and judgment actors from the verified device. API clients need account administration authority and are recorded as clients. Agent code mode rejects human approval claims and records permitted command/LLM judgments as agent evidence. Existing stored human records remain readable; the cloud waiver table migrates to accept client actors.

`session.setApproval` requires `account.admin` for an API client, plus account scope and `rpc.write`. Broad ordinary write access does not grant this policy authority.

### 3. Scope and permission granularity need an explicit contract

Machine dispatch resolves nested and session-only targets before enforcing project/workspace scope. Cloud dispatch still requires account scope for cloud-backed account/Inspector operations; a narrow grant does not imply complete cloud parity.

Ordinary `rpc.write` remains broad: it includes terminal execution, integrations, secrets, and sharing. Account administration and lifecycle control are explicit additional permissions, not automatic upgrades to existing clients.

### 4. Retries and completion must be truthful

- [Environment acceptance](../packages/account-machine/src/workspace-environment.ts#L198) returns the existing run for a reused space/run ID; the [lifecycle claim](../packages/protocol-environment/src/lifecycle.ts#L255) rejects identity collisions and reports an existing claim without re-executing it. Preserve that behavior and identical inputs in the adapter. A new run ID authorizes a new attempt.
- Do not add automatic retries to prompts, terminal input, queue edits, creates, deployments, or other I=false operations after an ambiguous timeout. Read state and reconcile first. Signed RPC requests carry no replay state; their nonces never deduplicate business operations.
- Return accepted/running/completed/failed distinctly. A deployment launch is not activation; cancellation acceptance is not process exit; log EOF is not execution success.
- Any new I=true claim requires an end-to-end invariant and a repeated-request test, including response loss. Do not promote a hint based solely on an input field name.

### 5. Streams, schemas and secrets need explicit MCP adapters

- Reuse the canonical handlers and authorization. Generate MCP input/output descriptions from one reviewed catalog, with explicit mappings for custom codecs, dates, bytes, tagged errors, and resource references. A private TypeScript package or result-rpc wire codec is not automatically an installable SDK or valid MCP JSON Schema.
- For finite streams, retain completeness and cancellation semantics. If a bounded response is partial, say so and return a continuation/reference; never label truncated content a complete transcript, file, or repository tree.
- For live streams, bound wait time, output bytes and event count; provide cursors and resync behavior. Cancel upstream work when the client disconnects. A standard MCP client must not need an indefinitely open tools/call to inspect progress.
- Return structured results and declared errors in a stable MCP-compatible form. Keep authentication/protocol errors distinct from operation failures, and sanitize undeclared failures without turning them into success.
- Secret reads remain metadata-only. Secrets passed into credential-management operations must not be echoed or logged. OAuth credentials and recovery material belong in protected human setup, not ordinary model-visible tool calls.
- `destructiveHint: false` does not grant consent to publish data. Artifact sharing, secret grants and credential delegation need explicit disclosure/authority policy.

## MCP results and continuations

- Ordinary tool results use `{ result: ... }` in structured content and matching JSON text.
- Live reads return `{ items, nextInput, complete, reason, gap }`. They stop at 64 items, 1 MiB of encoded items, or the wait deadline. `_mcp.waitMs` defaults to 5 seconds and accepts 1–20,000 milliseconds. Follow `nextInput`; `complete: false` is not EOF. A gap requires resynchronization.
- Finite transcript, subagent, repository-tree, artifact, and retained-resource subscriptions use native page queries. Preserve generation and cursor fields. Inspector snapshot pages contain at most 16 frames and 900 KiB of frame JSON. They hash the current source and identity; changed snapshots reject continuation rather than splice different versions together. Existing readers still materialize the source on each call.
- Resource templates cover files, artifacts, retained resources, goals, transcripts, transcript content, session history, and subagent transcripts. Their path parameter is percent-encoded JSON matching the corresponding tool input.
- Skills that are on and offered to MCP clients are resources at `gitspace://skills/{id}`: GitSpace's own, unless their list's owner stops offering one, and the team's or the caller's written ones that are offered. These are the instructions GitSpace agents read; their injected `space` code-mode namespace is not an MCP client API. MCP callers use named tools instead.
- The GitSpace assistant's playbooks (`protocol/src/assistant-skills.ts`) are MCP prompts (`prompts/list`, `prompts/get`, the body as one user message) and resources at `gitspace://assistant-skills/{id}`, for a connection that works straight with the tools and may call `gitspace_ask` (granted `session.prompt`); without it, and through the agent, both lists are empty and reads are refused. Each names only read-only tools.
- The server and clients use the official SDK v2 packages, `@modelcontextprotocol/server`, `/client` and `/core` 2.4.0. The `/mcp` server advertises tools, resources and prompts; on 2026-07-28 requests it also advertises and serves the Tasks extension (below). Long-running work without Tasks returns GitSpace's existing operation handles.
- JSON-native values remain ordinary JSON. Non-JSON values use explicit `$gitspace` tags; binary values, cycles, shared references, and tag collisions use the existing result-rpc serialization envelope. The published schemas describe the representation, and decoding still runs the original codec validation. Declared errors retain safe tagged data; undeclared failures are generic. Mutations are never automatically retried.
- Authentication/protocol errors remain distinct from tool failures. The endpoint rejects missing configuration, invalid bearer keys, wrong tenant/origin, expired or revoked signing grants, and request bodies above 1 MiB. GET event streams are not supported.

## Files over MCP

Clients exchange files by short-lived links in both directions; base64 is the fallback, and it is typed.

- **Out (GitSpace to client):** `inspector.artifacts.file` returns absolute `https://<account origin>/files/…` URLs (the origin is the account's `ACCOUNT_URL`) and a `resource_link` content block; results that list files carry no links. Transcript `images[].url` (`<account>/images/…`, signed for two to three hours), artifact share `url` and guide share `url` are absolute too. Every such field is `format: "uri"` in the published output schema. None needs credentials.
- **Encodings:** every base64 field carries `contentEncoding: "base64"` in the published schemas (`artifacts.readPage` chunk `base64`, transcript `images[].data`, `artifacts.write` `base64`, `artifacts.uploadChunk` `data`), and transcript `images[].data` also its `contentMediaType` (one schema member per image type). Annotations are definition-site metadata in `@gitspace/protocol` (`base64String`, `uriString` in `json-wire.ts`, `.meta()` on Zod schemas); they keep the RPC contract digest and pass through `procedureJsonRepresentation` and the adapter's `{ result }` wrapper unchanged. For a binary file, `artifacts.readPage` chunks arrive as separate fragments; `artifacts.file` is the read path.
- **In (client to GitSpace):** `inspector.artifacts.import { spaceId, expectedGeneration, url, folder?, fileName?, mediaType?, sha256? }` fetches a client-minted https link into the drive. `runtime.session` `prompt` takes `attachments: [{ url | driveUrl, mediaType, name? }]` (up to 10; media types as the browser composer accepts: images, PDF, Office documents, audio, `text/*`). The account imports each `url` into `uploads/<YYYY-MM-DD>/`, checks each `driveUrl` names a file, and sends the prompt on with one `<attachment name url type size hash />` tag per file after its text, the tag a browser attachment adds, so the workspace makes the same rendition (resized image, Markdown, transcript) before the turn. A file that cannot be fetched or found fails the prompt.
- **Server-side fetch guard** (`account-worker/src/public-fetch.ts`, shared with the agents' `web_fetch`): each hop's host is checked before it is sent. Address literals use the `agents/webfetch` table (loopback, private, link-local, CGNAT, multicast, reserved, ULA, IPv4-mapped and other IPv4-carrying IPv6 forms judged as IPv4). Names are resolved through Cloudflare's DNS-over-HTTPS JSON API for A and AAAA, and every answer must be public; Workers have no resolver API and `fetch` resolves names itself, so a name whose answers change between the check and the fetch is not caught. File fetches are https only, follow at most 3 redirects (each re-checked), refuse 206 and other non-2xx answers, cap the streamed body at 1 GiB without trusting `Content-Length`, verify `sha256` before the file is listed, and stop after 25 seconds, inside the adapter's 30-second call. Error messages name the host, never the URL.

## Protocol versions and interoperability

`/mcp` serves both protocol eras from one endpoint. A request whose `_meta` envelope claims 2026-07-28 goes to the SDK's `createMcpHandler` (`legacy: 'reject'`), which answers `server/discover` and serves the request per request. Every other request is 2025-era (2024-10-07 … 2025-11-25) and keeps today's stateless JSON serving byte for byte; `createMcpHandler`'s own legacy fallback would answer over SSE instead, so it is routed in front with `isLegacyRequest`. The server SDK loads only when `/mcp` is hit (a dynamic import in `account-worker/src/mcp-server.ts`).

On 2026-07-28, `tools/list` and `resources/templates/list` carry `ttlMs: 300000` and `resources/list` `ttlMs: 60000`, all `cacheScope: private`: each depends on the caller's grant, and every call is authorized again.

| Peers | Era | What happens |
| --- | --- | --- |
| 2025 client → GitSpace server | 2025 `initialize` | Unchanged: stateless JSON responses, same capabilities, tools, resources and errors. No Tasks. |
| 2026 client → GitSpace server | 2026-07-28 (`server/discover`) | Same tools and resources; Tasks advertised in `capabilities.extensions`. A client declaring `io.modelcontextprotocol/tasks` on a request gets a task for a run-starting call; others get the ordinary result. |
| GitSpace cloud client → 2025 server | 2025 `initialize` after the `server/discover` probe fails | Streamable HTTP probes (`versionNegotiation: { mode: 'auto' }`) and falls back. HTTP+SSE connections always open with `initialize` (the transport predates 2026-07-28). |
| GitSpace cloud client → 2026 server | 2026-07-28 | Negotiated by the probe. |
| GitSpace machine (stdio) → any server | 2025 `initialize` | Each operation spawns its own server through a process-tracking pipe, not the SDK's `StdioClientTransport`, so the SDK's sibling-process probe does not apply; probing in place would spend the one child on a request some servers (rmcp) exit on. |
| GitSpace machine hosting a pinned HTTP or SSE server (`MCP_HOST_FEATURE`) → that server | 2025 `initialize` | One connection per operation from the machine (`executeMcpNetwork`), with its header bindings materialized there; no `server/discover` probe. |

Redirects are followed only within the server's origin (the transports' default `same-origin` policy). A connection status's `serverVersion` records the server's name, version, negotiated revision and era, e.g. `orchard 1.0.0 · MCP 2025-06-18 (legacy era)`.

## MCP Tasks

GitSpace implements the released extension `io.modelcontextprotocol/tasks` ([2026-07-28 spec](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks)) on 2026-07-28 requests only (`packages/mcp-server/src/tasks.ts`; the SDK ships no Tasks implementation).

- **Which calls:** `gitspace_runtime_session` with command `prompt`, and `gitspace_workspace_prompt`, from a client that declares the extension in that request's `_meta` client capabilities. Any other call, or any client that does not declare it, gets the ordinary result.
- **Handle:** the task id is a signed handle (HMAC-SHA256 under the caller's MCP access key) naming account, device, workspace, conversation and the input's request id, with its creation time. The workspace's submissions stay the record of the run; `runtime.session` command `run` reads it. A prompt without a `requestId` gets `mcp-task:<uuid>`.
- **Ownership:** only the caller that created a task verifies its handle; any other caller's `tasks/get`, `tasks/update` or `tasks/cancel` answers `-32602` *Task not found*. `tasks/*` from a client that does not declare the extension answers `-32021`.
- **Durability:** a task is read from the workspace on every `tasks/get`, so disconnects and client restarts lose nothing; the same id works from a new connection. `ttlMs` is 7 days; after it the handle answers *Task has expired*. `pollIntervalMs` is 5 s while the agent works, 15 s while it waits on a person.
- **Idempotency:** a `runtime.submit` or a prompt sent again with a `requestId` the conversation already took adds nothing; both tasks follow the same run.
- **Elicitation modes:** read from that request's declared `elicitation`: `form`, or a bare `{}` (the 2025-06-18 shape), takes form elicitations; `url` takes URL elicitations. A client that declares only `url` gets no forms.

| GitSpace run (`RuntimeRun.state`) | Task status | Payload |
| --- | --- | --- |
| `queued`, `running`, nothing waiting in the workspace's Environment panel | `working` | `statusMessage`: queued, or the in-progress todo |
| `queued`, `running`, while the workspace's Environment panel waits on a person: a machine's setup phase `waiting-for-approval` (`runtime.snapshot` attachments); client declared URL elicitation | `input_required` | `statusMessage` names each wait (*Approve <scripts> to run <phase>*, joined by `; `); `inputRequests[setup:<phase>]`: URL elicitations to `<account origin>/?project=<id>&workspace=<id>&panel=environment`. Any response is accepted and approves nothing. A grant that cannot read the setup names no wait from it |
| the same, client without URL elicitation | `working` | the same `statusMessage` |
| `waiting` on a plain question (`kind: ask`), grant has `operator.decide`, client declared form elicitation | `input_required` | `inputRequests[<question id>]`: a form elicitation with the question's choices (`choice`) and a written `answer` |
| `waiting` on a secure-input request (`kind: secure-input`, APERTURE-DESIGN.md §10.1), client declared URL elicitation | `input_required` | `inputRequests[<question id>]`: a URL elicitation (`mode: 'url'`) whose `url` is the request's `/secure-input/<id>` page and whose message gives the purpose, the exact origin and the kind, and says the value never reaches the agent or this client. Never a form, whatever the grant |
| `waiting` on a secure-input request, client without URL elicitation | `working` | `statusMessage` names the request, says it waits in GitSpace for a person, and gives its page link |
| `waiting` on a person's MCP server's form (`kind: mcp-elicitation`, not secret-looking), grant has `operator.decide`, client declared form elicitation | `input_required` | `inputRequests[<question id>]`: the server's form unchanged (`requestedSchema`), its message prefixed with the server's connection and the workspace. `tasks/update` accept: the content, checked against the form (`-32602` with the issues otherwise), is the answer the server gets |
| `waiting` on a person's MCP server's link (`mcp-elicitation`, URL mode), grant has `operator.decide`, client declared URL elicitation | `input_required` | `inputRequests[<question id>]`: a URL elicitation with the server's own URL ("this page belongs to <connection>, not GitSpace"). accept means "I completed it" (the server gets `accept`); decline and cancel are what the server gets |
| `waiting` on an MCP server's form that looks like it asks for a secret, or any `mcp-elicitation` this client cannot take | `working` | `statusMessage` names the server's question (and its URL) and why only GitSpace shows it |
| `waiting` on a question only a person decides on its card: a plan approval (`kind: approval`, no `tool`), a tool approval (`approval` with `tool`, such as a machine attach), a lifecycle approval (`lifecycle-approval`), a take-over request (`takeover`); client declared URL elicitation | `input_required` | `statusMessage` names the wait in one line (*Approve the plan: <title>*, *Approve or reject in GitSpace: <request>*, *Approve <scripts> to run <phase>*, *Take over the browser tab: <reason>*); `inputRequests[<question id>]`: a URL elicitation to `<account origin>/?project=<id>&workspace=<id>&question=<question id>`, which jumps the main conversation's transcript to the card and lights it up (a tool approval: the approval above the composer). Never a form, whatever the grant; any response to it is accepted and decides nothing: the person decides on the card |
| `waiting` on a question only a person decides, client without URL elicitation | `working` | the same one-line `statusMessage` |
| `waiting` otherwise | `working` | `statusMessage` names the question and why it waits in GitSpace |
| `finished` | `completed` | `result`: the final reply as text, the tool's own structured result, `_meta['sh.gitspace/run']` with the run reference |
| `failed` (the turn ended without a reply) | `completed` | `result` with `isError: true` and the reason; `failed` is reserved for JSON-RPC errors, which do not occur after a task is created |
| `stopped` (a person's Stop, `tasks/cancel`) | `cancelled` | `statusMessage` says why |

A run follows the turns its questions' answers start (`question-closed:<id>` inputs, `runtime-core/src/runs.ts`). `tasks/update` answers only the question the task waits on, through `answerAsk` with `answeredBy: 'mcp-client'` (the question records *answered by an MCP client*, and its card and Needs you close as for any answer); responses to other keys, and declines and cancels of a plain question's form, are ignored. For a secure-input request, a response to its URL elicitation with `action: 'decline'` or `'cancel'` declines the request (`answerAsk` with Decline; grant with `operator.decide` only); `accept` does nothing, and content in any response is never read or forwarded: the value reaches GitSpace only through the page, and the task moves on when the person submits there. `tasks/cancel` calls `runtime.cancel` (Stop) while the run is queued, running or waiting, and does nothing once it ended, since Stop would stop whatever the conversation runs next.

**Waits.** `gitspace_wait_for` starts a task too, unless its condition already holds (the ordinary result) or it is given a `handle` (it goes on with a wait of its own). The task id names the stored wait and its deadline, signed the same way. `tasks/get` answers `working` until the wait has its answer, then `completed` with the tool's own result, whatever its `outcome`; `cancelled` once the wait is gone (cancelled, answered more than a day ago, or its project no longer the caller's). `tasks/cancel` removes the wait. `ttlMs` is the wait's time and a day; `pollIntervalMs` is 5 s, 15 s while more than ten minutes remain. Reading rarely loses nothing: GitSpace watches as the board changes.

**A wait without Tasks.** Every `still waiting` answer has a `command` beside its `handle`: `curl -fs -m 60 --retry 100000 --retry-delay 1 --retry-all-errors --retry-max-time <seconds left + 86400> 'https://<account>/wait/<ticket>'`, which a coding agent runs in the background. `GET /wait/<ticket>` (`account-worker/src/wait-link.ts`) holds up to 25 s, then answers 200 with the wait's answer as JSON (the tool's `result`), or 503 with `Retry-After: 1` while it still waits. A wait that is over for its reader is an answer too, 200 `{"outcome":"over","message":…}`, because curl asks again after every error: a 503, a connection that drops or cannot be made, or a request open for 60 s. It prints a 200's body and exits 0. curl before 7.71 (2020) has no `--retry-all-errors`; the handle works there. Any other method is 405, and nothing is cached. The ticket is sealed (`sealed-token.ts`), names nothing and only reads: it does not cancel, start or list, and neither ticket nor handle works as the other. Each read is made as the device that asked is now (`linkCaller`: its grant, its person, their account role, its scope) through the same `BoardWatches.hold` as the tool, and is checked again before the answer is sent. A ticket that never was one shows exactly what an ended one shows. Two requests at most hold for one wait; another is answered 503 at once. A regranted connection has a new device, so its earlier links are over; the handle still goes on with the wait.

**Legacy fallback.** Clients without Tasks keep today's start-and-poll path: start with `gitspace_workspace_prompt` (with an optional `requestId`, or a prompt with a `requestId`), then poll `gitspace_runtime_session` with command `{ type: 'run', requestId }`; its `run.state` is the table's left column, `run.question` the open question (answer it with `answerAsk`), `run.text` the final reply.

## Client side: what GitSpace's MCP clients declare

GitSpace's cloud client (`account-worker/src/mcp-client.ts`) declares `elicitation: { form: {}, url: {} }` and drives requests for input, and servers' MCP Tasks, through `@modelcontextprotocol/ext-tasks` 0.2.3 (`/client`, loaded on a call's path only): `createTaskSessionFromClient` (with `rawDispatch`, a coordinator that sends Tasks traffic over the client's own transport and matches its responses, and `v2RequestFraming` for 2026-07-28 servers), `createApplicationInputHandler` for elicitations, and `handoff` / `resumeTask` with a stable `createTaskSessionEndpointId` (connection id and URL) for a server's task. The client declares no sampling or roots. The machine's stdio client (`supervisor/src/mcp-stdio.ts`) declares elicitation too but declines every request, and says so in the result: requests from servers on a machine are not shown to people yet.

| A server asks during a cloud call | How it reaches GitSpace | What happens |
| --- | --- | --- |
| 2025 `elicitation/create` | request-scoped (`peer-request`) | One `mcp-elicitation` question (chat card, Needs you, the outside Tasks client that started the run). The call waits 30 s for an answer and gives it to the server. Unanswered: the server gets `cancel`, the agent's turn ends, and once the question is answered GitSpace calls the tool again and answers the identical request (message and form or link) from the stored answer, once, within 10 minutes of that call's start. |
| 2026-07-28 `input_required` on the call | request-scoped (`request-retry`) | As above: ext-tasks retries with `inputResponses` and the server's `requestState` inside the call; the `requestState` lives only in that loop (ext-tasks does not expose it), so a later continuation calls the tool again and replays the stored answer. |
| A task (`resultType: task`) the server starts for the call | task-scoped (`task-update`) | Followed for 30 s. An `input_required` task posts the question; answered within 30 s it goes back by `tasks/update`; otherwise, or when the task runs longer with nobody asked, the task is handed off (its reference stored), the agent's turn ends, and GitSpace resumes it (`resumeTask`) when the question is answered, answering the input from the stored answer, or every 30 s while it waits on nobody. |

The continued call's result is the agent's next input (event `mcp-result`), and a run (and an outside Task) follows it. A link must be https; a request GitSpace cannot show (another scheme, a form outside MCP's restricted schema) is declined. Who answers: a person in GitSpace, always; an MCP client (`answeredBy: 'mcp-client'`; every answer from an API client is recorded so) a form that does not look secret, or a link; the project agent or a stack head a form that does not look secret; a form whose field names, titles, descriptions, formats or message suggest a password, secret, token, API key, one-time code or card number only a person in GitSpace, and its values are never shown in GitSpace or to the agent (redacted from the result). Only the validated answer reaches the server.

## Verification

Verified in this checkout, without deploying:

1. All workspace package typechecks pass.
2. Protocol, MCP stream/credential, lifecycle, and focused machine authorization tests pass in isolated processes.
3. The official MCP client talks to the actual Worker and Durable Objects in Cloudflare's test runtime: full tool discovery/schema compilation, signed configuration write/read, built-in skill resource read, bounded settings events, declared error data, read-only write denial, bad bearer rejection, and revoked backing-grant rejection.
4. Existing cloud tests cover delegated lifecycle authority, preserved content review, authenticated reviewer identity, and stopped-workspace reads. Inspector storage tests cover client provenance.
5. Browser verification renders the actual Settings controls with local-only callbacks: enable with selected permissions, one-time token/configuration display, token removal after closing and remounting, confirmed rotation, and confirmed disable. Administrative switches start off, the scope shows Whole account explicitly, and dialogs scroll within the viewport. No live credential is minted.
6. The initial MCP implementation's pre-change contract comparison found the six intentional Inspector signature changes and three added page queries. The current contract also includes the four artifact-upload operations.
7. The durable setup run passes 11 MCP boundary tests and 33 account-cloud tests. Coverage includes signed browser setup, token rotation and disable, issuer revocation, forbidden delegation, stale concurrent enables without orphan grants, metadata-only status, encrypted storage, and vault reconstruction. All package typechecks and lockfile synchronization pass.
8. Standard MCP client discovery returned all 197 operation-specific descriptions and nine resource templates, with no missing entries or references to nonexistent tool names, before the six paged streams were removed from the tool catalog. Package typechecks and all 11 Worker MCP integration tests pass after the description update. No wording snapshots were added to the test suite.

## Source map and verification

- [Account router](../packages/account-worker/src/account-cloud-rpc.ts), [configuration/MCP/automations](../packages/account-worker/src/account-configuration-rpc.ts), [Inspector](../packages/account-worker/src/account-inspector-rpc.ts), [typed Inspector authority](../packages/account-worker/src/space-context.ts).
- [Machine router](../packages/account-machine/src/rpc-router.ts), [environment runtime](../packages/account-machine/src/workspace-environment.ts), [integration runtime](../packages/account-machine/src/local-mcp.ts).
- [Device capabilities and scopes](../packages/protocol/src/device-grant.ts), [signed machine dispatch](../packages/account-machine/src/signed-rpc.ts), [Inspector input schemas](../packages/protocol/src/inspector-contract.ts).
- [Original SDK design](FLEET.md#L906) and [parity roadmap](FLEET.md#L1043).

Coverage is an inventory plus targeted runtime evidence, not a claim that every operation was executed against every live provider. No tenant has been deployed or configured by this work. Add an MCP connection in Connections after deploying the compatible source release.
