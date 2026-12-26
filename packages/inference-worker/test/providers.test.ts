// The built inference worker in workerd (Miniflare), as the tenant loads it: every provider's request with stored images,
// checked byte for byte where it leaves the worker. A fake reader serves the workspace's images; each provider's
// upstream is Miniflare's outbound handler, which records the request and refuses it.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Miniflare, type Request } from 'miniflare';
import type { Api, Model } from '@earendil-works/pi-ai';
import { profileProviders, XxHash64, type AttemptEvent, type InferenceAttempt } from '@gitspace/runtime-core/inference';
import { imageReference } from '@gitspace/protocol-runtime/image-reference';
import { buildInferenceWorker } from '../src/build';

const workspaceId = 'ws-test';
/** Deterministic image bytes a reference names. */
function imageBytes(size: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, index) => (index * 7 + size) % 256);
}
const images = [5000, 3].map(size => ({ size, reference: imageReference({ workspaceId, size, width: 4, height: 4, sha256: size.toString(16).padStart(64, '0') }) }));
const base64 = (size: number) => Buffer.from(imageBytes(size)).toString('base64');

type Sent = { url: string; headers: Record<string, string>; body: Uint8Array };
const sent: Sent[] = [];
let mf: Miniflare;

beforeAll(async () => {
  const { source, wasm } = await buildInferenceWorker();
  mf = new Miniflare({
    workers: [
      {
        name: 'host', modules: true, compatibilityDate: '2026-02-01', compatibilityFlags: ['nodejs_compat'],
        serviceBindings: { INFERENCE: { name: 'inference', entrypoint: 'Inference' } },
        script: `export default { async fetch(request, env) { const stream = await env.INFERENCE.run(await request.json()); return new Response(stream); } };`,
      },
      {
        name: 'inference', modules: [{ type: 'ESModule', path: 'inference.js', contents: source }, { type: 'CompiledWasm', path: 'xxhash.wasm', contents: wasm }],
        compatibilityDate: '2026-02-01', compatibilityFlags: ['nodejs_compat'],
        serviceBindings: { READER: { name: 'reader', entrypoint: 'Reader' }, GATEWAY: { name: 'gateway', entrypoint: 'Gateway' } },
        outboundService: async (request: Request) => {
          sent.push({ url: request.url, headers: Object.fromEntries(request.headers), body: new Uint8Array(await request.arrayBuffer()) });
          return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'test upstream' }, message: 'test upstream' }), { status: 400, headers: { 'content-type': 'application/json', 'x-amzn-errortype': 'ValidationException' } });
        },
      },
      {
        name: 'reader', modules: true, compatibilityDate: '2026-02-01',
        // An image whose hash is all "e" fails its first two reads as R2 does; one of all "d" always fails. `/reads`
        // answers how often each reference was read.
        script: `import { WorkerEntrypoint } from 'cloudflare:workers';
          const reads = new Map();
          export class Reader extends WorkerEntrypoint {
            async read(reference) {
              reads.set(reference, (reads.get(reference) ?? 0) + 1);
              const [, , workspace, size] = reference.split(':');
              if (workspace !== ${JSON.stringify(workspaceId)}) throw new Error('Image ' + reference + " is not this workspace's");
              if (reference.includes('${'d'.repeat(64)}') || (reference.includes('${'e'.repeat(64)}') && reads.get(reference) <= 2)) throw new Error('get: We encountered an internal error. Please try again. (10001)');
              return new Response(Uint8Array.from({ length: Number(size) }, (_, index) => (index * 7 + Number(size)) % 256)).body;
            }
          }
          export default { fetch: () => Response.json(Object.fromEntries(reads)) };`,
      },
      {
        name: 'gateway', modules: true, compatibilityDate: '2026-02-01',
        // The workspace's gateway fetch: records each request it is handed and refuses it; its own fetch answers them.
        script: `import { WorkerEntrypoint } from 'cloudflare:workers';
          const handed = [];
          export class Gateway extends WorkerEntrypoint {
            async fetch(request) {
              handed.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
              return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'test gateway' } }, { status: 400 });
            }
          }
          export default { fetch: () => Response.json(handed.splice(0)) };`,
      },
    ],
  });
});
afterAll(async () => { await mf?.dispose(); });

