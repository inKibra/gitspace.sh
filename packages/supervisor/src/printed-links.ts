// Some tools only print their sign-in link. When a printed link's page answers on this computer's own address, and the
// program that printed it, or one it started, listens there, the broker asks for the link as GitSpace's helper does
// (`sign-in.ts` in account-machine): with the process's own pass, at the socket the machine named when it started the
// broker. It starts nothing for that but `/bin/ps` and `curl`, and nothing the process sets but its pass is used. A link
// in a file or a log makes no card, since nothing there waits for it. A link broken over several lines is missed.
import { execFile } from 'node:child_process';
import { basename, dirname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { listenersUnder, programAt } from './loopback.js';
import { LoopbackAddressSchema, type LoopbackAddress } from './protocol.js';

const exec = promisify(execFile);
/** Tools print their link just before or just after they listen: the waits before each look whether one does. */
const LOOK_AFTER_MS = [0, 1_000, 5_000];
const ASK_MS = 30_000;
const LINK_MAX = 8192;
/** A link in text: up to white space, a control character (a terminal's colours, the end of a hyperlink) or a quote. */
const LINK = /https:\/\/[^\p{Cc}\s"'<>`]+/gu;

/** The address on this computer that `link`'s page answers on, if it is a sign-in's that names one. */
function answersOn(link: string): LoopbackAddress | null {
  const back = URL.parse(link)?.searchParams.getAll('redirect_uri') ?? [], url = back.length === 1 ? URL.parse(back[0] ?? '') : null;
  return url?.protocol === 'http:' ? LoopbackAddressSchema.safeParse({ host: url.hostname, port: Number(url.port) }).data ?? null : null;
}

/** What one process prints. `socket`: where the machine takes sign-ins; `pass`: the process's own (`SIGN_IN_ENV`), which
 * is only sent there; `pid`: the process, once it runs. */
export class PrintedLinks {
  /** The end of what was printed, back to the last white space: a link may come in pieces. */
  private rest = '';
  private readonly seen = new Set<string>();
  private readonly ended = new AbortController();
  constructor(private readonly socket: string, private readonly pass: string, private readonly pid: () => number | null) {}

  push(printed: string): void {
    const text = this.rest + printed;
    let end = text.length;
    while (end > 0 && text.charCodeAt(end - 1) > 32) end--;
    this.rest = text.length - end > LINK_MAX ? '' : text.slice(end);
    // Most output has no such link, and this runs for all of it.
    if (!text.includes('redirect_uri=')) return;
    for (const [found] of text.slice(0, end).matchAll(LINK)) {
      const link = found.replace(/[.,;:!?)\]}]+$/u, ''), address = link.length > LINK_MAX || this.seen.has(link) ? null : answersOn(link);
      if (address === null) continue;
      this.seen.add(link);
      void this.open(link, address).catch((error: unknown) => {
        if (!this.ended.signal.aborted) console.error(JSON.stringify({ event: 'printed_link_failed', message: error instanceof Error ? error.message : String(error) }));
      });
    }
  }

  private async open(link: string, address: LoopbackAddress): Promise<void> {
    for (const delay of LOOK_AFTER_MS) {
      await wait(delay, undefined, { ref: false, signal: this.ended.signal });
      const pid = this.pid(), program = pid === null ? null : await programAt(address, listenersUnder([pid]));
      if (program === null) continue;
      // Without the program's name the card says "This command".
      const { stdout } = await exec('/bin/ps', ['-o', 'args=', '-p', String(program)]).catch(() => ({ stdout: '' }));
      return this.ask(link, stdout.trim());
    }
  }

  /** How that goes is not said: the program printed its link, and waits whether a card stands or not. `curl` asks from the
   * socket's own folder, as the helper does, since the whole path may be too long for a socket's address. The pass goes
   * in on stdin with the rest, so no process list shows it. */
  private ask(url: string, program: string): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const asking = execFile('curl', ['-q', '--config', '-'], { cwd: dirname(this.socket), signal: this.ended.signal, timeout: ASK_MS }, error => { if (error) reject(error); else resolve(); });
    const options = [['header', `authorization: Bearer ${this.pass}`], ['data-urlencode', `url=${url}`], ['data-urlencode', `program=${program}`], ['unix-socket', basename(this.socket)], ['noproxy', '*'], ['url', 'http://localhost/']] as const;
    asking.stdin?.on('error', () => undefined).end(`silent\n${options.map(([name, value]) => `${name} = "${value.replace(/\p{Cc}/gu, ' ').replace(/["\\]/gu, '\\$&')}"\n`).join('')}`);
    return promise;
  }

  /** Its process ended. */
  close(): void { this.ended.abort(); }
}
