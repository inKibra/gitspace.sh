// An act on a workspace (`@gitspace/protocol/workspace-acts`), made by an app's button or an automation's script: the
// call the contract has for it, answered in-process as the person, through the device rule and the procedure policy they
// meet everywhere else, with its audit row.
import { parse, stringify } from 'devalue';
import { z } from 'zod';
import type { WorkspaceAct, WorkspaceActName } from '@gitspace/protocol/workspace-acts';
import { readRpcEnvelope } from '@gitspace/protocol/rpc-envelope';
import { answerAdmitted, deviceRefusal, type Caller } from './account-cloud-rpc.js';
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
  const workspace = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId);
  if (workspace?.kind !== 'worktree') throw new Error('No workspace of this project has this id');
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

/** Does `act` as `caller`, where `allowed` names it. Answers the new workspace's id for a start, else nothing. */
export async function performAct(env: Env, caller: Caller, projectId: string, act: WorkspaceAct, allowed: readonly WorkspaceActName[]): Promise<{ workspaceId?: string }> {
  if (!allowed.includes(act.act)) throw new Error(`"${act.act}" is not approved for this: name it in allow.gitspace.act`);
  const { path, input } = await callOf(env, caller, projectId, act);
  const envelope = readRpcEnvelope(stringify({ v: 1, path, input }), 1);
  if (envelope === null) throw new Error(`${path} could not be asked`);
  const outside = await deviceRefusal(env, env.ACCOUNT_ID, caller, envelope.items);
  if (outside !== null) throw new Error(outside);
  const response = await answerAdmitted(env, env.ACCOUNT_ID, envelope, CONTENT_TYPE, caller, null), text = await response.text();
  if (!response.headers.get('content-type')?.includes('devalue')) throw new Error(RefusedSchema.safeParse(JSON.parse(text)).data?.error.message ?? `${path} answered ${response.status}`);
  const answer = AnswerSchema.parse(parse(text));
  if (answer.status === 'error') throw new Error(answer.error.data?.message ?? answer.error._tag);
  const created = act.act === 'start' ? z.object({ workspace: z.object({ id: z.string() }) }).parse(answer.value) : null;
  return created ? { workspaceId: created.workspace.id } : {};
}
