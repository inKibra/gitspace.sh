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
