// A person's first steps in Settings (`settings.steps`). Only that they have the list, dismissed it, or left a step as it
// was is stored, with their settings; whether a step is done is read from what it is about, each time it is asked. A
// fact that can't be read leaves its step open, and the others still show.
import type { FirstStep, FirstStepsView, FirstStepView } from '@gitspace/protocol/first-steps';
import { listedProviders, profileOfProject } from '@gitspace/protocol/inference-model';
import { getFirstStepsContract, setFirstStepsContract } from '@gitspace/protocol/rpc-contract';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject, principalObject } from './account-objects.js';
import { readProfile } from './needs-you/inference.js';
import { joined } from './needs-you/reader.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { stepFacts } from './step-facts.js';

/** The list of `viewer` as it stands, or null when they have none. The team's first Owner is the one whose id is the
 * account's (`userId`). */
export async function firstSteps(env: Env, userId: string, viewer: ProjectViewer): Promise<FirstStepsView | null> {
  const { principalId } = viewer;
  const own = principalObject(env.USER_SETTINGS, principalId);
  const record = await acrossRelease(() => own.firstSteps());
  if (record === null) return null;
  const first = principalId === userId;
  const facts = await stepFacts(env, userId, viewer);
  const { projects, settings, machines, people, skills, plugins, browsers, accounts, invites, runs, code } = facts;
  const ownPaysIn = accounts === null ? [] : (projects ?? []).filter(({ id }) => {
    const profile = profileOfProject(accounts.team, id);
    return profile !== undefined && listedProviders(readProfile(profile, accounts.names)).some(({ provider }) => !provider.connect.credits);
  });
  const nameOf = (projectId: string): string => projects?.find(({ id }) => id === projectId)?.name ?? projectId;
  const step = (whose: FirstStepView['whose']) => (id: FirstStep, done: boolean, { optional = false, about = null }: { optional?: boolean; about?: string | null } = {}): FirstStepView => ({ id, whose, done, optional, about });
  const team = step('team'), yours = step('yours');
  const { asked } = facts;
  const teamMachine = machines?.find(({ owner }) => owner === undefined) ?? null;
  const steps: FirstStepView[] = [
    ...(first ? [
      team('name', settings !== null && settings.profile.handle !== null), team('github', facts.installed === true), team('inference', runs), team('machine', machines !== null && machines.length > 0),
      team('invite', (invites?.length ?? 0) > 0 || (people?.filter(({ kind, status }) => kind === 'person' && status === 'active').length ?? 0) > 1, { optional: true }),
    ] : []),
    ...(first || code ? [yours('git', record.kept.includes('git') || (settings !== null && settings.git.authorEmail !== ''))] : []),
    yours('passkey', (people?.find((person) => person.principalId === principalId)?.passkeys ?? 0) > 0),
    ...(asked.length ? [yours('secrets', asked.every(({ done }) => done), { about: `${joined(asked.map(({ name }) => name))}, for ${joined([...new Set(asked.map(({ projectId }) => nameOf(projectId)))])}` })] : []),
    yours('skill', skills?.some(({ source }) => source === 'user') === true), yours('plugin', plugins !== null && plugins.length > 0),
    ...(first || code ? [yours('chrome', browsers?.pairings.some(({ owner }) => owner?.principalId === principalId) === true, { optional: true })] : []),
    ...(ownPaysIn.length ? [yours('account', accounts !== null && accounts.own.length > 0, { optional: true, about: `For your work in ${joined(ownPaysIn.map(({ name }) => name))}` })] : []),
  ];
  return steps.every(({ done }) => done) ? null : { steps, code: first || code, machine: teamMachine?.label ?? null };
}

/** `bot`: the caller is a bot, which has no first steps. */
export function firstStepsProcedures(env: Env, userId: string, viewer: ProjectViewer, bot: boolean) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const own = principalObject(env.USER_SETTINGS, viewer.principalId);
  const get = server.implement(getFirstStepsContract).handler(async ({ errors }) => {
    try { return ok(bot ? null : await firstSteps(env, userId, viewer)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read your first steps', message: error instanceof Error ? error.message : String(error) })); }
  });
  const set = server.implement(setFirstStepsContract).handler(async ({ input, errors }) => {
    try {
      if (bot) throw new Error('A bot has no first steps');
      if (input.kind === 'begin') {
        const settings = await own.get('first-steps');
        if (!settings.onboardingComplete) {
          await own.beginFirstSteps();
          const { profile, git, defaults } = settings;
          const written = await own.update('first-steps', { expectedRevision: settings.revision, onboardingComplete: true, profile, git, defaults });
          if (written.status !== 'ok') throw new Error('Your settings changed meanwhile. Try again');
        }
      } else if (input.kind === 'dismiss') await own.dismissFirstSteps();
      else await own.keepFirstStep(input.step);
      return ok(await firstSteps(env, userId, viewer));
    } catch (error) { return err(errors.OperationFailed({ operation: 'change your first steps', message: error instanceof Error ? error.message : String(error) })); }
  });
  return { get, set };
}
