import { env, runInDurableObject } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { ed25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import { profileProviders, type AttemptEvent, type InferenceAttempt } from '@gitspace/runtime-core/inference';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { tenantRootPrivateKey } from './setup.js';
import { createRuntimeImages, storedImages } from '../src/runtime-images.js';
import { DriveFiles } from '../src/drive-files.js';
import { forgetTenantScope, tenantStore } from '../src/tenant-store.js';
import { readWorkspaceImage } from '../src/image-reader.js';
import { inferenceWorkerRunner } from '../src/inference-runner.js';

const origin = `https://${env.TENANT_ID}.gitspace.sh`;
const get = (path: string) => worker.fetch(new Request(new URL(path, origin)), env);
/** A PNG's signature and header: 640x480. */
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 128, 0, 0, 1, 224, 8, 6, 0, 0, 0]);
const inline = { type: 'image' as const, mimeType: 'image/png', data: Buffer.from(png).toString('base64') };
const bytesOf = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

afterEach(() => { vi.useRealTimers(); });

async function vault() {
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, rootPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(tenantRootPrivateKey)), vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
}

/** A project and the workspaces its authority lists, each active unless given another lifecycle. */
async function project(name: string, workspaces: Record<string, 'active' | 'archived' | 'deleting'>) {
  const projectId = `${name}-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'user' });
  for (const [id, lifecycle] of Object.entries(workspaces)) {
    await authority.putWorkspace({ id, projectId, kind: 'worktree', name: id, branch: 'main', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle, goalId: null, expectedRevision: 0 });
  }
  return { projectId, authority };
}

/** The scopes the vault holds a key for among `scopes`. */
function keyed(scopes: string[]): Promise<string[]> {
  return runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => state.storage.sql.exec<{ scope: string }>('SELECT scope FROM scope_keys ORDER BY scope').toArray().map(row => row.scope).filter(scope => scopes.includes(scope)));
}

it('stores an image once by its bytes, with the dimensions its header declares, and serves it by a URL that holds for its window and is refused once altered or expired', async () => {
  await vault();
  const { projectId } = await project('bakery', { 'ws-images': 'active' });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 9, 29, 12, 10));
  const images = await createRuntimeImages(env, { projectId, workspaceId: 'ws-images' });
  const image = await images.store(inline);
  expect(image).toEqual({ type: 'image', mimeType: 'image/png', data: `gs-image:v1:ws-images:${png.byteLength}:640x480:${Buffer.from(await crypto.subtle.digest('SHA-256', png)).toString('hex')}` });
  expect(await images.store(image)).toEqual(image);
  // generate_image gets the stored image's bytes back.
  expect(await images.load(image)).toEqual(inline);

  const named = `${image.data};image/png`;
  const url = (await images.urls([named])).get(named) ?? '';
  expect(url.startsWith(`${env.ACCOUNT_URL}/images/ws-images/`)).toBe(true);
  vi.setSystemTime(Date.UTC(2026, 9, 29, 12, 50));
  expect((await images.urls([named])).get(named)).toBe(url);
  const served = await get(url);
  expect(served.status).toBe(200);
  expect(served.headers.get('content-type')).toBe('image/png');
  expect(new Uint8Array(await served.arrayBuffer())).toEqual(png);

  const signature = url.slice(url.lastIndexOf('/') + 1);
  expect((await get(`${url.slice(0, url.lastIndexOf('/') + 1)}${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`)).status).toBe(404);
  expect((await get(url.replace('/ws-images/', '/ws-other/'))).status).toBe(404);
  // A type that is not served has no URL.
  expect((await images.urls([`${image.data};image/gif`])).size).toBe(0);

  vi.setSystemTime(Date.UTC(2026, 9, 29, 15, 0));
  expect((await get(url)).status).toBe(404);
});

it('admits a client\'s reference only once its bytes are stored in the workspace, measuring them itself, and never one naming another workspace of its project', async () => {
  await vault();
  const { projectId } = await project('bakery', { 'ws-admit': 'active', 'ws-sibling': 'active' });
  const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', png)).toString('hex');
  const images = storedImages(env, { projectId, workspaceId: 'ws-admit' });
  const unmeasured = { type: 'image' as const, mimeType: 'image/png', data: `gs-image:v1:ws-admit:${png.byteLength}:0x0:${sha256}` };
  await expect(images.store(unmeasured)).rejects.toThrow('is not stored');
  // A client (a machine, a browser session) stored the bytes itself, under their digest in the workspace's scope.
  await new DriveFiles(tenantStore(env), env.ACCOUNT_ID).put('space:ws-admit', png);
  expect(await images.store(unmeasured)).toEqual({ ...unmeasured, data: `gs-image:v1:ws-admit:${png.byteLength}:640x480:${sha256}` });
  await expect(images.store({ ...unmeasured, data: unmeasured.data.replace(`:${png.byteLength}:`, ':999:') })).rejects.toThrow('is not stored');
  // The sibling holds the same bytes and this workspace reads them, but a tool result here cannot name them.
  const sibling = await storedImages(env, { projectId, workspaceId: 'ws-sibling' }).store(inline);
  expect((await images.load(sibling)).data).toBe(inline.data);
  await expect(images.store(sibling)).rejects.toThrow("is not this workspace's");
});

it('reads the pictures of its project\'s other workspaces, as a conversation copied from one names them: through its reader, by a signed URL and for generate_image', async () => {
  await vault();
  const { projectId } = await project('bakery', { 'ws-source': 'active', 'ws-archived': 'archived', 'ws-clone': 'active' });
  const stored = await storedImages(env, { projectId, workspaceId: 'ws-source' }).store(inline);
  const archived = await storedImages(env, { projectId, workspaceId: 'ws-archived' }).store(inline);
  // The project's base space has the project's id.
  const base = await storedImages(env, { projectId, workspaceId: projectId }).store(inline);
  expect([stored, archived, base].map(image => image.data.split(':')[2])).toEqual(['ws-source', 'ws-archived', projectId]);

  const clone = { projectId, workspaceId: 'ws-clone' };
  const reader = exports.ImageReader({ props: clone });
  for (const image of [stored, archived, base]) expect(await bytesOf(await reader.read(image.data))).toEqual(png);

  const images = await createRuntimeImages(env, clone);
  expect(await images.load(stored)).toEqual(inline);
  const named = [stored, archived, base].map(image => `${image.data};image/png`);
  const urls = await images.urls(named);
  expect(named.map(item => urls.get(item)?.split('/').slice(0, 5).join('/'))).toEqual(['ws-source', 'ws-archived', projectId].map(id => `${env.ACCOUNT_URL}/images/${id}`));
  for (const item of named) {
    const served = await get(urls.get(item) ?? '');
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(png);
  }
});

it('refuses a picture of a workspace of another project, and of one being deleted: its reader, its URLs and generate_image', async () => {
  await vault();
  const { projectId } = await project('bakery', { 'ws-clone': 'active', 'ws-leaving': 'deleting' });
  const other = await project('cafe', { 'ws-stranger': 'active' });
  const stranger = await storedImages(env, { projectId: other.projectId, workspaceId: 'ws-stranger' }).store(inline);
  const leaving = await storedImages(env, { projectId, workspaceId: 'ws-leaving' }).store(inline);
  const clone = { projectId, workspaceId: 'ws-clone' };
  const images = await createRuntimeImages(env, clone);
  const own = await images.store(inline);

  for (const image of [stranger, leaving]) {
    await expect(readWorkspaceImage(env, clone, image.data)).rejects.toThrow('is not in this project');
    await expect(images.load(image)).rejects.toThrow('is not in this project');
  }
  // Its own picture gets its URL beside them; theirs stay as the conversation names them.
  const named = [stranger, own, leaving].map(image => `${image.data};image/png`);
  expect([...(await images.urls(named)).keys()]).toEqual([`${own.data};image/png`]);
  // The stranger's own project reads it.
  expect(await bytesOf(await readWorkspaceImage(env, { projectId: other.projectId, workspaceId: other.projectId }, stranger.data))).toEqual(png);
});

it('refuses a picture of a deleted workspace from the project\'s definitions, without reading its storage: the forgotten scope gets no new key', async () => {
  await vault();
  // Names no other test stores under: the isolate keeps the scope keys it has read.
  const { projectId, authority } = await project('bakery', { 'ws-closed': 'active', 'ws-heir': 'active' });
  const stored = await storedImages(env, { projectId, workspaceId: 'ws-closed' }).store(inline);
  const clone = { projectId, workspaceId: 'ws-heir' };
  const images = await createRuntimeImages(env, clone);
  expect(await bytesOf(await readWorkspaceImage(env, clone, stored.data))).toEqual(png);
  expect(await keyed(['space:ws-closed'])).toEqual(['space:ws-closed']);

  // As `runWorkspaceDelete` leaves it: no definition, and the scope's key forgotten.
  await authority.removeWorkspace('ws-closed');
  await forgetTenantScope(env, 'space:ws-closed');
  expect(await keyed(['space:ws-closed'])).toEqual([]);

  await expect(readWorkspaceImage(env, clone, stored.data)).rejects.toThrow('is not in this project');
  await expect(images.load(stored)).rejects.toThrow('is not in this project');
  expect((await images.urls([`${stored.data};image/png`])).size).toBe(0);
  expect(await keyed(['space:ws-closed'])).toEqual([]);
});

/** Stands in for the inference worker: reads each image of the attempt it is sent through the reader it was handed,
 * and answers what the request would carry in each part's place. */
const PROBE = `import { WorkerEntrypoint } from 'cloudflare:workers';
export class Inference extends WorkerEntrypoint {
  async run(attempt) {
    const carried = [];
    for (const message of attempt.context.messages) {
      for (const part of typeof message.content === 'string' ? [] : message.content) {
        if (part.type !== 'image') { carried.push(part.text); continue; }
        try {
          const bytes = await new Response(await this.env.READER.read(part.data)).arrayBuffer();
          carried.push('image ' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join(''));
        } catch (error) { carried.push('failed: ' + error.message); }
      }
    }
    return new Response(JSON.stringify({ type: 'response', status: 200, headers: { carried: JSON.stringify(carried) } }) + '\\n').body;
  }
}`;

it('a clone\'s model request carries a picture its source stored, a note for one whose workspace was deleted, and still fails on a living workspace\'s picture that cannot be read', async () => {
  await vault();
  const { projectId, authority } = await project('bakery', { 'ws-source': 'active', 'ws-gone': 'active', 'ws-clone': 'active' });
  const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', png)).toString('hex');
  const stored = await storedImages(env, { projectId, workspaceId: 'ws-source' }).store(inline);
  const gone = await storedImages(env, { projectId, workspaceId: 'ws-gone' }).store(inline);
  // A reference the living source's storage does not hold.
  const missing = { ...stored, data: stored.data.replace(sha256, 'c'.repeat(64)) };
  await authority.removeWorkspace('ws-gone');
  await forgetTenantScope(env, 'space:ws-gone');

  const loader: WorkerLoader = {
    get: (name, getCode) => env.CODEMODE_LOADER.get(`probe:${name}`, async () => ({ ...await getCode(), mainModule: 'probe.js', modules: { 'probe.js': PROBE } })),
    load: code => env.CODEMODE_LOADER.load(code),
  };
  const model = profileProviders({}).find(provider => provider.id === 'gitspace')!.getModels().find(row => row.id === 'claude-haiku-5-5')!;
  const attempt: InferenceAttempt = {
    method: 'streamSimple', model, settings: {}, fastMode: false, options: { maxTokens: 64 },
    credential: { id: 'credits', provider: 'gitspace', revision: 1, credential: { type: 'api_key', key: JSON.stringify({ gateway: 'test-gateway' }) } },
    claude: { profileId: 'default', sessionId: 'session' }, gateway: { reservation: 'gitspace:ws-clone:hold' },
    context: { messages: [
      { role: 'user', content: [{ type: 'text', text: 'the oven' }, stored, { type: 'text', text: 'the counter' }, gone], timestamp: 1 },
      { role: 'toolResult', toolCallId: 'shot', toolName: 'read', content: [gone, missing], isError: false, timestamp: 2 },
    ] },
  };
  const events: AttemptEvent[] = [];
  await runInDurableObject(env.ACCOUNT_STATE.get(env.ACCOUNT_STATE.idFromName('account')), async (_instance, state) => {
    for await (const event of inferenceWorkerRunner(state, { ...env, CODEMODE_LOADER: loader }, { projectId, workspaceId: 'ws-clone' })(attempt)) events.push(event);
  });
  const answered = events.find(event => event.type === 'response');
  // The deleted workspace's pictures never reach the reader; the unreadable one of the living source does, and fails.
  const note = expect.stringMatching(/^\[Image not shown: /u);
  expect(JSON.parse(answered?.headers.carried ?? '[]')).toEqual(['the oven', `image ${sha256}`, 'the counter', note, note, expect.stringMatching(/^failed: .* is not stored$/u)]);
  expect(await keyed(['space:ws-gone'])).toEqual([]);
});
