// The audit log's writer for RPC calls (TEAMS-DESIGN §4, §9; Teams step 4). Every call of a signed batch whose
// `PROCEDURE_AUDIT` spec leaves its row to the RPC layer (`writer: 'rpc'`) gets one row: the caller's principal as
// actor, the MCP or API client's device label as `via`, the project and workspace the call names, and the person it
// names (`principalId`, as whom a handle is assigned to) as subject. Rows are
// written ahead of the batch as pending and settled from its answer: a call answered `ok` confirms its row, any other
// answer deletes it, so refused and failed calls leave none. A Worker that stops between the two leaves the row
// pending, which the log reads as outcome `unknown`, never as done.
// Failure policy (Q-A6): when the pending write fails, a batch holding a team, resource or approval row is refused
// before anything runs; a batch with only other rows runs and appends the rows of its succeeded calls after it.
// `confirmedWith`: the step-up a `PROCEDURE_STEP_UP` call spent (`handleAccountCloudRpc`, or its pending confirmation's
// passkey), which is then the batch's only call.
import { PROCEDURE_AUDIT, auditEntry, isAuditAction, recordedCall, type AuditChange, type AuditDetail, type AuditGroup, type AuditSpec } from '@gitspace/protocol/audit';
import type { VerifiedDevice } from '@gitspace/protocol/device-grant';
import type { AccountRole } from '@gitspace/protocol/teams';
import { parse } from 'devalue';
import { z } from 'zod';
import { accountObject } from './account-objects.js';

/** Whether each group's change is refused when its row cannot be written first (Q-A6). */
const FAIL_CLOSED: Readonly<Record<AuditGroup, boolean>> = {
  team: true, resource: true, approval: true, handle: true, prompt: false, comment: false, phase: false, setting: false, agent: false, bot: false,
};
const specs: Readonly<Record<string, AuditSpec | null>> = PROCEDURE_AUDIT;

const namedId = z.string().min(1).optional().catch(undefined);
const NamedTargets = z.object({ projectId: namedId, workspaceId: namedId, spaceId: namedId });
const CallTargets = NamedTargets.extend({ principalId: namedId, input: NamedTargets.optional().catch(undefined) });
/** The project and workspace ids a call names, at its top level and in an inspector write's `input`, and the person it
 * names at its top level. */
export function namedTargets(input: unknown): { projects: string[]; workspaces: string[]; subject: string | null } {
  const named = CallTargets.safeParse(input).data;
  const levels = named === undefined ? [] : [named, named.input];
  return {
    projects: levels.flatMap((level) => level?.projectId ?? []),
    workspaces: levels.flatMap((level) => [level?.workspaceId, level?.spaceId].filter((id) => id !== undefined)),
    subject: named?.principalId ?? null,
  };
}

const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
/** One call's answer: `ok` with its `value`, or `error`. */
export type BatchAnswer = z.infer<typeof Answer>;
/** A single call's answer, or a batch's answers in call order. */
const Answers = z.union([
  Answer.transform((answer) => [answer]),
  z.object({ batch: z.array(z.object({ response: Answer })) }).transform((body) => body.batch.map((item) => item.response)),
]);

/** Each call's answer in call order; none when the body is no RPC answer (a transport refusal). Reads a copy, leaving
 * `response` to be sent. */
export async function batchAnswers(response: Response): Promise<readonly BatchAnswer[]> {
  try {
    return Answers.parse(parse(new TextDecoder().decode(await response.clone().arrayBuffer())));
  } catch {
    return [];
  }
}

/** Who signed the batch, as the device authority admitted it. `via`: set when a manager acts for a bot ("Theo for
 * Release bot"); the row's `via` then, with the manager's device. */
export interface AuditedCaller {
  device: Pick<VerifiedDevice, 'deviceId' | 'kind' | 'label'>;
  principalId: string;
  accountRole: AccountRole;
  via?: string | null;
}
/** The step-up that confirmed a call (`stepUpConfirmation`), and the client it came through, as a handler writes them
 * into its own audit row. */
