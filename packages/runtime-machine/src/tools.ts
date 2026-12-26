import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { z } from 'zod';
import { RuntimeContentSchema, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { ApplyPatchArgumentsSchema, applyTextEdits, prepareV4APatch, RuntimeReadArgumentsSchema, RuntimeWriteArgumentsSchema, RuntimeEditArgumentsSchema, RuntimeBashCommandArgumentsSchema, RuntimeFindArgumentsSchema, RuntimeGrepArgumentsSchema, RuntimeAstGrepArgumentsSchema, RuntimeAstEditArgumentsSchema, RuntimeAstResolveArgumentsSchema } from '@gitspace/protocol-runtime';
import type { EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import { checkpointRepository, type LocalAttachment, type ExecutorJournal } from './journal.js';
import { proposalPath, stageProposal, resolveProposal } from './ast-proposals.js';
import type { RunExecutorCommand } from './commands.js';
import { commandSandbox } from '@gitspace/supervisor';
import { checkoutPath, containedPath, readContained, writeContained, type ContainedFile } from './checkout-path.js';
import { workspaceCommandEnvironment } from './command-environment.js';
import { machineRipgrepPath } from '../../deployment/src/native-runtime.js';
import { searchRipgrepArguments, searchRipgrepOutput } from '../../protocol-runtime/src/search-ripgrep.js';
import { materializeSearchSnapshot } from './search-snapshot.js';

export type ExecutorContent = z.infer<typeof RuntimeContentSchema>[];
export type ExecutorOperationHandler = (dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal) => Promise<ExecutorContent>;
/** `environmentRevision`: the project's current saved Environment revision's command environment
 * (`project.environment.revision`), null while the project has none. */
export type MachineToolOptions = { journal?: ExecutorJournal; runCommand: RunExecutorCommand; operations?: Record<string, ExecutorOperationHandler>; environmentRevision(projectId: string): Promise<EnvironmentRevisionTerminal | null> };
const ProposalSchema = z.object({ changes: z.array(z.object({ path: z.string(), before: z.string(), after: z.string() })) });

/** The machine's scratch space, open to file tools as it is to bash: agents keep work there that is not the checkout's. */
export const MACHINE_TMP = '/tmp';

/** A file tool's path: relative to the checkout, or absolute inside the machine's /tmp. Where commands are confined,
 * /tmp is the workspace's own temporary folder, as it is to its commands, and no other workspace's. */
export async function machineFilePath(root: string, path: string): Promise<string> {
  return (await machineFile(root, path)).path;
}

/** `machineFilePath` with the folder the file must stay in, for `openContained`. */
export async function machineFile(root: string, path: string): Promise<ContainedFile> {
  if (!isAbsolute(path)) return { path: await checkoutPath(root, path), area: root };
  const workspace = commandSandbox()?.applies ? commandSandbox()?.workspace(root) : null;
  if (workspace) {
    const own = await realpath(await commandSandbox()?.scratchRoot(workspace.workspaceId) ?? MACHINE_TMP);
    const fromOwn = relative(own, resolve(path));
    const within = fromOwn !== '..' && !fromOwn.startsWith('../') && !isAbsolute(fromOwn) ? fromOwn : relative(MACHINE_TMP, resolve(path));
    if (within === '..' || within.startsWith('../') || isAbsolute(within)) throw new Error(`Absolute paths must be inside ${MACHINE_TMP}, which is this workspace's own; other paths are relative to the checkout`);
    return { path: await containedPath(own, within, MACHINE_TMP), area: own };
  }
  const inTmp = relative(MACHINE_TMP, resolve(path));
  if (inTmp === '..' || inTmp.startsWith('../') || isAbsolute(inTmp)) throw new Error(`Absolute paths must be inside ${MACHINE_TMP}; other paths are relative to the checkout`);
  return { path: await containedPath(MACHINE_TMP, inTmp, MACHINE_TMP), area: MACHINE_TMP };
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
 * (background job controls find it by that name). The command environment is the workspace's
 * (`workspaceCommandEnvironment`), then `options.environment`'s.
 * Answers `Exit code: N` and the output on the lines after it. */
export async function runCheckoutBash(dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal, bash: CheckoutBash, options: BashCommandOptions): Promise<ExecutorContent> {
  const checkout = await workspaceCommandEnvironment({ roots: { workspace: local.rootPath, firstRepository: checkpointRepository(local).root }, revision: await options.environmentRevision(local.attachment.projectId), projectId: local.attachment.projectId, workspaceId: local.attachment.workspaceId });
  const env = options.environment ? await options.environment(checkout) : checkout;
  const cwd = bash.cwd ? await machineFilePath(local.rootPath, bash.cwd) : local.rootPath;
  const result = await options.runCommand({ application: '/bin/bash', args: [...bash.args], cwd, project: local.rootPath, attemptId: dispatch.attemptId, sequence: 0, deadlineAt: dispatch.deadlineAt, signal, env, ...(bash.timeoutMs === undefined ? {} : { timeoutMs: bash.timeoutMs }) });
  // A command that hides a refusal still exits as it likes; only a failed one is explained.
  const refused = result.exitCode === 0 ? '' : await commandSandbox()?.refusals(local.rootPath, result.output) ?? '';
  return [{ type: 'text', text: `Exit code: ${result.exitCode}\n${options.redact ? options.redact(result.output) : result.output}${refused}` }];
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
  const read = async (path: string) => new TextDecoder('utf-8', { fatal: true }).decode(await readContained(await machineFile(local.rootPath, path)));
  const write = async (path: string, content: string) => {
    if (signal.aborted) throw new Error('Execution aborted');
    const target = await machineFile(local.rootPath, path);
    if (commandSandbox()?.applies && /(?:^|\/)\.git\/(?:config|hooks)(?:\/|$)/iu.test(target.path)) throw new Error('.git/config and .git/hooks are read-only for this workspace; ask a person to change them');
    await mkdir(dirname(target.path), { recursive: true });
    await writeContained(target, content);
  };
  switch (dispatch.tool) {
    case 'read': {
      const args = RuntimeReadArgumentsSchema.parse(dispatch.args);
      const data = await readContained(await machineFile(local.rootPath, args.path));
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
      const searchRoot = dispatch.snapshot ? await materializeSearchSnapshot(local.rootPath, dispatch.snapshot, await commandSandbox()?.scratchRoot(local.attachment.workspaceId)) : local.rootPath;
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
      const directory = await mkdtemp(join(await commandSandbox()?.scratchRoot(local.attachment.workspaceId) ?? tmpdir(), 'gitspace-ast-'));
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
