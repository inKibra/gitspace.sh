import { describe, expect, test } from 'bun:test';
import { ASSISTANT_SKILL_INDEX, ASSISTANT_SKILLS, ASSISTANT_STARTER_PROMPTS, skillFrontMatter } from '../src/assistant-skills.js';
import { DEFAULT_SKILLS } from '../src/default-skills.js';
import { gitspaceContract } from '../src/rpc-contract.js';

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
