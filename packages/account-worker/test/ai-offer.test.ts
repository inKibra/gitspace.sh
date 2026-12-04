import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { AI_OFFER_TTL_MS, createAiOffers, offeredChatModels, type AiListing } from '../src/ai-offer.js';
import { workersAiDictation, workersAiRecording } from '../src/dictation.js';
import { speechSynthesis } from '../src/speech.js';
import { workersAiImage } from '../src/workers-ai-images.js';
import { createDocumentMarkdown } from '../src/document-markdown.js';
import { WORKERS_AI_CATALOG, cellRow } from './fixtures/workers-ai-catalog.js';

/** A Cell install whose catalog offers Aura-2 and Nova-3 on its own providers, and no Cloudflare provider. */
const VOICE_ONLY = [cellRow('@cf/deepgram/aura-2-en', 'Text-to-Speech', 'deepgram'), cellRow('@cf/deepgram/nova-3', 'Automatic Speech Recognition', 'deepgram')];
/** A Cell install on AWS alone: Transcribe, Polly, a Bedrock image model and a Bedrock decision model, under ids of
 * its own; no Cloudflare provider. */
const CELL_AWS = [
  cellRow('transcribe/streaming', 'Automatic Speech Recognition', 'aws'), cellRow('polly/generative', 'Text-to-Speech', 'aws'),
  cellRow('amazon.nova-canvas-v1:0', 'Text-to-Image', 'aws'), cellRow('example/classifier', 'Text Classification', 'aws'),
  cellRow('example/chat-small', 'Text Generation', 'aws'),
];
/** A PNG's signature and header. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3, 8, 6, 0, 0, 0]).toString('base64');

/** A binding that lists `rows` on every page, as Workers AI's binding does, converts `documents`, and answers a run
 * with `answer`. */
function binding(rows: readonly AiModelsSearchObject[], documents: string[] = [], answer: (model: string, inputs: Record<string, unknown>) => unknown = () => { throw new Error('The binding was called'); }) {
  const models = vi.fn(async (_params?: AiModelsSearchParams) => [...rows]);
  const supported = vi.fn(async () => documents.map(mimeType => ({ mimeType, extension: '' })));
  const run = vi.fn(async (model: string, inputs: Record<string, unknown>, _options?: AiOptions) => answer(model, inputs));
  const toMarkdown = vi.fn((files?: unknown) => files === undefined ? { supported } : Promise.reject(new Error('The binding was called')));
  return { listing: { models, toMarkdown: () => ({ supported }) } satisfies AiListing, ai: { models, run, toMarkdown } as unknown as Ai, models, supported, run, toMarkdown };
}
/** The model ids `offer` gives a service. */
const ids = (offer: { models: { model: string }[] }) => offer.models.map(entry => entry.model);

