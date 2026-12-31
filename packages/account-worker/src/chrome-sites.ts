// Which sites agents open in a Chrome: the project's list, and for a person's own Chrome also theirs (`own-sites.ts`).
import { commonBrowserSites } from '@gitspace/protocol-environment/browser-origin';
import { accountObject, principalObject } from './account-objects.js';
import type { OwnSitesView } from './own-sites.js';
import type { StoredSite } from './project-sites.js';
import { acrossRelease } from './release-worker.js';

/** A project and the sites it allows, as patterns. */
export interface ProjectAllows { projectId: string; allowed: readonly string[] }

/** Project `projectId`'s list, with what waits for a Lead. Its base workspace first takes over what its Environment
 * declares, where that hasn't happened yet. */
export async function projectSites(env: Env, userId: string, projectId: string): Promise<StoredSite[]> {
  const project = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const { sites, adopted } = await acrossRelease(() => project.sites());
  if (adopted) return sites;
  try { await accountObject(env.SPACE_AUTHORITY, `${userId}:${projectId}`).refreshBrowserOrigins({ projectId, workspaceId: projectId }); }
  // The repository can't be read now: the next read takes it over.
  catch (error) { console.warn(JSON.stringify({ event: 'project_sites_not_adopted', projectId, message: error instanceof Error ? error.message : String(error) })); return sites; }
  return (await project.sites()).sites;
}

/** Person `owner`'s list, met by `projects`. A project their Chrome was approved for before people had a list goes on as it
 * did: its sites are on the list, and those it allows later. */
export async function ownSites(env: Env, owner: string, projects: readonly ProjectAllows[]): Promise<OwnSitesView> {
  const own = principalObject(env.USER_SETTINGS, owner);
  const list = await acrossRelease(() => own.sitesFor(projects));
  const open = projects.filter(({ projectId }) => list.projects[projectId] === undefined);
  if (open.length === 0) return list;
  const before = await acrossRelease(() => accountObject(env.RELAY, env.RELAY_NAME).browserApprovedBeforeLists(owner));
  const kept = open.filter(({ projectId }) => before.includes(projectId));
  return kept.length > 0 ? own.keepSitesOf(kept, projects) : list;
}

/** Which of `sites`, which project `projectId` allows, agents open in a Chrome of `owner`: all of them in the team's
 * (null). */
export async function chromeSites<Site extends { pattern: string }>(env: Env, projectId: string, owner: string | null, sites: readonly Site[]): Promise<Site[]> {
  if (owner === null) return [...sites];
  return commonBrowserSites(sites, (await ownSites(env, owner, [{ projectId, allowed: sites.map(({ pattern }) => pattern) }])).patterns);
}
