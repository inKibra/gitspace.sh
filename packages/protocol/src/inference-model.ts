// What an inference profile holds, read and changed as Settings shows it: the models it allows, by provider; its roles,
// each a model with what it falls back to, a thinking level and a context limit; and what runs once some of that
// changes. Nothing here asks the server. A change is a function from a profile's form to the next, so it can be made
// again on whatever the form is by then.
import type { ProviderView } from './index.js';
import { BUILT_IN_MODEL_ROLES, MIN_CONTEXT_LIMIT, isRecord, parseModelRoleSelector, serviceSelectorsOf, standIn, type ModelRoleSelector } from './inference.js';
import { BUILT_IN_ROLE_NOTES, SAME_AS_PROJECT, allowsModel, contextLimitsOf, limitTokens, patternAllows, personalKinds, roleLabel, rootSettings, withContextLimits, type ContextLimit, type ModelProvider, type PersonModel, type ProfileForm, type TeamInference, type TeamProfile } from './inference-profiles.js';
import { GITSPACE_PROVIDER } from './credits.js';
import { MODEL_PROVIDER_NAMES, companyProvider, connectionProvider, isSubscriptionProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';

type Settings = ProfileForm['settings'];
export type Thinking = NonNullable<ModelRoleSelector['thinking']>;
/** A change to a profile, made on its form as it is then. */
export type ProfileChange = (form: ProfileForm) => ProfileForm;

/** "Riverbend Bakery", "Oven Ops and Storefront", "Oven Ops, Storefront and Menu". */
export function listed(names: readonly string[], word: 'and' | 'or' = 'and'): string {
  return names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} ${word} ${names[names.length - 1] ?? ''}`;
}
/** Projects by name, or how many there are when naming them would be too long. */
export const places = (names: readonly string[]): string => names.length > 3 ? `${names.length} projects` : listed(names);
export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

// ── Providers and their models ──
/** A model at a provider: `id` is `<provider>/<model>`. `window`: the tokens it reads at once; null when not known. */
export interface NamedModel { id: string; provider: string; name: string; window: number | null; images: boolean }
/** Every provider with its models, and names for those it doesn't know. */
export interface Catalog { providers: readonly ModelProvider[]; provider(id: string): ModelProvider; model(id: string): NamedModel; full(id: string): string }

/** The order the providers come in; those not named follow by name. */
const FIRST = ['claude-subscription', 'anthropic', 'chatgpt-subscription', 'openai', 'google', 'google-vertex', 'amazon-bedrock', 'gitspace'];
const place = (id: string): number => { const at = FIRST.indexOf(id); return at < 0 ? FIRST.length : at; };
/** The provider of `<provider>/<model>`. */
export const providerOf = (model: string): string => model.slice(0, Math.max(0, model.indexOf('/')));
const baseOf = (model: string): string => model.slice(model.indexOf('/') + 1);

export function catalogOf(known: readonly ModelProvider[]): Catalog {
  const providers = [...known].sort((left, right) => place(left.id) - place(right.id) || left.name.localeCompare(right.name));
  const byId = new Map(providers.map((entry) => [entry.id, entry]));
  const models = new Map(providers.flatMap((entry) => entry.models.map((model): [string, NamedModel] => [`${entry.id}/${model.id}`, { id: `${entry.id}/${model.id}`, provider: entry.id, name: model.name, window: model.contextWindow, images: model.images }])));
  const provider = (id: string): ModelProvider => byId.get(id) ?? { id, name: MODEL_PROVIDER_NAMES[id] ?? (id === GITSPACE_PROVIDER ? 'GitSpace credits' : id), company: companyProvider(id), connect: { signIn: false, apiKey: false, credits: false }, models: [] };
  const model = (id: string): NamedModel => models.get(id) ?? { id, provider: providerOf(id), name: baseOf(id), window: null, images: false };
  return { providers, provider, model, full: (id) => { const named = model(id); return named.provider ? `${named.name} · ${provider(named.provider).name}` : named.name; } };
}

/** What connects a provider, as people name it: "Claude subscription" for a sign-in, "OpenAI API key" for a key. */
export function credentialName(provider: ModelProvider, type: Account['type']): string {
  return type === 'oauth' || provider.connect.credits || provider.id === GITSPACE_PROVIDER ? provider.name : `${provider.name} key`;
}

// ── A profile, read ──
/** A profile's form read by the catalog it is shown with. `roles`: each set role's selectors, in the order tried. `own`:
 * the kinds of people's own accounts that pay (`personalKinds`); null for any of an allowed provider. */
export interface Held { name: string; settings: Settings; own: readonly string[] | null; roles: Readonly<Record<string, readonly string[]>>; limits: Readonly<Record<string, ContextLimit>>; notes: Readonly<Record<string, string>>; ownModels: boolean; catalog: Catalog }

const strings = (value: Settings[string] | undefined): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
const unique = (values: readonly string[]): string[] => [...new Set(values)];
const record = (value: Settings[string] | undefined): Record<string, Settings[string]> => isRecord(value) ? value : {};

export function held(name: string, form: ProfileForm, catalog: Catalog): Held {
  const settings = rootSettings(form.settings);
  const roles = Object.fromEntries(Object.entries(record(settings.modelRoles)).map(([role, value]): [string, string[]] => [role, strings(value).filter(Boolean)]).filter(([, chain]) => chain.length));
  return { name, settings, own: personalKinds(settings), roles, limits: contextLimitsOf(settings), notes: form.roleNotes, ownModels: form.ownModels, catalog };
}

/** Whether people's own accounts of `provider` pay in a profile, before the team's; `type`: of one kind only. */
export function ownPays({ own }: Pick<Held, 'own'>, provider: string, type?: Account['type']): boolean {
  if (own === null) return true;
  const company = companyProvider(provider), kinds = type ? [type] : isSubscriptionProvider(provider) ? ['oauth'] : providersNamed(company).length > 1 ? ['api_key'] : ['oauth', 'api_key'];
  return kinds.some((kind) => own.includes(`${company}:${kind === 'oauth' ? 'subscription' : 'api_key'}`));
}
/** Lets people's own accounts pay first, of every allowed provider, or none of them. */
export function withOwnFirst(first: boolean): ProfileChange {
  return (form) => {
    const settings = rootSettings(form.settings), { providers: _was, ...others } = settings, { personal: _kinds, ...rest } = record(settings.providers);
    const providers = { ...rest, ...(first ? {} : { personal: [] }) };
    return { ...form, settings: Object.keys(providers).length ? { ...others, providers } : others };
  };
}
/** Who pays in a profile, in a sentence or two. */
export function paysText(profile: Held): string {
  const { own, catalog } = profile;
  if (own === null) return 'A person’s own connection is used first for their work, then the team’s. Automations use only the team’s.';
  if (own.length === 0) return 'Only the team’s connections are used here, not people’s own.';
  const names = own.map((kind) => { const split = kind.lastIndexOf(':'), type = kind.slice(split + 1) === 'subscription' ? 'oauth' : 'api_key'; return credentialName(catalog.provider(connectionProvider(kind.slice(0, split), type)), type); });
  return `A person’s own ${listed(names, 'or')} is used first for their work, then the team’s. Nothing else of their own is used here. Automations use only the team’s.`;
}

const slashAt = (model: string): [string, string] => [providerOf(model), baseOf(model)];
/** Whether a profile allows `<provider>/<model>`. */
export const allows = (profile: Held, model: string): boolean => providerOf(model) !== '' && allowsModel(profile.settings, ...slashAt(model));
/** Whether everything a provider has is allowed, with what comes out later. */
const allowsWhole = (settings: Settings, provider: string): boolean => allowsModel(settings, provider, 'a model\u0000not out yet');

/** A provider on a profile's list: its models that are ticked, and whether it takes new ones. */
export interface ListedProvider { provider: ModelProvider; on: readonly string[]; whole: boolean }
export function listedProvider(profile: Held, id: string): ListedProvider {
  const provider = profile.catalog.provider(id);
  return { provider, on: provider.models.filter((model) => allowsModel(profile.settings, id, model.id)).map((model) => model.id), whole: allowsWhole(profile.settings, id) };
}
/** The provider a pattern names outright; null for one that reaches several. */
function namedProvider(pattern: string): string | null {
  const head = providerOf(pattern);
  return head === '' || head.includes('*') ? null : head;
}
/** The providers a profile allows something of, those the list names though their models aren't known here too. */
export function listedProviders(profile: Held): ListedProvider[] {
  const { catalog, settings } = profile;
  const known = catalog.providers.map(({ id }) => listedProvider(profile, id)).filter(({ on, whole }) => on.length > 0 || whole);
  const named = unique(strings(settings.enabledModels).flatMap((pattern) => namedProvider(pattern) ?? [])).filter((id) => !catalog.providers.some((entry) => entry.id === id));
  return [...known, ...named.map((id) => listedProvider(profile, id))];
}
/** Every allowed model, by provider. */
export function allowedModels(profile: Held): NamedModel[] {
  return listedProviders(profile).flatMap(({ provider, on }) => on.map((id) => profile.catalog.model(`${provider.id}/${id}`)));
}

/**
 * The list of allowed models once `provider` has exactly `on` (`all`: the whole provider, new models too). What the other
 * providers have stays as it is: a pattern that reaches several (`*`, `gpt-5*`) is written out for each of the others,
 * and anything a rewrite would still lose is named. A pattern of `provider`'s own that matches no known chat model names
 * something else it has (an image model), and stays while the provider does.
 */
export function withModels(patterns: readonly string[], known: readonly ModelProvider[], provider: string, on: readonly string[] | 'all'): string[] {
  const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  const reached = (pattern: string, of: ModelProvider) => of.models.filter((model) => patternAllows(pattern, of.id, model.id)).map((model) => model.id);
  const others = known.filter((entry) => entry.id !== provider);
  const self: ModelProvider = known.find((entry) => entry.id === provider) ?? { id: provider, name: provider, company: provider, connect: { signIn: false, apiKey: false, credits: false }, models: [] };
  const newer = 'a model\u0000not out yet';
  /** `pattern`, which reaches several providers, as it reaches `of` alone. */
  const only = (pattern: string, of: ModelProvider): string[] => {
    if (patternAllows(pattern, of.id, newer)) return [`${of.id}/*`];
    const wants = reached(pattern, of);
    if (!wants.length) return [];
    const tail = pattern.includes('/') ? baseOf(pattern) : pattern;
    const short = `${of.id}/${tail}`;
    return reached(short, of).join('\n') === wants.join('\n') ? [short] : wants.map((id) => `${of.id}/${id}`);
  };
  const kept = patterns.flatMap((pattern): string[] => {
    const named = namedProvider(pattern);
    if (named !== null) return !same(named, provider) ? [pattern] : on !== 'all' && on.length > 0 && !patternAllows(pattern, provider, newer) && !reached(pattern, self).length ? [pattern] : [];
    return patternAllows(pattern, provider, newer) || reached(pattern, self).length ? others.flatMap((of) => only(pattern, of)) : [pattern];
  });
  const next = unique([...kept, ...(on === 'all' ? [`${provider}/*`] : on.map((id) => `${provider}/${id}`))]);
  const has = (list: readonly string[], of: string, id: string) => list.some((pattern) => patternAllows(pattern, of, id));
  const lost = others.flatMap((of) => of.models.filter((model) => has(patterns, of.id, model.id) && !has(next, of.id, model.id)).map((model) => `${of.id}/${model.id}`));
  return [...next, ...lost];
}

/** `limits`: the context limits then; they stay as they are without. */
function withSettings(form: ProfileForm, change: Settings, limits?: Readonly<Record<string, ContextLimit>>): ProfileForm {
  const settings = { ...rootSettings(form.settings), ...change };
  return { ...form, settings: limits === undefined ? settings : withContextLimits(settings, limits) };
}
/** Allows exactly `on` of a provider. An image or decision model the profile's services use at it stays allowed. */
export function allowing(known: readonly ModelProvider[], provider: string, on: readonly string[] | 'all'): ProfileChange {
  return (form) => {
    const settings = rootSettings(form.settings), used = [settings.images, settings.decisions].flatMap(strings).filter((model) => providerOf(model) === provider).map(baseOf);
    const chat = known.find((entry) => entry.id === provider)?.models ?? [];
    const others = used.filter((id) => allowsModel(settings, provider, id) && !chat.some((model) => model.id === id));
    return withSettings(form, { enabledModels: withModels(strings(settings.enabledModels), known, provider, on === 'all' || on.length === 0 ? on : unique([...on, ...others])) });
  };
}
/** What a tick or untick of `model`, or with null of the whole provider, leaves ticked. The last one ticked makes it the
 * whole provider. */
export function ticked({ provider, on, whole }: ListedProvider, model: string | null): readonly string[] | 'all' {
  if (model === null) return whole ? [] : 'all';
  const next = on.includes(model) ? on.filter((id) => id !== model) : provider.models.map(({ id }) => id).filter((id) => id === model || on.includes(id));
  return next.length > 0 && next.length === provider.models.length ? 'all' : next;
}

// ── Roles ──
export const isBuiltInRole = (role: string): boolean => BUILT_IN_MODEL_ROLES.some((id) => id === role);
export const roleIds = (profile: Held): string[] => unique([...BUILT_IN_MODEL_ROLES, ...Object.keys(profile.roles)]);
export const roleNote = (profile: Held, role: string): string => profile.notes[role] || BUILT_IN_ROLE_NOTES[role] || '';
/** The role an alias selector (`pi/<role>`) names; null for a model. */
export function aliasOf(selector: string): string | null {
  return selector.startsWith('pi/') ? selector.slice(3) : selector.startsWith('@') ? selector.slice(1) : null;
}
export const roleSelector = (role: string): string => `pi/${role}`;

/** A role as the table shows it. `model`: a model, another role's selector, or null while it uses Main's. `back`: what it
 * falls back to, likewise; null for nothing, and `backStandsIn` when it is used only while nothing before it is connected.
 * `more`: how many further ones are tried after that. `limit`: null for all its model reads. */
export interface RoleView { model: string | null; thinking: Thinking | null; back: string | null; backStandsIn: boolean; more: number; limit: ContextLimit | null }
export function roleOf(profile: Held, role: string): RoleView {
  const chain = profile.roles[role] ?? [];
  const [first, second, ...rest] = chain.map(parseModelRoleSelector);
  if (!first || role !== 'default' && first.selector === roleSelector('default') && !second) return { model: null, thinking: null, back: null, backStandsIn: false, more: 0, limit: null };
  return { model: first.selector, thinking: first.thinking, back: second?.selector ?? null, backStandsIn: second?.standIn ?? false, more: rest.length, limit: profile.limits[role] ?? null };
}
/** What a role's selector says, as people read it: a model with its provider, or another role. */
export function selectorName(profile: Held, selector: string): string {
  const alias = aliasOf(selector);
  return alias === null ? profile.catalog.full(selector) : roleLabel(alias);
}

const leveled = (selector: string, thinking: Thinking | null): string => thinking === null || aliasOf(selector) !== null ? selector : `${selector}:${thinking}`;
/** Puts `chain` in a role's place; an empty one unsets it, and its limit with it: an unset role's limit would be Main's. */
function withChain(form: ProfileForm, role: string, chain: readonly string[]): ProfileForm {
  const settings = rootSettings(form.settings), { [role]: _was, ...roles } = record(settings.modelRoles);
  const [only, ...rest] = chain;
  if (only === undefined) { const { [role]: _limit, ...limits } = contextLimitsOf(settings); return withSettings(form, { modelRoles: roles }, limits); }
  return withSettings(form, { modelRoles: { ...record(settings.modelRoles), [role]: rest.length ? [only, ...rest] : only } });
}
const chainIn = (form: ProfileForm, role: string): string[] => strings(record(rootSettings(form.settings).modelRoles)[role]).filter(Boolean);
/** Gives a role another model, or Main's (null). Its thinking level, fallback and limit stay; what only stood in for the
 * model it had goes with it. `window`: what the new model reads, which a limit in percent is of from then on. */
export function withRoleModel(role: string, model: string | null, window: number | null = null): ProfileChange {
  return (given) => {
    if (model === null) return withChain(given, role, []);
    const percent = contextLimitsOf(given.settings)[role]?.percent ?? null;
    const form = percent === null || window === null ? given : withRoleLimit(role, percentLimit(percent, window))(given);
    const [first, ...rest] = chainIn(form, role), thinking = first === undefined ? null : parseModelRoleSelector(first).thinking;
    // A role that used Main's model by name keeps Main behind its new one.
    const behind = first === roleSelector('default') && !rest.length ? [first] : first === undefined && role !== 'default' ? [roleSelector('default')] : rest;
    return withChain(form, role, [leveled(model, thinking), ...behind.filter((selector) => { const parsed = parseModelRoleSelector(selector); return parsed.selector !== model && !parsed.standIn; })]);
  };
}
/** Changes what a role falls back to, in place of everything it tried after its own model. */
export function withRoleBack(role: string, back: string | null): ProfileChange {
  return (form) => {
    const [first] = chainIn(form, role);
    return first === undefined ? form : withChain(form, role, back === null ? [first] : [first, leveled(back, parseModelRoleSelector(first).thinking)]);
  };
}
/** Sets the thinking level of a role's own model and of the models it falls back to. */
export function withRoleThinking(role: string, thinking: Thinking | null): ProfileChange {
  return (form) => withChain(form, role, chainIn(form, role).map((value) => { const { selector, standIn: only } = parseModelRoleSelector(value), next = leveled(selector, thinking); return only ? standIn(next) : next; }));
}
/** Sets how much of its model's window a role reads at once, or all of it (null). */
export function withRoleLimit(role: string, limit: ContextLimit | null): ProfileChange {
  return (form) => {
    const { [role]: _was, ...others } = contextLimitsOf(form.settings);
    return withSettings(form, {}, limit === null ? others : { ...others, [role]: limit });
  };
}
/** Says when agents use a role; an empty note goes back to GitSpace's own. */
export function withRoleNote(role: string, note: string): ProfileChange {
  return (form) => {
    const { [role]: _was, ...others } = form.roleNotes;
    return { ...form, roleNotes: note.trim() ? { ...others, [role]: note.trim() } : others };
  };
}
/** `changes`, one after the other. */
export const all = (...changes: readonly ProfileChange[]): ProfileChange => (form) => changes.reduce((next, change) => change(next), form);

/** What a role is called as agents ask for it: "Bakery writer" is `bakery-writer`. */
export function roleIdOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+/u, '').slice(0, 40).replace(/-+$/u, '');
}
/** Tokens as people read them: 200k, 1M, 1.05M. */
export function tokensText(tokens: number): string {
  return tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(2))}M` : `${Math.round(tokens / 1_000)}k`;
}
/** A limit of `percent` of a model that reads `window`. */
export const percentLimit = (percent: number, window: number): ContextLimit => ({ percent, tokens: limitTokens({ percent, tokens: 0 }, window) });
/** A role's limit in percent of what its model reads. One saved in tokens is the nearest percentage of them; null where
 * the model's window isn't known. */
export function limitPercent(limit: ContextLimit, window: number | null): number | null {
  return limit.percent ?? (window === null ? null : Math.min(99, Math.max(1, Math.round(limit.tokens / window * 100))));
}
/** The percentages a role's limit can be: in steps of ten, never under the least a conversation needs, with the one it
 * has. All of it is no limit (null). */
export function limitChoices(window: number | null, now: number | null): (number | null)[] {
  const tens = window === null ? [] : [90, 80, 70, 60, 50, 40, 30, 20, 10].filter((percent) => window * percent / 100 >= MIN_CONTEXT_LIMIT);
  return [null, ...[...new Set([...tens, ...(now === null ? [] : [now])])].sort((left, right) => right - left)];
}
/** A role's limit where it counts: one its model doesn't reach is none. */
export const limitOf = (window: number | null, limit: ContextLimit | null): ContextLimit | null => limit !== null && window !== null && limitTokens(limit, window) >= window ? null : limit;

/** The allowed models a role tries, in order: its own, then what it falls back to; `standsIn` for one tried only while
 * nothing before it is connected. Main without a model tries every allowed one, as the server does. */
function chainOf(profile: Held, role: string): { model: string; standsIn: boolean }[] {
  const seen = new Set([role]);
  const follow = (chain: readonly string[], within: boolean): { model: string; standsIn: boolean }[] => chain.flatMap((value) => {
    const { selector, standIn: only } = parseModelRoleSelector(value), alias = aliasOf(selector), standsIn = within || only;
    if (alias === null) return allows(profile, selector) ? [{ model: selector, standsIn }] : [];
    if (seen.has(alias)) return [];
    seen.add(alias);
    const found = follow(profile.roles[alias] ?? [], standsIn);
    seen.delete(alias);
    return found;
  });
  const chain = profile.roles[role] ?? profile.roles.default;
  const found = chain === undefined ? allowedModels(profile).map(({ id }) => ({ model: id, standsIn: false })) : follow(chain, false);
  return [...new Map(found.map((entry) => [entry.model, entry])).values()];
}
export const tries = (profile: Held, role = 'default'): string[] => chainOf(profile, role).map(({ model }) => model);
/** Main's model, when one was chosen that is allowed or has something allowed behind it. */
export const mainModel = (profile: Held): string | null => profile.roles.default === undefined ? null : tries(profile)[0] ?? null;

/** Chooses what one of the profile's other models is (`search`, `speech`, `visionFallback`…), or (null) leaves it to
 * GitSpace. */
export function withService(path: string, value: string | null): ProfileChange {
  return (form) => {
    const { [path]: _was, ...others } = rootSettings(form.settings);
    return { ...form, settings: value === null ? others : { ...others, [path]: value } };
  };
}
/** Whether two names are one model at a company's two providers, or the same name. */
export const sameModelName = (left: string, right: string): boolean => baseOf(left) === baseOf(right) && companyProvider(providerOf(left)) === companyProvider(providerOf(right));
/** The same model at another provider the profile allows: what stands in for it best. */
export function sameElsewhere(profile: Held, model: string): string | null {
  return allowedModels(profile).find(({ id }) => id !== model && baseOf(id) === baseOf(model))?.id ?? null;
}

/** Undoes a change on whatever the form is by now: each thing `before` and `after` differ in goes back, by role, limit,
 * note and setting, and what changed since stays. */
export function undoing(before: ProfileForm, after: ProfileForm): ProfileChange {
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  const back = <T>(now: Readonly<Record<string, T>>, was: Readonly<Record<string, T>>, then: Readonly<Record<string, T>>): Record<string, T> => {
    const next = { ...now };
    for (const key of new Set([...Object.keys(was), ...Object.keys(then)])) {
      if (same(was[key], then[key])) continue;
      const value = was[key];
      if (value === undefined) delete next[key]; else next[key] = value;
    }
    return next;
  };
  // A limit is two settings, its tokens and its percentage, and goes back as one. `providers` holds things of several
  // changes, so only what this one changed in it does.
  const parts = (settings: Settings) => ({ limits: contextLimitsOf(settings), rest: withContextLimits(settings, {}) });
  const was = parts(before.settings), then = parts(after.settings);
  return (form) => {
    const now = parts(form.settings), next = back(now.rest, was.rest, then.rest);
    for (const path of ['modelRoles', 'providers']) {
      if (same(was.rest[path], then.rest[path])) continue;
      const inside = back(record(now.rest[path]), record(was.rest[path]), record(then.rest[path]));
      if (Object.keys(inside).length || was.rest[path] !== undefined) next[path] = inside; else delete next[path];
    }
    return { settings: withContextLimits(next, back(now.limits, was.limits, then.limits)), roleNotes: back(form.roleNotes, before.roleNotes, after.roleNotes), ownModels: before.ownModels === after.ownModels ? form.ownModels : before.ownModels };
  };
}

// ── Who has connected what ──
/** An account at the provider it is. `company`: its provider's name in the `providers.*` calls. */
export interface Account { id: string; provider: string; company: string; type: 'oauth' | 'api_key'; label: string; email: string | null; disabled: boolean; outUntil: string | null; outReason: string | null; hasUsage: boolean }
/** The accounts of a provider list, each once: sign-in methods of one company list the same ones. */
export function accountsIn(views: readonly ProviderView[]): Account[] {
  const found = new Map<string, Account>();
  for (const view of views) for (const account of view.accounts) if (!found.has(account.id)) {
    found.set(account.id, { ...account, provider: connectionProvider(view.credentialProvider, account.type), company: view.credentialProvider, hasUsage: view.hasUsage });
  }
  return [...found.values()];
}
/** Whether an account runs work now. `refused`: its provider no longer takes it. `paused`: until `until`. */
export type AccountState = { kind: 'ok' } | { kind: 'off' } | { kind: 'refused' } | { kind: 'paused'; until: Date };
export function accountState(account: Pick<Account, 'disabled' | 'outUntil' | 'outReason'>, now = Date.now()): AccountState {
  if (account.disabled) return { kind: 'off' };
  if (account.outUntil === null) return account.outReason === null ? { kind: 'ok' } : { kind: 'refused' };
  const until = new Date(account.outUntil);
  return until.getTime() > now ? { kind: 'paused', until } : { kind: 'ok' };
}
/** A time as people say it: 16:10 today, else with its day. */
export function untilText(until: Date, now = Date.now()): string {
  const time = until.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return until.toDateString() === new Date(now).toDateString() ? time : `${until.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}
