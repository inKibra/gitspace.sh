import type { GitSpaceSandbox, ProviderEnv } from '../src/index.js';

function unbound(): never {
  throw new Error('The Sandbox namespace is not bound in tests; mock getSandbox');
}

/** The `Sandbox` binding; tests reach objects through a mocked `getSandbox`, so every method throws. */
const sandboxNamespace: DurableObjectNamespace<GitSpaceSandbox> = {
  newUniqueId: unbound,
  idFromName: unbound,
  idFromString: unbound,
  get: unbound,
  getByName: unbound,
  jurisdiction: unbound,
};

export const TEST_ACCOUNT_ID = 'user-a';
export const TEST_PROVIDER_IMAGE = 'registry.example/gitspace:1';

/** A full provider env: wrangler's bindings plus the provider vars, with `overrides` applied. */
export function testEnv(overrides: Partial<ProviderEnv> = {}): ProviderEnv {
  return {
    SANDBOX_HOSTNAME: 'sandboxes.gitspace.sh',
    Sandbox: sandboxNamespace,
    PROVIDER_ACCOUNT_ID: TEST_ACCOUNT_ID,
    PROVIDER_IMAGE: TEST_PROVIDER_IMAGE,
    ...overrides,
  };
}
