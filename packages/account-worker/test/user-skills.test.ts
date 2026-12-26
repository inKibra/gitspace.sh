import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GITSPACE_SKILLS, skillsOnIn } from '@gitspace/protocol/skills-contract';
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

  const OFF = { projectSpaceEnabled: false, workspacesEnabled: false }, BOTH = { projectSpaceEnabled: true, workspacesEnabled: true };

  it('a list from before skills could be written keeps its settings, offers what it offered, and takes written ones', async () => {
    const accountId = `u-${crypto.randomUUID()}`;
    const library = await runInDurableObject(env.USER_SKILLS.getByName(accountId), (_instance, state) => {
      state.storage.sql.exec('DROP TABLE written_skills');
      state.storage.sql.exec('DROP TABLE user_skill_overrides');
      state.storage.sql.exec(`CREATE TABLE user_skill_overrides (skill_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision > 0), enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
        scope TEXT NOT NULL CHECK (scope IN ('project','workspaces','all')), exceptions_json TEXT NOT NULL, assignments_json TEXT NOT NULL DEFAULT '[]')`);
      state.storage.sql.exec(`INSERT INTO user_skill_overrides VALUES ('space-goal', 3, 1, 'all', '["storefront"]', '[{"projectId":"oven","projectSpaceEnabled":true,"workspacesEnabled":false}]')`);
      return new UserSkillsDO(state, env).library('team');
    });
    expect(library.find((skill) => skill.id === 'space-goal')).toMatchObject({
      enabled: true, standard: BOTH, offered: true, revision: 3, written: null,
      assignments: [{ projectId: 'oven', projectSpaceEnabled: true, workspacesEnabled: false }, { projectId: 'storefront', ...OFF }],
    });
    const team = teamSkills(env, accountId);
    expect(await team.create({ id: 'pricing-rules', description: 'When changing prices.', text: '# Pricing' }, { standard: OFF, assignments: [] }, 'maya')).toMatchObject({ status: 'ok' });
    expect((await team.library()).at(-1)).toMatchObject({ id: 'pricing-rules', source: 'user', offered: false, written: { by: 'maya' } });
  });

  it('keeps a written skill through its life, refusing a taken name and a change made from an old copy', async () => {
    const own = personalSkills(env, `u-${crypto.randomUUID()}`, 'mina');
    const draft = { id: 'commit-style', description: 'When writing a commit message.', text: 'Say what changed.' };
    const made = await own.create(draft, { standard: BOTH, assignments: [] }, 'mina');
    expect(made).toMatchObject({ status: 'ok', skill: { enabled: true, standard: BOTH, revision: 1 } });
    expect(await own.create(draft, { standard: BOTH, assignments: [] }, 'mina')).toEqual({ status: 'refused', message: 'You already have a skill called commit-style.' });
    expect(await own.edit('commit-style', 1, { description: draft.description, text: 'Say why.' }, 'mina')).toMatchObject({ status: 'ok', skill: { revision: 2 } });
    expect(await own.writtenText('commit-style')).toBe('Say why.');
    expect(await own.configure('commit-style', 1, { enabled: false, standard: BOTH, assignments: [], offered: true })).toEqual({ status: 'conflict', actual: 2 });
    // Built-in ones can be turned on and off, never rewritten or deleted.
    expect([(await own.edit('space-goal', 1, draft, 'mina')).status, (await own.remove('space-goal', 1)).status]).toEqual(['absent', 'absent']);
    expect(await own.remove('commit-style', 2)).toEqual({ status: 'ok' });
    expect((await own.library()).some((skill) => skill.id === 'commit-style')).toBe(false);
  });

  it('keeps a skill on only in named projects, which a tab from before reads as off and leaves as it was', async () => {
    const team = teamSkills(env, `u-${crypto.randomUUID()}`);
    const set = await team.configure('space-review', 1, { enabled: true, standard: OFF, assignments: [{ projectId: 'oven', ...BOTH }], offered: false });
    if (set.status !== 'ok') throw new Error(`Not saved: ${set.status}`);
    const onIn = async (projectId: string) => skillsOnIn(await team.library(), projectId, false).some((skill) => skill.id === 'space-review');
    expect([await onIn('oven'), await onIn('storefront')]).toEqual([true, false]);
    const old = (await team.list()).find((skill) => skill.id === 'space-review')!;
    expect(old).toMatchObject({ enabled: false, revision: 2 });
    // The tab turns it on for one more project, sending back what it read.
    await team.update({ id: old.id, expectedRevision: 2, enabled: old.enabled, scope: old.scope, exceptions: old.exceptions, assignments: [...old.assignments, { projectId: 'storefront', ...BOTH }] });
    expect([await onIn('oven'), await onIn('storefront'), await onIn('riverbend')]).toEqual([true, true, false]);
    expect((await team.library()).find((skill) => skill.id === 'space-review')).toMatchObject({ offered: false });
    expect(await team.assign('space-review', 3, 'oven', null)).toMatchObject({ status: 'ok' });
    expect([await onIn('oven'), await onIn('storefront')]).toEqual([false, true]);
  });
});
