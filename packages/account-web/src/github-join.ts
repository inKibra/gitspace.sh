// Joining the team with GitHub, this browser's half (`join-route.ts` in the account Worker answers it): the key it goes to
// GitHub with, and what became of it once GitHub sent it back.
import { JOIN_API_PATH, JoinAnswerSchema, JoinOpenSchema, JoinStartSchema, type JoinAnswer } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { bindDevice, DeviceEnrollmentError, generateDeviceKey, keepJoiningDevice, loadJoiningDevice, type BrowserDevice } from './device.js';

type JoinRefused = Extract<JoinAnswer, { status: 'refused' }>;
export type Joined = { status: 'in'; answer: Extract<JoinAnswer, { status: 'in' }>; first: BrowserDevice } | JoinRefused;

const failureSchema = z.object({ status: z.literal('error'), error: z.object({ code: z.string(), message: z.string() }) });

async function answered<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json().catch(() => null);
  const failure = failureSchema.safeParse(body);
  if (failure.success) throw new DeviceEnrollmentError(failure.data.error.code, failure.data.error.message);
  const value = schema.safeParse(z.object({ value: z.unknown() }).safeParse(body).data?.value);
  if (!value.success) throw new DeviceEnrollmentError('JOIN_FAILED', 'GitSpace did not answer. Try again.');
  return value.data;
}

/** Whether this team lets anyone join with GitHub. */
export async function joinOpen(signal: AbortSignal): Promise<boolean> {
  return (await answered(await fetch(JOIN_API_PATH, { cache: 'no-store', signal }), JoinOpenSchema)).open;
}

/** Makes the key this browser joins with, keeps it, and answers where on GitHub to say who they are. */
export async function startGitHubJoin(): Promise<string> {
  const key = await generateDeviceKey();
  const start = await answered(await fetch(`${JOIN_API_PATH}/start`, {
    method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceSigningPublicKey: key.publicKey }),
  }), JoinStartSchema);
  await keepJoiningDevice({ ...start, ...key, deviceId: crypto.randomUUID() });
  return start.url;
}

/** Finishes joining, back from GitHub: this browser signed in as the person who joined, or why not. The key is kept while
 * asking again can still help. */
export async function finishGitHubJoin(): Promise<Joined> {
  const joining = await loadJoiningDevice();
  if (!joining) return { status: 'refused', reason: 'expired', login: null, organization: null, owners: [] };
  const got: { answer?: JoinAnswer } = {};
  try {
    const first = await bindDevice(joining, { ...joining, canDelegate: true }, async (binding) => {
      got.answer = await answered(await fetch(`${JOIN_API_PATH}/finish`, {
        method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ binding }),
      }), JoinAnswerSchema);
      return got.answer.status === 'in' ? Response.json({ status: 'ok' }) : Response.json({ status: 'error', error: { code: 'JOIN_REFUSED', message: got.answer.reason } });
    }, joining.deviceId);
    await keepJoiningDevice(null);
    if (got.answer?.status !== 'in') throw new DeviceEnrollmentError('JOIN_FAILED', 'GitSpace did not answer. Try again.');
    return { status: 'in', answer: got.answer, first };
  } catch (cause) {
    if (got.answer?.status !== 'refused') throw cause;
    if (got.answer.reason !== 'unreachable' || got.answer.login === null) await keepJoiningDevice(null);
    return got.answer;
  }
}
