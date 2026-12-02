import { describe, expect, it, vi } from 'vitest';

vi.mock('@cloudflare/sandbox', () => ({
  Sandbox: class {},
  getSandbox: vi.fn(),
}));

import worker, { type ProviderEnv } from '../src/index.js';
import { testEnv } from './env.js';

function ask(env: ProviderEnv, userId = 'user-a') {
  return worker.fetch(new Request('https://provider.test/v1/images/default', {
    method: 'POST', headers: { 'x-gitspace-user-id': userId },
  }), env);
}

describe('POST /v1/images/default', () => {
  it('answers the provider image', async () => {
    const response = await ask(testEnv());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', value: { image: 'registry.example/gitspace:1' } });
  });

  it('answers 404 PROVIDER_IMAGE_UNSET when no image is set', async () => {
    const response = await ask(testEnv({ PROVIDER_IMAGE: undefined }));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ status: 'error', error: { code: 'PROVIDER_IMAGE_UNSET' } });
  });

  it('refuses a caller that does not own the provider namespace', async () => {
    const response = await ask(testEnv(), 'user-b');
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'PROVIDER_ACCOUNT_MISMATCH' } });
  });
});
