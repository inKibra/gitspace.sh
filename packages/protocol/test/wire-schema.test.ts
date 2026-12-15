import { describe, expect, it } from 'bun:test';
import { contractDigest, rpc } from 'result-rpc';
import { wire } from '../src/json-wire.js';
import { streamCodec } from '../src/stream-codec.js';

/** Whether `codec.schema` has been read: the patched result-rpc replaces the getter with its value on the first read. */
function schemaBuilt(codec: object): boolean {
  return Object.getOwnPropertyDescriptor(codec, 'schema')?.get === undefined;
}

describe('RPC codec contract schemas', () => {
  it('are built by the contract digest, not by constructing a codec or declaring a procedure', () => {
    const item = wire.object({
      id: wire.integer({ min: 1 }), tags: wire.array(wire.enum(['a', 'b'])), note: wire.optional(wire.nullable(wire.string)),
      kind: wire.literal('x'), extra: wire.record(wire.number),
    });
    const input = wire.object({ projectId: wire.string });
    const output = wire.union([item, wire.null]);
    const context = rpc.context();
    const contract = context.contract({ list: context.procedure().input(input).output(output).query() });
    expect([item, input, output].map(schemaBuilt)).toEqual([false, false, false]);

    // The digest result-rpc 0.5.0 gives this contract with every schema built at construction.
    expect(contractDigest(contract)).toBe('672611e1563f736a');
    expect([item, input, output].map(schemaBuilt)).toEqual([true, true, true]);
    expect(contractDigest(contract)).toBe('672611e1563f736a');
  });

  it('keep result-rpc\'s canonical form: sorted keys, each member as its own schema string', () => {
    const codec = wire.object({ b: wire.string, a: wire.integer({ min: 1 }) });
    expect(schemaBuilt(codec)).toBe(false);
    expect(codec.schema).toBe(String.raw`["object",[["a","[\"integer\",1,null]"],["b","[\"string\"]"]]]`);
    expect(schemaBuilt(codec)).toBe(true);
    expect({ ...codec }.schema).toBe(codec.schema);
  });

  it('a stream names its event codec\'s schema in its id and builds neither when declared', () => {
    const event = wire.object({ a: wire.string });
    const stream = streamCodec(event);
    expect([event, stream].map(schemaBuilt)).toEqual([false, false]);
    expect(stream.schema).toBe(String.raw`["serializable","gitspace/stream/v1:[\"object\",[[\"a\",\"[\\\"string\\\"]\"]]]"]`);
    expect([event, stream].map(schemaBuilt)).toEqual([true, true]);
  });
});
