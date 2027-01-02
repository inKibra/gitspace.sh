import { PROFILE_EXECUTION_PREFIX, environmentExecutionViews, type LifecycleExecution, type LifecycleState } from '@gitspace/protocol-environment';
import { WaitingScriptSchema, type WaitingScript } from '@gitspace/protocol-workspace';
import { z } from 'zod';

/** What a run of `phase` would execute that no approval names: the phase's scripts without its interactive ones, or the
 * checks. A machine profile's checks and setup are approved per version (Settings › Machine profiles), never here. */
export function unapprovedExecutions(state: LifecycleState, phase: string): (LifecycleExecution & { kind: 'check' | 'script' })[] {
  return environmentExecutionViews(state).flatMap(execution => {
    const { kind } = execution;
    if (kind === 'ingress' || execution.approval !== null || execution.id.startsWith(PROFILE_EXECUTION_PREFIX)) return [];
    const runs = phase === 'checks' ? kind === 'check' : kind === 'script' && execution.phase === phase && execution.interactive !== true;
    return runs ? [{ ...execution, kind }] : [];
  });
}

/** The scripts each waiting setup step of the workspace's machines needs approved, by the step's run id. A row whose
 * scripts are all approved stays, empty, until its machine is there to run the step. */
export function createSetupApprovalsTable(storage: DurableObjectStorage): void {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS setup_approvals(run_id TEXT PRIMARY KEY, since TEXT NOT NULL, scripts TEXT NOT NULL)');
}

/** The scripts the setup step with this run id waits for, and since when; null when it waits for none. */
export function setupApproval(storage: DurableObjectStorage, runId: string): { since: string; scripts: WaitingScript[] } | null {
  const row = storage.sql.exec<{ since: string; scripts: string }>('SELECT since,scripts FROM setup_approvals WHERE run_id=?', runId).toArray()[0];
  const scripts = row ? z.array(WaitingScriptSchema).parse(JSON.parse(row.scripts)) : [];
  return row && scripts.length ? { since: row.since, scripts } : null;
}

/** When the run of a setup step ended, as the lifecycle ledger has it. */
export function setupEnded(storage: DurableObjectStorage, runId: string): string | null {
  const row = storage.sql.exec<{ ended: string | null }>("SELECT json_extract(data,'$.finishedAt') AS ended FROM lifecycle_runs WHERE id=?", runId).toArray()[0];
  return row?.ended ?? null;
}

/** Whether `phase` of a setup ever succeeded in this workspace, on any machine. */
export function setUpBefore(storage: DurableObjectStorage, phase: string): boolean {
  return storage.sql.exec("SELECT 1 FROM lifecycle_runs WHERE json_extract(data,'$.phase')=? AND json_extract(data,'$.status')='succeeded' LIMIT 1", phase).toArray().length > 0;
}

/** Whether a setup step here waited for scripts when it was last looked at. */
export function hasSetupApprovals(storage: DurableObjectStorage): boolean {
  return storage.sql.exec('SELECT 1 FROM setup_approvals LIMIT 1').toArray().length > 0;
}

/** A setup step a machine reports waiting for approval; `online`: the machine is there to run it; `forScripts`: a script
 * without approval refused it (`SCRIPTS_UNAPPROVED`); `tried`: its approval let it go on once already. */
export interface WaitingSetupStep { runId: string; phase: string; machineId: string; online: boolean; forScripts: boolean; tried: boolean }

/** Keeps what `steps`, all the workspace's waiting setup steps, need approved in `state`. `changed`: an open item came,
 * went or names other scripts; `ready`: the machines that are there and hold a step whose scripts got approved. */
export function recordSetupApprovals(storage: DurableObjectStorage, steps: readonly WaitingSetupStep[], state: LifecycleState): { changed: boolean; ready: string[] } {
  const before = new Map(storage.sql.exec<{ run_id: string; since: string; scripts: string }>('SELECT run_id,since,scripts FROM setup_approvals').toArray().map(row => [row.run_id, row]));
  const ready = new Set<string>();
  let changed = false;
  for (const step of steps) {
    const known = before.get(step.runId);
    before.delete(step.runId);
    const scripts: WaitingScript[] = unapprovedExecutions(state, step.phase).map(({ hash, label, fileName, phase }) => ({ hash, label: label.slice(0, 80), fileName: fileName?.slice(-160) ?? null, phase }));
    if (!known && !scripts.length) {
      // Its scripts were approved before this first looked. Anything else it waits for (a machine profile's version, a
      // run under way) lets it go on itself.
      if (step.forScripts && step.online && !step.tried) ready.add(step.machineId);
      continue;
    }
    const now = JSON.stringify(scripts);
    if (known?.scripts !== now) changed = true;
    if (!scripts.length && step.online) {
      ready.add(step.machineId);
      storage.sql.exec('DELETE FROM setup_approvals WHERE run_id=?', step.runId);
    } else {
      storage.sql.exec('INSERT OR REPLACE INTO setup_approvals(run_id,since,scripts) VALUES(?,?,?)', step.runId, known?.since ?? new Date().toISOString(), now);
    }
  }
  for (const runId of before.keys()) {
    storage.sql.exec('DELETE FROM setup_approvals WHERE run_id=?', runId);
    changed = true;
  }
  return { changed, ready: [...ready] };
}