export function stateText(account: Account, now = Date.now()): string {
  const state = accountState(account, now);
  switch (state.kind) {
    case 'ok': return 'Connected';
    case 'off': return 'Turned off';
    case 'paused': return `Out until ${untilText(state.until, now)}`;
    case 'refused': return account.type === 'oauth' ? 'Signed out' : 'Key refused';
  }
}
/** Why an account is out, where that says more than its state does: "The key was refused" under "Key refused" doesn't. */
export function outWhy(account: Account, now = Date.now()): string | null {
  const { kind } = accountState(account, now), why = account.outReason?.replace(/[.\s]+$/u, '');
  if (!why || kind === 'ok' || kind === 'off') return null;
  return kind === 'refused' && /^(?:(?:the|its|this) )?(?:provider refused (?:the|its|this) )?(?:api )?(?:key|sign-in)(?: (?:was |is )?refused)?$/iu.test(why) ? null : why;
}
/** Whether a provider has an account that runs work now, other than `except`. `there`: or one that is on and has only run
 * out. */
export interface Connected { (provider: string): boolean; there?(provider: string): boolean }
export function connectedBy(accounts: readonly Account[], except: string | null = null): Connected {
  const kinds = (kind: (state: AccountState['kind']) => boolean) => new Set(accounts.filter((account) => account.id !== except && kind(accountState(account).kind)).map(({ provider }) => provider));
  const on = kinds((state) => state === 'ok'), there = kinds((state) => state !== 'off');
  return Object.assign((provider: string) => on.has(provider), { there: (provider: string) => there.has(provider) });
}
/** What a role runs on with the connections `on`; null for nothing. */
export function runsOn(profile: Held, on: Connected, role = 'default'): string | null {
  const chain = chainOf(profile, role), there = on.there ?? on;
  return chain.find(({ model, standsIn }, index) => on(providerOf(model)) && !(standsIn && chain.slice(0, index).some((before) => there(providerOf(before.model)) && !sameModelName(before.model, model))))?.model ?? null;
}

