import { z } from 'zod';
import { ed25519 } from '@noble/curves/ed25519.js';
import { credentialProtocolBase64 } from './credential-vault.js';
import { API_KEY_PREFIX } from './device-grant.js';
const GITSPACE_BEARER = new RegExp(`^Bearer\\s+${API_KEY_PREFIX}`, 'iu');

/** GitSpace's cookies on a service's address: the login of a tab, the login of a frame inside GitSpace, the state each
 * is approved with, and a share's visit. */
export const SERVICE_COOKIE = '__Host-gitspace-service';
export const SERVICE_STATE_COOKIE = '__Host-gitspace-service-state';
export const SERVICE_FRAME_COOKIE = '__Host-gitspace-service-frame';
export const SERVICE_FRAME_STATE_COOKIE = '__Host-gitspace-service-frame-state';
export const SERVICE_SHARE_COOKIE = '__Host-gitspace-service-share';
const SERVICE_COOKIES: ReadonlySet<string> = new Set([SERVICE_COOKIE, SERVICE_STATE_COOKIE, SERVICE_FRAME_COOKIE, SERVICE_FRAME_STATE_COOKIE, SERVICE_SHARE_COOKIE]);

/** Remove platform credentials without destroying the service application's login. */
export function stripGitSpaceCredentials(headers: Headers): void {
  const authorization = headers.get('authorization');
  if (authorization && (/^GitSpace(?:\s|$)/iu.test(authorization) || GITSPACE_BEARER.test(authorization))) headers.delete('authorization');
  const cookies = headers.get('cookie');
  if (cookies === null) return;
  const retained = cookies.split(';').map(cookie => cookie.trim()).filter(cookie => cookie && !SERVICE_COOKIES.has(cookie.split('=', 1)[0] ?? ''));
  if (retained.length) headers.set('cookie', retained.join('; '));
  else headers.delete('cookie');
}

export const SERVICE_ASSERTION_HEADER = 'x-gitspace-service-assertion';
/** Authenticated loopback transport metadata; never forwarded to the application. */
export const SERVICE_FORWARD_ORIGIN_HEADER = 'x-gitspace-forward-origin';
export const ServiceCallerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cloud'), accountId: z.string().min(1), projectId: z.string().min(1), workspaceId: z.string().min(1) }),
  z.object({ kind: z.literal('device'), accountId: z.string().min(1), deviceId: z.string().min(1) }),
  /** A signed caller admitted on a declared route of a workspace URL by a credential that workspace registered. */
  z.object({ kind: z.literal('ingress'), accountId: z.string().min(1), workspaceId: z.string().min(1), credential: z.enum(['oidc', 'jwt', 'bearer', 'managed']) }),
]);
export type ServiceCaller = z.infer<typeof ServiceCallerSchema>;
export const ServiceAssertionBodySchema = z.object({
  version: z.literal(1), accountId: z.string().min(1), hostname: z.string().min(1), machineId: z.string().min(1),
  caller: ServiceCallerSchema, method: z.string().min(1), target: z.string().startsWith('/'),
  issuedAt: z.number().int(), expiresAt: z.number().int(), nonce: z.string().uuid(),
});
export type ServiceAssertionBody = z.infer<typeof ServiceAssertionBodySchema>;
const AssertionSchema = z.object({ body: ServiceAssertionBodySchema, signature: z.string() });
export function serviceAssertionPayload(body: ServiceAssertionBody): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(ServiceAssertionBodySchema.parse(body)));
}
export async function signServiceAssertion(body: ServiceAssertionBody, key: CryptoKey): Promise<string> {
  const parsed = ServiceAssertionBodySchema.parse(body);
  const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', key, Uint8Array.from(serviceAssertionPayload(parsed))));
  return credentialProtocolBase64.encode(new TextEncoder().encode(JSON.stringify({ body: parsed, signature: credentialProtocolBase64.encode(signature) })));
}
export function verifyServiceAssertion(input: { header: string | null; publicKey: string; accountId: string; machineId: string; hostname: string; method: string; target: string; now?: number }): ServiceAssertionBody | null {
  try {
    if (!input.header) return null;
    const parsed = AssertionSchema.safeParse(JSON.parse(new TextDecoder().decode(credentialProtocolBase64.decode(input.header))));
    if (!parsed.success) return null;
    const { body, signature } = parsed.data;
    const now = input.now ?? Date.now();
    if (body.accountId !== input.accountId || body.caller.accountId !== input.accountId || body.machineId !== input.machineId || body.hostname !== input.hostname || body.method !== input.method || body.target !== input.target || body.issuedAt > now + 5000 || body.expiresAt <= now || body.expiresAt - body.issuedAt > 60_000) return null;
    return ed25519.verify(credentialProtocolBase64.decode(signature), serviceAssertionPayload(body), credentialProtocolBase64.decode(input.publicKey)) ? body : null;
  } catch { return null; }
}

/** `route`: one path of the service, open to everybody until it is ended, as for a webhook's sender. */
export const SERVICE_SHARE_MODES = ['public', 'link', 'github', 'route'] as const;
export const ServiceShareModeSchema = z.enum(SERVICE_SHARE_MODES);
export type ServiceShareMode = z.infer<typeof ServiceShareModeSchema>;
/** Hard upper bounds for service share leases. Public open leases are strictly short-lived. */
export const SERVICE_SHARE_MAX_PUBLIC_TTL_S = 4 * 60 * 60;
export const SERVICE_SHARE_DEFAULT_PUBLIC_TTL_S = 60 * 60;
export const SERVICE_SHARE_MAX_LINK_TTL_S = 7 * 24 * 60 * 60;
export const SERVICE_SHARE_DEFAULT_LINK_TTL_S = 24 * 60 * 60;
export const SERVICE_SHARE_MAX_GITHUB_TTL_S = 7 * 24 * 60 * 60;

export const ServiceShareViewSchema = z.object({
  id: z.string().min(1),
  hostname: z.string().min(1),
  mode: ServiceShareModeSchema,
  createdAt: z.string().datetime(),
  createdBy: z.string().min(1),
  createdByName: z.string().min(1),
  /** Whether the reader may end it: they made it, or may share a service outside the team. */
  revocable: z.boolean(),
  expiresAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable(),
  repositories: z.array(z.string().min(1)),
  label: z.string().max(120).nullable(),
  /** The one path a `route` share opens, exact or ending in `/*`; null for the others, which open the whole service. */
  path: z.string().nullable(),
  /** Direct URL for public/github/route shares; one-time redemption URL returned only when a link share is created. */
  shareUrl: z.string().url().nullable(),
}).strict();
export type ServiceShareView = z.infer<typeof ServiceShareViewSchema>;

export const ServiceSharesViewSchema = z.object({
  hostname: z.string().min(1),
  url: z.string().url(),
  repositories: z.array(z.string().min(1)),
  shares: z.array(ServiceShareViewSchema),
  /** Why the reader may not make each kind of share; null where they may. */
  refusals: z.object({ public: z.string().nullable(), link: z.string().nullable(), github: z.string().nullable(), route: z.string().nullable() }).strict(),
}).strict();
export type ServiceSharesView = z.infer<typeof ServiceSharesViewSchema>;

export const CreateServiceShareResultSchema = z.object({
  share: ServiceShareViewSchema,
  view: ServiceSharesViewSchema,
}).strict();
export type CreateServiceShareResult = z.infer<typeof CreateServiceShareResultSchema>;