describe("the AI binding's offer", () => {
  it('asks once per binding, again after 24 hours, keeps the last answer when a read fails, and with none offers everything', async () => {
    let now = 0;
    const offers = createAiOffers(() => now);
    const { listing, models } = binding(VOICE_ONLY);
    // Concurrent uses share one read; the binding pages until a page adds no model.
    const [first, second] = await Promise.all([offers.services(listing), offers.services(listing)]);
    expect(first).toEqual({
      dictation: { models: [{ model: '@cf/deepgram/nova-3', label: 'deepgram/nova-3', live: true }], refused: [] },
      speech: { models: [{ model: '@cf/deepgram/aura-2-en', label: 'deepgram/aura-2-en' }], refused: [] },
      images: { models: [], refused: [] }, decisions: { models: [], refused: [] },
    });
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
    await expect(offers.require(silent.listing, 'dictation', '@cf/openai/whisper-large-v3-turbo')).resolves.toBeNull();
  });

  it("reads a Cell catalog's pages until one adds no model", async () => {
    const pages = [[cellRow('@cf/deepgram/nova-3', 'Automatic Speech Recognition', 'aws')], [cellRow('@cf/black-forest-labs/flux-1-schnell', 'Text-to-Image', 'aws')], []];
    const models = vi.fn(async (params?: AiModelsSearchParams) => pages[(params?.page ?? 1) - 1] ?? []);
    const offered = await createAiOffers(() => 0).services({ models, toMarkdown: () => ({ supported: async () => [] }) });
    expect(offered && { dictation: ids(offered.dictation), images: ids(offered.images) }).toEqual({ dictation: ['@cf/deepgram/nova-3'], images: ['@cf/black-forest-labs/flux-1-schnell'] });
    expect(models).toHaveBeenCalledTimes(3);
  });

  it("offers a hosted account every model of each task in Workers AI's catalog that GitSpace can call, Jev with it", async () => {
    const offered = await createAiOffers(() => 0).services(binding(WORKERS_AI_CATALOG).listing);
    expect(offered?.dictation).toEqual({
      models: [
        { model: '@cf/openai/whisper', label: 'openai/whisper', live: false },
        { model: '@cf/deepgram/nova-3', label: 'deepgram/nova-3', live: true },
        { model: '@cf/openai/whisper-large-v3-turbo', label: 'openai/whisper-large-v3-turbo', live: false },
      ],
      refused: [{ model: '@cf/deepgram/flux', reason: "GitSpace can't use @cf/deepgram/flux for dictation: it streams Deepgram Flux's turn events, which dictation doesn't read, and takes no recording." }],
    });
    expect(offered && ids(offered.speech)).toEqual(['@cf/deepgram/aura-2-es', '@cf/deepgram/aura-1', '@cf/deepgram/aura-2-en']);
    expect(offered && ids(offered.images)).toEqual(['@cf/black-forest-labs/flux-2-klein-9b', '@cf/black-forest-labs/flux-1-schnell', '@cf/leonardo/phoenix-1.0', '@cf/black-forest-labs/flux-2-klein-4b', '@cf/black-forest-labs/flux-2-dev', '@cf/leonardo/lucid-origin']);
    // Clef is listed as Text Generation; Cloudflare's Text Classification rows are no decision models; Jev runs unlisted.
    expect(offered && ids(offered.decisions)).toEqual(['@cf/cloudflare/clef', '@cf/cloudflare/clef-omni', '@cf/cloudflare/clef-flash', 'typesafe/jev', 'typesafe/jev-1.14.0']);
  });

  it("offers a Cell catalog's own rows by their task and calls each in its task's format", async () => {
    const sent: unknown[] = [];
    const stream = new WebSocketPair();
    const cell = binding(CELL_AWS, [], (model, inputs) => {
      sent.push([model, inputs]);
      if (model === 'transcribe/streaming') return new Response(null, { status: 101, webSocket: stream[0] });
      if (model === 'polly/generative') return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]));
      if (model === 'amazon.nova-canvas-v1:0') return { image: PNG };
      throw new Error(`${model} was not expected`);
    });
    const offered = await createAiOffers(() => 0).services(cell.listing);
    expect(offered && { dictation: offered.dictation.models, speech: ids(offered.speech), images: ids(offered.images), decisions: ids(offered.decisions) }).toEqual({
      dictation: [{ model: 'transcribe/streaming', label: 'transcribe/streaming', live: true }], speech: ['polly/generative'], images: ['amazon.nova-canvas-v1:0'], decisions: ['example/classifier'],
    });

    // Speech recognition streams 16 kHz linear16 audio in Nova-3's protocol.
    expect(await workersAiDictation(cell.ai).live('transcribe/streaming')).toBe(stream[0]);
    expect(cell.run).toHaveBeenLastCalledWith('transcribe/streaming', { encoding: 'linear16', sample_rate: '16000', interim_results: 'true', punctuate: 'true', smart_format: 'true' }, { websocket: true });
    // Speech in Aura's input, with no speaker for a model whose voices GitSpace does not know.
    const spoken = await speechSynthesis(cell.ai, env.CREDENTIALS.getByName(env.ACCOUNT_ID), 'default')({ provider: 'cloudflare', model: 'polly/generative', voice: 'default' }, 'The order is written.');
    expect([...spoken]).toEqual([0xff, 0xfb, 0x90, 0x00]);
    expect(cell.run).toHaveBeenLastCalledWith('polly/generative', { text: 'The order is written.', encoding: 'mp3' }, { returnRawResponse: true });
    // An image as JSON `{ prompt }`, its base64 answer read as PNG; it takes no input images.
    expect(await workersAiImage(cell.ai, 'amazon.nova-canvas-v1:0', { prompt: 'A lighthouse' })).toEqual({ type: 'image', mimeType: 'image/png', data: PNG });
    expect(sent.at(-1)).toEqual(['amazon.nova-canvas-v1:0', { prompt: 'A lighthouse' }]);
    await expect(workersAiImage(cell.ai, 'amazon.nova-canvas-v1:0', { prompt: 'A lighthouse', images: [{ type: 'image', mimeType: 'image/png', data: PNG }] })).rejects.toThrow('amazon.nova-canvas-v1:0 takes no input images');
    expect(cell.run).toHaveBeenCalledTimes(3);
  });

  it('transcribes a recording in the form its model takes', async () => {
    const recordings = binding([...WORKERS_AI_CATALOG, cellRow('deepgram/nova-3-medical', 'Automatic Speech Recognition', 'deepgram')], [], (model, inputs) => {
      if (model === 'deepgram/nova-3-medical') return { results: { channels: [{ alternatives: [{ transcript: 'Take two daily.' }] }] } };
      return { text: `${model}: ${typeof inputs.audio === 'string' ? 'base64' : Array.isArray(inputs.audio) ? 'bytes' : 'body'}` };
    });
    const wav = new Uint8Array([82, 73, 70, 70]);
    const dictation = workersAiDictation(recordings.ai);
    expect(await dictation.transcribe('@cf/openai/whisper-large-v3-turbo', wav, 'audio/wav')).toBe('@cf/openai/whisper-large-v3-turbo: base64');
    expect(recordings.run).toHaveBeenLastCalledWith('@cf/openai/whisper-large-v3-turbo', { audio: 'UklGRg==' });
    expect(await dictation.transcribe('@cf/openai/whisper', wav, 'audio/wav')).toBe('@cf/openai/whisper: bytes');
    expect(recordings.run).toHaveBeenLastCalledWith('@cf/openai/whisper', { audio: [82, 73, 70, 70] });
    // The task's form: a body and its type; Nova-3's answer is read from its results.
    expect(await dictation.transcribe('deepgram/nova-3-medical', wav, 'audio/mpeg')).toBe('Take two daily.');
    expect(recordings.run).toHaveBeenLastCalledWith('deepgram/nova-3-medical', { audio: { body: expect.any(ReadableStream), contentType: 'audio/mpeg' } });
    // An attachment goes to Whisper when the binding lists it, else to the first model that takes a recording.
    expect(await workersAiRecording(recordings.ai, wav, 'audio/mpeg')).toBe('@cf/openai/whisper-large-v3-turbo: base64');
    // A Cell catalog's rows all stream; with no Whisper an attachment goes to its first.
    const cellOnly = binding([cellRow('deepgram/nova-3-medical', 'Automatic Speech Recognition', 'deepgram'), cellRow('transcribe/streaming', 'Automatic Speech Recognition', 'aws')], [], () => ({ text: 'from the Cell catalog' }));
    expect(await workersAiRecording(cellOnly.ai, wav, 'audio/mpeg')).toBe('from the Cell catalog');
    expect(cellOnly.run).toHaveBeenLastCalledWith('deepgram/nova-3-medical', { audio: { body: expect.any(ReadableStream), contentType: 'audio/mpeg' } });
  });

  it("lists GitSpace's Workers AI chat models the binding offers; other rows, and every row before it answers, as they are", async () => {
    const rows = [{ provider: 'gitspace', id: 'workers-ai/@cf/zai-org/glm-5.3' }, { provider: 'gitspace', id: 'workers-ai/@cf/meta/llama-2-7b-chat-int8' }, { provider: 'gitspace', id: 'claude-opus-5-5' }, { provider: 'cloudflare-workers-ai', id: '@cf/meta/llama-2-7b-chat-int8' }];
    const offers = createAiOffers(() => 0);
    expect(offeredChatModels(rows, await offers.models(binding(WORKERS_AI_CATALOG).listing))).toEqual([rows[0], rows[2], rows[3]]);
    expect(offeredChatModels(rows, await offers.models(binding(VOICE_ONLY).listing))).toEqual([rows[2], rows[3]]);
    expect(offeredChatModels(rows, null)).toEqual(rows);
  });

  it('refuses a model the binding does not offer, or one it lists that GitSpace cannot call, with why, without calling it', async () => {
    const voiceOnly = binding(VOICE_ONLY);
    const wav = new Uint8Array(new ArrayBuffer(44));
    await expect(workersAiDictation(voiceOnly.ai).transcribe('@cf/openai/whisper-large-v3-turbo', wav, 'audio/wav')).rejects.toThrow("This install's AI doesn't offer @cf/openai/whisper-large-v3-turbo for dictation.");
    await expect(workersAiImage(voiceOnly.ai, '@cf/black-forest-labs/flux-2-klein-9b', { prompt: 'A lighthouse' })).rejects.toThrow("This install's AI doesn't offer @cf/black-forest-labs/flux-2-klein-9b for image generation.");
    expect(voiceOnly.run).not.toHaveBeenCalled();
    // Nova-3 is offered: the stream is asked of the binding.
    await expect(workersAiDictation(voiceOnly.ai).live('@cf/deepgram/nova-3')).rejects.toThrow('The binding was called');
    // Deepgram Flux is listed, but streams turn events dictation doesn't read.
    const hosted = binding(WORKERS_AI_CATALOG);
    await expect(workersAiDictation(hosted.ai).live('@cf/deepgram/flux')).rejects.toThrow("GitSpace can't use @cf/deepgram/flux for dictation: it streams Deepgram Flux's turn events, which dictation doesn't read, and takes no recording.");
    expect(hosted.run).not.toHaveBeenCalled();
  });

  it('refuses a document type the binding does not convert, without sending it', async () => {
    const { ai, toMarkdown } = binding(VOICE_ONLY, ['application/pdf']);
    const markdown = createDocumentMarkdown(null, ai);
    await expect(markdown('report.docx', new TextEncoder().encode('PK report'))).rejects.toThrow("This install's AI doesn't offer document conversion for report.docx (application/vnd.openxmlformats-officedocument.wordprocessingml.document).");
    expect(toMarkdown.mock.calls).toEqual([[]]);
    await expect(markdown('report.pdf', new TextEncoder().encode('%PDF-1.4 report'))).rejects.toThrow('The binding was called');
  });
});
