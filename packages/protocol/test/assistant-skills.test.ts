import { describe, expect, test } from 'bun:test';
import { ASSISTANT_SKILL_INDEX, ASSISTANT_SKILLS, ASSISTANT_STARTER_PROMPTS, skillFrontMatter } from '../src/assistant-skills.js';
import { DEFAULT_SKILLS } from '../src/default-skills.js';
import { requiredBlockAsks, validateMarkdownBlocks } from '../src/gitspace-ui.js';
import { gitspaceContract } from '../src/rpc-contract.js';
import { DEFAULT_GITSPACE_SKILLS } from '../src/skills-contract.js';

/** The MCP server's tool name for an RPC path (`mcp-server/src/catalog.ts` `toolName`). */
const toolNames = new Set([...gitspaceContract.procedures.keys()].map((path) => `gitspace_${path.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('.', '_').toLowerCase()}`));

describe('assistant skills', () => {
  test('front matter parses and names each skill by its id', () => {
    for (const [id, text] of Object.entries(ASSISTANT_SKILLS)) {
      expect(id.startsWith('assistant-')).toBe(true);
      expect(skillFrontMatter(text)?.name).toBe(id);
      expect(Object.hasOwn(DEFAULT_SKILLS, id)).toBe(false);
    }
    expect(skillFrontMatter('# no front matter')).toBeNull();
  });

  test('every skill has a description', () => {
    expect(ASSISTANT_SKILL_INDEX.map((skill) => skill.id)).toEqual(Object.keys(ASSISTANT_SKILLS));
    for (const skill of ASSISTANT_SKILL_INDEX) expect(skill.description.length).toBeGreaterThan(20);
  });

  test('the five playbooks are seeded', () => {
    expect(Object.keys(ASSISTANT_SKILLS).sort()).toEqual(['assistant-find-workspace', 'assistant-pull-request', 'assistant-suggest-change', 'assistant-waiting', 'assistant-workspace-status']);
  });

  test('no skill names a tool that is not in the catalog', () => {
    for (const text of Object.values(ASSISTANT_SKILLS)) {
      const named = [...text.matchAll(/\bgitspace_[a-z_]+/g)].map((match) => match[0]);
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((name) => !toolNames.has(name))).toEqual([]);
    }
  });

  test('Slack’s three starter prompts each lead to a playbook', () => {
    expect(ASSISTANT_STARTER_PROMPTS).toHaveLength(3);
    for (const prompt of ASSISTANT_STARTER_PROMPTS) expect(Object.hasOwn(ASSISTANT_SKILLS, prompt.skill)).toBe(true);
  });
});

describe('default skills', () => {
  test('every built-in skill is listed for agents and has its text', () => {
    expect(DEFAULT_GITSPACE_SKILLS.map((skill) => skill.id).sort()).toEqual(Object.keys(DEFAULT_SKILLS).sort());
    for (const [id, text] of Object.entries(DEFAULT_SKILLS)) expect(skillFrontMatter(text)?.name).toBe(id);
  });

  test('a workspace is told to merge its own pull request, and everybody else to tell it', () => {
    const listed = (id: string) => DEFAULT_GITSPACE_SKILLS.find((skill) => skill.id === id);
    const merge = DEFAULT_SKILLS['workspace-merge'] ?? '';
    expect(listed('workspace-merge')).toMatchObject({ scope: 'workspaces', enabled: true });
    expect(listed('workspace-merge')?.description).toBe(skillFrontMatter(merge)?.description);
    for (const words of ['merge it', 'ship it', 'is this ready', 'get this merged', 'why can\'t this merge', 'checks are red', 'approve or override']) expect(listed('workspace-merge')?.description).toContain(words);
    for (const field of ['CLEAN', 'UNSTABLE', 'BEHIND', 'DIRTY', 'BLOCKED', 'UNKNOWN', 'viewer{login}', 'viewerCanMergeAsAdmin', 'viewerCanEnableAutoMerge', 'autoMergeAllowed']) expect(merge).toContain(field);
    expect(merge.trimEnd().split('\n').length).toBeLessThan(65);
    // Its example is one question card; the Board shows 200 characters of a question and 80 of a choice.
    expect(validateMarkdownBlocks(merge)).toEqual([]);
    const [card, ...others] = requiredBlockAsks(merge);
    expect(others).toEqual([]);
    expect(card).toMatchObject({ id: 'merge-214', choices: [{ label: 'Merge when the checks pass' }, { label: 'Not yet' }] });
    expect(card?.prompt.length).toBeLessThanOrEqual(200);
    const outside = DEFAULT_SKILLS['working-with-workspaces'] ?? '';
    expect(listed('working-with-workspaces')).toMatchObject({ scope: 'all', enabled: true });
    expect(listed('working-with-workspaces')?.description).toBe(skillFrontMatter(outside)?.description);
    expect(listed('working-with-workspaces')?.description).toContain('A pull request is merged by its own workspace');
    expect(outside).toContain('find_workspaces({ prNumbers, includeArchived: true })');
    expect(ASSISTANT_SKILLS['assistant-pull-request']).toContain('includeArchived: true');
  });

  test('lifecycle and services skills put the saved Environment revision first and the .gitspace/ lifecycle as legacy', () => {
    const lifecycle = DEFAULT_SKILLS['workspace-lifecycle'];
    expect(lifecycle).toContain('A project\'s setup is its saved Environment revision');
    expect(lifecycle).toContain('The .gitspace/ lifecycle below applies only to projects without a saved revision (legacy)');
    for (const id of ['workspace-lifecycle', 'workspace-services']) {
      expect(DEFAULT_SKILLS[id]).toContain('environment.revisions.propose');
      expect(DEFAULT_SKILLS[id]).toMatch(/never edit \.gitspace\/ files to grant yourself/i);
    }
  });
});
