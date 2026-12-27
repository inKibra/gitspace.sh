import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { scriptUploadMetadata } from '../src/deployer.js';
import worker from '../src/index.js';

const raw = 'From: sam@example.com\r\nSubject: Rye\r\n\r\nTwo loaves, please.';

/** The platform with every team answering `answer`, and what the teams were handed. */
function platform(answer: () => Response = () => Response.json({ rejected: null })) {
  const handed: { script: string; url: URL; authorization: string | null; body: string }[] = [];
  const DISPATCHER: Pick<DispatchNamespace, 'get'> = { get: script => ({
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      handed.push({ script, url: new URL(request.url), authorization: request.headers.get('authorization'), body: await request.text() });
      return answer();
    },
    connect() { throw new Error('unused'); },
  }) };
  return { bindings: { ...env, MAIL_DOMAIN: 'mail.example', DISPATCHER }, handed };
}
async function team(): Promise<string> {
  const name = `bakery-${crypto.randomUUID().slice(0, 8)}`;
  await env.DEPLOYMENTS.getByName(name).configure(btoa('k'.repeat(32)), `gsp-relay-${name}`);
  return name;
}
async function receive(to: string, bindings: Env): Promise<string | null> {
  let rejected: string | null = null;
  const body = new Response(raw).body;
  if (!body) throw new Error('A message has a body');
  await worker.email({
    from: 'sam@example.com', to, raw: body, rawSize: raw.length, headers: new Headers(),
    setReject(reason: string) { rejected = reason; },
    async forward() { throw new Error('unused'); }, async reply() { throw new Error('unused'); },
  }, bindings);
  return rejected;
}

describe('mail for a team', () => {
  it('goes to the team its address names, whole and with the platform’s token', async () => {
    const bakery = await team(), { bindings, handed } = platform();
    expect(await receive(`Orders-7f2a.${bakery}+rye@Mail.example`, bindings)).toBeNull();
    expect(handed).toEqual([{ script: `${env.DISPATCH_NAMESPACE}-tenant-${bakery}`, url: expect.any(URL), authorization: `Bearer ${await env.DEPLOYMENTS.getByName(bakery).providerToken()}`, body: raw }]);
    expect(handed[0]?.url.pathname).toBe('/__platform/mail');
    expect(Object.fromEntries(handed[0]?.url.searchParams ?? [])).toEqual({ from: 'sam@example.com', to: `Orders-7f2a.${bakery}+rye@Mail.example`, size: String(raw.length) });
  });

  it('is refused for no team’s address, and as the team refuses it', async () => {
    const bakery = await team(), { bindings, handed } = platform(() => Response.json({ rejected: 'Mailbox is closed' }));
    for (const to of [`orders@mail.example`, `${bakery}@mail.example`, `orders.nobody-here@mail.example`, `orders.${bakery}@elsewhere.example`]) expect(await receive(to, bindings), to).toBe('Unknown recipient');
    expect(handed).toEqual([]);
    expect(await receive(`orders.${bakery}@mail.example`, bindings)).toBe('Mailbox is closed');
    expect(await receive(`orders.${bakery}@mail.example`, { ...bindings, MAIL_DOMAIN: undefined })).toBe('Unknown recipient');
  });

  it('is tried again by its sender when the team cannot take it now', async () => {
    const bakery = await team(), { bindings } = platform(() => new Response('restarting', { status: 503 }));
    await expect(receive(`orders.${bakery}@mail.example`, bindings)).rejects.toThrow('503');
  });

  it('is on for the accounts deployed while the platform has a mail domain', () => {
    const bound = (mailDomain: string | undefined) => scriptUploadMetadata({
      mainModule: 'worker.mjs', compatibilityDate: '2026-08-27', compatibilityFlags: [], durableObjects: [], migrations: [], resources: [{ name: 'INBOUND_MAIL_DOMAIN', source: 'mail-domain' }],
    }, null, [], {
      id: 'bakery', accountId: 'u-bakery', rootPublicKey: 'key', blobBucket: 'bucket', platformUrl: 'https://platform.test', platformService: 'platform', token: 'token',
      publicAssetsService: 'assets', releaseChannelService: 'channel', domains: { account: 'account.test', service: 'relay.test' }, mailDomain,
    }).bindings;
    expect(bound('mail.example')).toEqual([{ type: 'plain_text', name: 'INBOUND_MAIL_DOMAIN', text: 'mail.example' }]);
    expect(bound(undefined)).toEqual([]);
  });
});
