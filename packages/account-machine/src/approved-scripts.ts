// Approved scripts on a machine (TEAMS-DESIGN §14, approvals map §4f.2): a `script` dispatch runs only the approved
// body, hashed again here, from a private run directory outside the working copy, in the session's working directory,
// with its typed inputs and its run's secrets in that one process's environment. The secrets are pulled by the
// dispatch's attempt (`runtime.script.secrets`), where the account checks the version and the run's person again.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { redactKnown } from '@gitspace/protocol/redact';
import { RuntimeScriptDispatchArgumentsSchema, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { runCheckoutBash, type BashCommandOptions, type ExecutorContent, type LocalAttachment } from '@gitspace/runtime-machine';
import type { CheckoutLease } from './github-credential-helper.js';

/** An approved script run's secrets, by name, which the account answers by the dispatch's attempt
 * (`runtime.script.secrets`); it refuses a run whose version was revoked or whose person may not use one. */
export type ScriptSecrets = (attachment: CheckoutLease, attemptId: string) => Promise<Record<string, string>>;

/** `delivered`: every secret value this machine delivered to a command, for `redactKnown`; this run's join it. */
export type ApprovedScriptOptions = Pick<BashCommandOptions, 'runCommand' | 'environmentRevision'> & { readonly secrets: ScriptSecrets; readonly delivered: Set<string> };

/** Runs a `script` dispatch: refuses a body whose hash isn't the approved version's, then runs it with
 * `bash --noprofile --norc` from a private directory removed afterwards, in the dispatch's `cwd`, its environment the
 * checkout's plus the typed inputs and the run's secrets. Answers "Ran <name> v<n> #<hash>", the exit code and the
 * output with every delivered value redacted. */
export async function runApprovedScript(dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal, options: ApprovedScriptOptions): Promise<ExecutorContent> {
  const args = RuntimeScriptDispatchArgumentsSchema.parse(dispatch.args);
  const short = args.contentHash.slice('sha256:'.length, 'sha256:'.length + 7);
  if (await scriptContentHash(args.body) !== args.contentHash) {
    throw new Error(`${args.name} v${args.n} did not run: its body is not the approved version's (#${short})`);
  }
  const secrets = await options.secrets(local.attachment, dispatch.attemptId);
  for (const value of Object.values(secrets)) options.delivered.add(value);
  const directory = await mkdtemp(join(tmpdir(), 'gitspace-script-'));
  try {
    const file = join(directory, `${args.name}.sh`);
    await writeFile(file, args.body, { mode: 0o600 });
    const content = await runCheckoutBash(dispatch, local, signal, { args: ['--noprofile', '--norc', file], cwd: args.cwd, timeoutMs: undefined }, {
      runCommand: options.runCommand, environmentRevision: options.environmentRevision,
      environment: async checkout => ({ ...checkout, ...args.inputs, ...secrets }),
      redact: output => redactKnown(output, options.delivered),
    });
    return content.map(item => item.type === 'text' ? { ...item, text: `Ran ${args.name} v${args.n} #${short}\n${item.text}` } : item);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