// ── What a change stops ──
/** An automation that is on, and the role its work starts with. */
export interface RoleAutomation { id: string; projectId: string; name: string; role: string }
export const automationNames = (automations: readonly RoleAutomation[]): string => automations.length > 2 ? plural(automations.length, 'automation') : listed(automations.map(({ name }) => name));

/** One thing a change takes from: who, what then, and whether it stops. */
export interface Lost { who: string; then: string; stops: boolean }
/** What stops or changes when a profile becomes `after`, which allows less. `on`: the team's connections. `automations`:
 * those of its projects. `assistant`: the model the GitSpace assistant has of its own there. `mine`: the viewer's own
 * choices that count there. */
export function lostTo(before: Held, after: Held, { on, automations, assistant, mine }: { on: Connected; automations: readonly RoleAutomation[]; assistant: string | null; mine: readonly PersonModel[] }): Lost[] {
  const { catalog } = before;
  const gone = (model: string | null): model is string => model !== null && allows(before, model) && !allows(after, model);
  const lost: Lost[] = [];
  for (const role of roleIds(before)) {
    const { model, back } = roleOf(before, role), now = tries(after, role)[0];
    if (gone(model)) lost.push({ who: roleLabel(role), then: now ? `uses ${catalog.full(now)}` : 'stops, with nothing to fall back to', stops: !now });
    else if (gone(back)) lost.push({ who: roleLabel(role), then: 'loses what it falls back to', stops: false });
  }
  for (const automation of automations) {
    const was = runsOn(before, on, automation.role), now = runsOn(after, on, automation.role);
    if (was !== null && now === null) lost.push({ who: automation.name, then: 'can’t run', stops: true });
    else if (now !== null && was !== null && now !== was) lost.push({ who: automation.name, then: `starts with ${catalog.full(now)}`, stops: false });
  }
  // One that may be at two providers goes on while either is allowed.
  const serviceModel = (path: string): string | null => { const models = serviceSelectorsOf(before.settings[path]).map((value) => parseModelRoleSelector(value).selector); return models.some((model) => allows(after, model)) ? null : models.find((model) => allows(before, model)) ?? null; };
  if (gone(serviceModel('images'))) lost.push({ who: 'Images', then: 'stops until you choose another model', stops: true });
  if (gone(serviceModel('search'))) lost.push({ who: 'Web search', then: 'stops until you choose another model', stops: true });
  if (gone(serviceModel('visionFallback'))) lost.push({ who: 'Reading images', then: 'stops until you choose another model', stops: true });
  if (gone(serviceModel('decisions'))) lost.push({ who: 'Decisions', then: 'the Fast model answers', stops: false });
  if (gone(assistant)) lost.push({ who: 'The GitSpace assistant', then: 'uses Main', stops: false });
  for (const { role, model } of mine) if (gone(model)) lost.push({ who: 'Your own choice', then: `for ${roleLabel(role)} goes back to the project’s`, stops: false });
  return lost;
}

