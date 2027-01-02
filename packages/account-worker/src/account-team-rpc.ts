// Team management (TEAMS-DESIGN §3–§4, §10): people and their account roles, bots, project members and project roles,
// the email domains invitations may go to, and the invitations. People, bots, roles, domains and invitations live in
// the credential vault; memberships and project roles in the project index. The procedure policy has already checked
// each call's account action; the handlers apply the rules that depend on the person or bot changed. Every change
// appends to the vault's `account_audit`.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { decodeDeviceInviteToken, type GitSpaceRpcContext, type SignedDeviceInvite } from '@gitspace/protocol';
import {
  listPeopleContract, getPersonContract, setPersonAccountRoleContract, removePersonContract, createSignInLinkContract, cutOffContract, disconnectAppsContract,
  listLeftContract, leaveLeftWorkspacesContract, leaveLeftProjectContract, deleteLeftStoredContract,
  listPresenceContract, getPersonConnectionsContract, revokePersonCredentialContract, listPrincipalNoticesContract, listPersonalStarsContract, setPersonalStarContract,
  listProjectMembersContract, addProjectMemberContract, setProjectMemberRoleContract, removeProjectMemberContract, joinProjectContract,
  listProjectRolesContract, createProjectRoleContract, updateProjectRoleContract, deleteProjectRoleContract,
  setTeamNameContract, listAllowedDomainsContract, addAllowedDomainContract, removeAllowedDomainContract,
  listTeamInvitesContract, createTeamInviteContract, resendTeamInviteContract, revokeTeamInviteContract,
  createBotContract, updateBotContract, reassignBotContract,
  type PersonView, type ProjectMember, type TeamInvite,
} from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES, isProjectAction, whyAccount, whyChangeMemberRole, whyMembers, type AccountRole } from '@gitspace/protocol/teams';
import { botRoleRefusal, defaultBotEmail } from '@gitspace/protocol/bots';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { accountObject, principalObject } from './account-objects.js';
import { typedLogin } from './github-access.js';
import { acrossRelease } from './release-worker.js';
import { removePairedMachine, type CredentialVaultResult, type InviteProject, type TeamActor } from './application.js';
import type { ProjectViewer } from './project-authority.js';
import { invalidateDeviceAuthority } from './device-authority.js';
import type { AuditConfirmation } from './audit-batch.js';
import { sponsorRequestProcedures } from './account-sponsor-requests-rpc.js';
import { joinCloudProcedures } from './account-join-rpc.js';
import { deleteStored, finishOpenLeavings, leaveProject, leaveTeam, leftBehind, signOutPlugin } from './leaving.js';
import { resetPlugins } from './plugin-reset.js';
import { appendAuditBestEffort } from './turn-starters.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function unwrap<T>(result: CredentialVaultResult<T>): T {
  if (result.status === 'error') throw new Error(result.error.message);
  return result.value;
}

/** `actor`: the signed device, the principal it acts as and the step-up the request carried. `confirmation`: the step-up
 * `handleAccountCloudRpc` spent for a `PROCEDURE_STEP_UP` call, and the client it came through. `confirmingInvite`: the
 * team invitation token signed by the confirming browser when confirming an MCP/API `invites.create` or `invites.resend`. */