function model(provider: string, id: string): Model<Api> {
  const found = profileProviders({}).find(candidate => candidate.id === provider)?.getModels().find(candidate => candidate.id === id);
  if (!found) throw new Error(`No ${provider}/${id} in the catalog`);
  return found;
}
async function events(target: Model<Api>, credential: InferenceAttempt['credential']['credential'], references = images.map(image => image.reference), gateway?: InferenceAttempt['gateway']): Promise<AttemptEvent[]> {
  sent.length = 0;
  const attempt: InferenceAttempt = {
    method: 'streamSimple', model: target, settings: {}, fastMode: false, options: { maxTokens: 64 },
    credential: { id: 'account', provider: target.provider, revision: 1, credential },
    claude: { profileId: 'profile', sessionId: crypto.randomUUID() }, ...(gateway ? { gateway } : {}),
    context: { systemPrompt: 'Answer briefly.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe these images.' }, ...references.map(data => ({ type: 'image' as const, mimeType: 'image/png', data }))], timestamp: 1 }] },
  };
  const response = await mf.dispatchFetch('http://host/', { method: 'POST', body: JSON.stringify(attempt) });
  return (await response.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as AttemptEvent);
}
async function run(target: Model<Api>, credential: InferenceAttempt['credential']['credential']): Promise<{ events: AttemptEvent[]; request: Sent }> {
  const received = await events(target, credential);
  const request = sent.at(-1);
  if (!request) throw new Error(`Nothing was sent: ${JSON.stringify(received).slice(0, 600)}`);
  return { events: received, request };
}
const text = (request: Sent) => new TextDecoder().decode(request.body);
const oauth = { type: 'oauth' as const, access: 'sk-ant-oat01-test', expires: 4_102_444_800_000 };
const key = (value: string) => ({ type: 'api_key' as const, key: value });

it('sends a GitSpace request with images to the GATEWAY binding, the images written in, tagged and keyless; nothing to the network', async () => {
  const received = await events(model('gitspace', 'claude-haiku-5-5'), key(JSON.stringify({ gateway: 'test-gateway' })), undefined, { reservation: 'gitspace:ws-test:hold' });
  expect(sent).toEqual([]);
  const handed: Array<{ url: string; headers: Record<string, string>; body: string }> = JSON.parse(await (await (await mf.getWorker('gateway')).fetch('http://gateway/')).text());
  expect(handed.map(request => request.url)).toEqual(['https://workers-binding.ai/ai-gateway/gateways/test-gateway/anthropic/v1/messages?beta=true']);
  const [request] = handed;
  for (const image of images) expect(request!.body).toContain(`"data":"${base64(image.size)}"`);
  expect(request!.body).not.toContain('gs-image:');
  expect(request!.headers).toMatchObject({ 'cf-aig-authorization': 'Bearer cloudflare-gateway-binding', 'cf-aig-metadata': JSON.stringify({ reservation: 'gitspace:ws-test:hold', service: 'chat' }) });
  expect(request!.headers).not.toHaveProperty('x-api-key');
  expect(request!.headers).not.toHaveProperty('authorization');
  expect(received).toContainEqual(expect.objectContaining({ type: 'response', status: 400 }));
});

