// What a person's call asks a machine to do where it may have no checkout: launch a release, copy a project's repository
// in, read a project's origin. The cloud forwards those calls (`handleAccountCloudRpc`), so it records the request before
// the machine hears of it (`FleetCatalogDO.beginMachineTask`) and ends it with the answer that says the work is over.
import { launchSourceSchema } from '@gitspace/protocol/deployment';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import { batchAnswers, type BatchAnswer } from './audit-batch.js';
import type { MachineTask } from './fleet-catalog.js';
import { acrossRelease } from './release-worker.js';

const LaunchInput = z.object({ source: launchSourceSchema });
const ProjectInput = z.object({ projectId: z.string().min(1) });
const CopyRead = ProjectInput.extend({ operationId: z.string().min(1) });
const LaunchAnswer = z.object({ launchId: z.string() });
const CopyAnswer = z.object({ operationId: z.string(), state: z.string() });

/** The work one forwarded call asks for; null for a call that asks for none. `release`: the only release a launch may be
 * for, known when it builds a commit. */
function askedBy(path: string, input: unknown): { task: MachineTask; release: string | null } | null {
  const ref = crypto.randomUUID();
  if (path === 'deployment.launch') {
    const source = LaunchInput.safeParse(input).data?.source;
    return { task: { kind: 'launch', projectId: null, ref }, release: source?.kind === 'canonical' ? source.commit : null };
  }
  const kind = path === 'project.seed' ? 'copy' : path === 'project.remote.branches' ? 'origin' : null;
  const projectId = ProjectInput.safeParse(input).data?.projectId;
  return kind === null || projectId === undefined ? null : { task: { kind, projectId, ref }, release: null };
}

/** Settles one call by its answer: the request takes the id later reports and reads name it by, or ends. */
async function settleCall(env: Env, machineId: string, { path, input, task }: { path: string; input: unknown; task: MachineTask | null }, answer: BatchAnswer | undefined): Promise<void> {
  const fleet = accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID);
  const value = answer?.status === 'ok' ? answer.value : undefined;
  if (path === 'project.seedOperation') {
    const read = CopyRead.safeParse(input).data, copy = CopyAnswer.safeParse(value).data;
    if (read !== undefined && copy !== undefined && copy.state !== 'running') await fleet.endMachineTask(machineId, { kind: 'copy', projectId: read.projectId, ref: read.operationId });
    return;
  }
  if (task === null) return;
  const ref = task.kind === 'launch' ? LaunchAnswer.safeParse(value).data?.launchId : task.kind === 'copy' ? CopyAnswer.safeParse(value).data?.operationId : undefined;
  if (ref === undefined) await fleet.endMachineTask(machineId, task);
  else await fleet.nameMachineTask(machineId, task, ref);
}

/** Records what `calls` ask of the machine, before they are sent. `settle` reads the machine's answer: a refused request
 * and an origin read end, and so does a copy whose read (`project.seedOperation`) finds it over. A request whose end is
 * missed ends at its own time. */
export async function openMachineTasks(env: Env, machineId: string, calls: readonly { path: string; input: unknown }[]): Promise<{ settle(response: Response): Promise<void> }> {
  const asked = await Promise.all(calls.map(async ({ path, input }) => {
    const work = askedBy(path, input);
    if (work !== null) await acrossRelease(() => accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).beginMachineTask(machineId, work.task, work.release));
    return { path, input, task: work?.task ?? null };
  }));
  return {
    async settle(response) {
      const answers = await batchAnswers(response);
      for (const settled of await Promise.allSettled(asked.map((call, position) => settleCall(env, machineId, call, answers[position])))) {
        if (settled.status === 'rejected') console.error(JSON.stringify({ event: 'machine_task_settle_failed', machineId, message: settled.reason instanceof Error ? settled.reason.message : String(settled.reason) }));
      }
    },
  };
}
