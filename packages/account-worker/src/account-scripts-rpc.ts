// The approved-script library's procedures (TEAMS-DESIGN §14, approvals map §4a–§4g). The procedure policy has checked
// the caller's role for a decision's scope (`SCRIPT_SCOPE_POLICY`) and spent the passkey of an approve or revoke
// (`PROCEDURE_STEP_UP`); each handler resolves the decider in the version's project and `ProjectSecretsDO` checks their
// role and every secret again in the transaction that decides. Each decision writes its own `script.*` audit row.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { SCRIPT_USAGE_MAX, type ApprovedScriptView, type ScriptScopeKind, type ScriptVersionView } from '@gitspace/protocol/approved-scripts';
import type { AuditDetail, DirectAuditAction } from '@gitspace/protocol/audit';
import {
  approveScriptContract, declineScriptContract, editScriptContract, forwardScriptContract, getApprovedScriptContract, listApprovedScriptsContract,
  requestScriptChangesContract, revokeScriptContract, scriptApproversContract, scriptReviewContract, type PersonView,
} from '@gitspace/protocol/rpc-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { PROJECT_HOME_SCRIPT, type ProjectHomeResult } from '@gitspace/protocol/project-home';
import { accountObject } from './account-objects.js';
import type { AuditConfirmation } from './audit-batch.js';
import type { ProjectViewer } from './project-authority.js';
import { projectHomeDecided } from './project-home.js';
import type { ScriptDeciderContext } from './project-secrets.js';
import { secretUserAmong } from './secret-delivery.js';
import { appendAuditBestEffort } from './turn-starters.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** `principalId` as a decider of a version submitted in `place`: their roles there, whose library "For me" puts it
 * in (theirs while they hold the workspace, else a bot's they sponsor while it holds it), and each bot's sponsor. Read
 * now, so a new holder decides a For-me request and one who let go no longer does. */
export async function scriptDeciderIn(env: Env, userId: string, people: readonly PersonView[], principalId: string, place: { projectId: string; workspaceId: string | null }): Promise<ScriptDeciderContext> {
  const index = accountObject(env.USER_PROJECTS, userId);
  const user = await secretUserAmong(env, userId, people, { principalId, ...place });
  const access = user.actor.accountRole === null ? null : await index.projectAccess({ principalId, accountRole: user.actor.accountRole }, place.projectId);
  let personalFor = user.actor.holding ? principalId : null;
  for (const bot of people) {
    if (personalFor !== null) break;
    if (bot.bot?.sponsor?.principalId !== principalId || bot.status !== 'active') continue;
    if ((await index.secretReach({ principalId: bot.principalId, accountRole: bot.accountRole, ...place })).holding) personalFor = bot.principalId;
  }
  const sponsors = Object.fromEntries(people.flatMap((bot): [string, string][] => bot.bot?.sponsor ? [[bot.principalId, bot.bot.sponsor.principalId]] : []));
  return { user, sponsors, decider: { principalId, kind: user.actor.kind, accountRole: user.actor.accountRole, projectActions: access?.status === 'member' ? access.role.allowed : null, personalFor } };
}

/** What a conversation hears of its submitted version once that version is no longer pending. */
const DECIDED: Readonly<Record<Exclude<ScriptVersionView['state'], 'pending'>, string>> = {
  approved: 'was approved', declined: 'was declined', changes: 'was sent back with changes asked', revoked: 'was revoked',
};

/** Tells the workspace whose conversation submitted `version` of `script` that the version stopped waiting
 * (`outcome`): its question there closes and the conversation hears `text` as its next input
 * (`WorkspaceRuntime.scriptDecided`). A version no conversation submitted has no one to tell. A workspace that is gone
 * or refuses is logged: the decision stands, and the conversation reads it with its next request. */
export async function tellScriptSubmitter(env: Env, userId: string, script: Pick<ApprovedScriptView, 'id'>, version: Pick<ScriptVersionView, 'n' | 'projectId' | 'workspaceId' | 'conversationId'>, outcome: string, text: string): Promise<void> {
  if (version.conversationId === null) return;
  // The project agent's conversations are its base workspace's, whose id is the project's.
  const workspaceId = version.workspaceId ?? version.projectId;
  try {
    await accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`).runtimeScriptDecided({ projectId: version.projectId, workspaceId }, { scriptId: script.id, n: version.n, outcome, text });
  } catch (error) {
    console.error(JSON.stringify({ event: 'script_decision_untold', scriptId: script.id, n: version.n, workspaceId, message: message(error) }));
  }
}

/** Brings `script`'s Needs-you rows in line with its versions, as `by`: each pending version's row is raised (again,
 * with whom it was forwarded to), and the rows of every other version resolve with `resolution`. A version whose row
 * resolved is no longer pending: the conversation that submitted it is told (`tellScriptSubmitter`). */
export async function syncScriptAttention(env: Env, userId: string, script: ApprovedScriptView, by: string, resolution: string): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, userId);
  const pending = script.versions.filter((version) => version.state === 'pending');
  const closed = await vault.resolveScriptApprovals({ scriptId: script.id, pending: pending.map((version) => version.n), by, resolution });
  for (const version of script.versions) {
    if (version.state !== 'pending' && closed.includes(version.n)) await tellScriptSubmitter(env, userId, script, version, version.state, `${script.name} v${version.n} ${DECIDED[version.state]}.`);
  }
  for (const version of pending) {
    await vault.raiseScriptApproval({
      projectId: version.projectId,
      script: { scriptId: script.id, n: version.n, name: script.name, description: script.description, scope: version.requestedScope, workspaceId: version.workspaceId, by: version.submittedBy },
      forwardedTo: [...new Set(version.forwardedTo.map((forward) => forward.to))],
    });
  }
}

export function scriptCloudProcedures(env: Env, userId: string, viewer: ProjectViewer, through: { via: string | null; viaDevice: string | null }, confirmation: AuditConfirmation | null) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const library = accountObject(env.PROJECT_SECRETS, userId);
  const index = accountObject(env.USER_PROJECTS, userId);
  const vault = accountObject(env.CREDENTIALS, userId);
  const namesOf = (people: readonly PersonView[]): Record<string, string> => Object.fromEntries(people.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));

  const deciderIn = (people: readonly PersonView[], principalId: string, place: { projectId: string; workspaceId: string | null }) => scriptDeciderIn(env, userId, people, principalId, place);
  /** The scripts the caller sees: the team's, their projects' (every project's for Owners and Admins), their own and
   * their bots' (every bot's for Owners and Admins). */
  const visibility = async (people: readonly PersonView[]) => {
    const everywhere = whyAccount(viewer.accountRole, 'account.instructions') === null;
    const projects = everywhere ? null : (await index.visibleProjects(viewer)).map((project) => project.id);
    const bots = people.filter((person) => person.bot !== null && (everywhere || person.bot.sponsor?.principalId === viewer.principalId)).map((person) => person.principalId);
    return { projects, principals: [viewer.principalId, ...bots] };
  };
  const visibleScript = async (scriptId: string, people: readonly PersonView[]): Promise<ApprovedScriptView> => {
    const script = (await library.scriptList(await visibility(people))).find((entry) => entry.id === scriptId);
    if (script === undefined) throw new Error('No approved script you can see has that id');
    return script;
  };
  /** The version a decision names, the decider and the account's names, read once per call. */
  const decision = async (input: { scriptId: string; n: number }) => {
    const people = await vault.teamPeople();
    const script = await library.script(input.scriptId);
    const version = script?.versions.find((entry) => entry.n === input.n);
    if (script === null || version === undefined) throw new Error('No approved script version has that id and number');
    const by = await deciderIn(people, viewer.principalId, version);
    return { people, script, version, by, names: namesOf(people) };
  };
  /** The scope fields a decision passes on: a project scope's project id when named. */
  const target = (input: { scriptId: string; scope: ScriptScopeKind; projectId?: string | undefined }) =>
    ({ scriptId: input.scriptId, scope: input.scope, ...(input.projectId === undefined ? {} : { projectId: input.projectId }) });
  const audit = (action: Extract<DirectAuditAction, `script.${string}`>, projectId: string | null, detail: AuditDetail) =>
    appendAuditBestEffort(env, { actor: viewer.principalId, action, subject: null, projectId, detail, ...(confirmation ?? through) });
  /** Everyone active who could approve: people only, bots never. */
  const candidates = (people: readonly PersonView[], place: { projectId: string; workspaceId: string | null }) =>
    Promise.all(people.filter((person) => person.kind === 'person' && person.status === 'active').map((person) => deciderIn(people, person.principalId, place)));

  const list = server.implement(listApprovedScriptsContract).handler(async ({ errors }) => {
    try { return ok(await library.scriptList(await visibility(await vault.teamPeople()))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list approved scripts', message: message(error) })); }
  });
  /** A script the caller sees, with its last `SCRIPT_USAGE_MAX` runs in projects they see: who ran each and where, by
   * name, and for one that filled a project home what it made. A project's own space is named by the project. */
  const get = server.implement(getApprovedScriptContract).handler(async ({ input, errors }) => {
    try {
      const people = await vault.teamPeople();
      const visible = await visibility(people);
      const script = await visibleScript(input.scriptId, people);
      const runs = await library.scriptRuns(script.id, SCRIPT_USAGE_MAX, visible.projects);
      const homes: Record<string, ProjectHomeResult | null> = script.name === PROJECT_HOME_SCRIPT ? await library.projectHomeResults(runs.map((run) => run.runId)) : {};
      const machines = Object.keys(homes).length === 0 ? [] : await accountObject(env.FLEET_CATALOG, userId).listMachines();
      const names = namesOf(people);
      const places = new Map<string, Promise<string | null>>();
      const placeName = (projectId: string, workspaceId: string): Promise<string | null> => {
        const key = `${projectId}:${workspaceId}`;
        const known = places.get(key);
        if (known !== undefined) return known;
        const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
        const found = workspaceId === projectId ? authority.getProject().then((project) => project?.name ?? null) : authority.getWorkspace(workspaceId).then((workspace) => workspace?.name ?? null);
        places.set(key, found);
        return found;
      };
      return ok({
        ...script,
        runs: await Promise.all(runs.map(async (run) => ({
          runId: run.runId, n: run.n, by: { principalId: run.principalId, name: names[run.principalId] ?? run.principalId }, projectId: run.projectId,
          workspace: { id: run.workspaceId, name: await placeName(run.projectId, run.workspaceId) ?? run.workspaceId },
          state: run.state, exitCode: run.exitCode, startedAt: run.startedAt, endedAt: run.endedAt,
          ...(run.runId in homes ? { home: { machine: machines.find((machine) => machine.id === run.machineId)?.label ?? run.machineId ?? 'a machine', result: homes[run.runId] ?? null } } : {}),
        }))),
      });
    } catch (error) { return err(errors.OperationFailed({ operation: 'get approved script', message: message(error) })); }
  });
  /** The card's view of a version the caller may see: their refusals for each scope and secret (`scriptReview`), the
   * names it shows, and the newest earlier approved version to diff against. */
  const review = server.implement(scriptReviewContract).handler(async ({ input, errors }) => {
    try {
      const people = await vault.teamPeople();
      const script = await visibleScript(input.scriptId, people);
      const version = script.versions.find((entry) => entry.n === input.n);
      if (version === undefined) throw new Error(`${script.name} has no version ${input.n}`);
      const names = namesOf(people);
      const by = await deciderIn(people, viewer.principalId, version);
      const { scopes, secrets } = await library.scriptReview({ scriptId: input.scriptId, n: input.n, by, people: names });
      const workspace = version.workspaceId === null ? null : await accountObject(env.PROJECT_AUTHORITY, `${userId}:${version.projectId}`).getWorkspace(version.workspaceId);
      const previous = script.versions.find((entry) => entry.state === 'approved' && entry.n < input.n);
      const personalFor = by.decider.personalFor;
      return ok({
        script, n: input.n, viewer: names[viewer.principalId] ?? viewer.principalId, projectName: by.user.projectName,
        workspaceName: version.workspaceId === null ? null : workspace?.name ?? version.workspaceId,
        submittedBy: names[version.submittedBy] ?? version.submittedBy,
        personalFor: personalFor === null ? null : { principalId: personalFor, name: names[personalFor] ?? personalFor },
        scopes, secrets,
        previous: previous === undefined ? null : { n: previous.n, body: previous.body },
        canForward: by.user.actor.holding || scopes.some((scope) => scope.secretBlock),
      });
    } catch (error) { return err(errors.OperationFailed({ operation: 'review approved script', message: message(error) })); }
  });
  const approvers = server.implement(scriptApproversContract).handler(async ({ input, errors }) => {
    try {
      const { people, version, by, names } = await decision(input);
      const found = await library.scriptApprovers({ scriptId: input.scriptId, n: input.n, scope: input.scope, projectName: by.user.projectName, candidates: await candidates(people, version), people: names });
      return ok(found.map((principalId) => ({ principalId, name: names[principalId] ?? principalId })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'list script approvers', message: message(error) })); }
  });
  const approve = server.implement(approveScriptContract).handler(async ({ input, errors }) => {
    try {
      const { version, by, names } = await decision(input);
      const decided = await library.approveScript({
        ...target(input), n: input.n, projectName: by.user.projectName, by, people: names, versionHash: input.versionHash, revokeOld: input.revokeOld,
        confirmedWith: confirmation?.confirmedWith ?? null,
      });
      await audit('script.approve', version.projectId, {
        script: decided.script.name, scriptId: decided.script.id, n: String(decided.n), scope: input.scope, revokedOld: decided.revokedOld.map(String),
        ...(input.scope === 'personal' ? { for: decided.script.scopeId } : {}),
      });
      await syncScriptAttention(env, userId, decided.script, viewer.principalId, 'approved');
      if (decided.script.id !== input.scriptId) {
        const original = await library.script(input.scriptId);
        if (original !== null) await syncScriptAttention(env, userId, original, viewer.principalId, 'approved');
      }
      await projectHomeDecided(env, userId, decided.script);
      return ok(decided.script);
    } catch (error) { return err(errors.OperationFailed({ operation: 'approve script', message: message(error) })); }
  });
  const closed = async (input: { scriptId: string; n: number; scope: ScriptScopeKind; projectId?: string | undefined }, state: 'declined' | 'changes', note: string) => {
    const { version, by, names } = await decision(input);
    const script = await library.closeScript({ ...target(input), n: input.n, projectName: by.user.projectName, by, people: names, state, note });
    await audit(state === 'declined' ? 'script.decline' : 'script.changes', version.projectId, { script: script.name, scriptId: script.id, n: String(input.n), [state === 'declined' ? 'reason' : 'note']: note });
    await syncScriptAttention(env, userId, script, viewer.principalId, state === 'declined' ? 'declined' : 'changes asked');
    return script;
  };
  const decline = server.implement(declineScriptContract).handler(async ({ input, errors }) => {
    try { return ok(await closed(input, 'declined', input.reason)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'decline script', message: message(error) })); }
  });
  const requestChanges = server.implement(requestScriptChangesContract).handler(async ({ input, errors }) => {
    try { return ok(await closed(input, 'changes', input.note)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'ask for script changes', message: message(error) })); }
  });
  const forward = server.implement(forwardScriptContract).handler(async ({ input, errors }) => {
    try {
      const { people, version, by, names } = await decision(input);
      const script = await library.forwardScript({
        ...target(input), n: input.n, projectName: by.user.projectName, by, people: names, holds: by.user.actor.holding, to: input.to, candidates: await candidates(people, version),
      });
      await audit('script.forward', version.projectId, { script: script.name, scriptId: script.id, n: String(input.n), scope: input.scope, to: input.to, ...(input.scope === 'personal' ? { for: input.to[0] ?? '' } : {}) });
      await syncScriptAttention(env, userId, script, viewer.principalId, 'forwarded');
      return ok(script);
    } catch (error) { return err(errors.OperationFailed({ operation: 'forward script', message: message(error) })); }
  });
  /** A revoke's or edit's decider, resolved in the script's project (its newest version's for a team or personal one),
   * and a bot owner's sponsor. */
  const keeper = async (scriptId: string) => {
    const people = await vault.teamPeople();
    const script = await library.script(scriptId);
    const newest = script?.versions[0];
    if (script === null || newest === undefined) throw new Error('No approved script has that id');
    const projectId = script.scope === 'project' ? script.scopeId : newest.projectId;
    const by = await deciderIn(people, viewer.principalId, { projectId, workspaceId: null });
    const sponsor = script.scope === 'personal' ? people.find((person) => person.principalId === script.scopeId)?.bot?.sponsor?.principalId ?? null : null;
    return { script, by, sponsor, names: namesOf(people), auditProject: script.scope === 'project' ? script.scopeId : null };
  };
  const revoke = server.implement(revokeScriptContract).handler(async ({ input, errors }) => {
    try {
      const { by, sponsor, names, auditProject } = await keeper(input.scriptId);
      const revoked = await library.revokeScript({
        ...target(input), projectName: by.user.projectName, by, people: names, sponsor, reason: input.reason ?? null, ...(input.n === undefined ? {} : { n: input.n }),
      });
      await audit('script.revoke', auditProject, {
        script: revoked.script.name, scriptId: revoked.script.id, revoked: revoked.revoked.map(String),
        ...(input.n === undefined ? {} : { n: String(input.n) }), ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      await syncScriptAttention(env, userId, revoked.script, viewer.principalId, 'revoked');
      await projectHomeDecided(env, userId, revoked.script);
      return ok(revoked.script);
    } catch (error) { return err(errors.OperationFailed({ operation: 'revoke script', message: message(error) })); }
  });
  const edit = server.implement(editScriptContract).handler(async ({ input, errors }) => {
    try {
      const { by, sponsor, names, auditProject } = await keeper(input.scriptId);
      const edited = await library.editScript({ ...target(input), projectName: by.user.projectName, by, people: names, sponsor, body: input.body });
      await audit('script.edit', auditProject, { script: edited.script.name, scriptId: edited.script.id, n: String(edited.n) });
      await syncScriptAttention(env, userId, edited.script, viewer.principalId, 'replaced by an edit');
      return ok(edited.script);
    } catch (error) { return err(errors.OperationFailed({ operation: 'edit script', message: message(error) })); }
  });
  return { list, get, approvers, review, approve, decline, requestChanges, forward, revoke, edit };
}
