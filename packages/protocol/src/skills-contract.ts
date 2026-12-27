import { wire } from './json-wire.js'
import type { InputOf } from 'result-rpc';
import { z } from 'zod';
import { UI_SKILL_DESCRIPTION } from './gitspace-ui.js';

const skillIdSchema = z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9-]*$/u);
export const skillScopeSchema = z.enum(['project', 'workspaces', 'all']);
export type SkillScope = z.infer<typeof skillScopeSchema>;
export const skillAssignmentSchema = z.object({
  projectId: z.string().min(1).max(128),
  projectSpaceEnabled: z.boolean(),
  workspacesEnabled: z.boolean(),
}).strict();
export type SkillAssignment = z.infer<typeof skillAssignmentSchema>;
export const skillViewSchema = z.object({
  id: skillIdSchema,
  name: skillIdSchema,
  description: z.string().min(1).max(2_048),
  source: z.enum(['gitspace', 'user']),
  scope: skillScopeSchema,
  enabled: z.boolean(),
  exceptions: z.array(z.string().min(1).max(128)).max(1_000),
  assignments: z.array(skillAssignmentSchema).max(1_000).default([]),
  revision: z.number().int().positive(),
}).strict();
export type SkillView = z.infer<typeof skillViewSchema>;
export const skillUpdateSchema = z.object({
  id: skillIdSchema,
  expectedRevision: z.number().int().positive(),
  enabled: z.boolean(),
  scope: skillScopeSchema,
  exceptions: z.array(z.string().min(1).max(128)).max(1_000),
  assignments: z.array(skillAssignmentSchema).max(1_000).default([]),
}).strict();
export type SkillUpdate = z.infer<typeof skillUpdateSchema>;

export const SkillViewCodec = wire.serializable((value): value is SkillView => skillViewSchema.safeParse(value).success, { id: 'gitspace/skill-view/v1', jsonSchema: skillViewSchema });
export const SkillUpdateCodec = wire.serializable((value): value is SkillUpdate => skillUpdateSchema.safeParse(value).success, { id: 'gitspace/skill-update/v1', jsonSchema: skillUpdateSchema });

/** Whose skill list (TEAMS-DESIGN §7): the team's, whose GitSpace skills are on until turned off, or the caller's own,
 * whose are off until turned on. Not `SkillScope`, which is which agents a skill is on for. */
export const SKILL_LIST_SCOPES = ['team', 'personal'] as const;
export const skillListScopeSchema = z.enum(SKILL_LIST_SCOPES);
export type SkillListScope = z.infer<typeof skillListScopeSchema>;
export const SkillListScopeCodec = wire.enum(SKILL_LIST_SCOPES);

/** Which of a project's agents something is on for: the project's own, its workspaces', both or neither. */
const agentSwitches = { projectSpaceEnabled: wire.boolean, workspacesEnabled: wire.boolean };
export const SkillSwitchesCodec = wire.object(agentSwitches);
export type SkillSwitches = InputOf<typeof SkillSwitchesCodec>;
export const SkillPlaceCodec = wire.object({ projectId: wire.string, ...agentSwitches });

/** A skill of a list, as Settings › Skills draws it and agents find it: one GitSpace ships, or one written by the team or
 * a person (`written`: who last changed its text, and when).
 * - `enabled` false: off everywhere; in a person's own list, their agents follow the team's.
 * - `standard`: where it is on in every project `assignments` doesn't name, new ones too.
 * - `offered`: whether the MCP clients of whoever has it are given it. */
export const LibrarySkillCodec = wire.object({
  id: wire.string,
  description: wire.string,
  source: wire.enum(['gitspace', 'user']),
  enabled: wire.boolean,
  standard: SkillSwitchesCodec,
  assignments: wire.array(SkillPlaceCodec),
  offered: wire.boolean,
  revision: wire.number,
  written: wire.nullable(wire.object({ by: wire.string, at: wire.date })),
});
export type LibrarySkill = InputOf<typeof LibrarySkillCodec>;

/** The most a written skill's parts may hold, in characters. Every agent it is on for is told its description on each
 * turn; it reads the text when a task calls for it. */
export const SKILL_LIMITS = { name: 64, description: 500, text: 50_000 } as const;
const writtenParts = {
  description: z.string().trim().min(1, 'Say when an agent should use it. That is how an agent finds it.').max(SKILL_LIMITS.description, `Keep it under ${SKILL_LIMITS.description} characters. The rest belongs in the instructions.`),
  text: z.string().max(SKILL_LIMITS.text, `Keep the instructions under ${SKILL_LIMITS.text.toLocaleString('en')} characters.`).refine((text) => text.trim() !== '', 'Write the instructions.'),
};
/** What a person writes to change a skill's text. */
export const skillTextSchema = z.object(writtenParts);
export type SkillText = z.infer<typeof skillTextSchema>;
/** What a person writes for a new skill. Its name is its id, which never changes: `skill://<name>`. */
export const newSkillSchema = z.object({
  id: z.string().min(1, 'Give it a name.').max(SKILL_LIMITS.name, `Keep the name under ${SKILL_LIMITS.name} characters.`).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, 'Use small letters, digits and single hyphens.')
    .refine((id) => !DEFAULT_GITSPACE_SKILLS.some((skill) => skill.id === id), 'GitSpace has a skill by this name. Choose another.'),
  ...writtenParts,
});
export type NewSkill = z.infer<typeof newSkillSchema>;

