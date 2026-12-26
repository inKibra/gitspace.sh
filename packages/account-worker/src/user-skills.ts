import {
  DEFAULT_GITSPACE_SKILLS, skillAssignmentSchema, skillScopeSchema, skillUpdateSchema, skillViewSchema,
  type LibrarySkill, type NewSkill, type SkillAssignment, type SkillListScope, type SkillSwitches, type SkillText, type SkillUpdate, type SkillView,
} from '@gitspace/protocol/skills-contract';
import { z } from 'zod';
import { accountObject, personalObjectName, principalObject } from './account-objects.js';
import { acrossRelease, onEitherRelease } from './release-worker.js';
import { BudgetedDurableObject } from './storage-quarantine.js';

interface SkillOverrideRow extends Record<string, SqlStorageValue> {
  skill_id: string;
  revision: number;
  enabled: number;
  scope: string;
  exceptions_json: string;
  assignments_json: string | null;
  default_off: number;
  offered_to_mcp: number;
}
interface WrittenSkillRow extends Record<string, SqlStorageValue> {
  skill_id: string;
  description: string;
  revision: number;
  enabled: number;
  project_agent: number;
  workspaces: number;
  assignments_json: string;
  offered_to_mcp: number;
  written_by: string;
  written_at: number;
}
const OVERRIDE_COLUMNS = 'skill_id, revision, enabled, scope, exceptions_json, assignments_json, default_off, offered_to_mcp';
/** Everything but the text, which only a reader of that one skill needs. */
const WRITTEN_COLUMNS = 'skill_id, description, revision, enabled, project_agent, workspaces, assignments_json, offered_to_mcp, written_by, written_at';
/** A list holds at most this many written skills: agents are told of every one that is on. */
const WRITTEN_MOST = 200;

export class SkillRevisionConflict extends Error {
  constructor(readonly skillId: string, readonly expected: number, readonly actual: number) {
    super(`Skill ${skillId} revision changed from ${expected} to ${actual}`);
    this.name = 'SkillRevisionConflict';
  }
}

/** What a change to a list answered: the skill as it is now, or why nothing changed. `conflict`: someone changed it since
 * it was read, `actual` its revision; `absent`: the list has no such skill to change that way. */
export type SkillChange = { status: 'ok'; skill: LibrarySkill } | { status: 'conflict'; actual: number } | { status: 'absent' } | { status: 'refused'; message: string };
/** Where a skill is on, as Settings saves it. */
export type SkillReach = Pick<LibrarySkill, 'enabled' | 'standard' | 'offered'> & { assignments: readonly SkillAssignment[] };

const AssignmentsSchema = z.array(skillAssignmentSchema);
const ProjectIdsSchema = z.array(z.string());

const switchesOf = (scope: SkillView['scope']): SkillSwitches => ({ projectSpaceEnabled: scope !== 'workspaces', workspacesEnabled: scope !== 'project' });
const scopeOf = ({ projectSpaceEnabled, workspacesEnabled }: SkillSwitches): SkillView['scope'] | null => projectSpaceEnabled ? workspacesEnabled ? 'all' : 'project' : workspacesEnabled ? 'workspaces' : null;
/** One setting a project, the last given, in the projects' order. */
function assignmentsOf(assignments: readonly SkillAssignment[]): SkillAssignment[] {
  return [...new Map(assignments.map((assignment) => [assignment.projectId, assignment])).values()].sort((left, right) => left.projectId.localeCompare(right.projectId));
}
/** What a list from before `library` says of a skill: a project it excepts is one where the skill is off. */
function librarySkill({ id, description, source, enabled, scope, exceptions, assignments, revision }: SkillView): LibrarySkill {
  return {
    id, description, source, enabled, standard: switchesOf(scope), offered: true, revision, written: null,
    assignments: assignmentsOf([...assignments, ...exceptions.map((projectId) => ({ projectId, projectSpaceEnabled: false, workspacesEnabled: false }))]),
  };
}

