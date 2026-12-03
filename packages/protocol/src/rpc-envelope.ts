// The one reading of a result-rpc request body that an admission guard and the procedure handler behind it share. A
// guard that reads the body on its own can admit calls the handler doesn't run, and the handler can run calls the
// guard never checked: result-rpc reads a body that is not a valid single call as a batch, so a body with a decoy
// `path`, an `input` its wire codec refuses and a `batch` ran the batch unchecked. Here the body is deserialized as
// result-rpc deserializes it, every key and every input is checked, and the handler is given the envelope serialized
// again from the checked calls alone (`RpcEnvelope.body`), so it runs exactly `RpcEnvelope.items`.
import { deserialize, serialize, wire, type WireValue } from 'result-rpc';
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
