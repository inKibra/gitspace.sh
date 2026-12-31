// How an app works with GitSpace over MCP, which the person chooses when they connect it: through their personal agent,
// which finds, does and signs in to everything itself, so the app sees two tools; or straight to the tools, by group.
// Either way the connection's permissions (its device grant) are the most it may do; this only narrows what it sees.
import { z } from 'zod';
import type { DeviceCapability } from './device-grant.js';

/** What an app gets of a group of tools or a plugin. */
export const MCP_REACHES = ['off', 'look', 'change'] as const;
export type McpReach = (typeof MCP_REACHES)[number];

/** The groups of tools, in the order they are chosen in. */
export const MCP_TOOL_GROUPS = [
  { id: 'work', name: 'Workspaces and agents', about: 'Start and follow workspaces, talk to agents, the board and Needs you.' },
  { id: 'review', name: 'Reviews and files', about: 'Goals, changes, comments, files and pull requests.' },
  { id: 'browser', name: 'A cloud browser', about: 'Open and use web pages and your running apps, with nobody’s logins.' },
  { id: 'automations', name: 'Automations and apps', about: 'What runs on a schedule or by itself, and dashboards.' },
  { id: 'environment', name: 'Environment and secrets', about: 'Setup, checks, scripts and secrets. A secret’s value is never shown.' },
  { id: 'machines', name: 'Machines', about: 'Your computers and cloud machines.' },
  { id: 'mail', name: 'Mail', about: 'What workspaces receive and send.' },
  { id: 'people', name: 'People and access', about: 'Who is in the team and in each project.' },
  { id: 'settings', name: 'Settings and spending', about: 'Models, credits, plugins, GitHub and Slack.' },
] as const;
export type McpToolGroup = (typeof MCP_TOOL_GROUPS)[number]['id'];
export const mcpToolGroupSchema = z.enum(['work', 'review', 'browser', 'automations', 'environment', 'machines', 'mail', 'people', 'settings']);

/** The group of the procedures below each path; the longest that fits a procedure counts. */
const GROUP_OF: Readonly<Record<string, McpToolGroup>> = {
  runtime: 'work', board: 'work', waitFor: 'work', needsYou: 'work', assistant: 'work', ghost: 'work', chatter: 'work', workspace: 'work', space: 'work', terminals: 'work', project: 'work',
  inspector: 'review', 'workspace.review': 'review',
  'assistant.browse': 'browser',
  automations: 'automations', spaceApi: 'automations',
  environment: 'environment', secrets: 'environment', scripts: 'environment', configuration: 'environment', 'projects.sites': 'environment', 'projects.testPeople': 'environment', 'settings.sites': 'environment', 'project.remote': 'environment',
  machines: 'machines', machine: 'machines',
  mail: 'mail',
  people: 'people', bots: 'people', 'projects.members': 'people', projectRoles: 'people', team: 'people', invites: 'people', devices: 'people', audit: 'people',
  settings: 'settings', inference: 'settings', providers: 'settings', credits: 'settings', personal: 'settings', github: 'settings', slack: 'settings', mcp: 'settings', skills: 'settings', speech: 'settings', deployment: 'settings', storageIncidents: 'settings', incidents: 'settings',
};
/** The group procedure `path` is in; null for one nobody has sorted. */
export function mcpToolGroup(path: string): McpToolGroup | null {
  for (let prefix = path; prefix !== ''; prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf('.')))) {
    if (Object.hasOwn(GROUP_OF, prefix)) return GROUP_OF[prefix] ?? null;
  }
  return null;
}

/** `agent`: through the personal agent, `plugins`: with the person's plugins. `tools`: straight to the tools; a group or
 * plugin (by its connection's id) that is not named is off. */
export const mcpWaySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), plugins: z.boolean() }).strict(),
  z.object({ kind: z.literal('tools'), groups: z.partialRecord(mcpToolGroupSchema, z.enum(MCP_REACHES)), plugins: z.record(z.string().min(1).max(160), z.enum(MCP_REACHES)) }).strict(),
]);
export type McpWay = z.infer<typeof mcpWaySchema>;

/** Whether a connection that works in `way` gets procedure `path`; null: a connection from before there were ways, which
 * gets every tool its permissions let. */
export function wayAllows(way: McpWay | null, path: string, readOnly: boolean): boolean {
  if (way === null || way.kind === 'agent') return true;
  const group = mcpToolGroup(path), reach = group === null ? 'off' : way.groups[group] ?? 'off';
  return reach === 'change' || reach === 'look' && readOnly;
}
/** What a connection that works in `way` gets of plugin `connectionId`. */
export function pluginReach(way: McpWay | null, connectionId: string): McpReach {
  if (way === null) return 'off';
  return way.kind === 'agent' ? way.plugins ? 'change' : 'off' : way.plugins[connectionId] ?? 'off';
}
/** Whether a connection that works in `way` gets any plugin. */
export function wayHasPlugins(way: McpWay | null): boolean {
  if (way === null) return false;
  return way.kind === 'agent' ? way.plugins : Object.values(way.plugins).some((reach) => reach !== 'off');
}

/** The permissions a way needs, of those that take no passkey: for the agent, `changes` says whether it may change
 * anything; for the tools, the groups do. */
export function wayCapabilities(way: McpWay, changes: boolean): DeviceCapability[] {
  if (way.kind === 'agent') return ['rpc.read', 'session.prompt', ...(changes ? ['rpc.write', 'fleet.control'] satisfies DeviceCapability[] : [])];
  const reaches = [...Object.values(way.groups), ...Object.values(way.plugins)];
  return [
    ...(reaches.some((reach) => reach !== 'off') ? ['rpc.read'] satisfies DeviceCapability[] : []),
    ...(reaches.includes('change') ? ['rpc.write'] satisfies DeviceCapability[] : []),
    ...(way.groups.work === 'change' || way.groups.browser === 'change' ? ['session.prompt'] satisfies DeviceCapability[] : []),
    ...(way.groups.machines === 'change' ? ['fleet.control'] satisfies DeviceCapability[] : []),
  ];
}
