// The approved-script library's procedures (TEAMS-DESIGN §14, approvals map §4a–§4g). The procedure policy has checked
// the caller's role for a decision's scope (`SCRIPT_SCOPE_POLICY`) and spent the passkey of an approve or revoke
// (`PROCEDURE_STEP_UP`); each handler resolves the decider in the version's project and `ProjectSecretsDO` checks their
// role and every secret again in the transaction that decides. Each decision writes its own `script.*` audit row.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import type { ApprovedScriptView, ScriptScopeKind } from '@gitspace/protocol/approved-scripts';
import type { AuditDetail, DirectAuditAction } from '@gitspace/protocol/audit';
import {
  approveScriptContract, declineScriptContract, editScriptContract, forwardScriptContract, getApprovedScriptContract, listApprovedScriptsContract,
  requestScriptChangesContract, revokeScriptContract, scriptApproversContract, type PersonView,
} from '@gitspace/protocol/rpc-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { AuditConfirmation } from './audit-batch.js';
import type { ProjectViewer } from './project-authority.js';
import type { ScriptDeciderContext } from './project-secrets.js';
import { secretUserAmong } from './secret-delivery.js';
import { appendAuditBestEffort } from './turn-starters.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function scriptCloudProcedures(env: Env, userId: string, viewer: ProjectViewer, through: { via: string | null; viaDevice: string | null }, confirmation: AuditConfirmation | null) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const library = accountObject(env.PROJECT_SECRETS, userId);
  const index = accountObject(env.USER_PROJECTS, userId);
  const vault = accountObject(env.CREDENTIALS, userId);
  const namesOf = (people: readonly PersonView[]): Record<string, string> => Object.fromEntries(people.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId]));

  /** `principalId` as a decider of a version submitted in `place`: their roles there, and whose library "For me" puts it
   * in (theirs while they hold the workspace, else a bot's they sponsor while it holds it). */
  const deciderIn = async (people: readonly PersonView[], principalId: string, place: { projectId: string; workspaceId: string | null }): Promise<ScriptDeciderContext> => {
    const user = await secretUserAmong(env, userId, people, { principalId, ...place });
    const access = user.actor.accountRole === null ? null : await index.projectAccess({ principalId, accountRole: user.actor.accountRole }, place.projectId);
    let personalFor = user.actor.holding ? principalId : null;
    for (const bot of people) {
      if (personalFor !== null) break;
      if (bot.bot?.sponsor?.principalId !== principalId || bot.status !== 'active') continue;
      if ((await index.secretReach({ principalId: bot.principalId, accountRole: bot.accountRole, ...place })).holding) personalFor = bot.principalId;
    }
    return { user, decider: { principalId, kind: user.actor.kind, accountRole: user.actor.accountRole, projectActions: access?.status === 'member' ? access.role.allowed : null, personalFor } };
  };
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
  const get = server.implement(getApprovedScriptContract).handler(async ({ input, errors }) => {
    try { return ok(await visibleScript(input.scriptId, await vault.teamPeople())); }
    catch (error) { return err(errors.OperationFailed({ operation: 'get approved script', message: message(error) })); }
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
      return ok(decided.script);
    } catch (error) { return err(errors.OperationFailed({ operation: 'approve script', message: message(error) })); }
  });
  const closed = async (input: { scriptId: string; n: number; scope: ScriptScopeKind; projectId?: string | undefined }, state: 'declined' | 'changes', note: string) => {
    const { version, by, names } = await decision(input);
    const script = await library.closeScript({ ...target(input), n: input.n, projectName: by.user.projectName, by, people: names, state, note });
    await audit(state === 'declined' ? 'script.decline' : 'script.changes', version.projectId, { script: script.name, scriptId: script.id, n: String(input.n), [state === 'declined' ? 'reason' : 'note']: note });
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
      return ok(revoked.script);
    } catch (error) { return err(errors.OperationFailed({ operation: 'revoke script', message: message(error) })); }
  });
  const edit = server.implement(editScriptContract).handler(async ({ input, errors }) => {
    try {
      const { by, sponsor, names, auditProject } = await keeper(input.scriptId);
      const edited = await library.editScript({ ...target(input), projectName: by.user.projectName, by, people: names, sponsor, body: input.body });
      await audit('script.edit', auditProject, { script: edited.script.name, scriptId: edited.script.id, n: String(edited.n) });
      return ok(edited.script);
    } catch (error) { return err(errors.OperationFailed({ operation: 'edit script', message: message(error) })); }
  });
  return { list, get, approvers, approve, decline, requestChanges, forward, revoke, edit };
}