/** One skill list: the team's (the account id's object) or one person's own (`personalObjectName`). It holds what was
 * changed about the GitSpace skills (`user_skill_overrides`), and the skills written here (`written_skills`). A GitSpace
 * skill no change names is the team's as GitSpace ships it, and off in a person's own. */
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
      );
      CREATE TABLE IF NOT EXISTS written_skills (
        skill_id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        body TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
        project_agent INTEGER NOT NULL CHECK (project_agent IN (0,1)),
        workspaces INTEGER NOT NULL CHECK (workspaces IN (0,1)),
        assignments_json TEXT NOT NULL,
        offered_to_mcp INTEGER NOT NULL CHECK (offered_to_mcp IN (0,1)),
        written_by TEXT NOT NULL,
        written_at INTEGER NOT NULL
      );
    `);
    const columns = new Set(ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(user_skill_overrides)').toArray().map((column) => column.name));
    if (!columns.has('assignments_json')) ctx.storage.sql.exec(`ALTER TABLE user_skill_overrides ADD COLUMN assignments_json TEXT NOT NULL DEFAULT '[]'`);
    // `default_off`: the skill is on only in the projects set by name, where `scope` can't say so. MCP clients were given
    // every GitSpace skill that is on, so `offered_to_mcp` starts on.
    if (!columns.has('default_off')) ctx.storage.sql.exec('ALTER TABLE user_skill_overrides ADD COLUMN default_off INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('offered_to_mcp')) ctx.storage.sql.exec('ALTER TABLE user_skill_overrides ADD COLUMN offered_to_mcp INTEGER NOT NULL DEFAULT 1');
  }

  /** The skills of this list, which is `scope`'s: the caller names it, as `teamSkills` and `personalSkills` do. */
  library(scope: SkillListScope): LibrarySkill[] {
    const overrides = this.overrides();
    const builtIn = DEFAULT_GITSPACE_SKILLS.map((skill): LibrarySkill => {
      const override = overrides.get(skill.id);
      if (override === undefined) return librarySkill({ ...skill, enabled: scope === 'team' && skill.enabled, revision: 1 });
      const read = librarySkill(this.overridden(skill, override));
      return { ...read, standard: override.default_off === 1 ? { projectSpaceEnabled: false, workspacesEnabled: false } : read.standard, offered: override.offered_to_mcp === 1 };
    });
    const written = this.ctx.storage.sql.exec<WrittenSkillRow>(`SELECT ${WRITTEN_COLUMNS} FROM written_skills ORDER BY skill_id`).toArray().map((row): LibrarySkill => ({
      id: row.skill_id, description: row.description, source: 'user', enabled: row.enabled === 1,
      standard: { projectSpaceEnabled: row.project_agent === 1, workspacesEnabled: row.workspaces === 1 },
      assignments: AssignmentsSchema.parse(JSON.parse(row.assignments_json)), offered: row.offered_to_mcp === 1, revision: row.revision,
      written: { by: row.written_by, at: new Date(row.written_at) },
    }));
    return [...builtIn, ...written];
  }

  /** The instructions of a skill written here, or null. */
  writtenText(id: string): string | null {
    return this.ctx.storage.sql.exec<{ body: string }>('SELECT body FROM written_skills WHERE skill_id = ?', id).toArray()[0]?.body ?? null;
  }

  create(scope: SkillListScope, skill: NewSkill, reach: Pick<SkillReach, 'standard' | 'assignments'>, by: string): SkillChange {
    if (this.find(scope, skill.id)) return { status: 'refused', message: `${scope === 'team' ? 'The team already has' : 'You already have'} a skill called ${skill.id}.` };
    const [count] = this.ctx.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM written_skills').toArray();
    if ((count?.n ?? 0) >= WRITTEN_MOST) return { status: 'refused', message: `${scope === 'team' ? 'The team has' : 'You have'} ${WRITTEN_MOST} skills, the most a list holds. Delete one first.` };
    this.ctx.storage.sql.exec(
      'INSERT INTO written_skills(skill_id, description, body, revision, enabled, project_agent, workspaces, assignments_json, offered_to_mcp, written_by, written_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?, 0, ?, ?)',
      skill.id, skill.description, skill.text, reach.standard.projectSpaceEnabled ? 1 : 0, reach.standard.workspacesEnabled ? 1 : 0, JSON.stringify(assignmentsOf(reach.assignments)), by, Date.now(),
    );
    return this.changed(scope, skill.id);
  }

  edit(scope: SkillListScope, id: string, expectedRevision: number, text: SkillText, by: string): SkillChange {
    const current = this.find(scope, id);
    if (current?.source !== 'user') return { status: 'absent' };
    if (current.revision !== expectedRevision) return { status: 'conflict', actual: current.revision };
    this.ctx.storage.sql.exec('UPDATE written_skills SET description = ?, body = ?, written_by = ?, written_at = ?, revision = revision + 1 WHERE skill_id = ?', text.description, text.text, by, Date.now(), id);
    return this.changed(scope, id);
  }

  remove(scope: SkillListScope, id: string, expectedRevision: number): Exclude<SkillChange, { status: 'ok' }> | { status: 'ok' } {
    const current = this.find(scope, id);
    if (current?.source !== 'user') return { status: 'absent' };
    if (current.revision !== expectedRevision) return { status: 'conflict', actual: current.revision };
    this.ctx.storage.sql.exec('DELETE FROM written_skills WHERE skill_id = ?', id);
    return { status: 'ok' };
  }

  configure(scope: SkillListScope, id: string, expectedRevision: number, reach: SkillReach): SkillChange {
    const current = this.find(scope, id);
    if (!current) return { status: 'absent' };
    if (current.revision !== expectedRevision) return { status: 'conflict', actual: current.revision };
    const assignments = JSON.stringify(assignmentsOf(reach.assignments));
    if (current.source === 'user') {
      this.ctx.storage.sql.exec('UPDATE written_skills SET enabled = ?, project_agent = ?, workspaces = ?, assignments_json = ?, offered_to_mcp = ?, revision = revision + 1 WHERE skill_id = ?',
        reach.enabled ? 1 : 0, reach.standard.projectSpaceEnabled ? 1 : 0, reach.standard.workspacesEnabled ? 1 : 0, assignments, reach.offered ? 1 : 0, id);
      return this.changed(scope, id);
    }
    const on = scopeOf(reach.standard);
    this.override(id, { revision: current.revision + 1, enabled: reach.enabled, scope: on ?? scopeOf(current.standard) ?? 'all', exceptions: '[]', assignments, defaultOff: on === null, offered: reach.offered });
    return this.changed(scope, id);
  }

  /** Where a team skill is on in one project; `place` null: as its standard says. */
  assign(id: string, expectedRevision: number, projectId: string, place: SkillSwitches | null): SkillChange {
    const current = this.find('team', id);
    if (!current) return { status: 'absent' };
    const others = current.assignments.filter((assignment) => assignment.projectId !== projectId);
    return this.configure('team', id, expectedRevision, { ...current, assignments: place === null ? others : [...others, { projectId, ...place }] });
  }

  /** The GitSpace skills of this list as `skills.list` says them, which has no words for one that is on only in named
   * projects: it reads as not enabled. */
  list(scope: SkillListScope): SkillView[] {
    const overrides = this.overrides();
    return DEFAULT_GITSPACE_SKILLS.map((skill) => {
      const override = overrides.get(skill.id);
      if (override === undefined) return skillViewSchema.parse({ ...skill, enabled: scope === 'team' && skill.enabled, revision: 1 });
      const view = this.overridden(skill, override);
      return { ...view, enabled: view.enabled && override.default_off === 0 };
    });
  }

  /** A change as `skills.update` makes it. */
  update(inputValue: SkillUpdate): SkillView {
    const input = skillUpdateSchema.parse(inputValue);
    const defaults = DEFAULT_GITSPACE_SKILLS.find((skill) => skill.id === input.id);
    if (!defaults) throw new Error(`Skill ${input.id} does not exist`);
    const current = this.overrides().get(input.id);
    const actual = current?.revision ?? 1;
    if (actual !== input.expectedRevision) throw new SkillRevisionConflict(input.id, input.expectedRevision, actual);
    const exceptions = [...new Set(input.exceptions)].sort();
    // One on only in named projects read as not enabled: saved so again, it stays as it was.
    const defaultOff = !input.enabled && current?.default_off === 1;
    const revision = actual + 1, assignments = assignmentsOf(input.assignments);
    this.override(input.id, { revision, enabled: defaultOff ? current?.enabled === 1 : input.enabled, scope: input.scope, exceptions: JSON.stringify(exceptions), assignments: JSON.stringify(assignments), defaultOff, offered: current?.offered_to_mcp !== 0 });
    return { ...defaults, enabled: input.enabled, scope: input.scope, exceptions, assignments, revision };
  }

  private overrides(): Map<string, SkillOverrideRow> {
    return new Map(this.ctx.storage.sql.exec<SkillOverrideRow>(`SELECT ${OVERRIDE_COLUMNS} FROM user_skill_overrides`).toArray().map((row) => [row.skill_id, row]));
  }

  private overridden(skill: Omit<SkillView, 'revision'>, row: SkillOverrideRow): SkillView {
    return {
      ...skill, enabled: row.enabled === 1, scope: skillScopeSchema.parse(row.scope), revision: row.revision,
      exceptions: ProjectIdsSchema.parse(JSON.parse(row.exceptions_json)), assignments: AssignmentsSchema.parse(JSON.parse(row.assignments_json ?? '[]')),
    };
  }

  private override(id: string, to: { revision: number; enabled: boolean; scope: SkillView['scope']; exceptions: string; assignments: string; defaultOff: boolean; offered: boolean }): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO user_skill_overrides(${OVERRIDE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(skill_id) DO UPDATE SET revision = excluded.revision, enabled = excluded.enabled, scope = excluded.scope, exceptions_json = excluded.exceptions_json, assignments_json = excluded.assignments_json, default_off = excluded.default_off, offered_to_mcp = excluded.offered_to_mcp`,
      id, to.revision, to.enabled ? 1 : 0, to.scope, to.exceptions, to.assignments, to.defaultOff ? 1 : 0, to.offered ? 1 : 0,
    );
  }

  private find(scope: SkillListScope, id: string): LibrarySkill | undefined {
    return this.library(scope).find((skill) => skill.id === id);
  }

  private changed(scope: SkillListScope, id: string): SkillChange {
    const skill = this.find(scope, id);
    return skill ? { status: 'ok', skill } : { status: 'absent' };
  }

  /** The names of the skills written in this list, and of the GitSpace skills it changes. */
  stored(): string[] {
    const names = new Map<string, string>(DEFAULT_GITSPACE_SKILLS.map((skill) => [skill.id, skill.name]));
    return this.ctx.storage.sql.exec<{ skill_id: string }>('SELECT skill_id FROM written_skills UNION SELECT skill_id FROM user_skill_overrides ORDER BY skill_id').toArray().map((row) => names.get(row.skill_id) ?? row.skill_id);
  }

  /** Drops all of it: the skills of someone who left, deleted for good. How many there were. */
  clear(): number {
    return this.ctx.storage.transactionSync(() => ['written_skills', 'user_skill_overrides'].reduce((count, table) => count + this.ctx.storage.sql.exec(`DELETE FROM ${table} RETURNING skill_id`).toArray().length, 0));
  }
}

