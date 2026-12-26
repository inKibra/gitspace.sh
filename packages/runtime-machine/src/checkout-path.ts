import { constants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

/** `path` resolved inside `root`, including through symlinks of the part that exists; `area` names `root` in errors. */
export async function containedPath(root: string, path: string, area: string): Promise<string> {
  const canonicalRoot = await realpath(root);
  const candidate = resolve(canonicalRoot, path);
  const rel = relative(canonicalRoot, candidate);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error(`Path leaves authorized ${area}`);
  let parent = candidate;
  for (;;) {
    try {
      const resolved = await realpath(parent);
      const fromRoot = relative(canonicalRoot, resolved);
      if (fromRoot === '..' || fromRoot.startsWith('../') || isAbsolute(fromRoot)) throw new Error(`Symlink leaves authorized ${area}`);
      return candidate;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      const next = dirname(parent);
      if (next === parent) throw error;
      parent = next;
    }
  }
}

export function checkoutPath(root: string, path: string): Promise<string> {
  return containedPath(root, path, 'checkout');
}

/** A path a file tool resolved, and the folder it must stay in. */
export interface ContainedFile { readonly path: string; readonly area: string }

/** Opens `file` and proves what was opened lies in its area: a command running meanwhile could have put a link on the
 * way after the path was checked. */
export async function openContained(file: ContainedFile, flags: number): Promise<FileHandle> {
  const handle = await open(file.path, flags, 0o666);
  try {
    const [area, named] = await Promise.all([realpath(file.area), realpath(file.path)]);
    const from = relative(area, named);
    const [opened, there] = await Promise.all([handle.stat(), stat(named)]);
    if (from === '..' || from.startsWith('../') || isAbsolute(from) || opened.ino !== there.ino || opened.dev !== there.dev) throw new Error(`${file.path} leads outside this workspace`);
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

export async function readContained(file: ContainedFile): Promise<Uint8Array> {
  const handle = await openContained(file, constants.O_RDONLY);
  try { return await handle.readFile(); } finally { await handle.close(); }
}

/** Replaces the file's content, or makes the file. */
export async function writeContained(file: ContainedFile, content: string): Promise<void> {
  // Emptied only once it is known to be the workspace's.
  const handle = await openContained(file, constants.O_WRONLY | constants.O_CREAT);
  try { await handle.truncate(0); await handle.writeFile(content); } finally { await handle.close(); }
}
