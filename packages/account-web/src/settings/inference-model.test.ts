import { describe, expect, it } from 'vitest';
import { allowsModel, type ProfileForm } from '@gitspace/protocol/inference-profiles';
import type { ProviderAccount } from '@gitspace/protocol';
import { PROVIDERS, account, profile, providerViews, team } from './inference-fixture.js';
import {
  accountState, accountsIn, afterLosing, all, allowing, catalogOf, connectedBy, connectionFault, credentialName, held, limitChoices, limitPercent, listedProvider, listedProviders, lostTo, outWhy, ownPays, paysText, percentLimit, providerState, roleIdOf, roleOf, rolesAt, runsOn, someModels, stopsIn, ticked, tries, triesFor, undoing,
  withModels, withOwnFirst, withRoleBack, withRoleLimit, withRoleModel, withRoleNote, withRoleThinking, type RoleAutomation,
} from '@gitspace/protocol/inference-model';

const catalog = catalogOf(PROVIDERS);
const formOf = (enabledModels: string[], modelRoles: Record<string, string | string[]> = {}, more: ProfileForm['settings'] = {}): ProfileForm => ({ settings: { enabledModels, modelRoles, ...more }, roleNotes: {}, ownModels: true });
const read = (form: ProfileForm) => held('Default', form, catalog);
/** Everything a list allows, as provider/model. */
const allowed = (patterns: readonly string[]) => PROVIDERS.flatMap(({ id, models }) => models.filter((model) => allowsModel({ enabledModels: [...patterns] }, id, model.id)).map((model) => `${id}/${model.id}`));

describe('people’s own connections', () => {
  const kept = (personal: string[]) => formOf(['*'], { default: 'claude-subscription/claude-opus-5-5' }, { providers: { personal } });
  it('pay first in a new profile, and in one from before only as it let them, until somebody chooses', () => {
    const says = (form: ProfileForm) => { const profile = read(form); return [ownPays(profile, 'claude-subscription'), ownPays(profile, 'anthropic'), paysText(profile)]; };
    expect(says(formOf(['*']))).toEqual([true, true, 'A person’s own connection is used first for their work, then the team’s. Automations use only the team’s.']);
    expect(says(kept([]))).toEqual([false, false, 'Only the team’s connections are used here, not people’s own.']);
    expect(says(kept(['anthropic:api_key']))).toEqual([false, true, 'A person’s own Anthropic API key is used first for their work, then the team’s. Nothing else of their own is used here. Automations use only the team’s.']);
    expect(withOwnFirst(true)(kept(['anthropic:api_key'])).settings.providers).toBeUndefined();
    expect(withOwnFirst(false)(formOf(['*'])).settings.providers).toEqual({ personal: [] });
  });
  it('are no way out where they pay nothing: what the team lacks stops its agents', () => {
    expect(connectionFault(read(kept([])), [], 'claude-subscription', [])).toEqual({ badge: 'Not connected', stuck: 'Agents can’t run.' });
    expect(connectionFault(read(kept(['anthropic:subscription'])), [], 'claude-subscription', [])).toBeNull();
  });
});

