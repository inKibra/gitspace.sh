// Signing in from a workspace, on the machine (`@gitspace/protocol-runtime/sign-in`). A command here has no browser: what
// a tool would open one with is a helper of GitSpace's, which hands the link to this file. The account asks the person
// whose command it is, and sends the address their browser came back to here, for the program that waits at it.
//
// A command and a terminal carry a pass (`GITSPACE_SIGN_IN`) that says which they are, signed with the machine's key: a
// name in their environment alone could be anyone's. A program without a pass is asked for nobody and opens nothing.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { MachineSignInInputSchema, MachineSignInReplySchema, MachineSignInSchema, signInLink, SignInSourceSchema, type MachineSignIn, type MachineSignInOutcome, type SignInSource } from '@gitspace/protocol-runtime';
import { SIGN_IN_ENV, SupervisorRequestError, type DaemonBrokerClient } from '@gitspace/supervisor';
import type { LocalAttachment } from '@gitspace/runtime-machine';
import type { CloudRuntimeClient } from './cloud-runtime-client.js';

const PassSchema = z.strictObject({ workspaceId: z.string().min(1), source: SignInSourceSchema });
type Pass = z.infer<typeof PassSchema>;

/** The names tools open a browser with; `gitspace-browser` is `BROWSER`. */
const NAMES = ['gitspace-browser', 'xdg-open', 'open', 'wslview', 'sensible-browser', 'x-www-browser'];
// Asked for anything but an https page (a dev server's `http://localhost:3000`, a Mac's `open` for a file), a helper runs
// the system's program of its name, and `gitspace-browser` the one that opens links there, as if neither it nor `BROWSER`
// were set: a tool that found `BROWSER` names it to a Mac's `open` as an app (`-a`), and `xdg-open` runs `BROWSER` in
// turn. The pass goes in on stdin, so no process list shows it, and it is asked from the socket's own folder, since the
// whole path may be too long for a socket's address. `ps` names the program that asked, past openers' own
// scripts. It all runs as the command's own, with the command's `PATH`: GitSpace itself never runs a helper.
const HELPER = `#!/bin/sh
here=\${0%/*}
name=\${0##*/}
url=
for argument do case $argument in https://*) url=$argument;; esac; done
if [ -z "$url" ]; then
  others=
  IFS=:
  for folder in $PATH; do [ "$folder" = "$here" ] || others=$others\${others:+:}$folder; done
  unset IFS
  PATH=$others
  export PATH
  case \${BROWSER-} in *gitspace-browser) unset BROWSER;; esac
  left=$#
  while [ "$left" -gt 0 ]; do
    argument=$1
    shift
    left=$((left - 1))
    if [ "$argument" = -a ] && [ "$left" -gt 0 ]; then
      case $1 in *gitspace-browser) shift; left=$((left - 1)); continue;; esac
    fi
    set -- "$@" "$argument"
  done
  [ "$name" = gitspace-browser ] && { [ "$(uname)" = Darwin ] && name=open || name='xdg-open wslview sensible-browser x-www-browser'; }
  for system in $name; do command -v "$system" >/dev/null 2>&1 && exec "$system" "$@"; done
  echo 'GitSpace opens https pages only, and nothing on this computer opens the rest' >&2
  exit 1
fi
asking=$PPID
program=
for step in 1 2 3; do
  program=$(ps -o args= -p "$asking" 2>/dev/null) || break
  case $program in
    *xdg-open*|*sensible-browser*) asking=$(ps -o ppid= -p "$asking" 2>/dev/null | tr -d ' ');;
    *) break;;
  esac
done
answer=$(cd "$here" && printf 'header = "authorization: Bearer %s"\\n' "\${${SIGN_IN_ENV}:-none}" | curl --config - --silent --show-error --noproxy '*' --unix-socket sign-in.sock --write-out ' %{http_code}' --data-urlencode "url=$url" --data-urlencode "program=$program" http://localhost/) || exit 1
[ "\${answer##* }" = 200 ] && exit 0
printf 'GitSpace: %s\\n' "\${answer% *}" >&2
exit 1
`;

const RUNNERS = /^(?:node|bun|deno|python[\d.]*|ruby[\d.]*|sh|bash|zsh|npx|npm|env)$/u;
/** The name a person knows the program by whose command line is `line`: past the runtime or shell it runs in, the
 * package it is installed as, or its file without folder and extension. Null for none that reads like a name. */
