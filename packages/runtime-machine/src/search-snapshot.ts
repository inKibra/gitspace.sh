import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { checkoutGitCommand, type ContainedFiles } from '@gitspace/supervisor';
import type { RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';

const pending = new Map<string, Promise<string>>();
async function git(root: string, args: string[]): Promise<Buffer> {
  const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => value === undefined ? [] : [[name, value]]));
  const command = await checkoutGitCommand(root, args, { ...inherited, GIT_NO_LAZY_FETCH: '1' });
  const [program = 'git', ...words] = command.argv;
  const result = Promise.withResolvers<Buffer>();
  execFile(program, words, { cwd: root, encoding: 'buffer', maxBuffer: 128 * 1024 * 1024, env: command.env }, (error, stdout, stderr) => {
    if (error) result.reject(new Error(`Canonical search Git read failed: ${stderr.toString() || error.message}`));
    else result.resolve(stdout);
  });
  return result.promise;
}

/** Raw Git bytes, never checkout filters or hydrated LFS. Keeps only the last canonical search tree per checkout, in
 * `files`, the temporary folder the search can read, and answers that tree's folder. */
export async function materializeSearchSnapshot(root: string, checkpoint: RuntimeGitCheckpoint, files: ContainedFiles): Promise<string> {
  const canonical = await realpath(root);
  const cache = join(files.root, 'gitspace-search-snapshots', createHash('sha256').update(canonical).digest('hex'));
  const prior = pending.get(cache) ?? Promise.resolve('');
  const operation = prior.catch(() => '').then(async () => {
    await files.makeFolder(cache);
    for (const { name } of await files.list(cache)) if (name.startsWith('pending-')) await files.remove(join(cache, name));
    const tree = join(cache, 'current');
    const marker = join(cache, 'commit');
    // Only a note of what the tree holds: without one that can be read, or with a link there, the tree is made again.
    const commit = await files.readText(marker).catch(() => null);
    if (commit === checkpoint.worktreeCommit) return tree;
    const actualTree = new TextDecoder().decode(await git(canonical, ['rev-parse', `${checkpoint.worktreeCommit}^{tree}`])).trim();
    if (actualTree !== checkpoint.worktreeTree) throw new Error('Canonical search commit/tree mismatch');
    const entries = new TextDecoder().decode(await git(canonical, ['ls-tree', '-rz', '--full-tree', checkpoint.worktreeCommit])).split('\0').filter(Boolean);
    const scratch = await files.makeTemporaryFolder(join(cache, 'pending-'));
    try {
      for (const entry of entries) {
        const separator = entry.indexOf('\t');
        const header = entry.slice(0, separator).split(' ');
        const path = entry.slice(separator + 1);
        if (header[1] !== 'blob' || (header[0] !== '100644' && header[0] !== '100755')) continue;
        if (separator < 0 || path.startsWith('/') || path.split('/').some(part => part === '..' || part === '.' || part === '.git') || !header[2]) throw new Error('Invalid canonical search Git tree entry');
        await files.write(join(scratch, path), await git(canonical, ['cat-file', 'blob', header[2]]), { mode: 0o400 });
      }
      // The executor checkout queue excludes concurrent grep readers while switching snapshots.
      await files.remove(marker);
      await files.remove(tree);
      await files.rename(scratch, tree);
      await files.write(marker, checkpoint.worktreeCommit, { mode: 0o600 });
      return tree;
    } finally { await files.remove(scratch); }
  });
  pending.set(cache, operation);
  try { return await operation; }
  finally { if (pending.get(cache) === operation) pending.delete(cache); }
}