export function teamCloudProcedures(env: Env, userId: string, actor: TeamActor & { accountRole: AccountRole }, confirmation: AuditConfirmation | null, confirmingInvite: { token: string; signerDeviceId: string } | null = null) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  const index = accountObject(env.USER_PROJECTS, userId);
  const viewer: ProjectViewer = { principalId: actor.principalId, accountRole: actor.accountRole };
  const vaultActor: TeamActor = { principalId: actor.principalId, deviceId: actor.deviceId, stepUp: actor.stepUp, confirmedWith: confirmation?.confirmedWith ?? null, via: confirmation?.via ?? null, viaDevice: confirmation?.viaDevice ?? null };
  /** A person or bot still on the account. */
  const principal = async (principalId: string): Promise<PersonView> => {
    const found = (await vault.teamPeople()).find((candidate) => candidate.principalId === principalId && candidate.status !== 'removed');
    if (!found) throw new Error('No such person or bot is on this team');
    return found;
  };
  const nameOf = (target: PersonView) => target.displayName ?? target.email ?? target.principalId;
  /** Refuses giving a bot `roleId` in the project unless it allows nothing the caller's own role there doesn't
   * (`botRoleRefusal`); a Lead gives roles to a bot they don't sponsor (design question 14). */
  const checkBotRole = async (projectId: string, roleId: string): Promise<void> => {
    const [access, roles] = await Promise.all([index.projectAccess(viewer, projectId), index.projectRoles()]);
    if (access.status === 'refused') throw new Error(access.reason);
    const role = roles.find((entry) => entry.roleId === roleId);
    if (!role) throw new Error(`Project role ${roleId} does not exist`);
    const why = botRoleRefusal({ accountRole: actor.accountRole, projectRole: { ...access.role, allowed: new Set(access.role.allowed) } }, access.project,
      { id: role.roleId, name: role.name, description: role.description, fixed: role.fixed, custom: role.custom, allowed: new Set(role.allowed.filter(isProjectAction)) });
    if (why) throw new Error(why);
  };

  /** The project's name when the caller may change `target`'s place in it: they manage its members (`whyMembers`) and
   * outrank the target (`whyChangeMemberRole`). Owners lead every project and hold no membership. */
  const manageable = async (projectId: string, target: PersonView): Promise<string> => {
    const access = await index.projectAccess(viewer, projectId);
    if (access.status === 'refused') throw new Error(access.reason);
    const why = whyMembers({ accountRole: actor.accountRole, projectRole: { ...access.role, allowed: new Set(access.role.allowed) } }, access.project)
      ?? whyChangeMemberRole({ actor: actor.accountRole, target: target.accountRole, targetName: nameOf(target) });
    if (why) throw new Error(why);
    if (target.accountRole === 'owner') throw new Error(`${nameOf(target)} is an Owner: Owners lead every project`);
    return access.project;
  };

  const memberRow = async (projectId: string, principalId: string): Promise<ProjectMember> => {
    const [row, target] = await Promise.all([index.projectMembers(projectId).then((rows) => rows.find((candidate) => candidate.principalId === principalId)), principal(principalId)]);
    if (!row) throw new Error(`${nameOf(target)} isn’t a member of this project`);
    const { source, ...place } = row;
    return { ...place, displayName: target.displayName, accountRole: target.accountRole, ...(target.github ? { source } : {}) };
  };

  /** The projects an invitation names: each once, in a project where the caller may add a person with `accountRole`
   * (`whyMembers`, `whyChangeMemberRole`), with a project role that exists. An Owner invitation names none. */
  const checkInviteProjects = async (input: { email: string; accountRole: AccountRole; projects: readonly InviteProject[] }): Promise<void> => {
    if (input.accountRole === 'owner' && input.projects.length > 0) throw new Error('Owners lead every project: an Owner invitation names no projects');
    if (new Set(input.projects.map((project) => project.projectId)).size !== input.projects.length) throw new Error('An invitation names each project once');
    const roles = new Set((await index.projectRoles()).map((role) => role.roleId));
    for (const project of input.projects) {
      const access = await index.projectAccess(viewer, project.projectId);
      if (access.status === 'refused') throw new Error(access.reason);
      const why = whyMembers({ accountRole: actor.accountRole, projectRole: { ...access.role, allowed: new Set(access.role.allowed) } }, access.project)
        ?? whyChangeMemberRole({ actor: actor.accountRole, target: input.accountRole, targetName: input.email });
      if (why) throw new Error(why);
      if (!roles.has(project.roleId)) throw new Error(`Project role ${project.roleId} does not exist`);
    }
  };
  /** The workspace an invitation gives its person: in one of its projects, as a role that may hold workspaces. */
  const checkInviteWorkspace = async ({ projects, workspace }: { projects: readonly InviteProject[]; workspace?: { projectId: string; workspaceId: string } }): Promise<void> => {
    if (!workspace) return;
    const role = (await index.projectRoles()).find(({ roleId }) => roleId === projects.find(({ projectId }) => projectId === workspace.projectId)?.roleId);
    if (!role?.allowed.includes('workspace.claim')) throw new Error('A workspace is given only in a project they join, with a role that can work in it');
    if (!(await index.namedWorkspaces([workspace.workspaceId])).some(({ projectId, archived }) => projectId === workspace.projectId && !archived)) throw new Error('This workspace is not in that project');
  };
  /** The signed browser invite an invitation's link carries. */
  const signedLink = (token: string): SignedDeviceInvite => {
    const invite = decodeDeviceInviteToken(token);
    if (!invite) throw new Error('The invitation is not a signed browser invitation');
    return invite;
  };
  /** The invitation and its link, which opens the join page on this account's host. */
  const sent = (invite: TeamInvite, token: string) => {
    const link = new URL('/', env.ACCOUNT_URL);
    link.hash = new URLSearchParams({ join: token }).toString();
    return { invite, link: link.href };
  };

  /** Tries again what a person's leaving left unfinished (`finishOpenLeavings`), in a read of `people`, which answers
   * whatever becomes of it. People removed before leavings were recorded have none: those let go of their handles here,
   * a no-op once released, each recorded as GitSpace's. */
  const finishRemovals = async (people: readonly PersonView[]): Promise<void> => {
    try {
      const recorded = await finishOpenLeavings(env);
      const earlier = people.filter((entry) => entry.status === 'removed' && !recorded.has(entry.principalId)).map((entry) => entry.principalId);
      if (earlier.length === 0) return;
      for (const handle of await index.releaseHandles(earlier)) {
        const workspace = (await accountObject(env.PROJECT_AUTHORITY, `${userId}:${handle.projectId}`).getWorkspace(handle.workspaceId))?.name ?? handle.workspaceId;
        await vault.appendAccountAudit({ actor: SYSTEM_ACTOR, action: 'handle.release', subject: handle.principalId, detail: { workspace, removedFrom: 'account' }, projectId: handle.projectId, workspaceId: handle.workspaceId });
      }
    } catch (error) { console.error(JSON.stringify({ event: 'handle_release_failed', message: message(error) })); }
  };
  /** Ends what people share outside the team and may no longer (`UserProjectIndexDO.endLostShares`), after a change of
   * role. The next read of the account's people, `known`, tries again what failed. */
  const endLostShares = async (known?: readonly PersonView[]): Promise<void> => {
    try {
      const people = known ?? await vault.teamPeople();
      await index.endLostShares(people.filter((entry) => entry.status === 'active').map(({ principalId, accountRole }) => ({ principalId, accountRole })));
    } catch (error) { console.error(JSON.stringify({ event: 'share_end_failed', message: message(error) })); }
  };

  /** Whom a person is on GitHub is for the Owners and Admins, and themself. */
  const shownPerson = ({ provenGithub, ...person }: PersonView): PersonView =>
    provenGithub !== undefined && (person.principalId === actor.principalId || whyAccount(actor.accountRole, 'account.team') === null) ? { ...person, provenGithub } : person;
  const list = server.implement(listPeopleContract).handler(async ({ errors }) => {
    try {
      const people = await vault.teamPeople();
      await finishRemovals(people);
      await endLostShares(people);
      return ok(people.map(shownPerson));
    } catch (error) { return err(errors.OperationFailed({ operation: 'list people', message: message(error) })); }
  });
  /** Anyone reads themself; another person takes Manage the team. Their projects are those the caller sees. */
  const get = server.implement(getPersonContract).handler(async ({ input, errors }) => {
    try {
      const why = input.principalId === actor.principalId ? null : whyAccount(actor.accountRole, 'account.team');
      if (why) throw new Error(why);
      const found = (await vault.teamPeople()).find((candidate) => candidate.principalId === input.principalId);
      if (!found) throw new Error('No such person is on this team');
      const [projects, visible, out] = await Promise.all([index.principalProjects(input.principalId), actor.accountRole === 'owner' ? null : index.visibleProjects(viewer), found.github ? index.keptOut(input.principalId) : []]);
      const seen = visible === null ? null : new Set(visible.map((project) => project.id));
      const sees = (project: { projectId: string }) => seen === null || seen.has(project.projectId);
      return ok({
        person: shownPerson(found), projects: projects.filter(sees).map(({ source, ...project }) => found.github ? { ...project, source } : project),
        ...(found.github ? { keptOut: out.filter(sees) } : {}),
      });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read person', message: message(error) })); }
  });
  const setAccountRole = server.implement(setPersonAccountRoleContract).handler(async ({ input, errors }) => {
    try {
      // Marked first: a Worker that stops after the vault commits leaves their shares to the next read of the people. And
      // again after, since a read of the people in between checked them against the role they had.
      await index.doubtShares(input.principalId);
      const changed = unwrap(await vault.setPrincipalAccountRole({ principalId: input.principalId, accountRole: input.accountRole, actor: vaultActor, handBotsTo: input.handBotsTo ?? {} }));
      await index.doubtShares(input.principalId);
      await endLostShares();
      return ok(changed);
    } catch (error) { return err(errors.OperationFailed({ operation: 'change team role', message: message(error) })); }
  });
  /** Whom `login` names on GitHub now, for keeping them out; its number null when GitHub does not answer, which it is asked
   * again. Refused when nobody has it. */
  const namedOnGitHub = async (login: string | undefined): Promise<{ login: string; id: number | null } | null> => {
    if (!login?.trim()) return null;
    const named = typedLogin(login);
    const id = await acrossRelease(() => accountObject(env.GITHUB_APP, userId).accountNumber(named)).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'github_login_unread', message: message(error) }));
      return undefined;
    });
    if (id === null) throw new Error(`Nobody on GitHub is called ${named}. Check their login; nothing changed.`);
    return { login: named, id: id ?? null };
  };
  /** Removes a person: the vault commits it, then what was theirs ends (`leaveTeam`). They can't come back by joining with
   * GitHub, with an account they signed in with there or as `githubLogin`. */
  const remove = server.implement(removePersonContract).handler(async ({ input, errors }) => {
    try {
      const github = await namedOnGitHub(input.githubLogin);
      return ok(unwrap(await leaveTeam(env, { principalId: input.principalId, actor: vaultActor, organization: null, stopAgents: input.stopAgents ?? true, handBotsTo: input.handBotsTo ?? {}, github })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'remove person', message: message(error) })); }
  });
  /** What the people who left left behind (`leftBehind`), after another try at any step still unfinished. */
  const left = server.implement(listLeftContract).handler(async ({ errors }) => {
    try {
      await finishOpenLeavings(env).catch((error: unknown) => { console.error(JSON.stringify({ event: 'leaving_unfinished', message: message(error) })); });
      return ok(await leftBehind(env, viewer));
    } catch (error) { return err(errors.OperationFailed({ operation: 'list what people left', message: message(error) })); }
  });
  /** Leaves the workspaces somebody was driving free to take: for an Admin, those in the projects they are in. */
  const leaveWorkspaces = server.implement(leaveLeftWorkspacesContract).handler(async ({ input, errors }) => {
    try {
      const projectIds = actor.accountRole === 'owner' ? null : (await index.visibleProjects(viewer)).map((project) => project.id);
      await acrossRelease(() => index.leaveLeftWorkspaces(input.principalId, projectIds));
      return ok({ principalId: input.principalId });
    } catch (error) { return err(errors.OperationFailed({ operation: 'leave workspaces free', message: message(error) })); }
  });
  /** Leaves a project whose only Lead left to the Owners; an Admin, one they are in. */
  const leaveLeaderless = server.implement(leaveLeftProjectContract).handler(async ({ input, errors }) => {
    try {
      const access = await index.projectAccess(viewer, input.projectId);
      if (access.status === 'refused') throw new Error(access.reason);
      await acrossRelease(() => index.leaveLeftProject(input.principalId, input.projectId));
      return ok({ principalId: input.principalId, projectId: input.projectId });
    } catch (error) { return err(errors.OperationFailed({ operation: 'leave project to the Owners', message: message(error) })); }
  });
  const deleteLeftStored = server.implement(deleteLeftStoredContract).handler(async ({ input, errors }) => {
    try { return ok({ principalId: input.principalId, deleted: await deleteStored(env, { principalId: input.principalId, actor: actor.principalId }) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'delete what they stored', message: message(error) })); }
  });
  /** A link that signs a person without a passkey in, once: the vault decides and registers it (`createSignInLink`). */
  const signInLink = server.implement(createSignInLinkContract).handler(async ({ input, errors }) => {
    try {
      const invite = signedLink(input.invite);
      const { expiresAt } = unwrap(await acrossRelease<CredentialVaultResult<{ expiresAt: string }>>(async () => vault.createSignInLink({ principalId: input.principalId, invite, actor: vaultActor })));
      const link = new URL('/', env.ACCOUNT_URL);
      link.hash = new URLSearchParams({ enroll: input.invite }).toString();
      return ok({ principalId: input.principalId, link: link.href, expiresAt });
    } catch (error) { return err(errors.OperationFailed({ operation: 'make a sign-in link', message: message(error) })); }
  });
  /** Cuts off what a lost device held. Everything named must be the person's before anything ends: the machines and
   * Chromes are checked here, the rest by the vault, which revokes it (`cutOffCredentials`). A computer or Chrome that
   * then can't be reached is answered as failed and stays theirs, to try again. */
  const cutOff = server.implement(cutOffContract).handler(async ({ input, errors }) => {
    try {
      const { principalId, ...cut } = input;
      const refusal = await vault.credentialRevokeRefusal(actor.principalId, principalId);
      if (refusal) throw new Error(refusal);
      const catalog = accountObject(env.FLEET_CATALOG, userId), relay = env.RELAY.getByName(env.RELAY_NAME);
      const machines = await Promise.all([...new Set(cut.machines)].map(async (machineId) => {
        const machine = await catalog.getMachine(machineId);
        if (machine?.owner !== principalId) throw new Error('No such computer is this person’s: nothing was cut off');
        if (machine.provider !== 'physical') throw new Error(`${machine.label} is a cloud machine, not a computer: nothing was cut off`);
        return machine;
      }));
      const chromes = [...new Set(cut.chromes)];
      const paired: readonly string[] = chromes.length === 0 ? [] : await acrossRelease(() => relay.browserRelayPairingsOf(principalId));
      if (chromes.some((pairingId) => !paired.includes(pairingId))) throw new Error('No such Chrome is this person’s: nothing was cut off');
      const { passkeysLeft } = unwrap(await acrossRelease<CredentialVaultResult<{ passkeysLeft: number }>>(async () => vault.cutOffCredentials({ principalId, cut, actor: vaultActor })));
      const failed: string[] = [];
      const end = async (id: string, run: () => Promise<void>): Promise<void> => {
        try { await run(); } catch (error) {
          failed.push(id);
          console.error(JSON.stringify({ event: 'cut_off_failed', principalId, id, message: message(error) }));
        }
      };
      await Promise.all([
        ...machines.map((machine) => end(machine.id, async () => {
          await removePairedMachine(env, userId, machine.id);
          await vault.appendAccountAudit({ actor: actor.principalId, action: 'machine.remove', subject: principalId, detail: { machine: machine.label }, confirmedWith: vaultActor.confirmedWith ?? null });
        })),
        ...chromes.map((pairingId) => end(pairingId, async () => {
          const unpaired = await relay.browserRelayUnpair(viewer, pairingId);
          if (!unpaired.ok) throw new Error(unpaired.message);
        })),
      ]);
      return ok({ principalId, passkeysLeft, failed });
    } catch (error) { return err(errors.OperationFailed({ operation: 'cut off the device', message: message(error) })); }
  });
  /** Disconnects one's own apps over MCP and plugins, or everybody's and the team's. The plugins go first: the app that
   * asks may be one of those that end. */
  const disconnectApps = server.implement(disconnectAppsContract).handler(async ({ input: { everyone, apps, plugins, bots }, errors }) => {
    try {
      const why = everyone ? whyAccount(actor.accountRole, 'account.team') ?? (plugins ? whyAccount(actor.accountRole, 'account.connections') : null) : null;
      if (why) throw new Error(why);
      const reset = plugins ? await resetPlugins(env, vaultActor, { everyone, bots }) : { plugins: 0, off: [], failed: [], kept: [] };
      const ended = apps ? await acrossRelease(() => vault.disconnectApps({ actor: vaultActor, everyone, bots })) : { apps: 0, kept: [] };
      const kept = new Set([...reset.kept, ...ended.kept]), people = kept.size === 0 ? [] : await vault.teamPeople();
      return ok({
        apps: ended.apps, plugins: reset.plugins, off: reset.off, failed: reset.failed,
        kept: people.flatMap(({ principalId, displayName, email }) => kept.has(principalId) ? [displayName ?? email ?? 'An Owner'] : []),
      });
    } catch (error) { return err(errors.OperationFailed({ operation: 'disconnect the apps', message: message(error) })); }
  });
  /** Everyone on the account, as the caller may see them (`UserProjectIndexDO.presence`). */
  const presence = server.implement(listPresenceContract).handler(async ({ errors }) => {
    try {
      const [people, lastSeen] = await Promise.all([vault.teamPeople(), vault.principalsLastSeen()]);
      // A bot opens no tab, so it is never online.
      return ok(await index.presence(viewer, people.filter((entry) => entry.kind === 'person' && entry.status === 'active'), lastSeen));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read presence', message: message(error) })); }
  });
  /** Anyone reads their own; another person's takes Manage the team. */
  const connections = server.implement(getPersonConnectionsContract).handler(async ({ input, errors }) => {
    try {
      const why = input.principalId === actor.principalId ? null : whyAccount(actor.accountRole, 'account.team');
      if (why) throw new Error(why);
      await principal(input.principalId);
      const [held, plugins] = await Promise.all([vault.personConnections(input.principalId, actor.deviceId, input.signInLink ?? false), principalObject(env.USER_MCP_CONNECTIONS, input.principalId).list(input.principalId, 'personal')]);
      const signedIn = new Set(await vault.mcpSignedIn(plugins.filter((plugin) => plugin.transport.type === 'http' || plugin.transport.type === 'sse').map((plugin) => plugin.id)));
      return ok({ ...held, pluginSignIns: plugins.flatMap((plugin) => {
        const via: 'composio' | 'oauth' | null = plugin.transport.type === 'composio' ? 'composio' : signedIn.has(plugin.id) ? 'oauth' : null;
        return via ? [{ connectionId: plugin.id, label: plugin.label, via, status: plugin.status }] : [];
      }) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read connections', message: message(error) })); }
  });
  /** The vault decides and revokes a device, passkey or MCP client. A plugin sign-in lives in the person's connection
   * store, and only their own plugins' are theirs (the team's, in the first Owner's store too, are not): once the vault
   * allows it, the plugin is signed out (`signOutPlugin`); then the vault records it. */
  const revokeCredential = server.implement(revokePersonCredentialContract).handler(async ({ input, errors }) => {
    try {
      if (input.kind !== 'plugin') {
        const revoked = unwrap(await vault.revokePrincipalCredential({ principalId: input.principalId, kind: input.kind, id: input.id, actor: vaultActor }));
        return ok({ kind: input.kind, id: input.id, revokedAt: new Date(revoked.revokedAt).toISOString() });
      }
      const refusal = await vault.credentialRevokeRefusal(actor.principalId, input.principalId);
      if (refusal) throw new Error(refusal);
      const plugin = await principalObject(env.USER_MCP_CONNECTIONS, input.principalId).get(input.principalId, input.id);
      const missing = new Error('No such plugin sign-in is connected for this person');
      if (plugin?.scope !== 'personal') throw missing;
      if (!await signOutPlugin(env, input.principalId, plugin)) throw missing;
      await vault.recordCredentialRevocation({ principalId: input.principalId, kind: 'plugin', id: input.id, label: plugin.label, actor: actor.principalId, confirmedWith: null });
      return ok({ kind: input.kind, id: input.id, revokedAt: new Date().toISOString() });
    } catch (error) { return err(errors.OperationFailed({ operation: 'revoke', message: message(error) })); }
  });
  const notices = server.implement(listPrincipalNoticesContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.principalNotices(actor.principalId, 'all', input.signInLinks ?? false, input.onboarding ?? false)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read notices', message: message(error) })); }
  });
  const stars = server.implement(listPersonalStarsContract).handler(async ({ errors }) => {
    try { return ok({ workspaceIds: await acrossRelease(() => index.starredWorkspaces(actor.principalId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read stars', message: message(error) })); }
  });
  const setStar = server.implement(setPersonalStarContract).handler(async ({ input, errors }) => {
    try {
      // A workspace they can't see takes no star, as one there is not: the answer never tells that it exists. A star on
      // one no longer seen still comes off.
      if (input.starred && await index.locateWorkspace(input.workspaceId, actor) === null) return ok({ workspaceIds: await acrossRelease(() => index.starredWorkspaces(actor.principalId)) });
      return ok({ workspaceIds: await acrossRelease(() => index.setWorkspaceStar(actor.principalId, input.workspaceId, input.starred)) });
    }
    catch (error) { return err(errors.OperationFailed({ operation: 'update star', message: message(error) })); }
  });

  /** Creates a bot: its project roles are checked first, its Git identity (`<handle>@bots.<account host>`) is seeded
   * under its new principal id so its first turn commits as it, then the vault creates it, then it joins its projects. */
  const createBot = server.implement(createBotContract).handler(async ({ input, errors }) => {
    try {
      if (new Set(input.projects.map((project) => project.projectId)).size !== input.projects.length) throw new Error('A bot joins each project once');
      for (const project of input.projects) await checkBotRole(project.projectId, project.roleId);
      const principalId = `b-${crypto.randomUUID()}`;
      const name = input.name.trim();
      const settings = principalObject(env.USER_SETTINGS, principalId);
      const current = await settings.get('bot-create');
      const written = await settings.update('bot-create', {
        expectedRevision: current.revision, onboardingComplete: true, profile: { ...current.profile, displayName: name },
        git: { authorName: name, authorEmail: defaultBotEmail(input.handle, new URL(env.ACCOUNT_URL).host) }, defaults: current.defaults,
      });
      if (written.status !== 'ok') throw new Error('The bot’s settings changed while it was created');
      const bot = unwrap(await vault.createBot({ principalId, name, handle: input.handle, description: input.description, sponsorId: input.sponsorId, projects: input.projects, actor: actor.principalId, confirmation }));
      for (const project of input.projects) {
        await index.putProjectMember({ projectId: project.projectId, principalId, roleId: project.roleId, joinedVia: 'direct', addedBy: actor.principalId });
      }
      return ok(bot);
    } catch (error) { return err(errors.OperationFailed({ operation: 'create bot', message: message(error) })); }
  });
  const updateBot = server.implement(updateBotContract).handler(async ({ input, errors }) => {
    try { return ok(unwrap(await vault.updateBot({ ...input, actor: actor.principalId }))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'edit bot', message: message(error) })); }
  });
  const reassignBot = server.implement(reassignBotContract).handler(async ({ input, errors }) => {
    try { return ok(unwrap(await vault.reassignBot({ ...input, actor: actor.principalId }))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'reassign bot', message: message(error) })); }
  });

  /** The project's members, its Owners first as its implicit Leads; people removed from the account are left out. */
  const members = server.implement(listProjectMembersContract).handler(async ({ input, errors }) => {
    try {
      const access = await index.projectAccess(viewer, input.projectId);
      if (access.status === 'refused') throw new Error(access.reason);
      const [rows, people] = await Promise.all([index.projectMembers(input.projectId), vault.teamPeople()]);
      await finishRemovals(people);
      const current = new Map(people.filter((entry) => entry.status !== 'removed').map((entry) => [entry.principalId, entry]));
      const owners: ProjectMember[] = [...current.values()].filter((entry) => entry.accountRole === 'owner').map((entry) => ({
        principalId: entry.principalId, displayName: entry.displayName, accountRole: entry.accountRole, roleId: DEFAULT_PROJECT_ROLES.lead.id, role: DEFAULT_PROJECT_ROLES.lead.name, joinedVia: 'owner', addedBy: null, addedAt: null,
      }));
      return ok([...owners, ...rows.flatMap(({ source, ...row }) => {
        const entry = current.get(row.principalId);
        return entry ? [{ ...row, displayName: entry.displayName, accountRole: entry.accountRole, ...(entry.github ? { source } : {}) }] : [];
      })]);
    } catch (error) { return err(errors.OperationFailed({ operation: 'list project members', message: message(error) })); }
  });
  const add = server.implement(addProjectMemberContract).handler(async ({ input, errors }) => {
    try {
      const target = await principal(input.principalId);
      const project = await manageable(input.projectId, target);
      if (target.kind === 'bot') await checkBotRole(input.projectId, input.roleId);
      if ((await index.projectMembers(input.projectId)).some((row) => row.principalId === input.principalId)) throw new Error(`${nameOf(target)} is already in ${project}: change their project role instead`);
      await index.putProjectMember({ projectId: input.projectId, principalId: input.principalId, roleId: input.roleId, joinedVia: 'direct', addedBy: actor.principalId });
      await vault.appendAccountAudit({ actor: actor.principalId, action: 'project.member.add', subject: input.principalId, detail: { projectId: input.projectId, roleId: input.roleId } });
      return ok(await memberRow(input.projectId, input.principalId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'add project member', message: message(error) })); }
  });
  const setRole = server.implement(setProjectMemberRoleContract).handler(async ({ input, errors }) => {
    try {
      const target = await principal(input.principalId);
      const project = await manageable(input.projectId, target);
      if (target.kind === 'bot') await checkBotRole(input.projectId, input.roleId);
      const held = (await index.projectMembers(input.projectId)).find((row) => row.principalId === input.principalId);
      if (!held) throw new Error(`${nameOf(target)} isn’t a member of ${project}`);
      await index.putProjectMember({ projectId: input.projectId, principalId: input.principalId, roleId: input.roleId, joinedVia: held.joinedVia, addedBy: held.addedBy, by: actor.principalId });
      await endLostShares();
      await vault.appendAccountAudit({ actor: actor.principalId, action: 'project.member.role', subject: input.principalId, detail: { projectId: input.projectId, from: held.roleId, to: input.roleId } });
      return ok(await memberRow(input.projectId, input.principalId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'change project role', message: message(error) })); }
  });
  const removeMember = server.implement(removeProjectMemberContract).handler(async ({ input, errors }) => {
    try {
      const target = await principal(input.principalId);
      const project = await manageable(input.projectId, target);
      if (!await leaveProject(env, { projectId: input.projectId, principalId: input.principalId, actor: actor.principalId })) throw new Error(`${nameOf(target)} isn’t a member of ${project}`);
      return ok({ projectId: input.projectId, principalId: input.principalId });
    } catch (error) { return err(errors.OperationFailed({ operation: 'remove project member', message: message(error) })); }
  });
  /** An Admin joins a project they are not in, as Lead (design question 13). */
  const join = server.implement(joinProjectContract).handler(async ({ input, errors }) => {
    try {
      if (actor.accountRole === 'owner') throw new Error('Owners lead every project without joining');
      const access = await index.projectAccess(viewer, input.projectId);
      if (access.status === 'member') throw new Error(`You’re already in ${access.project}`);
      await index.putProjectMember({ projectId: input.projectId, principalId: actor.principalId, roleId: DEFAULT_PROJECT_ROLES.lead.id, joinedVia: 'join', addedBy: actor.principalId });
      await vault.appendAccountAudit({ actor: actor.principalId, action: 'project.member.join', subject: actor.principalId, detail: { projectId: input.projectId, roleId: DEFAULT_PROJECT_ROLES.lead.id } });
      return ok(await memberRow(input.projectId, actor.principalId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'join project', message: message(error) })); }
  });

  const roles = server.implement(listProjectRolesContract).handler(async ({ errors }) => {
    try { return ok(await index.projectRoles()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list project roles', message: message(error) })); }
  });
  const createRole = server.implement(createProjectRoleContract).handler(async ({ input, errors }) => {
    try {
      const role = await index.createProjectRole(input);
      await vault.appendAccountAudit({ actor: actor.principalId, action: 'project-role.create', subject: null, detail: { roleId: role.roleId, name: role.name, allowed: role.allowed } });
      return ok(role);
    } catch (error) { return err(errors.OperationFailed({ operation: 'create project role', message: message(error) })); }
  });
  const updateRole = server.implement(updateProjectRoleContract).handler(async ({ input, errors }) => {
    try {
      const role = await index.updateProjectRole(input);
      await endLostShares();
      await vault.appendAccountAudit({ actor: actor.principalId, action: 'project-role.update', subject: null, detail: { roleId: role.roleId, name: role.name, allowed: role.allowed } });
      return ok(role);
    } catch (error) { return err(errors.OperationFailed({ operation: 'update project role', message: message(error) })); }
  });
  const deleteRole = server.implement(deleteProjectRoleContract).handler(async ({ input, errors }) => {
    try {
      await index.deleteProjectRole(input.roleId);
      await vault.appendAccountAudit({ actor: actor.principalId, action: 'project-role.delete', subject: null, detail: { roleId: input.roleId } });
      return ok({ roleId: input.roleId });
    } catch (error) { return err(errors.OperationFailed({ operation: 'delete project role', message: message(error) })); }
  });

  const setName = server.implement(setTeamNameContract).handler(async ({ input, errors }) => {
    try {
      const { name, before } = await accountObject(env.USER_SETTINGS, userId).setTeamName(input.name);
      if (name !== before) await appendAuditBestEffort(env, { actor: actor.principalId, action: 'team.name', subject: null, detail: { name, before }, via: vaultActor.via, viaDevice: vaultActor.viaDevice });
      return ok({ name });
    } catch (error) { return err(errors.OperationFailed({ operation: 'name the team', message: message(error) })); }
  });
  const domains = server.implement(listAllowedDomainsContract).handler(async ({ errors }) => {
    try { return ok(await vault.allowedDomains()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list allowed domains', message: message(error) })); }
  });
  const addDomain = server.implement(addAllowedDomainContract).handler(async ({ input, errors }) => {
    try { return ok(unwrap(await vault.addAllowedDomain({ domain: input.domain, actor: actor.principalId }))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'allow domain', message: message(error) })); }
  });
  const removeDomain = server.implement(removeAllowedDomainContract).handler(async ({ input, errors }) => {
    try { return ok(unwrap(await vault.removeAllowedDomain({ domain: input.domain, actor: actor.principalId }))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'stop allowing domain', message: message(error) })); }
  });

  const invites = server.implement(listTeamInvitesContract).handler(async ({ errors }) => {
    try { return ok(await vault.teamInvites()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list invitations', message: message(error) })); }
  });
  const invite = server.implement(createTeamInviteContract).handler(async ({ input, errors }) => {
    try {
      const token = input.invite ?? confirmingInvite?.token;
      if (!token) throw new Error('The invitation must be signed by a connected browser');
      const signed = signedLink(token);
      await checkInviteProjects(input);
      await checkInviteWorkspace(input);
      const inviteSignerDeviceId = input.invite ? actor.deviceId : confirmingInvite?.signerDeviceId;
      return ok(sent(unwrap(await vault.createTeamInvite({ invite: signed, inviteSignerDeviceId, email: input.email, accountRole: input.accountRole, projects: input.projects, workspace: input.workspace, actor: vaultActor })), token));
    } catch (error) { return err(errors.OperationFailed({ operation: 'invite person', message: message(error) })); }
  });
  const resend = server.implement(resendTeamInviteContract).handler(async ({ input, errors }) => {
    try {
      const token = input.invite ?? confirmingInvite?.token;
      if (!token) throw new Error('The invitation must be signed by a connected browser');
      const inviteSignerDeviceId = input.invite ? actor.deviceId : confirmingInvite?.signerDeviceId;
      return ok(sent(unwrap(await vault.resendTeamInvite({ inviteId: input.inviteId, invite: signedLink(token), inviteSignerDeviceId, actor: vaultActor })), token));
    } catch (error) { return err(errors.OperationFailed({ operation: 'resend invitation', message: message(error) })); }
  });
  const revokeInvite = server.implement(revokeTeamInviteContract).handler(async ({ input, errors }) => {
    try { return ok(unwrap(await vault.revokeTeamInvite({ inviteId: input.inviteId, actor: vaultActor }))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'revoke invitation', message: message(error) })); }
  });

  const github = joinCloudProcedures(env, userId, viewer, vaultActor, { principal, manageable });

  return {
    people: {
      list, get, setAccountRole, remove, presence, connections, revoke: revokeCredential, notices, stars, setStar, news: github.news, clearNews: github.clearNews,
      left: { list: left, leaveWorkspaces, leaveProject: leaveLeaderless, deleteStored: deleteLeftStored }, signInLink, cutOff, disconnectApps,
    },
    bots: { create: createBot, update: updateBot, reassign: reassignBot, secretRequests: sponsorRequestProcedures(env, userId, viewer, actor.deviceId, confirmation) },
    projects: { members: { list: members, add, setRole, remove: removeMember, join, followGitHub: github.followGitHub } },
    projectRoles: { list: roles, create: createRole, update: updateRole, delete: deleteRole },
    team: { name: { set: setName }, domains: { list: domains, add: addDomain, remove: removeDomain }, join: github.join, repositories: github.repositories },
    invites: { list: invites, create: invite, resend, revoke: revokeInvite },
  };
}

