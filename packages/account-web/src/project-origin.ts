import type { ProjectCopyOperation } from '@gitspace/protocol';
import { RuntimeIdentitySchema, RuntimeMachineIdSchema } from '@gitspace/protocol-runtime';
import { rememberGitHubInstall } from './GitHubAccess.js';
import { rpcClient, stepUpRpcClient } from './rpc-client.js';

/** Starts installing the account's GitHub App for a project's repository: resolves to the App's install page with the
 * repository's owner chosen, and remembers in this browser what the install is for. */
export async function startProjectGitHubInstall(projectId: string): Promise<string> {
  const result = await rpcClient.github.install.start({ projectId });
  if (result.status === 'error') throw result.error;
  rememberGitHubInstall(projectId);
  return result.value.url;
}

/** The way in for a repository the cloud could not import: `machineId` copies the base branch in
 * (`copyProjectThroughMachine`), then is attached to the project's base workspace to keep it in sync. */
export async function copyProjectInAndAttach(projectId: string, machineId: string, progress: (copy: ProjectCopyOperation) => void): Promise<void> {
  await copyProjectThroughMachine(projectId, machineId, progress);
  const base = RuntimeIdentitySchema.parse({ projectId, workspaceId: projectId });
  const attached = await rpcClient.runtime.attachment.cache.request({ ...base, machineId: RuntimeMachineIdSchema.parse(machineId) });
  if (attached.status === 'error') throw attached.error;
}

/** How often a page reads a machine's copy while it runs. */
const COPY_POLL_MS = 2_000;
/** How long a page keeps reading a copy its machine does not answer for: a machine restarting for a release update
 * continues the copy once it is back. */
const COPY_UNREACHABLE_MS = 3 * 60_000;

/**
 * The machine that reads a project's origin for `action` and the project's branches it reads there, or null when the
 * cloud reads the origin itself. A private GitHub repository the App does not cover, or an SSH origin off GitHub, is
 * read only by its bridge, the machine attached to the project's base workspace; no bridge, or an offline one, is an
 * error saying what is needed.
 */
async function originReader(projectId: string, action: string): Promise<{ machineId: string; branches: string[] } | null> {
  const access = await rpcClient.github.projectAccess({ projectId });
  if (access.status === 'error') throw access.error;
  const blocked = access.value;
  if (blocked.state === 'ready' || blocked.state === 'awaits-copy') return null;
  const { bridge } = blocked;
  const target = blocked.state === 'needs-machine' ? blocked.origin : blocked.repository;
  if (bridge === null) {
    const fix = blocked.state === 'needs-machine' ? '' : `, or install the GitHub App on ${blocked.organization}`;
    throw new Error(`GitSpace can't read ${target}: attach one of your machines to the project's base workspace to read it with the account SSH key${fix}, then try again.`);
  }
  if (!bridge.online) throw new Error(`${action} reads ${target} through ${bridge.label}, which is offline: bring ${bridge.label} online, then try again.`);
  return { machineId: bridge.machineId, branches: blocked.branches };
}

/**
 * Copies a project's base branch in through `machineId` with that machine's git identity, or fast-forwards the copy
 * there (`project.seed`): the machine runs the copy in the background, joining one it already runs for the project, and
 * this reads it (`project.seedOperation`) until it ends, handing each read to `progress`. The copy goes on with the page
 * closed, and with `then: 'updateBase'` so does the Update base the machine runs after it. `reset` carries a reset the
 * person confirmed (`project.resetBase`) from the copy's head they saw. Resolves to the copy once it moved, was reset or
 * was already current; rejects with the reason it did not.
 */
export async function copyProjectThroughMachine(projectId: string, machineId: string, progress: (copy: ProjectCopyOperation) => void = () => {}, then?: 'updateBase', reset?: { expected: string }): Promise<ProjectCopyOperation> {
  const started = await rpcClient.project.seed({ projectId, machineId, ...then ? { then } : {}, ...reset ? { reset } : {} });
  if (started.status === 'error') throw started.error;
  let copy = started.value;
  let answered = Date.now();
  while (copy.state === 'running') {
    progress(copy);
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, COPY_POLL_MS);
    await promise;
    const read = await rpcClient.project.seedOperation({ projectId, machineId, operationId: copy.operationId });
    if (read.status === 'ok') { copy = read.value; answered = Date.now(); }
    else if (Date.now() - answered > COPY_UNREACHABLE_MS) throw read.error;
  }
  progress(copy);
  if (copy.state === 'moved' || copy.state === 'current' || copy.state === 'reset') return copy;
  throw new Error(copy.error ?? `The copy ended ${copy.state}`);
}

