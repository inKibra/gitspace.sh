// A model server of a team's own, or another address for a known provider, as its dialog shows it and as a profile stores
// it (`settings.providers.models.<id>`, the `providerConfig` of runtime-core's `inference/admission.ts`). A model nobody
// else has must be described in full there, so what the dialog doesn't ask is filled in here. No key is ever part of it.
import { isRecord } from '@gitspace/protocol/inference';
import { rootSettings, type ProfileForm } from '@gitspace/protocol/inference-profiles';
import { z } from 'zod';
import type { ProfileChange } from '@gitspace/protocol/inference-model';

type Json = ProfileForm['settings'][string];
const amount = z.number().nonnegative();
/** What the dialog's JSON may say. `headers`, `compat` and `modelOverrides` are the server's; the rest is each model's. */
const optionsSchema = z.strictObject({
  headers: z.record(z.string(), z.string()).optional(), compat: z.record(z.string(), z.json()).optional(), modelOverrides: z.record(z.string(), z.record(z.string(), z.json())).optional(),
  reasoning: z.boolean().optional(), input: z.array(z.enum(['text', 'image'])).optional(), maxTokens: z.number().positive().optional(),
  cost: z.strictObject({ input: amount.optional(), output: amount.optional(), cacheRead: amount.optional(), cacheWrite: amount.optional() }).optional(),
});
type Options = z.infer<typeof optionsSchema>;
const OF_MODELS = ['reasoning', 'input', 'maxTokens', 'cost'] as const;
/** What a model is until the JSON says more. */
const PLAIN = { reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
/** The most a model writes at once, where nobody said: a quarter of what it reads, and never more than this. */
const MOST_WRITTEN = 32_000;
const writes = (window: number): number => Math.min(MOST_WRITTEN, Math.round(window / 4));

/** The ways a server can be called. '' leaves a known provider's own. */
export const SERVER_APIS = [
  { id: 'openai-completions', label: 'Like OpenAI’s chat completions' }, { id: 'openai-responses', label: 'Like OpenAI’s responses' }, { id: 'anthropic-messages', label: 'Like Anthropic’s messages' },
] as const;

/** The dialog's fields. `models`: one to a line, its name and the thousands of tokens it reads. `more`: JSON. */
export interface ServerForm { name: string; url: string; api: string; models: string; more: string }
export type ServerErrors = Partial<Record<keyof ServerForm, string>>;

const json = (value: unknown): Json => z.json().parse(value);
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
const configsIn = (form: Pick<ProfileForm, 'settings'>): Record<string, unknown> => {
  const { providers } = rootSettings(form.settings);
  return isRecord(providers) && isRecord(providers.models) ? providers.models : {};
};
/** The server a profile stores for a provider; null for none. */
export function serverOf(form: Pick<ProfileForm, 'settings'>, id: string): Record<string, unknown> | null {
  const config = configsIn(form)[id];
  return isRecord(config) ? config : null;
}
const definitions = (config: Record<string, unknown> | null): Record<string, unknown>[] => Array.isArray(config?.models) ? config.models.filter(isRecord) : [];

export function serverForm(config: Record<string, unknown> | null): ServerForm {
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  const models = definitions(config), [first] = models, options: Record<string, unknown> = {};
  for (const path of ['headers', 'compat', 'modelOverrides']) if (config?.[path] !== undefined) options[path] = config[path];
  // What all its models share is shown once; what only some have stays with them.
  if (first) for (const path of OF_MODELS) {
    const usual = path === 'maxTokens' ? null : PLAIN[path];
    if (first[path] !== undefined && models.every((model) => same(model[path], first[path])) && !(path === 'maxTokens' ? models.every((model) => typeof model.contextWindow === 'number' && model.maxTokens === writes(model.contextWindow)) : same(first[path], usual))) options[path] = first[path];
  }
  return {
    name: text(config?.name), url: text(config?.baseUrl), api: text(config?.api),
    models: models.map((model) => `${text(model.id)}${typeof model.contextWindow === 'number' ? `, ${model.contextWindow / 1000}` : ''}`).join('\n'),
    more: Object.keys(options).length ? JSON.stringify(options, null, 2) : '',
  };
}

/** What a profile stores of the dialog's fields, over what it had (`was`), or what is wrong with them. `known`: the
 * provider has models and a way to be called of its own. */
export function serverConfig(form: ServerForm, was: Record<string, unknown> | null, known: boolean): { config: Record<string, unknown> } | { errors: ServerErrors } {
  const errors: ServerErrors = {};
  const url = form.url.trim();
  if (!/^https?:\/\/[^\s/]+/u.test(url) || !URL.canParse(url) || new URL(url).username) errors.url = 'Enter its address, starting with https://.';
  const lines = form.models.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => { const comma = line.lastIndexOf(','); return comma < 0 ? { id: line, window: 128 } : { id: line.slice(0, comma).trim(), window: Number(line.slice(comma + 1).trim()) }; });
  if (!lines.length && !known) errors.models = 'Name at least one model.';
  else if (lines.some(({ id, window }) => !id || !(window > 0))) errors.models = 'Write each as its name, a comma, and thousands of tokens: bakery-large, 128.';
  else if (lines.length && !form.api) errors.models = 'Say how it is called to add models.';
  let options: Options = {};
  if (form.more.trim()) {
    let read: unknown;
    try { read = JSON.parse(form.more); } catch { return { errors: { ...errors, more: 'This isn’t valid JSON.' } }; }
    const parsed = optionsSchema.safeParse(read);
    if (!parsed.success) errors.more = `GitSpace can’t use this: ${parsed.error.issues[0]?.path.join('.') || 'the options'} ${parsed.error.issues[0]?.message.toLowerCase() ?? 'isn’t right'}.`;
    else options = parsed.data;
  }
  if (Object.keys(errors).length) return { errors };
  const { headers, compat, modelOverrides, ...ofModels } = options;
  const shown = serverForm(was).more.trim(), before: unknown = shown ? JSON.parse(shown) : {};
  const kept = new Map(definitions(was).map((model) => [model.id, model]));
  const models = lines.map(({ id, window }) => {
    const contextWindow = Math.round(window * 1000), own: Record<string, unknown> = { ...kept.get(id) };
    // An option the JSON showed and no longer has goes back to the usual.
    for (const path of OF_MODELS) if (isRecord(before) && before[path] !== undefined || path === 'maxTokens' && own.contextWindow !== contextWindow) delete own[path];
    return { ...PLAIN, maxTokens: writes(contextWindow), name: id, ...own, ...ofModels, ...(ofModels.cost ? { cost: { ...PLAIN.cost, ...ofModels.cost } } : {}), id, contextWindow };
  });
  return { config: {
    ...(form.name.trim() ? { name: form.name.trim() } : {}), baseUrl: url, ...(form.api ? { api: form.api } : {}), ...(models.length ? { models } : {}),
    ...(headers ? { headers } : {}), ...(compat ? { compat } : {}), ...(modelOverrides ? { modelOverrides } : {}),
  } };
}

/** Stores a provider's server, or (null) takes it away. */
export function withServer(id: string, config: Record<string, unknown> | null): ProfileChange {
  return (form) => {
    const settings = rootSettings(form.settings), { [id]: _was, ...others } = configsIn(form), models = config === null ? others : { ...others, [id]: config };
    const providers = isRecord(settings.providers) ? settings.providers : {};
    return { ...form, settings: { ...settings, providers: json({ ...providers, models }) } };
  };
}
