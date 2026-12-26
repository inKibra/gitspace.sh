// What waits on People & roles: automations paused since who turned them on left, for whoever turns automations on in
// their project; and, for Owners and Admins, somebody who asked to join and is not in yet, a project's repository that is to
// be another one, a repository whose name is another one's on GitHub now, invites about to end, what somebody left behind, a
// project without a Lead, an organization GitSpace no longer sees people leave, and bots nobody answers for.
import { leftCount, leftWords } from '@gitspace/protocol/people-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { accountObject } from '../account-objects.js';
import { JOIN_TELL_MS } from '../github-joiners.js';
import { leftBehind } from '../leaving.js';
import { acrossRelease } from '../release-worker.js';
import { calledBy, joined, type NeedRow, type NeedsSource } from './reader.js';

/** An invite nobody opened waits for a new link from this long before it ends. */
const LATE_MS = 24 * 60 * 60_000;

export const peopleNeeds: NeedsSource = {
  part: 'people',
  async read(reader) {
    const { env, userId, viewer, staff, people } = reader;
    const projects = [...(await reader.projects()).values()];
    const enables = projects.filter(({ allowed }) => allowed.includes('automations.enable')).map(({ id }) => id);
    const vault = accountObject(env.CREDENTIALS, userId);
    const github = accountObject(env.GITHUB_APP, userId);
    const [waiting, left, invites, unseen, joins, changed, changes] = await Promise.all([
      acrossRelease(() => accountObject(env.USER_PROJECTS, userId).pausedAutomationsIn(enables)),
      staff ? leftBehind(env, viewer) : [], staff ? vault.teamInvites() : [], staff ? acrossRelease(() => github.unseenOrganizations()) : [],
      staff ? acrossRelease(() => vault.githubJoinRequests()) : { requests: [] }, staff ? acrossRelease(() => github.changedRepositories()) : [], staff ? acrossRelease(() => github.waitingRepositoryChanges()) : [],
    ]);
    // What somebody who left the team left is one row: these are of people who left just one project.
    const listed = new Set(left.flatMap(({ automations }) => automations.map(({ automationId }) => automationId)));
    const paused = waiting.filter(({ automationId }) => !listed.has(automationId)).map(({ projectId, automationId, name, by }): NeedRow => ({
      id: `paused:${automationId}`, page: reader.pageOf('people'), item: automationId, projectIds: [projectId], title: `${name} is paused`, text: `Paused when ${calledBy(by)} left.`,
      action: { label: 'Review and keep…', does: 'keep' }, more: { label: 'Turn it off…', does: 'turn-off' },
    }));
    if (!staff) return paused;
    const may = (action: 'account.owners' | 'account.source') => whyAccount(viewer.accountRole, action) === null;
    const now = Date.now();
    const late = invites.filter(({ status, expiresAt, accountRole }) => (status === 'pending' || status === 'expired') && Date.parse(expiresAt) - now <= LATE_MS && (accountRole !== 'owner' || may('account.owners'))).map(({ inviteId, email, projects: places, expiresAt }): NeedRow => ({
      id: `late:${inviteId}`, page: 'people', item: inviteId, projectIds: places.length ? places.map(({ projectId }) => projectId) : null, title: `${email} hasn’t joined yet`,
      text: `The invite ${Date.parse(expiresAt) <= now ? 'has expired' : 'ends within a day'}. A new link works for 7 days.`, action: { label: 'Make a new link…', does: 'new-link' }, more: { label: 'Cancel it…', does: 'cancel-invite' },
    }));
    const gone = left.filter((entry) => leftCount(entry) > 0).map((entry): NeedRow => ({
      id: `left:${entry.principalId}`, page: 'people', item: `left-${entry.principalId}`, since: entry.leftAt, title: `Sort out what ${calledBy(entry.name)} left`, text: `${leftWords(entry)}. ${calledBy(entry.name)} can’t reach any of it.`, action: { label: 'Sort it out', does: 'read' },
    }));
    const owners = people.filter(({ kind, status, accountRole }) => kind === 'person' && status === 'active' && accountRole === 'owner').map(({ principalId }) => principalId === viewer.principalId ? 'you' : calledBy(reader.nameOf(principalId)));
    const leadless = left.flatMap(({ principalId, withoutLead }) => withoutLead.map(({ projectId, project }): NeedRow => ({
      id: `lead:${projectId}`, page: 'people', item: `left-${principalId}`, projectIds: [projectId], title: `${project} has no Lead`, text: `Until you choose one, only ${joined(owners, 'or') || 'an Owner'} can run it.`, action: { label: 'Choose a Lead…', does: `pick-lead:${projectId}` },
    })));
    const away = unseen.map(({ organizationId, login, people: from }): NeedRow => {
      const names = from.map((principalId) => calledBy(reader.nameOf(principalId)));
      const leave = { label: 'Leave it…', does: 'keep-people' }, install = { label: 'Install it again…', does: 'install-again' };
      return {
        id: `unseen:${organizationId}`, page: 'people', item: `organization-${organizationId}`, title: `GitSpace can’t see who leaves @${login}`,
        text: `Its GitHub App was uninstalled there. ${joined(names)} joined from it, and ${names.length === 1 ? 'stays' : 'stay'} until you remove them.`,
        // Only who manages where the code comes from installs the App.
        ...(may('account.source') ? { action: install, more: leave } : { action: leave }),
      };
    });
    const blocked = people.filter(({ kind, status, bot }) => kind === 'bot' && status === 'active' && bot?.sponsor === null).map(({ principalId, bot }): NeedRow => ({
      id: `bot:${principalId}`, page: 'people', item: principalId, title: `${reader.nameOf(principalId)} is blocked`, action: { label: 'Take it over…', does: 'take-over' },
      text: `${bot?.blocked ? `${bot.blocked.formerSponsor.name}, who answered for it, ${bot.blocked.reason === 'left' ? 'left the team' : 'is no longer an Owner or Admin'}.` : 'Nobody answers for it.'} It can’t work until someone answers for it.`,
    }));
    const asking = joins.requests.filter(({ since }) => now - Date.parse(since) >= JOIN_TELL_MS).map(({ requestId, name, login, organization, since }): NeedRow => ({
      id: `asks:${requestId}`, page: 'people', item: requestId, since, title: `${name} (${login}) waits to join`,
      text: `With GitHub, from @${organization}. Your browser lets them in by itself; this one still waits.`, action: { label: 'Let them in…', does: 'let-in' },
    }));
    const seen = (projectId: string) => projects.some(({ id }) => id === projectId) ? [projectId] : null;
    const moving = changes.map(({ projectId, project, repository, people: count, askedBy, askedAt }): NeedRow => ({
      id: `change:${projectId}`, page: 'people', item: `change-${projectId}`, since: askedAt, projectIds: seen(projectId), title: `${project}’s repository is to be another one`,
      text: `${calledBy(askedBy)} asks to use ${repository}. ${count === null ? `GitHub didn’t say who could then join ${project}.` : `${count === 1 ? '1 person who isn’t' : `${count} people who aren’t`} on the team could then join ${project}.`}`, action: { label: 'See who and decide…', does: 'decide-repository' },
    }));
    const another = changed.map(({ projectId, project, repository, since }): NeedRow => ({
      id: `repository:${projectId}:${repository}`, page: 'people', item: `repository-${projectId}:${repository}`, since, projectIds: seen(projectId),
      title: `${project}’s repository isn’t the same one any more`,
      text: `On GitHub, ${repository} is a different repository now. Until you say which is right, nobody joins ${project} with GitHub or loses it, and GitSpace doesn’t use the repository.`,
      action: { label: 'Say which is right…', does: 'settle-repository' },
    }));
    return [...paused, ...asking, ...moving, ...another, ...away, ...late, ...gone, ...leadless, ...blocked];
  },
};
