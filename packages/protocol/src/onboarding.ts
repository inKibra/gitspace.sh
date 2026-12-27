// What somebody new on a team is asked: the pages after joining (`settings.joining`), then their square. The team sets
// what is on it in Settings › What new people do (`team.onboarding`); until somebody does, it is `STANDARD_PLAN`.
import type { InputOf } from 'result-rpc';
import { z } from 'zod';
import { wire } from './json-wire.js';

/** The pages after joining that a team can move or switch off, between "You" and "Ready". */
export const JOIN_STEPS = ['github', 'inference', 'secrets', 'mcp'] as const;
/** What waits in the square afterwards. All are the square's own ids (`SQUARE_STEPS`). */
export const LATER_STEPS = ['chrome', 'skill', 'plugin', 'slack'] as const;
const LEVELS = ['must', 'suggested', 'off'] as const;
/** `must` can't be skipped while joining. `off`: nobody new is asked. */
export type StepLevel = (typeof LEVELS)[number];

export const planForSchema = z.union([z.object({ kind: z.literal('everybody') }), z.object({ kind: z.literal('role'), roleId: z.string() }), z.object({ kind: z.literal('project'), projectId: z.string() })]);
const PlanForCodec = wire.union([wire.object({ kind: wire.literal('everybody') }), wire.object({ kind: wire.literal('role'), roleId: wire.string }), wire.object({ kind: wire.literal('project'), projectId: wire.string })]);
/** Whom an entry of the team's own is for. */
export type PlanFor = InputOf<typeof PlanForCodec>;

const entryText = { id: z.string().min(1).max(80), kind: z.enum(['step', 'tip']), title: z.string().trim().min(1).max(40), text: z.string().trim().max(90), link: z.url({ protocol: /^https?$/u }).nullable(), for: planForSchema };
/** An entry as its author writes it. */
export const planDraftSchema = z.object(entryText);
const EntryText = { id: wire.string, kind: wire.enum(['step', 'tip']), title: wire.string, text: wire.string, link: wire.nullable(wire.string), for: PlanForCodec };
const PlanDraftCodec = wire.object(EntryText);
export type PlanDraft = InputOf<typeof PlanDraftCodec>;
/** A step or tip of the team's own. A step is done when its person ticks it: nothing else can tell. */
export const PlanEntryCodec = wire.object({ ...EntryText, by: wire.object({ principalId: wire.string, name: wire.string }) });
export type PlanEntry = InputOf<typeof PlanEntryCodec>;

const PlanStepCodec = wire.object({ id: wire.string, level: wire.enum(LEVELS) });
/** `join` and `later`: the steps in order; `join` holds the team's own too. `tipsOff`: the square's own tips that are off. */
export const PlanCodec = wire.object({ join: wire.array(PlanStepCodec), later: wire.array(PlanStepCodec), tipsOff: wire.array(wire.string), own: wire.array(PlanEntryCodec) });
export type Plan = InputOf<typeof PlanCodec>;
const planStepSchema = z.object({ id: z.string(), level: z.enum(LEVELS) });
const storedPlanSchema = z.object({ join: z.array(planStepSchema), later: z.array(planStepSchema), tipsOff: z.array(z.string()), own: z.array(z.object({ ...entryText, by: z.object({ principalId: z.string(), name: z.string() }) })) });

export const STANDARD_PLAN: Plan = {
  join: [{ id: 'github', level: 'suggested' }, { id: 'inference', level: 'must' }, { id: 'secrets', level: 'suggested' }, { id: 'mcp', level: 'suggested' }],
  later: LATER_STEPS.map((id) => ({ id, level: 'suggested' })), tipsOff: [], own: [],
};
/** A stored plan, null for a team that never changed it. A step this release has and the plan doesn't goes last. */
export function readPlan(json: string | null): Plan {
  if (json === null) return STANDARD_PLAN;
  const plan = storedPlanSchema.parse(JSON.parse(json));
  const whole = (steps: Plan['join'], standard: Plan['join']): Plan['join'] => [...steps, ...standard.filter(({ id }) => !steps.some((step) => step.id === id))];
  return { ...plan, join: whole(plan.join, STANDARD_PLAN.join), later: whole(plan.later, STANDARD_PLAN.later) };
}

/** `move`: `id` goes before `before` in its list, null for last. `save`: adds an entry, or changes the one with its id.
 * `standard`: GitSpace's own steps and tips as they were; the team's own entries stay. */
