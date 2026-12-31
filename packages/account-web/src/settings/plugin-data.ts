// The plugins Settings › Plugins shows, read from the account, and the changes the page makes to them. Each change reads
// the plugin as it is at that moment (`latest`), so an Undo pressed later still names the current revision.
import type { ComposioPluginToolkitRpcView, ComposioSetupRpcView, ComposioToolPolicy, McpConnectionRpcView, ProjectMcpGrantRpcView } from '@gitspace/protocol/mcp-contract';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { rpcClient } from '../rpc-client.js';
import { valueOf, type Answer } from './page-parts.js';
import { placeOf, placeSaid, switchesOf, type Place } from './on-in.js';
import { refusalOf } from './team-kit.js';

/** A plugin the viewer sees: their own (`mine`) or the team's. `key`: its row's address, since the two may share an id.
 * `assistant`: their assistant uses it, a plugin of their own. `grants`: what decides in each of the viewer's projects, by
 * project id; none where it was never turned on. */
export interface Plugin { key: string; connection: McpConnectionRpcView; mine: boolean; assistant: boolean; grants: ReadonlyMap<string, ProjectMcpGrantRpcView> }
export const pluginKey = ({ scope, id }: Pick<McpConnectionRpcView, 'scope' | 'id'>): string => `${scope === 'personal' ? 'mine' : 'team'}:${id}`;

/** Where a plugin is on in a project; null where nobody set it, so it is off. */
export function placeIn(plugin: Plugin, projectId: string): Place | null {
  const grant = plugin.grants.get(projectId);
  return grant === undefined ? null : grant.enabled ? placeOf(grant) : 'off';
}
/** The projects a plugin is on in, or would be again once it is turned back on. */
export function onProjects(plugin: Plugin): ReadonlySet<string> {
  return new Set([...plugin.grants.keys()].filter((projectId) => (placeIn(plugin, projectId) ?? 'off') !== 'off'));
}

type Projects = readonly { id: string; name: string }[];
async function readPlugins(projects: Projects): Promise<Plugin[]> {
  const connections = await valueOf(rpcClient.mcp.connections.list({}));
  const personal = connections.some(({ scope }) => scope === 'personal');
  // Read beside the grants; without an own plugin there is nothing to keep.
  const assistant = personal ? valueOf(rpcClient.mcp.assistant.get({})) : Promise.resolve({ kept: [] });
  const grants = await Promise.all(projects.map(async ({ id: projectId }) => {
    const [all, own] = await Promise.all([valueOf(rpcClient.mcp.grants.list({ projectId })), personal ? valueOf(rpcClient.mcp.grants.own({ projectId })) : []]);
    return { projectId, all, own };
  }));
  const { kept } = await assistant;
  return connections.map((connection): Plugin => {
    const mine = connection.scope === 'personal';
    const decides = grants.flatMap(({ projectId, all, own }) => {
      const grant = (mine ? own.find(({ connectionId }) => connectionId === connection.id) : undefined) ?? all.find(({ connectionId }) => connectionId === connection.id);
      return grant ? [[projectId, grant] as const] : [];
    });
    return { key: pluginKey(connection), connection, mine, assistant: mine && !kept.includes(connection.id), grants: new Map(decides) };
  });
}

/** A plugin whose machine is offline, waiting for the viewer to turn it on all the same. `place` null: in every project
 * of `projectIds`, for all agents. */
export interface OfflineAsk { plugin: Plugin; projectIds: readonly string[]; place: Place }

