import { realpath } from 'node:fs/promises';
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
