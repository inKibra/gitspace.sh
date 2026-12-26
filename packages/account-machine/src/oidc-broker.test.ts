import { describe, expect, test } from 'bun:test';
import { openOidcTokenBroker } from './service-forward.js';

describe('openOidcTokenBroker', () => {
  test('enforces bearer requestToken, caches 15m ES256 grants, and auto-refreshes within 90s of expiry', async () => {
    let clock = 1_700_000_000_000;
    let mintCalls = 0;
    const broker = await openOidcTokenBroker({
      now: () => clock,
      async mint(workspaceId, body) {
        mintCalls += 1;
        return {
          token: `jwt-${mintCalls}-${workspaceId}`,
          jti: `jti-${mintCalls}`,
          issuer: 'https://studio.crumbco.example',
          audience: body.audience ?? `gitspace:space-api:${workspaceId}`,
          subject: `workspace:${workspaceId}:${body.subject ?? 'machine'}`,
          issuedAt: clock,
          expiresAt: clock + 15 * 60 * 1000,
          apiUrl: `https://studio.crumbco.example/api/spaces/${workspaceId}/api`,
          oidcDiscoveryUrl: `https://studio.crumbco.example/api/spaces/${workspaceId}/.well-known/openid-configuration`,
        };
      },
    });
    try {
      // 1. Missing or wrong token rejected with 401
      const noAuth = await fetch(`${broker.url}/oidc/token/ws-orders`, { method: 'POST' });
      expect(noAuth.status).toBe(401);
      const wrongAuth = await fetch(`${broker.url}/oidc/token/ws-orders`, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(wrongAuth.status).toBe(401);

      // Another workspace's bearer, and this one's for another workspace, mint nothing
      for (const [workspaceId, bearer] of [['ws-orders', 'ws-menu'], ['ws-menu', 'ws-orders']] as const) {
        const foreign = await fetch(`${broker.url}/oidc/token/${workspaceId}`, { method: 'POST', headers: { authorization: `Bearer ${broker.requestToken(bearer)}` } });
        expect(foreign.status).toBe(401);
      }
      expect(mintCalls).toBe(0);

      // 2. First authorized request mints (cache miss)
      const r1 = await fetch(`${broker.url}/oidc/token/ws-orders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${broker.requestToken('ws-orders')}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'orders-console' }),
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get('x-gitspace-oidc-cache')).toBe('miss');
      expect(await r1.json()).toMatchObject({ token: 'jwt-1-ws-orders', subject: 'workspace:ws-orders:orders-console' });
      expect(mintCalls).toBe(1);

      // 3. Second request 5 minutes later returns cached token (no extra upstream mint)
      clock += 5 * 60 * 1000;
      const r2 = await fetch(`${broker.url}/oidc/token/ws-orders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${broker.requestToken('ws-orders')}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'orders-console' }),
      });
      expect(r2.status).toBe(200);
      expect(r2.headers.get('x-gitspace-oidc-cache')).toBe('hit');
      expect(await r2.json()).toMatchObject({ token: 'jwt-1-ws-orders' });
      expect(mintCalls).toBe(1);

      // 4. At 14m (60s left < 90s refresh margin), broker automatically refreshes upstream
      clock += 9 * 60 * 1000;
      const r3 = await fetch(`${broker.url}/oidc/token/ws-orders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${broker.requestToken('ws-orders')}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'orders-console' }),
      });
      expect(r3.status).toBe(200);
      expect(r3.headers.get('x-gitspace-oidc-cache')).toBe('miss');
      expect(await r3.json()).toMatchObject({ token: 'jwt-2-ws-orders' });
      expect(mintCalls).toBe(2);
    } finally {
      await broker.close();
    }
  });
});
