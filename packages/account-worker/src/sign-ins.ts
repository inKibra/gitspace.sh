// Signing in from a workspace, on the account (`@gitspace/protocol-runtime/sign-in`). A machine says that a command or a
// terminal wants a page opened (`runtime.signIn`); the account reads whose it is from the turn or the device, and asks
// that person alone: a Needs-you row, which the workspace's chat and terminals show as a card. The card opens the page
// and takes the address the browser came back to (`SIGN_IN_API_PATH`), which goes to that machine for the one program
// that waits. That address is never kept: not in the row, not in the audit, not in a log or an error.
//
// The row is all there is of a sign-in (`SignInRows`). A command has one: a second page it wants takes the place of the
// first, under a new id, so the first one's card does nothing any more.
import { z } from 'zod';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import {
  MACHINE_SIGN_IN_PATH, MachineSignInOutcomeSchema, RuntimeBashCommandArgumentsSchema, RuntimeProcArgumentsSchema, RuntimeScriptDispatchArgumentsSchema, SIGN_IN_TTL_MS, SignInLinkSchema, SignInPageRequestSchema,
  SignInSourceSchema, signInAnswer, signInLink, type MachineSignIn, type MachineSignInInput, type MachineSignInOutcome, type MachineSignInReply, type RuntimeSnapshot, type RuntimeToolDispatch, type SignInPageReply,
} from '@gitspace/protocol-runtime';
import { ExecutorNotConnected } from '@gitspace/runtime-workspace-do';
import { accountObject } from './account-objects.js';
import { dispatchMachineSignIn } from './account-runtime-host.js';
import { DEVICE_AUTHORITY_UNAVAILABLE, deviceAuthority, withDeviceAuthority } from './device-authority.js';
import { refusedThere, type AdmittedMachine } from './machine-access.js';
import { acrossRelease } from './release-worker.js';
import { appendAuditBestEffort, holdsWorkspace } from './turn-starters.js';

/** A sign-in as its Needs-you row keeps it, for `principalId` alone. `command` and `why`: what an agent ran, and its own
 * words just before; both null for a terminal. `opened`: its person opened the page. */
export const SignInAttentionSchema = z.object({
  id: z.uuid(), source: SignInSourceSchema, principalId: z.string(), link: SignInLinkSchema, program: z.string().nullable(), command: z.string().nullable(), why: z.string().nullable(),
  conversationId: z.string().nullable(), workspaceId: z.string(), workspace: z.string(), machineId: z.string(), machine: z.string(), opened: z.boolean(), expiresAt: z.string(),
});
export type SignInAttention = z.infer<typeof SignInAttentionSchema>;
/** How a sign-in ended. `sent`: the program took the answer; `denied`: it was the provider's no; `failed`: the program
 * answered it with an error; `silent`: it gave no answer; `stopped`: it no longer waited; `elsewhere`: another program
 * could have taken it, so it was not sent; `restart`: the command runs under a process from before this release;
 * `ended`: its command ended first, or its person closed the card of a terminal's after they opened its page. */
export const SignInEndSchema = z.enum(['sent', 'denied', 'failed', 'silent', 'stopped', 'elsewhere', 'restart', 'declined', 'ended']);
export type SignInEnd = z.infer<typeof SignInEndSchema>;
/** While an answer is on its way to the program: the row takes no other. */
const TAKEN = 'taken';
/** A sign-in with its project; `end` is null while it is open, or on its way. */
export type SignInRecord = { readonly projectId: string; readonly detail: SignInAttention; readonly state: 'open' | 'expired' | 'taken' | 'ended'; readonly end: SignInEnd | null };

/** What wants a sign-in, and where: one machine names nothing of another's. */
export type SignInAsking = Pick<SignInAttention, 'machineId' | 'workspaceId' | 'source'>;
const subjectKey = ({ machineId, workspaceId, source }: SignInAsking): string => `sign-in:${JSON.stringify([machineId, workspaceId, ...source.kind === 'command' ? [source.attemptId] : [source.deviceId, source.name]])}`;
const DAY_MS = 86_400_000;
const COMMAND_MAX = 400, WHY_MAX = 280;
type Row = { subject_key: string; project_id: string; detail_json: string; resolved_at: number | null; resolution: string | null };

/** The vault's sign-in rows, in its `attention` table. */
export class SignInRows {
  constructor(private readonly sql: SqlStorage) {}

