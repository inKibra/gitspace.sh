// The account refuses a call its caller's role does not allow before any procedure runs: a 403 whose JSON says why, not an
// RPC reply. The RPC client reads such an answer as a bare HTTP failure and drops its body, so the transport hands it over
// as the reply the account gives a refused call of an otherwise answered batch (`refusalReply`).
import { REFUSED_ISSUE, REFUSED_STATUS, refusalReply } from '@gitspace/protocol/rpc-envelope';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { NOT_IN_PROJECT } from '@gitspace/protocol/teams';
import { contractDigest, isTaggedError, serialize, ServerBadRequest } from 'result-rpc';
import type { ClientTransport } from 'result-rpc/client';
import { z } from 'zod';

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
      const reply = serialize(refusalReply(refused.data.error));
      return reply.ok ? { ok: true, response: { status: REFUSED_STATUS, contentType: RPC_CONTENT_TYPE, body: reply.value, contract } } : outcome;
    },
  };
}

function refusalIssue(error: unknown) {
  if (!isTaggedError(error) || !ServerBadRequest.is(error)) return null;
  return error.data.issues.find((issue) => issue.path[0] === REFUSED_ISSUE) ?? null;
}

/** Why the server refused the call, in its own words; null for any other error. */
export function refusalMessage(error: unknown): string | null {
  return refusalIssue(error)?.message ?? null;
}

/** Whether the server refused the call for the project it names: the person is not in it, or nothing is there. */
export function refusedProject(error: unknown): boolean {
  return refusalIssue(error)?.path[1] === NOT_IN_PROJECT;
}
