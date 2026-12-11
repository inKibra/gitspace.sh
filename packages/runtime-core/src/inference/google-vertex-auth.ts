import type { Api, AuthResult, Model } from '@earendil-works/pi-ai';
import { z } from 'zod';

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_LOCATION = 'global';
/** Refresh cached OAuth tokens 5 minutes before expiry. */
const TOKEN_REFRESH_SKEW_MS = 5 * 60_000;
/** Placeholder API key passed to @google/genai so it takes the explicit apiKey client path (never ambient ADC) while authenticating via Authorization: Bearer. */
export const VERTEX_OAUTH_API_KEY_MARKER = 'vertex-oauth';

const VertexServiceAccountSchema = z.object({
  type: z.literal('service_account'),
  project_id: z.string().trim().min(1),
  client_email: z.string().trim().min(1),
  private_key: z.string().trim().min(1),
  private_key_id: z.string().trim().min(1).optional(),
  token_uri: z.url().refine(value => value.startsWith('https://'), 'Vertex token_uri must use HTTPS').optional(),
  location: z.string().trim().regex(/^[a-z0-9-]+$/u, 'Vertex location must be lowercase letters, digits, or hyphens').optional(),
});

export type VertexServiceAccount = z.infer<typeof VertexServiceAccountSchema>;

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();
const inflightMints = new Map<string, Promise<CachedToken>>();

/** Returns parsed GCP service account credentials when `raw` is a JSON object, or `null` for plain API keys. */
export function parseVertexServiceAccount(raw: string): VertexServiceAccount | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Google Vertex AI service account JSON is not valid JSON');
  }
  const result = VertexServiceAccountSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid Google Vertex AI service account JSON: ${result.error.issues.map(issue => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ')}`);
  }
  return result.data;
}

/** Vertex AI regional or global endpoint matching @google/genai's COLLECTION baseUrl expectations. */
export function vertexBaseUrl(projectId: string, location = DEFAULT_LOCATION): string {
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}`;
}

function base64UrlEncode(input: string | ArrayBuffer | Uint8Array): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem.replace(/-----[^-]+-----/gu, '').replace(/\s+/gu, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** Signs a 1-hour Google OAuth2 service-account JWT assertion using WebCrypto RS256. */
export async function createVertexJwtAssertion(sa: VertexServiceAccount, nowSeconds: number): Promise<string> {
  const tokenUri = sa.token_uri ?? DEFAULT_TOKEN_URI;
  const header = base64UrlEncode(JSON.stringify({
    alg: 'RS256',
    typ: 'JWT',
    ...(sa.private_key_id ? { kid: sa.private_key_id } : {}),
  }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }));
  const signingInput = `${header}.${claim}`;
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export interface VertexTokenOptions {
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

async function cacheKeyFor(sa: VertexServiceAccount): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${sa.project_id}\0${sa.client_email}\0${sa.private_key}\0${sa.token_uri ?? DEFAULT_TOKEN_URI}`));
  return base64UrlEncode(digest);
}

