// The operator Worker answers on the marketing apex, the platform site (`platform.<account>`) and its older alias
// (`api.<account>`): platform pages on the apex and marketing pages on the platform site have moved, with redirects.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';

const page = '<!doctype html><html><head><title>GitSpace</title></head><body></body></html>';
const assets: Fetcher = {
  fetch: async () => new Response(page, { headers: { 'content-type': 'text/html' } }),
  connect: () => { throw new Error('The test assets open no sockets'); },
};
const gitspace = { ...env, ASSETS: assets };
const onPrem = { ...gitspace, ACCOUNT_DOMAIN: 'account.test', SERVICE_DOMAIN: 'relay.test' };

describe('the hosts of the operator Worker', () => {
  it.each<[string, string, number, string | null]>([
    // The apex: platform pages have moved to the platform site, the operator API with its method (308).
    ['GET', 'https://gitspace.sh/operator', 301, 'https://platform.gitspace.sh/operator'],
    ['HEAD', 'https://gitspace.sh/operator/', 301, 'https://platform.gitspace.sh/operator/'],
    ['GET', 'https://gitspace.sh/operator/accounts/u-1?tab=credits', 301, 'https://platform.gitspace.sh/operator/accounts/u-1?tab=credits'],
    ['GET', 'https://gitspace.sh/v1/operator/session', 308, 'https://platform.gitspace.sh/v1/operator/session'],
    ['POST', 'https://gitspace.sh/v1/operator/invites', 308, 'https://platform.gitspace.sh/v1/operator/invites'],
    ['GET', 'https://gitspace.sh/?invite=gsi_x', 301, 'https://platform.gitspace.sh/?invite=gsi_x'],
    ['GET', 'https://gitspace.sh/v1/domains', 301, 'https://platform.gitspace.sh/v1/domains'],
    ['GET', 'https://gitspace.sh/install', 301, 'https://platform.gitspace.sh/install'],
    // The apex keeps the marketing site.
    ['GET', 'https://gitspace.sh/', 200, null],
    ['GET', 'https://gitspace.sh/?ref=x', 200, null],
    ['GET', 'https://gitspace.sh/notes', 200, null],
    ['GET', 'https://gitspace.sh/operators', 200, null],
    ['GET', 'https://gitspace.sh/health', 200, null],
    // The platform site sends the marketing pages to the apex and answers its own.
    ['GET', 'https://platform.gitspace.sh/notes', 301, 'https://gitspace.sh/notes'],
    ['GET', 'https://platform.gitspace.sh/notes/fleet-green.mp4', 301, 'https://gitspace.sh/notes/fleet-green.mp4'],
    ['GET', 'https://platform.gitspace.sh/specs', 301, 'https://gitspace.sh/specs'],
    ['GET', 'https://platform.gitspace.sh/agent-rubric', 301, 'https://gitspace.sh/agent-rubric'],
    ['GET', 'https://platform.gitspace.sh/enterprise', 301, 'https://gitspace.sh/enterprise'],
    ['GET', 'https://platform.gitspace.sh/feed.xml', 301, 'https://gitspace.sh/feed.xml'],
    ['GET', 'https://platform.gitspace.sh/', 200, null],
    ['GET', 'https://platform.gitspace.sh/?invite=gsi_x', 200, null],
    ['GET', 'https://platform.gitspace.sh/operator', 200, null],
    ['GET', 'https://platform.gitspace.sh/notesy', 200, null],
    ['GET', 'https://platform.gitspace.sh/v1/domains', 200, null],
    ['GET', 'https://platform.gitspace.sh/install', 200, null],
    ['GET', 'https://platform.gitspace.sh/v1/operator/session', 401, null],
    // The older alias and any other host are unchanged.
    ['GET', 'https://api.gitspace.sh/notes', 200, null],
    ['GET', 'https://api.gitspace.sh/?invite=gsi_x', 200, null],
    ['GET', 'https://api.gitspace.sh/v1/domains', 200, null],
    ['GET', 'https://api.gitspace.sh/v1/operator/session', 401, null],
    ['GET', 'https://account.test/operator', 200, null],
    ['GET', 'https://account.test/?invite=gsi_x', 200, null],
    ['GET', 'https://account.test/v1/domains', 200, null],
  ])('%s %s answers %i', async (method, url, status, location) => {
    const response = await worker.fetch(new Request(url, { method }), gitspace);
    expect(response.status).toBe(status);
    expect(response.headers.get('location')).toBe(location);
  });

  it.each<[string, number, string]>([
    ['https://account.test/operator', 301, 'https://platform.account.test/operator'],
    ['https://account.test/?invite=gsi_x', 301, 'https://platform.account.test/?invite=gsi_x'],
    ['https://platform.account.test/notes', 301, 'https://account.test/notes'],
  ])('an install at its own domains moves %s', async (url, status, location) => {
    const response = await worker.fetch(new Request(url), onPrem);
    expect(response.status).toBe(status);
    expect(response.headers.get('location')).toBe(location);
  });

  it.each(['https://gitspace.sh', 'https://platform.gitspace.sh'])('answers account recovery on %s', async (origin) => {
    const preflight = await worker.fetch(new Request(`${origin}/v1/accounts/recover`, { method: 'OPTIONS' }), gitspace);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    const response = await worker.fetch(new Request(`${origin}/v1/accounts/recover`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), gitspace);
    expect(response.status).toBe(400);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(await response.json()).toMatchObject({ status: 'error', error: { code: 'INVALID_RECOVERY' } });
  });

  it('names the install\'s domains on the platform site and in the pages of either host', async () => {
    expect(await (await worker.fetch(new Request('https://platform.gitspace.sh/v1/domains'), gitspace)).json()).toEqual({ account: 'gitspace.sh', service: 'gssh.dev' });
    for (const url of ['https://gitspace.sh/', 'https://platform.gitspace.sh/']) {
      expect(await (await worker.fetch(new Request(url), gitspace)).text()).toContain('<meta name="gitspace-domains" content="{&quot;account&quot;:&quot;gitspace.sh&quot;,&quot;service&quot;:&quot;gssh.dev&quot;}">');
    }
  });

  it('answers /install with a script that names the account installer and fails', async () => {
    const response = await worker.fetch(new Request('https://platform.gitspace.sh/install'), gitspace);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const script = await response.text();
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain('Settings > Machines > Add a computer');
    expect(script).toContain('  curl -fsSL https://<handle>.gitspace.sh/install | sh -s -- --pair <token>\n');
    expect(script.endsWith('\nexit 1\n')).toBe(true);
  });
});
