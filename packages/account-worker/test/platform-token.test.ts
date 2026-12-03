import { env } from 'cloudflare:test';
import { describe, expect, test } from 'vitest';
import worker from '../src/index.js';

const routes = [
  { name: 'storage', url: 'https://tenant.test/__platform/storage', method: 'POST' },
  { name: 'objects', url: 'https://tenant.test/__platform/objects/users/missing', method: 'GET' },
];

function call(route: { url: string; method: string }, bound: Env, authorization: string | null): Promise<Response> {
  const headers = new Headers();
  if (authorization !== null) headers.set('authorization', authorization);
  return worker.fetch(new Request(route.url, { method: route.method, headers, body: route.method === 'POST' ? '{}' : undefined }), bound);
}

function unbound(): Env {
  const copy: Env = { ...env };
  Reflect.deleteProperty(copy, 'PLATFORM_TOKEN');
  return copy;
}

describe.each(routes)('platform $name route', (route) => {
  // With no token the account runs under the direct host, which has no inbound platform routes.
  test('an unset token answers `Bearer undefined`, an empty bearer and no header as not found', async () => {
    for (const authorization of ['Bearer undefined', 'Bearer ', '', null]) {
      expect((await call(route, unbound(), authorization)).status).toBe(404);
    }
  });

  test('an empty token answers `Bearer ` and an empty header as not found', async () => {
    const empty: Env = { ...env, PLATFORM_TOKEN: '' };
    for (const authorization of ['Bearer ', '', 'Bearer undefined']) {
      expect((await call(route, empty, authorization)).status).toBe(404);
    }
  });

  test('a bound token admits its bearer and refuses another', async () => {
    const bound: Env = { ...env, PLATFORM_TOKEN: 'platform-token-fixture' };
    expect((await call(route, bound, 'Bearer platform-token-fixture')).status).not.toBe(401);
    expect((await call(route, bound, 'Bearer platform-token-fixturf')).status).toBe(401);
    expect((await call(route, bound, 'Bearer platform-token-fixture-longer')).status).toBe(401);
  });
});
