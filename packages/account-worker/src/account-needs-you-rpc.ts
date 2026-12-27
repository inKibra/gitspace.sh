// Needs you beyond the workspaces (TEAMS-DESIGN §4, Teams step 12): the vault's `attention` rows and the caller's
// notices. Who a row is for is read now, against the caller's account role and their role in the row's project, so
// a new Lead sees the open rows and a demoted Admin stops seeing them. Notices are the caller's own; "Got it" clears
// them from the Inbox and the People page keeps listing them. Beside them, from the project index alone: who asks for the
// handle of the caller's workspaces, and which workspaces the caller put off.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { clearNeedsYouNoticesContract, listNeedsYouContract, putOffWorkspaceContract, readWorkspaceWaitsContract, type NeedsYouItem, type PersonView, type PrincipalNotice, type WorkspaceWaits } from '@gitspace/protocol/rpc-contract';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { BLOCKED_SIGNIN_TTL_MS, botSponsors } from '@gitspace/protocol/bots';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { ProjectAccess, ProjectViewer } from './project-authority.js';
import type { ScriptDeciderContext } from './project-secrets.js';
import { scriptDeciderIn } from './account-scripts-rpc.js';
import { NeedsReader } from './needs-you/reader.js';
import { settingsNeeds } from './needs-you/settings-needs.js';
import { needsSources } from './needs-you/sources.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The open rows for `viewer` (an Owner or Admin for `staff`, a Lead of `leadsOf`, or one of `principals`), their
 * notices not yet cleared, and everybody on the team, its bots and those who left. `signInLinks`: also the notices about
 * sign-in links; `signIns`: also whom their projects' workspaces wait for to sign in (a reader from before those rows
 * can't read them). */
