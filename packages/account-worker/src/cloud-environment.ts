import type { z } from 'zod';
import { artifactsWorkspaceRepository, type ArtifactsCodeStore, type ArtifactsRepositoryReader } from '@gitspace/runtime-workspace-do';
import type { RuntimeGitCheckpoint, RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { EnvironmentError, applyMachineProfiles, deriveLifecycleExecutions, loadEnvironmentBundle, parseEnvironmentBundleJson, type LifecyclePhase, type LifecycleState, type ProjectMachineProfile, type ServiceIngressGroup } from '@gitspace/protocol-environment';
import type { SpaceAuthorityDO } from './space-authority.js';

const LIFECYCLE_ROOT = '.gitspace/lifecycle';

/** Paths under one Git tree. */
export interface TreeFiles {
  /** A file's text, or null when the path is absent or not a file. */
  text(path: string): Promise<string | null>;
  /** Entry names directly inside a directory; an absent one lists nothing. */
  list(path: string): Promise<string[]>;
}

/** Paths under `root`, read one tree per path segment with every tree read once; never the whole tree. */
export function treeFiles(reader: Pick<ArtifactsRepositoryReader, 'readTree' | 'readBlob'>, root: string): TreeFiles {
  const trees = new Map<string, Promise<ArtifactsTreeEntry[] | null>>();
  const readTree = (oid: string) => {
    let entries = trees.get(oid);
    if (!entries) { entries = reader.readTree(oid); trees.set(oid, entries); }
    return entries;
  };
  const entryAt = async (path: string) => {
    let tree = root;
    const segments = path.split('/');
    for (const [index, segment] of segments.entries()) {
      const entry = (await readTree(tree))?.find(item => item.name === segment);
      if (!entry || index === segments.length - 1) return entry ?? null;
      if (entry.type !== 'tree') return null;
      tree = entry.hash;
    }
    return null;
  };
  return {
    text: async (path) => {
      const entry = await entryAt(path);
      if (!entry || entry.type === 'tree' || entry.type === 'gitlink') return null;
      const blob = await reader.readBlob(entry.hash);
      if (!blob) throw new Error(`${path} is missing from the cloud repository`);
      return blob.text();
    },
    list: async (path) => {
      const directory = await entryAt(path);
      return directory?.type === 'tree' ? ((await readTree(directory.hash)) ?? []).map(entry => entry.name) : [];
    },
  };
}

/** `.gitspace/lifecycle/<phase>` as `deriveLifecycleExecutions` reads it. Like a directory listing: nested directories
 * surface by name and fail script-name validation. */
export function lifecycleScripts(files: TreeFiles) {
  return {
    list: (phase: LifecyclePhase) => files.list(`${LIFECYCLE_ROOT}/${phase}`),
    read: async (phase: LifecyclePhase, fileName: string) => {
      const command = `${LIFECYCLE_ROOT}/${phase}/${fileName}`;
      const content = await files.text(command);
      if (content === null) throw new EnvironmentError('InvalidConfiguration', `Lifecycle script ${command} is not a file`);
      return { command, content };
    },
  };
}

/**
 * A cloud workspace's environment is its checkpoint worktree: the files the Files tab shows and every cache
 * materializes, committed or not. Each read re-derives bundle and executions from the current checkpoint, so an
 * approval binds the exact content hash a cache recomputes from its own checkout before it claims a run. `profiles` and
 * `signedCallers`: the machine profiles and Signed callers of the project's current revision, whose checks and setup
 * replace the repository's and whose routes replace `.gitspace/services.json`'s (null: it has no revision).
 */
export async function refreshCloudEnvironment(input: {
  code: ArtifactsCodeStore;
  environment: Pick<SpaceAuthorityDO, 'refreshBrowserOrigins' | 'mutateLifecycleState'>;
  identity: z.infer<typeof RuntimeIdentitySchema>;
  checkpoint: RuntimeGitCheckpoint;
  profiles: readonly ProjectMachineProfile[] | null;
  signedCallers: readonly ServiceIngressGroup[] | null;
}): Promise<LifecycleState> {
  const { code, environment, identity, checkpoint, profiles, signedCallers } = input;
  const { state } = await environment.refreshBrowserOrigins(identity);
  // Only the `.gitspace` paths are read, at the root of the workspace's checkpoint, the first repository's.
  const reader = code.reader(artifactsWorkspaceRepository(identity.workspaceId));
  const files = treeFiles(reader, checkpoint.worktreeTree);
  const derive = async () => {
    const source = await files.text('.gitspace/bundle.json');
    const bundle = source === null ? loadEnvironmentBundle({ version: 1, defaultProfile: 'base', profiles: { base: {} } }) : parseEnvironmentBundleJson(source);
    const executions = await applyMachineProfiles(await deriveLifecycleExecutions({
      bundle, selectedProfile: state.selectedProfile ?? bundle.defaultProfile,
      ...lifecycleScripts(files),
      services: () => files.text('.gitspace/services.json'), signedCallers,
    }), profiles);
    return { source, bundle, executions };
  };
  const { source, bundle, executions } = await derive().finally(() => reader.close());
  const bundleJson = JSON.stringify(bundle);
  if (source === null && executions.length === 0 && state.bundleJson === null && state.executions.length === 0) return state;
  if (bundleJson === state.bundleJson && JSON.stringify(executions) === JSON.stringify(state.executions)) return state;
  const result = await environment.mutateLifecycleState(identity, { op: 'configure', bundleJson, executions }, {
    machineId: `cloud:${identity.workspaceId}`, actorId: `checkpoint:${checkpoint.worktreeCommit}`, kind: 'client', lifecycleControl: false,
  });
  if (result.status === 'error') throw new EnvironmentError(result.failure.code, result.failure.message, result.failure.context);
  return result.state;
}
