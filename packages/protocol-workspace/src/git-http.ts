/**
 * Git's smart HTTP as both pushers to Artifacts speak it: the cloud (a Worker, `runtime-workspace-do`) and the machine
 * (`account-machine`), which relays a pack a workspace's own git wrote without opening it.
 */

/** Credentials for Git over HTTPS: Artifacts takes a bearer token; GitHub takes an installation token as Basic
 * `x-access-token:<token>`. Null reads a public remote. */
export type GitHttpAuth = { kind: 'bearer'; token: string } | { kind: 'basic'; username: string; password: string };
export interface GitFetch { (input: string, init?: RequestInit): Promise<Response> }

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** The commit of a ref that is not there. */
export const NO_COMMIT = '0'.repeat(40);
const COMMIT = /^[0-9a-f]{40}$/u;

/** Credentials travel only in headers, on every request of a transfer; never in the remote URL, which must be a
 * plain HTTPS repository root. */
export function gitRemote(url: string): URL {
  const remote = new URL(url);
  if (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash) throw new Error('Invalid Artifacts Git remote');
  return remote;
}

/** The request headers carrying Git HTTP credentials; none for a public remote. */
export function gitAuthorizationHeaders(auth: GitHttpAuth | null): Record<string, string> {
  if (auth === null) return {};
  if (auth.kind === 'bearer') return { Authorization: `Bearer ${auth.token}` };
  // RFC 7617: the user-pass is UTF-8 octets; btoa encodes one octet per character.
  return { Authorization: `Basic ${btoa(String.fromCharCode(...encoder.encode(`${auth.username}:${auth.password}`)))}` };
}

export function gitPacket(text: string): Uint8Array {
  const bytes = encoder.encode(text);
  return encoder.encode((bytes.length + 4).toString(16).padStart(4, '0') + text);
}
/** The text of each packet in `bytes`, without the flushes between them. */
export function gitPackets(bytes: Uint8Array): string[] {
  const result: string[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const prefix = decoder.decode(bytes.subarray(offset, offset + 4));
    if (!/^[0-9a-f]{4}$/u.test(prefix)) throw new Error('Invalid Git packet header');
    const size = Number.parseInt(prefix, 16);
    offset += 4;
    if (size <= 2) continue;
    if (size < 4 || offset + size - 4 > bytes.length) throw new Error('Truncated Git packet');
    result.push(decoder.decode(bytes.subarray(offset, offset + size - 4)));
    offset += size - 4;
  }
  return result;
}
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}

/** A remote answered a push with an HTTP failure. */
export class GitHttpError extends Error {
  constructor(readonly step: 'advertisement' | 'push', readonly status: number, readonly reason: string) {
    // As git words them, which `artifactsPushRefusal` and callers renewing a lease read.
    super(`${step === 'push' ? `RPC failed; HTTP ${status}: ` : ''}The requested URL returned error: ${status}${reason ? `: ${reason}` : ''}`);
    this.name = 'GitHttpError';
  }
}
async function failure(step: 'advertisement' | 'push', response: Response): Promise<GitHttpError> {
  return new GitHttpError(step, response.status, await response.text().then(text => text.trim().slice(0, 500), () => ''));
}

export interface GitPushRemote { readonly remote: string; readonly auth: GitHttpAuth; readonly signal?: AbortSignal }
/** What a remote says before a push: its refs, and what its receive-pack can do. */
export interface GitPushAdvertisement { readonly refs: ReadonlyMap<string, string>; readonly capabilities: readonly string[] }

export async function readPushAdvertisement({ remote, auth, signal }: GitPushRemote, request: GitFetch): Promise<GitPushAdvertisement> {
  const response = await request(`${gitRemote(remote).href.replace(/\/$/u, '')}/info/refs?service=git-receive-pack`, { headers: gitAuthorizationHeaders(auth), signal, redirect: 'manual' });
  if (!response.ok) throw await failure('advertisement', response);
  const refs = new Map<string, string>();
  let capabilities: string[] = [];
  for (const line of gitPackets(new Uint8Array(await response.arrayBuffer()))) {
    if (line.startsWith('#')) continue;
    const [reference = '', offered] = line.trimEnd().split('\0');
    if (offered !== undefined) capabilities = offered.split(' ').filter(Boolean);
    const [commit = '', ref = ''] = reference.split(' ');
    if (COMMIT.test(commit) && ref.startsWith('refs/')) refs.set(ref, commit);
  }
  return { refs, capabilities };
}

/** One ref a push moves: from the commit the remote advertised for it to another; `NO_COMMIT` where it isn't there. */
export interface GitRefUpdate { readonly ref: string; readonly from: string; readonly to: string }

