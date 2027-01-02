import { accountObject } from './account-objects.js';
// The MCP SDK's values are imported where a sign-in or a vault read uses them: at module scope the SDK's initialization
// (its schemas) is Worker startup time, near Cloudflare's 1 s limit, that most requests never use.
import type { Client, OAuthClientInformationMixed, OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, OAuthTokens } from '@modelcontextprotocol/client';
import type { McpConnection, McpConnectionStatus, McpSignIn } from '@gitspace/protocol';
import { z } from 'zod';
import type { CredentialVaultDO } from './application.js';
import { connectMcp, mcpServerIdentity } from './mcp-client.js';

export const MCP_OAUTH_CALLBACK_PATH = '/v1/mcp/oauth/callback';
/** The account's public OAuth client metadata document; its URL is the client id of `metadata-document` sign-ins. */
export const MCP_CLIENT_METADATA_PATH = '/oauth/mcp-client.json';
const SIGN_IN_SECONDS = 600;

/** What the vault keeps per connection. `signIn` is the connection's configured client (absent: dynamic registration)
 * and outlives every invalidation; `client` is the registration in use, reused while it names the current callback. */
type McpOAuthRecord = {
  signIn?: { method: 'metadata-document' } | { method: 'preregistered'; client_id: string; client_secret?: string };
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  discovery?: OAuthDiscoveryState;
};
type McpOAuthSchemas = { record: z.ZodType<McpOAuthRecord>; client: z.ZodType<OAuthClientInformationMixed> };
let schemas: McpOAuthSchemas | undefined;
/** The record's schema and its client's, built on first use: they compose the MCP SDK's OAuth schemas, which load then. */
async function oauthSchemas(): Promise<McpOAuthSchemas> {
  if (schemas) return schemas;
  const { OAuthClientInformationFullSchema, OAuthClientInformationSchema, OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema, OAuthTokensSchema, OpenIdProviderDiscoveryMetadataSchema } = await import('@modelcontextprotocol/core');
  const client = z.union([OAuthClientInformationFullSchema, OAuthClientInformationSchema]);
  const record = z.object({
    signIn: z.discriminatedUnion('method', [
      z.object({ method: z.literal('metadata-document') }),
      z.object({ method: z.literal('preregistered'), client_id: z.string(), client_secret: z.string().optional() }),
    ]).optional(),
    client: client.optional(),
    tokens: OAuthTokensSchema.optional(),
    codeVerifier: z.string().optional(),
    discovery: z.object({
      authorizationServerUrl: z.string(),
      resourceMetadataUrl: z.string().optional(),
      resourceMetadata: OAuthProtectedResourceMetadataSchema.optional(),
      authorizationServerMetadata: z.union([OAuthMetadataSchema, OpenIdProviderDiscoveryMetadataSchema]).optional(),
    }).optional(),
  });
  schemas = { record, client };
  return schemas;
}

/** `interactive` belongs to a person's sign-in; `background` to agent calls, which refresh tokens but never start or
 * disturb a sign-in (they keep the pending code verifier and send no one anywhere). */
type Mode = 'interactive' | 'background';