/** A profile with the team's connections in it. */
export interface Running { profile: Held; on: Connected }
/** What stops in a project named `project` that goes from one profile to another, or to a changed one, a sentence each. */
export function stopsIn(project: string, before: Running, after: Running, automations: readonly RoleAutomation[]): string[] {
  const { profile, on } = after, { catalog } = profile;
  const nameless = automations.filter(({ role }) => !isBuiltInRole(role) && profile.roles[role] === undefined);
  const said = nameless.length ? [`${automationNames(nameless)} will fail: ${nameless.length > 1 ? 'they start' : 'it starts'} with the role ${listed(unique(nameless.map(({ role }) => roleLabel(role))))}, which ${profile.name} doesn’t have.`] : [];
  const first = tries(profile)[0];
  if (first === undefined) return [`Agents in ${project} will stop: ${profile.name} has no main model that is allowed.`, ...said];
  const stuck = automations.filter((automation) => !nameless.includes(automation) && runsOn(before.profile, before.on, automation.role) !== null && runsOn(profile, on, automation.role) === null);
  const lacks = runsOn(before.profile, before.on) !== null && runsOn(profile, on) === null;
  if (!stuck.length && !lacks) return said;
  const needs = tries(profile, stuck[0]?.role ?? 'default')[0] ?? first, people = tries(profile).some((model) => ownPays(profile, providerOf(model))) ? `${stuck.length ? 'people' : 'People'} in ${project} need a connection of their own` : `${stuck.length ? 'agents' : 'Agents'} in ${project} will stop`;
  return [`${stuck.length ? `${automationNames(stuck)} will stop` : ''}${stuck.length && lacks ? ', and ' : ''}${lacks ? people : ''}: the team’s ${catalog.provider(providerOf(needs)).name} isn’t connected in ${profile.name}.`, ...said];
}