/** Mints or reuses a cached OAuth2 access token for a GCP service account (auto-refreshed 5 minutes before expiry). */
export async function mintVertexAccessToken(sa: VertexServiceAccount, options: VertexTokenOptions = {}): Promise<CachedToken> {
  const now = options.now ?? Date.now;
  const key = await cacheKeyFor(sa);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt - TOKEN_REFRESH_SKEW_MS > now()) return cached;

  const existing = inflightMints.get(key);
  if (existing) return existing;

  const mint = (async (): Promise<CachedToken> => {
    const startedMs = now();
    const assertion = await createVertexJwtAssertion(sa, Math.floor(startedMs / 1000));
    const tokenUri = sa.token_uri ?? DEFAULT_TOKEN_URI;
    const response = await (options.fetch ?? fetch)(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new Error(`Google Vertex OAuth token exchange failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
    }
    const payload = z.object({
      access_token: z.string().min(1),
      expires_in: z.number().positive().optional(),
    }).parse(await response.json());
    const entry: CachedToken = {
      accessToken: payload.access_token,
      expiresAt: startedMs + (payload.expires_in ?? 3600) * 1000,
    };
    if (tokenCache.size >= 64) tokenCache.delete(tokenCache.keys().next().value!);
    tokenCache.set(key, entry);
    return entry;
  })().finally(() => {
    if (inflightMints.get(key) === mint) inflightMints.delete(key);
  });
  inflightMints.set(key, mint);
  return mint;
}

/** Builds pi-ai AuthResult for a vaulted Google Vertex AI credential (GCP service account JSON or plain API key). */
export async function resolveVertexAuth(rawKey: string, options: VertexTokenOptions = {}): Promise<AuthResult> {
  const sa = parseVertexServiceAccount(rawKey);
  if (!sa) return { auth: { apiKey: rawKey } };
  const token = await mintVertexAccessToken(sa, options);
  return {
    auth: {
      apiKey: VERTEX_OAUTH_API_KEY_MARKER,
      baseUrl: vertexBaseUrl(sa.project_id, sa.location ?? DEFAULT_LOCATION),
      headers: { Authorization: `Bearer ${token.accessToken}` },
    },
  };
}

/** Clears in-memory token cache (for unit tests). */
export function clearVertexTokenCacheForTests(): void {
  tokenCache.clear();
  inflightMints.clear();
}

function breakJsonSchemaCycles(node: unknown, defs: Record<string, unknown> | undefined, visiting: ReadonlySet<string>): unknown {
  if (Array.isArray(node)) return node.map(item => breakJsonSchemaCycles(item, defs, visiting));
  if (node === null || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  if (typeof record.$ref === 'string' && record.$ref.startsWith('#/$defs/')) {
    const name = record.$ref.slice('#/$defs/'.length);
    if (visiting.has(name)) return {};
    const target = defs?.[name];
    if (target !== undefined && typeof target === 'object' && target !== null) {
      const next = new Set(visiting);
      next.add(name);
      return breakJsonSchemaCycles(target, defs, next);
    }
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === '$defs' || key === '$schema') continue;
    out[key] = breakJsonSchemaCycles(value, defs, visiting);
  }
  return out;
}

function sanitizeToolSchema(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const record = schema as Record<string, unknown>;
  const defs = record.$defs && typeof record.$defs === 'object' && !Array.isArray(record.$defs)
    ? (record.$defs as Record<string, unknown>)
    : undefined;
  if (!defs && !('$schema' in record)) return schema;
  return breakJsonSchemaCycles(record, defs, new Set());
}

/**
 * Gemini / Vertex AI rejects cyclic `$ref` loops inside tool JSON Schemas (such as Zod's recursive JsonValue
 * `$defs.__schema0.anyOf[5].additionalProperties.$ref`). Inline `$defs` and replace cyclic back-references with `{}`
 * so all GitSpace tools pass Vertex validation.
 */
export function withGoogleToolSchemaFix(model: Model<Api>, payload: unknown): unknown {
  if (model.api !== 'google-vertex' && model.api !== 'google-generative-ai') return payload;
  if (payload === null || typeof payload !== 'object') return payload;
  const body = payload as Record<string, unknown>;
  const config = body.config;
  if (config === null || typeof config !== 'object') return payload;
  const cfg = config as Record<string, unknown>;
  if (!Array.isArray(cfg.tools)) return payload;
  return {
    ...body,
    config: {
      ...cfg,
      tools: cfg.tools.map((group: unknown) => {
        if (group === null || typeof group !== 'object') return group;
        const g = group as Record<string, unknown>;
        if (!Array.isArray(g.functionDeclarations)) return group;
        return {
          ...g,
          functionDeclarations: g.functionDeclarations.map((decl: unknown) => {
            if (decl === null || typeof decl !== 'object') return decl;
            const d = decl as Record<string, unknown>;
            return {
              ...d,
              ...(d.parametersJsonSchema !== undefined ? { parametersJsonSchema: sanitizeToolSchema(d.parametersJsonSchema) } : {}),
              ...(d.parameters !== undefined ? { parameters: sanitizeToolSchema(d.parameters) } : {}),
            };
          }),
        };
      }),
    },
  };
}