describe('ticking models', () => {
  it('changes only its own provider, whatever the list was written with', () => {
    const lists = [['*'], ['claude-*'], ['*/claude-*', 'openai/*'], ['gpt-6*', 'anthropic/claude-*'], ['claude-subscription/*', 'openai/gpt-6'], ['*mini*', 'OPENAI/gpt-6'], ['open*/*'], []];
    for (const patterns of lists) for (const { id, models } of PROVIDERS) for (const on of [[], [models[0]?.id ?? ''], 'all' as const]) {
      const next = withModels(patterns, PROVIDERS, id, on), others = (list: readonly string[]) => allowed(list).filter((model) => !model.startsWith(`${id}/`));
      expect(others(next), `${JSON.stringify(patterns)}, ${id}: ${JSON.stringify(on)}`).toEqual(others(patterns));
      expect(allowed(next).filter((model) => model.startsWith(`${id}/`))).toEqual((on === 'all' ? models.map((model) => model.id) : on).map((model) => `${id}/${model}`));
    }
  });
  it('keeps taking new models of the other providers a wildcard reached', () => {
    const next = withModels(['*'], PROVIDERS, 'openai', ['gpt-6']);
    expect(allowsModel({ enabledModels: next }, 'google', 'gemini-next')).toBe(true);
    expect(allowsModel({ enabledModels: next }, 'openai', 'gpt-7')).toBe(false);
    expect(withModels(['gpt-6*'], PROVIDERS, 'openai', [])).toEqual(['chatgpt-subscription/gpt-6*']);
  });
  it('leaves patterns of other providers as they are written, and one of its own that names no chat model', () => {
    expect(withModels(['anthropic/claude-*', 'openai/gpt-image', 'openai/*mini'], PROVIDERS, 'openai', ['gpt-6'])).toEqual(['anthropic/claude-*', 'openai/gpt-image', 'openai/gpt-6']);
    expect(withModels(['anthropic/claude-*', 'openai/gpt-image'], PROVIDERS, 'openai', [])).toEqual(['anthropic/claude-*']);
  });
  it('keeps an image model the profile uses when one chat model of a whole provider is unticked', () => {
    const next = allowing(PROVIDERS, 'openai', ['gpt-6'])(formOf(['openai/*'], {}, { images: 'openai/gpt-image' }));
    expect(next.settings.enabledModels).toEqual(['openai/gpt-6', 'openai/gpt-image']);
  });
  it('reads the last model ticked as the whole provider, and unticks it whole', () => {
    const list = listedProvider(read(formOf(['openai/gpt-6', 'openai/gpt-6-mini'])), 'openai');
    expect(ticked(list, 'gpt-6-nano')).toBe('all');
    expect(ticked(list, 'gpt-6')).toEqual(['gpt-6-mini']);
    expect(ticked(list, null)).toBe('all');
    expect(ticked(listedProvider(read(formOf(['openai/*'])), 'openai'), null)).toEqual([]);
  });
  it('allows nothing with an empty list, and lists a provider nobody knows any more so that it can be unticked', () => {
    expect(listedProviders(read(formOf([])))).toEqual([]);
    expect(listedProviders(read(formOf(['bakery-models/*', 'openai/gpt-6']))).map(({ provider }) => provider.id)).toEqual(['openai', 'bakery-models']);
  });
});

