import { describe, expect, it, spyOn } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createServer } from 'node:http';
import { createServerClock, SIGNED_REQUEST_MAX_AGE_MS, signedControlRequestSchema, verifySignedControlRequest, type DeploymentStatus, type SignedControlRequest } from '@gitspace/protocol';
import { CloudDataCheckpointBlobStore, CloudSpaceCheckpointAuthority } from '../src/cloud-space-authority.js';

it('signs each control operation with the enrolled machine key', async () => {
  const privateKey = new Uint8Array(32).fill(5);
  const requests: unknown[] = [];
  const authority = new CloudSpaceCheckpointAuthority({
    baseUrl: 'https://control.example',
    userId: 'user-a',
    machineId: 'machine-a',
    signingPrivateKey: privateKey,
    fetcher: (async (input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ status: 'ok', value: null });
    }) as typeof fetch,
  });
  expect(await authority.getProject('project-a')).toBeNull();
  const request = signedControlRequestSchema.parse(requests[0]);
  expect(request.operation).toBe('project.get');
  expect(request.payload).toMatchObject({ projectId: 'project-a' });
  expect(verifySignedControlRequest(request, ed25519.getPublicKey(privateKey))).toBe(true);
});

it('asks for secrets as the person and through the channel each use names, naming no one for the account’s own run', async () => {
  const payloads: unknown[] = [];
  const authority = new CloudSpaceCheckpointAuthority({
    baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a', signingPrivateKey: new Uint8Array(32).fill(5),
    fetcher: (async (_input, init) => {
      payloads.push(signedControlRequestSchema.parse(JSON.parse(String(init?.body))).payload);
      return Response.json({ status: 'ok', value: {} });
    }) as typeof fetch,
  });
  await authority.materializeProjectSecrets('project-a', ['TOKEN'], 'space-a', { principalId: 'p-rina', channel: 'connection', team: false, purpose: 'Orchard' });
  await authority.materializeProjectSecrets('project-a', ['TOKEN'], null, { principalId: null, channel: 'script', purpose: 'machine/prepare' });
  expect(payloads).toEqual([
    { projectId: 'project-a', names: ['TOKEN'], workspaceId: 'space-a', principalId: 'p-rina', channel: 'connection', team: false, purpose: 'Orchard' },
    { projectId: 'project-a', names: ['TOKEN'], workspaceId: null, channel: 'script', purpose: 'machine/prepare' },
  ]);
});

