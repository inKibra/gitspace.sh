import { describe, expect, it, vi } from 'vitest';
import { AI_OFFER_TTL_MS, createAiOffers, offeredChatModels, type AiListing } from '../src/ai-offer.js';
import { workersAiDictation } from '../src/dictation.js';
import { workersAiImage } from '../src/workers-ai-images.js';
import { createDocumentMarkdown } from '../src/document-markdown.js';

/** A row of Workers AI's catalog: Cloudflare's rows carry no `provider` property. */
function cloudflareRow(name: string, task: string): AiModelsSearchObject {
  return { id: name, source: 1, name, description: '', task: { id: task, name: task, description: '' }, tags: [], properties: [{ property_id: 'price', value: '0' }] };
}
/** A row a Cell catalog adds, marked with the provider that runs it. */
function cellRow(name: string, task: string): AiModelsSearchObject {
  return { ...cloudflareRow(name, task), properties: [{ property_id: 'provider', value: 'aws' }] };
}
/** Workers AI's catalog as GitSpace uses it, as the hosted binding lists it (`typesafe/jev` runs there unlisted). */
const HOSTED = [
  cloudflareRow('@cf/deepgram/nova-3', 'Automatic Speech Recognition'), cloudflareRow('@cf/openai/whisper-large-v3-turbo', 'Automatic Speech Recognition'),
  cloudflareRow('@cf/deepgram/aura-2-en', 'Text-to-Speech'),
  cloudflareRow('@cf/black-forest-labs/flux-2-klein-9b', 'Text-to-Image'), cloudflareRow('@cf/black-forest-labs/flux-2-klein-4b', 'Text-to-Image'),
  cloudflareRow('@cf/black-forest-labs/flux-2-dev', 'Text-to-Image'), cloudflareRow('@cf/black-forest-labs/flux-1-schnell', 'Text-to-Image'),
  cloudflareRow('@cf/cloudflare/clef-flash', 'Text Generation'), cloudflareRow('@cf/cloudflare/clef', 'Text Generation'),
  cloudflareRow('@cf/zai-org/glm-5.3', 'Text Generation'),
];
/** A Cell install whose catalog offers Aura-2 and Nova-3 on its own providers, and no Cloudflare provider. */
const VOICE_ONLY = [cellRow('@cf/deepgram/aura-2-en', 'Text-to-Speech'), cellRow('@cf/deepgram/nova-3', 'Automatic Speech Recognition')];

/** A binding that lists `rows` on every page, as Workers AI's binding does, and converts `documents`. */
function binding(rows: AiModelsSearchObject[], documents: string[] = []) {
  const models = vi.fn(async (_params?: AiModelsSearchParams) => rows);
  const supported = vi.fn(async () => documents.map(mimeType => ({ mimeType, extension: '' })));
  const run = vi.fn(async () => { throw new Error('The binding was called'); });
  const toMarkdown = vi.fn((files?: unknown) => files === undefined ? { supported } : Promise.reject(new Error('The binding was called')));
  return { listing: { models, toMarkdown: () => ({ supported }) } satisfies AiListing, ai: { models, run, toMarkdown } as unknown as Ai, models, supported, run, toMarkdown };
}

