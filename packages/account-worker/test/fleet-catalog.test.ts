import { env, SELF } from 'cloudflare:test';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { createSignedControlRequest, credentialProtocolBase64 } from '@gitspace/protocol';
import { describe, expect, it } from 'vitest';

describe('fleet machine metadata', () => {
  it('persists shared machine notes, sandbox kind and whether agents may attach it', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: 'Bun and Android SDK', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    await catalog.putMachine({ id: 'sandbox-a', label: 'Build sandbox', state: 'offline', rpcEndpoint: null, kind: 'sandbox', provider: 'cloudflare-sandbox', notes: 'No production credentials', desiredState: 'offline', lifecycleRevision: 1, operationId: null, error: null });
    expect(await catalog.listMachines()).toEqual([
      { id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: 'Bun and Android SDK', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null },
      { id: 'sandbox-a', label: 'Build sandbox', state: 'offline', rpcEndpoint: null, kind: 'sandbox', provider: 'cloudflare-sandbox', notes: 'No production credentials', desiredState: 'offline', lifecycleRevision: 1, operationId: null, error: null },
    ]);
    const desktop = await catalog.getMachine('machine-a');
    if (!desktop) throw new Error('Desktop missing');
    // Forbidding agents is a change of its own, and so is allowing them again.
    await catalog.putMachine({ ...desktop, agentsMayAttach: false });
    expect(await catalog.getMachine('machine-a')).toMatchObject({ agentsMayAttach: false });
    await catalog.putMachine({ ...desktop, agentsMayAttach: true });
    expect(await catalog.getMachine('machine-a')).toMatchObject({ agentsMayAttach: true });
  });

  it('keeps whose machine it is: a machine recorded before owners is the team\'s, and is given to a person and back', async () => {
    const catalog = env.FLEET_CATALOG.getByName(`fleet-${crypto.randomUUID()}`);
    await catalog.putMachine({ id: 'machine-a', label: 'Desktop', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    expect(await catalog.getMachine('machine-a')).not.toHaveProperty('owner');
    expect(await catalog.setMachineOwner('machine-a', 'p-ada')).toMatchObject({ owner: 'p-ada' });
    // An owner change alone is a change: nothing else about the machine moved.
    expect(await catalog.listMachines()).toEqual([expect.objectContaining({ id: 'machine-a', owner: 'p-ada' })]);
    // A machine's own startup report keeps who owns it.
    await catalog.reportMachine({ id: 'machine-a', label: 'Desktop (renamed)', state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
    expect(await catalog.getMachine('machine-a')).toMatchObject({ label: 'Desktop (renamed)', owner: 'p-ada' });
    expect(await catalog.setMachineOwner('machine-a', null)).not.toHaveProperty('owner');
    expect(await catalog.getMachine('machine-a')).not.toHaveProperty('owner');
    // A synchronous DO method's rejection reaches `rejects` only through a plain promise, as in sandbox-provisioner.test.ts.
    await expect(Promise.resolve(catalog.setMachineOwner('machine-b', 'p-ada'))).rejects.toThrow('Machine does not exist');
  });
});