/** A body up to this size is sent with its length; a longer one in chunks, as git sends it. */
const WHOLE_BODY_BYTES = 1024 * 1024;

/** The capability by which a remote's own words (a hook's, a limit's) reach the pusher beside its report. */
const SIDE_BAND = 'side-band-64k';

/** What a remote answered a push: its report's lines, and what it said besides. */
function readPushAnswer(answer: Uint8Array, banded: boolean): { said: string[]; status: string[] } {
  if (!banded) return { said: [], status: gitPackets(answer).map(line => line.trimEnd()) };
  // Each packet's first byte names its band: 1 the report, itself packets, 2 what the remote prints, 3 why it gave up.
  const bands = ['', '', '', ''];
  for (const packet of gitPackets(answer)) { const band = packet.charCodeAt(0); if (band in bands) bands[band] += packet.slice(1); }
  const [, report = '', printed = '', fatal = ''] = bands;
  return { said: `${printed}\n${fatal}`.split(/[\r\n]/u).filter(line => line.trim()).map(line => `remote: ${line}`), status: gitPackets(encoder.encode(report)).map(line => line.trimEnd()) };
}

/** Moves `updates` on the remote in one push. `capabilities`: what its advertisement offered. `pack`: the bytes of a Git
 * pack holding the objects it lacks, sent as they arrive and not looked at; null for a push that only deletes.
 * `shallow`: commits the sender has without their parents. `sent` hears how many bytes of the pack went. */
export async function sendGitPush(input: GitPushRemote & { updates: readonly GitRefUpdate[]; capabilities: readonly string[]; shallow: readonly string[]; pack: ReadableStream<Uint8Array> | null; sent?(bytes: number): void }, request: GitFetch): Promise<void> {
  const { updates, signal } = input;
  // As git names them: Artifacts answers a push that names one twice with nothing at all.
  const shallow = [...new Set(input.shallow)];
  // Git allows any other character in a ref's name, a wide space among them.
  if ([...shallow, ...updates.flatMap(({ from, to }) => [from, to])].some(commit => !COMMIT.test(commit)) || updates.some(({ ref }) => !/^refs\/[^\0-\x20\x7f]+$/u.test(ref))) throw new Error('Invalid Git push');
  if (!input.capabilities.includes('report-status')) throw new Error('The remote does not report what became of a push');
  const asked = ['report-status', SIDE_BAND, 'object-format=sha1'].filter(capability => input.capabilities.includes(capability));
  const commands = [
    ...shallow.map(commit => gitPacket(`shallow ${commit}\n`)),
    ...updates.map(({ ref, from, to }, index) => gitPacket(`${from} ${to} ${ref}${index ? '' : `\0${asked.join(' ')}`}\n`)),
    encoder.encode('0000'),
  ];
  const reader = input.pack?.getReader();
  try {
    const head = [...commands];
    let size = 0, ended = reader === undefined;
    while (reader && !ended && size <= WHOLE_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) ended = true;
      else { head.push(value); size += value.length; }
    }
    input.sent?.(size);
    const body = ended ? concatBytes(head) : new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(concatBytes(head)); },
      async pull(controller) {
        const next = await reader?.read();
        if (!next || next.done) { controller.close(); return; }
        size += next.value.length;
        input.sent?.(size);
        controller.enqueue(next.value);
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', body, duplex: 'half', signal, redirect: 'manual',
      headers: { ...gitAuthorizationHeaders(input.auth), 'Content-Type': 'application/x-git-receive-pack-request', Accept: 'application/x-git-receive-pack-result' },
    };
    const response = await request(`${gitRemote(input.remote).href.replace(/\/$/u, '')}/git-receive-pack`, init);
    if (!response.ok) throw await failure('push', response);
    const { said, status } = readPushAnswer(new Uint8Array(await response.arrayBuffer()), asked.includes(SIDE_BAND));
    const unpacked = status.find(line => line.startsWith('unpack '));
    const refused = updates.flatMap(({ ref }) => status.includes(`ok ${ref}`) ? [] : [` ! [remote rejected] ${ref} (${status.find(line => line.startsWith(`ng ${ref} `))?.slice(`ng ${ref} `.length) ?? 'no answer'})`]);
    if (unpacked !== 'unpack ok' || refused.length) throw new Error([
      ...said, ...unpacked === undefined ? ['The remote end hung up unexpectedly'] : unpacked === 'unpack ok' ? [] : [`remote unpack failed: ${unpacked.slice('unpack '.length)}`], ...refused,
    ].join('\n'));
  } finally { await reader?.cancel().catch(() => undefined); }
}
