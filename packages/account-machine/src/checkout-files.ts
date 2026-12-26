// Where GitSpace's own files in a checkout's Git folder are, and its scratch folders. A workspace can write the first and
// is lent the second, so both are worked on through `ContainedFiles`.
import { basename, dirname, join } from 'node:path';
import { commandSandbox, ContainedFiles, ContainedPathError } from '@gitspace/supervisor';
import { runGit } from './git-command.js';

/** The most GitSpace reads of a list or record it keeps in a Git folder. */
export const GIT_RECORD_LIMIT = 64 * 1024 * 1024;

/** `null` for a file that is not there; any other failure is thrown on. */
export function whenMissing(error: unknown): null {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
  throw error;
}
/** `null` too for one that is no file of the checkout: a link, or behind one. Only for what GitSpace can do without. */
export function whenNoFile(error: unknown): null {
  if (error instanceof ContainedPathError || (error instanceof Error && 'code' in error && error.code === 'ENOTDIR')) return null;
  return whenMissing(error);
}

/** A checkout's Git folder. In a workspace's checkout it is the folder `.git` itself. Git is asked where it is only for a
 * checkout no workspace holds, which may be a linked worktree or bare: what Git prints is the repository's to choose. */
export async function gitFolder(repositoryPath: string): Promise<string> {
  const entry = await new ContainedFiles(repositoryPath).lstat('.git').catch(whenMissing);
  const own = join(repositoryPath, '.git');
  if (entry?.isDirectory()) return own;
  if (commandSandbox()?.holds(repositoryPath)) throw new ContainedPathError(entry?.isSymbolicLink() ? `${own} is a link, which GitSpace does not follow in a workspace` : `${own} is not a folder, so GitSpace can’t work with this checkout’s Git`);
  return (await runGit(repositoryPath, ['rev-parse', '--absolute-git-dir'])).stdout;
}

/** A file of a checkout's Git folder: `path`, whole, in `files`. */
export interface GitFolderFile { readonly files: ContainedFiles; readonly path: string }

export async function gitFolderFile(repositoryPath: string, name: string): Promise<GitFolderFile> {
  const folder = await gitFolder(repositoryPath);
  if (folder === join(repositoryPath, '.git')) return { files: new ContainedFiles(folder), path: join(folder, name) };
  // A linked worktree shares some of these with the repository it belongs to.
  const [common = '', path = ''] = (await runGit(repositoryPath, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-path', name])).stdout.split('\n');
  return { files: new ContainedFiles(common), path };
}

/** Removes a scratch folder git was lent (`checkoutGitCommand`), whatever a program git ran for the workspace left there
 * or still changes. */
export function removeScratch(folder: string): Promise<void> { return new ContainedFiles(dirname(folder)).remove(basename(folder)); }
