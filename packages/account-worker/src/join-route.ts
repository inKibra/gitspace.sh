// The routes of the page people join on with GitHub (`AccountConnectPage` in the browser app), for a browser that is not
// signed in: whether joining is offered, starting it, and finishing it once GitHub sent the browser back
// (`/github/callback`). They answer only the account's own pages, since a cookie ties the three together.
import { deviceBindingSchema } from '@gitspace/protocol';
import { JOIN_API_PATH, JoinStartInputSchema, type JoinAnswer, type JoinStart } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { accountAccessResponse, activeAccount } from './account-access.js';
import { accountObject } from './account-objects.js';
import { JOIN_COOKIE, type JoinStarted } from './github-joining.js';
import { acrossRelease, ReleaseUpdatingError } from './release-worker.js';
import { serviceCookie } from './service-sessions.js';

const BODY_MAX_BYTES = 8 * 1024;
const COOKIE_SECONDS = 10 * 60;
const FinishInputSchema = z.object({ binding: deviceBindingSchema });

function answer(value: { open: boolean } | JoinStart | JoinAnswer, cookie: string | null = null): Response {
  const headers = new Headers({ 'cache-control': 'private, no-store' });
  if (cookie !== null) headers.append('set-cookie', cookie);
  return Response.json({ status: 'ok', value }, { headers });
}
function refused(status: number, code: string, message: string): Response {
  return Response.json({ status: 'error', error: { code, message } }, { status, headers: { 'cache-control': 'private, no-store' } });
}

/** Null for a path that is none of these. */
export async function joinRoute(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== JOIN_API_PATH && !url.pathname.startsWith(`${JOIN_API_PATH}/`)) return null;
  const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
  if (denied) return denied;
  const origin = new URL(env.ACCOUNT_URL).origin;
  if (url.origin !== origin) return refused(403, 'ACCOUNT_HOST_MISMATCH', 'Joining belongs to this team’s own address');
  const github = () => accountObject(env.GITHUB_APP, env.ACCOUNT_ID);
  try {
    if (request.method === 'GET' && url.pathname === JOIN_API_PATH) return answer({ open: await acrossRelease(() => github().joinOpen()) });
    if (request.method !== 'POST') return refused(405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
    if (request.headers.get('origin') !== origin) return refused(403, 'ORIGIN_REFUSED', 'Joining starts on this team’s own page');
    const text = await request.text();
    if (text.length > BODY_MAX_BYTES) return refused(413, 'REQUEST_TOO_LARGE', 'The request is too large');
    const body: unknown = JSON.parse(text);
    if (url.pathname === `${JOIN_API_PATH}/start`) {
      const { deviceSigningPublicKey: deviceKey } = JoinStartInputSchema.parse(body);
      const started = await acrossRelease<JoinStarted>(async () => github().startJoin({ deviceKey, client: request.headers.get('cf-connecting-ip') ?? 'unknown' }));
      if (started.status === 'refused') return started.reason === 'busy' ? refused(429, 'RATE_LIMITED', 'Too many tries. Wait a minute and try again.') : refused(409, 'JOIN_OFF', 'Nobody can join with GitHub now. Ask for an invitation.');
      return answer(started.start, `${JOIN_COOKIE}=${started.cookie}; Max-Age=${COOKIE_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    }
    if (url.pathname === `${JOIN_API_PATH}/finish`) {
      const { binding } = FinishInputSchema.parse(body);
      const finished = await acrossRelease<JoinAnswer>(async () => github().finishJoin(serviceCookie(request, JOIN_COOKIE), binding));
      // GitHub not answering leaves the visit open, so the same browser can try again.
      const open = finished.status === 'refused' && finished.reason === 'unreachable';
      return answer(finished, open ? null : `${JOIN_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
    }
    return refused(404, 'NOT_FOUND', 'Not found');
  } catch (error) {
    if (error instanceof ReleaseUpdatingError) return refused(503, 'RELEASE_UPDATING', error.message);
    return refused(400, 'INVALID_JOIN_REQUEST', error instanceof Error ? error.message : 'The request is invalid');
  }
}