describe('a role', () => {
  const settings = { contextLimits: { deep: 100_000, fast: 40_000 } };
  const start = formOf(['*'], { default: 'openai/gpt-6', deep: ['claude-subscription/claude-opus-5-5:high', 'anthropic/claude-opus-5-5:high', 'openai/gpt-6:high'] }, settings);

  it('shows the first two of what it tries, and how many are behind them', () => {
    expect(roleOf(read(start), 'deep')).toEqual({ model: 'claude-subscription/claude-opus-5-5', thinking: 'high', back: 'anthropic/claude-opus-5-5', backStandsIn: false, more: 1, limit: { percent: null, tokens: 100_000 } });
    expect(roleOf(read(start), 'taste').model).toBeNull();
  });
  it('keeps its fallbacks, thinking and limit when its model or note changes', () => {
    const next = all(withRoleModel('deep', 'openai/gpt-6-mini'), withRoleNote('deep', '  For long proofs. '))(start);
    expect(roleOf(read(next), 'deep')).toEqual({ model: 'openai/gpt-6-mini', thinking: 'high', back: 'anthropic/claude-opus-5-5', backStandsIn: false, more: 1, limit: { percent: null, tokens: 100_000 } });
    expect(next.roleNotes).toEqual({ deep: 'For long proofs.' });
  });
  it('keeps apart what it falls back to and what only stands in for a model that is not connected', () => {
    const form = formOf(['*'], { default: ['openai/gpt-6:low', 'stand-in:google/gemini-flash:low'] }), key = (id: string, provider: string, more = {}) => ({ id, provider, company: provider, type: 'api_key' as const, label: '', email: null, disabled: false, outUntil: null, outReason: null, hasUsage: false, ...more });
    expect(roleOf(read(form), 'default')).toMatchObject({ model: 'openai/gpt-6', back: 'google/gemini-flash', backStandsIn: true });
    const runs = (more: object) => runsOn(read(form), connectedBy([key('a', 'openai', more), key('b', 'google')]));
    expect([runs({}), runs({ outUntil: '2099-01-01T00:00:00Z', outReason: 'usage' }), runs({ disabled: true })]).toEqual(['openai/gpt-6', null, 'google/gemini-flash']);
    expect(withRoleThinking('default', 'high')(form).settings.modelRoles).toEqual({ default: ['openai/gpt-6:high', 'stand-in:google/gemini-flash:high'] });
    expect(withRoleModel('default', 'openai/gpt-6-mini')(form).settings.modelRoles).toEqual({ default: 'openai/gpt-6-mini:low' });
  });
  it('takes a new model that was its fallback out from behind it', () => {
    const next = withRoleModel('deep', 'anthropic/claude-opus-5-5')(start);
    expect(roleOf(read(next), 'deep')).toMatchObject({ model: 'anthropic/claude-opus-5-5', back: 'openai/gpt-6', more: 0 });
  });
  it('replaces everything behind it with a new fallback, at its own thinking level', () => {
    expect(withRoleBack('deep', 'openai/gpt-6-mini')(start).settings.modelRoles).toMatchObject({ deep: ['claude-subscription/claude-opus-5-5:high', 'openai/gpt-6-mini:high'] });
    expect(withRoleBack('deep', 'pi/default')(start).settings.modelRoles).toMatchObject({ deep: ['claude-subscription/claude-opus-5-5:high', 'pi/default'] });
    expect(withRoleBack('deep', null)(start).settings.modelRoles).toMatchObject({ deep: 'claude-subscription/claude-opus-5-5:high' });
  });
  it('thinks the same on what it falls back to', () => {
    expect(withRoleThinking('deep', null)(start).settings.modelRoles).toMatchObject({ deep: ['claude-subscription/claude-opus-5-5', 'anthropic/claude-opus-5-5', 'openai/gpt-6'] });
  });
  it('loses its limit with its model, since an unset role would limit Main', () => {
    const next = withRoleModel('deep', null)(start);
    expect(next.settings.modelRoles).toEqual({ default: 'openai/gpt-6' });
    expect(next.settings.contextLimits).toEqual({ fast: 40_000 });
  });
  it('falls back to Main when it gets its first model', () => {
    expect(withRoleModel('taste', 'openai/gpt-6-mini')(start).settings.modelRoles).toMatchObject({ taste: ['openai/gpt-6-mini', 'pi/default'] });
  });
  it('offers limits in steps of ten percent, never under 32,000 tokens, with the one it has', () => {
    expect(limitChoices(200_000, null)).toEqual([null, 90, 80, 70, 60, 50, 40, 30, 20]);
    expect(limitChoices(128_000, 39)).toEqual([null, 90, 80, 70, 60, 50, 40, 39, 30]);
    expect(roleOf(read(withRoleLimit('deep', null)(start)), 'deep').limit).toBeNull();
  });
  it('keeps its percentage with another model, and reads one saved in tokens as the nearest', () => {
    const set = withRoleLimit('deep', percentLimit(80, 1_000_000))(start), moved = withRoleModel('deep', 'claude-subscription/claude-haiku-5-5', 200_000)(set);
    expect(roleOf(read(moved), 'deep').limit).toEqual({ percent: 80, tokens: 160_000 });
    expect([400_000, 120_000, 1_000].map((tokens) => limitPercent({ percent: null, tokens }, 1_000_000))).toEqual([40, 12, 1]);
    expect(limitPercent({ percent: null, tokens: 100_000 }, null)).toBeNull();
  });
  it('goes back to the limit it had, and leaves the others somebody set since', () => {
    const set = withRoleLimit('deep', percentLimit(80, 200_000)), after = set(start), since = withRoleLimit('fast', percentLimit(50, 400_000))(after), undone = read(undoing(start, after)(since));
    expect(undone.limits).toEqual({ deep: { percent: null, tokens: 100_000 }, fast: { percent: 50, tokens: 200_000 } });
  });
  it('is asked for by a name of lower-case letters, digits and dashes', () => {
    expect(roleIdOf('  Bakery Writer! ')).toBe('bakery-writer');
  });
});

describe('what a role tries', () => {
  it('follows other roles, skips what is not allowed, and ends where two roles lean on each other', () => {
    const it_ = read(formOf(['openai/*'], { default: ['anthropic/claude-opus-5-5', 'openai/gpt-6'], deep: ['pi/fast', 'openai/gpt-6-nano'], fast: ['openai/gpt-6-mini:off', 'pi/deep'] }));
    expect(tries(it_)).toEqual(['openai/gpt-6']);
    expect(tries(it_, 'deep')).toEqual(['openai/gpt-6-mini', 'openai/gpt-6-nano']);
    expect(tries(it_, 'taste')).toEqual(['openai/gpt-6']);
  });
  it('takes the first allowed model that is connected while Main has none, as the server does', () => {
    expect(runsOn(read(formOf(['openai/gpt-6', 'google/*'])), (provider) => provider === 'google')).toBe('google/gemini-pro');
  });
  it('puts a person’s own choice first where the profile lets them choose and allows it', () => {
    const form = formOf(['openai/*'], { default: 'openai/gpt-6' }), choices = [{ projectId: null, role: 'default', model: 'openai/gpt-6-mini' }, { projectId: 'storefront', role: 'default', model: 'project' }];
    expect(triesFor(read(form), choices, 'riverbend', 'deep')).toEqual(['openai/gpt-6-mini', 'openai/gpt-6']);
    expect(triesFor(read(form), choices, 'storefront', 'default')).toEqual(['openai/gpt-6']);
    expect(triesFor(read({ ...form, ownModels: false }), choices, 'riverbend', 'default')).toEqual(['openai/gpt-6']);
    expect(triesFor(read(formOf(['openai/gpt-6'], { default: 'openai/gpt-6' })), choices, 'riverbend', 'default')).toEqual(['openai/gpt-6']);
  });
});

