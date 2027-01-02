// What a provider gave out, from one request to the next: in `emulate`'s store, under `emulate`'s own names, each of which
// begins with the provider's. So what one gave out is nothing to another.
import { createHash } from 'node:crypto';
import { deserializeValue, serializeValue, type Store } from '@emulators/core';
import type { PretendRequest } from './index.js';

/** A code that waits for its app, as `emulate` and `written.ts` write it; Okta's says when it was made in its own way. */
export interface Pending { redirectUri: string; codeChallenge: string | null; codeChallengeMethod: string | null; created_at?: number; createdAt?: number }
export interface Token { email: string; scopes: string[]; expiresAt: number }

const CODE_MS = 10 * 60_000;
/** Refresh tokens don't end; the oldest go. */
const REFRESH_KEPT = 200;
const NAMES = ['pendingCodes', 'refreshTokens', 'accessTokens', 'firstAuthTracker', 'tokens'] as const;

/** One of the maps, made where there is none yet. */
export function mapOf<T>(store: Store, { provider }: PretendRequest, name: (typeof NAMES)[number]): Map<string, T> {
  const key = `${provider.id}.oauth.${name}`, map = store.getData<Map<string, T>>(key) ?? new Map<string, T>();
  store.setData(key, map);
  return map;
}

/** Puts what was kept into `store`, but for codes and tokens that are over or whose person is gone. */
export function load(store: Store, request: PretendRequest): void {
  const before: Record<string, unknown> = JSON.parse(request.kept ?? '{}');
  for (const [name, value] of Object.entries(before)) if (name.startsWith(`${request.provider.id}.`)) store.setData(name, deserializeValue(value));
  const codes = mapOf<Pending>(store, request, 'pendingCodes'), tokens = mapOf<Token>(store, request, 'tokens'), access = mapOf<unknown>(store, request, 'accessTokens');
  for (const [code, { created_at, createdAt }] of codes) if ((created_at ?? createdAt ?? 0) < Date.now() - CODE_MS) codes.delete(code);
  for (const [token, { email, expiresAt }] of tokens) if (expiresAt < Date.now() || !request.people.some((person) => person.email === email)) tokens.delete(token);
  for (const token of access.keys()) if (!tokens.has(token)) access.delete(token);
}

/** What to keep after a request, with what the other providers gave out as it was. */
export function keep(store: Store, request: PretendRequest): string {
  const refresh = mapOf<unknown>(store, request, 'refreshTokens');
  for (const token of [...refresh.keys()].slice(0, -REFRESH_KEPT)) refresh.delete(token);
  const before: Record<string, unknown> = JSON.parse(request.kept ?? '{}');
  return JSON.stringify({ ...before, ...Object.fromEntries(NAMES.flatMap((name) => { const key = `${request.provider.id}.oauth.${name}`, value = store.getData(key); return value === undefined ? [] : [[key, serializeValue(value)]]; })) });
}

/** Whether a code is asked for as it was given: for the same address, by whoever holds the verifier of its challenge. */
export function provesCode({ redirectUri, codeChallenge, codeChallengeMethod }: Pending, form: URLSearchParams): boolean {
  if ((form.get('redirect_uri') ?? redirectUri) !== redirectUri) return false;
  if (codeChallenge === null) return true;
  const verifier = form.get('code_verifier') ?? '', method = (codeChallengeMethod ?? 'plain').toLowerCase();
  return method === 's256' ? createHash('sha256').update(verifier).digest('base64url') === codeChallenge : method === 'plain' && verifier === codeChallenge;
}

/** A name that is always the same for the same test person, and another at each provider. */
export const digestOf = (provider: string, id: string): string => createHash('sha256').update(`${provider}:${id}`).digest('hex');
/** A person's first name and the rest of it. */
export function nameParts(name: string): [first: string, rest: string] {
  const [first = '', ...rest] = name.split(/\s+/u);
  return [first, rest.join(' ')];
}