export interface PluginData {
  /** Null while they are first read. */
  plugins: readonly Plugin[] | null;
  /** Why they could not be read. */
  problem: string | null;
  reload(): Promise<void>;
  composio: ComposioSetupRpcView | null;
  /** The apps Composio offers; null while they are read, which asks Composio. */
  apps: readonly ComposioPluginToolkitRpcView[] | null;
  /** Whether a change to this plugin runs. */
  busy(key: string): boolean;
  /** Turns a plugin on or off in projects. One whose machine is offline asks first (`ask`), unless `anyway`. */
  setPlaces(plugin: Plugin, projectIds: readonly string[], place: Place, anyway?: boolean): Promise<string | null>;
  ask: OfflineAsk | null;
  forgetAsk(): void;
  setEnabled(plugin: Plugin, enabled: boolean): void;
  /** Lets the viewer's assistant use a plugin of their own, or keeps it from it. */
  setAssistant(plugin: Plugin, on: boolean): void;
  setTools(plugin: Plugin, policy: ComposioToolPolicy, done: string): void;
  /** Makes any other change to plugin `key`, says `done` on the page's line, and answers its refusal. */
  run(key: string, operation: string, work: () => Promise<void>, done: string | null, undo?: () => Promise<void>): Promise<string | null>;
  /** A plugin as it is now. */
  now(key: string): Plugin;
}

