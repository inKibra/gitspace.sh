import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId, Harness } from '@earendil-works/pi-durable';
import type { WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { hasSnapshotConflictMarkers, MACHINE_COPY, readSnapshotText } from './artifacts-merge.js';
import type { ArtifactsCodeStore } from './artifacts.js';
import { appendNotice, CacheNoticesDoc } from './notices.js';

/** One repository's unresolved conflicts: `repoPaths` in it, `paths` the same as workspace paths, in the snapshot
 * (`worktreeCommit`, `worktreeTree`) its Artifacts repository `repository` holds. */
export interface RepositoryConflicts { repo: WorkspaceRepository; repository: string; worktreeCommit: string; worktreeTree: string; repoPaths: string[]; paths: string[] }

/** A conflicted file as the cloud holds it. `current`: the file's text, null when it is gone or is not text. `sibling`:
 * where a merge that could not mark the file put the machine's version, and `machineCopy` that version's text.
 * `settled`: how `sync` (method resolve) settles it: by the markers in it, or by choosing a side. Null when it can't,
 * since a side is not text or there is nothing left to choose between. */
export interface ConflictSides {
  sibling: string | null;
  current: string | null;
  machineCopy: string | null;
  settled: 'markers' | 'sides' | null;
}

/** Reads the conflict in `path`. `paths`: the snapshot's files; `text`: one's text, null when it is not text. */
export async function readConflict(paths: Iterable<string>, text: (path: string) => Promise<string | null>, path: string): Promise<ConflictSides> {
  let present = false, sibling: string | null = null;
  for (const other of paths) {
    if (other === path) present = true;
    else if (sibling === null && MACHINE_COPY.exec(other)?.[1] === path) sibling = other;
  }
  const [current, machineCopy] = await Promise.all([present ? text(path) : null, sibling === null ? null : text(sibling)]);
  const settled = current !== null && hasSnapshotConflictMarkers(current) ? 'markers' : machineCopy !== null && (!present || current !== null) ? 'sides' : null;
  return { sibling, current, machineCopy, settled };
}

/** Why `sync` can't settle the conflict in `path`, and what does. `sibling`: the machine's version beside it. */
export function unsettledConflict(path: string, sibling: string | null): string {
  return sibling === null
    ? `${path} has no conflict markers or machine copy left: edit it directly to clear the conflict.`
    : `${path} can't be merged as text. On a machine, move ${sibling} over ${path} to keep the machine's version, or delete ${sibling} to keep the cloud's; the conflict clears on the next sync.`;
}

/** Conflicts one notice says how to settle; `sync` says the same of any other when asked to. */
const CONFLICTS_EXPLAINED = 10;
/** Starts the key of a conflict told of, in `CacheNoticesDoc`. */
const TOLD = 'conflict:';

/**
 * Tells a conversation of each conflict once, when it appears, however many versions the workspace goes through before it
 * is settled; settled, a later one in the same file is told again. A file is said to be settled with `sync` only when
 * `sync` would. Each call looks at the conflicts as they are then, one call at a time.
 */
export function createConflictNotices(options: {
  harness(): Harness; conversationId(): ConversationId; conflicts(): Promise<RepositoryConflicts[]>;
  code: Pick<ArtifactsCodeStore, 'readFile' | 'listSnapshotPaths'>; told(): void;
}): () => Promise<void> {
  type Conflict = { group: RepositoryConflicts; repoPath: string; path: string; key: string };
  let announced: Set<string> | null = null, last: Promise<void> = Promise.resolve();
  /** What a notice of `fresh` says. */
  const describe = async (fresh: readonly Conflict[]): Promise<string> => {
    const files = new Map<string, string[]>(), withSync: string[] = [], others: string[] = [];
    for (const { group, repoPath, path } of fresh.slice(0, CONFLICTS_EXPLAINED)) {
      if (repoPath === 'HEAD') {
        others.push(`${path}: the branch moved both here and on a machine, and the cloud kept its own head. sync (method resolve, keep cloud) accepts that; to keep the machine's commits, merge them there.`);
        continue;
      }
      const paths = files.get(group.worktreeCommit) ?? await options.code.listSnapshotPaths(group.repository, group.worktreeTree);
      files.set(group.worktreeCommit, paths);
      const { settled, sibling } = await readConflict(paths, async file => {
        const blob = await options.code.readFile(group.repository, group.worktreeCommit, file);
        return blob ? readSnapshotText(blob) : null;
      }, repoPath);
      if (settled === null) others.push(unsettledConflict(path, sibling && `${path}${sibling.slice(repoPath.length)}`));
      else withSync.push(path);
    }
    const listed = fresh.map(({ group, path }) => group.repo.path === '.' ? path : `${path} (repository ${group.repo.repoId})`).join(', ');
    return [
      `Sync conflict: ${listed} changed both here and on a machine.`,
      ...withSync.length ? [`Settle ${withSync.join(', ')} with sync (method resolve, keep cloud or machine) before relying on ${withSync.length === 1 ? 'it' : 'them'}.`] : [],
      ...others,
    ].join(' ');
  };
  const look = async (): Promise<void> => {
    const conflicts = (await options.conflicts()).flatMap(group => group.repoPaths.map((repoPath, index): Conflict => (
      { group, repoPath, path: group.paths[index] ?? repoPath, key: `${TOLD}${JSON.stringify([group.repo.repoId, repoPath])}` })));
    const told = announced ??= new Set(Object.keys((await options.harness().snapshot(CacheNoticesDoc, BACKGROUND_CONTEXT))?.seen ?? {}).filter(key => key.startsWith(TOLD)));
    const open = new Set(conflicts.map(conflict => conflict.key));
    const fresh = conflicts.filter(conflict => !told.has(conflict.key)), settled = [...told].filter(key => !open.has(key));
    if (settled.length) {
      await options.harness().commit(async tx => {
        const { seen } = await tx.doc(CacheNoticesDoc);
        for (const key of settled) delete seen[key];
      }, BACKGROUND_CONTEXT);
    }
    if (fresh.length) {
      await appendNotice(options.harness(), options.conversationId(), await describe(fresh), fresh.map(conflict => conflict.key));
      options.told();
    }
    announced = open;
  };
  return () => last = last.catch(() => undefined).then(look);
}
