// The vault's principal tables: the account owner is seeded as its first principal and published in the registry snapshot.
import { env, runInDurableObject } from 'cloudflare:test';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { describe, expect, it } from 'vitest';
import { CredentialVaultDO } from '../src/application.js';

async function bootstrapped() {
  const userId = crypto.randomUUID();
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(91)) });
  return { userId, vault };
}

describe('vault principals', () => {
  it('holds exactly the owner, under the account id, after bootstrap', async () => {
    const { userId, vault } = await bootstrapped();
    const snapshot = await vault.deviceRegistrySnapshot();
    expect(snapshot?.principals).toEqual([{ principalId: userId, kind: 'person', displayName: null, createdAt: expect.any(Number) }]);
    expect(snapshot?.devicePrincipals).toEqual([]);
  });

  it('seeds the owner when a vault created before the principal tables next opens', async () => {
    const { userId, vault } = await bootstrapped();
    await runInDurableObject(vault, (_instance, state) => {
      state.storage.sql.exec('DELETE FROM principals');
      new CredentialVaultDO(state, env);
    });
    const principals = await runInDurableObject(vault, (_instance, state) => state.storage.sql.exec<{ principal_id: string; kind: string }>('SELECT principal_id, kind FROM principals').toArray());
    expect(principals).toEqual([{ principal_id: userId, kind: 'person' }]);
  });
});