describe('undoing', () => {
  it('puts back what a change changed and keeps what somebody else changed since', () => {
    const before = formOf(['openai/*'], { default: 'openai/gpt-6', fast: 'openai/gpt-6-mini' });
    const after = withRoleModel('fast', 'openai/gpt-6-nano')(before);
    const since = all(withRoleModel('deep', 'openai/gpt-6'), withRoleNote('deep', 'For proofs.'))(after);
    const undone = undoing(before, after)(since);
    expect(undone.settings.modelRoles).toEqual({ default: 'openai/gpt-6', fast: 'openai/gpt-6-mini', deep: ['openai/gpt-6', 'pi/default'] });
    expect(undone.roleNotes).toEqual({ deep: 'For proofs.' });
  });
});

describe('connections', () => {
  const accounts = accountsIn(providerViews({ anthropic: [account('a', 'oauth', 'studio@crumbco.example'), account('b', 'api_key', 'API key', { disabled: true })], 'amazon-bedrock': [account('c', 'api_key', 'API key')] }));
  it('puts each account at the provider it is: a sign-in at the subscription, a key at the API', () => {
    expect(accounts.map(({ id, provider }) => [id, provider])).toEqual([['c', 'amazon-bedrock'], ['a', 'claude-subscription'], ['b', 'anthropic']]);
    expect([credentialName(catalog.provider('claude-subscription'), 'oauth'), credentialName(catalog.provider('openai'), 'api_key')]).toEqual(['Claude subscription', 'OpenAI API key']);
    expect(connectedBy(accounts)('anthropic')).toBe(false);
  });
  it('tells a refused account from one that is out for a while', () => {
    expect(accountState({ disabled: false, outUntil: null, outReason: 'Sign-in refused' })).toEqual({ kind: 'refused' });
    expect(accountState({ disabled: false, outUntil: '2026-01-01T00:00:00.000Z', outReason: 'Limit' }, Date.parse('2026-01-02')).kind).toBe('ok');
    expect(accountState({ disabled: false, outUntil: '2026-01-03T00:00:00.000Z', outReason: 'Limit' }, Date.parse('2026-01-02')).kind).toBe('paused');
  });
  it('says why an account is out only where that adds something', () => {
    const why = (outReason: string, outUntil: string | null = null) => outWhy({ id: 'a', provider: 'openai', company: 'openai', type: 'api_key', label: 'API key', email: null, disabled: false, hasUsage: false, outUntil, outReason }, Date.parse('2026-01-02'));
    expect([why('The key was refused.'), why('Sign-in refused'), why('The provider refused its sign-in')]).toEqual([null, null, null]);
    expect(why('The provider refused its sign-in (invalid_grant)')).toBe('The provider refused its sign-in (invalid_grant)');
    expect(why('Its weekly limit is used up.', '2026-01-03T00:00:00.000Z')).toBe('Its weekly limit is used up');
  });
  it('says in one line how many a provider has, what is wrong with them, and which roles use it', () => {
    const now = Date.parse('2026-01-02T12:00:00Z'), until = '2026-01-02T17:00:00Z', profile = read(formOf(['*'], { default: 'claude-subscription/claude-opus-5-5', fast: ['pi/default', 'claude-subscription/claude-haiku-5-5'], deep: 'openai/gpt-6' }));
    const says = (company: string, provider: string, ...own: ProviderAccount[]) => { const { kind, says: line } = providerState(profile, accountsIn(providerViews({ [company]: own })), provider, now); return [kind, ...line]; };
    const refused = { outReason: 'Sign-in refused' }, limit = { outUntil: until, outReason: 'Its 5-hour usage limit reached' }, time = new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(says('anthropic', 'claude-subscription', account('a', 'oauth', 'maya'), account('b', 'oauth', 'theo', refused), account('c', 'oauth', 'mina', refused))).toEqual(['wrong', '3 accounts', '2 need you to sign in again']);
    expect(says('anthropic', 'claude-subscription', account('a', 'oauth', 'maya', limit))).toEqual(['wrong', '1 account', `at its limit until ${time}`]);
    expect(says('anthropic', 'claude-subscription', account('a', 'oauth', 'maya'), account('b', 'oauth', 'theo', { ...limit, outReason: 'HTTP 529' }))).toEqual(['ok', '2 accounts', `1 out until ${time}`]);
    expect(says('openai', 'openai', account('k', 'api_key', 'API key', { disabled: true }))).toEqual(['none', 'key switched off']);
    expect(says('openai', 'openai')).toEqual(['none', 'not connected', 'people connect their own']);
    expect([rolesAt(profile, 'claude-subscription'), rolesAt(profile, 'openai'), rolesAt(profile, 'google')]).toEqual([['default', 'fast'], ['deep'], []]);
    expect([someModels(profile, 'claude-subscription'), someModels(profile, 'google')]).toEqual([['claude-opus-5-5', 'claude-haiku-5-5'], ['gemini-pro', 'gemini-flash']]);
  });
});