describe('interrupted release acknowledgement', () => {
  it.each(['applied', 'wrong-worker', 'partial-selection', 'failed'] as const)('reconciles a lost response only for a confirmed release: %s', async (outcome) => {
    const sha = 'release-after-worker-swap';
    const status: DeploymentStatus = {
      launch: null, defaultRelease: null, canonical: null, desired: { worker: sha, machine: outcome === 'partial-selection' ? null : sha, frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: outcome === 'wrong-worker' ? 'previous' : sha, version: sha }, machines: {} },
      releases: [{
        sha, label: sha, source: { kind: 'workspace', workspaceId: 'space-a', commit: 'a'.repeat(40), uncommittedFiles: 0 }, builtBy: 'machine-a', createdAt: new Date().toISOString(),
        artifacts: { worker: null, machine: null, frontend: null }, worker: null,
        status: { worker: outcome === 'failed' ? 'failed' : 'applied', frontend: 'skipped', machines: {} },
        error: outcome === 'failed' ? 'Worker health check failed' : null,
      }],
    };
    let mutations = 0;
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const signed = signedControlRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
      if (signed.operation === 'deploy.launch') {
        mutations++;
        request.socket.destroy();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ status: 'ok', value: status }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const authority = new CloudSpaceCheckpointAuthority({
      baseUrl: `http://127.0.0.1:${address.port}`, userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
    });
    try {
      const launched = authority.launchRelease(sha, ['worker', 'machine']);
      if (outcome === 'applied') {
        expect(await launched).toMatchObject({ record: { sha, status: { worker: 'applied' } }, desired: { worker: sha, machine: sha } });
      } else {
        await expect(launched).rejects.toThrow();
      }
      expect(mutations).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it('reads the account\'s deployment status as one, refusing an answer whose release records are malformed', async () => {
  const authority = new CloudSpaceCheckpointAuthority({
    baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a', signingPrivateKey: new Uint8Array(32).fill(5),
    fetcher: Object.assign(async () => Response.json({ status: 'ok', value: {
      launch: null, defaultRelease: null, canonical: null, desired: { worker: null, machine: 'release-a', frontend: null, updatedAt: new Date().toISOString() },
      current: { worker: { sha: null, version: null }, machines: {} },
      releases: [{ sha: 'release-a', status: 'failed' }],
    } }), { preconnect: fetch.preconnect }),
  });
  await expect(authority.deploymentStatus()).rejects.toThrow();
});

describe('cloud application data store', () => {
  it('reuses persisted bytes across store instances with authenticated metadata and verifies downloads', async () => {
    const privateKey = new Uint8Array(32).fill(5);
    const objects = new Map<string, Uint8Array>();
    const operations: string[] = [];
    const options = {
      baseUrl: 'https://control.example',
      userId: 'user-a',
      machineId: 'machine-a',
      signingPrivateKey: privateKey,
      fetcher: (async (input, init) => {
        const encoded = new Headers(init?.headers).get('x-gitspace-control')!;
        const signed = signedControlRequestSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString()));
        expect(verifySignedControlRequest(signed, ed25519.getPublicKey(privateKey))).toBe(true);
        operations.push(signed.operation);
        const key = new URL(String(input)).pathname.replace('/v1/data/', '');
        if (init?.method === 'HEAD') {
          const stored = objects.get(key);
          expect(signed.operation).toBe('data.head');
          expect(signed.payload).toEqual({
            key,
            hash: `sha256:${new Bun.CryptoHasher('sha256').update(new TextEncoder().encode('agent-state')).digest('hex')}`,
          });
          return new Response(null, stored ? { status: 200, headers: {
            'x-gitspace-sha256': `sha256:${new Bun.CryptoHasher('sha256').update(stored).digest('hex')}`,
            'content-length': String(stored.byteLength),
          } } : { status: 404 });
        }
        if (init?.method === 'PUT') {
          objects.set(key, new Uint8Array(await new Response(init.body).arrayBuffer()));
          return new Response(null, { status: 201 });
        }
        const bytes = objects.get(key);
        return bytes ? new Response(new Uint8Array(bytes), { headers: { 'x-gitspace-sha256': `sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`, 'content-length': String(bytes.byteLength) } }) : new Response(null, { status: 404 });
      }) as typeof fetch,
    };
    const store = new CloudDataCheckpointBlobStore(options);
    const bytes = new TextEncoder().encode('agent-state');
    const hash = await store.put('projects/project-a/state.bin', bytes);
    expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(await store.get('projects/project-a/state.bin', hash)).toEqual(bytes);
    expect(await new CloudDataCheckpointBlobStore(options).put('projects/project-a/state.bin', bytes)).toBe(hash);
    expect(operations).toEqual(['data.head', 'data.put', 'data.get', 'data.head']);
  });

  it('retains bounded server download errors and safe request correlation in release-report messages', async () => {
    const key = 'releases/native/machine.manifest.json';
    const cfRay = 'a123456789abcdef-SJC';
    let requestId = '';
    let signedHeader = '';
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        signedHeader = new Headers(init?.headers).get('x-gitspace-control')!;
        requestId = JSON.parse(Buffer.from(signedHeader, 'base64url').toString()).nonce;
        return Response.json({
          status: 'error',
          error: { code: 'BAD_REQUEST', message: 'Application object request is invalid', authorization: signedHeader, stack: 'private stack' },
        }, { status: 400, headers: { 'cf-ray': cfRay, 'set-cookie': 'secret-cookie' } });
      }) as typeof fetch,
    });
    const failure = await store.get(key).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'DATA_GET_FAILED',
      details: { key, status: 400, code: 'BAD_REQUEST', message: 'Application object request is invalid', machineId: 'machine-a', operation: 'data.get', requestId, cfRay },
    });
    // Release acknowledgement retains Error.message, not the structured details.
    const message = (failure as Error).message;
    for (const context of [key, '400', 'BAD_REQUEST', 'Application object request is invalid', 'machine-a', 'data.get', requestId, cfRay]) {
      expect(message).toContain(context);
    }
    const diagnostic = JSON.stringify(failure);
    for (const secret of [signedHeader, 'private stack', 'secret-cookie']) {
      expect(diagnostic).not.toContain(secret);
      expect(message).not.toContain(secret);
    }
  });

  it('retains HTTP download failures without retaining oversized bodies or untrusted ray headers', async () => {
    let canceled = false;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: Object.assign(async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new TextEncoder().encode('private-response'.repeat(1_000))); },
        cancel() { canceled = true; },
      }), { status: 400, headers: { 'cf-ray': 'secret-token' } }), { preconnect: fetch.preconnect }),
    });
    const failure = await store.get('releases/native/machine.manifest.json').catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'DATA_GET_FAILED', details: { status: 400, operation: 'data.get' } });
    expect(canceled).toBe(true);
    for (const secret of ['private-response', 'secret-token']) {
      expect(JSON.stringify(failure)).not.toContain(secret);
      expect((failure as Error).message).not.toContain(secret);
    }
  });

  it('recovers a stored upload whose response connection was lost, without replaying its signature', async () => {
    const privateKey = new Uint8Array(32).fill(5);
    const nonces = new Set<string>();
    let stored: Buffer | null = null;
    let uploadsReceived = 0;
    const server = createServer(async (request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, stored ? { 'x-gitspace-sha256': `sha256:${new Bun.CryptoHasher('sha256').update(stored).digest('hex')}`, 'content-length': String(stored.byteLength) } : {}).end(stored);
        return;
      }
      const signed = signedControlRequestSchema.parse(JSON.parse(Buffer.from(String(request.headers['x-gitspace-control']), 'base64url').toString()));
      if (!verifySignedControlRequest(signed, ed25519.getPublicKey(privateKey)) || nonces.has(signed.nonce)) {
        response.writeHead(403).end();
        return;
      }
      nonces.add(signed.nonce);
      if (request.method === 'HEAD') {
        if (signed.operation !== 'data.head') { response.writeHead(403).end(); return; }
        response.writeHead(stored ? 200 : 404, stored ? {
          'x-gitspace-sha256': `sha256:${new Bun.CryptoHasher('sha256').update(stored).digest('hex')}`,
          'content-length': String(stored.byteLength),
        } : {}).end();
        return;
      }
      uploadsReceived++;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      if (stored === null) {
        stored = bytes;
        request.socket.destroy();
        return;
      }
      response.writeHead(stored.equals(bytes) ? 204 : 409).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: `http://127.0.0.1:${address.port}`,
      userId: 'user-a',
      machineId: 'machine-a',
      signingPrivateKey: privateKey,
    });
    const records: Record<string, unknown>[] = [];
    const capture = (line: unknown) => { records.push(JSON.parse(String(line))); };
    const info = spyOn(console, 'info').mockImplementation(capture);
    const error = spyOn(console, 'error').mockImplementation(capture);
    try {
      const bytes = new Uint8Array(32_768).fill(7);
      const hash = await store.put('objects/recovered', bytes);
      expect(await store.get('objects/recovered', hash)).toEqual(bytes);
      expect(nonces.size).toBe(3);
      expect(uploadsReceived).toBe(1);
      const uploads = records.filter((record) => record.operation === 'data.put' || record.operation === 'data.head');
      const failed = uploads.find((record) => record.operation === 'data.put' && record.outcome === 'failure')!;
      const completed = uploads.find((record) => record.operation === 'data.head' && record.attempt === 2 && record.outcome === 'success')!;
      expect(failed).toMatchObject({ attempt: 1, stage: 'before-headers' });
      expect(completed).toMatchObject({ attempt: 2, stage: 'complete' });
      expect(new Set(uploads.map((record) => record.uploadId)).size).toBe(1);
      for (const record of uploads) {
        expect(record).toMatchObject({
          objectKey: 'objects/recovered', byteCount: bytes.byteLength, maxAttempts: 10,
          targetOrigin: `http://127.0.0.1:${address.port}`,
        });
      }
      expect(failed.elapsedMs).toBeGreaterThan(0);
      expect(failed.responseHeadersMs).toBeUndefined();
      expect(completed.responseHeadersMs).toBeGreaterThanOrEqual(0);
      if (typeof completed.elapsedMs !== 'number') throw new Error('Expected numeric elapsed time');
      expect(completed.responseHeadersMs).toBeLessThanOrEqual(completed.elapsedMs);
      expect(completed.status).toBe(200);
    } finally {
      info.mockRestore();
      error.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(['success', 'exhausted'] as const)('retries temporary PUT failures through the tenth cycle: %s', async (outcome) => {
    const nonces = new Set<string>();
    let puts = 0;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        const signed = JSON.parse(Buffer.from(new Headers(init?.headers).get('x-gitspace-control')!, 'base64url').toString());
        if (nonces.has(signed.nonce)) return new Response(null, { status: 403 });
        nonces.add(signed.nonce);
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        puts++;
        return new Response(null, { status: puts < 10 ? 503 : outcome === 'success' ? 201 : 429 });
      }) as typeof fetch,
    });
    const bytes = new TextEncoder().encode('retry unchanged content');
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    try {
      const pending = store.put('objects/retry', bytes);
      if (outcome === 'success') {
        expect(await pending).toBe(`sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`);
      } else {
        await expect(pending).rejects.toMatchObject({ code: 'DATA_PUT_FAILED', details: { status: 429 } });
      }
      expect(puts).toBe(10);
      expect(nonces.size).toBe(20);
      expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000, 5_000]);
    } finally { sleep.mockRestore(); }
  });

  it('does not retry an immutable object conflict', async () => {
    const status = 409;
    let requests = 0;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        requests += 1;
        return new Response(null, { status });
      }) as typeof fetch,
    });
    await expect(store.put('objects/rejected', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'DATA_PUT_FAILED', details: { status },
    });
    expect(requests).toBe(1);
  });

  it('surfaces bounded structured size errors without retrying permanent rejections', async () => {
    let requests = 0;
    const size = 64 * 1024 * 1024 + 1;
    const maxBytes = 64 * 1024 * 1024;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        requests += 1;
        return Response.json({
          status: 'error',
          error: {
            code: 'OBJECT_TOO_LARGE', message: `Application object size ${size} bytes exceeds the maximum ${maxBytes} bytes`,
            size, maxBytes, stack: 'internal stack must not be retained', status: 503, key: 'untrusted',
          },
        }, { status: 413 });
      }) as typeof fetch,
    });
    const failure = await store.put('objects/too-large', new Uint8Array([1])).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'DATA_PUT_FAILED',
      message: expect.stringContaining(`OBJECT_TOO_LARGE: Application object size ${size} bytes exceeds the maximum ${maxBytes} bytes`),
    });
    expect(failure).toHaveProperty('details', {
      key: 'objects/too-large', status: 413, code: 'OBJECT_TOO_LARGE',
      message: `Application object size ${size} bytes exceeds the maximum ${maxBytes} bytes`, size, maxBytes,
    });
    expect(requests).toBe(1);
  });

  it('preserves body-length rejection details without retrying', async () => {
    const status = 400;
    const error = { code: 'OBJECT_BODY_LENGTH_MISMATCH', message: 'Body length does not match', size: 2, declaredSize: 1 };
    let requests = 0;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        requests += 1;
        return Response.json({ status: 'error', error }, { status });
      }) as typeof fetch,
    });
    await expect(store.put('objects/rejected', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'DATA_PUT_FAILED', message: expect.stringContaining(error.message),
      details: { ...error, key: 'objects/rejected', status },
    });
    expect(requests).toBe(1);
  });

  it.each([
    ['malformed JSON', '{'],
    ['invalid error fields', JSON.stringify({ status: 'error', error: { code: 'OBJECT_TOO_LARGE', message: 42 } })],
    ['oversized message', JSON.stringify({ status: 'error', error: { code: 'OBJECT_TOO_LARGE', message: 'x'.repeat(1_025) } })],
  ])('retains HTTP failure semantics for %s', async (_name, body) => {
    let requests = 0;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        requests += 1;
        return new Response(body, { status: 413 });
      }) as typeof fetch,
    });
    await expect(store.put('objects/rejected', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'DATA_PUT_FAILED',
      details: { key: 'objects/rejected', status: 413 },
    });
    expect(requests).toBe(1);
  });

  it.each(['1', '8193'])('bounds and cancels an oversized error stream with declared length %s', async (contentLength) => {
    let requests = 0;
    let canceled = false;
    let pulls = 0;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        requests += 1;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(1_024).fill(32));
          },
          cancel() { canceled = true; },
        }), { status: 413, headers: { 'content-length': contentLength } });
      }) as typeof fetch,
    });
    await expect(store.put('objects/rejected', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'DATA_PUT_FAILED', details: { key: 'objects/rejected', status: 413 },
    });
    expect(requests).toBe(1);
    expect(canceled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(10);
  });

  it('retains a permanent HTTP failure when reading its error body fails with a retryable transport error', async () => {
    let requests = 0;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        requests += 1;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' })); },
        }), { status: 413 });
      }) as typeof fetch,
    });
    await expect(store.put('objects/rejected', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'DATA_PUT_FAILED', details: { key: 'objects/rejected', status: 413 },
    });
    expect(requests).toBe(1);
  });

  it('does not wait indefinitely for a stalled error body or its cancellation', async () => {
    let requests = 0;
    let canceled = false;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        requests += 1;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
          cancel() {
            canceled = true;
            return new Promise<void>(() => {});
          },
        }), { status: 413 });
      }) as typeof fetch,
    });
    await expect(store.put('objects/rejected', new Uint8Array([1]))).rejects.toMatchObject({
      code: 'DATA_PUT_FAILED', details: { key: 'objects/rejected', status: 413 },
    });
    expect(requests).toBe(1);
    expect(canceled).toBe(true);
  }, 5_000);

  it.each(['hash', 'length', 'missing hash', 'missing length'] as const)(
    'refuses existing objects with %s metadata without overwriting them',
    async (fault) => {
      const bytes = new Uint8Array([1, 2]);
      const hash = `sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`;
      const headers = new Headers({ 'x-gitspace-sha256': hash, 'content-length': '2' });
      if (fault === 'hash') headers.set('x-gitspace-sha256', `sha256:${'0'.repeat(64)}`);
      if (fault === 'length') headers.set('content-length', '3');
      if (fault === 'missing hash') headers.delete('x-gitspace-sha256');
      if (fault === 'missing length') headers.delete('content-length');
      const methods: string[] = [];
      const store = new CloudDataCheckpointBlobStore({
        baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
        signingPrivateKey: new Uint8Array(32).fill(5),
        fetcher: (async (_input, init) => {
          methods.push(init!.method!);
          return new Response(null, { status: 200, headers });
        }) as typeof fetch,
      });
      await expect(store.put('objects/existing', bytes)).rejects.toMatchObject({ code: 'DATA_INTEGRITY_FAILED' });
      expect(methods).toEqual(['HEAD']);
    },
  );

  it.each(['success', 'exhausted'] as const)('bounds transient HEAD failures through the tenth cycle: %s', async (outcome) => {
    const privateKey = new Uint8Array(32).fill(5);
    const nonces = new Set<string>();
    let heads = 0;
    let puts = 0;
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: privateKey,
      fetcher: (async (_input, init) => {
        const signed = signedControlRequestSchema.parse(JSON.parse(Buffer.from(new Headers(init?.headers).get('x-gitspace-control')!, 'base64url').toString()));
        if (!verifySignedControlRequest(signed, ed25519.getPublicKey(privateKey)) || nonces.has(signed.nonce)) {
          return new Response(null, { status: 403 });
        }
        nonces.add(signed.nonce);
        if (init?.method === 'HEAD') {
          expect(signed.operation).toBe('data.head');
          heads++;
          return new Response(null, { status: heads < 10 ? 503 : outcome === 'success' ? 404 : 429 });
        }
        puts++;
        return new Response(null, { status: 201 });
      }) as typeof fetch,
    });
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    try {
      const bytes = new Uint8Array([1]);
      const pending = store.put('objects/retry-head', bytes);
      if (outcome === 'success') {
        expect(await pending).toBe(`sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`);
      } else {
        await expect(pending).rejects.toMatchObject({ code: 'DATA_HEAD_FAILED', details: { status: 429 } });
      }
      expect(heads).toBe(10);
      expect(puts).toBe(outcome === 'success' ? 1 : 0);
      expect(nonces.size).toBe(heads + puts);
    } finally { sleep.mockRestore(); }
  });

  it('bounds transport retries and preserves the final failure', async () => {
    let requests = 0;
    const failure = new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: Object.assign(async () => { requests += 1; throw failure; }, { preconnect: fetch.preconnect }),
    });
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    try {
      await expect(store.put('objects/unavailable', new Uint8Array([1]))).rejects.toBe(failure);
      expect(requests).toBe(10);
    } finally { sleep.mockRestore(); }
  });

  it('does not retry an explicitly aborted upload', async () => {
    let requests = 0;
    const failure = new DOMException('Canceled', 'AbortError');
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
      signingPrivateKey: new Uint8Array(32).fill(5),
      fetcher: Object.assign(async () => { requests += 1; throw failure; }, { preconnect: fetch.preconnect }),
    });
    await expect(store.put('objects/canceled', new Uint8Array([1]))).rejects.toBe(failure);
    expect(requests).toBe(1);
  });

  describe('reads', () => {
    const content = new TextEncoder().encode('release blob');
    const hash = `sha256:${new Bun.CryptoHasher('sha256').update(content).digest('hex')}`;
    const reset = () => new TypeError('fetch failed', { cause: Object.assign(new Error('The socket connection was closed unexpectedly'), { code: 'ECONNRESET' }) });
    const reading = (respond: (request: number) => Response) => {
      let requests = 0;
      const store = new CloudDataCheckpointBlobStore({
        baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a',
        signingPrivateKey: new Uint8Array(32).fill(5),
        fetcher: Object.assign(async () => respond(++requests), { preconnect: fetch.preconnect }),
      });
      return { store, requests: () => requests };
    };
    const stored = (bytes: Uint8Array) => new Response(new Uint8Array(bytes), { headers: { 'x-gitspace-sha256': hash, 'content-length': String(content.byteLength) } });

    it('retries a read whose connection reset twice and returns its bytes', async () => {
      const { store, requests } = reading((request) => { if (request <= 2) throw reset(); return stored(content); });
      const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
      const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(await store.get('releases/blob', hash)).toEqual(content);
        expect(requests()).toBe(3);
        expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([250, 500]);
        expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([1, 2].map((attempt) => ({ event: 'data_get_retry', key: 'releases/blob', attempt, maxAttempts: 10, code: 'ECONNRESET' })));
      } finally { sleep.mockRestore(); warn.mockRestore(); }
    });

    it('does not retry bytes that fail their digest', async () => {
      const { store, requests } = reading(() => stored(new TextEncoder().encode('release blod')));
      await expect(store.get('releases/blob', hash)).rejects.toThrow('failed integrity verification');
      expect(requests()).toBe(1);
    });

    it('does not retry an aborted read', async () => {
      const failure = new DOMException('Canceled', 'AbortError');
      const { store, requests } = reading(() => { throw failure; });
      await expect(store.get('releases/blob', hash)).rejects.toBe(failure);
      expect(requests()).toBe(1);
    });

    it('reports the last failure once every attempt has failed', async () => {
      const failures: Error[] = [];
      const { store, requests } = reading(() => { const failure = reset(); failures.push(failure); throw failure; });
      const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
      const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const error = await store.get('releases/blob', hash).catch((failure: unknown) => failure);
        expect(failures).toHaveLength(10);
        expect(error).toBe(failures[9]);
        expect(requests()).toBe(10);
      } finally { sleep.mockRestore(); warn.mockRestore(); }
    });
  });
});

