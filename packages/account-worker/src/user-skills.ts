import { DEFAULT_GITSPACE_SKILLS, skillUpdateSchema, skillViewSchema, type SkillListScope, type SkillUpdate, type SkillView } from '@gitspace/protocol/skills-contract';
import { accountObject, personalObjectName, principalObject } from './account-objects.js';
import { BudgetedDurableObject } from './storage-quarantine.js';

interface SkillOverrideRow extends Record<string, SqlStorageValue> {
  skill_id: string;
  revision: number;
  enabled: number;
  scope: SkillView['scope'];
  exceptions_json: string;
  assignments_json: string | null;
}

export class SkillRevisionConflict extends Error {
  constructor(readonly skillId: string, readonly expected: number, readonly actual: number) {
    super(`Skill ${skillId} revision changed from ${expected} to ${actual}`);
    this.name = 'SkillRevisionConflict';
  }
}

/** One skill list's changes to the GitSpace skills: the team's (the account id's object) or one person's own
 * (`personalObjectName`). A skill no change names is the team's as GitSpace ships it, and off in a person's own. */
export class UserSkillsDO extends BudgetedDurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS user_skill_overrides (
        skill_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK (revision > 0),
        enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
        scope TEXT NOT NULL CHECK (scope IN ('project','workspaces','all')),
        exceptions_json TEXT NOT NULL
      )
    `);
    try {
      ctx.storage.sql.exec(`ALTER TABLE user_skill_overrides ADD COLUMN assignments_json TEXT NOT NULL DEFAULT '[]'`);
    } catch {
      // Existing objects already migrated.
    }
  }

  /** The skills of this list, which is `scope`'s: the caller names it, as `teamSkills` and `personalSkills` do. */
  list(scope: SkillListScope): SkillView[] {
    const overrides = new Map(this.ctx.storage.sql.exec<SkillOverrideRow>('SELECT skill_id, revision, enabled, scope, exceptions_json, assignments_json FROM user_skill_overrides').toArray().map((row) => [row.skill_id, row]));
    return DEFAULT_GITSPACE_SKILLS.map((skill) => {
      const override = overrides.get(skill.id);
      return skillViewSchema.parse(override ? {
        ...skill,
        enabled: override.enabled === 1,
        scope: override.scope,
        exceptions: JSON.parse(override.exceptions_json),
        assignments: JSON.parse(override.assignments_json ?? '[]'),
        revision: override.revision,
      } : { ...skill, enabled: scope === 'team' && skill.enabled, revision: 1 });
    });
  }

  update(inputValue: SkillUpdate): SkillView {
    const input = skillUpdateSchema.parse(inputValue);
    const defaults = DEFAULT_GITSPACE_SKILLS.find((skill) => skill.id === input.id);
    if (!defaults) throw new Error(`Skill ${input.id} does not exist`);
    const current = this.ctx.storage.sql.exec<SkillOverrideRow>('SELECT skill_id, revision, enabled, scope, exceptions_json, assignments_json FROM user_skill_overrides WHERE skill_id = ?', input.id).toArray()[0];
    const actual = current?.revision ?? 1;
    if (actual !== input.expectedRevision) throw new SkillRevisionConflict(input.id, input.expectedRevision, actual);
    const revision = actual + 1;
    const assignments = [...input.assignments]
      .sort((left, right) => left.projectId.localeCompare(right.projectId))
      .filter((assignment, index, values) => index === 0 || assignment.projectId !== values[index - 1]!.projectId);
    this.ctx.storage.sql.exec(
      'INSERT INTO user_skill_overrides(skill_id, revision, enabled, scope, exceptions_json, assignments_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(skill_id) DO UPDATE SET revision = excluded.revision, enabled = excluded.enabled, scope = excluded.scope, exceptions_json = excluded.exceptions_json, assignments_json = excluded.assignments_json',
      input.id, revision, input.enabled ? 1 : 0, input.scope, JSON.stringify([...new Set(input.exceptions)].sort()), JSON.stringify(assignments),
    );
    return { ...defaults, enabled: input.enabled, scope: input.scope, exceptions: [...new Set(input.exceptions)].sort(), assignments, revision };
  }
}

/** A skill list: `list` reads it, `update` changes one skill of it at the revision it was read. */
export interface SkillList {
  list(): Promise<SkillView[]>;
  update(input: SkillUpdate): Promise<SkillView>;
}

function skillList(stub: DurableObjectStub<UserSkillsDO>, scope: SkillListScope): SkillList {
  return { list: () => stub.list(scope), update: (input) => stub.update(input) };
}

/** The team's skills, on in every workspace of the account: the account id's object. */
export function teamSkills(env: Env, accountId: string): SkillList {
  return skillList(accountObject(env.USER_SKILLS, accountId), 'team');
}

/** `principalId`'s own skills, on only while they act or hold a workspace (TEAMS-DESIGN §7). */
export function personalSkills(env: Env, accountId: string, principalId: string): SkillList {
  return skillList(principalObject(env.USER_SKILLS, personalObjectName(accountId, principalId)), 'personal');
}
