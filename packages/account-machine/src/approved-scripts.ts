// Approved scripts on a machine (TEAMS-DESIGN §14, approvals map §4f.2): a `script` dispatch runs only the approved
// body, hashed again here, from a private run directory outside the working copy, in the session's working directory,
// with its typed inputs and its run's secrets in that one process's environment. The secrets are pulled by the
// dispatch's attempt (`runtime.script.secrets`), where the account checks the version and the run's person again.
// A run asks a person through `gitspace prompt NAME` (ENVIRONMENT-DESIGN §5, approvals map §4h): a `gitspace` command
// first on the run's `PATH` that talks only to this run's private socket, which asks the account only the prompts the
// version declares and hands the account's answer (`/runtime/script-input`) back to that command alone.
import { once } from 'node:events';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { scriptFileHash } from '@gitspace/protocol/script-files';
import { redactKnown } from '@gitspace/protocol/redact';
import { RuntimeScriptDispatchArgumentsSchema, RuntimeScriptInputSchema, RuntimeScriptPromptInputSchema, SECURE_INPUT_TTL_MS, type RuntimeScriptInput, type RuntimeScriptPromptInput, type RuntimeScriptPromptLink, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import type { RuntimeScriptUnlocked } from '@gitspace/protocol-runtime/machine-controls';
import { machineFilePath, runCheckoutBash, type BashCommandOptions, type ExecutorContent, type LocalAttachment } from '@gitspace/runtime-machine';
import { gitPersonEnvironment, type CheckoutLease } from './github-credential-helper.js';
import type { SignIns } from './sign-in.js';

/** An approved script run's secrets, by name, which the account answers by the dispatch's attempt
 * (`runtime.script.secrets`); it refuses a run whose version was revoked or whose person may not use one. */
export type ScriptSecrets = (attachment: CheckoutLease, attemptId: string) => Promise<Record<string, string>>;

/** What a run tells the account about step `step` of its prompts (`runtime.script.prompt`): it asks `name` (with a link
 * prompt's page and the token the answer must carry), nobody answered in time, or a link prompt's command finished.
 * Asking throws the account's refusal. */
export type ScriptPromptEvent = { readonly event: 'ask'; readonly step: number; readonly name: string; readonly link: RuntimeScriptPromptLink | null; readonly token: string }
  | { readonly event: 'expired' | 'done'; readonly step: number };

/** `runtime.script.prompt`'s input for `event` of the run dispatched as `attemptId`: the checkout's lease fields and
 * none of the rest of its attachment, which the strict schema refuses. */
export function scriptPromptInput(attachment: CheckoutLease, attemptId: string, event: ScriptPromptEvent): RuntimeScriptPromptInput {
  const { projectId, workspaceId, machineId, attachmentId, generation } = attachment;
  return RuntimeScriptPromptInputSchema.parse({ projectId, workspaceId, machineId, attachmentId, generation, attemptId, ...event });
}

/** The answers the account sends this machine for its runs' prompts (`/runtime/script-input`), each handed to the one
 * step waiting for it with the same token; any other is dropped. */
export class ScriptInputInbox {
  private readonly waiting = new Map<string, { readonly token: Buffer; readonly settle: (answer: RuntimeScriptInput['answer']) => void }>();

  /** Waits for step `step` of run `runId`'s answer carrying `token`; `cancel` stops waiting. */
  wait(runId: string, step: number, token: string): { readonly answer: Promise<RuntimeScriptInput['answer']>; cancel(): void } {
    const key = `${runId}:${step}`;
    const { promise, resolve } = Promise.withResolvers<RuntimeScriptInput['answer']>();
    this.waiting.set(key, { token: Buffer.from(token), settle: resolve });
    return { answer: promise, cancel: () => { this.waiting.delete(key); } };
  }

  /** Hands `input` to the step waiting for it when its token matches; false when none does. */
  deliver(input: RuntimeScriptInput): boolean {
    const key = `${input.runId}:${input.step}`;
    const waiting = this.waiting.get(key);
    const token = Buffer.from(input.token);
    if (!waiting || waiting.token.length !== token.length || !timingSafeEqual(waiting.token, token)) return false;
    this.waiting.delete(key);
    waiting.settle(input.answer);
    return true;
  }
}

/** Answers `/runtime/script-input` (`SCRIPT_PROMPTS_FEATURE`): an answer for a step waiting here with its token is
 * handed to that step (200); any other is refused (409). The body is never logged. */
export async function serveScriptInput(request: Request, inbox: ScriptInputInbox): Promise<Response> {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const parsed = RuntimeScriptInputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Invalid script input' }, { status: 400 });
  return inbox.deliver(parsed.data) ? Response.json({ delivered: true }) : Response.json({ error: 'No step of a run here waits for that answer' }, { status: 409 });
}
/** Gives the account a login the run unlocks for its person (`runtime.script.unlock`); it answers whose it is and until
 * when, and refuses one it may not keep. */
export type ScriptUnlocks = (attachment: CheckoutLease, attemptId: string, login: { readonly name: string; readonly values: Record<string, string>; readonly expiresAt: string }) => Promise<RuntimeScriptUnlocked>;


/** How a run asks: the account's answers (`inbox`), what it tells the account (`report`), and how long a step waits for
 * an answer (`ttlMs`; `SECURE_INPUT_TTL_MS`, as long as the page takes one). */
export interface ScriptPrompts {
  readonly inbox: ScriptInputInbox;
  readonly report: (attachment: CheckoutLease, attemptId: string, event: ScriptPromptEvent) => Promise<void>;
  readonly ttlMs?: number;
}

/** `delivered`: every secret value this machine delivered to a command, for `redactKnown`; this run's secrets, prompt
 * answers and unlocked logins join it. `unlock`: how a login reaches the account. `prompts`: how the run asks a person.
 * `signIns`: how a sign-in's link gets its card. `pickedUp`:
 * the run's process was started before GitSpace restarted, and is attached to. */
export type ApprovedScriptOptions = Pick<BashCommandOptions, 'runCommand' | 'environmentRevision'> & { readonly secrets: ScriptSecrets; readonly unlock: ScriptUnlocks; readonly delivered: Set<string>; readonly prompts: ScriptPrompts; readonly signIns?: Pick<SignIns, 'promptLink' | 'linkPrompts'>; readonly pickedUp?: boolean };

/** Stands for the output of a run whose prompts' answers can no longer be redacted. */
const OUTPUT_LEFT_OUT = '[Output left out: GitSpace restarted during this run and no longer knows what a person typed into it]\n';

/** What `gitspace` prints for any other command inside an approved script (Q-V13). */
export const SCRIPT_SHIM_REFUSAL = 'gitspace: inside an approved script only `gitspace prompt NAME`, `gitspace prompt-link NAME` and `gitspace unlock NAME` work; outside approved scripts, use the gitspace CLI';

/** The run's `gitspace` command: one request over the run's socket, the answer printed to its own stdout (the script's
 * `$(…)`, never the run's output unless the script prints it) and exit 0; a refusal printed to stderr with its exit
 * code. `prompt-link` reads the command piped into it until it prints a link, asks with that text, and finishes when the
 * person says they are done or the command ends. `unlock` sends all that is piped into it, and prints whose login it is
 * and until when. */
const SHIM = `import { connect } from 'node:net';
const [command, name] = process.argv.slice(2);
const fail = (text, code) => { process.stderr.write(text + '\\n'); process.exit(code); };
if (!['prompt', 'prompt-link', 'unlock'].includes(command) || !name) fail(${JSON.stringify(SCRIPT_SHIM_REFUSAL)}, 2);
const socket = connect(process.env.GITSPACE_SCRIPT_PROMPT_SOCKET);
socket.setEncoding('utf8');
let reply = '';
socket.on('data', chunk => {
  reply += chunk;
  const end = reply.indexOf('\\n');
  if (end < 0) return;
  const answer = JSON.parse(reply.slice(0, end));
  socket.destroy();
  if (typeof answer.value === 'string') { process.stdout.write(answer.value, () => process.exit(0)); return; }
  fail('gitspace: ' + answer.error, answer.exit);
});
socket.on('error', () => fail('gitspace: this run can no longer ask anything', 1));
const send = message => socket.write(JSON.stringify(message) + '\\n');
if (command === 'prompt') send({ op: 'prompt', name });
else if (command === 'unlock') {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { text += chunk; if (text.length > 262144) fail('gitspace: more was piped into gitspace unlock than a login holds', 2); });
  process.stdin.on('end', () => send({ op: 'unlock', name, text }));
} else {
  let text = '';
  let asked = false;
  let timer;
  const ask = () => { if (!asked) { asked = true; send({ op: 'prompt-link', name, text: text.slice(0, 8192) }); } };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    text += chunk;
    if (!asked && timer === undefined && /https?:\\/\\//u.test(text)) timer = setTimeout(ask, 250);
  });
  process.stdin.on('end', () => {
    if (!/https?:\\/\\//u.test(text)) fail(name + ': the command piped into gitspace prompt-link printed no link', 2);
    clearTimeout(timer);
    ask();
    send({ op: 'done' });
  });
}
`;

const ShimRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('prompt'), name: z.string() }),
  z.object({ op: z.literal('prompt-link'), name: z.string(), text: z.string() }),
  z.object({ op: z.literal('unlock'), name: z.string(), text: z.string() }),
  z.object({ op: z.literal('done') }),
]);
type Unlock = NonNullable<z.output<typeof RuntimeScriptDispatchArgumentsSchema>['unlocks']>[number];
/** The declared variables among the `VARIABLE=value` lines (`export ` before one, and quotes around its value, are left
 * out) piped into `gitspace unlock`, and when the login ends, or what is missing. `secret` is told every value there but
 * that time, before anything else happens. An error names variables, never a value. */
