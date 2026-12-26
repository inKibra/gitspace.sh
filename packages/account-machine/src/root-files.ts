// What a repository declares under `.gitspace`: its bundle, its services and its lifecycle scripts. The account records
// what is read here, so a link is refused by name: it would lead to a file of another workspace or the machine's user.
import { EnvironmentError } from '@gitspace/protocol-environment';
import { ContainedFiles, ContainedPathError } from '@gitspace/supervisor';

/** Far above what the account takes of any of these files. */
const LIMIT_BYTES = 1024 * 1024;

async function declared<T>(path: string, read: () => Promise<T>): Promise<T | null> {
  try { return await read(); } catch (error) {
    if (error instanceof ContainedPathError) throw new EnvironmentError('InvalidConfiguration', error.message, { path });
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The file at `path` in the repository at `rootFiles` (`WorkspaceCheckouts.rootFiles`), or null when it has none. */
export function readRootFile(rootFiles: string, path: string): Promise<string | null> {
  return declared(path, () => new ContainedFiles(rootFiles).readText(path, LIMIT_BYTES));
}

/** The names in the folder at `path`; none when the repository has no such folder. */
export async function listRootFolder(rootFiles: string, path: string): Promise<string[]> {
  return (await declared(path, () => new ContainedFiles(rootFiles).list(path)) ?? []).map(entry => entry.name);
}
