/**
 * Conditions on the board: what `waitFor` waits for and what an automation's `board` trigger starts on, over the board's
 * rows and in its words (`WORKSPACE_STATES`). Everything here is a pure function of rows; `BoardWatches`
 * (account-worker) runs them as rows change.
 */
import { z } from 'zod';
import { PHASE_LABEL, WorkspacePhaseSchema } from '@gitspace/protocol-workspace';
import { WORKSPACE_STATES, WORKSPACE_STATE_TEXT } from '@gitspace/protocol-runtime/workspace-board';

/** One open workspace as a condition or script reads it. `needsYou` is a person's, absent where nobody reads (an
 * automation). `waitingOn.more` counts its other open items. `since`: when its state or what it waits on last changed. */
export const BoardRowSchema = z.object({
  projectId: z.string(), project: z.string(), workspaceId: z.string(), name: z.string(),
  phase: WorkspacePhaseSchema.nullable(), state: z.enum(WORKSPACE_STATES), stateText: z.string(),
  needsYou: z.boolean().optional(),
  waitingOn: z.object({ kind: z.string(), title: z.string(), more: z.number().int().positive().optional() }).nullable(),
  since: z.string().nullable(),
});
export type BoardRow = z.infer<typeof BoardRowSchema>;

const states = z.array(z.enum(WORKSPACE_STATES)).min(1).max(WORKSPACE_STATES.length).describe(`The states: ${WORKSPACE_STATES.map((state) => `${state} (${WORKSPACE_STATE_TEXT[state]})`).join(', ')}.`);
const phases = z.array(WorkspacePhaseSchema).min(1).max(WorkspacePhaseSchema.options.length).describe('The phases; code is shown as Work.');
/** What one workspace's row can meet by itself. */
export const BoardConditionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('state').describe('A workspace reaches one of these states.'), states }).strict(),
  z.object({ kind: z.literal('phase').describe('A workspace moves to one of these phases.'), phases }).strict(),
]).describe('What a workspace comes to: a state or a phase of the board.');
export type BoardCondition = z.infer<typeof BoardConditionSchema>;

/** Workspaces a wait or trigger may name. */
export const BOARD_WATCH_WORKSPACES_MAX = 50;
export const WAIT_SCRIPT_MAX = 4_000;
export const WAIT_MESSAGE_MAX = 300;
/** A wait's longest time: a day. A longer interest is standing, which is an automation's (its `board` trigger). */
export const WAIT_MAX_SECONDS = 24 * 60 * 60;
export const WAIT_DEFAULT_SECONDS = 600;
/** How long one call holds before it answers `still waiting`: under the 30 seconds MCP clients commonly give a request. */
export const WAIT_CALL_SECONDS = 25;
/** Waits one person may have open. Each is looked at on every change of the board. */
export const OPEN_WAITS_MAX = 20;

export const WaitUntilSchema = z.discriminatedUnion('kind', [
  ...BoardConditionSchema.options,
  z.object({ kind: z.literal('change').describe('Any change of a workspace\'s state, phase, what it waits on or whether it needs you, or one joining or leaving the board.') }).strict(),
  z.object({ kind: z.literal('needsYou').describe('A workspace needs you.') }).strict(),
  z.object({
    kind: z.literal('script').describe('Your own condition.'),
    script: z.string().min(1).max(WAIT_SCRIPT_MAX).describe('A JavaScript function (before, now) => false | true | { happened: true, message }. Each argument is an array of rows { projectId, project, workspaceId, name, phase, state, stateText, needsYou, waitingOn: { kind, title, more } | null, since }: the board when you asked, and now. It runs once when you ask and on every change, with no network, model, secret or other capability, for at most 2 seconds.'),
  }).strict(),
]);
export type WaitUntil = z.infer<typeof WaitUntilSchema>;

export function boardConditionMet(condition: BoardCondition, row: BoardRow): boolean {
  return condition.kind === 'state' ? condition.states.includes(row.state) : row.phase !== null && condition.phases.includes(row.phase);
}

