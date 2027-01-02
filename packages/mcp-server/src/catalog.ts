import type { Tool } from '@modelcontextprotocol/server';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { accountRpcAuthority } from '@gitspace/protocol/account-rpc';
import { OPERATOR_SESSION_COMMANDS, requiredCapability, requiredAdministrativeCapability, requiresImageSelectionControl, requiresOperatorDecision, type DeviceScope } from '@gitspace/protocol/device-grant';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { wayAllows, type McpWay } from '@gitspace/protocol/mcp-way';
import { reviewedAnnotations } from './annotations.js';
import { toolDescriptions } from './descriptions.js';
import { ergonomicInputSchema, normalizeToolInput, TOOL_NAME_OVERRIDES, TOOL_TITLE_OVERRIDES } from './ergonomics.js';
export { normalizeToolInput };

/** The grant a catalog is built for: the backing device's capabilities and scope, and for an MCP connection how it works
 * with GitSpace. */
export interface CatalogGrant {
  capabilities: readonly string[];
  scope: DeviceScope;
  way?: McpWay | null;
}
export interface CatalogEntry { name: string; path: string; tool: Tool }

/** The remaining subscriptions are finite downloads, exposed only through their `*Page`/`page` query tool. */
export const pagedStreams: Record<string, true> = {
  'inspector.transcript': true,
  'inspector.repository.tree': true, 'inspector.artifacts.read': true, 'inspector.resources.read': true,
};
// Only what a browser alone can carry out: sign-in redirects and device codes, the GitHub App's manifest and install
// forms (their state is consumed by the browser callback) and private key upload, recording an install request the
// browser made on GitHub, a person's GitHub sign-in, the Slack app's pasted credentials and its install redirect,
// confirming a Slack link from an @GitSpace reply, pairing a Chrome, protected terminal bytes, and what a browser signs
// with its own key: a person's sign-in link, their review on GitHub, and who may join with GitHub. Decisions the person
// makes are tools for a connection granted `operator.decide` (`requiresOperatorDecision`). Also what somebody new goes
// through in the browser and what a team puts there, the two calls tabs from before `skills.library` make, which say less than it does, and a person's own
// chat with GitSpace, which no app or agent of theirs reads.
export const excluded = (path: string) => path.startsWith('providers.login.') || path.startsWith('personal.providers.login.') || path.startsWith('assistant.chat.') || [
  'mcp.composio.authorize', 'mcp.composio.reconnect', 'mcp.connections.signIn', 'terminals.live', 'runtime.browserTrust',
  'github.app.start', 'github.app.rotateKey', 'github.install.start', 'github.request.record', 'github.person.signIn', 'github.person.connect',
  'slack.credentials.set', 'slack.install', 'slack.link.preview', 'slack.link.confirm', 'settings.steps.get', 'settings.steps.set', 'settings.square.get', 'settings.square.set', 'settings.joining.get', 'settings.joining.set',
  'team.onboarding.get', 'team.onboarding.set', 'team.onboarding.people', 'team.onboarding.remind', 'skills.list', 'skills.update',
  'people.signInLink', 'team.join.set', 'team.join.waiting', 'team.join.admit', 'spaceApi.call', 'spaceApi.act', 'workspace.review.github',
  // The plugins' tools are listed by their own names, not by these two.
  'mcp.tools.list', 'mcp.tools.call',
].includes(path);
/** Without `operator.decide`, a session command that decides as the person is left out of the schema. */
function agentInputSchema(path: string, schema: Record<string, unknown>, decides: boolean): Record<string, unknown> {
  if (decides || path !== 'runtime.session') return schema;
  return { ...schema, allOf: [...(Array.isArray(schema.allOf) ? schema.allOf : []), {
    properties: { command: { properties: { type: { not: { enum: OPERATOR_SESSION_COMMANDS } } }, required: ['type'] } },
    required: ['command'],
  }] };
}
export const toolName = (path: string) => TOOL_NAME_OVERRIDES[path] ?? `gitspace_${path.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('.', '_').toLowerCase()}`;
const title = (path: string) => TOOL_TITLE_OVERRIDES[path] ?? path.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('.', ' ');
const objectSchema = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object' as const, properties, required, additionalProperties: false });
/** JSON Schema references are document-relative, including inside nested schemas. */
function embedSchema(value: unknown, pointer: string): unknown {
  if (Array.isArray(value)) return value.map(item => embedSchema(item, pointer));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    key === '$ref' && typeof item === 'string' && item.startsWith('#')
      ? `${pointer}${item.slice(1)}`
      : embedSchema(item, pointer),
  ]));
}

/** A query reviewed as read-only (`annotations.ts`). A mutation is never read-only, whatever its annotation says. */
export function isReadOnly(path: string): boolean {
  return gitspaceContract.procedures.get(path)?._def.kind === 'query' && reviewedAnnotations[path]?.readOnlyHint === true;
}

