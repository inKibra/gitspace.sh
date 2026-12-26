// Plugins whose sign-in is missing or ran out, for who signs them in: a person their own, an Owner or Admin the team's.
// One no project uses waits for nobody. Which projects use one is each project's to say, so that is asked only while a
// plugin needs signing in.
import { accountObject, principalObject } from '../account-objects.js';
import { waitsForSignIn } from '../local-mcp.js';
import { connectionGrant } from '../project-authority.js';
import { acrossRelease } from '../release-worker.js';
import { joined, type NeedRow, type NeedsReader, type NeedsSource } from './reader.js';

export const pluginNeeds: NeedsSource = {
  part: 'plugins',
  async read(reader: NeedsReader) {
    const { env, userId, viewer: { principalId } } = reader;
    const [own, team] = await Promise.all([
      principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, 'personal'), reader.staff ? accountObject(env.USER_MCP_CONNECTIONS, userId).list(userId, 'team') : [],
    ]);
    const out = [...own, ...team].filter(waitsForSignIn);
    if (out.length === 0) return [];
    const projects = [...(await reader.projects()).values()];
    const grants = await Promise.all(projects.map(({ id }) => acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${userId}:${id}`).connectionGrants([principalId]))));
    return out.flatMap((connection): NeedRow[] => {
      const on = projects.filter((_, at) => { const here = grants[at], grant = here === undefined ? undefined : connectionGrant(here, connection); return grant?.enabled === true && (grant.projectSpaceEnabled || grant.workspacesEnabled); });
      if (on.length === 0) return [];
      const mine = connection.scope === 'personal', key = `${mine ? 'mine' : 'team'}:${connection.id}`;
      return [{
        id: `sign-in:${key}`, page: mine ? 'my-plugins' : 'plugins', item: key, projectIds: on.map(({ id }) => id), since: connection.statusCheckedAt,
        title: connection.status === 'expired' ? `The sign-in to ${connection.label} ran out` : `Sign in to ${connection.label}`,
        text: `Agents in ${on.length > 2 ? `${on.length} projects` : joined(on.map(({ name }) => name))} can’t use it until you do.`,
        action: { label: 'Sign in…', does: 'read' },
      }];
    });
  },
};
