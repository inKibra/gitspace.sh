import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { z } from 'zod';
import { RuntimeContentSchema, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { ApplyPatchArgumentsSchema, applyTextEdits, prepareV4APatch, RuntimeReadArgumentsSchema, RuntimeWriteArgumentsSchema, RuntimeEditArgumentsSchema, RuntimeBashCommandArgumentsSchema, RuntimeFindArgumentsSchema, RuntimeGrepArgumentsSchema, RuntimeAstGrepArgumentsSchema, RuntimeAstEditArgumentsSchema, RuntimeAstResolveArgumentsSchema } from '@gitspace/protocol-runtime';
import { bundleTerminalSection, terminalEnvironment } from '@gitspace/protocol-environment';
import type { EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import { checkpointRepository, type LocalAttachment, type ExecutorJournal } from './journal.js';
import { proposalPath, stageProposal, resolveProposal } from './ast-proposals.js';
import { inheritedCommandEnvironment, type RunExecutorCommand } from './commands.js';
import { machineRipgrepPath } from '../../deployment/src/native-runtime.js';
import { searchRipgrepArguments, searchRipgrepOutput } from '../../protocol-runtime/src/search-ripgrep.js';
import { materializeSearchSnapshot } from './search-snapshot.js';

export type ExecutorContent = z.infer<typeof RuntimeContentSchema>[];
export type ExecutorOperationHandler = (dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal) => Promise<ExecutorContent>;
/** `environmentRevision`: the project's current saved Environment revision's command environment
 * (`project.environment.revision`), null while the project has none. */
export type MachineToolOptions = { journal?: ExecutorJournal; runCommand: RunExecutorCommand; operations?: Record<string, ExecutorOperationHandler>; environmentRevision(projectId: string): Promise<EnvironmentRevisionTerminal | null> };
const ProposalSchema = z.object({ changes: z.array(z.object({ path: z.string(), before: z.string(), after: z.string() })) });

/** `path` resolved inside `root`, including through symlinks of the part that exists; `area` names `root` in errors. */
async function containedPath(root: string, path: string, area: string): Promise<string> {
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

/** The machine's scratch space, open to file tools as it is to bash: agents keep work there that is not the checkout's. */
export const MACHINE_TMP = '/tmp';

/** A file tool's path: relative to the checkout, or absolute inside the machine's /tmp. */
export async function machineFilePath(root: string, path: string): Promise<string> {
  if (!isAbsolute(path)) return checkoutPath(root, path);
  const inTmp = relative(MACHINE_TMP, resolve(path));
  if (inTmp === '..' || inTmp.startsWith('../') || isAbsolute(inTmp)) throw new Error(`Absolute paths must be inside ${MACHINE_TMP}; other paths are relative to the checkout`);
  return containedPath(MACHINE_TMP, inTmp, MACHINE_TMP);
}

/** A checkout's roots: the workspace root, and its first repository's root, where root files are read as the cloud
 * reads them. They are the same folder when the first repository is at `.`; with several repositories the workspace
 * root is a plain folder (multi-repo flag 6). */
export type CheckoutRoots = { workspace: string; firstRepository: string };

/**
 * Applies a command environment to `inherited`. A project with a saved Environment revision (`revision`) uses its
 * `terminal`, whose path entries are relative to the workspace root, so with several repositories an entry names its
 * repository's folder. A project with none (null) uses the checkout's `.gitspace/bundle.json` terminal section at the
 * first repository's root, its entries relative to that root; an unreadable or invalid bundle adds nothing.
 * Path entries must exist and resolve (through symlinks) inside their root or home; others are dropped.
 */
export async function checkoutTerminalEnvironment(roots: CheckoutRoots, revision: EnvironmentRevisionTerminal | null, inherited: Record<string, string>): Promise<Record<string, string>> {
  const rootPath = revision ? roots.workspace : roots.firstRepository;
  const bundle = revision ? revision.terminal
    : bundleTerminalSection(await checkoutPath(rootPath, '.gitspace/bundle.json').then(path => readFile(path, 'utf8')).catch(() => null));
  const root = await realpath(rootPath).catch(() => null);
  if (bundle === null || root === null) return { ...inherited };
  const home = await realpath(inherited.HOME ?? homedir()).catch(() => null);
  const path: string[] = [];
  for (const entry of bundle.path ?? []) {
    const base = entry.startsWith('~/') ? home : root;
    if (base === null) continue;
    const resolved = await realpath(join(base, entry.startsWith('~/') ? entry.slice(2) : entry)).catch(() => null);
    const fromBase = resolved === null ? '..' : relative(base, resolved);
    if (fromBase !== '..' && !fromBase.startsWith('../') && !isAbsolute(fromBase)) path.push(entry);
  }
  return terminalEnvironment({ checkoutRoot: root, home: home ?? '', inherited, bundle: { ...bundle, path } });
}

/** What the machine's `bash` operation adds to a command: `environment` turns the checkout's command environment (its
 * argument) into the command's; `redact` rewrites its output before it is returned. */
export type BashCommandOptions = Pick<MachineToolOptions, 'runCommand' | 'environmentRevision'> & { environment?: (checkout: Record<string, string>) => Promise<Record<string, string>>; redact?: (output: string) => string };

/** What a checkout runs with `/bin/bash`: its arguments, its `cwd` (relative to the workspace root or an absolute path
 * inside the machine's /tmp; the root when absent) and how long it may take. */
export interface CheckoutBash {
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly timeoutMs: number | undefined;
}

/** Runs `/bin/bash` with `bash.args` for a dispatch in its checkout's supervisor, as sequence 0 of its attempt
 * (background job controls find it by that name). The command environment is the checkout's
 * (`checkoutTerminalEnvironment`) with `GITSPACE_PROJECT_ID` and `GITSPACE_WORKSPACE_ID`, then `options.environment`'s.
 * Answers `Exit code: N` and the output on the lines after it. */
export async function runCheckoutBash(dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal, bash: CheckoutBash, options: BashCommandOptions): Promise<ExecutorContent> {
  const checkout = await checkoutTerminalEnvironment({ workspace: local.rootPath, firstRepository: checkpointRepository(local).root }, await options.environmentRevision(local.attachment.projectId), { ...inheritedCommandEnvironment(), GITSPACE_PROJECT_ID: local.attachment.projectId, GITSPACE_WORKSPACE_ID: local.attachment.workspaceId });
  const env = options.environment ? await options.environment(checkout) : checkout;
  const cwd = bash.cwd ? await machineFilePath(local.rootPath, bash.cwd) : local.rootPath;
  const result = await options.runCommand({ application: '/bin/bash', args: [...bash.args], cwd, project: local.rootPath, attemptId: dispatch.attemptId, sequence: 0, deadlineAt: dispatch.deadlineAt, signal, env, ...(bash.timeoutMs === undefined ? {} : { timeoutMs: bash.timeoutMs }) });
  return [{ type: 'text', text: `Exit code: ${result.exitCode}\n${options.redact ? options.redact(result.output) : result.output}` }];
}

/** Runs a bash `{ command }` dispatch in its checkout (`runCheckoutBash`). */
export function runBashCommand(dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal, options: BashCommandOptions): Promise<ExecutorContent> {
  const args = RuntimeBashCommandArgumentsSchema.parse(dispatch.args);
  return runCheckoutBash(dispatch, local, signal, { args: ['-c', args.command], cwd: args.cwd, timeoutMs: args.timeoutMs }, options);
}

/** Runs a file or search tool on the checkout; every other tool, `bash` among them, is the machine's operation of that
 * name (`options.operations`). */
export async function executeMachineTool(dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal, options: MachineToolOptions): Promise<ExecutorContent> {
  const env = new NodeExecutionEnv({ cwd: local.rootPath });
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  let sequence = 0;
  const command = (application: string, args: string[], cwd = local.rootPath, environment?: Record<string, string>) => options.runCommand({ application, args, cwd, project: local.rootPath, attemptId: dispatch.attemptId, sequence: sequence++, deadlineAt: dispatch.deadlineAt, signal, env: environment });
  const text = (value: string): ExecutorContent => [{ type: 'text', text: value }];
  const read = async (path: string) => {
    const result = await env.readTextFile(await machineFilePath(local.rootPath, path), context);
    if (!result.ok) throw result.error;
    return result.value;
  };
  const write = async (path: string, content: string) => {
    if (signal.aborted) throw new Error('Execution aborted');
    const target = await machineFilePath(local.rootPath, path);
    await mkdir(dirname(target), { recursive: true });
    const result = await env.writeFile(target, content, context);
    if (!result.ok) throw result.error;
  };
  switch (dispatch.tool) {
    case 'read': {
      const args = RuntimeReadArgumentsSchema.parse(dispatch.args);
      const path = await machineFilePath(local.rootPath, args.path);
      const binary = await env.readBinaryFile(path, context);
      if (!binary.ok) throw binary.error;
      const data = binary.value;
      const mimeType = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 ? 'image/png' : data[0] === 0xff && data[1] === 0xd8 ? 'image/jpeg' : Buffer.from(data.subarray(0, 6)).toString().startsWith('GIF8') ? 'image/gif' : Buffer.from(data.subarray(0, 4)).toString() === 'RIFF' && Buffer.from(data.subarray(8, 12)).toString() === 'WEBP' ? 'image/webp' : null;
      if (mimeType) return [{ type: 'image', data: Buffer.from(data).toString('base64'), mimeType }];
      const content = new TextDecoder('utf-8', { fatal: true }).decode(data);
      if (args.offset === undefined && args.limit === undefined) return text(content);
      const start = (args.offset ?? 1) - 1;
      return text(content.split('\n').slice(start, args.limit === undefined ? undefined : start + args.limit).join('\n'));
    }
    case 'write': {
      const args = RuntimeWriteArgumentsSchema.parse(dispatch.args);
      await write(args.path, args.content);
      return text(`Wrote ${args.path}`);
    }
    case 'edit': {
      const args = RuntimeEditArgumentsSchema.parse(dispatch.args);
      await write(args.path, applyTextEdits(await read(args.path), args.edits));
      return text(`Edited ${args.path}`);
    }
    case 'apply_patch': {
      const { patch } = ApplyPatchArgumentsSchema.parse(dispatch.args);
      const changes = await prepareV4APatch(patch, { read, exists: async path => { const result = await env.exists(await checkoutPath(local.rootPath, path), context); if (!result.ok) throw result.error; return result.value; } });
      for (const change of changes) {
        await checkoutPath(local.rootPath, change.path);
        if (change.destination) await checkoutPath(local.rootPath, change.destination);
      }
      for (const change of changes) {
        if (signal.aborted) throw new Error('Patch interrupted; effects may be partial');
        if (change.after !== null) await write(change.destination ?? change.path, change.after);
        if (change.after === null || change.destination) await rm(await checkoutPath(local.rootPath, change.path));
      }
      return text(changes.map(change => `${change.after === null ? 'Deleted' : change.before === null ? 'Added' : 'Updated'} ${change.destination ?? change.path}`).join('\n'));
    }
    case 'grep': {
      const args = RuntimeGrepArgumentsSchema.parse(dispatch.args);
      const searchRoot = dispatch.snapshot ? await materializeSearchSnapshot(local.rootPath, dispatch.snapshot) : local.rootPath;
      await checkoutPath(searchRoot, args.path);
      const ignored = args.gitignore ? await command(machineRipgrepPath(), ['--files', '--no-config', '--hidden', '--no-ignore', '--glob=.gitignore', '--glob=.ignore', '--glob=!.git/**', '--', searchRoot]) : { exitCode: 0, output: '' };
      if (ignored.exitCode > 1) throw new Error(ignored.output);
      const ignoreFiles = await Promise.all(ignored.output.trim().split('\n').filter(Boolean).map(async file => ({ path: relative(searchRoot, file), content: await readFile(await checkoutPath(searchRoot, file), 'utf8') })));
      const result = await command(machineRipgrepPath(), searchRipgrepArguments(args, searchRoot));
      if (result.exitCode > 1) throw new Error(result.output);
      return text(searchRipgrepOutput(result.output, args, searchRoot, ignoreFiles));
    }
    case 'find': {
      const args = RuntimeFindArgumentsSchema.parse(dispatch.args);
      const path = await checkoutPath(local.rootPath, args.path);
      const argv = ['--files', '--hidden', '--glob', args.pattern, '--', path];
      const result = await command(machineRipgrepPath(), argv);
      if (result.exitCode > 1) throw new Error(result.output);
      return text(result.output);
    }
    case 'ast_grep': {
      const args = RuntimeAstGrepArgumentsSchema.parse(dispatch.args);
      const result = await command('ast-grep', ['run', '--json', '--pattern', args.pattern, ...(args.language ? ['--lang', args.language] : []), await checkoutPath(local.rootPath, args.path)]);
      if (result.exitCode > 1) throw new Error(result.output);
      return text(result.output);
    }
    case 'ast_edit': {
      if (!options.journal) throw new Error('AST proposals require durable executor storage');
      const args = RuntimeAstEditArgumentsSchema.parse(dispatch.args);
      const changes: z.infer<typeof ProposalSchema>['changes'] = [];
      const directory = await mkdtemp(join(tmpdir(), 'gitspace-ast-'));
      try {
        for (const path of args.paths) {
          const absolute = await proposalPath(local.rootPath, path), before = await read(path);
          let after = before;
          for (const op of args.ops) {
            const scratch = join(directory, `source${extname(path)}`);
            await writeFile(scratch, after, { mode: 0o600 });
            const result = await command('ast-grep', ['run', '--lang', args.language, '--pattern', op.pat, '--rewrite', op.out, '--update-all', scratch]);
            if (result.exitCode > 1) throw new Error(result.output);
            after = await readFile(scratch, 'utf8');
          }
          if (before !== after) changes.push({ path: absolute, before, after });
        }
        const proposalId = stageProposal(options.journal, local, dispatch.attemptId, changes);
        return text(JSON.stringify({ proposalId, changes }));
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    case 'ast_resolve': {
      if (!options.journal) throw new Error('AST proposals require durable executor storage');
      const args = RuntimeAstResolveArgumentsSchema.parse(dispatch.args);
      return text(`Proposal ${await resolveProposal(options.journal, local, args.proposalId, args.action, signal)}`);
    }
    default: {
      const operation = options.operations?.[dispatch.tool];
      if (!operation) throw new Error(`Unsupported machine tool: ${dispatch.tool}`);
      return operation(dispatch, local, signal);
    }
  }
}
