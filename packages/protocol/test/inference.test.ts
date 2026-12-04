import { describe, expect, it } from 'bun:test';
import {
  applyInferenceSettings,
  aiModelFormat,
  defaultServiceSelector,
  unofferedServiceReason,
  extractInferenceSettings,
  inferenceCredentialPaths,
  inferenceSettingsSchema,
  stripInferenceSettings,
  type AiService,
} from '../src/inference.js';

describe('inference profile configuration boundaries', () => {
  it('replaces all inherited inference fields while retaining shared Advanced settings', () => {
    const source = {
      modelRoles: { default: 'old/main', reviewer: 'old/reviewer' },
      providers: { models: { old: { baseUrl: 'https://old.example' } } },
      task: { maxConcurrency: 3 },
      terminal: { rows: 40 },
    };
    const settings = { modelRoles: { default: 'new/main' } };
    const composed = applyInferenceSettings(source, settings);
    expect(composed).toEqual({
      modelRoles: { default: 'new/main' },
      task: { maxConcurrency: 3 },
      terminal: { rows: 40 },
    });
    expect(source.modelRoles.reviewer).toBe('old/reviewer');
    (composed.modelRoles as Record<string, string>).default = 'changed';
    expect(settings.modelRoles.default).toBe('new/main');
  });

  it('keeps repository skill, agent and plugin discovery switches out of profile ownership', () => {
    // A repository that stops OMP loading Claude plugins and agents must not conflict with, or be stripped by, a profile.
    const repository = { disabledProviders: ['claude', 'claude-plugins'], enabledProviders: ['cursor'], modelRoles: { default: 'repo/model' } };
    expect(extractInferenceSettings(repository)).toEqual({ modelRoles: { default: 'repo/model' } });
    expect(applyInferenceSettings(repository, { modelRoles: { default: 'anthropic/claude' } })).toEqual({
      disabledProviders: ['claude', 'claude-plugins'], enabledProviders: ['cursor'], modelRoles: { default: 'anthropic/claude' },
    });
    expect(inferenceSettingsSchema.safeParse({ disabledProviders: ['claude'] }).success).toBe(false);
  });


  it('preserves custom role, agent and provider names during migration without mistaking names for credentials', () => {
    const source = {
      modelRoles: { auth: 'provider/model-a', token: 'provider/model-b' },
      providers: {
        models: { token: { baseUrl: 'https://provider.example/v1', models: [{ id: 'model-a', name: 'Custom' }] } },
        maxInFlightRequests: { token: 2 },
      },
    };
    const settings = extractInferenceSettings(source);
    expect(inferenceSettingsSchema.parse(settings)).toEqual(settings);
    expect(applyInferenceSettings(stripInferenceSettings(source), settings)).toEqual(source);
    expect(inferenceSettingsSchema.safeParse({ 'modelRoles.auth': 'provider/model-a' }).success).toBe(true);
  });

  it('applies explicit field edits after stored parent objects regardless of insertion order', () => {
    const settings = {
      'providers.models.custom.baseUrl': 'https://new.example/v1',
      providers: { models: { custom: { baseUrl: 'https://old.example/v1', models: [{ id: 'custom' }] } } },
    };
    expect(applyInferenceSettings({}, settings)).toEqual({
      providers: { models: { custom: { baseUrl: 'https://new.example/v1', models: [{ id: 'custom' }] } } },
    });
  });

  it('rejects provider secrets and authentication headers without including their values in diagnostics', () => {
    const settings = {
      providers: { models: { custom: { apiKey: 'private-key', headers: { 'X-Goog-Api-Key': 'private-header' } } } },
    };
    const result = inferenceSettingsSchema.safeParse(settings);
    expect(result.success).toBe(false);
    expect(inferenceCredentialPaths(settings)).toEqual([
      'providers.models.custom.apiKey',
      'providers.models.custom.headers.X-Goog-Api-Key',
    ]);
    if (!result.success) {
      expect(JSON.stringify(result.error.issues)).not.toContain('private-key');
      expect(JSON.stringify(result.error.issues)).not.toContain('private-header');
    }
  });

  it('rejects credentials hidden in endpoint URLs for both subtree and dotted edits', () => {
    expect(inferenceSettingsSchema.safeParse({
      providers: { models: { custom: { baseUrl: 'https://user:secret@provider.example/v1' } } },
    }).success).toBe(false);
    expect(inferenceSettingsSchema.safeParse({
      'providers.models.custom.baseUrl': 'https://provider.example/v1?key=private-key',
    }).success).toBe(false);
  });

  it('rejects shared-setting and prototype paths rather than letting profiles overwrite unrelated configuration', () => {
    expect(() => applyInferenceSettings({}, { 'task.maxConcurrency': 99 })).toThrow();
    expect(() => applyInferenceSettings({}, { 'providers.__proto__.polluted': true })).toThrow();
    expect(inferenceSettingsSchema.safeParse({ 'providers.constructor.prototype.polluted': true }).success).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('stores each service as one selector its service can run', () => {
    const accepts = (settings: Record<string, string>) => inferenceSettingsSchema.safeParse(settings).success;
    for (const search of ['off', 'cloudflare/ceramic', 'cloudflare/linkup', 'cloudflare/exa', 'anthropic/claude-haiku-4-5', 'openai/gpt-5-mini', 'google/gemini-2.5-flash']) expect(accepts({ search })).toBe(true);
    for (const search of ['cloudflare/bing', 'cloudflare/', 'xai/grok-4', 'claude-haiku-4-5', '/model']) expect(accepts({ search })).toBe(false);
    expect(accepts({ 'search.provider': 'cloudflare/ceramic' })).toBe(false);
    for (const dictation of ['off', 'cloudflare/@cf/deepgram/nova-3', 'cloudflare/@cf/openai/whisper-large-v3-turbo', 'cloudflare/transcribe/streaming', 'openai/gpt-4o-transcribe']) expect(accepts({ dictation })).toBe(true);
    for (const dictation of ['cloudflare/', 'anthropic/claude-haiku-4-5', 'whisper']) expect(accepts({ dictation })).toBe(false);
    for (const images of ['off', 'cloudflare/@cf/black-forest-labs/flux-2-klein-9b', 'cloudflare/amazon.nova-canvas-v1:0', 'openrouter/google/gemini-2.5-flash-image', 'openai/gpt-image-1']) expect(accepts({ images })).toBe(true);
    for (const images of ['cloudflare/', 'flux-2-klein-9b', '/gpt-image-1', '']) expect(accepts({ images })).toBe(false);
    // A model's voices are its speakers when GitSpace knows them, else the model's own default voice.
    for (const speech of ['off', 'cloudflare/@cf/deepgram/aura-2-en:athena', 'cloudflare/@cf/deepgram/aura-2-es:sirio', 'cloudflare/@cf/deepgram/aura-1:stella', 'cloudflare/polly/generative:default', 'openai/gpt-4o-mini-tts:coral']) expect(accepts({ speech })).toBe(true);
    for (const speech of ['cloudflare/@cf/deepgram/aura-2-en', 'cloudflare/@cf/deepgram/aura-2-en:stella', 'cloudflare/polly/generative:joanna', 'openai/gpt-4o-mini-tts:athena', 'anthropic/claude:athena', 'athena', '']) expect(accepts({ speech })).toBe(false);
    for (const decisions of ['off', 'cloudflare/@cf/cloudflare/clef-flash', 'cloudflare/typesafe/jev', 'typesafe/jev-latest', 'openai/gpt-6-luna', 'openrouter/typesafe/jev-1.14']) expect(accepts({ decisions })).toBe(true);
    for (const decisions of ['cloudflare/', 'clef-flash', '/gpt-6-luna', '']) expect(accepts({ decisions })).toBe(false);
  });
});

describe("the install's AI offer", () => {
  const offer = (...models: string[]) => ({ models: models.map(model => ({ model, label: model })), refused: [] });
  const voiceOnly = { dictation: offer('@cf/deepgram/nova-3'), speech: offer('@cf/deepgram/aura-2-en'), images: offer(), decisions: offer() };
  it('refuses a binding model it does not offer, naming the model and the feature, or with the reason it gives; others are not its to refuse', () => {
    expect(unofferedServiceReason('dictation', 'cloudflare/@cf/openai/whisper-large-v3-turbo', voiceOnly)).toBe("This install's AI doesn't offer @cf/openai/whisper-large-v3-turbo for dictation.");
    expect(unofferedServiceReason('dictation', 'cloudflare/@cf/deepgram/nova-3', voiceOnly)).toBeNull();
    expect(unofferedServiceReason('speech', 'cloudflare/@cf/deepgram/aura-2-en:zeus', voiceOnly)).toBeNull();
    expect(unofferedServiceReason('images', 'cloudflare/@cf/black-forest-labs/flux-1-schnell', voiceOnly)).toBe("This install's AI doesn't offer @cf/black-forest-labs/flux-1-schnell for image generation.");
    const flux = { ...voiceOnly, dictation: { ...voiceOnly.dictation, refused: [{ model: '@cf/deepgram/flux', reason: "GitSpace can't use @cf/deepgram/flux for dictation: it streams turn events." }] } };
    expect(unofferedServiceReason('dictation', 'cloudflare/@cf/deepgram/flux', flux)).toBe("GitSpace can't use @cf/deepgram/flux for dictation: it streams turn events.");
    const others: [AiService, string][] = [['dictation', 'openai/whisper-1'], ['speech', 'openai/gpt-4o-mini-tts:nova'], ['images', 'openai/gpt-image-2'], ['decisions', 'off']];
    for (const [service, selector] of others) expect(unofferedServiceReason(service, selector, voiceOnly)).toBeNull();
    // Not known yet: everything is offered.
    expect(unofferedServiceReason('dictation', 'cloudflare/@cf/openai/whisper-large-v3-turbo', null)).toBeNull();
  });
  it('takes the default when offered, else the first model offered, else off', () => {
    expect(defaultServiceSelector('dictation', voiceOnly)).toBe('cloudflare/@cf/deepgram/nova-3');
    expect(defaultServiceSelector('dictation', { ...voiceOnly, dictation: offer('transcribe/streaming', '@cf/openai/whisper') })).toBe('cloudflare/transcribe/streaming');
    expect(defaultServiceSelector('speech', voiceOnly)).toBe('cloudflare/@cf/deepgram/aura-2-en:athena');
    expect(defaultServiceSelector('speech', { ...voiceOnly, speech: offer('@cf/deepgram/aura-2-es') })).toBe('cloudflare/@cf/deepgram/aura-2-es:sirio');
    expect(defaultServiceSelector('speech', { ...voiceOnly, speech: offer('polly/generative') })).toBe('cloudflare/polly/generative:default');
    expect(defaultServiceSelector('images', voiceOnly)).toBe('off');
    expect(defaultServiceSelector('images', { ...voiceOnly, images: offer('amazon.nova-canvas-v1:0', '@cf/black-forest-labs/flux-1-schnell') })).toBe('cloudflare/amazon.nova-canvas-v1:0');
    expect(defaultServiceSelector('decisions', voiceOnly)).toBe('off');
    expect(defaultServiceSelector('decisions', null)).toBe('cloudflare/@cf/cloudflare/clef-flash');
  });
  it('calls a model in its task format unless its family differs', () => {
    expect(aiModelFormat('@cf/black-forest-labs/flux-2-klein-9b')).toEqual({ multipartImages: 4 });
    expect(aiModelFormat('@cf/black-forest-labs/flux-2-pro')).toEqual({ multipartImages: 4 });
    expect(aiModelFormat('@cf/black-forest-labs/flux-1-schnell')).toEqual({});
    expect(aiModelFormat('@cf/openai/whisper')).toEqual({ audio: 'bytes' });
    expect(aiModelFormat('amazon.nova-canvas-v1:0')).toEqual({});
  });
});
