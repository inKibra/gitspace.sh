// The one reading of a result-rpc request body that an admission guard and the procedure handler behind it share. A
// guard that reads the body on its own can admit calls the handler doesn't run, and the handler can run calls the
// guard never checked: result-rpc reads a body that is not a valid single call as a batch, so a body with a decoy
// `path`, an `input` its wire codec refuses and a `batch` ran the batch unchecked. Here the body is deserialized as
// result-rpc deserializes it, every key and every input is checked, and the handler is given the envelope serialized
// again from the checked calls alone (`RpcEnvelope.body`), so it runs exactly `RpcEnvelope.items`.
import { deserialize, serialize, ServerBadRequest, wire, type WireValue } from 'result-rpc';
import { z } from 'zod';

/** One call of a request envelope, in the order the handler runs it. */
export interface RpcEnvelopeCall {
  readonly path: string;
  readonly input: WireValue;
}

export interface RpcEnvelope {
  readonly items: readonly RpcEnvelopeCall[];
  /** The checked envelope serialized again: the only body the handler is given. */
  readonly body: string;
}

/** result-rpc's own wire-value check (`isWireValue`), which its request decoder applies to every input. */
const wireValue = wire.serializable((_value: unknown): _value is unknown => true, { id: 'gitspace.rpc-envelope.input' });
/** One call, as result-rpc's `decodeRequestEnvelope` reads it: a batch item carries its own `v` too. */
const call = {
  v: z.literal(1),
  path: z.string().min(1),
  input: z.custom<WireValue>((value) => wireValue.decode(value).ok),
  lastEventId: z.string().optional(),
};
const singleSchema = z.strictObject(call);
const batchSchema = (maxBatchItems: number) => z.strictObject({ v: z.literal(1), batch: z.array(z.strictObject({ id: z.string(), ...call })).min(1).max(maxBatchItems) });

/** The calls `text` makes, or null when it is not exactly one single call or one batch of 1 to `maxBatchItems` calls:
 * an unknown key (a body with both `path` and `batch` included) or an input the wire codec refuses is refused. */
export function readRpcEnvelope(text: string, maxBatchItems: number): RpcEnvelope | null {
  const decoded = deserialize(text);
  if (!decoded.ok) return null;
  const single = singleSchema.safeParse(decoded.value);
  if (single.success) {
    const body = serialize(single.data);
    return body.ok ? { items: [{ path: single.data.path, input: single.data.input }], body: body.value } : null;
  }
  const batch = batchSchema(maxBatchItems).safeParse(decoded.value);
  if (!batch.success) return null;
  const body = serialize(batch.data);
  return body.ok ? { items: batch.data.batch.map((item) => ({ path: item.path, input: item.input })), body: body.value } : null;
}

/** Why the account does not answer a call, before anything runs. */
export interface RpcRefusal {
  readonly code: string;
  readonly message: string;
}

/** Where a refused call's reply holds the refusal: the path of its one issue is this and the refusal's code. */
export const REFUSED_ISSUE = 'gitspace/refused';

/** A refusal as the RPC reply its client reads: the framework's own `server/bad-request`. */
export const refusalReply = ({ code, message }: RpcRefusal) => ({ v: 1, status: 'error', error: { _tag: ServerBadRequest.tag, data: { issues: [{ path: [REFUSED_ISSUE, code], message }] } } });
/** The status a client takes that reply with. */
export const REFUSED_STATUS = 400;

const answersSchema = z.object({ v: z.literal(1), batch: z.array(z.object({ id: z.string(), status: z.number(), response: z.custom<WireValue>((value) => wireValue.decode(value).ok) })) });

/** A batch without its `refused` calls, and the whole batch's answer from the answer to the rest: each refused call reads
 * its refusal and no other call notices. Null when no call is left, a single call included. */
export function partlyRefused(envelope: RpcEnvelope, refused: ReadonlyMap<RpcEnvelopeCall, RpcRefusal>): { rest: RpcEnvelope; answer(response: Response): Promise<Response> } | null {
  const items = envelope.items.filter((item) => !refused.has(item));
  const decoded = deserialize(envelope.body);
  const batch = batchSchema(envelope.items.length).safeParse(decoded.ok ? decoded.value : null).data?.batch;
  if (items.length === 0 || batch === undefined) return null;
  const calls = envelope.items.flatMap((item, position) => { const asked = batch[position]; return asked === undefined ? [] : [{ asked, why: refused.get(item) }]; });
  const body = serialize({ v: 1, batch: calls.flatMap(({ asked, why }) => why === undefined ? [asked] : []) });
  if (!body.ok) return null;
  return {
    rest: { items, body: body.value },
    async answer(response) {
      const text = await response.text(), given = deserialize(text);
      const answers = answersSchema.safeParse(given.ok ? given.value : null).data?.batch;
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      const whole = answers && serialize({ v: 1, batch: calls.flatMap(({ asked: { id }, why }) => why === undefined ? answers.filter((answer) => answer.id === id) : [{ id, status: REFUSED_STATUS, response: refusalReply(why) }]) });
      // Anything but a batch's answer (a failure of the whole request) is every call's.
      return new Response(whole?.ok ? whole.value : text, { status: response.status, headers });
    },
  };
}