/** Update base, one action wherever the project page offers it, its failed card's Retry included. For an origin its
 * bridge reads, that machine fast-forwards the project's copy of the base branch (`copyProjectThroughMachine`, whose
 * reads go to `progress`) and then asks the account for Update base with that copy itself, so the update finishes
 * whether or not this page stays open; the cloud moves the base workspace without reading the origin. */
export async function updateProjectBase(projectId: string, progress?: (copy: ProjectCopyOperation) => void): Promise<void> {
  const reader = await originReader(projectId, 'Update base');
  if (reader === null) {
    const updated = await rpcClient.project.updateBase({ projectId });
    if (updated.status === 'error') throw updated.error;
    return;
  }
  const copy = await copyProjectThroughMachine(projectId, reader.machineId, progress, 'updateBase');
  if (copy.updatedBase?.state !== 'done') throw new Error(copy.updatedBase?.message ?? 'The machine copied the base branch but did not ask for Update base');
}

/** Check origin. For an origin its bridge reads, that machine reads the project's branches there (`project.remote.branches`
 * with the `branches` `github.projectAccess` names) and the cloud records them without reading the origin itself; it
 * cannot tell a rewrite from new commits, so in a project that follows rewrites (`follow`) a base found behind is then
 * updated through that machine, which resets a rewrite on its own. */
export async function checkProjectOrigin(projectId: string, follow = false): Promise<void> {
  const reader = await originReader(projectId, 'Check origin');
  if (reader === null) {
    const checked = await rpcClient.project.remote.refresh({ projectId });
    if (checked.status === 'error') throw checked.error;
    return;
  }
  const branches = await rpcClient.project.remote.branches({ projectId, ...reader });
  if (branches.status === 'error') throw branches.error;
  const checked = await rpcClient.project.remote.refresh({ projectId, branches: branches.value });
  if (checked.status === 'error') throw checked.error;
  if (!follow) return;
  const listed = await rpcClient.project.list({ lifecycle: 'active' });
  if (listed.status === 'error') throw listed.error;
  if (listed.value.find((project) => project.id === projectId)?.remote?.behind) await updateProjectBase(projectId);
}

/**
 * Resets the project's copy of its base branch, which origin rewrote, to origin's head (`to: 'origin'`), or restores the
 * head the last reset replaced (`to: 'previous'`), from `expected`, the copy's head the person saw; `proof` is their
 * `project.base.reset` step-up. The cloud queues the reset, or, for an origin its bridge reads, records the confirmation
 * and that machine makes the reset in its copy (`copyProjectThroughMachine`, whose reads go to `progress`).
 */
export async function resetProjectBase(projectId: string, to: 'origin' | 'previous', expected: string, proof: string | null, progress?: (copy: ProjectCopyOperation) => void): Promise<void> {
  const reset = await (proof === null ? rpcClient : stepUpRpcClient(proof)).project.resetBase({ projectId, to, expected });
  if (reset.status === 'error') throw reset.error;
  if (reset.value.machine === null) return;
  const reader = await originReader(projectId, 'Reset');
  if (reader === null) throw new Error('GitSpace reads this origin itself now: reset it again.');
  const copy = await copyProjectThroughMachine(projectId, reader.machineId, progress, 'updateBase', { expected: reset.value.machine.expected });
  if (copy.state !== 'reset') throw new Error(copy.state === 'current' ? 'The project already holds origin\'s head.' : 'The machine moved the copy forward: origin no longer rewrites it.');
  if (copy.updatedBase?.state !== 'done') throw new Error(copy.updatedBase?.message ?? 'The machine reset the base branch but did not ask for Update base');
}