export async function needsYouFor(env: Env, userId: string, viewer: ProjectViewer, { signInLinks, signIns, onboarding }: { signInLinks: boolean; signIns: boolean; onboarding: boolean } = { signInLinks: false, signIns: false, onboarding: false }): Promise<{ items: NeedsYouItem[]; notices: PrincipalNotice[]; people: readonly PersonView[] }> {
  const vault = accountObject(env.CREDENTIALS, userId);
  const index = accountObject(env.USER_PROJECTS, userId);
  /** The viewer's access to a project, read once per project. */
  const reads = new Map<string, Promise<ProjectAccess>>();
  const access = (projectId: string): Promise<ProjectAccess> => {
    const known = reads.get(projectId);
    if (known) return known;
    const read = index.projectAccess(viewer, projectId);
    reads.set(projectId, read);
    return read;
  };
  const isMember = async (projectId: string): Promise<boolean> => (await access(projectId)).status === 'member';
  /** Whether the viewer leads a project (Owners lead every project). */
  const isLead = async (projectId: string): Promise<boolean> => {
    const read = await access(projectId);
    return read.status === 'member' && read.role.id === DEFAULT_PROJECT_ROLES.lead.id;
  };
  const [rows, notices, people] = await Promise.all([vault.openAttention(), vault.principalNotices(viewer.principalId, 'uncleared', signInLinks, onboarding), vault.teamPeople()]);
  const names = new Map(people.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
  // A script row is for whoever could approve its version for the requested scope now (their role there, then every
  // secret it uses), read in one call for the list; for those it was forwarded to or who are asked about it, while they
  // are in its project; and for whoever's agent waits for it, who may have to ask somebody. The last two read their
  // refusal with it, if any.
  const scriptRows = rows.flatMap((row) => row.kind === 'script' ? [row] : []);
  const deciders = new Map<string, Promise<ScriptDeciderContext>>();
  const entries = await Promise.all(scriptRows.map(async (row) => {
    const place = { projectId: row.projectId, workspaceId: row.script.workspaceId };
    const key = JSON.stringify(place);
    const by = deciders.get(key) ?? scriptDeciderIn(env, userId, people, viewer.principalId, place);
    deciders.set(key, by);
    const resolved = await by;
    return { scriptId: row.script.scriptId, n: row.script.n, by: resolved, projectName: resolved.user.projectName };
  }));
  const refusals = entries.length === 0 ? [] : await accountObject(env.PROJECT_SECRETS, userId).scriptDecisionRefusals({ entries, people: Object.fromEntries(names) });
  const scriptFor = new Map(scriptRows.map((row, index) => {
    const refusal = refusals[index] ?? null;
    const { personalFor = null, projectActions = null } = entries[index]?.by.decider ?? {};
    return [row.id, { refusal, shown: refusal === null || personalFor !== null || (projectActions !== null && row.audience.principals.includes(viewer.principalId)) }];
  }));
  // A setup for a computer that is no longer connected has nowhere to run: its row resolves here.
  const computers = rows.some((row) => row.kind === 'profile-machine') ? new Set((await accountObject(env.FLEET_CATALOG, userId).listMachines()).map(({ id }) => id)) : null;
  const shown = await Promise.all(rows.map(async (row) => {
    if (row.kind === 'script') return scriptFor.get(row.id)?.shown ? [row] : [];
    // A sponsor request past its hour is read as expired: its row resolves here, with no alarm.
    if (row.kind === 'bot-secret' && row.botSecret.expiresAt <= Date.now()) {
      await vault.resolveAttention({ subjectKey: row.subjectKey, by: SYSTEM_ACTOR, resolution: 'expired' });
      return [];
    }
    if (row.kind === 'profile-machine' && computers?.has(row.profileMachine.machineId) === false) {
      await vault.resolveAttention({ subjectKey: row.subjectKey, by: SYSTEM_ACTOR, resolution: 'computer removed' });
      return [];
    }
    if (row.kind === 'sign-in') return signIns && Date.parse(row.signIn.expiresAt) > Date.now() && (row.signIn.principalId === viewer.principalId || await isMember(row.projectId)) ? [row] : [];
    return (row.audience.staff && viewer.accountRole !== 'member') || row.audience.principals.includes(viewer.principalId)
      || (row.audience.leadsOf !== null && await isLead(row.audience.leadsOf)) ? [row] : [];
  }));
  const items = shown.flat().map((row): NeedsYouItem => {
    const { id, since, updatedAt, count } = row;
    if (row.kind === 'bot') {
      const { blockedAt, formerSponsor, ...bot } = row.bot;
      return { id, kind: 'bot', since, updatedAt, count, bot: { ...bot, formerSponsor: { principalId: formerSponsor, name: names.get(formerSponsor) ?? formerSponsor }, blockedAt: new Date(blockedAt).toISOString(), expiresAt: new Date(blockedAt + BLOCKED_SIGNIN_TTL_MS).toISOString() } };
    }
    if (row.kind === 'api-clients') {
      const clients = row.apiClients.clients.map((client) => ({ deviceId: client.deviceId, label: client.label, holder: { principalId: client.principalId, name: names.get(client.principalId) ?? client.principalId } }));
      return { id, kind: 'api-clients', since, updatedAt, count, apiClients: { revokesAt: new Date(row.apiClients.revokesAt).toISOString(), clients } };
    }
    if (row.kind === 'slack-update') return { id, kind: 'slack-update', since, updatedAt, count, slackUpdate: row.slackUpdate };
    if (row.kind === 'environment') {
      const { by, ...environment } = row.environment;
      return { id, kind: 'environment', projectId: row.projectId, since, updatedAt, count, environment: { ...environment, by: { principalId: by, name: names.get(by) ?? by } } };
    }
    if (row.kind === 'machine-profile') {
      const { by, ...proposal } = row.proposal;
      return { id, kind: 'machine-profile', since, updatedAt, count, proposal: { ...proposal, by: { principalId: by, name: names.get(by) ?? by } } };
    }
    if (row.kind === 'profile-machine') return { id, kind: 'profile-machine', since, updatedAt, count, profileMachine: row.profileMachine };
    if (row.kind === 'script') {
      const { by, ...script } = row.script;
      return { id, kind: 'script', projectId: row.projectId, since, updatedAt, count, script: { ...script, by: { principalId: by, name: names.get(by) ?? by }, forwarded: row.audience.principals.includes(viewer.principalId), refusal: scriptFor.get(row.id)?.refusal ?? null } };
    }
    if (row.kind === 'script-prompt') return { id, kind: 'script-prompt', projectId: row.projectId, since, updatedAt, count, scriptPrompt: row.scriptPrompt };
    if (row.kind === 'bot-secret') {
      const { bot, expiresAt, ...botSecret } = row.botSecret;
      return { id, kind: 'bot-secret', projectId: row.projectId, since, updatedAt, count, botSecret: { ...botSecret, bot: { principalId: bot, name: names.get(bot) ?? bot }, expiresAt: new Date(expiresAt).toISOString() } };
    }
    if (row.kind === 'sign-in') {
      const { principalId, id: signInId, link, program, command, why, opened, source, workspaceId, workspace, machine, conversationId, expiresAt } = row.signIn;
      // Whoever else is in the project reads whom the workspace waits for, and nothing to open.
      return { id, kind: 'sign-in', projectId: row.projectId, since, updatedAt, count, signIn: {
        person: { principalId, name: names.get(principalId) ?? principalId }, workspaceId, workspace, machine, conversationId, terminal: source.kind === 'terminal' ? source.name : null, expiresAt, signsIn: link.way.kind !== 'none',
        ask: principalId === viewer.principalId ? { id: signInId, site: link.site, way: link.way.kind, program, command, why, opened } : null,
      } };
    }
    const { enabledBy, ...automation } = row.automation;
    return { id, kind: 'automation', projectId: row.projectId, since, updatedAt, count, automation: { ...automation, enabledBy: enabledBy === null ? null : { principalId: enabledBy, name: names.get(enabledBy) ?? enabledBy } } };
  });
  return { items, notices, people };
}

export function needsYouCloudProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  const list = server.implement(listNeedsYouContract).handler(async ({ input, errors }) => {
    try {
      const { items, notices, people } = await needsYouFor(env, userId, viewer, { signInLinks: input.signInLinks ?? false, signIns: input.signIns ?? false, onboarding: input.onboarding ?? false });
      return ok({ items, notices, ...await settingsNeeds(new NeedsReader(env, userId, viewer, people), needsSources(items)) });
    }
    catch (error) { return err(errors.OperationFailed({ operation: 'read Needs you', message: message(error) })); }
  });
  const clear = server.implement(clearNeedsYouNoticesContract).handler(async ({ input, errors }) => {
    try { return ok({ cleared: await vault.clearNotices(viewer.principalId, input.noticeIds) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'clear notices', message: message(error) })); }
  });

  const index = accountObject(env.USER_PROJECTS, userId);
  /** The caller answers for themself and for the bots they sponsor. */
  const waits = async (): Promise<WorkspaceWaits> => {
    const people = await vault.teamPeople(), names = new Map(people.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));
    const { requests, later } = await index.workspaceWaits(viewer, [viewer.principalId, ...[...botSponsors(people)].flatMap(([bot, sponsor]) => sponsor === viewer.principalId ? [bot] : [])]);
    return { requests: requests.map(({ requester, ...request }) => ({ ...request, requester: { principalId: requester, name: names.get(requester) ?? requester } })), later };
  };
  const workspaces = server.implement(readWorkspaceWaitsContract).handler(async ({ errors }) => {
    try { return ok(await waits()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read what waits in your workspaces', message: message(error) })); }
  });
  const putOff = server.implement(putOffWorkspaceContract).handler(async ({ input, errors }) => {
    try {
      const until = input.later?.until == null ? null : Date.parse(input.later.until);
      if (until !== null && !Number.isFinite(until)) throw new Error(`${input.later?.until} is not a time`);
      if (!await index.putOffWorkspace(viewer, input.workspaceId, input.later && { until, since: input.later.since })) return err(errors.WorkspaceNotFound({ workspaceId: input.workspaceId }));
      return ok(await waits());
    } catch (error) { return err(errors.OperationFailed({ operation: 'put the workspace off', message: message(error) })); }
  });

  return { needsYou: { list, clear, workspaces, putOff } };
}
