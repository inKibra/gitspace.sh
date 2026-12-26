import { expect, it } from 'vitest';
import { inferenceSettingsSchema } from '@gitspace/protocol/inference';
import type { ProfileForm } from '@gitspace/protocol/inference-profiles';
import { serverConfig, serverForm, serverOf, withServer } from './inference-server.js';

const empty: ProfileForm = { settings: { enabledModels: [] }, roleNotes: {}, ownModels: true };
const form = { name: 'Bakery models', url: 'https://models.crumbco.example/v1', api: 'openai-completions', models: 'bakery-large, 128\nbakery-small', more: '' };
const made = (fields: typeof form, was: Record<string, unknown> | null = null) => {
  const made_ = serverConfig(fields, was, false);
  if ('errors' in made_) throw new Error(JSON.stringify(made_.errors));
  return made_.config;
};

it('describes every model in full, as the server needs a model nobody else has', () => {
  const config = made(form);
  expect(config).toEqual({
    name: 'Bakery models', baseUrl: 'https://models.crumbco.example/v1', api: 'openai-completions',
    models: ['bakery-large', 'bakery-small'].map((id) => ({ id, name: id, contextWindow: 128_000, maxTokens: 32_000, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
  });
  const saved = withServer('bakery-models', config)(empty);
  expect(inferenceSettingsSchema.safeParse(saved.settings).success).toBe(true);
  expect(serverForm(serverOf(saved, 'bakery-models'))).toEqual({ ...form, models: 'bakery-large, 128\nbakery-small, 128' });
});

it('puts the JSON’s options where they belong, shows them again, and keeps what only some models have', () => {
  const config = made({ ...form, more: '{ "reasoning": true, "cost": { "input": 2 }, "headers": { "x-team": "crumbco" } }' });
  expect(config).toMatchObject({ headers: { 'x-team': 'crumbco' }, models: [{ reasoning: true, cost: { input: 2, output: 0 } }, { reasoning: true }] });
  const shown = serverForm(config);
  expect(JSON.parse(shown.more)).toEqual({ headers: { 'x-team': 'crumbco' }, reasoning: true, cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 } });
  // Taking an option out takes it away.
  expect(made({ ...shown, more: '' }, config)).toEqual(made(form));
  const mixed = { ...config, models: [{ ...made(form), id: 'bakery-large', contextWindow: 128_000, reasoning: true }, { id: 'bakery-small', contextWindow: 128_000, reasoning: false }] };
  expect(made({ ...serverForm(mixed), url: 'https://other.crumbco.example' }, mixed)).toMatchObject({ models: [{ id: 'bakery-large', reasoning: true }, { id: 'bakery-small', reasoning: false }] });
});

it('refuses an address, models or JSON it can’t use, and a key among the options', () => {
  const errors = (fields: Partial<typeof form>, known = false) => { const answer = serverConfig({ ...form, ...fields }, null, known); return 'errors' in answer ? Object.keys(answer.errors) : []; };
  expect(errors({ url: 'models.crumbco.example' })).toEqual(['url']);
  expect(errors({ models: '' })).toEqual(['models']);
  expect(errors({ models: 'bakery-large, lots' })).toEqual(['models']);
  expect(errors({ more: '{' })).toEqual(['more']);
  expect(errors({ more: '{ "apiKey": "abc" }' })).toEqual(['more']);
  // A known provider needs no models, and keeps being called its own way.
  expect(errors({ models: '', api: '' }, true)).toEqual([]);
});
