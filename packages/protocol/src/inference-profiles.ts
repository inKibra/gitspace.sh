// An inference profile as this release holds it, and the two ways between it and the form releases before it read and
// write (`InferenceProfile`): there a Claude subscription and Anthropic's API share one name, as do ChatGPT and
// OpenAI's API, and an empty list of enabled models allows every model.
import { z } from 'zod';
import { companyProvider, connectionProvider, isSubscriptionProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';
import { MIN_CONTEXT_LIMIT, MODEL_ROLE_LABELS, SERVICE_OFF, applyInferenceSettings, contextLimitsSchema, extractInferenceSettings, inferenceSettingsSchema, isRecord, parseModelRoleSelector, standIn, type InferenceProfile } from './inference.js';
import type { RuntimeSettingValue } from './user-settings.js';

type Settings = InferenceProfile['settings'];

/** The most characters a role's "When agents use it" holds: every agent reads it at each turn. */
export const ROLE_NOTE_MAX = 400;
export const roleIdSchema = z.string().min(1).max(40).regex(/^[a-z][a-z0-9-]*$/u, 'A role is lower-case letters, digits and dashes, starting with a letter');
/** What a profile holds. `settings.enabledModels` is always there: the models allowed, as `<provider>/<model>` patterns,
 * and none when it is empty. `settings.providers.personal`: the kinds of people's own accounts that pay before the team's
 * (`<company>:subscription`, `<company>:api_key`), as a release before the four providers kept them; without it, any of an
 * allowed provider does. `roleNotes`: when agents use a role, by role; a role without one keeps GitSpace's own.
 * `ownModels`: whether people may choose their own model for a role, from the allowed ones. */
export const profileFormSchema = z.strictObject({
  settings: inferenceSettingsSchema.refine(settings => z.array(z.string()).safeParse(settings.enabledModels).success, 'A profile says which models it allows'),
  roleNotes: z.record(z.string(), z.string().max(ROLE_NOTE_MAX)),
  ownModels: z.boolean(),
});
export type ProfileForm = z.infer<typeof profileFormSchema>;

/** GitSpace's own answer to when agents use each role every profile has. */
export const BUILT_IN_ROLE_NOTES: Readonly<Record<string, string>> = {
  default: 'For every conversation, unless it asks for another role.',
  deep: 'For hard problems that need longer thought.',
  fast: 'For quick, small tasks, and for helper agents.',
  taste: 'For judging how things look and read.',
};
/** A role as people read it: Main, Deep, Bakery writer. */
export function roleLabel(role: string): string {
  const words = role.replaceAll('-', ' ');
  return MODEL_ROLE_LABELS[role] ?? `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`;
}

const idSchema = z.string().min(1).max(160);
const nameSchema = z.string().trim().min(1).max(160);
const revisionSchema = z.number().int().nonnegative();
/** A model at a provider, `<provider>/<model>`, with nothing after it: no pattern, thinking level or role. */
export const modelNameSchema = z.string().max(400).regex(/^[^/\s*:@][^/\s*]*\/[^\s*]+$/u, 'A model is named with its provider: claude-subscription/claude-opus-5-5');
/** What a project's profile says for a role: a person's choice of it there, over the one they made everywhere. */
export const SAME_AS_PROJECT = 'project';
/** A person's own model for a role: in one project, or everywhere (`projectId` null). */
export const personModelSchema = z.object({ projectId: idSchema.nullable(), role: roleIdSchema, model: z.union([modelNameSchema, z.literal(SAME_AS_PROJECT)]) });
export type PersonModel = z.infer<typeof personModelSchema>;
export const personModelsSchema = z.object({ choices: z.array(personModelSchema) });
export const personModelInputSchema = z.strictObject({ projectId: idSchema.nullable(), role: roleIdSchema, model: personModelSchema.shape.model.nullable() });

/** The team's inference: its profiles, the one it falls back on, which each project uses, and what the GitSpace
 * assistant answers with (`profileId` null: the default; `model` null: that profile's Main). A project with
 * `followsDefault` uses whichever profile is the default; its `profileId` names it. */
export const teamInferenceSchema = z.object({
  revision: revisionSchema,
  defaultProfileId: idSchema,
  profiles: z.array(z.object({ id: idSchema, name: nameSchema, revision: revisionSchema, updatedAt: z.string(), ...profileFormSchema.shape })),
  assignments: z.array(z.object({ projectId: idSchema, profileId: idSchema, revision: revisionSchema, followsDefault: z.boolean() })),
  /** `then`: where the assistant's own model goes on once `model`'s provider has run out. */
  assistant: z.object({ profileId: idSchema.nullable(), model: z.string().nullable(), then: z.array(z.string()).readonly().default([]) }),
});
export type TeamInference = z.infer<typeof teamInferenceSchema>;
export type TeamProfile = TeamInference['profiles'][number];
export const profileCreateInputSchema = z.strictObject({ name: nameSchema, form: profileFormSchema, projectIds: z.array(idSchema).max(1_000) });
export const profileSaveInputSchema = z.strictObject({ profileId: idSchema, expectedRevision: revisionSchema, name: nameSchema, form: profileFormSchema });
export const profileDefaultInputSchema = z.strictObject({ profileId: idSchema });
/** `profileId` null: the project follows the team's default. */
export const profileProjectInputSchema = z.strictObject({ projectId: idSchema, profileId: idSchema.nullable(), expectedRevision: revisionSchema });
/** `to` null deletes the role. */
export const roleChangeInputSchema = z.strictObject({ profileId: idSchema, expectedRevision: revisionSchema, role: roleIdSchema, to: roleIdSchema.nullable() });
/** `automations`: how many started with the role and changed with it; `missed`: the projects whose automations could not
 * be reached, so they still name it. */
export const roleChangeSchema = z.object({ team: teamInferenceSchema, automations: z.number().int().nonnegative(), missed: z.array(idSchema) });
export const assistantInferenceInputSchema = z.strictObject({ profileId: idSchema.nullable(), model: modelNameSchema.nullable(), then: z.array(z.string().max(400)).max(8).optional() });
/** Every provider a profile may allow, with its chat models. `company` is its name in the `providers.*` procedures,
 * and `connect` what connects it there. */
export const modelProvidersSchema = z.object({ providers: z.array(z.object({
  id: z.string(), name: z.string(), company: z.string(), connect: z.object({ signIn: z.boolean(), apiKey: z.boolean(), credits: z.boolean() }),
  models: z.array(z.object({ id: z.string(), name: z.string(), contextWindow: z.number().nullable(), images: z.boolean() })),
})) });
export type ModelProvider = z.infer<typeof modelProvidersSchema>['providers'][number];

/** Whether a list of allowed models has `<provider>/<id>`. */
export function allowsModel(settings: Settings, provider: string, id: string): boolean {
  return strings(settings.enabledModels).some(pattern => patternAllows(pattern, provider, id));
}
/** How much of its model's window a role reads at once. `percent`: of whichever model it runs on; null for a limit saved
 * in tokens by a release before percentages, which counts as it is until somebody changes it. `tokens`: the limit in
 * tokens, for a percentage at the model the role had when it was set. */
export interface ContextLimit { percent: number | null; tokens: number }
/** The percentages, at `providers.contextPercents`. The releases before them refuse a settings root they don't know, and
 * a limit in `contextLimits` that is no count of tokens, but keep whatever is under `providers`. So the tokens stay
 * where those releases read them. A list, since a role called "token" would be a key they take for a credential. */
const contextPercentsSchema = z.array(z.object({ role: z.string(), percent: z.number().int().min(1).max(99), tokens: z.number().int() }));
/** The context limits of a profile, by role. A percentage counts while the tokens are the ones it was saved with: when
 * they differ, a release before percentages has changed the limit since. */
export function contextLimitsOf(settings: Settings): Readonly<Record<string, ContextLimit>> {
  const { contextLimits, providers } = rootSettings(settings), percents = contextPercentsSchema.catch([]).parse(isRecord(providers) ? providers.contextPercents : []);
  return Object.fromEntries(Object.entries(contextLimitsSchema.catch({}).parse(contextLimits ?? {})).map(([role, tokens]) =>
    [role, { percent: percents.find(entry => entry.role === role && entry.tokens === tokens)?.percent ?? null, tokens }]));
}
/** `settings` with exactly these context limits. */
export function withContextLimits(settings: Settings, limits: Readonly<Record<string, ContextLimit>>): Settings {
  const { contextLimits: _limits, providers, ...others } = rootSettings(settings), { contextPercents: _percents, ...rest } = isRecord(providers) ? providers : {};
  const entries = Object.entries(limits), contextPercents = entries.flatMap(([role, { percent, tokens }]) => percent === null ? [] : [{ role, percent, tokens }]);
  const kept = { ...rest, ...(contextPercents.length ? { contextPercents } : {}) };
  return {
    ...others, ...(entries.length ? { contextLimits: Object.fromEntries(entries.map(([role, { tokens }]) => [role, tokens])) } : {}),
    ...(Object.keys(kept).length ? { providers: kept } : {}),
  };
}
/** The tokens a limit leaves of a model that reads `window`, never under the least a conversation needs. */
export function limitTokens({ percent, tokens }: ContextLimit, window: number): number {
  return percent === null ? tokens : Math.max(MIN_CONTEXT_LIMIT, Math.round(window * percent / 100));
}

/** Whether a list of allowed models has anything of `provider`; a pattern that names models only may. */
export function allowsProvider(settings: Settings, provider: string): boolean {
  return strings(settings.enabledModels).some(pattern => { const slash = pattern.indexOf('/'); return slash < 0 || glob(pattern.slice(0, slash)).test(provider); });
}
/** `settings` where a person's own choices (`<provider>/<model>` by role) come before what the role says, at the role's
 * own thinking level. A choice of a model the profile does not allow counts for nothing. */
export function withOwnModels(settings: Settings, choices: Readonly<Record<string, string>>): Settings {
  const roots = rootSettings(settings), roles: Record<string, RuntimeSettingValue> = isRecord(roots.modelRoles) ? { ...roots.modelRoles } : {};
  let changed = false;
  for (const [role, model] of Object.entries(choices)) {
    const slash = model.indexOf('/');
    if (slash <= 0 || !allowsModel(roots, model.slice(0, slash), model.slice(slash + 1))) continue;
    const chain = strings(roles[role] ?? (role === 'default' ? [] : 'pi/default')), { thinking } = parseModelRoleSelector(chain[0] ?? '');
    roles[role] = unique([thinking === null ? model : `${model}:${thinking}`, ...chain]);
    changed = true;
  }
  return changed ? { ...roots, modelRoles: roles } : settings;
}

/** What allows nothing in a former release, where an empty list allows everything. */
const ALLOWS_NOTHING = 'no-model/allowed';
const glob = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*')}$`, 'iu');
/** Whether a pattern is `<provider>/<id>`'s: the whole name, or, for a pattern with no `/`, the model's own anywhere. A
 * gateway names models by their makers (`openrouter/openai/gpt-5`), so `openai/*` says nothing of it. */
export function patternAllows(pattern: string, provider: string, id: string): boolean {
  return glob(pattern).test(pattern.includes('/') ? `${provider}/${id}` : id);
}
const same = (left: RuntimeSettingValue | undefined, right: RuntimeSettingValue | undefined): boolean => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
const strings = (value: RuntimeSettingValue | undefined): string[] => typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : [];
const unique = (values: readonly string[]): string[] => [...new Set(values)];
/** Every setting under its root (`modelRoles`, `providers`), however it was saved (`modelRoles.deep`). */
export function rootSettings(settings: Settings): Settings {
  return extractInferenceSettings(applyInferenceSettings({}, settings));
}

/** `listed`'s provider as named, and the rest; null for a role alias or a model named without its provider. */
function named(listed: string): { provider: string; rest: string } | null {
  const selector = parseModelRoleSelector(listed).standIn ? listed.slice(standIn('').length) : listed;
  const slash = selector.indexOf('/');
  return slash <= 0 || selector.startsWith('pi/') || selector.startsWith('@') ? null : { provider: selector.slice(0, slash), rest: selector.slice(slash) };
}
const formerName = (selector: string): string => {
  const parts = named(selector);
  return parts ? `${companyProvider(parts.provider)}${parts.rest}` : selector;
};

/** The ids a provider's models have, to find what a former release's pattern reached there by a gateway's id. */
export type ModelIds = (provider: string) => readonly string[];
/** `connected`: the providers a profile has accounts of, by this release's names. */
type Upgrade = { providers(company: string): readonly string[]; exact(selector: string): string[]; selectors(value: RuntimeSettingValue | undefined): string[]; image(selector: string): string[]; patterns(pattern: string): string[] };
function upgrade(connected: readonly string[], ids: ModelIds): Upgrade {
  const providers = (company: string) => {
    const all = providersNamed(company), held = all.filter(provider => connected.includes(provider));
    return held.length ? held : all;
  };
  /** `pattern`, whose name a former release also looked for among the ids of every connected gateway, at each of them. */
  const atGateways = (pattern: string, provider: string) => {
    const { selector } = parseModelRoleSelector(pattern), expression = glob(selector);
    return connected.filter(gateway => gateway !== provider && ids(gateway).some(id => expression.test(id))).map(gateway => `${gateway}/${pattern}`);
  };
  const exact = (selector: string) => { const parts = named(selector); return parts ? providers(parts.provider).map(provider => `${provider}${parts.rest}`) : [selector]; };
  return {
    providers, exact,
    // What came after the first, and a gateway's model of the same name, ran only while nothing before it was connected.
    selectors: value => unique(strings(value).flatMap((selector, index) => {
      const parts = named(selector), own = exact(selector);
      return [...index === 0 ? own : own.map(standIn), ...(parts ? atGateways(selector, parts.provider) : []).map(standIn)];
    })),
    // The ids `ids` knows are chat models', so a gateway's image model is named at whichever gateway has it.
    image: selector => {
      const parts = named(selector);
      return [...exact(selector), ...(parts && parts.provider !== 'cloudflare' && connected.some(gateway => gateway !== parts.provider && ids(gateway).some(id => id.includes('/'))) ? [standIn(`*/${selector}`)] : [])];
    },
    /** A pattern keeps what it allowed: one that reached a company's models by the company's name reaches them by the
     * name of each provider it now is; one that names models only reaches them as before. */
    patterns(pattern) {
      const parts = named(pattern);
      if (parts && !parts.provider.includes('*')) return [...providers(parts.provider.toLowerCase()).map(provider => `${provider}${parts.rest}`), ...atGateways(pattern, parts.provider)];
      const star = pattern.indexOf('*');
      const added = star < 0 ? [] : unique(['anthropic', 'openai', ...connected.map(companyProvider)]).flatMap(company => {
        const head = pattern.slice(0, star).toLowerCase();
        const reached = glob(pattern).test(`${company}/ `) ? '*' : head !== '' && `${company}/`.startsWith(head) ? pattern.slice(star) : null;
        return reached === null || head === '' && pattern === '*' ? [] : providers(company).map(provider => `${provider}/${reached}`);
      });
      return unique([pattern, ...added]);
    },
  };
}
const oneOrMore = (values: readonly string[]): RuntimeSettingValue => values.length === 1 ? values[0] ?? '' : [...values];
/** The settings that name one model. */
const NAMING_ONE = ['visionFallback', 'search', 'images', 'decisions'];
/** The kinds of people's own accounts that pay in a profile; null when any of an allowed provider does. */
export function personalKinds(settings: Settings): readonly string[] | null {
  const { providers } = rootSettings(settings), kinds = isRecord(providers) ? providers.personal : undefined;
  return Array.isArray(kinds) ? strings(kinds) : null;
}

/**
 * A profile stored by a former release, as this one holds it. A model at `anthropic` or `openai` becomes one at each
 * provider that name could mean and the profile is connected to (`connected`), the subscription first, as its requests
 * were sent; at both when it is connected to neither. An empty list of models allowed every model of every connected
 * provider, so that is written out: each connected provider whole, and each provider the profile names or defines. The
 * kinds of people's own accounts that paid stay the only ones that do, and none where none did.
 */
export function upgradedSettings(former: Settings, connected: readonly string[], ids: ModelIds = () => []): Settings {
  const settings = rootSettings(former);
  const { providers, exact, selectors, image, patterns } = upgrade(connected, ids);
  const next: Settings = { ...settings };
  const roles = isRecord(settings.modelRoles) ? settings.modelRoles : {};
  if (settings.modelRoles !== undefined) next.modelRoles = Object.fromEntries(Object.entries(roles).map(([role, value]) => [role, oneOrMore(selectors(value))]));
  for (const path of NAMING_ONE) { const value = settings[path]; if (typeof value === 'string' && value !== '') next[path] = oneOrMore(path === 'visionFallback' ? selectors(value) : path === 'images' ? image(value) : exact(value)); }
  const provider = isRecord(settings.providers) ? settings.providers : {};
  const models = isRecord(provider.models) ? provider.models : {};
  next.providers = { ...provider, ...(provider.models === undefined ? {} : { models: Object.fromEntries(Object.entries(models).flatMap(([id, config]) => providers(id).map(name => [name, config]))) }), personal: [...personalKinds(settings) ?? []] };
  const listed = strings(settings.enabledModels);
  const names = [...Object.values(isRecord(next.modelRoles) ? next.modelRoles : {}), ...NAMING_ONE.map(path => next[path])]
    .flatMap(strings).filter(value => value !== SERVICE_OFF).flatMap(value => named(value)?.provider ?? []).filter(name => name !== 'cloudflare' && name !== '*');
  next.enabledModels = listed.length ? unique(listed.flatMap(patterns))
    : unique([...connected, ...names, ...Object.keys(models).flatMap(id => providers(id))]).map(name => `${name}/*`);
  return next;
}

/** Whether a profile was never set up: nothing allowed, and nothing else said but whose accounts pay. */
const untouched = (settings: Settings): boolean => Object.entries(settings).every(([path, value]) => path === 'enabledModels' || path === 'providers' && isRecord(value) && Object.keys(value).every(key => key === 'personal')) && !strings(settings.enabledModels).length;

/**
 * A profile's settings as the releases before this one read them. They lose what those cannot say: which of a
 * company's two providers a role names and the list allows, and what a role falls back to, since their pages show one
 * model a role. `last`, the settings and what was written of them before, keeps the former form of whatever did not
 * change. People's own accounts pay there as they do here: the kinds `personalKinds` says, else every one of an allowed
 * provider; `known` lists every provider, for a pattern that names models only.
 */
export function formerSettings(form: Settings, known: () => readonly string[], last?: { form: Settings; former: Settings }): Settings {
  const settings = rootSettings(form), was = rootSettings(last?.form ?? {}), wrote = rootSettings(last?.former ?? {});
  const next: Settings = {};
  for (const [path, value] of Object.entries(settings)) {
    const kept = same(was[path], value) ? wrote[path] : undefined;
    next[path] = kept ?? (NAMING_ONE.includes(path) ? formerName(strings(value)[0] ?? '') : value);
  }
  if (isRecord(settings.modelRoles)) {
    const wasRoles = isRecord(was.modelRoles) ? was.modelRoles : {}, wroteRoles = isRecord(wrote.modelRoles) ? wrote.modelRoles : {};
    next.modelRoles = Object.fromEntries(Object.entries(settings.modelRoles).map(([role, value]) => [role, (same(wasRoles[role], value) ? wroteRoles[role] : undefined) ?? formerName(strings(value)[0] ?? '')]));
  }
  const allowed = strings(settings.enabledModels);
  if (last === undefined || !same(was.enabledModels, settings.enabledModels)) next.enabledModels = allowed.length || untouched(settings) ? unique(allowed.map(formerName)) : [ALLOWS_NOTHING];
  else if (wrote.enabledModels === undefined) delete next.enabledModels;
  const { personal: _personal, models: _models, ...others } = isRecord(settings.providers) ? settings.providers : {};
  const defined = isRecord(settings.providers) && isRecord(settings.providers.models) ? settings.providers.models : {};
  // An address of the subscription's own gives way to the API's, whose name the two share there.
  const models = Object.fromEntries(Object.entries(defined).sort(([left], [right]) => Number(isSubscriptionProvider(right)) - Number(isSubscriptionProvider(left))).map(([id, config]) => [companyProvider(id), config]));
  const reached = unique(allowed.flatMap(pattern => {
    const slash = pattern.indexOf('/');
    if (slash > 0 && !pattern.slice(0, slash).includes('*')) return [pattern.slice(0, slash)];
    const names = slash > 0 ? glob(pattern.slice(0, slash)) : /./u;
    return known().filter(id => names.test(id));
  }));
  const kinds = personalKinds(settings), wroteKinds = personalKinds(wrote);
  const personal = kinds ?? unique(reached.flatMap(id => isSubscriptionProvider(id) ? [`${companyProvider(id)}:subscription`]
    : connectionProvider(id, 'oauth') !== id ? [`${id}:api_key`] : [`${id}:subscription`, `${id}:api_key`])).sort();
  const providers = { ...others, ...(Object.keys(models).length ? { models } : {}), ...(personal.length || kinds && wroteKinds ? { personal: [...personal] } : {}) };
  if (Object.keys(providers).length) next.providers = providers; else delete next.providers;
  return next;
}

/**
 * `form` after a former release, or a tab of one, saved `edited` over what it was shown of it (`shown`). What was left
 * as shown keeps all this release says of it; what was changed is taken as `upgradedSettings` would take it.
 */
export function withFormerEdits(form: Settings, shown: Settings, edited: Settings, connected: readonly string[], ids: ModelIds = () => []): Settings {
  const before = rootSettings(shown), after = rootSettings(edited), current = rootSettings(form);
  const taken = upgradedSettings(edited, connected, ids);
  const next: Settings = {};
  for (const path of Object.keys(after)) next[path] = same(before[path], after[path]) ? current[path] ?? taken[path] ?? null : taken[path] ?? null;
  if (isRecord(after.modelRoles)) {
    const was = isRecord(before.modelRoles) ? before.modelRoles : {}, now = isRecord(current.modelRoles) ? current.modelRoles : {}, new_ = isRecord(taken.modelRoles) ? taken.modelRoles : {};
    next.modelRoles = Object.fromEntries(Object.entries(after.modelRoles).map(([role, value]) => [role, (same(was[role], value) ? now[role] : undefined) ?? new_[role] ?? value]));
  }
  const listed = strings(after.enabledModels), shownList = strings(before.enabledModels), list = strings(current.enabledModels);
  const { patterns } = upgrade(connected, ids);
  next.enabledModels = same(before.enabledModels, after.enabledModels) ? list
    : listed.length ? unique(listed.flatMap(pattern => shownList.includes(pattern) ? list.filter(kept => formerName(kept) === pattern) : patterns(pattern))).filter(pattern => pattern !== ALLOWS_NOTHING)
    : strings(taken.enabledModels);
  const without = (value: RuntimeSettingValue | undefined): RuntimeSettingValue => { if (!isRecord(value)) return {}; const { personal: _personal, ...others } = value; return others; };
  const providers = same(without(before.providers), without(after.providers)) ? current.providers : taken.providers;
  const kinds = same([...personalKinds(before) ?? []], [...personalKinds(after) ?? []]) ? personalKinds(current) : personalKinds(after) ?? [];
  const rest = without(providers), all = { ...(isRecord(rest) ? rest : {}), ...(kinds ? { personal: [...kinds] } : {}) };
  if (Object.keys(all).length) next.providers = all; else delete next.providers;
  return next;
}
