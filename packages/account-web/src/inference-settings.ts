import { applyInferenceSettings, cloudflareServiceModel, defaultServiceSelector, extractInferenceSettings, inferenceSettingSection, inferenceSettingsSchema, type AiService, type AiServices, type InferenceProfile } from '@gitspace/protocol/inference';
import type { RuntimeSettingValue } from '@gitspace/protocol';
import type { ModelOption } from './ModelCombobox.js';
import type { RuntimeSettingView } from './SettingsPage.js';

/** A service's models on the install's AI binding as picker choices, `cloudflare/<model>` (speech: the model, without
 * its voice), by their catalog labels (dictation: live, or after you stop), then the models it refuses, not choosable,
 * with why; before the binding has answered, the service's default alone. */
export function aiServiceOptions(service: AiService, ai: AiServices | null): ModelOption[] {
  if (!ai) {
    const model = cloudflareServiceModel(service, defaultServiceSelector(service, null));
    return model === null ? [] : [{ value: `cloudflare/${model}`, label: model }];
  }
  const offered = ai[service].models.map((entry) => ({ value: `cloudflare/${entry.model}`, label: service === 'dictation' ? `${entry.label} · ${entry.live ? 'live' : 'after you stop'}` : entry.label }));
  return [...offered, ...ai[service].refused.map((entry) => ({ value: `cloudflare/${entry.model}`, label: entry.model, unavailable: `Not available: ${entry.reason}`, disabled: true }))];
}

/** Services whose unset value is the default the install's AI offers (`defaultServiceSelector`). Images' unset value
 * stays unset: the editor shows the profile's first image model before the binding's default. */
const OFFERED_DEFAULTS: Readonly<Record<string, AiService>> = { dictation: 'dictation', speech: 'speech', decisions: 'decisions' };

/** Never read shared account values as a profile fallback, even with an older metadata producer. An unset service
 * shows what it runs: its default when `ai` offers it, else the next option `ai` offers, else off. */
export function profileSettingViews(schema: readonly RuntimeSettingView[], profile: InferenceProfile, ai: AiServices | null): { items: RuntimeSettingView[]; missingDefaults: string[] } {
  const config = applyInferenceSettings({}, profile.settings);
  const items: RuntimeSettingView[] = [];
  const missingDefaults: string[] = [];
  const metadata = schema.some((item) => item.path === 'providers.models') ? schema : [...schema, {
    path: 'providers.models', tab: 'Providers', label: 'Custom provider models',
    description: 'Non-secret ModelsConfig.providers JSON for custom endpoints and models. Connect all credentials through the vault above; never put API keys, authorization headers, tokens, or key helpers here.',
    kind: 'record' as const, valueJson: '{}', defaultJson: '{}', options: [], credential: false,
  }];
  for (const item of metadata) {
    if (!inferenceSettingSection(item.path) || item.credential) continue;
    let value: unknown = config;
    for (const part of item.path.split('.')) {
      value = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined;
    }
    const service = Object.hasOwn(OFFERED_DEFAULTS, item.path) ? OFFERED_DEFAULTS[item.path] : undefined;
    const valueJson = value !== undefined ? JSON.stringify(value) : service ? JSON.stringify(defaultServiceSelector(service, ai)) : item.defaultJson;
    if (valueJson === undefined) { missingDefaults.push(item.path); continue; }
    items.push({ ...item, valueJson });
  }
  return { items, missingDefaults };
}

/** A schema-path edit replaces its subtree without losing custom siblings or retaining stale child overrides. */
export function updatedProfileSettings(profile: InferenceProfile, path: string, value: RuntimeSettingValue): InferenceProfile['settings'] {
  const settings = extractInferenceSettings(applyInferenceSettings({}, profile.settings));
  // First canonicalize subtrees, then apply the edited path so parent/child ordering is deterministic.
  for (const key of Object.keys(settings)) if (key === path || key.startsWith(`${path}.`)) delete settings[key];
  const next = extractInferenceSettings(applyInferenceSettings({}, { ...settings, [path]: value }));
  const parsed = inferenceSettingsSchema.safeParse(next);
  if (!parsed.success) throw new Error('Only non-secret inference configuration can be saved. Connect credentials through this profile’s Providers controls.');
  return parsed.data;
}
