import { RuntimeAssignmentSchema, RuntimeAttachmentReadyInputSchema, RuntimeAssignmentsInputSchema, RuntimeAttachmentSchema, RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime';
import type { RuntimeAttachment, RuntimeGitCheckpoint, RuntimeRepositoryCheckout, RuntimeSnapshotCommitInput } from '@gitspace/protocol-runtime';
import { artifactsRepositoryOf, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import type { MachineReport } from './tenant-releases.js';
import type { AttachmentStore, ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { z } from 'zod';

export const CheckoutSourceFactsSchema = z.object({ commit: z.string(), remote: z.string(), requiresFiltersOrSubmodules: z.boolean() });
export type CheckoutSourceFacts = z.infer<typeof CheckoutSourceFactsSchema>;

/** What the fleet catalog holds of one workspace for one machine, written by the workspace: what
 * `RuntimeAttachmentController.assignments` answers there, with each execution grant still sealed. */
export const MachineWorkspaceAssignmentsSchema = z.object({
  attachments: z.array(z.object({ attachment: RuntimeAttachmentSchema, sealedSecret: z.string() })),
  source: RuntimeAssignmentSchema.shape.source,
  checkpoint: RuntimeGitCheckpointSchema.nullable(),
});
export type MachineWorkspaceAssignments = z.infer<typeof MachineWorkspaceAssignmentsSchema>;

export const executorCapabilities = ['read', 'write', 'edit', 'apply_patch', 'bash', 'grep', 'find', 'ast_grep', 'ast_edit', 'ast_resolve', 'proc', 'service', 'browser', 'sync_machine', 'import_ref', 'publish_commit', 'drive_transfer'];

/** Operating system names a `needs` may use for a platform's OS; macOS reports itself as `darwin`. */
const OS_CAPABILITIES: Record<string, readonly string[]> = { darwin: ['darwin', 'macos'], linux: ['linux'] };

/** What a machine offers to `needs`: every executor's tools, then its platform as it reported it (`darwin-arm64`), its
 * operating system (`darwin`, `macos`) and its architecture (`arm64`), then the features it reported (`repositories`). */
export function machineCapabilities(report: MachineReport | undefined): string[] {
  if (!report?.platform) return [...executorCapabilities, ...report?.features ?? []];
  const [os = '', arch = ''] = report.platform.split('-');
  return [...executorCapabilities, report.platform, ...(OS_CAPABILITIES[os] ?? [os]), arch, ...report.features];
}

/** What a machine must offer to check out a workspace of these repositories: `repositories` unless the workspace is one
 * repository at `.`, the layout every machine checks out. */
export function layoutNeeds(list: readonly WorkspaceRepository[]): string[] {
  return list.length === 1 && list[0]?.path === '.' ? [] : ['repositories'];
}

export type RuntimeAttachmentControllerOptions = {
  attachments: AttachmentStore;
  code: ArtifactsCodeStore;
  snapshot(): Promise<RuntimeSnapshotCommitInput['checkpoint'] | null>;
  /** A repository's canonical origin URL (`projectRepositories` of the project); never supplied by the request or the
   * execution grant. */
  origin(projectId: string, repoId: string): Promise<string | null>;
  /** Enrollment/trust checks are required even when the target is offline. */
  authorizeMachine(machineId: RuntimeAttachment['machineId']): Promise<void>;
  /** What the machine offers to `needs`: its tools and platform (`machineCapabilities`). */
  capabilities(machineId: RuntimeAttachment['machineId']): Promise<string[]>;
  /** What the last assignment read learned about a repository's commit's checkout: computed once per commit, not per read. */
  sourceFacts: { read(repo: WorkspaceRepository): Promise<CheckoutSourceFacts | null>; write(repo: WorkspaceRepository, facts: CheckoutSourceFacts): Promise<void> };
  /** The workspace's repositories (`workspaceRepositories` of its metadata). */
  repositories(): WorkspaceRepository[];
  /** Each repository's checkpoint in the workspace state, by repository id. */
  checkpoints(): Record<string, RuntimeGitCheckpoint>;
};
export type CheckoutSourceServices = Pick<RuntimeAttachmentControllerOptions, 'code' | 'origin' | 'sourceFacts' | 'repositories' | 'checkpoints'>;

async function requiresFiltersOrSubmodules(code: ArtifactsCodeStore, repository: string, commit: string) {
  const metadata = await code.readCommit(repository, commit);
  if (!metadata) throw new Error('Selected snapshot commit is unavailable');
  const trees = [metadata.treeHash];
  while (trees.length) {
    const next = trees.pop();
    if (!next) break;
    const tree = await code.readTree(repository, next);
    if (!tree) throw new Error('Selected snapshot tree is unavailable');
    for (const entry of tree) {
      if (entry.type === 'gitlink' || entry.name === '.gitattributes' || entry.name === '.gitmodules') return true;
      if (entry.type === 'tree') trees.push(entry.hash);
    }
  }
  return false;
}

/** Where a machine checks out one repository of the workspace at `checkpoint`: its Artifacts repository. */
async function repositoryCheckout(services: CheckoutSourceServices, identity: Pick<RuntimeAttachment, 'projectId' | 'workspaceId'>, list: readonly WorkspaceRepository[], repo: WorkspaceRepository, checkpoint: RuntimeGitCheckpoint): Promise<RuntimeRepositoryCheckout> {
  const repository = artifactsRepositoryOf(list, identity.workspaceId, repo.repoId);
  let facts = await services.sourceFacts.read(repo);
  if (facts?.commit !== checkpoint.worktreeCommit) {
    const [info, filtered] = await Promise.all([services.code.info(repository), requiresFiltersOrSubmodules(services.code, repository, checkpoint.worktreeCommit)]);
    facts = { commit: checkpoint.worktreeCommit, remote: info.remote, requiresFiltersOrSubmodules: filtered };
    await services.sourceFacts.write(repo, facts);
  }
  return { repoId: repo.repoId, ref: checkpoint.checkpointRef, commit: checkpoint.worktreeCommit, requiresFiltersOrSubmodules: facts.requiresFiltersOrSubmodules, remote: facts.remote, origin: await services.origin(identity.projectId, repo.repoId), checkpoint };
}

/** Where a machine's checkout of the workspace comes from: the first repository's checkout at `checkpoint` (the fields
 * every machine reads), and, for a workspace whose layout needs `repositories`, each repository's at its checkpoint in
 * the workspace state (`checkouts`). A repository with no checkpoint yet (created empty, filled by a machine's first
 * publication) has no entry: a machine acquires it only once it has one. */
export async function checkoutSource(services: CheckoutSourceServices, identity: Pick<RuntimeAttachment, 'projectId' | 'workspaceId'>, checkpoint: RuntimeSnapshotCommitInput['checkpoint']) {
  const list = services.repositories();
  const [first, ...others] = list;
  if (!first) throw new Error(`Workspace ${identity.workspaceId} has no repositories`);
  const { repoId: _first, ...source } = await repositoryCheckout(services, identity, list, first, checkpoint);
  if (!layoutNeeds(list).length) return { ...source, repositories: list };
  const states = services.checkpoints();
  const checkouts = await Promise.all(others.flatMap(repo => {
    const state = states[repo.repoId];
    return state ? [repositoryCheckout(services, identity, list, repo, state)] : [];
  }));
  return { ...source, repositories: list, checkouts: [{ repoId: first.repoId, ...source }, ...checkouts] };
}

/** Invoked behind canonical project/workspace and enrolled-machine authorization. */
export class RuntimeAttachmentController {
  constructor(private readonly options: RuntimeAttachmentControllerOptions) {}

  async assignments(raw: unknown) {
    const input = RuntimeAssignmentsInputSchema.parse(raw);
    await this.options.authorizeMachine(input.machineId);
    const capabilities = await this.options.capabilities(input.machineId);
    // A machine that cannot check out this workspace's layout is assigned nothing here.
    if (!layoutNeeds(this.options.repositories()).every(need => capabilities.includes(need))) return { assignments: [] };
    const assigned = await this.options.attachments.assignments(input.machineId, capabilities);
    const assignments = await Promise.all(assigned.map(async ({ grant }) => {
      const checkpoint = await this.options.snapshot();
      return { grant, source: checkpoint ? await checkoutSource(this.options, grant.attachment, checkpoint) : null, checkpoint };
    }));
    return { assignments };
  }

  async ready(raw: unknown) {
    const input = RuntimeAttachmentReadyInputSchema.parse(raw);
    await this.options.authorizeMachine(input.machineId);
    return this.options.attachments.ready(input);
  }
}
