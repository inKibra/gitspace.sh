import { accountObject } from './account-objects.js';
import { z } from 'zod';
import { RuntimeDispatchSelectionSchema, RuntimeMachineIdSchema, type RuntimeAttachment } from '@gitspace/protocol-runtime';
import { isAttachmentReady, type WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import type { WorkspaceEnvironment } from './space-environment.js';

const selectionState = z.object({ fingerprint: z.string(), deadline: z.string(), result: z.unknown().optional() });
export type DispatchSelectionState = z.infer<typeof selectionState>;

export function createDispatchSelector(options: { storage: DurableObjectStorage; env: Env; identity: { projectId: string; workspaceId: string }; runtime(): { attachments: Pick<WorkspaceRuntime['attachments'], 'list'> }; environment: Pick<WorkspaceEnvironment, 'getLifecycleState'> }) {
  const { storage, env, identity } = options;
  storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_host_selection (id TEXT PRIMARY KEY, state TEXT NOT NULL)');
  const load = (id: string) => {
    const row = storage.sql.exec<{ state: string }>('SELECT state FROM runtime_host_selection WHERE id=?', id).toArray()[0];
    return row ? selectionState.parse(JSON.parse(row.state)) : null;
  };
  const save = (id: string, state: DispatchSelectionState) => storage.sql.exec('INSERT INTO runtime_host_selection(id,state) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state', id, JSON.stringify(state));
  /** The ready attachment the selection names, or null when none is ready. A setup run may also use an attaching one. */
  async function find(args: unknown, eligible?: readonly RuntimeAttachment[], setup = false): Promise<RuntimeAttachment | null> {
    const selection = RuntimeDispatchSelectionSchema.parse(args);
    let candidates = (eligible ?? options.runtime().attachments.list()).filter(item => isAttachmentReady(item) || (setup && item.state === 'attaching'));
    const selector = selection.on;
    if (typeof selector === 'string') {
      let machineId = candidates.find(item => item.machineId === selector)?.machineId;
      if (!machineId) {
        const fleet = await accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).listMachines();
        const named = fleet.filter(item => item.id === selector || item.label === selector);
        if (named.length > 1) throw new Error('Machine label is ambiguous; use its id');
        machineId = named[0] ? RuntimeMachineIdSchema.parse(named[0].id) : undefined;
      }
      candidates = candidates.filter(item => item.machineId === machineId);
    } else if (selector) {
      if (selector.needs) candidates = candidates.filter(item => selector.needs!.every(need => item.capabilities.includes(need)));
      if (selector.profile) {
        // A library profile: the machines whose last checks of its current version passed. Otherwise an environment
        // profile of `.gitspace/bundle.json`: the machines with succeeded `machine/prepare` and `checks` runs for it.
        const ready = (await accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).readyMachines([selector.profile]))[selector.profile];
        if (ready) candidates = candidates.filter(item => ready.includes(item.machineId));
        else {
          const lifecycle = await options.environment.getLifecycleState(identity);
          candidates = candidates.filter(item => ['machine/prepare', 'checks'].every(phase => lifecycle.runs.some(run => run.machineId === item.machineId && run.profile === selector.profile && run.phase === phase && run.status === 'succeeded')));
        }
      }
      if (selector.prefer === 'idle') {
        // Machines report their execution count whenever it changes, so the last report is current.
        const idle = (item: RuntimeAttachment) => item.executionObservation?.activeExecutions === 0 ? 1 : 0;
        candidates.sort((a, b) => idle(b) - idle(a));
      }
    }
    return candidates[0] ?? null;
  }
  async function cache(args: unknown, eligible?: readonly RuntimeAttachment[], setup = false): Promise<RuntimeAttachment> {
    const selected = await find(args, eligible, setup);
    if (!selected) throw new Error('No ready machine: start GitSpace on an attached machine and wait for its checkout to sync, or attach another machine.');
    return selected;
  }
  return { load, save, find, cache };
}

/** Machine attachment counts and round-robin cursor for breaking ties among equal-preference pool machines. */
export interface PlacementLoad {
  counts: Readonly<Record<string, number>>;
  cursor?: number;
}

/** Machines in the order a new attachment tries them: those ready for more of the project's machine profiles first
 * (`ready`: each profile's ready machines, `readyMachines`), then by `preference` (lower first), then (when `load` is
 * given) fewest active attachments first, with equal counts rotated by `load.cursor` over sorted machine ids. */
export function placementOrder<T extends { id: string }>(machines: readonly T[], preference: (machineId: string) => number, ready: Readonly<Record<string, readonly string[]>>, load?: PlacementLoad): T[] {
  const readyFor = new Map<string, number>();
  for (const machineId of Object.values(ready).flat()) readyFor.set(machineId, (readyFor.get(machineId) ?? 0) + 1);
  let rotation: Map<string, number> | null = null;
  if (load && machines.length > 1) {
    const ids = [...new Set(machines.map((machine) => machine.id))].sort();
    const n = ids.length;
    const offset = (((load.cursor ?? 0) % n) + n) % n;
    rotation = new Map(ids.map((id, index) => [id, (index - offset + n) % n]));
  }
  return [...machines].sort((left, right) =>
    (readyFor.get(right.id) ?? 0) - (readyFor.get(left.id) ?? 0)
    || preference(left.id) - preference(right.id)
    || (load ? (load.counts[left.id] ?? 0) - (load.counts[right.id] ?? 0) : 0)
    || (rotation ? (rotation.get(left.id) ?? 0) - (rotation.get(right.id) ?? 0) : 0),
  );
}