export function unlockValues(text: string, { name, variables, until }: Unlock, secret: (value: string) => void): { values: Record<string, string>; expiresAt: string } | { error: string } {
  const given = new Map(Array.from(text.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)=(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\r\n]*))[ \t]*\r?$/gmu), match => [match[1] ?? '', match[2] ?? match[3] ?? match[4] ?? '']));
  for (const [variable, value] of given) if (variable !== until) secret(value);
  const missing = [...variables, until].filter(variable => !given.get(variable));
  if (missing.length > 0) return { error: `${name} isn’t unlocked: what was piped into gitspace unlock has no ${missing.join(', ')}` };
  const ends = given.get(until) ?? '';
  const at = new Date(/^\d{10}$/u.test(ends) ? Number(ends) * 1_000 : ends);
  if (Number.isNaN(at.getTime())) return { error: `${name} isn’t unlocked: ${until} isn’t a time GitSpace can read` };
  return { values: Object.fromEntries(variables.map(variable => [variable, given.get(variable) ?? ''])), expiresAt: at.toISOString() };
}


/** The page and code a device-flow command printed: its first http(s) link, and a code shown after "code" or as
 * `XXXX-XXXX`, if any. */
export function promptLink(text: string): RuntimeScriptPromptLink | null {
  const url = /https?:\/\/[^\s"'<>]+/u.exec(text)?.[0];
  if (url === undefined || URL.parse(url) === null) return null;
  const code = /\bcode\b[^A-Za-z0-9]{0,4}([A-Za-z0-9][A-Za-z0-9-]{3,31})/iu.exec(text)?.[1] ?? /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/u.exec(text)?.[1] ?? null;
  return { url, code };
}

/**
 * Serves one run's prompts on `socketPath`. A name the version doesn't declare, or asked the wrong way (`prompt-link`
 * for anything but a link prompt), is refused with exit 2. Each prompt the shim asks is one step: the account is told
 * (`ask`), then the step waits up to `ttlMs` for the account's answer. An answer is joined to `delivered` (redacted
 * from anything printed later) and written only to the asking command; a decline, the deadline or an ask the account
 * refused ends the run with why (`stop`), and the deadline is reported (`expired`). A link prompt also finishes when its
 * command ends (`done`), and asks nobody when the link's own card stands (`SignIns.promptLink`). A login the version
 * declares (`unlock`) goes to the account once its values are in `delivered`; the command is told whose it is and until
 * when, or why not.
 */
async function servePrompts(input: { socketPath: string; dispatch: RuntimeToolDispatch; local: LocalAttachment; runId: string; label: string; declared: ReadonlyArray<{ name: string; kind: string }>; unlocks: readonly Unlock[]; options: ApprovedScriptOptions; stop: (reason: string) => void }): Promise<() => Promise<void>> {
  const { prompts } = input.options;
  const ttlMs = prompts.ttlMs ?? SECURE_INPUT_TTL_MS;
  let steps = 0;
  const report = (event: ScriptPromptEvent) => prompts.report(input.local.attachment, input.dispatch.attemptId, event);
  // Closing the server (the run ended) ends every step still waiting, unreported.
  const closing = new AbortController();
  const handle = (socket: Socket) => {
    const reply = (message: { value: string } | { error: string; exit: number }) => { if (!socket.destroyed) socket.end(`${JSON.stringify(message)}\n`); };
    let buffer = '';
    // A link prompt's command ended (`done` from the shim).
    const finished = Promise.withResolvers<'done'>();
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.on('data', chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const parsed = ShimRequestSchema.safeParse((() => { try { return JSON.parse(line); } catch { return null; } })());
        if (!parsed.success) { reply({ error: 'GitSpace could not read that request', exit: 2 }); return; }
        const request = parsed.data;
        if (request.op === 'done') { finished.resolve('done'); continue; }
        if (request.op === 'unlock') {
          const unlock = input.unlocks.find(entry => entry.name === request.name);
          if (!unlock) { reply({ error: `${input.label} doesn’t say it unlocks ${request.name}, so GitSpace won’t`, exit: 2 }); return; }
          const read = unlockValues(request.text, unlock, value => input.options.delivered.add(value));
          if ('error' in read) { reply({ error: read.error, exit: 2 }); return; }
          void input.options.unlock(input.local.attachment, input.dispatch.attemptId, { name: unlock.name, ...read }).then(
            ({ person, expiresAt }) => reply({ value: `${unlock.name} is unlocked for ${person} until ${new Date(expiresAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })}\n` }),
            (error: unknown) => reply({ error: error instanceof Error ? error.message : String(error), exit: 1 }));
          return;
        }
        const prompt = input.declared.find(entry => entry.name === request.name);
        if (!prompt) { reply({ error: `${request.name} is not a prompt ${input.label} declares, so GitSpace won’t ask it`, exit: 2 }); return; }
        if ((prompt.kind === 'link') !== (request.op === 'prompt-link')) {
          reply({ error: prompt.kind === 'link' ? `${prompt.name} is a link prompt: pipe the command that prints its link into gitspace prompt-link ${prompt.name}` : `${prompt.name} is asked with gitspace prompt ${prompt.name}`, exit: 2 });
          return;
        }
        const link = request.op === 'prompt-link' ? promptLink(request.text) : null;
        if (request.op === 'prompt-link' && link === null) { reply({ error: `${prompt.name}: the command printed no link GitSpace can open`, exit: 2 }); return; }
        const step = steps++;
        const token = randomBytes(32).toString('base64url');
        const waiting = prompts.inbox.wait(input.runId, step, token);
        void (async () => {
          try {
            if (link !== null && await input.options.signIns?.promptLink(input.local, input.dispatch.attemptId, link.url)) {
              if (!closing.signal.aborted) await Promise.race([finished.promise, once(closing.signal, 'abort')]);
              reply({ value: '' });
              return;
            }
            await report({ event: 'ask', step, name: prompt.name, link, token });
            const ended = Promise.withResolvers<'expired' | 'closed'>();
            AbortSignal.timeout(ttlMs).addEventListener('abort', () => ended.resolve('expired'), { once: true });
            if (closing.signal.aborted) ended.resolve('closed');
            closing.signal.addEventListener('abort', () => ended.resolve('closed'), { once: true });
            const outcome = await Promise.race([waiting.answer, ended.promise, finished.promise]);
            if (outcome === 'closed') return;
            if (outcome === 'expired') {
              const reason = `nobody answered ${prompt.name} in time`;
              await report({ event: 'expired', step }).catch(() => undefined);
              reply({ error: reason, exit: 1 });
              input.stop(reason);
            } else if (outcome === 'done') {
              reply({ value: '' });
              await report({ event: 'done', step }).catch(() => undefined);
            } else if ('declined' in outcome) {
              const reason = `${prompt.name}: ${outcome.declined}`;
              reply({ error: reason, exit: 1 });
              input.stop(reason);
            } else {
              if (prompt.kind !== 'link') input.options.delivered.add(outcome.value);
              reply({ value: prompt.kind === 'link' ? '' : outcome.value });
            }
          } catch (error) {
            // The ask never reached a person: the command fails with why, and so does the run, so a script that ignores
            // the command's exit status doesn't go on with an empty answer.
            const reason = `GitSpace could not ask for ${prompt.name}: ${error instanceof Error ? error.message : String(error)}`;
            reply({ error: reason, exit: 2 });
            input.stop(reason);
          } finally {
            waiting.cancel();
          }
        })();
      }
    });
  };
  const server = createServer(handle);
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(input.socketPath, listening.resolve);
  await listening.promise;
  return () => {
    closing.abort();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    return closed.promise;
  };
}

