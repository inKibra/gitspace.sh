// A person's first steps in Settings (`settings.steps`). Only that they have the list, dismissed it, or left a step as it
// was is stored, with their settings; whether a step is done is read from what it is about, each time it is asked. A
// fact that can't be read leaves its step open, and the others still show.
import type { FirstStep, FirstStepsView, FirstStepView } from '@gitspace/protocol/first-steps';
import { connectedBy, defaultProfile, listedProviders, profileOfProject, runsOn } from '@gitspace/protocol/inference-model';
import { getFirstStepsContract, setFirstStepsContract } from '@gitspace/protocol/rpc-contract';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { accountObject, principalObject } from './account-objects.js';
import { secretAskReads } from './account-secrets-rpc.js';
import { readProfile } from './needs-you/inference.js';
import { joined } from './needs-you/reader.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { personalSkills } from './user-skills.js';

/** `value`, or null when it can't be read. */
async function fact<T>(about: string, value: Promise<T>): Promise<T | null> {
  try { return await value; }
  catch (error) {
    console.error(JSON.stringify({ event: 'first_step_unread', about, message: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

/** The list of `viewer` as it stands, or null when they have none. The team's first Owner is the one whose id is the
 * account's (`userId`). */
export async function firstSteps(env: Env, userId: string, viewer: ProjectViewer): Promise<FirstStepsView | null> {
  const { principalId } = viewer;
  const own = principalObject(env.USER_SETTINGS, principalId);
  const record = await acrossRelease(() => own.firstSteps());
  if (record === null) return null;
  const first = principalId === userId;
  const vault = accountObject(env.CREDENTIALS, userId);
  const [projects, settings, machines, people, asks, skills, plugins, browsers, installed, accounts, invites] = await Promise.all([
    fact('projects', accountObject(env.USER_PROJECTS, userId).viewerProjects(viewer)), fact('settings', own.get('first-steps')), fact('machines', accountObject(env.FLEET_CATALOG, userId).listMachines()),
    fact('people', vault.teamPeople()), fact('secrets', secretAskReads(env, userId, viewer).read()), fact('skills', personalSkills(env, userId, principalId).list()),
    fact('plugins', principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, 'personal')), fact('browsers', env.RELAY.getByName(env.RELAY_NAME).browserRelayStatus(viewer)),
    first ? fact('github', accountObject(env.GITHUB_APP, userId).isInstalled()) : null, fact('inference', vault.inferenceAccounts(principalId)), first ? fact('invites', vault.teamInvites()) : null,
  ]);
  // The team's default profile runs once something it allows is connected. A person's own account pays for their work
  // wherever the project's profile allows a provider that isn't GitSpace's credits.
  const standard = accounts === null ? undefined : defaultProfile(accounts.team);
  const runs = accounts !== null && standard !== undefined && runsOn(readProfile(standard, accounts.names), connectedBy(accounts.accounts[standard.id] ?? [])) !== null;
  const ownPaysIn = accounts === null ? [] : (projects ?? []).filter(({ id }) => {
    const profile = profileOfProject(accounts.team, id);
    return profile !== undefined && listedProviders(readProfile(profile, accounts.names)).some(({ provider }) => !provider.connect.credits);
  });
  const nameOf = (projectId: string): string => projects?.find(({ id }) => id === projectId)?.name ?? projectId;
  const step = (whose: FirstStepView['whose']) => (id: FirstStep, done: boolean, { optional = false, about = null }: { optional?: boolean; about?: string | null } = {}): FirstStepView => ({ id, whose, done, optional, about });
  const team = step('team'), yours = step('yours');
  const { askedOf } = secretAskReads(env, userId, viewer);
  const asked = (asks?.asks ?? []).flatMap((ask) => {
    const mine = asks === null ? null : askedOf(asks.team, ask);
    // Somebody who said they have none did what they could: it waits for whoever they told.
    return mine?.wanted ? [{ name: ask.name, projectId: ask.projectId, done: ask.set.includes(principalId) || (mine.told !== null && mine.told.answer === null) }] : [];
  });
  const teamMachine = machines?.find(({ owner }) => owner === undefined) ?? null;
  // Somebody who doesn't work in the code makes no commits.
  const code = first || (projects ?? []).some(({ allowed }) => allowed.includes('secrets.edit'));
  const steps: FirstStepView[] = [
    ...(first ? [
      team('name', settings !== null && settings.profile.handle !== null), team('github', installed === true), team('inference', runs), team('machine', machines !== null && machines.length > 0),
      team('invite', (invites?.length ?? 0) > 0 || (people?.filter(({ kind, status }) => kind === 'person' && status === 'active').length ?? 0) > 1, { optional: true }),
    ] : []),
    ...(code ? [yours('git', record.kept.includes('git') || (settings !== null && settings.git.authorEmail !== ''))] : []),
    yours('passkey', (people?.find((person) => person.principalId === principalId)?.passkeys ?? 0) > 0),
    ...(asked.length ? [yours('secrets', asked.every(({ done }) => done), { about: `${joined(asked.map(({ name }) => name))}, for ${joined([...new Set(asked.map(({ projectId }) => nameOf(projectId)))])}` })] : []),
    yours('skill', skills?.some(({ source }) => source === 'user') === true), yours('plugin', plugins !== null && plugins.length > 0),
    ...(code ? [yours('chrome', browsers?.pairings.some(({ owner }) => owner?.principalId === principalId) === true, { optional: true })] : []),
    ...(ownPaysIn.length ? [yours('account', accounts !== null && accounts.own.length > 0, { optional: true, about: `For your work in ${joined(ownPaysIn.map(({ name }) => name))}` })] : []),
  ];
  return steps.every(({ done }) => done) ? null : { steps, code, machine: teamMachine?.label ?? null };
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