/** `said` and `failed`: the page's change line. */
export function usePlugins(projects: Projects, { said, failed }: { said(text: string, undo?: () => Promise<void>): void; failed(text: string): void }): PluginData {
  const [plugins, setPlugins] = useState<readonly Plugin[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [composio, setComposio] = useState<ComposioSetupRpcView | null>(null);
  const [apps, setApps] = useState<readonly ComposioPluginToolkitRpcView[] | null>(null);
  const [ask, setAsk] = useState<OfflineAsk | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const running = useRef(new Set<string>());
  const latest = useRef<readonly Plugin[]>([]);
  const reading = useRef(0);
  const keep = (next: readonly Plugin[]) => { latest.current = next; setPlugins(next); };
  const named = projects.map(({ id }) => id).join('|');
  const list = useRef(projects);
  list.current = projects;
  const reload = useCallback(async () => {
    const round = ++reading.current;
    const [read, setup, catalog] = [readPlugins(list.current), valueOf(rpcClient.mcp.composio.setup.get({})), valueOf(rpcClient.mcp.composio.catalog({}))];
    setup.then(setComposio, () => undefined);
    // Without the catalog an app has only its name, and connecting one says why there is none to pick.
    catalog.then(({ toolkits }) => setApps(toolkits), () => setApps([]));
    try {
      const next = await read;
      if (round !== reading.current) return;
      keep(next);
      setProblem(null);
    } catch (error) { if (round === reading.current) setProblem(refusalOf(error, 'Read plugins')); }
  }, []);
  useEffect(() => { void reload(); }, [named, reload]);

  const now = (key: string): Plugin => {
    const found = latest.current.find((plugin) => plugin.key === key);
    if (!found) throw new Error('This plugin was removed.');
    return found;
  };
  const patch = (key: string, change: (plugin: Plugin) => Plugin) => keep(latest.current.map((plugin) => plugin.key === key ? change(plugin) : plugin));
  const run: PluginData['run'] = async (key, operation, work, done, undo) => {
    if (running.current.has(key)) return 'Something else is still running on it. Try again when that is done.';
    running.current.add(key);
    setPending(new Set(running.current));
    try {
      await work();
      if (done !== null) said(done, undo);
      return null;
    } catch (error) {
      const refusal = refusalOf(error, operation);
      failed(refusal);
      return refusal;
    } finally {
      running.current.delete(key);
      setPending(new Set(running.current));
    }
  };
  /** `valueOf` for a change: one refused because the plugin changed meanwhile reads the plugins again. */
  const saved = async <T>(request: Promise<Answer<T>>): Promise<T> => {
    try { return await valueOf(request); }
    catch (error) {
      if (!rpcErrors.mcpRevisionConflict.is(error)) throw error;
      await reload();
      throw new Error('Someone changed it meanwhile. This page now shows how it is. Try again.');
    }
  };
  const writePlace = async (key: string, projectId: string, place: Place, anyway: boolean) => {
    const { connection, grants } = now(key);
    const grant = await saved(rpcClient.mcp.grants.put({
      projectId, connectionId: connection.id, scope: connection.scope, enabled: place !== 'off', ...switchesOf(place), expectedRevision: grants.get(projectId)?.revision ?? 0, ...(anyway ? { confirmOffline: true } : {}),
    }));
    patch(key, (plugin) => ({ ...plugin, grants: new Map(plugin.grants).set(projectId, grant) }));
  };
  const writeEnabled = async (key: string, enabled: boolean) => {
    const { connection } = now(key);
    const next = await saved(rpcClient.mcp.connections.setEnabled({ scope: connection.scope, connectionId: connection.id, expectedRevision: connection.revision, enabled }));
    patch(key, (plugin) => ({ ...plugin, connection: next }));
  };
  const writeTools = async (key: string, toolPolicy: ComposioToolPolicy) => {
    const { connection } = now(key);
    const next = await saved(rpcClient.mcp.composio.updateTools({ scope: connection.scope, connectionId: connection.id, expectedRevision: connection.revision, toolPolicy }));
    patch(key, (plugin) => ({ ...plugin, connection: next }));
  };

  return {
    plugins, problem, reload, composio, apps, ask, forgetAsk: () => setAsk(null), busy: (key) => pending.has(key), run, now,
    async setPlaces(plugin, projectIds, place, anyway = false) {
      const { key, connection } = plugin;
      const before = projectIds.map((projectId) => [projectId, placeIn(plugin, projectId) ?? 'off'] as const);
      const [only] = projectIds;
      const project = projects.find(({ id }) => id === only)?.name ?? 'this project';
      return run(key, `Turn ${connection.label} on or off`, async () => {
        try { for (const projectId of projectIds) await writePlace(key, projectId, place, anyway); }
        catch (error) {
          if (!rpcErrors.mcpHostOffline.is(error)) throw error;
          setAsk({ plugin, projectIds, place });
          return;
        }
        said(projectIds.length === 1 ? placeSaid(connection.label, project, place) : `${connection.label} is on in all ${projectIds.length} projects.`,
          async () => { for (const [projectId, was] of before) await writePlace(key, projectId, was, true); });
      }, null);
    },
    setEnabled(plugin, enabled) {
      const { key, connection } = plugin;
      const on = projects.filter(({ id }) => onProjects(plugin).has(id)).map(({ name }) => name);
      const back = on.length === 0 ? 'is on nowhere until you pick a project' : `is back on in ${on.length > 2 ? `${on.length} projects` : on.join(' and ')}`;
      void run(key, `Turn ${connection.label} ${enabled ? 'on' : 'off'}`, () => writeEnabled(key, enabled), enabled ? `${connection.label} ${back}.` : `${connection.label} is off everywhere.`, () => writeEnabled(key, !enabled));
    },
    setAssistant(plugin, on) {
      const { key, connection } = plugin;
      const write = async (to: boolean) => {
        const { kept } = await saved(rpcClient.mcp.assistant.set({ connectionId: connection.id, on: to }));
        patch(key, (now) => ({ ...now, assistant: !kept.includes(connection.id) }));
      };
      void run(key, 'Change what your personal agent uses', () => write(on), on ? `Your personal agent uses ${connection.label}.` : `Your personal agent no longer uses ${connection.label}.`, () => write(!on));
    },
    setTools(plugin, policy, done) {
      const { key, connection } = plugin;
      if (connection.transport.type !== 'composio') return;
      const { groups, allow, deny } = connection.transport.toolPolicy;
      void run(key, 'Save what agents may do with it', () => writeTools(key, policy), done, () => writeTools(key, { groups: { ...groups }, allow: [...allow], deny: [...deny] }));
    },
  };
}

/** Opens a sign-in page in a window of its own, which the browser allows only while it handles the click: `start` answers
 * the page, or null when none is needed. Where windows are blocked, the page opens here. */
export async function inWindow(name: string, start: () => Promise<string | null>): Promise<void> {
  const opened = window.open('', name, 'popup,width=720,height=760');
  try {
    const page = await start();
    if (page === null) opened?.close();
    else if (opened) opened.location.href = page;
    else window.location.assign(page);
  } catch (error) {
    opened?.close();
    throw error;
  }
}
