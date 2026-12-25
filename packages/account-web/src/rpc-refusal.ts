// The account refuses a call its caller's role does not allow before any procedure runs: a 403 whose JSON says why, not an
// RPC reply. The RPC client reads such an answer as a bare HTTP failure and drops its body, so the transport hands it over
// as the framework's own `server/bad-request`, whose one issue holds the refusal's code and the server's sentence.
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { contractDigest, isTaggedError, serialize, ServerBadRequest } from 'result-rpc';
import type { ClientTransport } from 'result-rpc/client';
import { z } from 'zod';

const REFUSED = 'gitspace/refused';
const RPC_CONTENT_TYPE = 'application/result-rpc+devalue; sv=1';
const refusalBodySchema = z.object({ error: z.object({ code: z.string(), message: z.string().trim().min(1) }) });

/** `transport`, with each refusal readable by `refusalMessage`. */
export function readsRefusals(transport: ClientTransport): ClientTransport {
  const contract = contractDigest(gitspaceContract);
  return {
    ...transport,
    async request(envelope, options) {
      const outcome = await transport.request(envelope, options);
      if (!outcome.ok || outcome.response.status !== 403) return outcome;
      let body: unknown;
      try { body = JSON.parse(outcome.response.body); } catch { return outcome; }
      const refused = refusalBodySchema.safeParse(body);
      if (!refused.success) return outcome;
      const { code, message } = refused.data.error;
      const reply = serialize({ v: 1, status: 'error', error: { _tag: ServerBadRequest.tag, data: { issues: [{ path: [REFUSED, code], message }] } } });
      // 400: the status the client takes this error with.
      return reply.ok ? { ok: true, response: { status: 400, contentType: RPC_CONTENT_TYPE, body: reply.value, contract } } : outcome;
    },
  };
}

/** Why the server refused the call, in its own words; null for any other error. */
export function refusalMessage(error: unknown): string | null {
  if (!isTaggedError(error) || !ServerBadRequest.is(error)) return null;
  return error.data.issues.find((issue) => issue.path[0] === REFUSED)?.message ?? null;
}