  private record(row: Row | undefined): SignInRecord | null {
    if (!row) return null;
    const detail = SignInAttentionSchema.parse(JSON.parse(row.detail_json)), end = SignInEndSchema.safeParse(row.resolution);
    const state = row.resolved_at === null ? Date.parse(detail.expiresAt) <= Date.now() ? 'expired' : 'open' : row.resolution === TAKEN ? 'taken' : 'ended';
    return { projectId: row.project_id, detail, state, end: end.success ? end.data : null };
  }

  of(asking: SignInAsking): SignInRecord | null {
    return this.record(this.sql.exec<Row>('SELECT subject_key, project_id, detail_json, resolved_at, resolution FROM attention WHERE subject_key = ?', subjectKey(asking)).toArray()[0]);
  }
  get(id: string): SignInRecord | null {
    return this.record(this.sql.exec<Row>("SELECT subject_key, project_id, detail_json, resolved_at, resolution FROM attention WHERE kind = 'sign-in' AND json_extract(detail_json, '$.id') = ?", id).toArray()[0]);
  }

  /** What `detail` becomes a row under, unless its command may not ask: its person said no to it already. The page it
   * asked for last keeps its card, and its id, when it asks for that page again. Rows of a day ago go. */
  admit(detail: SignInAttention): { readonly refused: string } | { readonly subjectKey: string; readonly detail: SignInAttention } {
    this.sql.exec("DELETE FROM attention WHERE kind = 'sign-in' AND updated_at < ?", Date.now() - DAY_MS);
    const last = this.of(detail);
    // A terminal outlives its commands, so its person's no is to one page, not to what they start there next.
    if (last?.end === 'declined' && detail.source.kind === 'command') return { refused: 'its person said no to a page of this command' };
    const same = last?.state === 'open' && last.detail.link.url === detail.link.url;
    return { subjectKey: subjectKey(detail), detail: same ? { ...detail, id: last.detail.id, opened: last.detail.opened, program: detail.program ?? last.detail.program } : detail };
  }

  opened(id: string): void {
    this.sql.exec("UPDATE attention SET detail_json = json_set(detail_json, '$.opened', json('true')) WHERE kind = 'sign-in' AND json_extract(detail_json, '$.id') = ?", id);
  }
  /** Takes the open sign-in `id` for its one answer; false when another came first, or it is over. */
  take(id: string, by: string): boolean {
    const now = Date.now();
    return this.sql.exec("UPDATE attention SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE kind = 'sign-in' AND json_extract(detail_json, '$.id') = ? AND resolved_at IS NULL AND json_extract(detail_json, '$.expiresAt') > ?", now, by, TAKEN, id, new Date(now).toISOString()).rowsWritten > 0;
  }
  /** The answer never left: the sign-in is open again. */
  putBack(id: string): void {
    this.sql.exec("UPDATE attention SET resolved_at = NULL, resolved_by = NULL, resolution = NULL WHERE kind = 'sign-in' AND json_extract(detail_json, '$.id') = ? AND resolution = ?", id, TAKEN);
  }
  /** Ends `id`, open or taken, as `by`; false when it had ended. */
  end(id: string, by: string, end: SignInEnd): boolean {
    return this.sql.exec("UPDATE attention SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE kind = 'sign-in' AND json_extract(detail_json, '$.id') = ? AND (resolved_at IS NULL OR resolution = ?)", Date.now(), by, end, id, TAKEN).rowsWritten > 0;
  }
}

/** The person a machine's program runs for, or why nobody is asked. */
type Asked = { readonly principalId: string; readonly command: string | null; readonly conversationId: string | null; readonly why: string | null } | { readonly refused: string };

/** What a dispatch runs, as its agent asked for it; null for a call that runs no program. */
export function signInCommand(dispatch: Pick<RuntimeToolDispatch, 'tool' | 'args'>): string | null {
  if (dispatch.tool === 'bash') return RuntimeBashCommandArgumentsSchema.safeParse(dispatch.args).data?.command.slice(0, COMMAND_MAX) ?? null;
  if (dispatch.tool === 'script') {
    const run = RuntimeScriptDispatchArgumentsSchema.safeParse(dispatch.args).data;
    return run === undefined ? null : `${run.name} v${run.n} (approved script)`;
  }
  const started = dispatch.tool === 'proc' ? RuntimeProcArgumentsSchema.safeParse(dispatch.args).data : undefined;
  return started?.op === 'start' ? [started.spec.application, ...started.spec.args].join(' ').slice(0, COMMAND_MAX) : started?.op === 'restart' ? started.name : null;
}
/** What an agent said last in its turn, on one line: the end of its newest message since the person's own. */
export function lastWords(messages: RuntimeSnapshot['conversations'][number]['messages']): string | null {
  const turn = messages.slice(messages.findLastIndex(({ role }) => role === 'user') + 1);
  const said = turn.findLast(({ role, content }) => role === 'assistant' && content.some(part => part.type === 'text' && part.text.trim() !== ''));
  const words = said?.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim().split(/\n\s*\n/u).at(-1)?.replace(/\s+/gu, ' ').trim();
  return !words ? null : words.length <= WHY_MAX ? words : `${words.slice(0, WHY_MAX - 1).trimEnd()}…`;
}

