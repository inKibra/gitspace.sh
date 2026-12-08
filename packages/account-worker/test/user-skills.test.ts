import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GITSPACE_SKILLS } from '@gitspace/protocol/skills-contract';
import { personalSkills, teamSkills, UserSkillsDO } from '../src/user-skills.js';

describe('UserSkillsDO', () => {
  it('provides GitSpace defaults and persists optimistic overrides', async () => {
    const skills = teamSkills(env, `u-${crypto.randomUUID()}`);
    const defaults = await skills.list();
    expect(defaults.map((skill) => skill.id)).toContain('review-guide-narrator');
    expect(defaults.map((skill) => skill.id)).toContain('workspace-services');
    expect(defaults.map((skill) => skill.id)).toContain('integration-code-mode');
    const goal = defaults.find((skill) => skill.id === 'space-goal')!;
    const assignments = [{ projectId: 'project-a', projectSpaceEnabled: true, workspacesEnabled: false }];
    const updated = await skills.update({ id: goal.id, expectedRevision: goal.revision, enabled: false, scope: 'all', exceptions: ['project-a'], assignments });
    expect(updated).toMatchObject({ enabled: false, scope: 'all', exceptions: ['project-a'], assignments, revision: 2 });
    expect((await skills.list()).find((skill) => skill.id === goal.id)).toMatchObject(updated);
  });

  it('starts a person\'s own list with every skill off, and the team\'s with GitSpace\'s defaults', async () => {
    const accountId = `u-${crypto.randomUUID()}`;
    expect((await teamSkills(env, accountId).list()).map((skill) => [skill.id, skill.enabled])).toEqual(DEFAULT_GITSPACE_SKILLS.map((skill) => [skill.id, skill.enabled]));
    for (const principalId of [accountId, `p-member-${crypto.randomUUID()}`]) {
      expect((await personalSkills(env, accountId, principalId).list()).map((skill) => [skill.id, skill.enabled, skill.revision])).toEqual(DEFAULT_GITSPACE_SKILLS.map((skill) => [skill.id, false, 1]));
    }
  });

  it('an object holding the first Owner\'s skills from before teams starts as the team\'s with its data, and the first Owner\'s own list starts empty', async () => {
    const accountId = `u-${crypto.randomUUID()}`;
    // The account id's object as the first Owner's own changes left it: space-goal off at revision 3, one exception.
    const old = env.USER_SKILLS.getByName(accountId);
    await runInDurableObject(old, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO user_skill_overrides(skill_id, revision, enabled, scope, exceptions_json, assignments_json) VALUES ('space-goal', 3, 0, 'all', '[\"project-a\"]', '[]')");
    });
    // The object starts again on this code: its constructor runs over the stored rows.
    const restarted = await runInDurableObject(old, (_instance, state) => new UserSkillsDO(state, env).list('team'));
    expect(restarted.find((skill) => skill.id === 'space-goal')).toMatchObject({ enabled: false, scope: 'all', exceptions: ['project-a'], revision: 3 });
    const team = await teamSkills(env, accountId).list();
    expect(team.find((skill) => skill.id === 'space-goal')).toMatchObject({ enabled: false, scope: 'all', exceptions: ['project-a'], revision: 3 });
    expect(team.find((skill) => skill.id === 'space-chain')).toMatchObject({ enabled: true, revision: 1 });
    expect((await personalSkills(env, accountId, accountId).list()).every((skill) => !skill.enabled && skill.revision === 1 && skill.exceptions.length === 0)).toBe(true);
    // The first Owner's own change stays out of the team's.
    const own = personalSkills(env, accountId, accountId);
    await own.update({ id: 'space-chain', expectedRevision: 1, enabled: true, scope: 'all', exceptions: [], assignments: [] });
    expect((await teamSkills(env, accountId).list()).find((skill) => skill.id === 'space-chain')).toMatchObject({ enabled: true, scope: 'project', revision: 1 });
    expect((await own.list()).find((skill) => skill.id === 'space-chain')).toMatchObject({ enabled: true, scope: 'all', revision: 2 });
  });
});