describe('expired signed requests', () => {
  const privateKey = new Uint8Array(32).fill(5);
  const expired = { status: 'error', error: { code: 'REQUEST_EXPIRED', message: 'Signed request expired' } };
  const invalid = { status: 'error', error: { code: 'INVALID_REQUEST', message: 'Control request is invalid or expired' } };
  const cases = [
    ['succeeds after one re-signed retry', [expired], 2, null],
    ['fails on a second expiry', [expired, expired], 2, 'REQUEST_EXPIRED'],
    ['never retries another rejection', [invalid], 1, 'INVALID_REQUEST'],
  ] as const;
  const headerRequest = (init: RequestInit | undefined): SignedControlRequest => signedControlRequestSchema.parse(
    JSON.parse(Buffer.from(new Headers(init?.headers).get('x-gitspace-control')!, 'base64url').toString()),
  );
  const expectFreshSignatures = (signed: SignedControlRequest[], attempts: number): void => {
    expect(signed).toHaveLength(attempts);
    expect(new Set(signed.map((request) => request.nonce)).size).toBe(attempts);
    for (const request of signed) expect(verifySignedControlRequest(request, ed25519.getPublicKey(privateKey))).toBe(true);
  };

  it.each(cases)('upload %s', async (_name, rejections, attempts, failure) => {
    const signed: SignedControlRequest[] = [];
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a', signingPrivateKey: privateKey,
      fetcher: (async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 404 });
        signed.push(headerRequest(init));
        const rejection = rejections[signed.length - 1];
        return rejection ? Response.json(rejection, { status: 401 }) : new Response(null, { status: 201 });
      }) as typeof fetch,
    });
    const upload = store.put('objects/slow-upload', new Uint8Array([1, 2, 3]));
    if (failure) await expect(upload).rejects.toMatchObject({ code: 'DATA_PUT_FAILED', details: { status: 401, code: failure } });
    else expect(await upload).toMatch(/^sha256:/u);
    expectFreshSignatures(signed, attempts);
  });

  it.each(cases)('download %s', async (_name, rejections, attempts, failure) => {
    const signed: SignedControlRequest[] = [];
    const store = new CloudDataCheckpointBlobStore({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a', signingPrivateKey: privateKey,
      fetcher: (async (_input, init) => {
        signed.push(headerRequest(init));
        const rejection = rejections[signed.length - 1];
        return rejection ? Response.json(rejection, { status: 401 }) : new Response(new Uint8Array([7]), { headers: { 'x-gitspace-sha256': `sha256:${new Bun.CryptoHasher('sha256').update(new Uint8Array([7])).digest('hex')}`, 'content-length': '1' } });
      }) as typeof fetch,
    });
    const download = store.get('objects/checkpoint');
    if (failure) await expect(download).rejects.toMatchObject({ code: 'DATA_GET_FAILED', details: { status: 401, code: failure } });
    else expect(await download).toEqual(new Uint8Array([7]));
    expectFreshSignatures(signed, attempts);
  });

  it.each(cases)('control operation %s', async (_name, rejections, attempts, failure) => {
    const signed: SignedControlRequest[] = [];
    const authority = new CloudSpaceCheckpointAuthority({
      baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a', signingPrivateKey: privateKey,
      fetcher: (async (_input, init) => {
        signed.push(signedControlRequestSchema.parse(JSON.parse(String(init?.body))));
        const rejection = rejections[signed.length - 1];
        return rejection
          ? Response.json(rejection, { status: 401 })
          : Response.json({ status: 'ok', value: null });
      }) as typeof fetch,
    });
    const reading = authority.getProject('project-a');
    if (failure) await expect(reading).rejects.toMatchObject({ code: failure });
    else expect(await reading).toBeNull();
    expectFreshSignatures(signed, attempts);
  });
});