describe("the AI binding's offer", () => {
  it('asks once per binding, again after 24 hours, keeps the last answer when a read fails, and with none offers everything', async () => {
    let now = 0;
    const offers = createAiOffers(() => now);
    const { listing, models } = binding(VOICE_ONLY);
    // Concurrent uses share one read; the binding pages until a page adds no model.
    const [first, second] = await Promise.all([offers.services(listing), offers.services(listing)]);
    expect(first).toEqual({ dictation: ['nova-3'], speech: ['aura-2-en'], images: [], decisions: [] });
    expect(second).toEqual(first);
    expect(models.mock.calls).toEqual([[{ page: 1 }], [{ page: 2 }]]);
    now = AI_OFFER_TTL_MS - 1;
    await offers.services(listing);
    expect(models).toHaveBeenCalledTimes(2);

    // After 24 hours it asks again; a failure is not kept: the last answer stands, and the next use asks again.
    now = AI_OFFER_TTL_MS;
    models.mockRejectedValueOnce(new Error('5007: unavailable'));
    expect(await offers.services(listing)).toEqual(first);
    expect(await offers.services(listing)).toEqual(first);
    expect(models).toHaveBeenCalledTimes(5);
    now = AI_OFFER_TTL_MS + 1;
    await offers.services(listing);
    expect(models).toHaveBeenCalledTimes(5);

    // A binding that has never answered offers everything (null), and is asked on each use until it does.
    const silent = binding([]);
    silent.models.mockRejectedValue(new Error('AI: not provided'));
    expect(await offers.services(silent.listing)).toBeNull();
    expect(await offers.services(silent.listing)).toBeNull();
    expect(silent.models).toHaveBeenCalledTimes(2);
    await expect(offers.require(silent.listing, 'dictation', 'whisper')).resolves.toBeUndefined();
  });

  it("reads a Cell catalog's pages until one adds no model", async () => {
    const pages = [[cellRow('@cf/deepgram/nova-3', 'Automatic Speech Recognition')], [cellRow('@cf/black-forest-labs/flux-1-schnell', 'Text-to-Image')], []];
    const models = vi.fn(async (params?: AiModelsSearchParams) => pages[(params?.page ?? 1) - 1] ?? []);
    const offers = createAiOffers(() => 0);
    expect(await offers.services({ models, toMarkdown: () => ({ supported: async () => [] }) })).toEqual({ dictation: ['nova-3'], speech: [], images: ['flux-1-schnell'], decisions: [] });
    expect(models).toHaveBeenCalledTimes(3);
  });

  it('offers a hosted account everything GitSpace uses, Jev with Cloudflare\'s catalog', async () => {
    expect(await createAiOffers(() => 0).services(binding(HOSTED).listing)).toEqual({
      dictation: ['nova-3', 'whisper'], speech: ['aura-2-en'], images: ['flux-2-klein-9b', 'flux-2-klein-4b', 'flux-2-dev', 'flux-1-schnell'], decisions: ['clef-flash', 'clef', 'jev'],
    });
  });

  it("lists GitSpace's Workers AI chat models the binding offers; other rows, and every row before it answers, as they are", async () => {
    const rows = [{ provider: 'gitspace', id: 'workers-ai/@cf/zai-org/glm-5.3' }, { provider: 'gitspace', id: 'workers-ai/@cf/openai/gpt-oss-120b' }, { provider: 'gitspace', id: 'claude-opus-5-5' }, { provider: 'cloudflare-workers-ai', id: '@cf/openai/gpt-oss-120b' }];
    const offers = createAiOffers(() => 0);
    expect(offeredChatModels(rows, await offers.models(binding(HOSTED).listing))).toEqual([rows[0], rows[2], rows[3]]);
    expect(offeredChatModels(rows, await offers.models(binding(VOICE_ONLY).listing))).toEqual([rows[2], rows[3]]);
    expect(offeredChatModels(rows, null)).toEqual(rows);
  });

  it('refuses a model the binding does not offer, naming the feature, without calling it', async () => {
    const voiceOnly = binding(VOICE_ONLY);
    const wav = new Uint8Array(new ArrayBuffer(44));
    await expect(workersAiDictation(voiceOnly.ai).whisper(wav)).rejects.toThrow("This install's AI doesn't offer dictation after recording (@cf/openai/whisper-large-v3-turbo).");
    await expect(workersAiImage(voiceOnly.ai, 'flux-2-klein-9b', { prompt: 'A lighthouse' })).rejects.toThrow("This install's AI doesn't offer image generation with FLUX.2 [klein] 9B (@cf/black-forest-labs/flux-2-klein-9b).");
    expect(voiceOnly.run).not.toHaveBeenCalled();
    // Nova-3 is offered: the stream is asked of the binding.
    await expect(workersAiDictation(voiceOnly.ai).live()).rejects.toThrow('The binding was called');
  });

  it('refuses a document type the binding does not convert, without sending it', async () => {
    const { ai, toMarkdown } = binding(VOICE_ONLY, ['application/pdf']);
    const markdown = createDocumentMarkdown(null, ai);
    await expect(markdown('report.docx', new TextEncoder().encode('PK report'))).rejects.toThrow("This install's AI doesn't offer document conversion for report.docx (application/vnd.openxmlformats-officedocument.wordprocessingml.document).");
    expect(toMarkdown.mock.calls).toEqual([[]]);
    await expect(markdown('report.pdf', new TextEncoder().encode('%PDF-1.4 report'))).rejects.toThrow('The binding was called');
  });
});