export function programName(line: string): string | null {
  const words = line.trim().split(/\s+/u);
  const program = words.find((word, index) => !word.startsWith('-') && !(RUNNERS.test(basename(word)) && words.length > index + 1)) ?? '';
  const name = /.*\/node_modules\/((?:@[^/]+\/)?[^/.][^/]*)\//u.exec(program)?.[1] ?? basename(program).replace(/\.(?:c|m)?(?:js|ts|py|rb|sh)$/u, '');
  return /^[\w@/.+-]{1,60}$/u.test(name) ? name : null;
}

/** `folder`: where the helpers are, first on every command's `PATH`; `keyFile`: what signs passes, where no command looks. */
export interface SignInOptions {
  readonly folder: string;
  readonly keyFile: string;
  readonly cloud: Pick<CloudRuntimeClient, 'call'>;
  readonly checkouts: () => readonly LocalAttachment[];
  readonly brokerOf: (rootPath: string) => Promise<Pick<DaemonBrokerClient, 'request'>>;
}

/** Sign-ins whose helpers are answered at `socket` until they are closed. */
export type OpenSignIns = SignIns & { readonly socket: string; close(): Promise<void> };

export class SignIns {
  /** Everything secret this machine handed to a command, the addresses below included: their text is taken out of what
   * commands print (`redactKnown`). */
  readonly delivered = new Set<string>();
  /** The commands whose person was asked, by attempt: the account knows how it went. */
  private readonly asked = new Set<string>();
  /** The approved scripts, by attempt, that ask for pages with `prompt-link`: a page whose answer doesn't come back by
   * itself is theirs, since they show its code beside it. */
  readonly linkPrompts = new Set<string>();
  private constructor(private readonly options: SignInOptions, private readonly key: Buffer) {}

