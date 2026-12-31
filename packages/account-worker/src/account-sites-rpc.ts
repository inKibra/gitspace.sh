// Which sites agents open in somebody's Chrome (`projects.sites`, `settings.sites`): a project's list, a person's own, and a
// person's answer to an agent that needs a site (`ask_site`), which changes the lists with their rights.
import { sitePatternOf, type OwnSites, type ProjectSite, type ProjectSites, type SiteAnswer } from '@gitspace/protocol/browser-sites';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { BrowserOriginPatternSchema, browserOriginMatches, type BrowserSiteLevel } from '@gitspace/protocol-environment';
import { browserOriginCovers } from '@gitspace/protocol-environment/browser-origin';
import { BROWSER_SITE_LEVELS } from '@gitspace/protocol-environment/browser-site-level';
import { SITE_CHOICES, SITE_OPENED } from '@gitspace/protocol-runtime';
import {
  answerSiteQuestionContract, changeOwnSitesContract, decideProjectSiteContract, getOwnSitesContract, getProjectSitesContract, putProjectSiteContract, removeProjectSiteContract, type PersonView,
} from '@gitspace/protocol/rpc-contract';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject, principalObject } from './account-objects.js';
import { ownSites, projectSites } from './chrome-sites.js';
import type { ProjectViewer } from './project-authority.js';
import type { SiteAsk, StoredSite } from './project-sites.js';
import { acrossRelease } from './release-worker.js';
import { projectRefusal } from './runtime-access.js';
import { whoMay } from './whom-to-ask.js';

const LEVEL_WORDS: Record<BrowserSiteLevel, string> = { read: 'to look, not to click or type', interact: 'to click and type, without scripts', full: 'scripts too' };
const rank = (level: BrowserSiteLevel): number => BROWSER_SITE_LEVELS.indexOf(level);

function patternOf(text: string): string {
  const pattern = BrowserOriginPatternSchema.safeParse(sitePatternOf(text));
  if (!pattern.success) throw new Error('Write a site as example.com or *.example.com');
  return pattern.data;
}
/** A stored site as people read it. */
function siteView({ pattern, level, app, by, proposed }: StoredSite, people: readonly PersonView[]): ProjectSite {
  const person = by === null ? undefined : people.find(({ principalId }) => principalId === by);
  return { pattern, level, app, by: by === null ? null : person?.displayName ?? person?.email ?? 'Somebody who left', proposed };
}

