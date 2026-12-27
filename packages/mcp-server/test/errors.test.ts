import { once } from 'node:events';
import { describe, expect, spyOn, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { createGitSpaceMcpHandler } from '../src/index.js';
import { deserialize } from 'result-rpc';
import { z } from 'zod';

const key = encodeApiKey({
  version: 2,
  userId: 'mcp-errors',
  deviceId: crypto.randomUUID(),
  signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(9)),
  rpcUrl: 'https://account.test/rpc',
  enrollUrl: 'https://account.test/v1/devices/enroll',
});

async function toolError(backend: (signal: AbortSignal) => Response | Promise<Response>): Promise<unknown> {
  const fetchMock: typeof fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => backend(new Request(input, init).signal), { preconnect: fetch.preconnect });
  const handler = createGitSpaceMcpHandler({ key, capabilities: ['rpc.read'], scope: { kind: 'user' }, fetch: fetchMock });
  const client = new Client({ name: 'gitspace-mcp-errors', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), {
    fetch: (input, init) => handler.fetch(new Request(input, init)),
  }));
  try {
    const result = await client.callTool({ name: 'gitspace_configuration_values_get', arguments: {} });
    expect(result.isError).toBe(true);
    const [content] = Array.isArray(result.content) ? result.content : [];
    return JSON.parse(content?.type === 'text' ? content.text : 'null');
  } finally { await client.close(); }
}

