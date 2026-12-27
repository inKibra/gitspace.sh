// An act on a workspace (`@gitspace/protocol/workspace-acts`), made by an app's button or an automation's script: the
// call the contract has for it, answered in-process as the person, through the device rule and the procedure policy they
// meet everywhere else, with its audit row.
import { parse, stringify } from 'devalue';
import { z } from 'zod';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { WorkspaceAct, WorkspaceActName } from '@gitspace/protocol/workspace-acts';
import { readRpcEnvelope } from '@gitspace/protocol/rpc-envelope';
import { answerAdmitted, deviceRefusal, personCaller, type Caller } from './account-cloud-rpc.js';
import { accountObject } from './account-objects.js';

const CONTENT_TYPE = 'application/result-rpc+devalue; sv=1';
const AnswerSchema = z.union([
  z.object({ status: z.literal('ok'), value: z.unknown() }),
  z.object({ status: z.literal('error'), error: z.object({ _tag: z.string(), data: z.looseObject({ message: z.string().optional() }).optional() }) }),
]);
const RefusedSchema = z.object({ error: z.object({ message: z.string() }) });

/** The contract's call for `act` in `projectId`. */
async function callOf(env: Env, caller: Caller, projectId: string, act: WorkspaceAct): Promise<{ path: string; input: unknown }> {
  if (act.act === 'start') {
    const slug = act.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 50) || 'workspace';
    // The same button makes more than one of a name.
    return { path: 'workspace.create', input: { projectId, name: act.name, branch: `${slug}-${crypto.randomUUID().slice(0, 4)}`, sourceKind: 'base', sourceRef: '', prompt: act.message, ...(act.phase ? { phase: act.phase } : {}) } };
  }
  const { workspaceId } = act;
  if (workspaceId === undefined) throw new Error('Name the workspace whose agent gets the message');
  const workspace = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId);
  // An app of the project agent's own workspace, whose id is the project's, may message that agent.
  if (workspace?.kind !== 'worktree' && !(act.act === 'message' && workspaceId === projectId)) throw new Error('No workspace of this project has this id');
  switch (act.act) {
    case 'message': return { path: 'runtime.submit', input: { projectId, workspaceId, requestId: `act:${crypto.randomUUID()}`, text: act.text, whenBusy: act.when === 'queue' ? 'followUp' : 'steer' } };
    case 'move': return { path: 'runtime.session', input: { projectId, workspaceId, command: { type: 'setWorkspacePhase', phase: act.phase } } };
    case 'rename': return { path: 'workspace.rename', input: { workspaceId, name: act.name } };
    case 'putOff': {
      if (act.until !== undefined) return { path: 'needsYou.putOff', input: { workspaceId, later: { until: act.until, since: null } } };
      const { rows } = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).viewerDirectory(caller);
      return { path: 'needsYou.putOff', input: { workspaceId, later: { until: null, since: rows.find((row) => row.workspaceId === workspaceId)?.since ?? null } } };
    }
    case 'archive': return { path: 'workspace.archive', input: { projectId, spaceId: workspaceId, expectedGeneration: (await accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`).get())?.generation ?? 0 } };
  }
}

/** The caller an automation's acts run as: whoever switched it on (`who`), with their rights now. */
export function automationCaller(automation: { id: string; name: string }, who: { principalId: string; accountRole: AccountRole; bot: boolean }): Caller {
  return { ...personCaller(`automation:${automation.id}`, `the automation ${automation.name}`, who), bot: who.bot };
}

/** What the call `path` answers `caller`; its refusal is thrown. */
async function ask(env: Env, caller: Caller, path: string, input: unknown): Promise<unknown> {
  const envelope = readRpcEnvelope(stringify({ v: 1, path, input }), 1);
  if (envelope === null) throw new Error(`${path} could not be asked`);
  const outside = await deviceRefusal(env, env.ACCOUNT_ID, caller, envelope.items);
  if (outside !== null) throw new Error(outside);
  const response = await answerAdmitted(env, env.ACCOUNT_ID, envelope, CONTENT_TYPE, caller, null), text = await response.text();
  if (!response.headers.get('content-type')?.includes('devalue')) throw new Error(RefusedSchema.safeParse(JSON.parse(text)).data?.error.message ?? `${path} answered ${response.status}`);
  const answer = AnswerSchema.parse(parse(text));
  if (answer.status === 'error') throw new Error(answer.error.data?.message ?? answer.error._tag);
  return answer.value;
}

/** Does `asked` as `caller`, where `allowed` names it. `own`: the workspace an app belongs to, whose agent it may always
 * message, and which a message that names none goes to. As in the chat, a message to a workspace nobody holds makes it
 * the caller's. Answers the new workspace's id for a start, else nothing. */
export async function performAct(env: Env, caller: Caller, projectId: string, asked: WorkspaceAct, allowed: readonly WorkspaceActName[], own: string | null = null): Promise<{ workspaceId?: string }> {
  const act = asked.act === 'message' ? { ...asked, workspaceId: asked.workspaceId ?? own ?? undefined } : asked;
  if (!allowed.includes(act.act) && !(act.act === 'message' && own !== null && act.workspaceId === own)) throw new Error(`"${act.act}" is not approved for this: name it in allow.gitspace.act`);
  const { path, input } = await callOf(env, caller, projectId, act);
  const value = await ask(env, caller, path, input).catch(async (refused: unknown) => {
    if (act.act !== 'message' && act.act !== 'move' || act.workspaceId === undefined) throw refused;
    const handle = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).drivingHandle(act.workspaceId, caller);
    if (handle?.holders.length !== 0) throw refused;
    await ask(env, caller, 'workspace.handle.claim', { workspaceId: act.workspaceId });
    return ask(env, caller, path, input);
  });
  return act.act === 'start' ? { workspaceId: z.object({ workspace: z.object({ id: z.string() }) }).parse(value).workspace.id } : {};
}
