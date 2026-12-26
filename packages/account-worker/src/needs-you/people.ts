// What waits on People & roles: automations paused since who turned them on left, for whoever turns automations on in
// their project; and, for Owners and Admins, invites about to end, what somebody left behind, a project without a Lead,
// and bots nobody answers for.
import { leftCount, leftWords } from '@gitspace/protocol/people-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { accountObject } from '../account-objects.js';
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
    const [waiting, left, invites] = await Promise.all([
      acrossRelease(() => accountObject(env.USER_PROJECTS, userId).pausedAutomationsIn(enables)),
      staff ? leftBehind(env, viewer) : [], staff ? vault.teamInvites() : [],
    ]);
    // What somebody who left the team left is one row: these are of people who left just one project.
    const listed = new Set(left.flatMap(({ automations }) => automations.map(({ automationId }) => automationId)));
    const paused = waiting.filter(({ automationId }) => !listed.has(automationId)).map(({ projectId, automationId, name, by }): NeedRow => ({
      id: `paused:${automationId}`, page: reader.pageOf('people'), item: automationId, projectIds: [projectId], title: `${name} is paused`, text: `Paused when ${calledBy(by)} left.`,
      action: { label: 'Review and keep…', does: 'keep' }, more: { label: 'Turn it off…', does: 'turn-off' },
    }));
    if (!staff) return paused;
    const invitesOwners = whyAccount(viewer.accountRole, 'account.owners') === null, now = Date.now();
    const late = invites.filter(({ status, expiresAt, accountRole }) => (status === 'pending' || status === 'expired') && Date.parse(expiresAt) - now <= LATE_MS && (accountRole !== 'owner' || invitesOwners)).map(({ inviteId, email, projects: places, expiresAt }): NeedRow => ({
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
    const blocked = people.filter(({ kind, status, bot }) => kind === 'bot' && status === 'active' && bot?.sponsor === null).map(({ principalId, bot }): NeedRow => ({
      id: `bot:${principalId}`, page: 'people', item: principalId, title: `${reader.nameOf(principalId)} is blocked`, action: { label: 'Take it over…', does: 'take-over' },
      text: `${bot?.blocked ? `${bot.blocked.formerSponsor.name}, who answered for it, ${bot.blocked.reason === 'left' ? 'left the team' : 'is no longer an Owner or Admin'}.` : 'Nobody answers for it.'} It can’t work until someone answers for it.`,
    }));
    return [...paused, ...late, ...gone, ...leadless, ...blocked];
  },
};
