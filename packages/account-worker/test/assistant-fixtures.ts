// The GitSpace assistant's test fixtures: an MCP client's device acting for a person, an active project they lead, a
// signed `/rpc` call, and the team's model faked at OpenAI's Responses API, where the Decisions service's requests are
// answered with an intent and the agent's with the next scripted reply. Every secret-shaped value is made at run time.
import { env, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createMcpHandler, Server, type ListToolsResult } from '@modelcontextprotocol/server';
import { parse, stringify } from 'devalue';
import { http, HttpResponse } from 'msw';
import { expect, vi } from 'vitest';
import { z } from 'zod';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability, type DeviceScope } from '@gitspace/protocol';
import { browser } from './fixtures/passkeys.js';
import { network } from './network.js';
import { actAs } from './principals.js';
import { tenantRootPrivateKey } from './setup.js';
import { principalObject } from '../src/account-objects.js';
import { assistantThreadId, assistantThreadName, type AssistantThreadDO, type AssistantThreadKey } from '../src/assistant-thread.js';

export const vault = () => env.CREDENTIALS.getByName(env.ACCOUNT_ID);
/** The object of the thread `key` names, as its binding gives it: `runInDurableObject` takes only such a stub, not the
 * overload-retrying one `assistantThread` gives. */
export async function threadObject(key: AssistantThreadKey): Promise<DurableObjectStub<AssistantThreadDO>> {
  return env.ASSISTANT_THREADS.getByName(assistantThreadName(env.ACCOUNT_ID, await assistantThreadId(key)));
}
export const PROMPTING: DeviceCapability[] = ['rpc.read', 'rpc.write', 'session.prompt'];
/** An MCP client's device and the person it acts for. */
export interface TestClient { principalId: string; deviceId: string; key: Uint8Array }

/** An MCP client's device, granted `capabilities` over `scope` (the whole account by default), acting for a new Member;
 * the vault is bootstrapped first (`browser`). */
export async function client(capabilities: DeviceCapability[] = PROMPTING, scope: DeviceScope = { kind: 'user' }): Promise<TestClient> {
  await browser();
  const principalId = `p-member-${crypto.randomUUID()}`;
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'client', label: 'Claude Code', scope, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Claude Code', boundAt: Date.now(), signingPrivateKey: key });
  expect(await vault().enrollDevice({ invite, binding })).toMatchObject({ status: 'ok' });
  await actAs(binding.deviceId, principalId, 'member');
  return { principalId, deviceId: binding.deviceId, key };
}

/** An active project named `name`, `leadId` its Lead; `repository`: its origin. */
export async function project(leadId: string, name = `Crumb ${crypto.randomUUID().slice(0, 8)}`, repository: string | null = null): Promise<{ projectId: string; name: string; revision: number }> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: repository, baseBranch: 'main', createdBy: 'human' });
  const active = await authority.setProjectLifecycle(created.revision, 'active');
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(active);
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: leadId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return { projectId, name, revision: active.revision };
}

/** A workspace of `projectId` named `name`, in the directory. */
export async function workspace(projectId: string, name: string): Promise<string> {
  const id = `w-${name}-${crypto.randomUUID()}`;
  await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putWorkspace({ id, projectId, kind: 'worktree', name, branch: name, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(id, projectId);
  await vi.waitFor(async () => expect((await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).viewerDirectory({ principalId: env.ACCOUNT_ID, accountRole: 'owner' })).directory.workspaces.map((entry) => entry.id)).toContain(id));
  return id;
}

/** An order board at `url`, a plugin's server: `list_orders` only reads, `create_order` adds one to `orders`. */
export function orderBoard(url: string): { orders: string[] } {
  const orders = ['two rye loaves'];
  const handler = createMcpHandler(() => {
    const server = new Server({ name: 'order-board', version: '1.0.0' }, { capabilities: { tools: {} } });
    const tools: ListToolsResult['tools'] = [
      { name: 'list_orders', description: 'Lists the open orders.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'create_order', description: 'Adds an order.', inputSchema: { type: 'object', properties: { what: { type: 'string' } } } },
    ];
    server.setRequestHandler('tools/list', async () => ({ tools }));
    server.setRequestHandler('tools/call', async ({ params }) => {
      if (params.name === 'create_order') orders.push(z.object({ what: z.string() }).parse(params.arguments).what);
      return { content: [{ type: 'text', text: `Open orders: ${orders.join(', ')}` }] };
    });
    return server;
  });
  network.use(http.all(url, async ({ request }) => {
    const { status, headers, body } = await handler.fetch(new Request(request.url, { method: request.method, headers: request.headers, body: await request.arrayBuffer() }));
    return new HttpResponse(body, { status, headers });
  }));
  return { orders };
}
/** A connection called `label` to the server at `url`: `owner`'s own, or the team's, on in `projectId`. */
export async function connection(owner: string, label: string, url: string, projectId: string | null = null): Promise<string> {
  const id = `${label.toLowerCase().replaceAll(' ', '-')}-${crypto.randomUUID()}`, principalId = owner === 'team' ? env.ACCOUNT_ID : owner;
  await principalObject(env.USER_MCP_CONNECTIONS, principalId).create(principalId, owner === 'team' ? 'team' : 'personal', { id, label, enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url, headers: [] }, timeoutMs: 5_000 });
  if (projectId !== null) await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).putMcpGrant({ connectionId: id, enabled: true, projectSpaceEnabled: false, workspacesEnabled: true, expectedRevision: 0, createdBy: env.ACCOUNT_ID });
  return id;
}

