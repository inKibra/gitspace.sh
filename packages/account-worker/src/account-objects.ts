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

export function spaceContextName(accountId: string, projectId: string, spaceId: string): string {
  return compactObjectName(JSON.stringify([accountId, projectId, spaceId]), `ctx.${accountId}.${projectId}.${spaceId}`);
}

export function browserSessionName(accountId: string, projectId: string, workspaceId: string): string {
  return compactObjectName(`${accountId}:${projectId}:${workspaceId}`, `bs.${accountId}.${projectId}.${workspaceId}`);
}

// How the Worker names its Durable Objects. A per-principal object (settings, MCP connections, skills) is named by
// the principal id; a team object by the account id, or by a name built from it (`${accountId}:${projectId}`).
// The account's first Owner has the account id as principal id, so both resolve to the same objects for the owner.
// Both use `get(idFromName)` because the dev Miniflare runtime predates `getByName`; the ids are the same.

/** The object of `binding` that belongs to one principal (person, bot or system). */
export function principalObject<T extends Rpc.DurableObjectBranded | undefined>(binding: DurableObjectNamespace<T>, principalId: string): DurableObjectStub<T> {
  return binding.get(binding.idFromName(principalId));
}

/** The object of `binding` that belongs to the account: named by the account id or a name scoped under it. */
export function accountObject<T extends Rpc.DurableObjectBranded | undefined>(binding: DurableObjectNamespace<T>, name: string): DurableObjectStub<T> {
  return binding.get(binding.idFromName(name));
}

/** The ids of the account's principals, from the vault's registry; a vault without principals has only the owner. */
export async function accountPrincipalIds(env: Env, accountId: string): Promise<string[]> {
  const principals = (await accountObject(env.CREDENTIALS, accountId).deviceRegistrySnapshot())?.principals;
  return principals?.length ? principals.map((principal) => principal.principalId) : [accountId];
}
