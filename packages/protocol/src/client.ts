import { createBrowserClient } from 'result-rpc/client';
import { decodeApiKey, createSignedRpcFetch, deviceProtocolBase64, type ApiKey } from './device-grant.js';
import { gitspaceContract } from './rpc-contract.js';
import { createRoutedTransport } from './routed-transport.js';

export interface GitSpaceClientOptions {
  /** A legacy `gsk_…` API key. Settings no longer creates them, and each is revoked 30 days after its account first ran
   * the release that stopped (TEAMS-DESIGN §10): a script signs in as a bot with a client secret instead. */
  key: string | ApiKey;
  /** Override the account RPC endpoint baked into the key. It forwards machine work to the current holder. */
  url?: string;
  fetch?: typeof globalThis.fetch;
}

export class InvalidApiKeyError extends Error {
  constructor() {
    super('The GitSpace API key is malformed or obsolete. API keys are no longer created: make a bot in Settings › People & roles and give it a client secret.');
    this.name = 'InvalidApiKeyError';
  }
}

/**
 * Typed GitSpace client for scripts and services. Every call returns a
 * `Result`; subscriptions are async iterators. Requests are signed with the
 * key's device identity and sent to the account, which forwards each to
 * whichever machine holds the space it names - the caller sees one account,
 * not a fleet.
 */
export function createGitSpaceClient(options: GitSpaceClientOptions) {
  const key = typeof options.key === 'string' ? decodeApiKey(options.key) : options.key;
  if (!key) throw new InvalidApiKeyError();
  return createBrowserClient({
    contract: gitspaceContract,
    transport: createRoutedTransport({
      homeUrl: options.url ?? key.rpcUrl,
      fetch: createSignedRpcFetch({ deviceId: key.deviceId, userId: key.userId, signingPrivateKey: deviceProtocolBase64.decode(key.signingPrivateKey), ...(options.fetch ? { fetch: options.fetch } : {}) }),
    }),
  });
}
export type GitSpaceClient = ReturnType<typeof createGitSpaceClient>;
