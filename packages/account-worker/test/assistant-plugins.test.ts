// Which plugins the assistant uses for a person (src/assistant-plugins.ts), against a plugin's server run in the test:
// their own before the team's, none they keep from it, the team's only where a project of theirs has it on; a tool that
// changes something is told as it begins; and a login that ran out is answered with the page to sign in on.
import { env } from 'cloudflare:test';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import { z } from 'zod';
import type { McpReach } from '@gitspace/protocol/mcp-way';
import { AssistantPlugins, pluginToolDeletes, pluginToolReads } from '../src/assistant-plugins.js';
import { resetMcpSignIn } from '../src/mcp-oauth.js';
import { client, connection, orderBoard, project, rpc, type TestClient } from './assistant-fixtures.js';
import { browser } from './fixtures/passkeys.js';
import { network } from './network.js';
import { actAs } from './principals.js';

const FoundSchema = z.object({
  plugins: z.array(z.object({ plugin: z.string(), login: z.string(), problem: z.string().optional() })), runOnAComputer: z.array(z.string()).optional(),
  found: z.array(z.object({ plugin: z.string(), tool: z.string(), changes: z.boolean() })).optional(),
});
/** What an answer for `from` finds for `query`. */
async function find(from: TestClient, query: string) {
  const { status, text } = await new AssistantPlugins(env, { surface: 'mcp', deviceId: from.deviceId }, { kind: 'user' }, () => 'change').find(query);
  expect(status, text).toBe('ok');
  return FoundSchema.parse(JSON.parse(text));
}
const address = () => `https://orders-${crypto.randomUUID()}.example/mcp`;

it('uses a person\'s own login before the team\'s, the team\'s once they keep theirs from it, and none of a project they are not in', async () => {
  const maya = await client(), theo = await client();
  const url = address();
  orderBoard(url);
  const { projectId } = await project(maya.principalId);
  const team = await connection('team', 'Team orders', url, projectId), own = await connection(maya.principalId, 'My orders', url);
  expect(await find(maya, 'orders')).toMatchObject({ plugins: [{ plugin: own, login: 'the asker\'s own' }], found: expect.arrayContaining([
    { plugin: own, tool: 'list_orders', changes: false }, { plugin: own, tool: 'create_order', changes: true },
  ]) });
  // An MCP client may not decide it: the person does, in Settings.
  expect(await rpc(maya, 'mcp.assistant.set', { connectionId: own, on: false })).toMatchObject({ status: 403 });
  const settings = await browser();
  await actAs(settings.deviceId, maya.principalId, 'member');
  expect((await rpc(settings, 'mcp.assistant.set', { connectionId: team, on: false })).body).toMatchObject({ status: 'error' });
  expect((await rpc(settings, 'mcp.assistant.set', { connectionId: own, on: false })).body).toMatchObject({ status: 'ok', value: { kept: [own] } });
  expect((await rpc(maya, 'mcp.assistant.get', {})).body).toMatchObject({ status: 'ok', value: { kept: [own] } });
  expect((await find(maya, 'orders')).plugins).toMatchObject([{ plugin: team, login: 'the team\'s' }]);
  expect((await find(theo, 'orders')).plugins).toEqual([]);
});

it('tells of a change as it begins and of a read not at all, and keeps what came from an own plugin to the asker', async () => {
  const maya = await client();
  const url = address(), board = orderBoard(url);
  const plugin = await connection(maya.principalId, 'Order board', url);
  const plugins = new AssistantPlugins(env, { surface: 'mcp', deviceId: maya.deviceId }, { kind: 'user' }, () => 'change');
  const began: string[] = [];
  const use = (tool: string, input: Record<string, unknown>) => plugins.use({ plugin, tool, arguments: input, why: 'You asked.' }, async (title) => { began.push(`${title} (${board.orders.length})`); });
  expect(await use('list_orders', {})).toEqual({ status: 'ok', text: 'Open orders: two rye loaves' });
  expect(began).toEqual([]);
  expect(await use('create_order', { what: 'a tart' })).toEqual({ status: 'ok', text: 'Open orders: two rye loaves, a tart' });
  // Told while there was still one order.
  expect(began).toEqual(['Order board: create order (1)']);
  expect(plugins.seen).toEqual({ used: [{ label: 'Order board', own: true }], keepPrivate: true });
  expect(await use('burn_order', {})).toMatchObject({ status: 'refused' });
});

