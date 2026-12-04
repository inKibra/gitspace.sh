import { applyInferenceSettings, defaultServiceSelector, extractInferenceSettings, inferenceSettingSection, inferenceSettingsSchema, type AiService, type AiServices, type InferenceProfile } from '@gitspace/protocol/inference';
import type { RuntimeSettingValue } from '@gitspace/protocol';
import type { RuntimeSettingView } from './SettingsPage.js';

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
