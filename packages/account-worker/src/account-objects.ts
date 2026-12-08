// How the Worker names its Durable Objects. A per-principal object (settings, MCP connections, skills) is named by
// the principal id; a team object by the account id, or by a name built from it (`${accountId}:${projectId}`).
// The account's first Owner has the account id as principal id, so both resolve to the same objects for the owner,
// except skills and the SSH key of the first Owner's own machines: the account id's skills object and its Git identity
// are the team's, and the first Owner's own are in `personalObjectName`'s object.
// Both use `get(idFromName)` because the dev Miniflare runtime predates `getByName`; the ids are the same.

/** The object of `binding` that belongs to one principal (person, bot or system). */
export function principalObject<T extends Rpc.DurableObjectBranded | undefined>(binding: DurableObjectNamespace<T>, principalId: string): DurableObjectStub<T> {
  return binding.get(binding.idFromName(principalId));
}

/** The object of `binding` that belongs to the account: named by the account id or a name scoped under it. */
export function accountObject<T extends Rpc.DurableObjectBranded | undefined>(binding: DurableObjectNamespace<T>, name: string): DurableObjectStub<T> {
  return binding.get(binding.idFromName(name));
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