/** What runs instead once one of the team's accounts is gone or off: each role that runs on it now, then the automations
 * that stop. Null when nothing runs on it. */
export function afterLosing(profile: Held, accounts: readonly Account[], account: Account, automations: readonly RoleAutomation[]): { same: true } | { same: false; lost: Lost[] } {
  const now = connectedBy(accounts), left = connectedBy(accounts, account.id);
  if (accountState(account).kind !== 'ok') return { same: false, lost: [] };
  if (left(account.provider)) return { same: true };
  const uses = (role: string) => { const model = runsOn(profile, now, role); return model !== null && providerOf(model) === account.provider; };
  const roles = roleIds(profile).filter((role) => (role === 'default' || profile.roles[role] !== undefined) && uses(role)).map((role): Lost => {
    const next = runsOn(profile, left, role);
    return { who: roleLabel(role), then: next ? `uses ${profile.catalog.full(next)}` : tries(profile, role).some((model) => ownPays(profile, providerOf(model))) ? 'only with a connection of one’s own' : 'can’t run', stops: next === null };
  });
  return { same: false, lost: [...roles, ...automations.filter(({ role }) => uses(role) && runsOn(profile, left, role) === null).map(({ name }): Lost => ({ who: name, then: 'can’t run', stops: true }))] };
}

