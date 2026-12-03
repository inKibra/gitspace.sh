import { describe, expect, mock, test } from 'bun:test';

const SITE_BODY = 'built docs site';
mock.module('spiceflow/cloudflare-entrypoint', () => ({
  handler: async (request: Request) =>
    new Response(SITE_BODY, { headers: { 'x-site-path': new URL(request.url).pathname } }),
}));

// The site entry resolves `virtual:app-entry`, which exists only inside the Vite
// build, so the worker is imported after the entry is mocked.
const { default: worker } = await import('./worker');

describe('docs worker', () => {
  test.each([
    ['https://gitspace.sh/docs', 'https://docs.gitspace.sh/'],
    ['https://gitspace.sh/docs/', 'https://docs.gitspace.sh/'],
    ['https://gitspace.sh/docs/getting-started', 'https://docs.gitspace.sh/getting-started'],
    ['https://gitspace.sh/docs/a/b?x=1', 'https://docs.gitspace.sh/a/b?x=1'],
    ['https://gitspace.sh/docs?x=1', 'https://docs.gitspace.sh/?x=1'],
    ['https://gitspace.sh/docs/docs.zip', 'https://docs.gitspace.sh/docs.zip'],
  ])('apex %s moves permanently to %s', async (from, to) => {
    const response = await worker.fetch(new Request(from));
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe(to);
  });

  test.each(['https://gitspace.sh/docs.zip', 'https://gitspace.sh/docsanything', 'https://gitspace.sh/'])(
    'apex %s is not a docs path',
    async (url) => {
      const response = await worker.fetch(new Request(url));
      expect(response.status).toBe(404);
      expect(await response.text()).not.toBe(SITE_BODY);
    },
  );

  test.each([
    ['https://docs.gitspace.sh/', '/'],
    ['https://docs.gitspace.sh/getting-started', '/getting-started'],
    ['https://docs.gitspace.sh/docs.zip', '/docs.zip'],
    ['https://docs.gitspace.sh/docs/getting-started', '/docs/getting-started'],
    ['http://localhost:4317/getting-started', '/getting-started'],
  ])('%s is served by the site', async (url, path) => {
    const response = await worker.fetch(new Request(url));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SITE_BODY);
    expect(response.headers.get('x-site-path')).toBe(path);
  });
});