type AskingMachine = Pick<AdmittedMachine, 'label' | 'owner'>;
/** Whose terminal on `machine` is, which device `deviceId` opened; null for nobody's. The machine names the device, and
 * someone's own computer opens terminals for its owner. */
export async function terminalPerson(env: Env, machine: Pick<AdmittedMachine, 'owner'>, deviceId: string): Promise<string | null> {
  const view = await deviceAuthority(env).current();
  const principalId = view?.device(deviceId, Date.now()) ? view.devicePrincipal(deviceId)?.principalId : undefined;
  return principalId === undefined || (machine.owner !== null && machine.owner.principalId !== principalId) ? null : principalId;
}
async function askedOf(env: Env, machine: AskingMachine, input: Extract<MachineSignInInput, { event: 'ask' }>): Promise<Asked> {
  const nobody = { refused: 'nobody started this, so there is nobody to ask' }, { source } = input;
  if (source.kind === 'command') {
    const { projectId, workspaceId, machineId, attachmentId, generation } = input;
    const space = accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`);
    const sent = await acrossRelease(() => space.runtimeAttemptSignIn({ projectId, workspaceId, machineId, attachmentId, generation, attemptId: source.attemptId })).catch(refusedThere);
    if (sent === null) return { refused: 'the command that asks is over' };
    const { principalId, ...rest } = sent;
    return principalId === null ? nobody : { ...rest, principalId };
  }
  const principalId = await terminalPerson(env, machine, source.deviceId);
  if (principalId === null) return nobody;
  return { principalId, command: null, conversationId: null, why: null };
}

/** `runtime.signIn` from `machine`, whose checkout of the workspace the caller checked. */
export async function machineSignIn(env: Env, machine: AskingMachine, input: MachineSignInInput): Promise<MachineSignInReply> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  if (input.event === 'ended') {
    const last = await vault.signInCommandEnded({ machineId: input.machineId, workspaceId: input.workspaceId, source: input.source });
    return { ended: last === null ? [] : [howItWent(last, await personName(env, last.detail.principalId))] };
  }
  const link = signInLink(input.url);
  if (link === null) return { refused: 'it opens https pages only' };
  const asked = await askedOf(env, machine, input);
  if ('refused' in asked) return asked;
  const [people, place] = await Promise.all([vault.teamPeople(), accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${input.projectId}`).getWorkspace(input.workspaceId)]);
  if (people.find(entry => entry.principalId === asked.principalId)?.kind === 'bot') return { refused: 'a bot started this, and a bot opens no pages' };
  if (!await holdsWorkspace(env, input, asked.principalId)) return { refused: input.source.kind === 'terminal' ? 'whoever opened this terminal doesn’t hold the workspace now; open a new one' : 'whoever started this doesn’t hold the workspace now' };
  const refused = await vault.signInAsk({
    projectId: input.projectId,
    detail: {
      ...asked, id: crypto.randomUUID(), source: input.source, link, program: input.program, workspaceId: input.workspaceId, workspace: place?.name ?? input.workspaceId,
      machineId: input.machineId, machine: machine.label, opened: false, expiresAt: new Date(Date.now() + SIGN_IN_TTL_MS).toISOString(),
    },
  });
  return refused === null ? { asked: true } : { refused };
}

async function personName(env: Env, principalId: string): Promise<string> {
  const person = (await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople()).find(entry => entry.principalId === principalId);
  return person?.displayName ?? person?.email ?? 'the person it asked';
}

