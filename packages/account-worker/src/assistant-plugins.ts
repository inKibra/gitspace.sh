// The plugins (MCP connections: Linear, Sentry, a calendar) the assistant uses for the person who asks: in Slack and in
// their own chat all of them, over MCP those their connection gets. `find_plugin_tools` searches their tools,
// `use_plugin_tool` uses one with the login of its connection. An MCP client that works with the tools itself gets them
// by name (`named`, `call`). The calls themselves are those of a workspace's agents (`createMcpCalls`): what a plugin's
// settings refuse is refused here too, and each call is audited as the asker's.
import type { McpConnection } from '@gitspace/protocol';
import { scopeAllowsProject, type DeviceScope } from '@gitspace/protocol/device-grant';
import type { McpReach } from '@gitspace/protocol/mcp-way';
import { z } from 'zod';
import type { ActingPerson } from './acting-person.js';
import { accountObject, principalObject } from './account-objects.js';
import { assistantCaller, type AssistantActor } from './assistant-caller.js';
import { waitsForSignIn } from './local-mcp.js';
import { connectionGrant, type ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { connectedService, createMcpCalls, PluginSignInNeeded, type McpCalls, type McpPlace } from './runtime-mcp.js';

/** How long a plugin may take to list its tools, and to do what one is asked. An answer takes 3 minutes at most. */
const LIST_MS = 20_000;
const USE_MS = 90_000;
/** Tools a search finds, and the bytes of their input schemas it gives. */
const FOUND = 8;
const SCHEMA_BYTES = 20_000;

/** A plugin the asker's assistant uses: with their own login (`own`) or the team's. `secretsIn`: a project that has it on,
 * whose secrets it may sign in with; null where none has. */
export interface AssistantPlugin { connection: McpConnection; own: boolean; secretsIn: string | null }
/** A plugin an answer used. */
export interface UsedPlugin { label: string; own: boolean }

/** `elsewhere`: the names of those that run on a computer, which only a workspace's agents reach. */
export interface PluginsThere { plugins: AssistantPlugin[]; elsewhere: string[] }

/** The plugins the assistant uses for `viewer`: their own, but for those they keep from it, then the team's that are on in
 * a project they are in; of two that reach one service, the first. */
export async function assistantPlugins(env: Env, viewer: ProjectViewer, scope: DeviceScope): Promise<PluginsThere> {
  const { principalId } = viewer;
  const mine = principalObject(env.USER_MCP_CONNECTIONS, principalId);
  const [own, kept, team, projects] = await Promise.all([
    mine.list(principalId, 'personal'), acrossRelease(() => mine.keptFromAssistant()), accountObject(env.USER_MCP_CONNECTIONS, env.ACCOUNT_ID).list(env.ACCOUNT_ID, 'team'),
    accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerProjects(viewer),
  ]);
  const reached = await Promise.all(projects.filter(({ id }) => scopeAllowsProject(scope, id))
    .map(async ({ id }) => ({ id, grants: await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${id}`).connectionGrants([principalId]) })));
  const onIn = (connection: McpConnection): string | null => reached.find(({ grants }) => {
    const grant = connectionGrant(grants, connection);
    return grant?.enabled === true && (grant.projectSpaceEnabled || grant.workspacesEnabled);
  })?.id ?? null;
  const on = [
    ...own.filter(({ id }) => !kept.includes(id)).map((connection): AssistantPlugin => ({ connection, own: true, secretsIn: onIn(connection) })),
    ...team.map((connection): AssistantPlugin => ({ connection, own: false, secretsIn: onIn(connection) })).filter(({ secretsIn }) => secretsIn !== null),
  ].filter(({ connection }) => connection.enabled);
  const plugins: AssistantPlugin[] = [], elsewhere: string[] = [], taken = new Set<string>();
  for (const plugin of on) {
    const { connection } = plugin;
    if (connection.target.kind === 'machine' || connection.transport.type === 'stdio') { elsewhere.push(connection.label); continue; }
    if (taken.has(connectedService(connection))) continue;
    taken.add(connectedService(connection));
    plugins.push(plugin);
  }
  return { plugins, elsewhere };
}

const Descriptor = z.looseObject({
  name: z.string(), title: z.string().optional(), description: z.string().optional(), inputSchema: z.unknown(),
  annotations: z.looseObject({ title: z.string().optional(), readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() }).optional(),
});
type PluginTool = z.infer<typeof Descriptor>;
const wordsOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const READS: Readonly<Record<string, true>> = { get: true, list: true, search: true, find: true, read: true, fetch: true, query: true, lookup: true, describe: true, count: true, view: true, show: true, retrieve: true, check: true, whoami: true };
const CHANGES: Readonly<Record<string, true>> = {
  create: true, update: true, delete: true, remove: true, add: true, set: true, send: true, post: true, edit: true, move: true, archive: true, close: true, assign: true,
  write: true, invite: true, merge: true, cancel: true, reply: true, publish: true, execute: true, run: true,
};
/** Whether a tool only reads: as its server says, else, where it says nothing, by its name. In doubt it changes something. */
export function pluginToolReads({ name, annotations }: Pick<PluginTool, 'name' | 'annotations'>): boolean {
  if (annotations?.readOnlyHint !== undefined) return annotations.readOnlyHint;
  const words = wordsOf(name);
  return words.some((word) => Object.hasOwn(READS, word)) && !words.some((word) => Object.hasOwn(CHANGES, word));
}
const DELETES: Readonly<Record<string, true>> = { delete: true, remove: true, destroy: true, erase: true, purge: true, trash: true, wipe: true, drop: true, revoke: true };
/** Whether a tool deletes something: by its name, else, where that names no other change, as its server says (many call
 * an edit destructive too). */
export function pluginToolDeletes({ name, annotations }: Pick<PluginTool, 'name' | 'annotations'>): boolean {
  const words = wordsOf(name);
  return words.some((word) => Object.hasOwn(DELETES, word)) || annotations?.destructiveHint === true && !words.some((word) => Object.hasOwn(CHANGES, word));
}
const ContentSchema = z.looseObject({ isError: z.boolean().optional(), content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(), structuredContent: z.unknown().optional() });
/** A tool's result as the model reads it: its text, else its data. */
function resultText(value: unknown): { text: string; isError: boolean } {
  const result = ContentSchema.safeParse(value).data;
  const parts = result?.content?.map(({ type, text }) => text ?? `[${type}]`) ?? [];
  return { text: parts.length > 0 ? parts.join('\n') : JSON.stringify(result?.structuredContent ?? value), isError: result?.isError === true };
}

export const FindPluginToolsSchema = z.object({ query: z.string().trim().min(1).max(200).describe('Words of what you want to do or read, or a plugin\'s name.') });
export const UsePluginToolSchema = z.object({
  plugin: z.string().min(1).describe('The plugin, as find_plugin_tools gives it.'),
  tool: z.string().min(1).describe('The tool\'s name.'),
  arguments: z.record(z.string(), z.unknown()).optional().describe('Its input, as its inputSchema takes it.'),
  why: z.string().min(1).describe('One sentence the asker reads: why.'),
  share: z.boolean().optional().describe('In a Slack channel: true only when the asker said that everybody there may see what comes from their own plugin.'),
});

/** What using a tool came to: its result's text, or why it was not used. `unlinked`: nobody may use the asker's logins from
 * this Slack account yet. */
export interface PluginUse { status: 'ok' | 'failed' | 'refused'; text: string; unlinked?: true }
/** What an answer had from plugins. `keepPrivate`: something came from a plugin of the asker's own, and they did not say
 * that others may see it. */
export interface PluginsSeen { used: UsedPlugin[]; keepPrivate: boolean }

/** The asker's plugins during one answer, or one call of an MCP client. `reach`: what is had of each, by its id. */
export class AssistantPlugins {
  readonly seen: PluginsSeen = { used: [], keepPrivate: false };
  private readonly tools = new Map<string, Promise<PluginTool[]>>();
  constructor(private readonly env: Env, private readonly actor: AssistantActor, private readonly scope: DeviceScope, private readonly reach: (connectionId: string) => McpReach) {}

  /** The asker, whose logins these are: in Slack only somebody who linked their account to themselves (`assistantCaller`). */
  private async asker(): Promise<{ viewer: ProjectViewer; person: ActingPerson } | { refused: string }> {
    const admitted = await assistantCaller(this.env, this.actor, true);
    if (admitted.status === 'refused') return { refused: admitted.message };
    const { principalId, accountRole, via, device } = admitted.caller;
    return { viewer: { principalId, accountRole }, person: { principalId, via, deviceId: device.deviceId, turnId: null, system: false } };
  }
  private calls(viewer: ProjectViewer, person: ActingPerson): McpCalls {
    const plugins = async () => (await this.reached(viewer)).plugins;
    const place: McpPlace = {
      projectId: null, workspaceId: null,
      connections: async () => (await plugins()).map(({ connection }) => connection),
      async admit(connectionId) {
        const plugin = (await plugins()).find(({ connection }) => connection.id === connectionId);
        if (!plugin) throw new Error('That plugin is not one you may use: find_plugin_tools lists them');
        return { connection: plugin.connection, secretsIn: plugin.secretsIn, scope: null, asksIn: 'GitSpace' };
      },
    };
    return createMcpCalls(this.env, place, person, new Set());
  }
  private listed(calls: McpCalls, connectionId: string): Promise<PluginTool[]> {
    const listing = this.tools.get(connectionId) ?? calls.tools(connectionId, AbortSignal.timeout(LIST_MS)).then((tools) => z.array(Descriptor).parse(tools));
    this.tools.set(connectionId, listing);
    return listing;
  }
  /** Why `error` stopped a plugin, and, when it waits for a login, where the asker gives it. */
  private problem({ connection, own }: AssistantPlugin, error: unknown): string {
    if (!(error instanceof PluginSignInNeeded) && !waitsForSignIn(connection)) return error instanceof Error ? error.message : String(error);
    const page = new URL('/settings', this.env.ACCOUNT_URL);
    page.searchParams.set('page', own ? 'my-plugins' : 'plugins');
    page.searchParams.set('item', `${own ? 'mine' : 'team'}:${connection.id}`);
    return `${connection.label} needs ${own ? 'the asker' : 'an Owner or Admin'} to sign in to it again: give them this link: ${page.href}`;
  }

  /** The asker's plugins that are not off here, read for each call: one turned off meanwhile is off. */
  private async reached(viewer: ProjectViewer): Promise<PluginsThere> {
    const { plugins, elsewhere } = await assistantPlugins(this.env, viewer, this.scope);
    return { plugins: plugins.filter(({ connection }) => this.reach(connection.id) !== 'off'), elsewhere };
  }
  /** The tools of each of `plugins`, or why they can't be read. */
  private readAll(calls: McpCalls, plugins: readonly AssistantPlugin[]) {
    return Promise.all(plugins.map(async (plugin) => {
      try { return { plugin, tools: await this.listed(calls, plugin.connection.id), problem: null }; }
      catch (error) { this.tools.delete(plugin.connection.id); return { plugin, tools: [], problem: this.problem(plugin, error) }; }
    }));
  }

  async find(query: string): Promise<PluginUse> {
    const asker = await this.asker();
    if ('refused' in asker) return { status: 'refused', text: asker.refused, unlinked: true };
    const { plugins, elsewhere } = await this.reached(asker.viewer);
    const others = elsewhere.length > 0 ? { runOnAComputer: elsewhere, note: 'Only a workspace\'s agents reach those that run on a computer.' } : {};
    if (plugins.length === 0) return { status: 'ok', text: JSON.stringify({ plugins: [], ...others, add: new URL('/settings?page=my-plugins', this.env.ACCOUNT_URL).href }) };
    const read = await this.readAll(this.calls(asker.viewer, asker.person), plugins);
    const words = wordsOf(query);
    const ranked = read.flatMap(({ plugin, tools }) => {
      const label = wordsOf(plugin.connection.label);
      return tools.map((tool) => {
        const name = wordsOf(tool.name), description = (tool.description ?? '').toLowerCase();
        return { plugin, tool, score: words.reduce((sum, word) => sum + (name.includes(word) ? 3 : label.includes(word) ? 2 : description.includes(word) ? 1 : 0), 0) };
      });
    }).filter(({ score }) => score > 0).sort((left, right) => right.score - left.score || left.tool.name.length - right.tool.name.length).slice(0, FOUND);
    let bytes = 0;
    const found = ranked.map(({ plugin, tool }) => {
      const schema = JSON.stringify(tool.inputSchema ?? {});
      bytes += schema.length;
      return { plugin: plugin.connection.id, tool: tool.name, description: (tool.description ?? '').slice(0, 600), changes: !pluginToolReads(tool), ...(bytes <= SCHEMA_BYTES ? { inputSchema: tool.inputSchema } : { inputSchema: 'Left out for size: search for this tool alone.' }) };
    });
    return { status: 'ok', text: JSON.stringify({
      plugins: read.map(({ plugin: { connection, own }, tools, problem }) => ({ plugin: connection.id, name: connection.label, login: own ? 'the asker\'s own' : 'the team\'s', ...(problem === null ? { tools: tools.length } : { problem }) })), ...others, found,
    }) };
  }

  /** Uses a tool. `began`: one that changes something is about to be used, called `title`; `deletes`: it deletes something. */
  async use(input: z.infer<typeof UsePluginToolSchema>, began: (title: string, deletes: boolean) => Promise<void>): Promise<PluginUse> {
    const asker = await this.asker();
    if ('refused' in asker) return { status: 'refused', text: asker.refused, unlinked: true };
    const plugin = (await this.reached(asker.viewer)).plugins.find(({ connection }) => connection.id === input.plugin || connection.label === input.plugin);
    if (!plugin) return { status: 'refused', text: `There is no plugin ${input.plugin} you may use: find_plugin_tools lists them.` };
    const { connection, own } = plugin, calls = this.calls(asker.viewer, asker.person);
    try {
      const tool = (await this.listed(calls, connection.id)).find(({ name }) => name === input.tool);
      if (!tool) return { status: 'refused', text: `${connection.label} has no tool ${input.tool}: find_plugin_tools lists them.` };
      const reads = pluginToolReads(tool);
      if (!reads && this.reach(connection.id) === 'look') return { status: 'refused', text: onlyLooks(connection.label) };
      if (!reads) await began(`${connection.label}: ${tool.annotations?.title ?? tool.title ?? wordsOf(tool.name).join(' ')}`, pluginToolDeletes(tool));
      if (!this.seen.used.some(({ label }) => label === connection.label)) this.seen.used.push({ label: connection.label, own });
      if (own && input.share !== true) this.seen.keepPrivate = true;
      const { value, handoff } = await calls.invoke(z.json().parse({ connectionId: connection.id, name: input.tool, arguments: input.arguments ?? {} }), AbortSignal.timeout(USE_MS));
      if (handoff !== null) return { status: 'ok', text: `${connection.label} is still working on it; its result can't be read from here. Say so.` };
      const { text, isError } = resultText(value);
      return { status: isError ? 'failed' : 'ok', text };
    } catch (error) {
      this.tools.delete(connection.id);
      return { status: 'failed', text: this.problem(plugin, error) };
    }
  }

  /** Every tool of the asker's plugins under a name of its own (`linear_create_issue`), for an MCP client that calls them
   * itself; of a plugin it may only look in, those that read. */
  async named(): Promise<{ tools: NamedPluginTool[]; problems: { plugin: string; problem: string }[] }> {
    const asker = await this.asker();
    if ('refused' in asker) throw new Error(asker.refused);
    const { plugins } = await this.reached(asker.viewer), read = await this.readAll(this.calls(asker.viewer, asker.person), plugins), prefixes = prefixesOf(plugins);
    return {
      tools: read.flatMap(({ plugin: { connection }, tools }) => tools.filter((tool) => this.reach(connection.id) === 'change' || pluginToolReads(tool)).map((tool): NamedPluginTool => ({
        name: nameOf(prefixes.get(connection.id) ?? '', tool.name), plugin: connection.label, description: tool.description ?? '', inputSchema: z.json().parse(tool.inputSchema ?? { type: 'object' }),
        annotations: { ...z.record(z.string(), z.json()).parse(tool.annotations ?? {}), readOnlyHint: pluginToolReads(tool) },
      }))),
      problems: read.flatMap(({ plugin: { connection }, problem }) => problem === null ? [] : [{ plugin: connection.label, problem }]),
    };
  }
  /** Uses the tool `named` calls `name`, and gives its server's own result. */
  async call(name: string, args: z.core.util.JSONType): Promise<z.core.util.JSONType> {
    const asker = await this.asker();
    if ('refused' in asker) throw new Error(asker.refused);
    const { plugins } = await this.reached(asker.viewer), prefixes = prefixesOf(plugins), calls = this.calls(asker.viewer, asker.person);
    for (const plugin of plugins) {
      const { connection } = plugin, prefix = prefixes.get(connection.id) ?? '';
      if (!name.startsWith(`${prefix}_`)) continue;
      try {
        const tool = (await this.listed(calls, connection.id)).find((candidate) => nameOf(prefix, candidate.name) === name);
        if (!tool) continue;
        if (!pluginToolReads(tool) && this.reach(connection.id) === 'look') throw new Error(onlyLooks(connection.label));
        const { value, handoff } = await calls.invoke(z.json().parse({ connectionId: connection.id, name: tool.name, arguments: args }), AbortSignal.timeout(USE_MS));
        return handoff === null ? z.json().parse(value) : { content: [{ type: 'text', text: `${connection.label} is still working on it; its result can't be read from here.` }] };
      } catch (error) { throw new Error(this.problem(plugin, error)); }
    }
    throw new Error(`There is no plugin tool ${name} this connection may use`);
  }
}

/** A plugin's tool as an MCP client that calls it itself sees it. */
export interface NamedPluginTool { name: string; plugin: string; description: string; inputSchema: z.core.util.JSONType; annotations: z.core.util.JSONType }
/** Characters of a tool's name that every MCP client takes. */
const NAME_CHARACTERS = 64;
const nameOf = (prefix: string, tool: string): string => `${prefix}_${tool.replace(/[^A-Za-z0-9_-]+/gu, '_')}`.slice(0, NAME_CHARACTERS);
/** What the names of each plugin's tools begin with: its own name, numbered where another has the same. */
function prefixesOf(plugins: readonly AssistantPlugin[]): Map<string, string> {
  const prefixes = new Map<string, string>(), taken = new Set<string>(['gitspace']);
  for (const { connection } of plugins) {
    const base = connection.label.toLowerCase().replace(/[^a-z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 24) || 'plugin';
    let prefix = base;
    for (let n = 2; taken.has(prefix); n++) prefix = `${base}_${n}`;
    taken.add(prefix);
    prefixes.set(connection.id, prefix);
  }
  return prefixes;
}
const onlyLooks = (label: string): string => `This connection may only look in ${label}: the person changes that in GitSpace, Settings › MCP clients.`;
