import { describe, expect, it } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import { withinRoleLimit } from './admission.js';
import { namedModels, selectorsNamed } from './named-models.js';

const model = (provider: string, id: string): Model<Api> => ({ id, name: id, api: 'anthropic-messages', provider, baseUrl: 'https://models.crumbco.example', reasoning: true, input: ['text'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 1_000 });
const rows = [model('claude-subscription', 'opus'), model('claude-subscription', 'haiku'), model('anthropic', 'opus'), model('anthropic', 'haiku'), model('openai', 'gpt'), model('openrouter', 'openai/gpt')];
const names = (found: ReturnType<ReturnType<typeof namedModels<Model<Api>>>['first']>) => found && { starts: `${found.model.provider}/${found.model.id}`, at: found.at.map(({ provider }) => provider), thinking: found.thinking };
const first = (list: string | string[], out: readonly string[] = [], settings: Parameters<typeof namedModels>[0] = {}) => names(namedModels(settings, rows).first(list, ({ provider }) => !out.includes(provider)));

describe('what a list of selectors runs on', () => {
  it('is one model at every provider that the entries after each other name', () => {
    expect(first(['claude-subscription/opus:high', 'anthropic/opus:high', 'openai/gpt'])).toEqual({ starts: 'claude-subscription/opus', at: ['claude-subscription', 'anthropic'], thinking: 'high' });
    expect(first(['claude-subscription/opus', 'anthropic/opus'], ['claude-subscription'])).toEqual({ starts: 'anthropic/opus', at: ['claude-subscription', 'anthropic'], thinking: null });
    expect(first('opus')?.at).toEqual(['claude-subscription', 'anthropic']);
    // Something else in between was chosen to come first.
    expect(first(['claude-subscription/opus', 'openai/gpt', 'anthropic/opus'])).toEqual({ starts: 'claude-subscription/opus', at: ['claude-subscription'], thinking: null });
    expect(first(['claude-subscription/opus', 'openai/gpt', 'anthropic/opus'], ['claude-subscription'])?.starts).toBe('openai/gpt');
  });
  it('never has a provider that the list of allowed models leaves out, or that nobody named', () => {
    expect(first(['claude-subscription/opus', 'anthropic/opus'], [], { enabledModels: ['claude-subscription/*'] })?.at).toEqual(['claude-subscription']);
    expect(first('anthropic/opus', ['anthropic'])).toEqual({ starts: 'anthropic/opus', at: ['anthropic'], thinking: null });
  });
  it('passes over a stand-in while what it stands in for is there, though it has run out', () => {
    const list = ['openai/gpt', 'stand-in:openrouter/openai/gpt'];
    expect(first(list, ['openai'])?.starts).toBe('openai/gpt');
    expect(first(list, [], { enabledModels: ['openrouter/*'] })?.starts).toBe('openrouter/openai/gpt');
    // Without the mark somebody chose it as what to fall back to.
    expect(first(['openai/gpt', 'openrouter/openai/gpt'], ['openai'])?.starts).toBe('openrouter/openai/gpt');
  });
  it('reads a name in a script as the company’s subscription, then its API, then a gateway’s', () => {
    const named = (name: string, out: readonly string[] = [], settings = {}) => first([...selectorsNamed(name, role => role === 'fast')], out, { modelRoles: { fast: 'anthropic/haiku:low' }, ...settings });
    expect(named('anthropic/opus')).toEqual({ starts: 'claude-subscription/opus', at: ['claude-subscription', 'anthropic'], thinking: null });
    expect(named('claude-subscription/opus')?.at).toEqual(['claude-subscription']);
    expect(named('fast:high')).toEqual({ starts: 'anthropic/haiku', at: ['anthropic'], thinking: 'high' });
    expect(named('openai/gpt')?.starts).toBe('openai/gpt');
    expect(named('openai/gpt', [], { enabledModels: ['openrouter/*'] })?.starts).toBe('openrouter/openai/gpt');
  });
  it('is read under its role’s context limit wherever it ends up', () => {
    const settings = { contextLimits: { default: 120_000 }, modelRoles: { default: ['claude-subscription/opus', 'openai/gpt'] } };
    const found = namedModels(settings, rows).first(settings.modelRoles.default, ({ provider }) => provider !== 'claude-subscription');
    if (!found) throw new Error('Nothing found');
    const own = () => 1_000_000;
    expect(withinRoleLimit(settings, { ...found, role: 'default' }, own)).toMatchObject({ model: { provider: 'openai', contextWindow: 120_000 }, at: [{ contextWindow: 120_000 }] });
    expect(withinRoleLimit(settings, { ...found, role: 'deep' }, own).model.contextWindow).toBe(1_000_000);
    // A percentage is of what the model it ended up on reads itself, which its row may have lowered already.
    const percent = { ...settings, contextLimits: { default: 800_000 }, providers: { contextPercents: [{ role: 'default', percent: 80, tokens: 800_000 }] } };
    const lowered = { ...found.model, contextWindow: 160_000 };
    expect(withinRoleLimit(percent, { ...found, model: lowered, role: 'default' }, () => 200_000).model.contextWindow).toBe(160_000);
    expect(withinRoleLimit(percent, { ...found, role: 'default' }, () => 200_000).model.contextWindow).toBe(160_000);
  });
});