describe('account clock', () => {
  it('shares the offset learned from one expired rejection across every client of a machine', async () => {
    const skewMs = 5 * 60_000;
    const timestamps: number[] = [];
    const fetcher = Object.assign(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const signed = signedControlRequestSchema.parse(JSON.parse(String(init?.body)));
      timestamps.push(signed.timestamp);
      const now = Date.now() + skewMs;
      const headers = { date: new Date(now).toUTCString() };
      if (Math.abs(now - signed.timestamp) > SIGNED_REQUEST_MAX_AGE_MS) {
        return Response.json({ status: 'error', error: { code: 'REQUEST_EXPIRED', message: 'Signed request expired' } }, { status: 401, headers });
      }
      return Response.json({ status: 'ok', value: null }, { headers });
    }, { preconnect: fetch.preconnect });
    const clock = createServerClock();
    const options = { baseUrl: 'https://control.example', userId: 'user-a', machineId: 'machine-a', signingPrivateKey: new Uint8Array(32).fill(5), fetcher, clock };
    expect(await new CloudSpaceCheckpointAuthority(options).getProject('project-a')).toBeNull();
    expect(timestamps).toHaveLength(2);
    expect(Math.abs(clock.now() - (Date.now() + skewMs))).toBeLessThan(SIGNED_REQUEST_MAX_AGE_MS);
    expect(await new CloudSpaceCheckpointAuthority(options).getProject('project-a')).toBeNull();
    expect(timestamps).toHaveLength(3);
  });
});