export const PlanChangeCodec = wire.union([
  wire.object({ kind: wire.literal('level'), id: wire.string, level: wire.enum(LEVELS) }), wire.object({ kind: wire.literal('move'), id: wire.string, before: wire.nullable(wire.string) }),
  wire.object({ kind: wire.literal('tip'), id: wire.string, on: wire.boolean }), wire.object({ kind: wire.literal('save'), entry: PlanDraftCodec }), wire.object({ kind: wire.literal('remove'), id: wire.string }), wire.object({ kind: wire.literal('standard') }),
]);
export type PlanChange = InputOf<typeof PlanChangeCodec>;
/** `plan` after `change`, made by `by`. A new step comes last of the pages, as a Must. */
export function changedPlan(plan: Plan, change: PlanChange, by: PlanEntry['by']): Plan {
  switch (change.kind) {
    case 'level': {
      if (change.level === 'must' && !plan.join.some(({ id }) => id === change.id)) throw new Error('Only a page after joining can be a Must');
      const set = (steps: Plan['join']): Plan['join'] => steps.map((step) => step.id === change.id ? { ...step, level: change.level } : step);
      return { ...plan, join: set(plan.join), later: set(plan.later) };
    }
    case 'move': {
      const move = (steps: Plan['join']): Plan['join'] => {
        const step = steps.find(({ id }) => id === change.id);
        if (step === undefined || change.before === change.id) return steps;
        const rest = steps.filter((other) => other !== step), at = rest.findIndex(({ id }) => id === change.before);
        return rest.toSpliced(at < 0 ? rest.length : at, 0, step);
      };
      return { ...plan, join: move(plan.join), later: move(plan.later) };
    }
    case 'tip': return { ...plan, tipsOff: [...plan.tipsOff.filter((id) => id !== change.id), ...(change.on ? [] : [change.id])] };
    case 'save': {
      const entry = planDraftSchema.parse(change.entry), before = plan.own.find(({ id }) => id === entry.id);
      if (before) return { ...plan, own: plan.own.map((other) => other === before ? { ...entry, kind: before.kind, by: before.by } : other) };
      if ([...plan.join, ...plan.later].some(({ id }) => id === entry.id)) throw new Error('A step has this id already');
      return { ...plan, own: [...plan.own, { ...entry, by }], join: entry.kind === 'step' ? [...plan.join, { id: entry.id, level: 'must' }] : plan.join };
    }
    case 'remove': return { ...plan, own: plan.own.filter(({ id }) => id !== change.id), join: plan.join.filter(({ id }) => !plan.own.some((entry) => entry.id === id && id === change.id)) };
    case 'standard': return { ...STANDARD_PLAN, join: [...STANDARD_PLAN.join, ...plan.join.filter(({ id }) => plan.own.some((entry) => entry.id === id))], own: plan.own };
  }
}
/** Whether an entry of the team's own is for somebody in `projects`. */
export function isPlanFor(whom: PlanFor, projects: readonly { id: string; roleId: string }[]): boolean {
  return whom.kind === 'everybody' || projects.some((project) => whom.kind === 'role' ? project.roleId === whom.roleId : project.id === whom.projectId);
}

/** `editable`: the projects whose entries the caller may change; null: all of the plan (Owners and Admins). */
export const OnboardingCodec = wire.object({ plan: PlanCodec, editable: wire.nullable(wire.array(wire.string)) });
export type Onboarding = InputOf<typeof OnboardingCodec>;
/** Somebody new who hasn't done all they must. `musts`: each by its id (`you`, a page's, `answer`, `start`). */
export const NewcomerCodec = wire.object({ principalId: wire.string, joinedAt: wire.string, projects: wire.array(wire.object({ id: wire.string, name: wire.string })), musts: wire.array(wire.object({ id: wire.string, done: wire.boolean })) });
export type Newcomer = InputOf<typeof NewcomerCodec>;

/** The caller's pages after joining, in order. A page they have nothing to do on isn't there. `at`: where they are.
 * `workspace`: the one they were invited with. `asked`: they asked the team to connect a provider. */
export const JoiningCodec = wire.object({
  pages: wire.array(wire.object({ id: wire.string, must: wire.boolean, done: wire.boolean, own: wire.nullable(PlanEntryCodec) })), at: wire.string,
  workspace: wire.nullable(wire.object({ projectId: wire.string, workspaceId: wire.string })), asked: wire.boolean, works: wire.boolean, starts: wire.boolean,
});
export type Joining = InputOf<typeof JoiningCodec>;
/** `ask`: asks the Owners and Admins to connect a provider for the team. Anyone may, also long after joining. */
export const JoiningChangeCodec = wire.union([
  wire.object({ kind: wire.literal('at'), page: wire.string }), wire.object({ kind: wire.literal('tick'), id: wire.string, done: wire.boolean }),
  wire.object({ kind: wire.literal('ask') }), wire.object({ kind: wire.literal('finish') }),
]);
export type JoiningChange = InputOf<typeof JoiningChangeCodec>;
