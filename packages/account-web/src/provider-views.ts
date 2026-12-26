// A profile's providers as the message box and the transcript name them. The server lists accounts by company; a company
// that sells its models twice is two providers here, a subscription and its API (`model-providers.ts`).
import type { ProviderView } from '@gitspace/protocol';
import { MODEL_PROVIDER_NAMES, connectionProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';
import type { ProviderAuthView } from './GitSpaceShell.js';

/** Each provider and whether something of it is connected. `runs`: providers whose models the session offers, which a
 * person's own account may be behind: those count as connected. */
export function providerAuthViews(views: readonly ProviderView[], runs: ReadonlySet<string>): ProviderAuthView[] {
  return views.flatMap((view) => {
    const ids = providersNamed(view.id);
    return ids.map((id) => ({ id, name: MODEL_PROVIDER_NAMES[id] ?? view.name, hasAuth: runs.has(id) || (ids.length === 1 ? view.hasAuth : view.accounts.some((account) => !account.disabled && connectionProvider(view.credentialProvider, account.type) === id)) }));
  });
}
/** A provider's name, by those listed; its id until they are. */
export function providerName(providers: readonly ProviderAuthView[] | undefined, id: string): string {
  return MODEL_PROVIDER_NAMES[id] ?? providers?.find((provider) => provider.id === id)?.name ?? id;
}
/** The provider an account is at, by name: an Anthropic sign-in is a Claude subscription. Undefined for one not listed. */
export function accountProviderName(views: readonly ProviderView[], accountId: string): string | undefined {
  for (const view of views) for (const account of view.accounts) if (account.id === accountId) return MODEL_PROVIDER_NAMES[connectionProvider(view.credentialProvider, account.type)] ?? view.name;
  return undefined;
}
