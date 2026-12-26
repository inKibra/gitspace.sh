import { z } from 'zod';

/**
 * Two companies sell their models twice: on a subscription somebody signs in to, and by the token on an API key. Each
 * is a provider of its own: a profile allows, a role names and a person picks `claude-subscription/<model>` or
 * `anthropic/<model>` (Anthropic's API), `chatgpt-subscription/<model>` or `openai/<model>`.
 *
 * pi, the transcripts it writes, and the credential store know only the company, under the API's name. Releases before
 * the four were told apart know only that name too, so every record they may read again keeps it, with the provider
 * beside it (`connection`).
 */
const SUBSCRIPTION_COMPANIES: Readonly<Record<string, string>> = { 'claude-subscription': 'anthropic', 'chatgpt-subscription': 'openai' };
const COMPANY_SUBSCRIPTIONS: Readonly<Record<string, string>> = { anthropic: 'claude-subscription', openai: 'chatgpt-subscription' };
const own = (names: Readonly<Record<string, string>>, name: string): string | undefined => Object.hasOwn(names, name) ? names[name] : undefined;

/** The company's name for `provider`, as pi and the credential store have it; any other provider's own. */
export function companyProvider(provider: string): string {
  return own(SUBSCRIPTION_COMPANIES, provider) ?? provider;
}
/** The provider an account stored under `company` is: a signed-in Anthropic account is a Claude subscription. */
export function connectionProvider(company: string, type: 'oauth' | 'api_key'): string {
  return (type === 'oauth' ? own(COMPANY_SUBSCRIPTIONS, company) : undefined) ?? company;
}
/** The providers a name from before they were told apart may mean, the subscription first; `[provider]` otherwise. */
export function providersNamed(provider: string): readonly string[] {
  const subscription = own(COMPANY_SUBSCRIPTIONS, provider);
  return subscription === undefined ? [provider] : [subscription, provider];
}
/** Whether `provider` is a subscription that shares its company with an API. */
export function isSubscriptionProvider(provider: string): boolean {
  return own(SUBSCRIPTION_COMPANIES, provider) !== undefined;
}
/** The four by name: a company's own name would not tell them apart. */
export const MODEL_PROVIDER_NAMES: Readonly<Record<string, string>> = {
  'claude-subscription': 'Claude subscription', anthropic: 'Anthropic API', 'chatgpt-subscription': 'ChatGPT subscription', openai: 'OpenAI API',
};

/** A model as a record names it: `provider` the company's name, `connection` the provider when the company has two.
 * A record of a former release has no `connection`: `providersNamed` says what it may mean. */
export const StoredModelSchema = z.object({ provider: z.string().min(1), modelId: z.string().min(1), connection: z.string().min(1).optional() });
export type StoredModel = z.infer<typeof StoredModelSchema>;
export function storedModel(provider: string, modelId: string): StoredModel {
  const company = companyProvider(provider);
  return { provider: company, modelId, ...(providersNamed(company).length > 1 ? { connection: provider } : {}) };
}
/** A model somebody named `<provider>/<modelId>`: in a script, an agent's file, or a tab of a release before the four. A
 * company's own name says nothing of which of its two providers is meant, so it stays without a `connection`. */
export function namedModel(provider: string, modelId: string): StoredModel {
  return isSubscriptionProvider(provider) ? storedModel(provider, modelId) : { provider, modelId };
}
/** The providers a stored model may be at, first preferred. */
export function storedModelProviders(model: Pick<StoredModel, 'provider' | 'connection'>): readonly string[] {
  return model.connection === undefined ? providersNamed(model.provider) : [model.connection];
}
