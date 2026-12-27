// Somebody leaves the team, or one project (TEAMS-DESIGN "Leaving"): the vault shuts the door first, in one transaction
// with a record of the leaving (`leaving-records.ts`), then each step here ends one kind of thing that was theirs. A step
// may run again: what it ended before is ended still, and named and audited once. One that fails stays unfinished, and
// the next read of the people or the vault's alarm tries it again (`finishLeavings`). What only a person can decide is
// left for the list of what they left behind (`leftBehind`): their machines, the automations that paused, the workspaces
// nobody drives since, projects without a Lead, and what they stored for themself.
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { McpConnection } from '@gitspace/protocol/mcp-contract';
import { LEFT_STEPS, type LeftBehind, type LeftStep } from '@gitspace/protocol/people-contract';
import { accountObject, principalObject } from './account-objects.js';
import { chatObject } from './assistant-chat.js';
import type { CredentialVaultResult, TeamActor } from './application.js';
import { ComposioPluginGateway } from './composio-plugins.js';
import type { Leaving, LeftItem } from './leaving-records.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { storedSkills } from './user-skills.js';

export interface LeaveTeam {
  principalId: string;
  /** Who removed them; null: they left `organization` on GitHub. */
  actor: TeamActor | null;
  organization: string | null;
  /** Whether the turns running in workspaces only they were driving stop. */
  stopAgents: boolean;
  handBotsTo: Readonly<Record<string, string>>;
  /** Whom whoever removes them says they are on GitHub; its number null while GitHub has not said it. */
  github?: { login: string; id: number | null } | null;
}

/** What a step ended, and how many things it could not. */
interface Ended { items: LeftItem[]; failed: number }

/** Somebody who left stays on the list this long, with nothing left to decide. */
const LISTED_MS = 30 * 24 * 60 * 60_000;

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Takes somebody off the team: the vault refuses them from its transaction on, then every step runs. An error is the
 * vault's refusal, with nothing changed; a step that fails is tried again later and fails nothing here. */
export async function leaveTeam(env: Env, leaving: LeaveTeam): Promise<CredentialVaultResult<{ principalId: string; revokedDevices: number; revokedPasskeys: number }>> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const key = { principalId: leaving.principalId, projectId: null };
  // A vault still on the release before would remove them and keep no record of it.
  await acrossRelease(() => vault.leavingOf(key));
  const removed = await vault.removePrincipal({ principalId: leaving.principalId, actor: leaving.actor, organization: leaving.organization, stopAgents: leaving.stopAgents, handBotsTo: leaving.handBotsTo, github: leaving.github ?? null });
  if (removed.status === 'error') return removed;
  try {
    const recorded = await vault.leavingOf(key);
    if (recorded) await finishLeavings(env, [recorded]);
  } catch (error) { console.error(JSON.stringify({ event: 'leaving_unfinished', ...key, message: message(error) })); }
  return removed;
}

/** Takes somebody out of a project, as `actor` (null: GitHub took it, and the caller records that): their handles there
 * go, the automations they turned on there pause, their agents there stop where nobody else drives the workspace, and
 * their share links there end. False when they were not in it. Throws, with nothing changed, when they could not be
 * taken out; the other steps are tried again later. */
export async function leaveProject(env: Env, input: { projectId: string; principalId: string; actor: string | null }): Promise<boolean> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const { projectId, principalId } = input;
  if (!(await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectMembers(projectId)).some((member) => member.principalId === principalId)) return false;
  const leaving = await acrossRelease(() => vault.beginProjectLeaving(input));
  if (leaving === null) throw new Error('No such person or bot is on this team');
  let ended: Ended;
  try { ended = await letGo(env, leaving); } catch (error) {
    await vault.dropLeaving(leaving);
    throw error;
  }
  try {
    await vault.recordLeft({ leaving, what: 'handles', items: ended.items, done: true });
    await finishLeavings(env, [{ ...leaving, unfinished: leaving.unfinished.filter((step) => step !== 'handles') }]);
  } catch (error) { console.error(JSON.stringify({ event: 'leaving_unfinished', projectId, principalId, message: message(error) })); }
  return true;
}

/** Finishes the leavings no worker is at, for a read of the people. Answers everyone whose leaving is recorded. */
export async function finishOpenLeavings(env: Env): Promise<ReadonlySet<string>> {
  const { recorded, unfinished } = await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).claimLeavings());
  await finishLeavings(env, unfinished);
  return new Set(recorded);
}

