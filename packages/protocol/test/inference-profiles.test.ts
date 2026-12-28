import { describe, expect, it } from 'bun:test';
import { contextLimitsOf, formerSettings, patternAllows, upgradedSettings, withContextLimits, withFormerEdits, withOwnModels } from '../src/inference-profiles.js';
import { inferenceSettingsSchema, type InferenceProfile } from '../src/inference.js';

type Settings = InferenceProfile['settings'];
const known = () => ['claude-subscription', 'anthropic', 'chatgpt-subscription', 'openai', 'openrouter', 'amazon-bedrock'];
/** The first model of `offered` that a stored role names, as a former release or this one resolves it. */
const runs = (role: unknown, offered: readonly string[]): string | undefined => {
  for (const selector of [role].flat()) {
    const model = String(selector).replace(/:(?:off|low|medium|high|xhigh)$/u, '');
    const found = offered.find(name => { const slash = name.indexOf('/'); return patternAllows(model, name.slice(0, slash), name.slice(slash + 1)); });
    if (found) return found;
  }
  return undefined;
};
const allows = (settings: Settings, provider: string, id: string): boolean => {
  const list = settings.enabledModels;
  return Array.isArray(list) && list.some(pattern => typeof pattern === 'string' && patternAllows(pattern, provider, id));
};

describe('a profile stored by a former release', () => {
  it('runs each role where it ran: on the subscription, on the API key, or on whichever comes to be connected', () => {
    const stored: Settings = { modelRoles: { default: 'anthropic/claude-opus-5-5:high', fast: 'openai/gpt-5-mini', writer: 'amazon-bedrock/claude-haiku', deep: 'pi/default' } };
    const both = ['claude-subscription/claude-opus-5-5', 'anthropic/claude-opus-5-5', 'chatgpt-subscription/gpt-5-mini', 'openai/gpt-5-mini', 'amazon-bedrock/claude-haiku'];
    const roles = (connected: string[]) => {
      const { modelRoles } = upgradedSettings(stored, connected);
      const offered = both.filter(name => connected.length === 0 || connected.includes(name.slice(0, name.indexOf('/'))));
      return Object.fromEntries(Object.entries(modelRoles ?? {}).map(([role, value]) => [role, runs(value, offered)]));
    };
    expect(roles(['claude-subscription', 'openai'])).toMatchObject({ default: 'claude-subscription/claude-opus-5-5', fast: 'openai/gpt-5-mini' });
    expect(roles(['anthropic', 'chatgpt-subscription'])).toMatchObject({ default: 'anthropic/claude-opus-5-5', fast: 'chatgpt-subscription/gpt-5-mini' });
    // Connected to neither yet: either will do, as before.
    expect(upgradedSettings(stored, []).modelRoles).toMatchObject({ default: ['claude-subscription/claude-opus-5-5:high', 'anthropic/claude-opus-5-5:high'], writer: 'amazon-bedrock/claude-haiku', deep: 'pi/default' });
  });

  it('with an empty list goes on allowing what it could run, written out, and a new empty list allows nothing', () => {
    const upgraded = upgradedSettings({ enabledModels: [], modelRoles: { fast: 'openrouter/qwen/qwen3-coder' }, 'providers.models': { 'bakery-models': { baseUrl: 'https://models.crumbco.example/v1', models: [] } } }, ['claude-subscription', 'amazon-bedrock']);
    expect(upgraded.enabledModels).toEqual(['claude-subscription/*', 'amazon-bedrock/*', 'openrouter/*', 'bakery-models/*']);
    expect(allows(upgraded, 'claude-subscription', 'claude-opus-5-5')).toBe(true);
    expect(allows(upgraded, 'anthropic', 'claude-opus-5-5')).toBe(false);
    expect(upgradedSettings({}, []).enabledModels).toEqual([]);
  });

  it('with a list goes on allowing exactly the models it named, whichever way they were named', () => {
    const { enabledModels } = upgradedSettings({ enabledModels: ['anthropic/claude-*', 'gpt-5*', 'openrouter/qwen/*'] }, ['claude-subscription', 'openai']);
    const list: Settings = { enabledModels: enabledModels ?? null };
    expect(allows(list, 'claude-subscription', 'claude-opus-5-5')).toBe(true);
    expect(allows(list, 'openai', 'gpt-5-mini')).toBe(true);
    expect(allows(list, 'openai', 'o3')).toBe(false);
    expect(allows(list, 'openrouter', 'mistral')).toBe(false);
    // A pattern that reached a company by its name reaches its subscription by the new one.
    expect(upgradedSettings({ enabledModels: ['anthropic*'] }, ['claude-subscription']).enabledModels).toEqual(['anthropic*', 'claude-subscription/*']);
  });

  it('says nothing of a gateway by naming a company, and goes on reaching there what an older list did', () => {
    expect(allows({ enabledModels: ['openai/*'] }, 'openrouter', 'openai/gpt-5')).toBe(false);
    const ids = (provider: string) => provider === 'openrouter' ? ['openai/gpt-5', 'qwen/qwen3-coder'] : [];
    const upgraded = upgradedSettings({ enabledModels: ['openai/gpt-5*'], modelRoles: { default: 'openai/gpt-5:low', fast: 'openai/o3' } }, ['openai', 'openrouter'], ids);
    expect(upgraded.enabledModels).toEqual(['openai/gpt-5*', 'openrouter/openai/gpt-5*']);
    expect(upgraded.modelRoles).toEqual({ default: ['openai/gpt-5:low', 'stand-in:openrouter/openai/gpt-5:low'], fast: 'openai/o3' });
    expect(allows(upgraded, 'openrouter', 'openai/gpt-5')).toBe(true);
  });

  it('keeps an address of its own for each provider the name covered', () => {
    const gateway = { baseUrl: 'https://gateway.crumbco.example' };
    expect(upgradedSettings({ providers: { models: { anthropic: gateway }, personal: ['openai:api_key'] } }, ['claude-subscription', 'anthropic']).providers).toEqual({ models: { 'claude-subscription': gateway, anthropic: gateway }, personal: ['openai:api_key'] });
  });
});