/** Refuses to run `args` when a file of the working copy it runs no longer holds what was approved, naming it: whoever
 * approved the version read what each file held. */
async function checkScriptFiles(args: z.output<typeof RuntimeScriptDispatchArgumentsSchema>, rootPath: string): Promise<void> {
  for (const { path, hash } of args.files ?? []) {
    const from = args.cwd ?? '.';
    const bytes = await readFile(await machineFilePath(rootPath, join(from, path))).catch(() => null);
    if (bytes !== null && await scriptFileHash(Uint8Array.from(bytes)) === hash) continue;
    throw new Error(`${args.name} v${args.n} did not run: ${path} ${bytes === null ? `isn’t in ${from === '.' ? 'the working copy' : from}` : 'changed since a person approved the script'}. Put it back as it was, or submit the script again, so a person can read what it holds now`);
  }
}

/** Runs a `script` dispatch: refuses a body whose hash isn't the approved version's, and a file it runs that changed
 * since (`checkScriptFiles`, before the secrets are pulled and again as it starts), then runs it with
 * `bash --noprofile --norc` from a private directory removed afterwards, in the dispatch's `cwd`, its environment the
 * checkout's plus the typed inputs, the run's secrets, the run's `gitspace` command first on `PATH` and its socket
 * (`GITSPACE_SCRIPT_PROMPT_SOCKET`). A prompt declined, not answered in time or refused by the account stops the run,
 * which fails with why.
 * Answers "Ran <name> v<n> #<hash>", the exit code and the output with every delivered value redacted. A run picked up
 * after a restart answers the same once its process ends, without the output if a person was asked: their answers are
 * known only to the process that asked. */
