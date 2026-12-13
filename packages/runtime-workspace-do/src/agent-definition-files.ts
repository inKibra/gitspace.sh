import { workspacePathOf, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import type { CloudCheckout } from './cloud-files.js';
import type { CodeSearchSource } from './cloud-search-index.js';

/** A committed agent definition, at its workspace path. */
export type AgentDefinitionFile = { path: string; content: string };

/**
 * The agent definitions committed in each checkout, sorted by workspace path. Definitions live in two fixed directories
 * at each repository's root, `.agents/agents` and `.omp/agents`; a repository mounted below the root names them under
 * its mount. Reading just those trees keeps the first message of a large repository from walking every directory of its
 * snapshot (one tree read each) before it is admitted.
 */
export async function readAgentDefinitionFiles(source: CodeSearchSource, checkouts: readonly (CloudCheckout & { repo: WorkspaceRepository })[]): Promise<AgentDefinitionFile[]> {
  const files = (await Promise.all(checkouts.map(async ({ repo, repository, checkpoint }) => {
    const reader = source.reader(repository);
    try {
      const root = await reader.readTree(checkpoint.worktreeTree);
      if (!root) throw new Error(`Missing snapshot tree ${checkpoint.worktreeTree}`);
      const directory = async (parent: string, child: string) => {
        const outer = root.find(entry => entry.name === parent && entry.type === 'tree');
        const inner = outer ? (await reader.readTree(outer.hash))?.find(entry => entry.name === child && entry.type === 'tree') : undefined;
        return { path: `${parent}/${child}`, entries: inner ? await reader.readTree(inner.hash) ?? [] : [] };
      };
      const listed = await Promise.all([directory('.agents', 'agents'), directory('.omp', 'agents')]);
      return await Promise.all(listed.flatMap(({ path: directoryPath, entries }) => entries
        .filter(entry => (entry.type === 'blob' || entry.type === 'exec') && /^[A-Za-z0-9._-]+\.md$/u.test(entry.name))
        .map(async entry => {
          const path = workspacePathOf(repo, `${directoryPath}/${entry.name}`);
          const blob = await reader.readBlob(entry.hash, 262144);
          if (!blob) throw new Error(`Committed agent definition is missing: ${path}`);
          if (blob.size > 262144) throw new Error(`Agent definition exceeds 256 KiB: ${path}`);
          return { path, content: await blob.text() };
        })));
    } finally { await reader.close(); }
  }))).flat();
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