it('puts a person\'s own model before the role\'s, at the role\'s thinking level, and only one the profile allows', () => {
  const settings: Settings = { enabledModels: ['anthropic/*'], modelRoles: { default: ['anthropic/claude-opus-5-5:high', 'pi/fast'], fast: 'anthropic/claude-haiku-4-5' } };
  expect(withOwnModels(settings, { default: 'anthropic/claude-sonnet-5', fast: 'openrouter/qwen/qwen3-coder' }).modelRoles)
    .toEqual({ default: ['anthropic/claude-sonnet-5:high', 'anthropic/claude-opus-5-5:high', 'pi/fast'], fast: 'anthropic/claude-haiku-4-5' });
});

describe('going back to a former release', () => {
  it('right after the upgrade finds every setting as it was saved, and nobody’s own accounts pay where none did', () => {
    const stored: Settings = { modelRoles: { default: ['anthropic/claude-opus-5-5:high', 'amazon-bedrock/claude-opus'] }, search: 'openai/gpt-5', contextLimits: { default: 200_000 } };
    const upgraded = upgradedSettings(stored, ['claude-subscription']);
    expect(formerSettings(upgraded, known, { form: upgraded, former: stored })).toEqual(stored);
  });

  it('reads what changed here by the names it knows, one model a role, and never as every model', () => {
    const settings: Settings = { enabledModels: ['claude-subscription/claude-opus-5-5', 'anthropic/claude-haiku-4-5'], modelRoles: { default: ['claude-subscription/claude-opus-5-5:high', 'anthropic/claude-haiku-4-5'] }, search: 'claude-subscription/claude-haiku-4-5' };
    expect(formerSettings(settings, known)).toEqual({
      enabledModels: ['anthropic/claude-opus-5-5', 'anthropic/claude-haiku-4-5'], modelRoles: { default: 'anthropic/claude-opus-5-5:high' }, search: 'anthropic/claude-haiku-4-5',
      providers: { personal: ['anthropic:api_key', 'anthropic:subscription'] },
    });
    const emptied = formerSettings({ enabledModels: [], modelRoles: { default: 'anthropic/claude-opus-5-5' } }, known).enabledModels;
    expect(emptied).not.toEqual([]);
    expect(allows({ enabledModels: emptied ?? null }, 'anthropic', 'claude-opus-5-5')).toBe(false);
    // A profile nobody set up stays one there.
    expect(formerSettings({ enabledModels: [] }, known)).toEqual({ enabledModels: [] });
  });

  it('and forward again keeps what was not touched there and takes what was', () => {
    const form: Settings = { enabledModels: ['claude-subscription/*', 'anthropic/claude-haiku-4-5'], modelRoles: { default: ['claude-subscription/claude-opus-5-5', 'pi/fast'], fast: 'anthropic/claude-haiku-4-5', writer: 'claude-subscription/claude-sonnet-5' } };
    const shown = formerSettings(form, known);
    const edited: Settings = { ...shown, modelRoles: { default: 'anthropic/claude-opus-5-5', fast: 'openrouter/qwen/qwen3-coder' }, enabledModels: ['anthropic/*', 'openrouter/*'] };
    const back = withFormerEdits(form, shown, edited, ['claude-subscription', 'anthropic', 'openrouter']);
    expect(back.modelRoles).toEqual({ default: ['claude-subscription/claude-opus-5-5', 'pi/fast'], fast: 'openrouter/qwen/qwen3-coder' });
    expect(back.enabledModels).toEqual(['claude-subscription/*', 'openrouter/*']);
    expect(back.providers).toBeUndefined();
    expect(withFormerEdits(form, shown, shown, ['openrouter'])).toEqual(form);
    // Emptied there, it means every model again.
    expect(withFormerEdits(form, shown, { ...shown, enabledModels: [] }, ['openrouter']).enabledModels).toEqual(expect.arrayContaining(['openrouter/*', 'claude-subscription/*']));
  });

  it('finds a limit in percent as the tokens it was, and what it changes there counts here', () => {
    const form = withContextLimits({ enabledModels: ['anthropic/*'], modelRoles: { default: 'anthropic/claude-opus-5-5', token: 'anthropic/claude-haiku-4-5' } }, { default: { percent: 80, tokens: 800_000 }, token: { percent: null, tokens: 64_000 } });
    const shown = formerSettings(form, known);
    // What those releases check a stored profile with refuses a setting it does not know, and a key named like a credential.
    expect(inferenceSettingsSchema.safeParse(shown).success).toBe(true);
    expect(shown.contextLimits).toEqual({ default: 800_000, token: 64_000 });
    expect(contextLimitsOf(withFormerEdits(form, shown, shown, ['anthropic']))).toEqual(contextLimitsOf(form));
    const edited = withFormerEdits(form, shown, { ...shown, contextLimits: { default: 500_000, token: 64_000 } }, ['anthropic']);
    expect(contextLimitsOf(edited)).toEqual({ default: { percent: null, tokens: 500_000 }, token: { percent: null, tokens: 64_000 } });
  });
});