class VaultOAuthProvider implements OAuthClientProvider {
  authorizationUrl: URL | null = null;
  constructor(
    private readonly vault: DurableObjectStub<CredentialVaultDO>,
    private readonly connectionId: string,
    private readonly callback: string,
    private readonly metadataDocument: string,
    private record: McpOAuthRecord,
    private readonly mode: Mode,
    private readonly signInState: string | null,
  ) {}
  get redirectUrl(): string { return this.callback; }
  get clientMetadataUrl(): string | undefined { return this.record.signIn?.method === 'metadata-document' ? this.metadataDocument : undefined; }
  get clientMetadata(): OAuthClientMetadata {
    const secret = this.record.signIn?.method === 'preregistered' && this.record.signIn.client_secret !== undefined;
    return { client_name: 'GitSpace', redirect_uris: [this.callback], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: secret ? 'client_secret_basic' : 'none' };
  }
  state(): string { return this.signInState ?? crypto.randomUUID(); }
  /** A pre-registered client is used as configured. A metadata-document sign-in never falls back to registration: the
   * SDK reads this after saving discovery, so an authorization server without support is refused before registering. */
  clientInformation(): OAuthClientInformationMixed | undefined {
    const { signIn, client, discovery } = this.record;
    if (signIn?.method === 'preregistered') {
      return signIn.client_secret === undefined
        ? { client_id: signIn.client_id, token_endpoint_auth_method: 'none' }
        : { client_id: signIn.client_id, client_secret: signIn.client_secret, token_endpoint_auth_method: 'client_secret_basic' };
    }
    if (signIn?.method === 'metadata-document') {
      if (client?.client_id === this.metadataDocument) return client;
      if (discovery?.authorizationServerMetadata?.client_id_metadata_document_supported !== true) {
        throw new Error('This server does not accept a client metadata document. Choose another sign-in method in the plugin settings.');
      }
      return undefined;
    }
    return client && 'redirect_uris' in client && client.redirect_uris.includes(this.callback) ? client : undefined;
  }
  async saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
    if (this.record.signIn?.method === 'preregistered') return;
    this.record = { ...this.record, client: (await oauthSchemas()).client.parse(client) };
    await this.save();
  }
  tokens(): OAuthTokens | undefined { return this.record.tokens; }
  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.record = { ...this.record, tokens };
    await this.save();
  }
  redirectToAuthorization(url: URL): void { this.authorizationUrl = url; }
  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    if (this.mode === 'background') return;
    this.record = { ...this.record, codeVerifier };
    await this.save();
  }
  codeVerifier(): string {
    if (!this.record.codeVerifier) throw new Error('No sign-in is in progress for this plugin');
    return this.record.codeVerifier;
  }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    const { signIn, client, tokens, codeVerifier, discovery } = this.record;
    const next: McpOAuthRecord = signIn ? { signIn } : {};
    if (scope !== 'all') {
      if (client && scope !== 'client') next.client = client;
      if (tokens && scope !== 'tokens') next.tokens = tokens;
      if (codeVerifier && scope !== 'verifier') next.codeVerifier = codeVerifier;
      if (discovery && scope !== 'discovery') next.discovery = discovery;
    }
    this.record = next;
    await this.save();
  }
  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    this.record = { ...this.record, discovery: state };
    await this.save();
  }
  discoveryState(): OAuthDiscoveryState | undefined { return this.record.discovery; }
  private async save(): Promise<void> { await this.vault.putMcpOAuth(this.connectionId, JSON.stringify(this.record)); }
}

async function storedRecord(vault: DurableObjectStub<CredentialVaultDO>, connectionId: string): Promise<McpOAuthRecord> {
  const stored = await vault.getMcpOAuth(connectionId);
  return stored === null ? {} : (await oauthSchemas()).record.parse(JSON.parse(stored));
}

async function provider(env: Env, connectionId: string, mode: Mode, signInState: string | null = null): Promise<VaultOAuthProvider> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  return new VaultOAuthProvider(vault, connectionId, new URL(MCP_OAUTH_CALLBACK_PATH, env.ACCOUNT_URL).href, new URL(MCP_CLIENT_METADATA_PATH, env.ACCOUNT_URL).href, await storedRecord(vault, connectionId), mode, signInState);
}

/** Replaces a connection's sign-in configuration. Its client registration, tokens and pending sign-in are dropped, so
 * a grant or client is never reused for a changed server address or client. */
export async function resetMcpSignIn(env: Env, connectionId: string, signIn: McpSignIn | undefined, clientSecret: string | null): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  await vault.deleteMcpOAuth(connectionId);
  if (!signIn) return;
  const record: McpOAuthRecord = {
    signIn: signIn.method === 'metadata-document'
      ? { method: 'metadata-document' }
      : { method: 'preregistered', client_id: signIn.clientId, ...(clientSecret === null ? {} : { client_secret: clientSecret }) },
  };
  await vault.putMcpOAuth(connectionId, JSON.stringify(record));
}

/** Forgets what a connection signed in with, its registration and a sign-in in progress. The client it is set up with
 * stays, so somebody can sign in again. False when it held no sign-in. */
export async function forgetMcpSignIn(env: Env, connectionId: string): Promise<boolean> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID), { signIn, tokens } = await storedRecord(vault, connectionId);
  await vault.deleteMcpOAuth(connectionId);
  if (signIn) await vault.putMcpOAuth(connectionId, JSON.stringify({ signIn } satisfies McpOAuthRecord));
  return tokens !== undefined;
}

/** Whether the vault holds tokens for the connection. */
export async function mcpOAuthGranted(env: Env, connectionId: string): Promise<boolean> {
  return (await storedRecord(accountObject(env.CREDENTIALS, env.ACCOUNT_ID), connectionId)).tokens !== undefined;
}

