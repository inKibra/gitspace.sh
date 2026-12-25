import { wire } from './json-wire.js'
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

/** The skills on for an agent of `projectId`, the project agent (`base`) or a workspace's: each skill on there, by its
 * project's assignment or else its scope, unless the project is an exception. `skills` lists preferred first, so of a
 * skill on in two lists (a person's own and the team's) the earlier one is kept. */
export function skillsOnIn(skills: readonly SkillView[], projectId: string, base: boolean): SkillView[] {
  const byId = new Map<string, SkillView>();
  for (const skill of skills) {
    if (byId.has(skill.id) || !skill.enabled || skill.exceptions.includes(projectId)) continue;
    const assignment = skill.assignments.find((item) => item.projectId === projectId);
    const on = assignment ? (base ? assignment.projectSpaceEnabled : assignment.workspacesEnabled) : skill.scope === 'all' || skill.scope === (base ? 'project' : 'workspaces');
    if (on) byId.set(skill.id, skill);
  }
  return [...byId.values()];
}

export const DEFAULT_GITSPACE_SKILLS: readonly Omit<SkillView, 'revision'>[] = [
  { id: 'space-goal', name: 'space-goal', description: 'Goal intent, requirements, evidence, and decisions.', source: 'gitspace', scope: 'project', enabled: true, exceptions: [], assignments: [] },
  { id: 'space-chain', name: 'space-chain', description: 'Related spaces and their position in a goal chain.', source: 'gitspace', scope: 'project', enabled: true, exceptions: [], assignments: [] },
  { id: 'space-review', name: 'space-review', description: 'Files and diffs, answering the comments people send with Reply blocks, and older review threads, read-only.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'space-artifacts', name: 'space-artifacts', description: 'Publish, inspect, and attach durable space artifacts.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'phase-journal', name: 'phase-journal', description: 'Curated phase narrative, snapshots, and state deltas.', source: 'gitspace', scope: 'project', enabled: true, exceptions: [], assignments: [] },
  { id: 'review-guide-narrator', name: 'review-guide-narrator', description: 'Write or update a Review Guide (any space_guide put or section edit): a diagram per section and a narrated walkthrough, grounded in the Journal and current diff. Read it before writing one.', source: 'gitspace', scope: 'workspaces', enabled: true, exceptions: [], assignments: [] },
  { id: 'workspace-services', name: 'workspace-services', description: 'Declare and run stable-port workspace services through OMP Hub.', source: 'gitspace', scope: 'workspaces', enabled: true, exceptions: [], assignments: [] },
  { id: 'workspace-lifecycle', name: 'workspace-lifecycle', description: 'Inspect repositories and configure approved, portable workspace lifecycle scripts; submit and run approved scripts for anything that needs a secret.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'integration-code-mode', name: 'integration-code-mode', description: 'Discover and compose granted MCP tools through bounded JavaScript.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'working-with-workspaces', name: 'working-with-workspaces', description: 'Coordinate GitSpace workspaces cleanly from external agents, CLIs, and peer workspaces: cohesive effort scoping, 1 PR per workspace, context transfer via traces, and delegating repo/PR lifecycle to the workspace.', source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
  { id: 'gitspace-ui', name: 'gitspace-ui', description: UI_SKILL_DESCRIPTION, source: 'gitspace', scope: 'all', enabled: true, exceptions: [], assignments: [] },
];
