// A wait's link (`GET /wait/<ticket>`): how an agent whose client has no MCP Tasks hears of its wait in the background,
// with one `curl` (`waitCommand`) and no sign-in of its own. The ticket is sealed, so it shows nothing and cannot be
// altered, and it is good for reading that one wait's answer. It carries no authority: each read is made as the person
// who asked, through the connection they asked with, both as they are then (`linkCaller`).
import { z } from 'zod';
import type { DeviceScope } from '@gitspace/protocol';
import { botSponsors } from '@gitspace/protocol/bots';
import { accountStatus } from './account-access.js';
import { accountObject } from './account-objects.js';
import { UNREAD_MS, type WaitCaller } from './board-watches.js';
import { deviceAuthority } from './device-authority.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { openToken, sealToken, type SealedTokenKind } from './sealed-token.js';

const WAIT_TICKET: SealedTokenKind = { scope: 'wait-ticket:v1', context: 'gitspace-wait-ticket-v1' };
/** `device`: the connection that asked. */
const TicketSchema = z.object({ version: z.literal(1), wait: z.string(), device: z.string() });
/** A request is given up after this long: it holds for 25 seconds, so one still open was lost, as when a laptop sleeps. */
const REQUEST_SECONDS = 60;

/** The line an agent runs in the background for `wait`, asked through `device` and ending at `until`: it prints the
 * wait's answer, or that the wait is over for them, and exits 0. Every other reply is asked again, and so is a
 * connection that drops or cannot be made, for as long as an answer nobody read is kept. */
export async function waitCommand(env: Env, wait: string, device: string, until: string): Promise<string> {
  const ticket = await sealToken(env, WAIT_TICKET, TicketSchema.parse({ version: 1, wait, device }), { stable: true });
  const seconds = Math.ceil((Math.max(0, Date.parse(until) - Date.now()) + UNREAD_MS) / 1000);
  return `curl -fs -m ${REQUEST_SECONDS} --retry 100000 --retry-delay 1 --retry-all-errors --retry-max-time ${seconds} '${new URL(`/wait/${ticket}`, env.ACCOUNT_URL).href}'`;
}

/** `viewer` through a device of `scope`, as a wait is watched for them. */
export async function waitCaller(env: Env, viewer: ProjectViewer, scope: DeviceScope): Promise<WaitCaller> {
  return { viewer, scope, sponsors: [...botSponsors(await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople())] };
}

/** Who `device` acts as now and what it may see, for a link or token that carries no authority of its own; `over` when
 * it may no longer read (revoked or expired, its person removed, the team blocked), `unavailable` while that cannot be
 * told. */
export async function linkCaller(env: Env, deviceId: string): Promise<{ viewer: ProjectViewer; scope: DeviceScope } | 'over' | 'unavailable'> {
  const view = await deviceAuthority(env).current();
  if (!view) return 'unavailable';
  const account = accountStatus(env, view, env.ACCOUNT_ID);
  if (account.status === 'error') return account.error.code === 'ACCOUNT_AUTHORITY_UNAVAILABLE' ? 'unavailable' : 'over';
  const device = view.device(deviceId, Date.now());
  const viewer = view.devicePrincipal(deviceId);
  if (!device?.capabilities.includes('rpc.read') || !viewer) return 'over';
  // A vault older than the principal tables lists none; every device then acts as the owner.
  const principals = view.registry?.principals;
  const principal = principals?.find((record) => record.principalId === viewer.principalId);
  if ((principals && !principal) || principal?.status === 'removed') return 'over';
  return { viewer, scope: device.scope };
}

function reply(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'cache-control': 'no-store', 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow, noarchive', ...headers } });
}
/** The same for a ticket that never was one as for a wait that is over. An answer like any other, since the command asks
 * again after an error. */
const over = () => reply(200, '{"outcome":"over","message":"This wait is over, or this is not its link."}\n');
const again = () => reply(503, '{"error":"Still waiting; ask again."}\n', { 'retry-after': '1' });

/** `GET /wait/<ticket>`: holds up to 25 seconds, then the wait's answer or `over` (200), or `again` (503). */
export async function serveWait(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return reply(405, '{"error":"A wait is read with GET."}\n', { allow: 'GET' });
  const token = /^\/wait\/([A-Za-z0-9_-]{40,1024})$/u.exec(new URL(request.url).pathname)?.[1];
  if (token === undefined) return over();
  try {
    let opened: unknown;
    try { opened = await openToken(env, WAIT_TICKET, token); } catch (error) {
      // Only a ticket that does not open is no ticket; a vault that did not answer is asked again.
      if (error instanceof DOMException) return over();
      throw error;
    }
    const ticket = TicketSchema.parse(opened);
    const before = await linkCaller(env, ticket.device);
    if (before === 'unavailable') return again();
    if (before === 'over') return over();
    const caller = await waitCaller(env, before.viewer, before.scope);
    const held = await acrossRelease(async () => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).holdWaitLink(ticket.wait, caller));
    if (held.status === 'busy') return again();
    // Up to 25 seconds passed: whoever may no longer read as they did hears nothing read as they were.
    const now = await linkCaller(env, ticket.device);
    if (now === 'over') return over();
    if (JSON.stringify(now) !== JSON.stringify(before)) return again();
    if (held.status !== 'answer') return over();
    return held.answer.outcome === 'still waiting' ? again() : reply(200, `${JSON.stringify(held.answer)}\n`);
  } catch (error) {
    console.error(JSON.stringify({ event: 'wait_link_failed', message: error instanceof Error ? error.message : String(error) }));
    return again();
  }
}