/** The input field of each procedure that carries a credential value. */
const SECRET_INPUT_FIELDS: Readonly<Record<string, string>> = {
  'providers.apiKey.set': 'key',
  'providers.keys.replace': 'key',
  'mcp.composio.setup.put': 'apiKey',
  'secrets.put': 'value',
  'secrets.account.put': 'value',
  'secrets.personal.set': 'value',
  'secrets.bot.set': 'value',
};
/** The credential values a call's input carries (`SECRET_INPUT_FIELDS`). */
export function inputSecrets(path: string, input: unknown): string[] {
  const field = SECRET_INPUT_FIELDS[path];
  if (!field || !input || typeof input !== 'object' || !(field in input)) return [];
  const credential = Reflect.get(input, field);
  return typeof credential === 'string' && credential.length > 0 ? [credential] : [];
}

/** Whether the grant may call `path` (with `input`, when the call's input decides). */
export function toolAllowed(grant: CatalogGrant, path: string, input?: unknown): boolean {
  const procedure = gitspaceContract.procedures.get(path);
  if (!procedure || !accountRpcAuthority(path) || excluded(path) || !grant.capabilities.includes(requiredCapability(path, procedure._def.kind))) return false;
  if (requiresOperatorDecision(path, input) && !grant.capabilities.includes('operator.decide')) return false;
  // It waits for what an ask began.
  if (path === 'assistant.wait' && !toolAllowed(grant, 'assistant.ask')) return false;
  const readOnly = reviewedAnnotations[path]?.readOnlyHint === true;
  if (procedure._def.kind !== 'mutation' && !readOnly && !grant.capabilities.includes('rpc.write')) return false;
  if (path === 'machines' && !grant.capabilities.includes('fleet.control')) return false;
  const admin = requiredAdministrativeCapability(path, input);
  if (admin && (grant.scope.kind !== 'user' || !grant.capabilities.includes('rpc.write') || !grant.capabilities.includes(admin))) return false;
  if (!wayAllows(grant.way ?? null, path, readOnly)) return false;
  return !requiresImageSelectionControl(path, input) || grant.capabilities.includes('deployment.control');
}

for (const [path, procedure] of gitspaceContract.procedures) {
  if (!accountRpcAuthority(path)) throw new Error(`Missing RPC authority: ${path}`);
  if (excluded(path) || pagedStreams[path]) continue;
  if (procedure._def.kind === 'subscription') throw new Error(`Subscription without a page tool: ${path}`);
  if (!toolDescriptions[path]) throw new Error(`Missing MCP tool description: ${path}`);
  if (!reviewedAnnotations[path]) throw new Error(`Missing MCP tool annotation: ${path}`);
}

/** Every tool the grant may call, in contract order: the MCP server's `tools/list`. */
export function buildToolCatalog(grant: CatalogGrant): CatalogEntry[] {
  const names = new Set<string>();
  const entries: CatalogEntry[] = [];
  for (const [path] of gitspaceContract.procedures) {
    if (pagedStreams[path] || !toolAllowed(grant, path)) continue;
    const authority = accountRpcAuthority(path);
    const representation = procedureJsonRepresentation(path);
    const name = toolName(path);
    if (names.has(name)) throw new Error('MCP tool name collision');
    names.add(name);
    // A page's picture goes back as an image, not as data: such an answer has no output schema.
    entries.push({ name, path, tool: {
      name, title: title(path), description: `${toolDescriptions[path]} Authority: ${authority}.${authority === 'machine' ? ' Supply the explicit machineId; no holder or default machine is selected.' : ''}`,
      inputSchema: ergonomicInputSchema(path, agentInputSchema(path, representation.inputSchema, grant.capabilities.includes('operator.decide')), isReadOnly(path)) as Tool['inputSchema'],
      ...(path === 'assistant.browse' ? {} : { outputSchema: objectSchema({ result: embedSchema(representation.outputSchema, '#/properties/result') }) as Tool['outputSchema'] }),
      annotations: reviewedAnnotations[path],
    } });
  }
  return entries;
}