/** One line for the agent whose command ended: never more than that an answer went out, or that a page was opened. */
function howItWent({ detail: { link: { site, way }, opened }, state, end }: SignInRecord, name: string): string {
  if (way.kind === 'none') return `Page at ${site}: ${name} ${opened ? 'opened it' : end === 'declined' ? 'did not want to open it' : state === 'open' ? 'has not opened it yet; the card stays for ten minutes' : 'did not open it'}`;
  switch (end) {
    case 'sent': return `Sign-in at ${site}: ${name} sent the answer`;
    case 'denied': return `Not signed in at ${site}: the page said no`;
    case 'failed': return `Not signed in at ${site}: the program did not accept the answer`;
    case 'silent': return `Sign-in at ${site}: ${name} sent the answer, and the program said nothing`;
    case 'stopped': return `Not signed in at ${site}: the program had stopped waiting when ${name} was ready`;
    case 'elsewhere': return `Not signed in at ${site}: another program uses the port the answer goes to`;
    case 'restart': return `Not signed in at ${site}: run the command again`;
    case 'declined': return `Not signed in at ${site}: ${name} declined`;
    case 'ended': case null: return opened ? `Sign-in at ${site}: ${name} opened the page. Its answer did not pass through GitSpace, so the command’s own output says whether it worked` : `Not signed in at ${site}: ${name} did not open the page before the command ended`;
  }
}

function failure(status: number, code: string, message: string): Response {
  return Response.json({ status: 'error', error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
}
const success = (value: SignInPageReply): Response => Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'no-store' } });
/** The program as its person knows it: its name, or what it is. */
const named = (detail: SignInAttention): string => detail.program ?? (detail.command === null ? 'the program' : 'the command');

/** Why a sign-in takes no answer, by how it ended on its machine. */
function lost(end: Extract<SignInEnd, 'silent' | 'stopped' | 'elsewhere' | 'restart'>, detail: SignInAttention): Response {
  const program = named(detail);
  switch (end) {
    case 'stopped': return failure(410, 'SIGN_IN_STOPPED', `${program} stopped waiting. Start it again.`);
    case 'elsewhere': return failure(409, 'SIGN_IN_ELSEWHERE', `Another program on ${detail.machine} uses the port ${program} waits at, so nothing was sent. End that one, then start ${program} again.`);
    case 'restart': return failure(409, 'SIGN_IN_RESTART', detail.command === null ? `This terminal is from before GitSpace was updated. Open a new one and start ${program} again.` : `The workspace’s commands run under a process from before GitSpace was updated. It is replaced once nothing runs there; start ${program} again then.`);
    case 'silent': return failure(502, 'SIGN_IN_SILENT', `${program} has the address and said nothing. See there whether it signed in.`);
  }
}

const BODY_MAX_BYTES = 32 * 1024;
/**
 * `POST /api/sign-in` from the card (`SignInPageRequestSchema`), signed by a signed-in GitSpace browser of the person the
 * sign-in is for; no agent and no MCP client signs one. `open` asks the machine whether the program still waits, then
 * answers the page's address. `answer` checks the address the browser came back to, or the form it posted there, against
 * the link's, takes the sign-in for it, once, and sends it to the machine. One that isn't this sign-in's changes nothing.
 */
