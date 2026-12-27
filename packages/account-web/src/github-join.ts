// Joining the team with GitHub, this browser's half (`join-route.ts` in the account Worker answers it). A cookie the
// account set ties the calls together; this browser is signed in only later, with the passkey made here.
import { JOIN_API_PATH, JoinAnswerSchema, JoinOpenSchema, JoinStartSchema, type JoinAnswer, type JoinAsk } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { createPasskey, PasskeyError } from './passkeys.js';

const failureSchema = z.object({ status: z.literal('error'), error: z.object({ code: z.string(), message: z.string() }) });

async function answered<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json().catch(() => null);
  const failure = failureSchema.safeParse(body);
  if (failure.success) throw new PasskeyError(failure.data.error.code, failure.data.error.message);
  const value = schema.safeParse(z.object({ value: z.unknown() }).safeParse(body).data?.value);
  if (!value.success) throw new PasskeyError('JOIN_FAILED', 'GitSpace did not answer. Try again.');
  return value.data;
}
async function post<T>(step: 'start' | 'state' | 'ask', body: object, schema: z.ZodType<T>): Promise<T> {
  return answered(await fetch(`${JOIN_API_PATH}/${step}`, { method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), schema);
}

/** Whether this team lets anyone join with GitHub, whether this browser is on its way in already, and the team's name when
 * it has one. */
export async function joinOpen(signal: AbortSignal): Promise<z.infer<typeof JoinOpenSchema>> {
  return answered(await fetch(JOIN_API_PATH, { cache: 'no-store', signal }), JoinOpenSchema);
}
/** Where on GitHub to say who they are. */
export async function startGitHubJoin(): Promise<string> {
  return (await post('start', {}, JoinStartSchema)).url;
}
/** What became of it so far. */
export function joinState(): Promise<JoinAnswer> {
  return post('state', {}, JoinAnswerSchema);
}
const CEREMONY_MS = 5 * 60_000;
/** Makes their passkey and asks to be let in with it. Call it straight from a click: Safari makes passkeys nowhere else. */
export async function askToJoin({ passkey }: Extract<JoinAnswer, { status: 'may' }>): Promise<JoinAnswer> {
  const { attestation, transports } = await createPasskey({ ...passkey, excludeCredentials: [], timeoutMs: CEREMONY_MS });
  return post('ask', { attestation, transports } satisfies JoinAsk, JoinAnswerSchema);
}