/** The skills on for an agent of `projectId`, the project agent (`base`) or a workspace's: each skill on there, by what
 * its project sets or else its standard. `skills` lists preferred first, so of a skill on in two lists (a person's own and
 * the team's) the earlier one is kept. */
export function skillsOnIn<Skill extends LibrarySkill>(skills: readonly Skill[], projectId: string, base: boolean): Skill[] {
  const byId = new Map<string, Skill>();
  for (const skill of skills) {
    if (byId.has(skill.id) || !skill.enabled) continue;
    const place = skill.assignments.find((item) => item.projectId === projectId) ?? skill.standard;
    if (base ? place.projectSpaceEnabled : place.workspacesEnabled) byId.set(skill.id, skill);
  }
  return [...byId.values()];
}

/** Agents read these two in their skill list on every turn, so each holds the rule itself: a workspace merges its own
 * pull request, and everybody else tells it to. */
export const WORKSPACE_MERGE_DESCRIPTION = 'For a workspace\'s own agent: get its pull request merged. Read it on: merge it, ship it, is this ready, get this merged, why can\'t this merge, checks are red, approve or override, merge anyway, and when somebody merged it on GitHub.';
export const WORKING_WITH_WORKSPACES_DESCRIPTION = 'Coordinate GitSpace workspaces from outside them (external agents, CLIs, the project agent, peer workspaces): one workspace per effort and per pull request, context transfer via traces, and who merges. A pull request is merged by its own workspace: asked to merge, ship or unblock one from outside, find that workspace, archived ones included, and tell it to; read this first.';
/** When an agent reads it: people ask for this in their own words, and none of those is "Space API" or "automation". */
export const LIVE_PAGES_DESCRIPTION = 'Show people something that keeps itself up to date, and let them act from it: a dashboard, a status page, a board or kanban of the workspaces, a form, a page with buttons that run a script or message agents. Read it whenever someone wants something checked, watched or collected regularly, or wants to see, enter or do something on a page, for example "check my servers every hour and show me a page with a repair button".';

export const DEFAULT_GITSPACE_SKILLS: readonly Omit<SkillView, 'revision'>[] = [
  { id: 'space-goal', name: 'space-goal', description: 'Goal intent, requirements, evidence, and decisions.', source: 'gitspace', scope: 'project', enabled: true, exceptions: [], assignments: [] },
  { id: 'space-chain', name: 'space-chain', description: 'Related spaces and their position in a goal chain.', source: 'gitspace', scope: 'project', enabled: true, exceptions: [], assignments: [] },
  { id: 'live-pages', name: 'live-pages', description: LIVE_PAGES_DESCRIPTION, source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'space-review', name: 'space-review', description: 'Files and diffs, answering the comments people send with Reply blocks, and older review threads, read-only.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'space-artifacts', name: 'space-artifacts', description: 'Publish, inspect, and attach durable space artifacts.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'phase-journal', name: 'phase-journal', description: 'Curated phase narrative, snapshots, and state deltas.', source: 'gitspace', scope: 'project', enabled: true, exceptions: [], assignments: [] },
  { id: 'review-guide-narrator', name: 'review-guide-narrator', description: 'Write or update a Review Guide (any space_guide put or section edit): a diagram per section and a narrated walkthrough, grounded in the Journal and current diff. Read it before writing one.', source: 'gitspace', scope: 'workspaces', enabled: true, exceptions: [], assignments: [] },
  { id: 'workspace-services', name: 'workspace-services', description: 'Declare and run stable-port workspace services through OMP Hub.', source: 'gitspace', scope: 'workspaces', enabled: true, exceptions: [], assignments: [] },
  { id: 'workspace-lifecycle', name: 'workspace-lifecycle', description: 'Inspect repositories and configure approved, portable workspace lifecycle scripts; submit and run approved scripts for anything that needs a secret.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'integration-code-mode', name: 'integration-code-mode', description: 'Discover and compose granted MCP tools through bounded JavaScript.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'working-with-workspaces', name: 'working-with-workspaces', description: WORKING_WITH_WORKSPACES_DESCRIPTION, source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'workspace-merge', name: 'workspace-merge', description: WORKSPACE_MERGE_DESCRIPTION, source: 'gitspace', scope: 'workspaces', enabled: true, exceptions: [], assignments: [] },
  { id: 'gitspace-ui', name: 'gitspace-ui', description: UI_SKILL_DESCRIPTION, source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
];
