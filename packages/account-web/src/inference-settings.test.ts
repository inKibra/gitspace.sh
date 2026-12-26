import { expect, it } from 'vitest';
import type { AiServices } from '@gitspace/protocol/inference';
import { aiServiceOptions, serviceModelName } from './inference-settings.js';

const none = { models: [], refused: [] };

it('offers a service what the install’s AI does, by name, then what it can’t use, with why', () => {
  const ai: AiServices = {
    dictation: { models: [{ model: '@cf/openai/whisper', label: 'openai/whisper', live: false }, { model: '@cf/deepgram/nova-3', label: 'deepgram/nova-3', live: true }], refused: [{ model: '@cf/deepgram/flux', reason: 'it takes no recording' }] },
    speech: none, images: { models: [{ model: '@cf/leonardo/phoenix-1.0', label: 'leonardo/phoenix-1.0' }], refused: [] }, decisions: none,
  };
  expect(aiServiceOptions('dictation', ai)).toEqual([
    { value: 'cloudflare/@cf/openai/whisper', label: 'Whisper, after you stop · Cloudflare' },
    { value: 'cloudflare/@cf/deepgram/nova-3', label: 'Nova 3, as you speak · Cloudflare' },
    { value: 'cloudflare/@cf/deepgram/flux', label: 'Flux', unavailable: 'not available: it takes no recording', disabled: true },
  ]);
  expect(aiServiceOptions('images', ai)).toEqual([{ value: 'cloudflare/@cf/leonardo/phoenix-1.0', label: 'Phoenix 1.0 · Cloudflare' }]);
  expect(aiServiceOptions('decisions', ai)).toEqual([]);
});

it('offers the service’s default until the install’s AI has answered', () => {
  expect(aiServiceOptions('dictation', null)).toEqual([{ value: 'cloudflare/@cf/deepgram/nova-3', label: 'Nova 3 · Cloudflare' }]);
});

it('names a service’s model for people, by the server’s name for it or from its id', () => {
  expect(['@cf/deepgram/aura-2-en', '@cf/deepgram/aura-2-es', '@cf/black-forest-labs/flux-2-klein-9b', '@cf/black-forest-labs/flux-1-schnell', '@cf/deepgram/flux', '@cf/openai/whisper-large-v3-turbo', '@cf/cloudflare/clef-flash', 'transcribe/streaming', 'amazon.nova-canvas-v1:0'].map((model) => serviceModelName(model)))
    .toEqual(['Aura 2 English', 'Aura 2 Spanish', 'FLUX.2 klein 9B', 'FLUX.1 schnell', 'Flux', 'Whisper Large v3 Turbo', 'Clef Flash', 'Transcribe Streaming', 'Nova Canvas v1']);
  expect(serviceModelName('@cf/openai/whisper', 'Whisper by OpenAI')).toBe('Whisper by OpenAI');
});