/** The client metadata document served at `MCP_CLIENT_METADATA_PATH`: a public client whose id is the document's URL. */
export function mcpClientMetadataDocument(env: Env): Response {
  const clientId = new URL(MCP_CLIENT_METADATA_PATH, env.ACCOUNT_URL).href;
  return Response.json({
    client_id: clientId,
    client_name: 'GitSpace',
    client_uri: new URL('/', env.ACCOUNT_URL).href,
    redirect_uris: [new URL(MCP_OAUTH_CALLBACK_PATH, env.ACCOUNT_URL).href],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }, { headers: { 'cache-control': 'public, max-age=300' } });
}

/** For agent calls: the stored grant, refreshed when the server rejects it. Without one the transport throws
 * `UnauthorizedError`. */
export function mcpBackgroundAuth(env: Env, connectionId: string): Promise<OAuthClientProvider> {
  return provider(env, connectionId, 'background');
}

/** Whether the server asks MCP clients to sign in: an unauthenticated initialize answered 401 with a Bearer
 * challenge. The challenge may name its protected-resource metadata; Cloudflare Access names a non-standard path. */
export async function probeMcpSignIn(url: string): Promise<{ challenged: boolean; resourceMetadataUrl: URL | undefined }> {
  const { extractWWWAuthenticateParams, LATEST_PROTOCOL_VERSION } = await import('@modelcontextprotocol/client');
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'gitspace-cloud', version: '1.0.0' } } }),
  });
  await response.body?.cancel();
  const challenged = response.status === 401 && /^bearer\b/iu.test(response.headers.get('www-authenticate') ?? '');
  return { challenged, resourceMetadataUrl: challenged ? extractWWWAuthenticateParams(response).resourceMetadataUrl : undefined };
}

/** Starts a fresh sign-in: earlier tokens are dropped, the client registration is kept. Returns the page to open,
 * or null when the server granted access without one. */
export async function startMcpSignIn(env: Env, connectionId: string, url: string): Promise<string | null> {
  const state = crypto.randomUUID();
  const signIn = await provider(env, connectionId, 'interactive', state);
  await signIn.invalidateCredentials('tokens');
  const { resourceMetadataUrl } = await probeMcpSignIn(url);
  const { auth } = await import('@modelcontextprotocol/client');
  const result = await auth(signIn, { serverUrl: url, ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}) });
  if (result === 'AUTHORIZED' || !signIn.authorizationUrl) return null;
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  await vault.beginMcpOAuth(connectionId, state, Date.now() + SIGN_IN_SECONDS * 1000);
  return signIn.authorizationUrl.href;
}

/** Exchanges the callback's code for tokens, then connects once to report the result and the server's identity. A
 * connection that also binds header secrets needs a project to read them from, so it is checked on its first agent call
 * instead. */
export async function completeMcpSignIn(env: Env, connection: McpConnection, code: string): Promise<{ status: Extract<McpConnectionStatus, 'ready' | 'offline' | 'failed'>; message: string | null; serverVersion: string | null }> {
  const { transport } = connection;
  if (transport.type !== 'http' && transport.type !== 'sse') throw new Error('Only Streamable HTTP and SSE plugins sign in');
  const signIn = await provider(env, connection.id, 'interactive');
  const resourceMetadataUrl = signIn.discoveryState()?.resourceMetadataUrl;
  const { auth } = await import('@modelcontextprotocol/client');
  const result = await auth(signIn, { serverUrl: transport.url, authorizationCode: code, ...(resourceMetadataUrl ? { resourceMetadataUrl: new URL(resourceMetadataUrl) } : {}) });
  if (result !== 'AUTHORIZED') throw new Error('The authorization server did not issue a token');
  if (transport.headers.length > 0) return { status: 'offline', message: 'Signed in. It connects when an agent first uses it.', serverVersion: null };
  let client: Client | undefined;
  try {
    ({ client } = await connectMcp({ type: transport.type, url: transport.url, authProvider: signIn, timeout: connection.timeoutMs }));
    await client.listTools({}, { timeout: connection.timeoutMs });
    return { status: 'ready', message: null, serverVersion: mcpServerIdentity(client) };
  } catch (error) {
    return { status: 'failed', message: (error instanceof Error ? error.message : String(error)).slice(0, 1024), serverVersion: null };
  } finally { await client?.close(); }
}

/** The page the sign-in window lands on: it tells the Plugins page to refresh, then closes itself. */
export function mcpSignInPage(title: string, detail: string, status: number): Response {
  const escaped = detail.replace(/[&<>"']/gu, character => `&#${character.charCodeAt(0)};`);
  return new Response(`<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;margin:48px;color:#161616}p{color:#5f5f5f}</style><h1>${title}</h1><p>${escaped}</p><script>window.opener?.postMessage({type:'gitspace:mcp-sign-in'},location.origin);${status === 200 ? 'window.close()' : ''}</script>`, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}