it('streams a Claude subscription request with the images written in and the attestation over the expanded body', async () => {
  const { request, events } = await run(model('anthropic', 'claude-opus-5-5'), oauth);
  const body = text(request);
  for (const image of images) expect(body).toContain(`"data":"${base64(image.size)}"`);
  expect(body).not.toContain('gs-image:');
  expect(Number(request.headers['content-length'])).toBe(request.body.length);
  // The attestation is XXH64 of the sent body with the placeholder in place.
  const cch = /cc_entrypoint=cli; cch=([0-9a-f]{5});/u.exec(body)![1]!;
  const hash = new XxHash64(0x4d659218e32a3268n);
  hash.update(new TextEncoder().encode(body.replace(`cch=${cch};`, 'cch=00000;')));
  expect((hash.digest() & 0xfffffn).toString(16).padStart(5, '0')).toBe(cch);
  expect(events.at(-1)).toMatchObject({ type: 'error' });
  expect(events).toContainEqual(expect.objectContaining({ type: 'response', status: 400 }));
});

it('streams OpenAI and Google requests with the images written into their own encodings', async () => {
  const openai = text((await run(model('openai', 'gpt-4.1'), key('sk-test'))).request);
  for (const image of images) expect(openai).toContain(`data:image/png;base64,${base64(image.size)}"`);
  const google = text((await run(model('google', 'gemini-2.5-flash'), key('google-test'))).request);
  for (const image of images) expect(google).toContain(`"data":"${base64(image.size)}"`);
  for (const body of [openai, google]) expect(body).not.toContain('gs-image:');
});

it('sends a Bedrock request through the AWS SDK with the images written in and bearer auth', async () => {
  const { request, events } = await run(model('amazon-bedrock', 'us.anthropic.claude-opus-5-5'), key('bedrock-test'));
  expect(request.url).toContain('/converse-stream');
  expect(request.headers.authorization).toBe('Bearer bedrock-test');
  const body = text(request);
  for (const image of images) expect(body).toContain(`"bytes":"${base64(image.size)}"`);
  expect(body).not.toContain('AEdTSU1H');
  expect(Number(request.headers['content-length'])).toBe(request.body.length);
  expect(events.at(-1)).toMatchObject({ type: 'error' });
});

/** How often the reader was asked for each reference. */
async function reads(): Promise<Record<string, number>> {
  return JSON.parse(await (await (await mf.getWorker('reader')).fetch('http://reader/')).text());
}

it('refuses a request naming another workspace\'s image at once with the provider\'s 400, without retrying the read', async () => {
  const foreign = imageReference({ workspaceId: 'ws-other', size: 10, width: 1, height: 1, sha256: 'f'.repeat(64) });
  const received = await events(model('anthropic', 'claude-opus-5-5'), oauth, [foreign]);
  const error = received.find(event => event.type === 'error');
  expect(sent).toEqual([]);
  expect(JSON.stringify(error)).toContain("is not this workspace's");
  expect(received).toContainEqual(expect.objectContaining({ type: 'response', status: 400 }));
  expect((await reads())[foreign]).toBe(1);
});

it('reads an image again when storage fails it, and sends it on the next attempt without reading it at all', async () => {
  const flaky = imageReference({ workspaceId, size: 700, width: 4, height: 4, sha256: 'e'.repeat(64) });
  await events(model('anthropic', 'claude-opus-5-5'), oauth, [flaky]);
  expect(text(sent.at(-1)!)).toContain(`"data":"${base64(700)}"`);
  expect((await reads())[flaky]).toBe(3);
  await events(model('anthropic', 'claude-opus-5-5'), oauth, [flaky]);
  expect(text(sent.at(-1)!)).toContain(`"data":"${base64(700)}"`);
  expect((await reads())[flaky]).toBe(3);
});

it('answers a storage failure that outlasts its retries as a retryable 503 naming it, not an invalid request', async () => {
  const down = imageReference({ workspaceId, size: 40, width: 4, height: 4, sha256: 'd'.repeat(64) });
  const received = await events(model('anthropic', 'claude-opus-5-5'), oauth, [down]);
  expect(sent).toEqual([]);
  expect(received).toContainEqual(expect.objectContaining({ type: 'response', status: 503 }));
  expect(JSON.stringify(received.find(event => event.type === 'error'))).toContain('(10001)');
  expect((await reads())[down]).toBe(3);
});