/** The roles that name an allowed model of a provider themselves, first or to fall back to. Main without a model of its
 * own is at the provider of the one it takes. */
export function rolesAt(profile: Held, provider: string): string[] {
  return roleIds(profile).filter((role) => {
    const chain = profile.roles[role] ?? (role === 'default' ? tries(profile).slice(0, 1) : []);
    return chain.some((value) => { const { selector } = parseModelRoleSelector(value); return aliasOf(selector) === null && providerOf(selector) === provider && allows(profile, selector); });
  });
}
/** The models a provider's list starts with once only some are allowed: those its roles use, or all it has now. */
export function someModels(profile: Held, provider: string): string[] {
  const { models } = profile.catalog.provider(provider), named = new Set(Object.values(profile.roles).flat().map((value) => parseModelRoleSelector(value).selector));
  const used = models.filter(({ id }) => named.has(`${provider}/${id}`)), start = used.length ? used : models;
  return start.map(({ id }) => id);
}

/** A provider's accounts in one line. `says`: how many of which kind, then what is wrong with them. `kind`: `none` with
 * no account that is on, `wrong` when some want a person or none of them works now. */
export interface ProviderState { kind: 'ok' | 'wrong' | 'none'; says: string[] }
export function providerState(profile: Held, accounts: readonly Account[], id: string, now = Date.now()): ProviderState {
  const { connect } = profile.catalog.provider(id), own = accounts.filter((account) => account.provider === id);
  if (!own.length) return { kind: 'none', says: connect.credits ? ['not turned on'] : ['not connected', ...(ownPays(profile, id) ? ['people connect their own'] : [])] };
  const signedIn = own.filter(({ type }) => type === 'oauth').length, keys = own.length - signedIn, one = own.length === 1;
  const states = own.map((account) => ({ account, state: accountState(account, now) }));
  const refused = states.filter(({ state }) => state.kind === 'refused'), refusedKeys = refused.filter(({ account }) => account.type === 'api_key').length, signIns = refused.length - refusedKeys;
  const paused = states.flatMap(({ account, state }) => state.kind === 'paused' ? [{ account, until: state.until }] : []), off = states.filter(({ state }) => state.kind === 'off').length;
  // An account can also be out for a moment after the provider failed, which is no limit.
  const soonest = [...paused].sort((left, right) => left.until.getTime() - right.until.getTime())[0], limited = paused.every(({ account }) => /limit/iu.test(account.outReason ?? ''));
  const out = soonest === undefined ? [] : [`${one ? '' : `${paused.length} `}${!limited ? 'out' : paused.length > 1 ? 'at their limit' : 'at its limit'} until ${untilText(soonest.until, now)}`];
  return {
    kind: off === own.length ? 'none' : refused.length || paused.length + off === own.length ? 'wrong' : 'ok',
    says: [
      // One key that doesn't work says so in the words that name it.
      ...(connect.credits ? ['paid from the team’s credits'] : one && keys && (refused.length || off) ? [] : [listed([...(signedIn ? [plural(signedIn, 'account')] : []), ...(keys ? [plural(keys, 'API key')] : [])])]),
      ...(signIns ? [one ? 'needs you to sign in again' : `${signIns} ${signIns > 1 ? 'need' : 'needs'} you to sign in again`] : []), ...(refusedKeys ? [refusedKeys > 1 ? `${refusedKeys} keys refused` : 'key refused'] : []), ...out,
      ...(off === 0 ? [] : [off < own.length ? `${off} switched off` : !one ? 'all switched off' : keys && !connect.credits ? 'key switched off' : 'switched off']),
    ],
  };
}

