// What tells whether something a person can set up is done, read once for a person's first steps (`settings.steps`) and
// their square (`settings.square`). A fact that can't be read is null, and the others still stand.
import { connectedBy, defaultProfile, profileOfProject, runsOn } from '@gitspace/protocol/inference-model';
import { accountObject, principalObject } from './account-objects.js';
import { secretAskReads } from './account-secrets-rpc.js';
import { readProfile } from './needs-you/inference.js';
import type { ProjectViewer } from './project-authority.js';
import { personalSkills } from './user-skills.js';

/** `value`, or null when it can't be read. */
export async function fact<T>(about: string, value: Promise<T>): Promise<T | null> {
  try { return await value; }
  catch (error) {
    console.error(JSON.stringify({ event: 'step_fact_unread', about, message: error instanceof Error ? error.message : String(error) }));
    return null;
  }
}

export async function stepFacts(env: Env, userId: string, viewer: ProjectViewer) {
  const { principalId } = viewer, staff = viewer.accountRole !== 'member';
  const vault = accountObject(env.CREDENTIALS, userId);
  const [projects, settings, machines, people, asks, skills, plugins, browsers, installed, accounts, invites] = await Promise.all([
    fact('projects', accountObject(env.USER_PROJECTS, userId).viewerProjects(viewer)), fact('settings', principalObject(env.USER_SETTINGS, principalId).get('first-steps')), fact('machines', accountObject(env.FLEET_CATALOG, userId).listMachines()),
    fact('people', vault.teamPeople()), fact('secrets', secretAskReads(env, userId, viewer).read()), fact('skills', personalSkills(env, userId, principalId).list()),
    fact('plugins', principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, 'personal')), fact('browsers', accountObject(env.RELAY, env.RELAY_NAME).browserRelayStatus(viewer)),
    fact('github', accountObject(env.GITHUB_APP, userId).isInstalled()), fact('inference', vault.inferenceAccounts(principalId)), staff ? fact('invites', vault.teamInvites()) : null,
  ]);
  const { askedOf } = secretAskReads(env, userId, viewer);
  const asked = (asks?.asks ?? []).flatMap((ask) => {
    const mine = asks === null ? null : askedOf(asks.team, ask);
    // Somebody who said they have none did what they could: it waits for whoever they told.
    return mine?.wanted ? [{ name: ask.name, projectId: ask.projectId, done: ask.set.includes(principalId) || (mine.told !== null && mine.told.answer === null) }] : [];
  });
  /** Whether what the team connected in a profile runs it, or that together with the person's own. */
  const runsIn = (profile: ReturnType<typeof defaultProfile> | undefined, own: boolean): boolean => {
    if (accounts === null || profile === undefined) return false;
    return runsOn(readProfile(profile, accounts.names), connectedBy([...accounts.accounts[profile.id] ?? [], ...(own ? accounts.own : [])])) !== null;
  };
  return {
    projects, settings, machines, people, asked, skills, plugins, browsers, installed, accounts, invites,
    /** The team's default profile runs once something it allows is connected. */
    runs: accounts !== null && runsIn(defaultProfile(accounts.team), false),
    /** The person's projects where nothing connected runs their work. */
    stands: accounts === null ? [] : (projects ?? []).filter(({ id }) => { const profile = profileOfProject(accounts.team, id); return profile !== undefined && !runsIn(profile, true); }),
    /** They work in the code of a project: somebody who doesn't makes no commits. */
    code: (projects ?? []).some(({ allowed }) => allowed.includes('secrets.edit')),
  };
}
