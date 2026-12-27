import { expect, test } from 'bun:test';
import { credentialProtocolBase64 } from '../src/credential-vault.js';
import { signServiceAssertion, stripGitSpaceCredentials, verifyServiceAssertion } from '../src/service-access.js';

test('service assertions bind tenant, exact host, machine, caller, method, target, and expiry', async () => {
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const publicKey = credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  const now = Date.now();
  const body = { version: 1 as const, accountId: 'account-a', hostname: 'web--space--test-srv.gssh.dev', machineId: 'machine-a', caller: { kind: 'device' as const, accountId: 'account-a', deviceId: 'machine-b' }, method: 'POST', target: '/private?q=1', issuedAt: now, expiresAt: now + 30_000, nonce: crypto.randomUUID() };
  const header = await signServiceAssertion(body, keys.privateKey);
  const input = { header, publicKey, accountId: body.accountId, hostname: body.hostname, machineId: body.machineId, method: body.method, target: body.target, now };
  expect(verifyServiceAssertion(input)?.caller).toEqual(body.caller);
  for (const change of [{ accountId: 'account-b' }, { hostname: 'other--space--test-srv.gssh.dev' }, { machineId: 'machine-b' }, { method: 'GET' }, { target: '/private?q=2' }, { now: now + 30_000 }]) expect(verifyServiceAssertion({ ...input, ...change })).toBeNull();
  const wrongCaller = await signServiceAssertion({ ...body, caller: { ...body.caller, accountId: 'account-b' } }, keys.privateKey);
  expect(verifyServiceAssertion({ ...input, header: wrongCaller })).toBeNull();
});

test('an app never sees GitSpace\'s cookies on its address, a tab\'s or a frame\'s', () => {
  const cookies = ['__Host-gitspace-service', '__Host-gitspace-service-state', '__Host-gitspace-service-frame', '__Host-gitspace-service-frame-state', '__Host-gitspace-service-share'].map(name => `${name}=secret`);
  const mixed = new Headers({ cookie: ['app_session=ok', ...cookies, 'theme=dark'].join('; ') });
  stripGitSpaceCredentials(mixed);
  expect(mixed.get('cookie')).toBe('app_session=ok; theme=dark');
  const alone = new Headers({ cookie: cookies.join('; ') });
  stripGitSpaceCredentials(alone);
  expect(alone.has('cookie')).toBe(false);
});