/** Runs the unfinished steps of each leaving, which the caller holds. */
export async function finishLeavings(env: Env, leavings: readonly Leaving[]): Promise<void> {
  await Promise.all(leavings.map((leaving) => finishLeaving(env, leaving).catch((error: unknown) => {
    console.error(JSON.stringify({ event: 'leaving_unfinished', principalId: leaving.principalId, projectId: leaving.projectId, message: message(error) }));
  })));
}

async function finishLeaving(env: Env, leaving: Leaving): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const { principalId, projectId } = leaving;
  // Back in the project since: what they do there now is not to be ended.
  if (projectId !== null && !leaving.unfinished.includes('handles')
    && (await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectMembers(projectId)).some((member) => member.principalId === principalId)) {
    await vault.dropLeaving(leaving);
    return;
  }
  const step = async (what: LeftStep, run: () => Promise<Ended>): Promise<boolean> => {
    if (!leaving.unfinished.includes(what)) return true;
    try {
      const { items, failed } = await run();
      await vault.recordLeft({ leaving, what, items, done: failed === 0 });
      return failed === 0;
    } catch (error) {
      console.error(JSON.stringify({ event: 'leaving_step_failed', principalId, projectId, step: what, message: message(error) }));
      return false;
    }
  };
  const done = await Promise.all([
    step('signed-out', () => vault.signOutLeaver(principalId)),
    step('automations', () => pauseAutomations(env, leaving)),
    // Whose workspaces nobody drives is known once they let go.
    step('handles', () => letGo(env, leaving)).then((released) => released ? step('agents', () => stopAgents(env, leaving)) : false),
    step('plugins', () => signOutPlugins(env, principalId)),
    // Unpairing a Chrome ends its shares too, without saying which.
    step('shares', () => endShares(env, leaving)).then(() => step('chromes', () => unpairChromes(env, leaving))),
    step('kept-out', () => identifyOnGitHub(env, principalId)),
  ]);
  if (projectId !== null && done.every(Boolean)) await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).forgetLeftProjectHandles(principalId, projectId));
  await vault.settleLeaving(leaving);
}

/** Asks GitHub whose the logins are that keep somebody who was removed from joining with GitHub again. */
async function identifyOnGitHub(env: Env, principalId: string): Promise<Ended> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  return forEach(await vault.githubToIdentify(principalId), async (login) => {
    const id = await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).accountNumber(login);
    await vault.githubIdentified(principalId, login, id);
    return id === null ? [] : [{ key: login, name: login, projectId: null }];
  });
}

/** Runs `end` for each of `targets`, keeping what it ended and counting those it failed for. */
async function forEach<T>(targets: readonly T[], end: (target: T) => Promise<LeftItem[]>): Promise<Ended> {
  const outcomes = await Promise.allSettled(targets.map(end));
  const ended: Ended = { items: [], failed: 0 };
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') { ended.items.push(...outcome.value); continue; }
    ended.failed++;
    console.error(JSON.stringify({ event: 'leaving_step_failed', message: message(outcome.reason) }));
  }
  return ended;
}

/** The projects a leaving is of: every one of the team, or the one. */
async function projectsOf(env: Env, leaving: Leaving): Promise<string[]> {
  if (leaving.projectId !== null) return [leaving.projectId];
  return (await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).list()).filter((project) => project.lifecycle !== 'deleting').map((project) => project.id);
}

const workspaceName = async (env: Env, projectId: string, workspaceId: string): Promise<string> =>
  (await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId))?.name ?? workspaceId;

async function pauseAutomations(env: Env, leaving: Leaving): Promise<Ended> {
  const { principalId, name } = leaving;
  return forEach(await projectsOf(env, leaving), async (projectId) => (await acrossRelease(() => accountObject(env.PROJECT_AUTOMATIONS, `${env.ACCOUNT_ID}:${projectId}`).pauseEnabledBy({ projectId, principalId, name })))
    .map((automation): LeftItem => ({
      key: automation.automationId, name: automation.name, projectId,
      audit: { actor: leaving.actor ?? SYSTEM_ACTOR, action: 'automation.pause', subject: principalId, detail: { automation: automation.name, automationId: automation.automationId }, projectId },
    })));
}

