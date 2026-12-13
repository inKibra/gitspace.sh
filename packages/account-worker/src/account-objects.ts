import { createHash } from 'node:crypto';

const PLAIN_CELL_KEY = /^[A-Za-z0-9_.-]+$/u;
const MAX_CELL_KEY_LENGTH = 160;
const MAX_ENCODED_DO_NAME_BYTES = 118; // Cell encodes non-plain names as `b.<base64url>` (2 + ceil(118 * 4/3) = 160).
const utf8 = new TextEncoder();

/** Cell-safe Durable Object name: keeps `legacy` verbatim whenever it fits Cell's 160-character key limit
 * (118 UTF-8 bytes when containing non-plain chars like `:` or JSON quotes), preserving all existing DO storage.
 * Longer names fall back to a plain `[A-Za-z0-9_.-]` key (`<= 160` chars) or a deterministic SHA-256 key (`h.<hex>`). */
export function compactObjectName(legacy: string, plainFallback: string): string {
  if (PLAIN_CELL_KEY.test(legacy) && !legacy.startsWith('b.') && !legacy.startsWith('u.') && legacy.length <= MAX_CELL_KEY_LENGTH) return legacy;
  if (utf8.encode(legacy).byteLength <= MAX_ENCODED_DO_NAME_BYTES) return legacy;
  if (PLAIN_CELL_KEY.test(plainFallback) && !plainFallback.startsWith('b.') && !plainFallback.startsWith('u.') && plainFallback.length <= MAX_CELL_KEY_LENGTH) {
    return plainFallback;
  }
  return `h.${createHash('sha256').update(legacy).digest('hex')}`;
}

/** A workspace's context object's name: its legacy JSON name, or on a Cell install (`CELL_OBJECT_KEYS`) a compact one
 * where the legacy name is past Cell's key limit. Cloudflare has no such limit, and its objects keep their legacy names:
 * a compact name there would open an empty object beside the one holding the workspace's goals, journal and reviews. */
export function spaceContextName(env: Pick<Env, 'CELL_OBJECT_KEYS'>, accountId: string, projectId: string, spaceId: string): string {
  const legacy = JSON.stringify([accountId, projectId, spaceId]);
  return env.CELL_OBJECT_KEYS === 'true' ? compactObjectName(legacy, `ctx.${accountId}.${projectId}.${spaceId}`) : legacy;
}

/** A workspace's cloud browser session object's name, kept as `spaceContextName` keeps a context object's. */
export function browserSessionName(env: Pick<Env, 'CELL_OBJECT_KEYS'>, accountId: string, projectId: string, workspaceId: string): string {
  const legacy = `${accountId}:${projectId}:${workspaceId}`;
  return env.CELL_OBJECT_KEYS === 'true' ? compactObjectName(legacy, `bs.${accountId}.${projectId}.${workspaceId}`) : legacy;
}

// How the Worker names its Durable Objects. A per-principal object (settings, MCP connections, skills) is named by
// the principal id; a team object by the account id, or by a name built from it (`${accountId}:${projectId}`).
// The account's first Owner has the account id as principal id, so both resolve to the same objects for the owner,
// except skills and the SSH key of the first Owner's own machines: the account id's skills object and its Git identity
// are the team's, and the first Owner's own are in `personalObjectName`'s object.
// Both use `get(idFromName)` because the dev Miniflare runtime predates `getByName`; the ids are the same.

const OVERLOADED_CALLS = /\bhas \d+ calls in flight\b/u;
const OVERLOAD_RETRY_DELAYS_MS = [100, 250, 500];

/** Wraps a Durable Object stub to retry transient Cell `Overloaded` refusals (`has N calls in flight`).
 * Cell rejects overloaded calls before invoking the callee, so repeating them never double-runs work. */
function withOverloadRetry<T extends Rpc.DurableObjectBranded | undefined>(stub: DurableObjectStub<T>): DurableObjectStub<T> {
  return new Proxy(stub, {
    get(target, property) {
      if (typeof property === 'symbol' || property === 'then' || property === 'catch' || property === 'finally' || property === 'id' || property === 'name') {
        return Reflect.get(target, property, target);
      }
      const member = Reflect.get(target, property, target);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        const invoke = () => Reflect.apply(member, target, args);
        const first = invoke();
        if (!first || typeof (first as PromiseLike<unknown>).then !== 'function') return first;
        return (async () => {
          let attempt = 0;
          let current = first as Promise<unknown>;
          while (true) {
            try { return await current; }
            catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              const delay = OVERLOAD_RETRY_DELAYS_MS[attempt++];
              if (delay === undefined || !OVERLOADED_CALLS.test(message)) throw error;
              await new Promise(resolve => setTimeout(resolve, delay + Math.floor(Math.random() * 50)));
              current = invoke() as Promise<unknown>;
            }
          }
        })();
      };
    },
  });
}

/** The object of `binding` that belongs to one principal (person, bot or system). */
export function principalObject<T extends Rpc.DurableObjectBranded | undefined>(binding: DurableObjectNamespace<T>, principalId: string): DurableObjectStub<T> {
  return withOverloadRetry(binding.get(binding.idFromName(principalId)));
}

/** The object of `binding` that belongs to the account: named by the account id or a name scoped under it. */
export function accountObject<T extends Rpc.DurableObjectBranded | undefined>(binding: DurableObjectNamespace<T>, name: string): DurableObjectStub<T> {
  return withOverloadRetry(binding.get(binding.idFromName(name)));
}

/** The name of `principalId`'s own object of `USER_SKILLS`, and of `USER_SETTINGS` for the Git identity their own
 * machines use: the principal id, except for the first Owner, whose own are `${accountId}:first-owner`, apart from the
 * team's (the account id's object, which held theirs before). */
export function personalObjectName(accountId: string, principalId: string): string {
  return principalId === accountId ? `${accountId}:first-owner` : principalId;
}

/** The ids of the account's principals, from the vault's registry; a vault without principals has only the owner. */
export async function accountPrincipalIds(env: Env, accountId: string): Promise<string[]> {
  const principals = (await accountObject(env.CREDENTIALS, accountId).deviceRegistrySnapshot())?.principals;
  return principals?.length ? principals.map((principal) => principal.principalId) : [accountId];
}
