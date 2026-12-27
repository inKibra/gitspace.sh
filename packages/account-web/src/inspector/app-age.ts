// How old what an app shows is, and what is wrong with the automations behind it. GitSpace says it, never the app.
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import type { WorkspaceDataView, WorkspaceDataWriter } from '@gitspace/protocol/workspace-data';

/** A check may start this much after it was due. */
const DUE_GRACE_MS = 2 * 60_000;

/** `at`: when the oldest of the values an automation keeps was last written; when no automation keeps any of them, when
 * and by whom one last changed. Null for an app that shows no value yet. */
export interface AppAge {
  readonly kind: 'checked' | 'changed';
  readonly at: number;
  readonly by: WorkspaceDataWriter;
  /** The automation that writes the oldest value; null once it was deleted. */
  readonly automation: AutomationView | null;
  readonly trouble:
    | { readonly kind: 'late'; readonly due: number }
    | { readonly kind: 'failed'; readonly at: number }
    | { readonly kind: 'off' }
    | { readonly kind: 'gone' }
    | null;
}

/** The age of the values `names` in `data`. `automations`: the project's; null until they are read, when nothing is said
 * to be wrong. */
export function appAge(names: ReadonlySet<string>, data: WorkspaceDataView, automations: readonly AutomationView[] | null, now: number): AppAge | null {
  const values = data.values.filter(({ name }) => names.has(name));
  const [oldest] = values.filter(({ writtenBy }) => writtenBy.kind === 'automation').sort((a, b) => a.writtenAt - b.writtenAt);
  if (!oldest || oldest.writtenBy.kind !== 'automation') {
    const [newest] = [...values].sort((a, b) => b.changedAt - a.changedAt);
    return newest ? { kind: 'changed', at: newest.changedAt, by: newest.changedBy, automation: null, trouble: null } : null;
  }
  const { automationId } = oldest.writtenBy, automation = automations?.find(({ id }) => id === automationId) ?? null;
  const age = { kind: 'checked' as const, at: oldest.writtenAt, by: oldest.writtenBy, automation };
  if (automations === null) return { ...age, trouble: null };
  if (automation === null) return { ...age, trouble: { kind: 'gone' } };
  if (!automation.enabled) return { ...age, trouble: { kind: 'off' } };
  const { lastRun, nextRunAt } = automation;
  if (lastRun?.state === 'failed') return { ...age, trouble: { kind: 'failed', at: lastRun.at.getTime() } };
  // A skipped run wrote nothing: its script had nothing to do, or the workspace was archived.
  if (lastRun?.state === 'skipped' && lastRun.at.getTime() > oldest.writtenAt + DUE_GRACE_MS) return { ...age, trouble: { kind: 'late', due: lastRun.at.getTime() } };
  const due = nextRunAt?.getTime() ?? Infinity;
  return { ...age, trouble: now > due + DUE_GRACE_MS ? { kind: 'late', due } : null };
}