/** They let go of every handle and, leaving a project, are out of it, which is audited here when a person took them out. */
async function letGo(env: Env, leaving: Leaving): Promise<Ended> {
  const { principalId, projectId, leftAt, actor } = leaving;
  const people = (await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople()).filter((person) => person.status === 'active').map((person) => person.principalId);
  const handles = await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).leaveHandles({ principalId, projectId, leftAt, people, by: actor }));
  const items = await Promise.all(handles.map(async (handle): Promise<LeftItem> => {
    const workspace = await workspaceName(env, handle.projectId, handle.workspaceId).catch(() => handle.workspaceId);
    return {
      key: handle.workspaceId, name: workspace, projectId: handle.projectId,
      audit: { actor: actor ?? SYSTEM_ACTOR, action: 'handle.release', subject: principalId, detail: { workspace, removedFrom: projectId === null ? 'account' : 'project' }, projectId: handle.projectId, workspaceId: handle.workspaceId },
    };
  }));
  if (projectId !== null && actor !== null) items.unshift({ key: 'member', name: projectId, projectId, audit: { actor, action: 'project.member.remove', subject: principalId, detail: { projectId } } });
  return { items, failed: 0 };
}

async function stopAgents(env: Env, leaving: Leaving): Promise<Ended> {
  const undriven = await acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).leftUndriven(leaving.principalId, leaving.projectId));
  return forEach(undriven, async ({ projectId, workspaceId }) => {
    const stopped = await acrossRelease(() => accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`).runtimeStopTurns({ projectId, workspaceId }));
    return stopped ? [{ key: workspaceId, name: await workspaceName(env, projectId, workspaceId), projectId }] : [];
  });
}

/** Every link they made: to services, to files and guides, to a tab of a Chrome and to a capture. */
async function endShares(env: Env, leaving: Leaving): Promise<Ended> {
  const { principalId, projectId } = leaving;
  const [services, links, browser] = await Promise.all([
    acrossRelease(() => accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).endLeaverShares(principalId, projectId)).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'leaving_step_failed', principalId, projectId, step: 'shares', message: message(error) }));
      return { ended: [], failed: 1 };
    }),
    forEach(await projectsOf(env, leaving), async (project) => (await acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${project}`).endSharesOf(principalId)))
      .map((link) => ({ key: `link:${link.token.slice(0, 16)}`, name: link.name, projectId: project }))),
    forEach([env.RELAY_NAME], async (relay) => (await acrossRelease(() => env.RELAY.getByName(relay).browserEndSharesOf(principalId, projectId)))
      .map((share) => ({ key: `browser:${share.id}`, name: share.name, projectId: share.projectId }))),
  ]);
  return {
    items: [...services.ended.map((share) => ({ key: `service:${share.hostname}`, name: share.hostname, projectId: share.projectId })), ...links.items, ...browser.items],
    failed: services.failed + links.failed + browser.failed,
  };
}

async function signOutPlugins(env: Env, principalId: string): Promise<Ended> {
  const plugins = await principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, 'personal');
  return forEach(plugins, async (plugin) => await signOutPlugin(env, principalId, plugin) ? [{ key: plugin.id, name: plugin.label, projectId: null }] : []);
}

/** Signs one of `principalId`'s own plugins out: a Composio plugin is disconnected and removed, any other forgets its
 * OAuth sign-in. False when it held none. */
export async function signOutPlugin(env: Env, principalId: string, plugin: McpConnection): Promise<boolean> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const store = principalObject(env.USER_MCP_CONNECTIONS, principalId);
  if (plugin.transport.type === 'composio') {
    try { await new ComposioPluginGateway(env, await vault.getProviderSecret('composio')).disconnect(plugin.transport.connectedAccountId); } catch (error) {
      // Disconnected before, by a call that did not get to remove it here.
      if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error;
    }
    await store.delete(principalId, plugin.id, plugin.revision);
    return true;
  }
  if ((await vault.mcpSignedIn([plugin.id])).length === 0) return false;
  await vault.deleteMcpOAuth(plugin.id);
  await store.recordStatus({ principalId, connectionId: plugin.id, observedRevision: plugin.revision, status: 'sign-in-required', message: 'Sign in to connect' });
  return true;
}

async function unpairChromes(env: Env, leaving: Leaving): Promise<Ended> {
  const { unpaired, failed } = await acrossRelease(() => env.RELAY.getByName(env.RELAY_NAME).browserRelayUnpairAllOf(leaving.principalId, leaving.actor ?? SYSTEM_ACTOR));
  return { items: unpaired.map((chrome) => ({ key: chrome.pairingId, name: chrome.name, projectId: null })), failed };
}