/**
 * Finishes joins through accepted team invitations (one invitation's, or one person's): puts the person in the
 * invitation's projects, marks their onboarding done, since a person joining a team uses its inference (TEAMS-DESIGN
 * question 23), gives them the workspace they were invited with, and begins their pages
 * after joining, then marks the invitation applied; and the joining with GitHub of one
 * person whose projects were not applied. Each step is safe to repeat. A failure is logged and the join stays pending, so
 * the person's next request (`handleAccountCloudRpc`) applies it.
 */
export async function applyTeamJoins(env: Env, userId: string, select: { inviteId: string } | { principalId: string }): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, userId);
  try {
    const joins = await vault.teamJoinsDue(select);
    for (const join of joins) {
      const applied = await accountObject(env.USER_PROJECTS, userId).joinInvitedProjects({ principalId: join.principalId, addedBy: join.createdBy, projects: join.projects });
      const settings = principalObject(env.USER_SETTINGS, join.principalId);
      const current = await settings.get('team-invite');
      if (!current.onboardingComplete) {
        const written = await settings.update('team-invite', { expectedRevision: current.revision, onboardingComplete: true, profile: current.profile, git: current.git, defaults: current.defaults });
        if (written.status !== 'ok') throw new Error('Their settings changed while they joined');
      }
      let workspace = join.workspace;
      if (workspace) {
        // One that is gone by now, or that they can't hold, is left out: they join without it.
        try {
          const access = await accountObject(env.USER_PROJECTS, userId).projectAccess({ principalId: join.principalId, accountRole: 'member' }, workspace.projectId);
          if (access.status !== 'member' || !access.role.allowed.includes('workspace.claim')) throw new Error('They can’t work in its project');
          await accountObject(env.USER_PROJECTS, userId).assignHandle({ workspaceId: workspace.workspaceId, principalId: join.principalId, by: join.createdBy });
        } catch (error) {
          console.warn(JSON.stringify({ event: 'invited_workspace_not_given', workspaceId: workspace.workspaceId, message: message(error) }));
          workspace = null;
        }
      }
      await settings.beginJoining(workspace);
      await vault.completeTeamJoin({ inviteId: join.inviteId, applied });
    }
    if ('principalId' in select && joins.length === 0) await acrossRelease(() => accountObject(env.GITHUB_APP, userId).resumeJoin(select.principalId));
    // This isolate's registry marked these joins pending (on a person's request, it marked theirs): it reads them again.
    if (joins.length > 0 || 'principalId' in select) invalidateDeviceAuthority();
  } catch (error) {
    console.error(JSON.stringify({ event: 'team_join_failed', userId, message: message(error) }));
  }
}
