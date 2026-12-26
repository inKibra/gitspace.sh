// Which models a list of selectors means, in the one order everything that runs a model uses: a role, a model somebody
// chose, a script's or an agent file's, and a profile's other models.
import type { AnyModel, Api, Model } from '@earendil-works/pi-ai';
import { applyInferenceSettings, inferenceSettingsSchema, parseModelRoleSelector, standIn, type InferenceProfile, type ModelRoleSelector } from '@gitspace/protocol/inference';
import { patternAllows } from '@gitspace/protocol/inference-profiles';
import { companyProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';
import { z } from 'zod';

/** Whether an account can serve a model now: none is out or refused (`ProfileModels.ready`). */
export type ReadyModel = (model: AnyModel) => boolean;
/** What a request runs on: one model, `at` each provider the request may use it at, in the order to use them. A
 * company's subscription and its API are so one pool of accounts: when one's have run out, the request goes on with the
 * other's. `model` is the one of them it starts at. */
export type RunnableModel<T extends AnyModel = Model<Api>> = { model: T; at: readonly T[]; thinking: ModelRoleSelector['thinking'] };

/** Whether two rows are one model, at one provider or at a company's two. */
export function sameModel(left: AnyModel, right: AnyModel): boolean {
  return left.id === right.id && (left.type ?? 'chat') === (right.type ?? 'chat') && companyProvider(left.provider) === companyProvider(right.provider);
}
/** What a script, a call or a file means by `name`: a role, or a model. A company's own name means its subscription, then
 * its API, and with neither connected a gateway that has a model of that name. */
export function selectorsNamed(name: string, isRole: (role: string) => boolean): readonly string[] {
  const { selector } = parseModelRoleSelector(name), slash = selector.indexOf('/');
  if (selector.startsWith('pi/') || selector.startsWith('@')) return [name];
  if (isRole(selector)) return [`pi/${name}`];
  if (slash <= 0) return [name];
  return [...providersNamed(selector.slice(0, slash)).map(provider => `${provider}${name.slice(slash)}`), standIn(`*/${name}`)];
}

const selection = z.object({ modelRoles: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(), enabledModels: z.array(z.string()).optional() });
/** `models` as a profile's settings let them be named. */
export function namedModels<T extends AnyModel>(settings: InferenceProfile['settings'], models: readonly T[]) {
  const { modelRoles: roles = {}, enabledModels } = selection.parse(applyInferenceSettings({}, inferenceSettingsSchema.parse(settings)));
  const allowed = models.filter(model => enabledModels?.some(pattern => patternAllows(pattern, model.provider, model.id)) ?? true);
  /** The model selectors of `list`, each role in it as its own list; a role met again inside itself adds nothing. */
  const flat = (list: string | readonly string[], within: readonly string[] = []): ModelRoleSelector[] => (typeof list === 'string' ? [list] : list).flatMap(entry => {
    const parsed = parseModelRoleSelector(entry), { selector } = parsed;
    const role = selector.startsWith('pi/') ? selector.slice(3) : selector.startsWith('@') ? selector.slice(1) : null;
    if (role === null) return [parsed];
    if (within.includes(role)) return [];
    return flat(roles[role] ?? [], [...within, role]).map(inner => ({ selector: inner.selector, thinking: parsed.thinking ?? inner.thinking, standIn: parsed.standIn || inner.standIn }));
  });
  /**
   * The first model of `list` that `ready` takes, else the first at all, whose request says what is wrong; undefined when
   * the list names none of `models`. Entries one after the other for the same model are one choice (`at`). A stand-in is
   * passed over while anything before it is there, ready or not.
   */
  function first(list: string | readonly string[], ready?: ReadyModel): RunnableModel<T> | undefined {
    const choices: { rows: { model: T; thinking: ModelRoleSelector['thinking'] }[]; standIn: boolean }[] = [];
    for (const { selector, thinking, standIn: only } of flat(list)) {
      const found = allowed.find(model => patternAllows(selector, model.provider, model.id));
      if (!found) continue;
      const rows = allowed.filter(model => sameModel(model, found) && patternAllows(selector, model.provider, model.id)).map(model => ({ model, thinking })), last = choices.at(-1);
      if (last?.rows.some(row => sameModel(row.model, found))) last.rows.push(...rows.filter(({ model }) => !last.rows.some(row => row.model.provider === model.provider)));
      else choices.push({ rows, standIn: only });
    }
    const open = choices.filter((choice, index) => index === 0 || !choice.standIn);
    const started = open.map(({ rows }) => ({ rows, row: rows.find(({ model }) => ready?.(model) ?? true) })).find(({ row }) => row !== undefined);
    const rows = started?.rows ?? open[0]?.rows, row = started?.row ?? rows?.[0];
    return rows && row ? { ...row, at: rows.map(({ model }) => model) } : undefined;
  }
  return { allowed, roles, first };
}
