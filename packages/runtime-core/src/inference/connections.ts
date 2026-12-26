import type { AnyModel, Api, Credential, Model, Models, Provider } from '@earendil-works/pi-ai';
import { MODEL_PROVIDER_NAMES, companyProvider, connectionProvider, isSubscriptionProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';
import type { ProfileModels } from './index.js';
import type { CredentialAccount, ResolvedCredential } from './selection.js';

/** A sign-in's kind without its secrets: a provider narrows its models by it. */
const SIGNED_IN: Credential = { type: 'oauth', access: '', refresh: '', expires: 0 };

/** `source` with each company that sells its models on a subscription and by the token as two providers
 * (`model-providers.ts`): the same models at each, the subscription's narrowed to those a sign-in reaches. */
export function connectionProviders(source: readonly Provider[]): readonly Provider[] {
  return source.flatMap(provider => providersNamed(provider.id).map((id): Provider => {
    const name = MODEL_PROVIDER_NAMES[id] ?? provider.name;
    if (id === provider.id) return { ...provider, name };
    const { getAllModels, filterModels, filterAllModels } = provider;
    return {
      ...provider, id, name,
      getModels: () => provider.getModels().map(model => ({ ...model, provider: id })),
      ...(getAllModels ? { getAllModels: () => getAllModels().map(model => ({ ...model, provider: id })) } : {}),
      ...(filterModels ? { filterModels: (models, credential) => filterModels(models, credential ?? SIGNED_IN) } : {}),
      ...(filterAllModels ? { filterAllModels: (models, credential) => filterAllModels(models, credential ?? SIGNED_IN) } : {}),
    };
  }));
}
/** An account the vault lists by company, at the provider it is. */
export function connectionAccount(account: CredentialAccount): CredentialAccount {
  return { ...account, provider: connectionProvider(account.provider, account.type) };
}
/** A credential the vault resolved by company, at the provider it is. */
export function connectionCredential(resolved: ResolvedCredential): ResolvedCredential {
  return { ...resolved, provider: connectionProvider(resolved.provider, resolved.credential.type) };
}

/** `model` as pi has it: pi-ai shapes requests, and reads the messages it wrote, by the company's name. */
export function companyModel<T extends { provider: string }>(model: T): T {
  const provider = companyProvider(model.provider);
  return provider === model.provider ? model : { ...model, provider };
}
/** `provider` as pi runs `companyModel`s on it. */
export function companyProviderOf(provider: Provider): Provider {
  const id = companyProvider(provider.id);
  return id === provider.id ? provider : { ...provider, id };
}

/** The model a request was admitted on, at its provider. */
type Admitted = Pick<AnyModel, 'provider' | 'id'>;
/**
 * `models` as pi's harness sees them: by the company's name, which is what its conversations have stored since before
 * the providers were told apart and what a former release finds there again. Where a name means two providers, it is
 * the one `admitted` runs at, else the subscription, else the API.
 */
export function harnessModels(models: ProfileModels, admitted?: Admitted): ProfileModels;
export function harnessModels(models: Models, admitted?: Admitted): Models;
export function harnessModels(models: Models, admitted?: Admitted): Models {
  const providers = (company: string) => admitted !== undefined && companyProvider(admitted.provider) === company ? [admitted.provider, ...providersNamed(company).filter(id => id !== admitted.provider)] : providersNamed(company);
  const seen = (rows: readonly AnyModel[]) => {
    const names = new Set<string>();
    return [...rows].sort((left, right) => Number(right.provider === admitted?.provider) - Number(left.provider === admitted?.provider)).map(companyModel).filter(row => { const key = JSON.stringify([row.type ?? 'chat', row.provider, row.id]); if (names.has(key)) return false; names.add(key); return true; });
  };
  /** The row `model` names, at the provider it runs at. */
  function held<T extends Model<Api>>(model: T): T {
    if (isSubscriptionProvider(model.provider)) return model;
    const provider = providers(model.provider).find(id => id === admitted?.provider && model.id === admitted.id || models.getModel(id, model.id) !== undefined);
    return provider === undefined || provider === model.provider ? model : { ...model, provider };
  }
  const chat = (company: string | undefined) => company === undefined ? models.getModels() : providers(company).flatMap(id => models.getModels(id));
  return {
    ...models,
    getProviders: () => { const names = new Set<string>(); return models.getProviders().map(companyProviderOf).filter(({ id }) => !names.has(id) && names.add(id)); },
    getProvider: id => providers(id).map(name => models.getProvider(name)).find(provider => provider !== undefined),
    getModels: company => seen(chat(company)).filter((row): row is Model<Api> => (row.type ?? 'chat') === 'chat'),
    getModel: (company, id) => { const found = providers(company).map(name => models.getModel(name, id)).find(model => model !== undefined); return found && companyModel(found); },
    getAvailable: async (company, options) => seen((await Promise.all((company === undefined ? [undefined] : providers(company)).map(id => models.getAvailable(id, options)))).flat()).filter((row): row is Model<Api> => (row.type ?? 'chat') === 'chat'),
    stream: (model, context, options) => models.stream(held(model), context, options),
    complete: (model, context, options) => models.complete(held(model), context, options),
    streamSimple: (model, context, options) => models.streamSimple(held(model), context, options),
    completeSimple: (model, context, options) => models.completeSimple(held(model), context, options),
    streamDeferred: (model, handle, options) => models.streamDeferred(held(model), handle, options),
    fetchDeferred: (model, handle, options) => models.fetchDeferred(held(model), handle, options),
    cancelDeferred: (model, handle, options) => models.cancelDeferred(held(model), handle, options),
  };
}