/** A skill list, bound to whose it is (`UserSkillsDO`). */
export interface SkillList {
  library(): Promise<LibrarySkill[]>;
  writtenText(id: string): Promise<string | null>;
  create(skill: NewSkill, reach: Pick<SkillReach, 'standard' | 'assignments'>, by: string): Promise<SkillChange>;
  edit(id: string, expectedRevision: number, text: SkillText, by: string): Promise<SkillChange>;
  configure(id: string, expectedRevision: number, reach: SkillReach): Promise<SkillChange>;
  remove(id: string, expectedRevision: number): Promise<Exclude<SkillChange, { status: 'ok' }> | { status: 'ok' }>;
  list(): Promise<SkillView[]>;
  update(input: SkillUpdate): Promise<SkillView>;
}

/** What someone's own skill list holds, for what they leave behind on the team: the names, and deleting it. */
export interface StoredSkills {
  names(): Promise<string[]>;
  delete(): Promise<number>;
}

function skillList(stub: DurableObjectStub<UserSkillsDO>, scope: SkillListScope): SkillList {
  return {
    // Agents are told their skills on every turn, so an object still on the code before `library` answers as it can.
    library: () => onEitherRelease<LibrarySkill[]>(() => stub.library(scope), async () => (await stub.list(scope)).map(librarySkill)),
    writtenText: (id) => stub.writtenText(id),
    create: (skill, reach, by) => stub.create(scope, skill, reach, by),
    edit: (id, expectedRevision, text, by) => stub.edit(scope, id, expectedRevision, text, by),
    configure: (id, expectedRevision, reach) => stub.configure(scope, id, expectedRevision, reach),
    remove: (id, expectedRevision) => stub.remove(scope, id, expectedRevision),
    list: () => stub.list(scope), update: (input) => stub.update(input),
  };
}

/** The team's skills, on in every workspace of the account: the account id's object. `assign` turns one on or off in one
 * project. */
export function teamSkills(env: Env, accountId: string): SkillList & { assign(id: string, expectedRevision: number, projectId: string, place: SkillSwitches | null): Promise<SkillChange> } {
  const stub = accountObject(env.USER_SKILLS, accountId);
  return { ...skillList(stub, 'team'), assign: (id, expectedRevision, projectId, place) => stub.assign(id, expectedRevision, projectId, place) };
}

/** `principalId`'s own skills, on only while they act or hold a workspace (TEAMS-DESIGN §7). */
export function personalSkills(env: Env, accountId: string, principalId: string): SkillList {
  return skillList(principalObject(env.USER_SKILLS, personalObjectName(accountId, principalId)), 'personal');
}

/** What `principalId`'s own list, which `personalSkills` reads, holds. */
export function storedSkills(env: Env, accountId: string, principalId: string): StoredSkills {
  const stub = principalObject(env.USER_SKILLS, personalObjectName(accountId, principalId));
  return { names: () => acrossRelease(async () => stub.stored()), delete: () => acrossRelease(async () => stub.clear()) };
}