/**
 * Everyone who left the team with something still to decide or stored, or in the last 30 days, the latest first, read
 * now: what was handed over since is gone from it. An Admin reads of the projects they are in only: automations,
 * workspaces, projects without a Lead, and what ended there. A step that ended nothing is left out, except the sign-out.
 */
export async function leftBehind(env: Env, viewer: ProjectViewer): Promise<LeftBehind[]> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const index = accountObject(env.USER_PROJECTS, env.ACCOUNT_ID);
  const leavings = await acrossRelease(() => vault.teamLeavings());
  if (leavings.length === 0) return [];
  const [people, machines, projects] = await Promise.all([vault.teamPeople(), accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).listMachines(), index.visibleProjects(viewer)]);
  const active = people.filter((person) => person.status === 'active').map((person) => person.principalId);
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const rows = await Promise.all(leavings.map(async (leaving): Promise<LeftBehind> => {
    const { principalId } = leaving;
    const ended = leaving.items.filter((item) => item.projectId === null || names.has(item.projectId));
    const paused = [...new Set(ended.flatMap((item) => item.what === 'automations' && item.projectId !== null ? [item.projectId] : []))];
    const [automations, left, stored, skills, chat] = await Promise.all([
      Promise.all(paused.map(async (projectId) => (await acrossRelease(() => accountObject(env.PROJECT_AUTOMATIONS, `${env.ACCOUNT_ID}:${projectId}`).pausedAutomations({ projectId, principalId })))
        .map((automation) => ({ projectId, project: names.get(projectId) ?? projectId, ...automation })))),
      acrossRelease(() => index.leftBehind(principalId, active)),
      acrossRelease(() => accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID).personalStored(principalId)),
      storedSkills(env, env.ACCOUNT_ID, principalId).names(),
      acrossRelease(() => chatObject(env, principalId).chatHeld(principalId)),
    ]);
    return {
      principalId, name: leaving.name, email: leaving.email, leftAt: new Date(leaving.leftAt).toISOString(), by: leaving.by, organization: leaving.organization,
      done: LEFT_STEPS.filter((what) => !leaving.unfinished.includes(what)).map((what) => ({ what, names: ended.filter((item) => item.what === what).map((item) => item.name) }))
        .filter((step) => step.what === 'signed-out' || step.names.length > 0),
      unfinished: leaving.unfinished,
      machines: machines.filter((machine) => machine.owner === principalId && machine.desiredState !== 'removed').map((machine) => ({ machineId: machine.id, label: machine.label, online: machine.state === 'online' })),
      automations: automations.flat(),
      workspaces: left.workspaces.filter((workspace) => names.has(workspace.projectId)),
      withoutLead: left.withoutLead.filter((project) => names.has(project.projectId)),
      stored: { scripts: stored.scripts, skills, secrets: stored.secrets, ...(chat ? { chat } : {}) },
    };
  }));
  return rows.filter((row) => Date.parse(row.leftAt) > Date.now() - LISTED_MS || row.unfinished.length > 0
    || [row.machines, row.automations, row.workspaces, row.withoutLead, row.stored.scripts, row.stored.skills, row.stored.secrets].some((left) => left.length > 0) || row.stored.chat === true);
}

/** Deletes what somebody who left had stored for themself, for good: their scripts, with the approvals those waited on,
 * their changes to skills, their secrets and their chat with GitSpace. Answers how many things there were. */
export async function deleteStored(env: Env, input: { principalId: string; actor: string }): Promise<number> {
  const { principalId, actor } = input;
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const person = (await vault.teamPeople()).find((candidate) => candidate.principalId === principalId);
  if (!person) throw new Error('No such person was on this team');
  if (person.status === 'active') throw new Error(`${person.displayName ?? person.email ?? principalId} is on the team: only what somebody who left had stored is deleted`);
  const own = chatObject(env, principalId);
  const [kept, skills, chat] = await Promise.all([
    acrossRelease(() => accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID).deletePersonalStored(principalId)),
    storedSkills(env, env.ACCOUNT_ID, principalId).delete(),
    acrossRelease(async () => {
      const held = await own.chatHeld(principalId);
      if (held) await own.chatClear(principalId);
      return held;
    }),
  ]);
  for (const scriptId of kept.scriptIds) await vault.resolveScriptApprovals({ scriptId, pending: [], by: actor, resolution: 'deleted' });
  const deleted = kept.deleted + skills + (chat ? 1 : 0);
  if (deleted > 0) await vault.appendAccountAudit({ actor, action: 'person.stored-delete', subject: principalId, detail: { count: String(deleted) } });
  return deleted;
}