// ── What is wrong ──
/** What is wrong with a provider's connection when something the team relies on needs it. */
export interface Fault { badge: string; stuck: string }
/** Automations that can't run, or a refused account of the team's that a role is after first. A provider the team never
 * connected is no fault by itself. */
export function connectionFault(profile: Held, accounts: readonly Account[], provider: string, automations: readonly RoleAutomation[]): Fault | null {
  const on = connectedBy(accounts), own = accounts.filter((account) => account.provider === provider);
  const stuck = automations.filter(({ role }) => { const first = tries(profile, role)[0]; return first !== undefined && providerOf(first) === provider && runsOn(profile, on, role) === null; });
  const first = roleIds(profile).filter((role) => { const model = tries(profile, role)[0]; return model !== undefined && providerOf(model) === provider; });
  const refused = !on(provider) && first.length > 0 ? own.find((account) => accountState(account).kind === 'refused') : undefined;
  // Where people's own pay nothing, a provider the team has no account of leaves its roles with nothing.
  const alone = first.includes('default') && !own.length && runsOn(profile, on) === null && !tries(profile).some((model) => ownPays(profile, providerOf(model)));
  if (!stuck.length && !refused && !alone) return null;
  const now = runsOn(profile, on), main = !first.includes('default') || profile.roles.default === undefined ? '' : now ? `Main runs on ${profile.catalog.full(now)} until then.` : tries(profile).some((model) => ownPays(profile, providerOf(model))) ? 'People need a connection of their own.' : 'Agents can’t run.';
  const [account] = own, badge = account ? stateText(refused ?? account) : 'Not connected';
  return { badge, stuck: [stuck.length ? `${automationNames(stuck)} can’t run.` : '', main].filter(Boolean).join(' ') || `${listed(first.map(roleLabel))} can’t use it.` };
}
/** What keeps a whole profile from running, or null. */
export function profileFault(profile: Held): Fault & { title: string; part: 'models' | 'roles' } | null {
  if (!listedProviders(profile).length) return { title: 'No model is allowed.', badge: 'Nothing allowed', stuck: 'Agents can’t run until you add a provider.', part: 'models' };
  if (tries(profile).length) return null;
  const model = roleOf(profile, 'default').model;
  return { title: `${model === null ? 'Main’s model' : selectorName(profile, model)} isn’t allowed any more.`, badge: 'Model not allowed', stuck: 'Agents can’t run until you choose a main model.', part: 'roles' };
}