export async function serveSignIn(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST' || request.headers.get('origin') !== new URL(env.ACCOUNT_URL).origin) return failure(403, 'ORIGIN_REJECTED', 'Account origin required');
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > BODY_MAX_BYTES) return failure(413, 'REQUEST_TOO_LARGE', 'That is longer than an address');
  const url = new URL(request.url);
  const auth = await withDeviceAuthority(env, (view, now) => view.authorizeRequest({
    header: request.headers.get('x-gitspace-device'), method: 'POST', target: `${url.pathname}${url.search}`, body, capabilities: ['rpc.write'], browserOnly: true, accountScope: true,
  }, now));
  if (auth.status === 'error') return Response.json(auth, { status: auth.error.code === 'RPC_FORBIDDEN' ? 403 : auth.error.code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 401 });
  let raw: unknown = null;
  try { raw = JSON.parse(new TextDecoder().decode(body)); } catch { /* answered below as invalid */ }
  const page = SignInPageRequestSchema.safeParse(raw);
  if (!page.success) return failure(400, 'SIGN_IN_INVALID', 'GitSpace could not read that');
  const { device: { deviceId }, principalId } = auth.value;
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const record = await vault.signIn(page.data.id);
  // Somebody else's looks the same as none.
  if (record === null || record.detail.principalId !== principalId) return failure(404, 'SIGN_IN_UNKNOWN', 'This sign-in is over, or it isn’t yours');
  const { detail, projectId } = record, { link } = detail;
  if (record.state === 'expired') return failure(410, 'SIGN_IN_EXPIRED', `This sign-in waited ten minutes. Start ${named(detail)} again.`);
  if (record.state !== 'open') return failure(410, 'SIGN_IN_OVER', 'This sign-in is over');
  const audit = (action: 'sign-in.send' | 'sign-in.decline') => appendAuditBestEffort(env, { actor: principalId, via: null, viaDevice: deviceId, action, subject: null, projectId, workspaceId: detail.workspaceId, confirmedWith: null, detail: { site: link.site, program: named(detail) } });
  if (page.data.op === 'decline') {
    // A card whose page was opened is only closed where nothing says that the program is done: over a terminal, and for a
    // page that doesn't answer it. That isn't a no.
    const closed = detail.opened && (detail.source.kind === 'terminal' || link.way.kind === 'none');
    if (await vault.signInEnd(detail.id, principalId, closed ? 'ended' : 'declined') && !closed && link.way.kind !== 'none') await audit('sign-in.decline');
    return success({ outcome: 'declined' });
  }
  // Nobody's account enters a workspace they don't hold: the handle may have gone to somebody else since.
  if (!await holdsWorkspace(env, { projectId, workspaceId: detail.workspaceId }, principalId)) return failure(403, 'SIGN_IN_NOT_HELD', `You don’t hold ${detail.workspace} now, so your account can’t be used there. Take the handle first.`);
  /** Asks the machine whether the program waits, or to hand it `answer`; null when it never got the question. */
  const machine = async (answer: { path: string; form: string | null } | null): Promise<MachineSignInOutcome | null> => {
    if (link.way.kind === 'none') throw new Error('This sign-in has no way back');
    const ask: MachineSignIn = { projectId, workspaceId: detail.workspaceId, principalId, address: link.way.address, path: answer?.path ?? null, form: answer?.form ?? null };
    // A program may answer only after it has asked its provider in turn (30 s, `loopback.ts` in the supervisor).
    const response = await dispatchMachineSignIn(env, { machineId: detail.machineId, path: MACHINE_SIGN_IN_PATH, body: JSON.stringify(ask), signal: AbortSignal.timeout(45_000) }).catch((error: unknown) => {
      if (error instanceof ExecutorNotConnected) return null;
      throw error;
    });
    return response === null ? null : MachineSignInOutcomeSchema.parse(await response.json());
  };
  const unreachable = failure(502, 'SIGN_IN_UNREACHABLE', `GitSpace can’t reach ${detail.machine} just now. Try again.`);
  if (page.data.op === 'open') {
    if (link.way.kind !== 'none') {
      const now = await machine(null).catch(() => null);
      if (now === null) return unreachable;
      const end = now.outcome === 'gone' ? 'stopped' : now.outcome === 'elsewhere' || now.outcome === 'restart' ? now.outcome : null;
      if (end !== null) { await vault.signInEnd(detail.id, SYSTEM_ACTOR, end); return lost(end, detail); }
    }
    await vault.signInOpened(detail.id);
    return success({ outcome: 'open', url: link.url });
  }
  if (link.way.kind === 'none') return failure(400, 'SIGN_IN_NO_ANSWER', `${named(detail)} doesn’t wait for an address`);
  const answer = signInAnswer(link.way, page.data.address, page.data.form);
  if ('refused' in answer) {
    const { host, port, path } = link.way.address;
    return failure(400, 'SIGN_IN_WRONG_ADDRESS', answer.refused === 'another' ? 'That address is from another sign-in. Use the one the page you opened here ended on.'
      : answer.refused === 'empty' ? 'That address has no answer in it yet. Finish signing in, then copy the whole address.' : `That isn’t the address the page ends on. It starts with http://${host}:${port}${path}`);
  }
  if (!await vault.signInTake(detail.id, principalId)) return failure(410, 'SIGN_IN_OVER', 'This sign-in is over');
  let taken: MachineSignInOutcome | null;
  // What failed may name the address, so none of it goes on. The program may have it.
  try { taken = await machine(answer); } catch { taken = { outcome: 'silent' }; }
  if (taken === null) { await vault.signInPutBack(detail.id); return unreachable; }
  const end = taken.outcome === 'taken' ? !taken.ok ? 'failed' : answer.denied ? 'denied' : 'sent' : taken.outcome === 'gone' || taken.outcome === 'waiting' ? 'stopped' : taken.outcome;
  // The program may have its code by now, so the row ends before anything that can fail, and a lost audit row is logged.
  await vault.signInEnd(detail.id, taken.outcome === 'taken' ? principalId : SYSTEM_ACTOR, end);
  if (taken.outcome === 'taken' || taken.outcome === 'silent') await audit('sign-in.send');
  return end === 'sent' || end === 'denied' || end === 'failed' ? success({ outcome: 'sent', ok: end === 'sent' }) : lost(end, detail);
}
