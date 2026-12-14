import { CONFIRM_API_PATH, ConfirmationPageRequestSchema, type ConfirmationView } from '@gitspace/protocol/confirmations';
import { RPC_DEVICE_HEADER, STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import { parse } from 'devalue';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import { answerConfirmedCall } from './account-cloud-rpc.js';
import { DEVICE_AUTHORITY_UNAVAILABLE, withDeviceAuthority } from './device-authority.js';
import { acrossRelease } from './release-worker.js';
import { slackDeviceUser } from './slack-app.js';

/**
 * The confirmation page's API (`CONFIRM_API_PATH`, TEAMS-DESIGN §8): a signed-in GitSpace browser of the person a
 * pending confirmation belongs to reads it, cancels it, or confirms it with a `confirm.action` step-up naming it. A
 * confirm runs the client's call once, as that person via the client (`answerConfirmedCall`), and keeps its answer for
 * the client's same call sent again.
 */

const BODY_MAX_BYTES = 8 * 1024;

function failure(status: number, code: string, message: string): Response {
  return Response.json({ status: 'error', error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
}

const Failure = z.looseObject({ _tag: z.string().optional(), message: z.string().optional(), data: z.looseObject({ message: z.string().optional() }).optional() });
const Answer = z.union([z.object({ status: z.literal('ok') }), z.object({ status: z.literal('error'), error: Failure })]);
/** A call's answer as the RPC sends it, alone or as a batch of one. */
const Answered = z.union([Answer, z.object({ batch: z.tuple([z.object({ response: Answer })]) }).transform((body) => body.batch[0].response)]);
const Refused = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** Whether the confirmed call's answer was `ok`, and else why not: its error's message, or the refusal the account gave
 * before running it. */
function outcomeOf(status: number, body: string): { ok: boolean; outcome: string | null } {
  let answered: z.infer<typeof Answer> | undefined;
  try { answered = Answered.parse(parse(body)); } catch { answered = undefined; }
  if (answered?.status === 'ok') return { ok: true, outcome: null };
  if (answered) return { ok: false, outcome: answered.error.data?.message ?? answered.error.message ?? answered.error._tag ?? 'The change failed' };
  let refused: z.infer<typeof Refused> | undefined;
  try { refused = Refused.parse(JSON.parse(body)); } catch { refused = undefined; }
  return { ok: false, outcome: refused?.error.message ?? `GitSpace answered HTTP ${status}` };
}

export async function serveConfirmation(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return failure(405, 'METHOD_NOT_ALLOWED', `${CONFIRM_API_PATH} takes POST`);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > BODY_MAX_BYTES) return failure(413, 'REQUEST_TOO_LARGE', 'Confirmation request exceeds size limit');
  const url = new URL(request.url);
  const auth = await withDeviceAuthority(env, (view, now) => view.authorizeRequest({
    header: request.headers.get(RPC_DEVICE_HEADER), method: 'POST', target: `${url.pathname}${url.search}`, body,
    capabilities: ['rpc.write'], browserOnly: true, accountScope: true,
  }, now));
  if (auth.status === 'error') return failure(auth.error.code === 'RPC_FORBIDDEN' ? 403 : auth.error.code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 401, auth.error.code, auth.error.message);
  const { device: { deviceId }, principalId } = auth.value;
  let raw: unknown = null;
  try { raw = JSON.parse(new TextDecoder().decode(body)); } catch { /* answered below as invalid */ }
  const parsed = ConfirmationPageRequestSchema.safeParse(raw);
  if (!parsed.success) return failure(400, 'CONFIRMATION_INVALID', 'Invalid confirmation request');
  const page = parsed.data;
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  let result: { status: 'ok'; value: ConfirmationView } | { status: 'error'; error: { code: string; message: string } };
  if (page.op === 'view') result = await acrossRelease(async () => vault.confirmationView(page.id, principalId));
  else if (page.op === 'cancel') result = await acrossRelease(async () => vault.cancelConfirmation(page.id, principalId));
  else {
    const taken = await acrossRelease(async () => vault.confirmConfirmation({ id: page.id, deviceId, principalId, proof: request.headers.get(STEP_UP_HEADER), hasInvite: page.invite !== undefined }));
    if (taken.status === 'error') result = taken;
    else {
      const confirmingInvite = page.invite ? { token: page.invite, signerDeviceId: deviceId } : null;
      const response = await answerConfirmedCall(env, env.ACCOUNT_ID, taken.value, confirmingInvite);
      const text = await response.text();
      result = await vault.settleConfirmation(page.id, { ...outcomeOf(response.status, text), answer: { status: response.status, body: text, contentType: response.headers.get('content-type') ?? 'application/json' } });
      // A Slack user cannot send the call again to read its answer: the outcome is sent to them.
      if (slackDeviceUser(taken.value.deviceId) !== null) {
        await vault.slackConfirmationSettled(page.id).catch((error: unknown) => console.error(JSON.stringify({ event: 'slack_confirmation_notice_failed', id: page.id, message: error instanceof Error ? error.message : String(error) })));
      }
    }
  }
  if (result.status === 'error') {
    const { code, message } = result.error;
    return failure(code === 'CONFIRMATION_NOT_FOUND' ? 404 : code === 'CONFIRMATION_NOT_OPEN' ? 409 : code === 'INVITE_SIGNATURE_REQUIRED' ? 400 : 403, code, message);
  }
  return Response.json({ status: 'ok', value: result.value }, { headers: { 'cache-control': 'no-store' } });
}
