import { accountObject } from './account-objects.js';
import { z } from 'zod';
import type { SignedControlRequest } from '@gitspace/protocol/credential-vault';
import { MachineSignInInputSchema, RuntimeIdentitySchema, RuntimeMachineIdSchema, RuntimeProcessExitedInputSchema, RuntimeSnapshotSchema } from '@gitspace/protocol-runtime';
import { RuntimeSessionInputSchema, RuntimeSessionResultSchema } from '@gitspace/protocol-runtime/session-controls';
import { RuntimeAssignmentsInputSchema, RuntimeAttachmentReadyInputSchema, RuntimeCacheAttachmentRequestInputSchema, RuntimeRetiredCheckoutsInputSchema } from '@gitspace/protocol-runtime/attachment-controls';
import { RuntimeSnapshotCommitInputSchema } from '@gitspace/protocol-runtime/workspace-controls';
import { RuntimeDispatchSecretsInputSchema, RuntimeGitHubTokenInputSchema, RuntimeHistoryMissingInputSchema, RuntimeMcpHostCallInputSchema, RuntimeMcpTestInputSchema, RuntimeOriginAccessInputSchema, RuntimeRepositoryCredentialsInputSchema, RuntimeScriptPromptInputSchema, RuntimeScriptUnlockInputSchema, RuntimeTerminalSecretsInputSchema, type RuntimeTerminalSecrets, type RuntimeHistoryMissingSchema, type RuntimeRepositoryCredentialsInput } from '@gitspace/protocol-runtime/machine-controls';
import { askScriptPrompt, endScriptPromptStep } from './script-prompts.js';
import { machineSignIn, terminalPerson } from './sign-ins.js';
import { GitHubRepositoryNameSchema, githubRepositoryOf, type GitHubAttemptToken, type GitHubRepositoryToken, type MachineOriginAccess } from '@gitspace/protocol/github';
import { projectRepositories } from '@gitspace/protocol';
import { ArtifactsCodeStore, ArtifactsNotFoundSchema, projectCode } from '@gitspace/runtime-workspace-do';
import { artifactsRepositoryOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { readInspectorContext } from './account-inspector-data.js';
import { missingHistory } from './cloud-repository.js';
import { requireWorkspaceAccess } from './runtime-access.js';
import { ensureProjectCodeRepository, ensureRuntimeCodeRepository } from './account-runtime-host.js';
import { originAccess } from './origin-access.js';
import { recordMachineDivergence, updateCloudProjectBase } from './cloud-workspace-lifecycle.js';
import { acrossRelease, onEitherRelease } from './release-worker.js';
import { deliverScriptRunSecrets, deliverShellSecrets, shellsReaching, unlockFromScript } from './secret-delivery.js';
import { workspaceHolders } from './acting-person.js';
import { holdsWorkspace, personGitIdentity, SYSTEM_TURN_ACTOR } from './turn-starters.js';
import { deviceAuthority } from './device-authority.js';
import { MachineRefusal, machineWorkRefusal, refusedThere, type AdmittedMachine } from './machine-access.js';

/** Who may write `project-<projectId>`. While it is an empty copy target its base branch has not reached (the cloud's
 * import was refused), any of the account's machines copies the base branch in (`project.seed`), someone's own computer
 * only while its owner (`owner`) holds the project's space; otherwise only a machine attached to the project's base
 * workspace seeds it, the repository created empty (no import, no initial commit) for the machine to publish the base
 * branch's history. */
async function projectRepositoryCredentials(env: Env, userId: string, machine: string, owner: string | null, input: RuntimeRepositoryCredentialsInput) {
  if (userId !== env.ACCOUNT_ID) throw new Error('Repository lease belongs to a different team');
  const base = RuntimeIdentitySchema.parse({ projectId: input.projectId, workspaceId: input.projectId });
  const access = await requireWorkspaceAccess(env, userId, base, input.scope === 'write');
  // Seeding the project repository reads the project itself; workspace leases need only the workspace.
  const project = await accountObject(env.PROJECT_AUTHORITY, `${userId}:${input.projectId}`).getProject();
  if (!project) throw new Error('Runtime project is unavailable');
  if (project.repositoryReference === null) throw new Error('Only imported projects are seeded from a machine');
  const code = new ArtifactsCodeStore(env.ARTIFACTS);
  const target = projectCode(project.id);
  const attachments = await access.authority.runtimeAttachmentRecords(base);
  const attached = attachments.some(item => item.machineId === machine && item.state !== 'detached'
    && (input.generation === undefined || item.generation === input.generation));
  if (await code.awaitsMachineSeed(target, project.baseBranch)) {
    const refusal = attached ? null : await machineWorkRefusal(env, machine, base, owner);
    if (refusal !== null) throw new MachineRefusal(refusal);
    return code.credentials(target.repository, input.scope);
  }
  if (!attached) throw new MachineRefusal('Project repository lease requires a checkout of the base workspace on this machine');
  await code.ensureMachineSeedTarget(target, project.baseBranch);
  return code.credentials(target.repository, input.scope);
}

const CommitCountSchema = z.number().int().nonnegative().nullable();
const MachineProjectBaseUpdateSchema = z.object({
  projectId: z.string().min(1),
  copied: z.object({
    baseBranch: z.string().min(1), previous: z.string().nullable(), commit: z.string(),
    reset: z.object({ kept: z.string() }).optional(),
    diverged: z.object({ added: CommitCountSchema, replaced: CommitCountSchema }).optional(),
  }),
});

/** Update base for a project only its bridge machine reads, run by that machine once its copy of the base branch moved,
 * was reset to an origin that rewrote it (`copied.reset`), or was current (`project.seed` with `then: 'updateBase'`),
 * through the same `updateCloudProjectBase` as the browser's `project.updateBase` with `copied`: the cloud checks the
 * project's copy is at `copied.commit`. A copy the machine found diverged and left (`copied.diverged`) is recorded on
 * the project (`recordMachineDivergence`) and queues nothing. Only a machine attached to the project's base workspace
 * asks, as for the project repository's write lease. Returns the queued operation's id, null when none was queued. */
export async function machineProjectBaseUpdate(env: Env, userId: string, machineId: string, payload: Record<string, unknown>): Promise<{ operationId: string | null }> {
  if (userId !== env.ACCOUNT_ID) throw new Error('Update base belongs to a different team');
  const input = MachineProjectBaseUpdateSchema.parse(payload);
  const machine = RuntimeMachineIdSchema.parse(machineId);
  const base = RuntimeIdentitySchema.parse({ projectId: input.projectId, workspaceId: input.projectId });
  const access = await requireWorkspaceAccess(env, userId, base, false);
  const attachments = await access.authority.runtimeAttachmentRecords(base);
  // The same machines the project repository's write lease admits: any not detached from the base workspace. A ready
  // checkout can't be required: a base whose copy is behind may be uncheckable until this update moves it (a branch
  // with stray gitlinks, 2026-11-28).
  if (!attachments.some(item => item.machineId === machine && item.state !== 'detached')) throw new MachineRefusal('Update base from a machine requires its attachment to the base workspace');
  if (input.copied.diverged !== undefined) {
    await recordMachineDivergence(env, userId, input.projectId, input.copied);
    return { operationId: null };
  }
  const operation = await updateCloudProjectBase(env, userId, input.projectId, input.copied);
  return { operationId: operation.id };
}

/** How this machine's checkout reaches the origin of one of its workspace's repositories (`repoId`, else the first), and
 * the tokens it uses there. Authorized like a checkout's repository lease: this machine's current attachment at its
 * generation, never a detached one; pushing (`write`) needs a ready one. The access names the workspace's first
 * holder's Git profile (`author`). Without `attemptId`, an origin no installation covers is the machine SSH key's and
 * gets no token, except on a team machine, whose key only fetches: a push to a GitHub origin there goes as the person
 * git runs for when they hold the workspace (`principalId`, or `deviceId`'s person, `gitPersonOf`), else as its first
 * holder (`holderPush`, `GitHubAppDO.holderRepositoryToken`). With `attemptId`, a command this
 * attachment runs with `github` (`runtimeAttemptPerson`) gets a token for the GitHub origin git named (`repository`),
 * else the one `repoId` names: its person's, else the App's installation token, the only one for a command no person
 * started and for one someone else started on a person's own computer (`owner`), where only its owner's token goes; on
 * a team machine, an origin no installation covers takes a holder's (`GitHubAppDO.personRepositoryToken`). */
async function checkoutOrigin(env: Env, userId: string, machine: string, owner: AdmittedMachine['owner'], operation: 'runtime.repository.originAccess' | 'runtime.repository.githubToken', payload: Record<string, unknown>): Promise<MachineOriginAccess | GitHubRepositoryToken | GitHubAttemptToken> {
  if (userId !== env.ACCOUNT_ID) throw new Error('Origin access belongs to a different team');
  const token = operation === 'runtime.repository.githubToken' ? RuntimeGitHubTokenInputSchema.parse(payload) : null;
  const input = token ?? RuntimeOriginAccessInputSchema.parse(payload);
  if (input.machineId !== machine) throw new MachineRefusal('Origin access target does not match the authenticated machine');
  const write = token?.access === 'write';
  const access = await requireWorkspaceAccess(env, userId, input, write);
  const attachment = (await access.authority.runtimeAttachmentRecords(input))
    .find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
  if (!attachment || attachment.state === 'detached') throw new MachineRefusal('Origin access requires a current assigned checkout');
  if (write && attachment.state !== 'ready') throw new MachineRefusal('This attachment cannot push to its origin');
  const project = await accountObject(env.PROJECT_AUTHORITY, `${userId}:${input.projectId}`).getProject();
  if (!project) throw new Error('Runtime project is unavailable');
  const list = workspaceRepositories(access.workspace);
  const repoId = input.repoId ?? list[0]?.repoId;
  if (!list.some(repo => repo.repoId === repoId)) throw new MachineRefusal(`Repository ${repoId} is not in the workspace`);
  const urls = projectRepositories(project);
  const reference = urls.find(entry => entry.id === repoId)?.url ?? null;
  // A team machine's SSH key only fetches (TEAMS-DESIGN §11): its pushes to an origin no installation covers go as a
  // holder of the workspace.
  const team = owner === null;
  const holders = token === null || team ? await workspaceHolders(env, input.workspaceId) : [];
  const attemptId = token?.attemptId;
  if (token && attemptId !== undefined) {
    const starter = await acrossRelease(() => access.authority.runtimeAttemptPerson({ ...input, attemptId })).catch(refusedThere);
    const principalId = owner === null || owner.principalId === starter ? starter : null;
    const origins = list.flatMap(repo => {
      const url = urls.find(entry => entry.id === repo.repoId)?.url;
      const named = url === undefined || url === null ? null : githubRepositoryOf(url);
      return named === null ? [] : [named];
    });
    const asked = token.repository === undefined ? null : GitHubRepositoryNameSchema.parse(token.repository).toLowerCase();
    const repository = asked === null ? (reference === null ? null : githubRepositoryOf(reference)) : origins.find(origin => origin.toLowerCase() === asked) ?? null;
    if (repository === null) throw new MachineRefusal(asked === null ? 'This workspace repository\'s origin is not on GitHub' : `${token.repository} is not the origin of a repository in this workspace`);
    return acrossRelease(() => accountObject(env.GITHUB_APP, env.ACCOUNT_ID).personRepositoryToken(principalId, repository, token.access, team ? holders : null, input.projectId));
  }
  const origin = reference === null ? null : await originAccess(env, reference, input.projectId);
  if (!token) {
    const holder = holders[0];
    const author = holder === undefined ? null : await personGitIdentity(env, holder, true);
    if (origin?.kind === 'github-app') return { kind: 'github-app', repository: origin.repository, author };
    return { kind: 'ssh', author, ...team ? { holderPush: { repository: reference === null ? null : githubRepositoryOf(reference) } } : {} };
  }
  if (origin?.kind !== 'github-app') {
    const repository = reference === null ? null : githubRepositoryOf(reference);
    if (repository === null) throw new Error('This project\'s origin is not on GitHub, so no GitHub App token reaches it');
    if (team) {
      const acting = await gitPersonOf(env, token);
      return acrossRelease(() => accountObject(env.GITHUB_APP, env.ACCOUNT_ID).holderRepositoryToken(acting, holders, repository, input.projectId));
    }
    throw new Error(`A GitHub App token for ${repository} needs the GitSpace App on ${repository.slice(0, repository.indexOf('/'))}: install it from the project's page.`);
  }
  return accountObject(env.GITHUB_APP, env.ACCOUNT_ID).repositoryToken(origin.repository, token.access, input.projectId);
}

/** The person git runs for, as the machine names them: who asked for the lifecycle or script run (`principalId`), or
 * the person of the browser or client that opened the terminal (`deviceId`), when that device is enrolled and valid.
 * Undefined when neither names one, so the push goes as the workspace's first holder. */
async function gitPersonOf(env: Env, named: { principalId?: string; deviceId?: string }): Promise<string | undefined> {
  if (named.principalId !== undefined) return named.principalId;
  if (named.deviceId === undefined) return undefined;
  const view = await deviceAuthority(env).current();
  return view?.device(named.deviceId, Date.now()) ? view.devicePrincipal(named.deviceId)?.principalId : undefined;
}

/** A runtime request this slow points at a cold or stuck workspace object; faster ones are not logged. */
const SLOW_RUNTIME_REQUEST_MS = 30_000;

/** Runs one machine-control or browser runtime request, logging it only when it took SLOW_RUNTIME_REQUEST_MS or more.
 * `failed` tells a request that answered with an error value (the browser procedures' results) from a success. */
export async function observeRuntimeRequest<T>(caller: 'machine' | 'browser', operation: string, workspaceId: string | null, run: () => Promise<T>, failed?: (value: T) => boolean): Promise<T> {
  // Diagnostic for idle wakes (2026-10-22): remove once diagnosed. Idle workspaces receive requests nothing else attributes.
  if (Math.random() < 0.05) console.log(JSON.stringify({ event: 'runtime_request_sample', operation, workspaceId, caller }));
  const startedAt = Date.now();
  let outcome: 'ok' | 'error' = 'error';
  try {
    const value = await run();
    if (!failed?.(value)) outcome = 'ok';
    return value;
  } finally {
    const durationMs = Date.now() - startedAt;
    if (durationMs >= SLOW_RUNTIME_REQUEST_MS) console.warn(JSON.stringify({ event: 'slow_runtime_request', operation, workspaceId, durationMs, outcome }));
  }
}

/** Called after `admitMachine` admitted the signed envelope as `admitted`'s. */
export function runtimeMachineControl(env: Env, request: SignedControlRequest, admitted: AdmittedMachine): Promise<unknown> {
  const { workspaceId, repository } = request.payload;
  // Machine git remotes name only the repository.
  const workspace = typeof workspaceId === 'string' ? workspaceId
    : typeof repository === 'string' && repository.startsWith('workspace-') ? repository.slice('workspace-'.length) : null;
  return observeRuntimeRequest('machine', request.operation, workspace, () => dispatchMachineControl(env, request, admitted));
}

async function dispatchMachineControl(env: Env, request: SignedControlRequest, { owner, label }: AdmittedMachine): Promise<unknown> {
  const { operation, payload, userId, machineId } = request;
  const machine = RuntimeMachineIdSchema.parse(machineId);
  if ('machineId' in payload && payload.machineId !== machineId) throw new MachineRefusal('Machine control identity mismatch');
  if (operation === 'runtime.assignments') {
    const input = RuntimeAssignmentsInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('Assignment target does not match the authenticated machine');
    if (input.workspace) {
      const access = await requireWorkspaceAccess(env, userId, input.workspace, false);
      return access.authority.runtimeAssignments({ ...input.workspace, ...input });
    }
    // The fleet catalog holds every workspace's assignments of the machine; no workspace object is read.
    return accountObject(env.FLEET_CATALOG, userId).machineAssignments(machine);
  }
  if (operation === 'runtime.checkouts.retired') {
    const input = RuntimeRetiredCheckoutsInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('Checkout owner does not match the authenticated machine');
    const byProject = new Map<string, string[]>();
    for (const { projectId, workspaceId } of input.checkouts) byProject.set(projectId, [...byProject.get(projectId) ?? [], workspaceId]);
    const retired = (await Promise.all([...byProject].map(async ([projectId, workspaceIds]) => (await accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`).retiredWorkspaces(workspaceIds)).map(workspaceId => ({ projectId, workspaceId }))))).flat();
    // A person's own computer reads what its owner may; a team machine only what cleaning these up takes.
    if (owner === null) await onEitherRelease<void>(() => accountObject(env.FLEET_CATALOG, userId).beginMachineCleanups(machine, retired), () => {});
    return { retired: retired.map(({ workspaceId }) => workspaceId) };
  }
  if (operation === 'runtime.repository.credentials') {
    const input = RuntimeRepositoryCredentialsInputSchema.parse(payload);
    if (input.repository?.startsWith('project-')) return projectRepositoryCredentials(env, userId, machine, owner?.principalId ?? null, input);
    // Only `workspace-<id>` names its workspace (the schema refuses any other name without `workspaceId`); an extra
    // repository's `repo-` name is never parsed, only matched against the names of the named workspace's repositories.
    const workspaceId = input.workspaceId ?? (input.repository?.startsWith('workspace-') ? input.repository.slice('workspace-'.length) : undefined);
    const identity = RuntimeIdentitySchema.parse({ projectId: input.projectId, workspaceId });
    const access = await requireWorkspaceAccess(env, userId, identity, input.scope === 'write');
    const list = workspaceRepositories(access.workspace);
    const repo = input.repository === undefined ? list[0] : list.find(entry => artifactsRepositoryOf(list, identity.workspaceId, entry.repoId) === input.repository);
    if (!repo) throw new MachineRefusal('Repository does not belong to the requested workspace');
    const repository = artifactsRepositoryOf(list, identity.workspaceId, repo.repoId);
    if (input.attachmentId !== undefined) {
      const attachments = await access.authority.runtimeAttachmentRecords(identity);
      const attachment = attachments.find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
      if (!attachment || attachment.state === 'detached') throw new MachineRefusal('Repository lease requires a current assigned checkout');
      if (input.scope === 'write' && attachment.state !== 'ready') throw new MachineRefusal('This attachment cannot publish repository changes');
    } else {
      // Machine git remotes bind only the repository: any machine with a live checkout qualifies, and checkouts
      // publish their baseline before ready.
      const attachments = await access.authority.runtimeAttachmentRecords(identity);
      if (!attachments.some(item => item.machineId === machine && item.state !== 'detached'
        && (input.generation === undefined || item.generation === input.generation))) throw new MachineRefusal('Repository lease requires current checkout ownership');
    }
    // Each repository exists after its first lease: only a missing one is created. The first is forked from the project
    // (which may import the origin and asks the GitHub App whether it covers it); a base workspace's other repository
    // is the project-level copy of it, imported from its origin; any other is created empty, and the machine's first
    // publication fills it. Machines lease them on every sync.
    const code = new ArtifactsCodeStore(env.ARTIFACTS);
    return code.credentials(repository, input.scope).catch(async (error: unknown) => {
      if (!ArtifactsNotFoundSchema.safeParse(error).success) throw error;
      const project = access.workspace.kind === 'base' ? await accountObject(env.PROJECT_AUTHORITY, `${userId}:${identity.projectId}`).getProject() : null;
      if (repo === list[0]) await ensureRuntimeCodeRepository(env, userId, identity);
      else if (project) await ensureProjectCodeRepository(env, code, project, repo.repoId);
      else await code.ensureEmptyRepository(repository, `GitSpace workspace ${identity.workspaceId} repository ${repo.repoId}`);
      return code.credentials(repository, input.scope);
    });
  }
  if (operation === 'runtime.history.missing') {
    const { repoId, head, ...identity } = RuntimeHistoryMissingInputSchema.parse(payload);
    const access = await requireWorkspaceAccess(env, userId, identity, false);
    if (!(await access.authority.runtimeAttachmentRecords(identity)).some(item => item.machineId === machine && item.state !== 'detached')) throw new MachineRefusal('Only a computer with a current checkout asks for its missing history');
    return { missing: (await missingHistory(env, await readInspectorContext(env, userId, identity.workspaceId, identity.projectId), repoId, head)).slice(0, 1_000) } satisfies z.infer<typeof RuntimeHistoryMissingSchema>;
  }
  if (operation === 'runtime.repository.originAccess' || operation === 'runtime.repository.githubToken') return checkoutOrigin(env, userId, machine, owner, operation, payload);
  if (operation === 'runtime.dispatch.secrets') {
    // A command's cleared shells (TEAMS-DESIGN §12): only for a dispatch this workspace sent this machine's current
    // checkout with `shells`, as the person it was sent for, each shell open now and its secret allowed by its rule.
    const input = RuntimeDispatchSecretsInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('These unlocked secrets are for another machine');
    const access = await requireWorkspaceAccess(env, userId, input, false);
    const attachment = (await access.authority.runtimeAttachmentRecords(input))
      .find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
    if (!attachment || attachment.state === 'detached') throw new MachineRefusal('Unlocked secrets reach only a current assigned checkout');
    const sent = await acrossRelease(() => access.authority.runtimeAttemptShells(input)).catch(refusedThere);
    return deliverShellSecrets(env, userId, { principalId: sent.principalId, machineId: machine, machineOwner: owner?.principalId ?? null, projectId: input.projectId, workspaceId: input.workspaceId, ids: sent.shells, attemptId: input.attemptId }).catch(refusedThere);
  }
  if (operation === 'runtime.script.secrets') {
    // An approved script run's secrets (TEAMS-DESIGN §14): only for a `script` dispatch this workspace sent this
    // machine's current checkout, while its version is approved and visible to its person, each secret allowed by its
    // rule for that person in this project.
    const input = RuntimeDispatchSecretsInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('Script run target does not match the authenticated machine');
    const access = await requireWorkspaceAccess(env, userId, input, false);
    const attachment = (await access.authority.runtimeAttachmentRecords(input))
      .find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
    if (!attachment || attachment.state === 'detached') throw new MachineRefusal('Approved script runs reach only a current assigned checkout');
    const sent = await acrossRelease(() => access.authority.runtimeAttemptScript(input)).catch(refusedThere);
    return deliverScriptRunSecrets(env, userId, { runId: sent.runId, principalId: sent.principalId, machineId: machine, machineOwner: owner?.principalId ?? null, projectId: input.projectId, workspaceId: input.workspaceId, attemptId: input.attemptId }).catch(refusedThere);
  }
  if (operation === 'runtime.script.unlock') {
    // A login an approved script run unlocks (TEAMS-DESIGN §12): only from a `script` dispatch this workspace sent this
    // machine's current checkout, for the person it was sent as (`unlockFromScript`).
    const input = RuntimeScriptUnlockInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('Script unlock target does not match the authenticated machine');
    const access = await requireWorkspaceAccess(env, userId, input, false);
    const attachment = (await access.authority.runtimeAttachmentRecords(input))
      .find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
    if (!attachment || attachment.state === 'detached') throw new MachineRefusal('Approved script runs reach only a current assigned checkout');
    const { name, values, expiresAt, ...lease } = input;
    const sent = await acrossRelease(() => access.authority.runtimeAttemptScript(lease)).catch(refusedThere);
    return unlockFromScript(env, userId, { runId: sent.runId, principalId: sent.principalId, machineId: machine, machineOwner: owner?.principalId ?? null, projectId: input.projectId, workspaceId: input.workspaceId, attemptId: input.attemptId, name, values, expiresAt }).catch(refusedThere);
  }
  if (operation === 'runtime.terminal.secrets') {
    // What the person who opens a terminal on this machine's current checkout has unlocked, as their commands get it, while
    // they hold the workspace.
    const input = RuntimeTerminalSecretsInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('These unlocked secrets are for another machine');
    const access = await requireWorkspaceAccess(env, userId, input, false);
    const attachment = (await access.authority.runtimeAttachmentRecords(input))
      .find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
    if (!attachment || attachment.state === 'detached') throw new MachineRefusal('Unlocked secrets reach only a current assigned checkout');
    const at = { projectId: input.projectId, workspaceId: input.workspaceId }, principalId = await terminalPerson(env, { owner }, input.deviceId);
    if (principalId === null || !await holdsWorkspace(env, at, principalId)) return { holds: false, values: {} } satisfies RuntimeTerminalSecrets;
    const ids = (await shellsReaching(env, { principalId, ...at, machineId: machine })).flatMap(({ id, refused }) => refused === null ? [id] : []);
    const values = ids.length === 0 ? {} : await deliverShellSecrets(env, userId, { principalId, machineId: machine, machineOwner: owner?.principalId ?? null, ...at, ids, attemptId: 'terminal' }).catch(refusedThere);
    return { holds: true, values } satisfies RuntimeTerminalSecrets;
  }
  if (operation === 'runtime.script.prompt') {
    // An approved script run's prompt (ENVIRONMENT-DESIGN §5): only from a `script` dispatch this workspace sent this
    // machine's current checkout; the run's version must declare the prompt (`askScriptPrompt`).
    const input = RuntimeScriptPromptInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('Script prompt target does not match the authenticated machine');
    const access = await requireWorkspaceAccess(env, userId, input, false);
    const attachment = (await access.authority.runtimeAttachmentRecords(input))
      .find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
    if (!attachment || attachment.state === 'detached') throw new MachineRefusal('Approved script runs reach only a current assigned checkout');
    const lease = { projectId: input.projectId, workspaceId: input.workspaceId, machineId: input.machineId, attachmentId: input.attachmentId, generation: input.generation, attemptId: input.attemptId };
    const sent = await acrossRelease(() => access.authority.runtimeAttemptScript(lease)).catch(refusedThere);
    if (input.event === 'ask') await askScriptPrompt(env, { ...lease, runId: sent.runId, step: input.step, name: input.name, link: input.link, token: input.token });
    else await endScriptPromptStep(env, { runId: sent.runId, step: input.step, event: input.event });
    return null;
  }
  if (operation === 'runtime.signIn') {
    // A program in a workspace wants its person to sign in on a page (`machineSignIn`): only from this machine's
    // current checkout.
    const input = MachineSignInInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('Sign-in target does not match the authenticated machine');
    const access = await requireWorkspaceAccess(env, userId, input, false);
    const attachment = (await access.authority.runtimeAttachmentRecords(input))
      .find(item => item.attachmentId === input.attachmentId && item.machineId === machine && item.generation === input.generation);
    if (!attachment || attachment.state === 'detached') throw new MachineRefusal('A sign-in needs a current assigned checkout');
    return machineSignIn(env, { label, owner }, input);
  }
  if (operation === 'runtime.mcp.call') {
    // A call to an MCP server this machine hosts (TEAMS-DESIGN §13): only the machine the workspace sent it to claims
    // it, once; the machine needs no checkout of the workspace.
    const input = RuntimeMcpHostCallInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('MCP call target does not match the authenticated machine');
    const access = await requireWorkspaceAccess(env, userId, input, false);
    try { return await access.authority.runtimeMcpHostCall(input); } catch (error) { return refusedThere(error); }
  }
  if (operation === 'runtime.mcp.test') {
    // A test of a server not yet saved (`mcp.connections.test`): only the machine it was queued for claims it, once.
    const input = RuntimeMcpTestInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('MCP test target does not match the authenticated machine');
    const call = await acrossRelease(() => accountObject(env.USER_MCP_CONNECTIONS, userId).claimTest(input.callId, machine));
    if (!call) throw new MachineRefusal('This MCP test is not this machine’s, or is over');
    return call;
  }
  const identity = RuntimeIdentitySchema.parse(payload);
  const access = await requireWorkspaceAccess(env, userId, identity, operation !== 'runtime.snapshot');
  // Someone's own computer asks as its owner, a team machine as no person.
  const by = { principalId: owner?.principalId ?? SYSTEM_TURN_ACTOR.principalId, via: label, deviceId: null };
  if (operation === 'runtime.attachment.cache.request') {
    const input = RuntimeCacheAttachmentRequestInputSchema.parse(payload);
    if (input.machineId !== machine) throw new MachineRefusal('Cache request target mismatch');
    return access.authority.runtimeCacheAttachmentRequest(input, by).catch(refusedThere);
  }
  const attachments = await access.authority.runtimeAttachmentRecords(identity);
  if (!attachments.some(item => item.machineId === machine && item.state !== 'detached')) throw new MachineRefusal('Machine has no active assignment in this workspace');
  if (operation !== 'runtime.snapshot') {
    // The attachment store checks the same again as it writes; its words, so that a machine reads one text.
    const named = z.object({ attachmentId: z.string(), generation: z.number() }).safeParse(payload).data;
    const checkout = attachments.find(item => item.attachmentId === named?.attachmentId && item.machineId === machine && item.generation === named?.generation);
    if (named && !checkout) throw new MachineRefusal(operation === 'runtime.snapshot.commit' ? 'Checkpoint source is not this machine cache' : `Machine ${machine} is not attached to this workspace with attachment ${named.attachmentId}; reattach the machine`);
    if (checkout?.state === 'detached' && operation !== 'runtime.detach') throw new MachineRefusal(`Machine ${machine} was detached from this workspace; reattach it`);
  }
  if (operation === 'runtime.browser.authority') {
    const input = RuntimeIdentitySchema.extend({ machineId: z.string(), attachmentId: z.string(), generation: z.number().int().nonnegative() }).parse(payload);
    return access.authority.runtimeBrowserAuthority(input);
  }
  switch (operation) {
    case 'runtime.snapshot': return RuntimeSnapshotSchema.parse(await (await access.authority.runtimeSnapshot(identity)).json());
    case 'runtime.submit':
    case 'runtime.cancel':
    case 'runtime.answer':
    case 'runtime.session': {
      if (operation === 'runtime.submit') return access.authority.runtimeSubmit(payload);
      if (operation === 'runtime.cancel') return access.authority.runtimeCancel(payload);
      // A machine acts for no principal: it answers as itself, in a turn that runs as nobody, and approves nothing (no
      // lifecycle control).
      if (operation === 'runtime.answer') return access.authority.runtimeAnswer(payload, { deviceId: machineId, principalId: machineId, via: null, kind: 'machine', canApprove: false, lifecycleControl: false, automationsRefusal: 'A machine switches no automation on' });
      const input = RuntimeSessionInputSchema.parse(payload);
      if (['setWorkspacePhase', 'saveAgentDefinition'].includes(input.command.type)) throw new Error('Administrative session changes require the direct device-signed cloud API');
      // Loaded here, not at startup: the account worker's startup is near Cloudflare's limit.
      const command = input.command.type === 'prompt' && input.command.attachments ? await (await import('./prompt-attachments.js')).resolvePromptAttachments(env, userId, input, input.command) : input.command;
      return RuntimeSessionResultSchema.parse(await (await access.authority.runtimeSession({ ...input, command }, { canApprove: false })).json());
    }
    case 'runtime.process.exited': return access.authority.runtimeProcessExited(RuntimeProcessExitedInputSchema.parse(payload));
    case 'runtime.attachment.ready': {
      const input = RuntimeAttachmentReadyInputSchema.parse(payload);
      return access.authority.runtimeAttachmentReady(input);
    }
    case 'runtime.snapshot.commit': {
      const input = RuntimeSnapshotCommitInputSchema.parse(payload);
      return access.authority.runtimeSnapshotCommit(input);
    }
    case 'runtime.heartbeat': return access.authority.runtimeHeartbeat({ ...payload, machineId: machine });
    case 'runtime.detach': return access.authority.runtimeDetach({ ...payload, machineId: machine }, by);
    default: throw new Error(`Unsupported machine runtime operation: ${z.string().parse(operation)}`);
  }
}