describe('MCP tool failure detail', () => {
  test('does not expose human authorization or forward it through generic runtime tools', async () => {
    let backendCalls = 0;
    const handler = createGitSpaceMcpHandler({
      key, capabilities: ['rpc.read', 'rpc.write', 'account.admin'], scope: { kind: 'user' },
      fetch: Object.assign(async () => { backendCalls++; return new Response(null, { status: 500 }); }, { preconnect: fetch.preconnect }),
    });
    const client = new Client({ name: 'gitspace-mcp-authorization', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), {
      fetch: (input, init) => handler.fetch(new Request(input, init)),
    }));
    try {
      const { tools } = await client.listTools();
      const names = tools.map(tool => tool.name);
      expect(names).toContain('gitspace_runtime_snapshot');
      expect(names).toContain('gitspace_runtime_watch');
      for (const name of ['gitspace_runtime_answer', 'gitspace_session_set_approval', 'gitspace_session_answer_ask', 'gitspace_terminals_live', 'gitspace_workspace_review_mark']) expect(names).not.toContain(name);
      for (const action of ['status', 'setup', 'start', 'stop', 'test']) {
        const name = `gitspace_browser_relay_${action}`;
        expect(names).not.toContain(name);
        const response = await client.callTool({ name, arguments: {} }).catch(error => error);
        expect(response instanceof Error || response.isError === true).toBe(true);
      }
      for (const [name, payload] of [
        ['gitspace_runtime_session', { command: { type: 'answerAsk', id: 'q', answers: [] } }],
        ['gitspace_chatter_file_issue', { key: 'bun test hang', action: { kind: 'share', target: 'repository', redactedExcerpt: 'secret', confirmed: true } }],
      ] as const) {
        const response = await client.callTool({ name, arguments: { projectId: 'p', workspaceId: 's', ...payload } }).catch(error => error);
        expect(response instanceof Error || response.isError === true).toBe(true);
      }
      expect(backendCalls).toBe(0);
    } finally { await client.close(); }
    // Listing the whole catalog, with the schema of each tool, takes the first connection about 5 s on a busy computer.
  }, 20_000);

  test('lets a connection granted operator.decide decide as the person, but never reach what only a browser can do', async () => {
    const forwarded: string[] = [];
    const handler = createGitSpaceMcpHandler({
      key, capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'account.admin', 'operator.decide'], scope: { kind: 'user' },
      fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const decoded = deserialize(await new Request(input, init).text());
        if (!decoded.ok) throw new Error('Invalid signed request');
        forwarded.push(...z.object({ batch: z.array(z.object({ path: z.string() })) }).parse(decoded.value).batch.map(item => item.path));
        return new Response(null, { status: 500 });
      }, { preconnect: fetch.preconnect }),
    });
    const client = new Client({ name: 'gitspace-mcp-operator', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), {
      fetch: (input, init) => handler.fetch(new Request(input, init)),
    }));
    try {
      const names = (await client.listTools()).tools.map(tool => tool.name);
      for (const name of ['gitspace_runtime_answer', 'gitspace_workspace_review_mark', 'gitspace_inspector_requirement_set_acceptance', 'gitspace_github_person_set', 'gitspace_storage_incidents_pause']) expect(names).toContain(name);
      for (const name of ['gitspace_terminals_live', 'gitspace_runtime_browser_trust', 'gitspace_providers_login_start', 'gitspace_github_app_start', 'gitspace_github_request_record']) expect(names).not.toContain(name);
      for (const [name, payload] of [
        ['gitspace_runtime_session', { command: { type: 'answerAsk', id: 'q', answers: [] } }],
        ['gitspace_chatter_file_issue', { key: 'bun test hang', action: { kind: 'file', excerpt: 'what failed' } }],
      ] as const) await client.callTool({ name, arguments: { projectId: 'p', workspaceId: 's', ...payload } }).catch(error => error);
      expect(forwarded).toEqual(['runtime.session', 'chatter.fileIssue']);
    } finally { await client.close(); }
  }, 20_000);

  test('rejects unnamed machine tools and removed APIs without forwarding, but preserves an explicit target', async () => {
    const requests: unknown[] = [];
    const handler = createGitSpaceMcpHandler({
      key, capabilities: ['rpc.read', 'rpc.write', 'deployment.control'], scope: { kind: 'user' },
      fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const decoded = deserialize(await new Request(input, init).text());
        if (!decoded.ok) throw new Error('Invalid signed request');
        requests.push(decoded.value);
        return Response.json({ error: { code: 'LAUNCH_MACHINE_OFFLINE', message: 'Named machine is offline' } }, { status: 503 });
      }, { preconnect: fetch.preconnect }),
    });
    const client = new Client({ name: 'gitspace-mcp-targets', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), {
      fetch: (input, init) => handler.fetch(new Request(input, init)),
    }));
    try {
      for (const name of ['gitspace_session_prompt', 'gitspace_placements', 'gitspace_space_reopen', 'gitspace_project_open', 'gitspace_events']) {
        const result = await client.callTool({ name, arguments: {} }).catch(error => error);
        expect(result instanceof Error || result.isError === true).toBe(true);
      }
      for (const machineId of [undefined, '']) {
        const result = await client.callTool({ name: 'gitspace_deployment_launch', arguments: { source: { kind: 'workspace', workspaceId: 'space' }, targets: ['worker'], ...(machineId === undefined ? {} : { machineId }) } }).catch(error => error);
        expect(result instanceof Error || result.isError === true).toBe(true);
      }
      expect(requests).toEqual([]);
      await client.callTool({ name: 'gitspace_deployment_launch', arguments: { source: { kind: 'workspace', workspaceId: 'space' }, machineId: 'named-cache', targets: ['worker'] } });
      const envelope = z.object({ batch: z.array(z.object({ path: z.string(), input: z.object({ machineId: z.string() }) })) }).parse(requests[0]);
      expect(envelope.batch).toEqual([{ path: 'deployment.launch', input: { machineId: 'named-cache' } }]);
    } finally { await client.close(); }
  });

  test('reports the HTTP status and server error body of a rejected call as not retryable', async () => {
    const error = await toolError(() => Response.json({ error: { code: 'RPC_FORBIDDEN', message: `Device ${key} lacks rpc.write` } }, { status: 403 }));
    expect(error).toMatchObject({ error: 'client/http-failure', status: 403, code: 'RPC_FORBIDDEN', message: 'Device [REDACTED] lacks rpc.write', retryable: false, automaticRetry: false });
  });

  test('marks an unavailable backend as retryable and reports a plain-text body', async () => {
    const error = await toolError(() => new Response('GitSpace environment is replacing', { status: 503 }));
    expect(error).toMatchObject({ error: 'client/http-failure', status: 503, message: 'GitSpace environment is replacing', retryable: true, automaticRetry: false });
    expect(error).not.toHaveProperty('code');
  });

  test('marks a network failure as retryable without inventing a status', async () => {
    const error = await toolError(() => { throw new TypeError('fetch failed'); });
    expect(error).toMatchObject({ error: 'client/network-failure', retryable: true, automaticRetry: false });
    expect(error).not.toHaveProperty('status');
  });

  test('says that the account did not answer in time, and what that means for a change', async () => {
    // The call's 30 s pass at once; the transports' own short timers run as they are.
    const real = globalThis.setTimeout;
    const clock = spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign((run: () => void, wait?: number) => real(run, wait === 30_000 ? 10 : wait), real));
    try {
      const error = await toolError(async (signal) => {
        if (!signal.aborted) await once(signal, 'abort');
        throw signal.reason;
      });
      expect(error).toMatchObject({ error: { _tag: 'client/timeout', message: 'The account didn’t answer configuration.values.get within 30 s. A read can be asked again. A change may have been made: read first.' }, retryable: true });
    } finally { clock.mockRestore(); }
  });
});