export function siteProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const { principalId } = viewer, starter = { principalId, via: null, deviceId: null };
  const index = accountObject(env.USER_PROJECTS, userId), own = principalObject(env.USER_SETTINGS, principalId);
  const projectOf = (projectId: string) => accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
  const mayAllow = async (projectId: string): Promise<boolean> => projectRefusal(await index.projectAccess(viewer, projectId), 'project.settings') === null;

  async function project(projectId: string): Promise<ProjectSites> {
    const [sites, may, people] = await Promise.all([projectSites(env, userId, projectId), mayAllow(projectId), accountObject(env.CREDENTIALS, userId).teamPeople()]);
    return { sites: sites.map((site) => siteView(site, people)), mayAllow: may, leads: await whoMay(env, userId, people, { projectId, may: { project: 'project.settings' }, except: null }) };
  }
  /** Answers the questions that waited for what was decided of a site. The decision stands where one can't be told: its
   * agent finds the site open, or not, when it goes on. */
  async function tell(projectId: string, asks: readonly SiteAsk[], choice: string, text: string): Promise<void> {
    await Promise.all(asks.map(async ({ workspaceId, questionId }) => {
      try { await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`).runtimeSiteAnswered({ projectId, workspaceId }, { questionId, choice, text, starter }); }
      catch (error) { console.error(JSON.stringify({ event: 'site_decision_untold', workspaceId, questionId, message: error instanceof Error ? error.message : String(error) })); }
    }));
  }
  const opened = (pattern: string, level: BrowserSiteLevel): string => `${pattern} is open to you in the user's Chrome now, ${LEVEL_WORDS[level]}. Go on there with web_browser, source "relay".`;
  const notOpened = (pattern: string): string => `${pattern} was not allowed for this project. Go on in the cloud browser (source "headless"), or without it.`;

  async function put({ projectId, pattern: text, level, app }: { projectId: string; pattern: string; level: BrowserSiteLevel; app: boolean }): Promise<ProjectSites> {
    const pattern = patternOf(text), allowed = await mayAllow(projectId);
    if (!allowed && (await projectSites(env, userId, projectId)).some((site) => site.pattern === pattern && !site.proposed)) throw new Error(`${pattern} is allowed already`);
    const asks = await acrossRelease(() => projectOf(projectId).putSite({ pattern, level, app, by: principalId, allowed }));
    await tell(projectId, asks, SITE_OPENED, opened(pattern, level));
    return project(projectId);
  }
  async function decide({ projectId, pattern, allow }: { projectId: string; pattern: string; allow: boolean }): Promise<ProjectSites> {
    const decided = await acrossRelease(() => projectOf(projectId).decideSite(pattern, allow, principalId));
    if (decided === null) throw new Error(`${pattern} no longer waits: somebody decided it already`);
    await tell(projectId, decided.asks, allow ? SITE_OPENED : SITE_CHOICES.cloud, allow ? opened(pattern, decided.level) : notOpened(pattern));
    return project(projectId);
  }
  async function remove({ projectId, pattern }: { projectId: string; pattern: string }): Promise<ProjectSites> {
    const site = (await projectSites(env, userId, projectId)).find((entry) => entry.pattern === pattern);
    if (!site) return project(projectId);
    if (!await mayAllow(projectId) && !(site.proposed && site.by === principalId)) throw new Error('Only a Lead of this project takes a site off its list');
    await tell(projectId, await acrossRelease(() => projectOf(projectId).removeSite(pattern, principalId)), SITE_CHOICES.cloud, notOpened(pattern));
    return project(projectId);
  }
  async function answer({ projectId, workspaceId, questionId, answer: chosen, level }: { projectId: string; workspaceId: string; questionId: string; answer: SiteAnswer; level: BrowserSiteLevel }): Promise<void> {
    const ask = { workspaceId, questionId };
    const asked = await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`).runtimeSiteQuestion({ projectId, workspaceId }, questionId);
    if (!asked) throw new Error('This question is answered already');
    const { host, owner } = asked;
    if (chosen === 'cloud') return tell(projectId, [ask], SITE_CHOICES.cloud, `Use the cloud browser (source "headless") for ${host}, not the user's Chrome.`);
    if (chosen === 'no') return tell(projectId, [ask], SITE_CHOICES.no, `The user doesn't want you to open ${host}. Go on without it, and say in your answer what you couldn't check.`);
    if (owner !== null && owner.principalId !== principalId) throw new Error(`This is about ${owner.name}’s Chrome: only they can open a site there`);
    const matching = (await projectSites(env, userId, projectId)).filter((site) => !site.proposed && browserOriginMatches(site.pattern, host));
    const enough = matching.length > 0 && matching.every((site) => rank(site.level) >= rank(asked.level)), may = enough || await mayAllow(projectId);
    if (!may && chosen === 'open') throw new Error(`${host} isn’t allowed in this project yet: ask a Lead`);
    const wider = matching.find((site) => site.pattern !== host && rank(site.level) < rank(asked.level));
    if (may && !enough && wider) throw new Error(`${wider.pattern} allows agents only ${LEVEL_WORDS[wider.level]}. Change that in Project settings › Sites & test people`);
    // The person's own list first: once the project allows the site, whatever waits for it may go on at once.
    if (owner !== null) await acrossRelease(() => own.changeSites({ kind: 'add', patterns: [host], project: null }, []));
    if (enough) return tell(projectId, [ask], SITE_OPENED, opened(host, matching.reduce((least, site) => rank(site.level) < rank(least) ? site.level : least, matching[0]?.level ?? asked.level)));
    const given = rank(level) > rank(asked.level) ? level : asked.level, app = matching.some((site) => site.app);
    const waited = await acrossRelease(() => projectOf(projectId).putSite({ pattern: host, level: may ? given : asked.level, app, by: principalId, allowed: may, ask }));
    await tell(projectId, waited, SITE_OPENED, opened(host, given));
  }
  async function mine(): Promise<OwnSites> {
    const [projects, lists, people] = await Promise.all([index.viewerProjects(viewer), acrossRelease(() => index.siteLists()), accountObject(env.CREDENTIALS, userId).teamPeople()]);
    const all = await Promise.all(projects.map(async ({ id, name }) => ({ id, name, sites: (lists[id] ?? await projectSites(env, userId, id)).filter((site) => !site.proposed) })));
    const allowing = all.filter(({ sites }) => sites.length > 0);
    const list = await ownSites(env, principalId, allowing.map(({ id, sites }) => ({ projectId: id, allowed: sites.map(({ pattern }) => pattern) })));
    return {
      sites: list.patterns.map((pattern) => ({ pattern, projects: allowing.filter(({ sites }) => sites.some((site) => browserOriginCovers(pattern, site.pattern) || browserOriginCovers(site.pattern, pattern))).map(({ name }) => name) })),
      projects: allowing.map(({ id, name, sites }) => {
        const answered = list.projects[id], missing = sites.filter((site) => !list.patterns.some((pattern) => browserOriginCovers(pattern, site.pattern)));
        return { id, name, always: answered?.always ?? false, offer: answered === undefined && missing.length > 0, missing: missing.map((site) => siteView(site, people)) };
      }),
    };
  }

  const refused = (operation: string, error: unknown) => ({ operation, message: error instanceof Error ? error.message : String(error) });
  return {
    project: {
      get: server.implement(getProjectSitesContract).handler(async ({ input, errors }) => {
        try { return ok(await project(input.projectId)); } catch (error) { return err(errors.OperationFailed(refused('read the sites', error))); }
      }),
      put: server.implement(putProjectSiteContract).handler(async ({ input, errors }) => {
        try { return ok(await put(input)); } catch (error) { return err(errors.OperationFailed(refused('add the site', error))); }
      }),
      decide: server.implement(decideProjectSiteContract).handler(async ({ input, errors }) => {
        try { return ok(await decide(input)); } catch (error) { return err(errors.OperationFailed(refused('decide the site', error))); }
      }),
      remove: server.implement(removeProjectSiteContract).handler(async ({ input, errors }) => {
        try { return ok(await remove(input)); } catch (error) { return err(errors.OperationFailed(refused('remove the site', error))); }
      }),
      answer: server.implement(answerSiteQuestionContract).handler(async ({ input, errors }) => {
        try { await answer(input); return ok({}); } catch (error) { return err(errors.OperationFailed(refused('answer the agent', error))); }
      }),
    },
    own: {
      get: server.implement(getOwnSitesContract).handler(async ({ errors }) => {
        try { return ok(await mine()); } catch (error) { return err(errors.OperationFailed(refused('read your sites', error))); }
      }),
      change: server.implement(changeOwnSitesContract).handler(async ({ input, errors }) => {
        try {
          const projectId = input.kind === 'add' ? input.project?.id : input.kind === 'remove' ? undefined : input.projectId;
          if (projectId !== undefined) {
            const access = await index.projectAccess(viewer, projectId);
            if (access.status === 'refused') throw new Error(access.reason);
          }
          const allowed = projectId === undefined ? [] : (await projectSites(env, userId, projectId)).filter((site) => !site.proposed).map(({ pattern }) => pattern);
          const change = input.kind === 'add' ? { ...input, patterns: input.patterns.map(patternOf) } : input;
          await acrossRelease(() => own.changeSites(change, allowed));
          return ok(await mine());
        } catch (error) { return err(errors.OperationFailed(refused('change your sites', error))); }
      }),
    },
  };
}