export type AuditConfirmation = Required<Pick<AuditChange, 'confirmedWith' | 'via' | 'viaDevice'>>;
/** A batch whose rows are written ahead: `settle` reads the batch's answer and confirms or deletes each row. */
export interface BatchAudit {
  settle(response: Response): Promise<void>;
}
const UNRECORDED: BatchAudit = { settle: () => Promise.resolve() };

/** Writes the pending rows of `calls`, each recording `confirmedWith`, or answers null when a fail-closed row could not
 * be written and the batch must not run. */
export async function openBatchAudit(env: Env, userId: string, calls: readonly { path: string; input: unknown }[], caller: AuditedCaller, confirmedWith: string | null): Promise<BatchAudit | null> {
  const recorded = calls.flatMap((call, position) => {
    const spec = specs[call.path];
    if (!spec || !('writer' in spec) || spec.writer !== 'rpc' || !isAuditAction(call.path)) return [];
    const said = recordedCall(call.path, call.input);
    return said === null ? [] : [{ position, action: call.path, group: spec.group, ...said, ...namedTargets(call.input) }];
  });
  if (recorded.length === 0) return UNRECORDED;
  // A call naming only a workspace is placed in that workspace's project; a base workspace's id is its project's.
  const viewer = { principalId: caller.principalId, accountRole: caller.accountRole };
  const index = accountObject(env.USER_PROJECTS, userId);
  const unplaced = [...new Set(recorded.flatMap((call) => call.projects.length === 0 ? call.workspaces.slice(0, 1) : []))];
  const located = new Map(await Promise.all(unplaced.map(async (id) => [id, await index.locateWorkspace(id, viewer) ?? id] as const)));
  /** A row about a machine names it and the workspace, as they are called now. */
  const details = await Promise.all(recorded.map(async ({ machineId, detail, workspaces, projects }): Promise<AuditDetail> => {
    if (machineId === null) return detail;
    const workspaceId = workspaces[0], projectId = projects[0];
    const [machine, workspace] = await Promise.all([
      accountObject(env.FLEET_CATALOG, userId).getMachine(machineId).then((found) => found?.label ?? machineId, () => machineId),
      workspaceId === undefined || projectId === undefined ? null : accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`).getWorkspace(workspaceId).then((found) => found?.name ?? null, () => null),
    ]);
    return { ...detail, machine, workspace };
  }));
  const at = Date.now();
  const batch = crypto.randomUUID();
  const via = caller.via ? { via: caller.via, viaDevice: caller.device.deviceId } : caller.device.kind === 'client' ? { via: caller.device.label, viaDevice: caller.device.deviceId } : {};
  const rows = recorded.map((call, order) => {
    const workspaceId = call.workspaces[0] ?? null;
    const projectId = call.projects[0] ?? (workspaceId === null ? null : located.get(workspaceId) ?? workspaceId);
    return {
      position: call.position,
      entry: auditEntry(`rpc:${batch}:${call.position}`, at, { actor: caller.principalId, action: call.action, subject: call.subject, detail: details[order] ?? {}, ...via, projectId, workspaceId, confirmedWith }),
      failClosed: FAIL_CLOSED[call.group],
    };
  });
  const log = accountObject(env.AUDIT_LOG, userId);
  let pending = true;
  try {
    await log.append(rows.map((row) => row.entry), 'pending');
  } catch (error) {
    console.error(JSON.stringify({ event: 'audit_write_ahead_failed', actions: rows.map((row) => row.entry.action), message: error instanceof Error ? error.message : String(error) }));
    if (rows.some((row) => row.failClosed)) return null;
    pending = false;
  }
  return {
    async settle(response) {
      const answers = await batchAnswers(response);
      const done = rows.filter((row) => answers[row.position]?.status === 'ok');
      try {
        if (pending) await log.confirm({ done: done.map((row) => row.entry.uid), failed: rows.filter((row) => answers[row.position]?.status !== 'ok').map((row) => row.entry.uid) });
        else if (done.length > 0) await log.append(done.map((row) => row.entry));
      } catch (error) {
        // Unconfirmed rows stay pending and read as `unknown`.
        console.error(JSON.stringify({ event: 'audit_settle_failed', actions: rows.map((row) => row.entry.action), message: error instanceof Error ? error.message : String(error) }));
      }
    },
  };
}