  /** Puts the helpers in the folder and answers them there. The key stays, so a terminal's pass outlives a restart. */
  static async open(options: SignInOptions): Promise<OpenSignIns> {
    const { folder, keyFile } = options;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await chmod(folder, 0o700);
    let key = await readFile(keyFile).catch(() => null);
    if (key?.length !== 32) {
      key = randomBytes(32);
      await writeFile(`${keyFile}.next`, key, { mode: 0o600 });
      await rename(`${keyFile}.next`, keyFile);
    }
    for (const name of NAMES) {
      await writeFile(join(folder, `${name}.next`), HELPER, { mode: 0o700 });
      await rename(join(folder, `${name}.next`), join(folder, name));
    }
    const signIns = new SignIns(options, key);
    const socket = join(folder, 'sign-in.sock');
    await rm(socket, { force: true });
    const server = createServer((request, response) => {
      void signIns.asks(request).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'sign_in_failed', message: error instanceof Error ? error.message : String(error) }));
        return 'GitSpace could not ask anybody to open the page';
      }).then(refused => { response.writeHead(refused === null ? 200 : 403, { 'content-type': 'text/plain' }).end(refused ?? ''); });
    });
    server.listen(socket);
    await once(server, 'listening');
    await chmod(socket, 0o600);
    return Object.assign(signIns, { socket, close: async () => { server.close(); await once(server, 'close'); } });
  }

  /** The environment that lets `source` in `workspaceId` ask its person. */
  pass(workspaceId: string, source: SignInSource): Record<string, string> {
    const body = Buffer.from(JSON.stringify({ workspaceId, source } satisfies Pass)).toString('base64url');
    return { [SIGN_IN_ENV]: `${body}.${this.signature(body).toString('base64url')}` };
  }

  private signature(body: string): Buffer { return createHmac('sha256', this.key).update(body).digest(); }

  private passOf(request: IncomingMessage): Pass | null {
    const [body = '', signature = ''] = (request.headers.authorization ?? '').replace(/^Bearer /u, '').split('.');
    const given = Buffer.from(signature, 'base64url'), expected = this.signature(body);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return PassSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString()));
  }

  private checkout(workspaceId: string): LocalAttachment | null {
    return this.options.checkouts().filter(local => local.attachment.workspaceId === workspaceId && local.attachment.state === 'ready').toSorted((left, right) => right.attachment.generation - left.attachment.generation)[0] ?? null;
  }

  /** A helper's request; null once somebody is asked, else why nobody is. */
  private async asks(request: IncomingMessage): Promise<string | null> {
    let body = '';
    for await (const chunk of request) {
      body += String(chunk);
      if (body.length > 64 * 1024) return 'that link is too long';
    }
    const pass = this.passOf(request);
    if (pass === null) return 'nobody to ask here, so no page was opened';
    const local = this.checkout(pass.workspaceId);
    if (local === null) return 'this computer no longer holds the workspace';
    const form = new URLSearchParams(body);
    return this.ask(local, pass.source, (form.get('url') ?? '').trim(), programName(form.get('program') ?? ''));
  }

  /** Asks whose `source` it is to open `url`; null once a card stands, else why none does. */
  private async ask(local: LocalAttachment, source: SignInSource, url: string, program: string | null): Promise<string | null> {
    if (source.kind === 'command' && this.linkPrompts.has(source.attemptId) && signInLink(url)?.way.kind === 'none') return 'the script that runs it asks for such a page itself';
    const { projectId, workspaceId, machineId, attachmentId, generation } = local.attachment;
    const input = MachineSignInInputSchema.safeParse({ projectId, workspaceId, machineId, attachmentId, generation, event: 'ask', source, url, program });
    if (!input.success) return 'that is not a link it can open';
    const reply = await this.options.cloud.call('runtime.signIn', input.data, MachineSignInReplySchema);
    if ('refused' in reply) return reply.refused;
    if (source.kind === 'command') this.asked.add(source.attemptId);
    return null;
  }

  /** An approved script's `prompt-link` was given `url`: whether its person has a card that brings the page's answer
   * back, the one the command got itself if it asked too. The prompt then asks nobody, and waits for the command. */
  async promptLink(local: LocalAttachment, attemptId: string, url: string): Promise<boolean> {
    const link = signInLink(url);
    return link !== null && link.way.kind !== 'none' && await this.ask(local, { kind: 'command', attemptId }, url, null) === null;
  }

  /** The command sent as `attemptId` ended: its open card goes, and its agent reads how its sign-ins went. */
  async ended(local: LocalAttachment, attemptId: string): Promise<string[]> {
    if (!this.asked.delete(attemptId)) return [];
    const { projectId, workspaceId, machineId, attachmentId, generation } = local.attachment;
    const input = MachineSignInInputSchema.parse({ projectId, workspaceId, machineId, attachmentId, generation, event: 'ended', source: { kind: 'command', attemptId } });
    const reply = await this.options.cloud.call('runtime.signIn', input, MachineSignInReplySchema).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'sign_in_end_unreported', message: error instanceof Error ? error.message : String(error) }));
      return null;
    });
    return reply !== null && 'ended' in reply ? reply.ended : [];
  }

  /** Answers the account (`MACHINE_SIGN_IN_PATH`). Neither the request nor its path is ever logged. */
  async serve(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const input = MachineSignInSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) return Response.json({ error: 'Invalid sign-in' }, { status: 400 });
    return Response.json(await this.hand(input.data));
  }

  private async hand({ workspaceId, address, path, form }: MachineSignIn): Promise<MachineSignInOutcome> {
    const local = this.checkout(workspaceId);
    if (local === null) return { outcome: 'gone' };
    // The code, as the browser sent it and as the tool reads it; the rest of the answer says nothing secret.
    if (path !== null) for (const values of [path.slice(path.indexOf('?') + 1), form ?? '']) for (const code of ['code', 'token', 'id_token', 'access_token'].flatMap(name => new URLSearchParams(values).getAll(name))) this.delivered.add(code).add(encodeURIComponent(code));
    const broker = await this.options.brokerOf(local.rootPath);
    const reply = await broker.request({ op: 'loopback', host: address.host, port: address.port, ...path === null ? {} : { path }, ...form === null ? {} : { form } }).catch((error: unknown) => {
      // A broker from before this request refuses its name.
      if (error instanceof SupervisorRequestError && error.message.includes('"op"')) return null;
      throw error;
    });
    if (reply?.op !== 'loopback') return { outcome: 'restart' };
    switch (reply.outcome) {
      case 'listening': return { outcome: 'waiting' };
      case 'nobody': return { outcome: 'gone' };
      case 'elsewhere': case 'silent': return { outcome: reply.outcome };
      case 'taken': return { outcome: 'taken', ok: reply.status !== null && reply.status < 400 };
    }
  }
}
