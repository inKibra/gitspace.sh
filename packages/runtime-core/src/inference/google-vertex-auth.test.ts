import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearVertexTokenCacheForTests,
  parseVertexServiceAccount,
  resolveVertexAuth,
  VERTEX_OAUTH_API_KEY_MARKER,
  vertexBaseUrl,
  withGoogleToolSchemaFix,
} from './google-vertex-auth.js';
import { profileProviders, resolveRequestAuth } from './attempts.js';
import { InMemoryModelsStore } from '@earendil-works/pi-ai';
import { listCloudModels } from './account-models.js';
import { createRequestGate, createVaultModels } from './index.js';

function arrayBufferToPem(buf: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  const b64 = btoa(binary).match(/.{1,64}/gu)?.join('\n') ?? '';
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function makeTestServiceAccount(overrides: Record<string, unknown> = {}) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const sa = {
    type: 'service_account',
    project_id: 'vertex-test-proj',
    private_key_id: 'kid-123',
    private_key: arrayBufferToPem(pkcs8, 'PRIVATE KEY'),
    client_email: 'svc@vertex-test-proj.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
    ...overrides,
  };
  return { sa, json: JSON.stringify(sa), publicKey: pair.publicKey };
}

describe('google-vertex service-account auth and Gemini 4 Neon catalog', () => {
  beforeEach(() => {
    clearVertexTokenCacheForTests();
  });

  it('passes plain API keys through unchanged and validates service-account JSON', () => {
    expect(parseVertexServiceAccount('AIzaSyExampleKey')).toBeNull();
    expect(() => parseVertexServiceAccount('{bad json')).toThrow(/not valid JSON/);
    expect(() => parseVertexServiceAccount(JSON.stringify({ type: 'other' }))).toThrow(/Invalid Google Vertex AI service account JSON/);
  });

  it('builds global and regional Vertex base URLs', () => {
    expect(vertexBaseUrl('proj-1', 'global')).toBe('https://aiplatform.googleapis.com/v1/projects/proj-1/locations/global');
    expect(vertexBaseUrl('proj-1', 'us-central1')).toBe('https://us-central1-aiplatform.googleapis.com/v1/projects/proj-1/locations/us-central1');
  });

  it('mints a verifiable RS256 JWT, caches the access token, and refreshes near expiry', async () => {
    const { json, publicKey } = await makeTestServiceAccount();
    let nowMs = 1_800_000_000_000;
    let calls = 0;
    let lastAssertion = '';
    const fakeFetch: typeof fetch = async (input, init) => {
      calls += 1;
      expect(String(input)).toBe('https://oauth2.googleapis.com/token');
      const params = new URLSearchParams(String(init?.body ?? ''));
      expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      lastAssertion = params.get('assertion') ?? '';
      return new Response(JSON.stringify({ access_token: `ya29.tok-${calls}`, expires_in: 3600 }), { status: 200 });
    };

    const first = await resolveVertexAuth(json, { fetch: fakeFetch, now: () => nowMs });
    expect(calls).toBe(1);
    expect(first).toEqual({
      auth: {
        apiKey: VERTEX_OAUTH_API_KEY_MARKER,
        baseUrl: 'https://aiplatform.googleapis.com/v1/projects/vertex-test-proj/locations/global',
        headers: { Authorization: 'Bearer ya29.tok-1' },
      },
    });

    // Verify RS256 signature on the minted JWT assertion using the generated public key.
    const [hdr, payload, sig] = lastAssertion.split('.');
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      base64UrlToBytes(sig!),
      new TextEncoder().encode(`${hdr}.${payload}`),
    );
    expect(valid).toBe(true);
    const decodedPayload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload!)));
    expect(decodedPayload.iss).toBe('svc@vertex-test-proj.iam.gserviceaccount.com');
    expect(decodedPayload.scope).toBe('https://www.googleapis.com/auth/cloud-platform');

    // Within TTL (30 min later) -> reuses cached token without calling fetch again.
    nowMs += 30 * 60_000;
    const cached = await resolveVertexAuth(json, { fetch: fakeFetch, now: () => nowMs });
    expect(calls).toBe(1);
    expect(cached.auth.headers).toEqual({ Authorization: 'Bearer ya29.tok-1' });

    // Within 5 min refresh skew (56 min elapsed) -> mints a fresh token.
    nowMs += 26 * 60_000;
    const refreshed = await resolveVertexAuth(json, { fetch: fakeFetch, now: () => nowMs });
    expect(calls).toBe(2);
    expect(refreshed.auth.headers).toEqual({ Authorization: 'Bearer ya29.tok-2' });
  });

  it('keeps plain Vertex API keys working via resolveRequestAuth', async () => {
    const auth = await resolveRequestAuth({
      id: '1',
      provider: 'google-vertex',
      revision: 1,
      credential: { type: 'api_key', key: 'AIza-plain-key' },
    });
    expect(auth).toEqual({ auth: { apiKey: 'AIza-plain-key' } });
  });

  it('exposes google-vertex/gemini-4-neon in profile catalog and cloud picker with Gemini 4 thinkingLevelMap', () => {
    const providers = profileProviders({});
    const vertex = providers.find(p => p.id === 'google-vertex');
    expect(vertex).toBeDefined();
    const neon = vertex!.getModels().find(m => m.id === 'gemini-4-neon');
    expect(neon).toMatchObject({
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      provider: 'google-vertex',
      api: 'google-vertex',
      reasoning: true,
      contextWindow: 1_048_576,
      maxTokens: 262_144,
      thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high' },
    });

    const picker = listCloudModels({}, {}, [{ id: '1', provider: 'google-vertex', type: 'api_key', revision: 1, expiresAt: null, identity: null }], Date.now());
    expect(picker.find(m => m.provider === 'google-vertex' && m.id === 'gemini-4-neon')).toMatchObject({
      name: 'Gemini 4 Neon',
      contextWindow: 1_048_576,
      images: true,
      unavailable: null,
    });
  });

  it('admits google-vertex/gemini-4-neon through createVaultModels without throwing ambient-credentials error', async () => {
    const vaultModels = await createVaultModels({
      profileId: 'default',
      workspaceId: 'ws-1',
      modelsStore: new InMemoryModelsStore(),
      gate: createRequestGate(),
      pins: { read: async () => null, write: async () => {} },
      vault: {
        list: async () => [{ id: '1', provider: 'google-vertex', type: 'api_key', revision: 1, expiresAt: null, identity: null }],
        resolve: async () => ({ id: '1', provider: 'google-vertex', revision: 1, credential: { type: 'api_key', key: 'AIza-plain' } }),
        recordFailure: async () => ({ label: '1', until: 0 }),
        recordSpend: async () => {},
        catalog: async () => ({}),
      },
      run: async function* () {
        yield {
          type: 'done',
          reason: 'stop',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            api: 'google-vertex',
            provider: 'google-vertex',
            model: 'gemini-4-neon',
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'stop',
            timestamp: Date.now(),
          },
        };
      },
    });
    const neon = vaultModels.getModel('google-vertex', 'gemini-4-neon');
    expect(neon).toBeDefined();
    const stream = vaultModels.streamSimple(neon!, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] });
    const result = await stream.result();
    expect(result.stopReason).toBe('stop');
  });

  it('breaks recursive $defs/$ref cycles in Google Vertex tool schemas while leaving non-Google payloads untouched', () => {
    const cyclicSchema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        state: { $ref: '#/$defs/__schema0' },
      },
      $defs: {
        __schema0: {
          anyOf: [
            { type: 'string' },
            { type: 'number' },
            { type: 'boolean' },
            { type: 'null' },
            { type: 'array', items: { $ref: '#/$defs/__schema0' } },
            { type: 'object', additionalProperties: { $ref: '#/$defs/__schema0' } },
          ],
        },
      },
    };
    const payload = {
      model: 'gemini-4-neon',
      config: { tools: [{ functionDeclarations: [{ name: 'decide', parametersJsonSchema: cyclicSchema }] }] },
    };
    const vertexModel = profileProviders({}).find(p => p.id === 'google-vertex')!.getModels().find(m => m.id === 'gemini-4-neon')!;
    const fixed = withGoogleToolSchemaFix(vertexModel, payload) as typeof payload;
    const serialized = JSON.stringify(fixed);
    expect(serialized).not.toContain('$defs');
    expect(serialized).not.toContain('$ref');
    expect(serialized).not.toContain('$schema');
    const stateAnyOf = (fixed.config.tools[0]!.functionDeclarations[0]!.parametersJsonSchema as unknown as { properties: { state: { anyOf: unknown[] } } }).properties.state.anyOf;
    expect(stateAnyOf[5]).toEqual({ type: 'object', additionalProperties: {} });

    const anthropicModel = profileProviders({}).find(p => p.id === 'anthropic')!.getModels()[0]!;
    expect(withGoogleToolSchemaFix(anthropicModel, payload)).toBe(payload);
  });

  it('includes personal-only providers in scoped getAvailable() when rotation names payers', async () => {
    const vaultModels = await createVaultModels({
      profileId: 'default',
      workspaceId: 'ws-1',
      modelsStore: new InMemoryModelsStore(),
      gate: createRequestGate(),
      pins: { read: async () => null, write: async () => {} },
      vault: {
        list: async (_profileId, _provider, people) => [
          { id: '1', provider: 'google-vertex', type: 'api_key', revision: 1, expiresAt: null, identity: null },
          ...(people?.includes('u-brad')
            ? [{ id: '2', provider: 'anthropic', type: 'oauth' as const, revision: 1, expiresAt: 4_102_444_800_000, identity: 'brad', owner: 'u-brad' }]
            : []),
        ],
        resolve: async () => ({ id: '2', provider: 'anthropic', revision: 1, credential: { type: 'oauth', access: 'tok', refresh: 'ref', expires: 4_102_444_800_000 } }),
        recordFailure: async () => ({ label: '2', until: 0 }),
        recordSpend: async () => {},
        catalog: async () => ({}),
      },
    });

    const teamOnly = await vaultModels.getAvailable();
    expect(teamOnly.some(m => m.provider === 'google-vertex')).toBe(true);
    expect(teamOnly.some(m => m.provider === 'anthropic')).toBe(false);

    const withBrad = await vaultModels.scope({
      pins: { read: async () => null, write: async () => {} },
      rotation: {
        async payers() { return { actor: 'u-brad', people: ['u-brad'], sticky: null }; },
        async paid() {},
      },
    });
    const scoped = await withBrad.getAvailable();
    expect(scoped.some(m => m.provider === 'anthropic')).toBe(true);
    expect(scoped.some(m => m.provider === 'google-vertex')).toBe(true);
  });
});
