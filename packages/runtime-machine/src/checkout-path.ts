// From a path an agent or person names to a file of their workspace.
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ContainedFiles, commandSandbox } from '@gitspace/supervisor';

/** The machine's scratch space, open to file tools as it is to bash: agents keep work there that is not the checkout's. */
export const MACHINE_TMP = '/tmp';

/** `path` of the checkout at `root`, as it was named, for a program that runs inside the workspace's boundary; refuses
 * one that leads out of the checkout. The workspace may change what the name leads to: GitSpace itself opens files
 * through `machineFile`. */
export async function checkoutPath(root: string, path: string): Promise<string> {
  await new ContainedFiles(root).resolve(path);
  return resolve(root, path);
}

/** The temporary folder of the workspace whose checkout is `root`, which its commands write. Where commands run
 * unconfined they share the machine's, `shared`. */
export async function temporaryFiles(root: string, shared = tmpdir()): Promise<ContainedFiles> {
  const sandbox = commandSandbox();
  const workspace = sandbox?.applies ? sandbox.workspace(root) : null;
  return new ContainedFiles(await realpath(sandbox && workspace ? await sandbox.scratchRoot(workspace.workspaceId) : shared));
}

/** A file of a workspace: `path`, absolute and without links, in the area `files`, which alone opens it. */
export interface MachineFile { readonly files: ContainedFiles; readonly path: string }

/** The file a file tool's path names: relative to the checkout at `root`, or absolute inside the machine's /tmp. Where
 * commands are confined, /tmp is the workspace's own temporary folder, as it is to its commands, and no other
 * workspace's. Links that stay inside are followed; a path that leaves is refused. */
export async function machineFile(root: string, path: string): Promise<MachineFile> {
  if (!isAbsolute(path)) {
    const files = new ContainedFiles(root);
    return { files, path: join(root, await files.resolve(path)) };
  }
  const files = await temporaryFiles(root, MACHINE_TMP);
  const within = [files.root, MACHINE_TMP].map(folder => relative(folder, resolve(path))).find(from => from !== '..' && !from.startsWith('../') && !isAbsolute(from));
  if (within === undefined) throw new Error(`Absolute paths must be inside ${MACHINE_TMP}${commandSandbox()?.applies ? ', which is this workspace’s own' : ''}; other paths are relative to the checkout`);
  return { files, path: join(files.root, await files.resolve(within)) };
}