/** `path` called on `/rpc`, signed by the device: the transport's status and its decoded answer. */
export async function rpc(from: { deviceId: string; key: Uint8Array }, path: string, input: unknown): Promise<{ status: number; body: unknown }> {
  const body = stringify({ v: 1, path, input });
  const headers = {
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  };
  const response = await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }));
  const text = await response.text();
  return { status: response.status, body: response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : parse(text) };
}

/** What the agent's model does next: answer `text`, call tools, or fail with an HTTP status. */
export type AgentReply = { text: string } | { calls: Array<{ name: string; arguments: Record<string, unknown> }> } | { fail: number };
/** The team's model as the tests see it: how many decisions it made, and every agent request's body (as text). */
export interface TeamModel { decisions: number; agent: string[] }

const DecisionSchema = z.object({ questions: z.record(z.string(), z.object({ criteria: z.record(z.string(), z.unknown()) })) });
/** The decision a model request carries, wherever its text sits in the request. */
function decisionIn(value: unknown): z.infer<typeof DecisionSchema> | null {
  if (typeof value === 'string') {
    if (!value.includes('"questions"')) return null;
    try { return DecisionSchema.safeParse(JSON.parse(value)).data ?? null; } catch { return null; }
  }
  const values = Array.isArray(value) ? value : value !== null && typeof value === 'object' ? Object.values(value) : [];
  for (const item of values) {
    const found = decisionIn(item);
    if (found) return found;
  }
  return null;
}

/** One server-sent event of the Responses API. */
type StreamEvent = { type: string; [field: string]: unknown };
function stream(events: StreamEvent[]): HttpResponse<string> {
  const all = [{ type: 'response.created', response: { id: 'resp', status: 'in_progress', output: [] } }, ...events,
    { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } }];
  return new HttpResponse(all.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
function textEvents(text: string): StreamEvent[] {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg', delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } },
  ];
}

/**
 * The team's model (the Default profile's OpenAI key): a decision answers `intent` with `intent` and every other
 * question with none; an agent request gets `agent[n](body)` for the n-th agent request (the last one again past the
 * end). `onAgent` runs as each agent request arrives, before it is answered.
 */
export async function teamModel(intent: string, agent: Array<(body: string) => AgentReply>, onAgent?: () => Promise<void>): Promise<TeamModel> {
  const seen: TeamModel = { decisions: 0, agent: [] };
  network.use(
    http.get('https://pi.dev/*', () => new HttpResponse(null, { status: 404 })),
    http.get('https://api.openai.com/*', () => HttpResponse.json({ data: [] })),
    http.post('https://api.openai.com/*', async ({ request }) => {
      const body = await request.text();
      const asked = decisionIn(JSON.parse(body));
      if (asked) {
        seen.decisions += 1;
        const text = JSON.stringify(Object.fromEntries(Object.entries(asked.questions).map(([id, question]) => {
          const pick = id === 'intent' ? intent : 'none';
          return [id, { choice: pick, probabilities: Object.fromEntries(Object.keys(question.criteria).map((label) => [label, label === pick ? 1 : 0])), confidence: 0.9 }];
        })));
        return stream(textEvents(text));
      }
      seen.agent.push(body);
      await onAgent?.();
      const next = agent[Math.min(seen.agent.length, agent.length) - 1];
      if (!next) return HttpResponse.json({ error: { message: 'No scripted reply' } }, { status: 400 });
      const reply = next(body);
      if ('fail' in reply) return HttpResponse.json({ error: { message: 'The provider is down' } }, { status: reply.fail });
      if ('text' in reply) return stream(textEvents(reply.text));
      return stream(reply.calls.flatMap((call, index) => {
        const item = { type: 'function_call', id: `fc_${seen.agent.length}_${index}`, call_id: `call_${seen.agent.length}_${index}`, name: call.name, status: 'completed' };
        return [
          { type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '' } },
          { type: 'response.output_item.done', output_index: index, item: { ...item, arguments: JSON.stringify(call.arguments) } },
        ];
      }));
    }),
  );
  await vault().ensureInference();
  await vault().putBrowserApiKey('default', 'openai', ['sk', 'team', crypto.randomUUID()].join('-'));
  return seen;
}

/** The text of every tool result an agent request carries back to the model. */
export function toolResults(body: string): string[] {
  const input = z.object({ input: z.array(z.unknown()) }).parse(JSON.parse(body)).input;
  return input.flatMap((item) => {
    const output = z.object({ type: z.literal('function_call_output'), output: z.unknown() }).safeParse(item);
    if (!output.success) return [];
    return [typeof output.data.output === 'string' ? output.data.output : JSON.stringify(output.data.output)];
  });
}