/** Read-only tools the assistant does not get: bulk or streamed payloads, and sensitive raw data. */
export const ASSISTANT_DENY: Readonly<Record<string, string>> = {
  'runtime.snapshot': 'the whole runtime snapshot',
  'runtime.watch': 'an event stream',
  'chatter.watch': 'an event stream',
  'audit.export': 'a bulk export',
  'waitFor': 'a wait longer than an answer may take',
  'assistant.wait': 'its own answer',
  'workspace.search': 'the same search as find_workspaces with a query',
  'inspector.transcriptContent': 'full conversation row content',
  'inspector.traces.get': 'a whole transcript synced from outside',
  'inspector.repository.file': 'file content',
  'inspector.resources.readPage': 'resource content',
  'inspector.artifacts.readPage': 'artifact content',
  'inspector.artifacts.file': 'a file download link',
  'environment.runLog': 'lifecycle run output',
  'mcp.composio.catalog': 'a bulk third-party catalog',
  'skills.read': 'a skill’s whole text',
  'mail.messages.read': 'untrusted full email body content',
};
/** Read-only tools reviewed for the assistant. A new read-only tool must be added here or to `ASSISTANT_DENY`. */
export const ASSISTANT_ALLOW: Readonly<Record<string, true>> = Object.fromEntries([
  'machines', 'machine.image.list', 'machine.image.defaults.get', 'machine.profiles.list', 'scripts.list', 'scripts.get', 'scripts.approvers', 'scripts.review', 'scripts.standing', 'scripts.asks',
  'settings.get', 'settings.git.get', 'settings.runtime.get', 'settings.state', 'settings.agent.get',
  'people.list', 'people.get', 'people.presence', 'people.connections', 'people.notices', 'people.stars', 'people.left.list', 'people.news', 'bots.secretRequests.list', 'board', 'needsYou.list', 'needsYou.workspaces', 'workspace.review.list', 'workspace.review.get', 'workspace.review.since', 'workspace.review.owners',
  'projects.members.list', 'projects.sites.get', 'projects.testPeople.get', 'settings.sites.get', 'projectRoles.list', 'team.domains.list', 'team.join.get', 'team.join.preview', 'team.repositories.list', 'team.repositories.preview', 'invites.list', 'audit.list', 'deployment.status',
  'secrets.list', 'secrets.account.list', 'secrets.rule.get', 'secrets.personal.list', 'secrets.personal.asked', 'secrets.bot.list', 'secrets.asks.list', 'secrets.asks.people', 'secrets.asks.waiting', 'secrets.uses', 'configuration.values.get',
  'inference.list', 'inference.team', 'inference.models', 'providers.list', 'providers.keys.list', 'providers.usage', 'providers.serviceUsage', 'providers.models', 'credits.view',
  'personal.providers.list', 'personal.providers.usage', 'personal.models.list', 'devices.list',
  'environment.state', 'environment.get', 'environment.serviceTokens', 'environment.serviceShares', 'environment.revisions.list', 'environment.revisions.get',
  'storageIncidents.list',
  'github.state', 'github.person.get', 'github.person.email', 'github.projectAccess', 'github.repositoryAccess', 'github.remoteAccess',
  'slack.get', 'slack.links.get',
  'mcp.connections.list', 'mcp.connections.status', 'mcp.assistant.get', 'mcp.composio.setup.get', 'mcp.composio.tools', 'mcp.grants.list', 'mcp.grants.own',
  'automations.list', 'automations.runs', 'automations.test', 'automations.events', 'automations.authors', 'automations.overview', 'automations.exceptions.list', 'automations.codemodeChannels', 'automations.codemodeReceipts', 'spaceApi.get', 'spaceApi.test',
  'chatter.topics', 'chatter.issues', 'chatter.volumes', 'chatter.hearings', 'chatter.digestPreview',
  'skills.library',
  'ghost.ask',
  'inspector.view', 'inspector.transcriptPage', 'inspector.availability', 'inspector.overview', 'inspector.journal.list', 'inspector.traces.list',
  'inspector.guide.diff', 'inspector.guide.revisions', 'inspector.guide.get', 'inspector.guide.shares.list', 'inspector.review.list',
  'inspector.repository.treePage', 'inspector.repository.status', 'inspector.repository.diff',
  'inspector.artifacts.list', 'inspector.artifacts.versions', 'inspector.artifacts.shares.list',
  'project.list', 'project.repositoryChange', 'project.uncommittedFiles', 'project.remote.checkInterval', 'project.operation',
  'space.view', 'workspace.stackStatus', 'workspace.peek', 'workspace.handle.read', 'workspace.saves.list', 'workspace.saves.read', 'workspace.notes.list', 'workspace.data.list',
  'mail.config', 'mail.contacts.list', 'mail.addresses.list', 'mail.messages.list', 'mail.blocked.list',
].map((path) => [path, true]));

/** A path the assistant's read-only catalog may hold for some grant: a reviewed read-only query that runs in the
 * cloud (`answerInCloud` serves no machine-authority procedure), is not browser-only and decides nothing as the person. */
export function assistantCandidate(path: string): boolean {
  return isReadOnly(path) && accountRpcAuthority(path) === 'cloud' && !excluded(path) && !requiresOperatorDecision(path);
}

/** The assistant's tools for a grant: the grant's catalog filtered to reviewed, allowed read-only tools. */
export function buildReadOnlyCatalog(grant: CatalogGrant): CatalogEntry[] {
  return buildToolCatalog(grant).filter((entry) => assistantCandidate(entry.path) && ASSISTANT_ALLOW[entry.path] === true);
}