// ── The team's profiles and a person's own choices ──
export const profileNamed = (team: TeamInference, id: string | null | undefined): TeamProfile | undefined => team.profiles.find((profile) => profile.id === id);
export const defaultProfile = (team: TeamInference): TeamProfile | undefined => profileNamed(team, team.defaultProfileId);
/** The profile a project uses; undefined for a project that isn't known yet. */
export function profileOfProject(team: TeamInference, projectId: string): TeamProfile | undefined {
  return profileNamed(team, team.assignments.find((assignment) => assignment.projectId === projectId)?.profileId);
}
/** A person's own choice for a role in a project, where it counts there: the project's own, else the one everywhere. */
function ownModel(profile: Held, choices: readonly PersonModel[], projectId: string, role: string): string | null {
  const at = (where: string | null) => choices.find((choice) => choice.projectId === where && choice.role === role)?.model;
  const picked = at(projectId) ?? at(null);
  return profile.ownModels && picked !== undefined && picked !== SAME_AS_PROJECT && allows(profile, picked) ? picked : null;
}
/** The models a role tries for a person in a project: their own choice, then what the project's profile says. */
export function triesFor(profile: Held, choices: readonly PersonModel[], projectId: string, role: string): string[] {
  const own = ownModel(profile, choices, projectId, role);
  const main = role !== 'default' && profile.roles[role] === undefined ? triesFor(profile, choices, projectId, 'default') : tries(profile, role);
  return own === null ? main : unique([own, ...main]);
}
