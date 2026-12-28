/**
 * Stored values as JSON and back, for moving a Durable Object's storage to another install (`object-move.ts`): what JSON
 * cannot carry is tagged. A value of a kind not listed here fails the move rather than arrive as something else.
 */

/** The tag's key; an object that has it is itself tagged, so no stored object is taken for one. */
const TAG = '$moved';

const SPECIAL_NUMBERS: Readonly<Record<string, number>> = { 'NaN': NaN, 'Infinity': Infinity, '-Infinity': -Infinity };

/** A key-value entry's value, or one column of a row, as plain JSON data. */
export function encodeMoved(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : { [TAG]: 'number', value: String(value) };
  if (value === undefined) return { [TAG]: 'undefined' };
  if (typeof value === 'bigint') return { [TAG]: 'bigint', value: String(value) };
  if (value instanceof ArrayBuffer) return { [TAG]: 'ArrayBuffer', value: Buffer.from(value).toString('base64') };
  if (value instanceof Uint8Array) return { [TAG]: 'Uint8Array', value: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  if (value instanceof Date) return { [TAG]: 'Date', value: value.getTime() };
  if (value instanceof Map) return { [TAG]: 'Map', value: [...value].map(([key, item]) => [encodeMoved(key), encodeMoved(item)]) };
  if (value instanceof Set) return { [TAG]: 'Set', value: [...value].map(encodeMoved) };
  if (Array.isArray(value)) return value.map(encodeMoved);
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const encoded = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeMoved(item)]));
    return TAG in encoded ? { [TAG]: 'object', value: encoded } : encoded;
  }
  throw new TypeError('This object stores a kind of value the move does not know');
}

const malformed = () => new TypeError('A moved value is malformed');

function decodedObject(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeMoved(item)]));
}

function decodedBytes(value: unknown): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string') throw malformed();
  return new Uint8Array(Buffer.from(value, 'base64'));
}

export function decodeMoved(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeMoved);
  if (typeof value !== 'object' || value === null) return value;
  if (!(TAG in value)) return decodedObject(value);
  const inner: unknown = 'value' in value ? value.value : undefined;
  switch (value[TAG]) {
    case 'undefined': return undefined;
    case 'number': if (typeof inner === 'string' && inner in SPECIAL_NUMBERS) return SPECIAL_NUMBERS[inner]; break;
    case 'bigint': if (typeof inner === 'string') return BigInt(inner); break;
    case 'ArrayBuffer': return decodedBytes(inner).buffer;
    case 'Uint8Array': return decodedBytes(inner);
    case 'Date': if (typeof inner === 'number') return new Date(inner); break;
    case 'Map': if (Array.isArray(inner)) return new Map(inner.map((pair: unknown) => {
      if (!Array.isArray(pair)) throw malformed();
      return [decodeMoved(pair[0]), decodeMoved(pair[1])];
    })); break;
    case 'Set': if (Array.isArray(inner)) return new Set(inner.map(decodeMoved)); break;
    case 'object': if (typeof inner === 'object' && inner !== null) return decodedObject(inner); break;
  }
  throw malformed();
}
