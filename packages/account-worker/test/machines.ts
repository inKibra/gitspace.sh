import { env } from 'cloudflare:test';
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';

/** A paired computer as the fleet catalog holds it; `owner`: whose own computer it is, null for a team machine. */
export function computer(id: string, owner: string | null = null): FleetMachineDefinition {
  return {
    id, label: id, kind: 'physical', provider: 'physical', state: 'online', desiredState: 'online', rpcEndpoint: `/tunnel/${id}/rpc`, notes: '', lifecycleRevision: 1, operationId: null, error: null,
    ...(owner === null ? {} : { owner }),
  };
}

/** Lists enrolled machines in the fleet catalog, as pairing does: a machine it doesn't hold is refused everything. */
export async function listComputers(ids: readonly string[], owner: string | null = null): Promise<void> {
  const catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
  for (const id of ids) await catalog.putMachine(computer(id, owner));
}
