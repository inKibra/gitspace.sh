import { env, SELF } from 'cloudflare:test';
import { signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { z } from 'zod';
import type { SoftwareAuthenticator } from '../../../protocol/test/software-authenticator.js';
import { passkeyProof, recoveryProof, type TestBrowser } from './passkeys.js';

const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
/** A call as the page makes it: one that takes a step-up carries the recovery key's proof for it, or that of the passkey
 * `stepUp` is; none when it is false. */
export async function call(from: TestBrowser, path: string, input: unknown = {}, stepUp: boolean | SoftwareAuthenticator = true): Promise<{ text: string; value: unknown; ok: boolean }> {
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  const due = stepUp ? procedureStepUp(path, input) : null;
  if (due) headers.set(STEP_UP_HEADER, typeof stepUp === 'object' ? await passkeyProof(from, stepUp, due.action) : await recoveryProof(from, due.action));
  const text = await (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
  let answer: z.infer<typeof Answer> | undefined;
  try { answer = Answer.parse(parse(text)); } catch { answer = undefined; }
  return { text, value: answer?.value, ok: answer?.status === 'ok' };
}
/** What a call answers, which has to succeed. */
export async function value(from: TestBrowser, path: string, input: unknown = {}): Promise<unknown> {
  const answered = await call(from, path, input);
  if (!answered.ok) throw new Error(`${path}: ${answered.text}`);
  return answered.value;
}