it('gives an app the tools of each plugin by a name of their own: all of them, or those that only read where it may only look', async () => {
  const maya = await client();
  const url = address(), board = orderBoard(url);
  await connection(maya.principalId, 'Order board', url);
  const reaching = (reach: McpReach) => new AssistantPlugins(env, { surface: 'mcp', deviceId: maya.deviceId }, { kind: 'user' }, () => reach);
  const names = async (reach: McpReach) => (await reaching(reach).named()).tools.map(({ name }) => name);
  expect(await names('off')).toEqual([]);
  expect(await names('look')).toEqual(['order_board_list_orders']);
  expect(await names('change')).toEqual(['order_board_list_orders', 'order_board_create_order']);
  await expect(reaching('look').call('order_board_create_order', { what: 'a tart' })).rejects.toThrow('Order board');
  await expect(reaching('off').call('order_board_list_orders', {})).rejects.toThrow('order_board_list_orders');
  expect(board.orders).toEqual(['two rye loaves']);
  expect(await reaching('change').call('order_board_create_order', { what: 'a tart' })).toMatchObject({ content: [{ type: 'text', text: 'Open orders: two rye loaves, a tart' }] });
});

it('gives the page to sign in on for a login that ran out, and uses the others all the same', async () => {
  const maya = await client();
  const url = address(), other = address();
  orderBoard(other);
  const ended = await connection(maya.principalId, 'Old orders', url), fine = await connection(maya.principalId, 'New orders', other);
  await resetMcpSignIn(env, ended, { method: 'metadata-document' }, null);
  const { origin } = new URL(url);
  network.use(
    http.all(url, () => new HttpResponse(null, { status: 401 })),
    http.get(`${origin}/.well-known/oauth-authorization-server`, () => HttpResponse.json({
      issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true,
    })),
    http.all(`${origin}/*`, () => new HttpResponse(null, { status: 404 })),
  );
  const { plugins, found } = await find(maya, 'orders');
  expect(plugins.find(({ plugin }) => plugin === ended)?.problem).toContain(`/settings?page=my-plugins&item=mine%3A${ended}`);
  expect(found?.every(({ plugin }) => plugin === fine)).toBe(true);
  expect(found).toHaveLength(2);
});

it('takes a tool for one that changes something unless its server or its name says that it only reads', () => {
  expect(['get_issue', 'listComments', 'search-pages'].map((name) => pluginToolReads({ name }))).toEqual([true, true, true]);
  expect(['create_issue', 'get_or_create_label', 'sync'].map((name) => pluginToolReads({ name }))).toEqual([false, false, false]);
  expect(pluginToolReads({ name: 'sync', annotations: { readOnlyHint: true } })).toBe(true);
  expect(pluginToolReads({ name: 'get_issue', annotations: { readOnlyHint: false } })).toBe(false);
});

it('takes a tool for one that deletes something by its name, and an edit its server calls destructive for an edit', () => {
  expect(['delete_issue', 'removeLabel', 'trash-page'].map((name) => pluginToolDeletes({ name }))).toEqual([true, true, true]);
  expect(['create_issue', 'update_issue'].map((name) => pluginToolDeletes({ name, annotations: { destructiveHint: true } }))).toEqual([false, false]);
  expect(pluginToolDeletes({ name: 'reset_board', annotations: { destructiveHint: true } })).toBe(true);
});