describe('what a change stops', () => {
  const [main, shop] = team().profiles.map((entry) => held(entry.name, entry, catalog));
  if (!main || !shop) throw new Error('The made-up team has two profiles');
  const signedIn = accountsIn(providerViews({ anthropic: [account('a', 'oauth', 'studio@crumbco.example')] })), on = connectedBy(signedIn);
  const release: RoleAutomation = { id: 'r', projectId: 'riverbend', name: 'Release notes draft', role: 'writer' }, report: RoleAutomation = { id: 'n', projectId: 'riverbend', name: 'Nightly report', role: 'default' };

  it('names each role, automation, service and choice that loses its model', () => {
    const start = held('Default', { ...profile('main', 'Default', ['claude-subscription/*', 'google/gemini-flash'], { default: ['claude-subscription/claude-opus-5-5', 'google/gemini-flash'], deep: 'claude-subscription/claude-opus-5-5' }, { settings: { decisions: 'claude-subscription/claude-opus-5-5' } }) }, catalog);
    const after = held('Default', allowing(PROVIDERS, 'claude-subscription', ['claude-haiku-5-5'])({ settings: start.settings, roleNotes: {}, ownModels: true }), catalog);
    expect(lostTo(start, after, { on, automations: [report], assistant: 'claude-subscription/claude-opus-5-5', mine: [{ projectId: null, role: 'deep', model: 'claude-subscription/claude-sonnet-5-5' }] })).toEqual([
      { who: 'Main', then: 'uses Gemini Flash · Gemini API', stops: false }, { who: 'Deep', then: 'stops, with nothing to fall back to', stops: true }, { who: 'Nightly report', then: 'can’t run', stops: true },
      { who: 'Decisions', then: 'the Fast model answers', stops: false }, { who: 'The GitSpace assistant', then: 'uses Main', stops: false }, { who: 'Your own choice', then: 'for Deep goes back to the project’s', stops: false },
    ]);
  });
  it('says who stops when a project moves to a profile without its connection or its role', () => {
    expect(stopsIn('Riverbend Bakery', { profile: main, on }, { profile: shop, on: () => false }, [release, report])).toEqual([
      'Nightly report will stop, and people in Riverbend Bakery need a connection of their own: the team’s OpenAI API isn’t connected in Ovens and shop.',
      'Release notes draft will fail: it starts with the role Writer, which Ovens and shop doesn’t have.',
    ]);
    expect(stopsIn('Riverbend Bakery', { profile: main, on }, { profile: main, on }, [release, report])).toEqual([]);
  });
  it('says what runs once an account is gone', () => {
    const both = accountsIn(providerViews({ anthropic: [account('a', 'oauth', 'studio@crumbco.example')], google: [account('g', 'api_key', 'API key')] })), [first] = both;
    if (!first) throw new Error('There is an account');
    expect(afterLosing(main, both, first, [release])).toEqual({ same: false, lost: [{ who: 'Main', then: 'only with a connection of one’s own', stops: true }, { who: 'Fast', then: 'uses Gemini Flash · Gemini API', stops: false }, { who: 'Writer', then: 'only with a connection of one’s own', stops: true }, { who: 'Release notes draft', then: 'can’t run', stops: true }] });
  });
  it('finds no fault with a provider the team never connected, until an automation needs it', () => {
    expect(connectionFault(shop, [], 'openai', [])).toBeNull();
    expect(connectionFault(shop, [], 'openai', [report])).toEqual({ badge: 'Not connected', stuck: 'Nightly report can’t run. People need a connection of their own.' });
    const refusedKey = accountsIn(providerViews({ openai: [account('o', 'api_key', 'API key', { outReason: 'Refused' })] }));
    expect(connectionFault(shop, refusedKey, 'openai', [])?.badge).toBe('Key refused');
  });
});