export async function runApprovedScript(dispatch: RuntimeToolDispatch, local: LocalAttachment, signal: AbortSignal, options: ApprovedScriptOptions): Promise<ExecutorContent> {
  const args = RuntimeScriptDispatchArgumentsSchema.parse(dispatch.args);
  const short = args.contentHash.slice('sha256:'.length, 'sha256:'.length + 7);
  if (await scriptContentHash(args.body) !== args.contentHash) {
    throw new Error(`${args.name} v${args.n} did not run: its body is not the approved version's (#${short})`);
  }
  // It was checked when it started, and may have changed those files itself since.
  if (!options.pickedUp) await checkScriptFiles(args, local.rootPath);
  const secrets = await options.secrets(local.attachment, dispatch.attemptId);
  for (const value of Object.values(secrets)) options.delivered.add(value);
  const directory = await mkdtemp(join(tmpdir(), 'gitspace-script-'));
  const stopped = new AbortController();
  let stopReason: string | null = null;
  let closePrompts: (() => Promise<void>) | null = null;
  try {
    const file = join(directory, `${args.name}.sh`);
    await writeFile(file, args.body, { mode: 0o600 });
    const bin = join(directory, 'bin');
    await mkdir(bin, { mode: 0o700 });
    const shim = join(directory, 'gitspace-prompt.mjs');
    await writeFile(shim, SHIM, { mode: 0o600 });
    await writeFile(join(bin, 'gitspace'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shim)} "$@"\n`, { mode: 0o700 });
    const socketPath = join(directory, 'prompt.sock');
    closePrompts = await servePrompts({
      socketPath, dispatch, local, runId: args.runId, label: `${args.name} v${args.n}`, declared: args.prompts ?? [], unlocks: args.unlocks ?? [], options,
      stop: reason => { stopReason ??= reason; stopped.abort(new Error(reason)); },
    });
    if (args.prompts?.some(({ kind }) => kind === 'link')) options.signIns?.linkPrompts.add(dispatch.attemptId);
    let content: ExecutorContent;
    try {
      if (!options.pickedUp) await checkScriptFiles(args, local.rootPath);
      content = await runCheckoutBash(dispatch, local, AbortSignal.any([signal, stopped.signal]), { args: ['--noprofile', '--norc', file], cwd: args.cwd, timeoutMs: undefined }, {
        runCommand: options.runCommand, environmentRevision: options.environmentRevision,
        // Git in the script pushes as the person it runs as, on a team machine, while they hold the workspace.
        environment: async checkout => ({ ...checkout, ...args.inputs, ...secrets, PATH: `${bin}:${checkout.PATH ?? ''}`, GITSPACE_SCRIPT_PROMPT_SOCKET: socketPath, ...dispatch.principal ? gitPersonEnvironment({ principalId: dispatch.principal.principalId }) : {} }),
        redact: output => options.pickedUp && args.prompts?.length ? OUTPUT_LEFT_OUT : redactKnown(output, options.delivered),
      });
    } catch (error) {
      if (stopReason !== null) throw new Error(`${args.name} v${args.n} stopped: ${stopReason}`);
      throw error;
    }
    if (stopReason !== null) throw new Error(`${args.name} v${args.n} stopped: ${stopReason}`);
    return content.map(item => item.type === 'text' ? { ...item, text: `Ran ${args.name} v${args.n} #${short}\n${item.text}` } : item);
  } finally {
    options.signIns?.linkPrompts.delete(dispatch.attemptId);
    await closePrompts?.();
    await rm(directory, { recursive: true, force: true });
  }
}