/** "is waiting for an answer or failed", "is in Review". */
export function describeBoardCondition(condition: BoardCondition): string {
  const words = condition.kind === 'state' ? condition.states.map((state) => WORKSPACE_STATE_TEXT[state]) : condition.phases.map((phase) => PHASE_LABEL[phase]);
  return `${condition.kind === 'state' ? 'is' : 'is in'} ${words.join(' or ')}`;
}

/** One workspace against an earlier read of the board. `before` null: it was not on the board; `now` null: it left it.
 * `between`: the states it passed through since, oldest first, in words. */
export const BoardChangeSchema = z.object({ before: BoardRowSchema.nullable(), now: BoardRowSchema.nullable(), between: z.array(z.string()) });
export type BoardChange = z.infer<typeof BoardChangeSchema>;
/** States a change names between `before` and `now`; the oldest are dropped past it. */
const BETWEEN_MAX = 12;

export function changedRow(change: BoardChange): BoardRow | null {
  return change.now ?? change.before;
}
/** What a person sees change of a row: `since` alone moving is not a change. */
const seen = (row: BoardRow | null) => row === null ? null : JSON.stringify([row.state, row.phase, row.needsYou ?? null, row.waitingOn]);
export function visibleChange(change: BoardChange): boolean {
  return seen(change.before) !== seen(change.now) || change.between.length > 0;
}

/** What changed from `before` to `now`, carrying on from `earlier` (the changes from `before` as last computed), so a
 * state that came and went stays in `between`. */
export function boardChanges(before: readonly BoardRow[], earlier: readonly BoardChange[], now: readonly BoardRow[]): BoardChange[] {
  const idOf = (change: BoardChange) => changedRow(change)?.workspaceId ?? '';
  const first = new Map(before.map((row) => [row.workspaceId, row]));
  const last = new Map(earlier.map((change) => [idOf(change), change]));
  const current = new Map(now.map((row) => [row.workspaceId, row]));
  return [...new Set([...first.keys(), ...last.keys(), ...current.keys()])].flatMap((id) => {
    const was = first.get(id) ?? null;
    const is = current.get(id) ?? null;
    const previous = last.get(id);
    const came = previous?.now ?? null;
    // The state it was last in, unless that is still its state or the one it started in without leaving it.
    const passed = came !== null && came.state !== is?.state && (came.state !== was?.state || previous?.between.length) ? [came.stateText] : [];
    const between = [...previous?.between ?? [], ...passed].slice(-BETWEEN_MAX);
    const same = was !== null && is !== null && seen(was) === seen(is) && was.since === is.since;
    return same && between.length === 0 ? [] : [{ before: was, now: is, between }];
  });
}

/** The board `changes` lead to from `before`. */
export function boardAfter(before: readonly BoardRow[], changes: readonly BoardChange[]): BoardRow[] {
  const changed = new Set(changes.map((change) => changedRow(change)?.workspaceId));
  return [...before.filter((row) => !changed.has(row.workspaceId)), ...changes.flatMap((change) => change.now ?? [])];
}

/** The workspaces that meet `until` on the board `now`, `changes` away from the one it was asked on; null while it does
 * not hold. With `all`, every workspace the wait watches must meet it: those it named (`named`), else every one on the
 * board. */
export function waitMet(until: Exclude<WaitUntil, { kind: 'script' }>, now: readonly BoardRow[], changes: readonly BoardChange[], all: boolean, named: readonly string[] | null): string[] | null {
  if (until.kind === 'change') {
    const changed = changes.filter(visibleChange).flatMap((change) => changedRow(change)?.workspaceId ?? []);
    return changed.length > 0 ? changed : null;
  }
  const met = now.filter((row) => until.kind === 'needsYou' ? row.needsYou === true : boardConditionMet(until, row)).map((row) => row.workspaceId);
  if (met.length === 0 || (all && met.length < (named?.length ?? now.length))) return null;
  return met;
}
