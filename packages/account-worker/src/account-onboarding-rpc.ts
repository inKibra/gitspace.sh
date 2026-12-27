// What somebody new goes through: their pages after joining (`settings.joining`), what the team puts there
// (`team.onboarding`), and who still has something to do. Each page is done by what it is about, read whenever asked.
import { isPlanFor, JOIN_STEPS, type Joining, type Newcomer, type Onboarding, type Plan, type PlanChange, type PlanFor } from '@gitspace/protocol/onboarding';
import { getJoiningContract, getOnboardingContract, listNewcomersContract, remindNewcomerContract, setJoiningContract, setOnboardingContract } from '@gitspace/protocol/rpc-contract';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject, principalObject } from './account-objects.js';
import { squareOf } from './account-square-rpc.js';
import type { TeamActor } from './application.js';
import { appendAuditBestEffort } from './turn-starters.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { fact, stepFacts } from './step-facts.js';

/** Somebody is new for this long after they joined. */
const NEW_MS = 60 * 24 * 60 * 60_000;
type JoinPage = (typeof JOIN_STEPS)[number];

/** `viewer`'s pages, also once they are through them; null for whoever never joined with them. `preview`: their first look
 * isn't kept, since it isn't theirs. */
async function pagesOf(env: Env, userId: string, viewer: ProjectViewer, plan: Plan, preview = false): Promise<(Joining & { begunAt: string; finished: boolean; projects: { id: string; name: string }[] }) | null> {
  const own = principalObject(env.USER_SETTINGS, viewer.principalId), state = await own.joining();
  if (state === null) return null;
  const vault = accountObject(env.CREDENTIALS, userId);
  const [facts, person, clients] = await Promise.all([stepFacts(env, userId, viewer), fact('person', accountObject(env.GITHUB_APP, userId).person(viewer.principalId)), fact('mcp', vault.mcpClientNames(viewer.principalId))]);
  const { settings, asked, stands, code } = facts, projects = facts.projects ?? [];
  const may = (action: 'workspace.claim' | 'workspace.create'): boolean => projects.some(({ allowed }) => allowed.includes(action));
  const about: Readonly<Record<JoinPage, { has: boolean; done: boolean }>> = {
    github: { has: code, done: (person?.tokens.length ?? 0) > 0 || (settings?.git.authorEmail ?? '') !== '' },
    inference: { has: may('workspace.claim') && stands.length > 0, done: stands.length === 0 || state.asked },
    secrets: { has: asked.length > 0, done: asked.every(({ done }) => done) },
    mcp: { has: true, done: (clients?.length ?? 0) > 0 },
  };
  const builtIn = (id: string): id is JoinPage => id in about;
  const kept = state.pages ?? JOIN_STEPS.filter((id) => about[id].has);
  if (state.pages === null && !preview) await own.joiningPages(kept);
  const middle = plan.join.filter(({ level }) => level !== 'off').flatMap(({ id, level }): Joining['pages'] => {
    if (builtIn(id)) return kept.includes(id) ? [{ id, must: level === 'must', done: about[id].done, own: null }] : [];
    const entry = plan.own.find((candidate) => candidate.id === id);
    return entry && isPlanFor(entry.for, projects) ? [{ id, must: level === 'must', done: state.ticked.includes(id), own: entry }] : [];
  });
  const pages = [{ id: 'you', must: true, done: (settings?.profile.displayName.trim() ?? '') !== '', own: null }, ...middle, { id: 'ready', must: false, done: true, own: null }];
  return {
    pages, at: pages.some(({ id }) => id === state.at) ? state.at : 'you', workspace: state.workspace, asked: state.asked, works: may('workspace.claim'), starts: may('workspace.create'),
    begunAt: state.begunAt, finished: state.finished, projects: projects.map(({ id, name }) => ({ id, name })),
  };
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** `bot`: the caller is a bot, which joins nothing. */
export function onboardingProcedures(env: Env, userId: string, viewer: ProjectViewer, bot: boolean, actor: Pick<TeamActor, 'via' | 'viaDevice'>) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const own = principalObject(env.USER_SETTINGS, viewer.principalId), team = accountObject(env.USER_SETTINGS, userId), vault = accountObject(env.CREDENTIALS, userId);
  const staff = viewer.accountRole !== 'member';
  const get = server.implement(getJoiningContract).handler(async ({ errors }) => {
    try {
      const state = bot ? null : await acrossRelease(() => own.joining());
      if (state === null || state.finished) return ok(null);
      const read = await pagesOf(env, userId, viewer, await acrossRelease(() => team.onboardingPlan()));
      if (read === null) return ok(null);
      const { begunAt: _begun, finished: _finished, projects: _projects, ...joining } = read;
      return ok(joining);
    } catch (error) { return err(errors.OperationFailed({ operation: 'read what to set up', message: message(error) })); }
  });
  const set = server.implement(setJoiningContract).handler(async ({ input, errors }) => {
    try {
      if (bot) throw new Error('A bot sets nothing up');
      if (input.kind !== 'ask') await acrossRelease(() => own.changeJoining(input));
      else if (await acrossRelease(() => own.askLogin())) await acrossRelease(() => vault.leaveOnboardingNotice({ kind: 'inference.asked', actor: viewer.principalId }));
      return ok({});
    } catch (error) { return err(errors.OperationFailed({ operation: 'keep what you set up', message: message(error) })); }
  });

  /** The projects whose entries the caller may change; null: every entry, and GitSpace's own steps. */
  const editable = async (): Promise<string[] | null> => staff ? null
    : (await accountObject(env.USER_PROJECTS, userId).viewerProjects(viewer)).filter(({ allowed }) => allowed.includes('members.manage')).map(({ id }) => id);
  const mayChange = (plan: Plan, change: PlanChange, projects: readonly string[]): boolean => {
    const theirs = (whom: PlanFor | undefined): boolean => whom?.kind === 'project' && projects.includes(whom.projectId);
    const entry = (id: string) => plan.own.find((candidate) => candidate.id === id);
    if (change.kind === 'save') return theirs(change.entry.for) && (entry(change.entry.id) === undefined || theirs(entry(change.entry.id)?.for));
    return change.kind !== 'standard' && change.kind !== 'tip' && theirs(entry(change.id)?.for);
  };
  const planGet = server.implement(getOnboardingContract).handler(async ({ errors }) => {
    try {
      const [plan, projects] = await Promise.all([acrossRelease(() => team.onboardingPlan()), editable()]);
      return ok({ plan, editable: projects } satisfies Onboarding);
    } catch (error) { return err(errors.OperationFailed({ operation: 'read what new people do', message: message(error) })); }
  });
  const planSet = server.implement(setOnboardingContract).handler(async ({ input, errors }) => {
    try {
      const [before, projects] = await Promise.all([acrossRelease(() => team.onboardingPlan()), editable()]);
      if (bot || projects !== null && !mayChange(before, input, projects)) throw new Error('Only an Owner or Admin changes this. A Lead changes what is for a project they lead');
      const by = { principalId: viewer.principalId, name: (await own.get('onboarding')).profile.displayName.trim() || 'Somebody' };
      const plan = await acrossRelease(() => team.changeOnboardingPlan(input, by));
      const title = input.kind === 'save' ? input.entry.title : 'id' in input ? before.own.find(({ id }) => id === input.id)?.title ?? '' : '';
      await appendAuditBestEffort(env, { actor: viewer.principalId, action: 'team.onboarding', subject: null, detail: { change: input.kind, title }, via: actor.via, viaDevice: actor.viaDevice });
      return ok({ plan, editable: projects } satisfies Onboarding);
    } catch (error) { return err(errors.OperationFailed({ operation: 'change what new people do', message: message(error) })); }
  });

  /** Everybody new with a must open, among those the caller looks after. */
  const newcomers = async (): Promise<Newcomer[]> => {
    const [plan, projects, people] = await Promise.all([acrossRelease(() => team.onboardingPlan()), editable(), vault.teamPeople()]);
    if (projects?.length === 0) return [];
    const recent = people.filter((person) => person.kind === 'person' && person.status === 'active');
    const found = await Promise.all(recent.map(async (person): Promise<Newcomer[]> => {
      const state = await fact('joining', principalObject(env.USER_SETTINGS, person.principalId).joining());
      if (state === null || Date.now() - Date.parse(state.begunAt) > NEW_MS) return [];
      const them: ProjectViewer = { principalId: person.principalId, accountRole: person.accountRole };
      const read = await pagesOf(env, userId, them, plan, true);
      if (read === null || projects !== null && !read.projects.some(({ id }) => projects.includes(id))) return [];
      const { steps } = await squareOf(env, userId, them);
      const musts = [...read.pages.filter(({ must }) => must), ...steps.filter(({ id }) => id === 'answer' || id === 'start')].map(({ id, done }) => ({ id, done }));
      return musts.every(({ done }) => done) ? [] : [{ principalId: person.principalId, joinedAt: read.begunAt, projects: read.projects.filter(({ id }) => projects === null || projects.includes(id)), musts }];
    }));
    return found.flat().sort((left, right) => right.joinedAt.localeCompare(left.joinedAt));
  };
  const people = server.implement(listNewcomersContract).handler(async ({ errors }) => {
    try { return ok(bot ? [] : await newcomers()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read who is new', message: message(error) })); }
  });
  const remind = server.implement(remindNewcomerContract).handler(async ({ input, errors }) => {
    try {
      if (bot || !(await newcomers()).some(({ principalId }) => principalId === input.principalId)) throw new Error('They have nothing left that they must do');
      await principalObject(env.USER_SETTINGS, input.principalId).changeSquare({ kind: 'show' });
      await acrossRelease(() => vault.leaveOnboardingNotice({ kind: 'onboarding.reminded', to: input.principalId, actor: viewer.principalId }));
      return ok({});
    } catch (error) { return err(errors.OperationFailed({ operation: 'remind them', message: message(error) })); }
  });
  return { joining: { get, set }, team: { get: planGet, set: planSet, people, remind } };
}
