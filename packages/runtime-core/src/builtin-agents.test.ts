import { describe, expect, it } from 'vitest';
import { BUILT_IN_AGENT_DEFINITIONS } from './builtin-agents.js';
import { parseCloudAgentDefinition } from './session-controls.js';

describe('BUILT_IN_AGENT_DEFINITIONS reviewer', () => {
  it('parses cleanly, stays read-only, and includes open-pr-status evidence, advisory impl quality, and commit-tied verdict rules', () => {
    const entry = BUILT_IN_AGENT_DEFINITIONS.find((item) => item.path === 'gitspace/agents/reviewer.md');
    expect(entry).toBeDefined();
    const parsed = parseCloudAgentDefinition(entry!.path, entry!.content);
    expect(parsed.name).toBe('reviewer');
    expect(entry!.content).toContain('You read; you never edit');
    expect(entry!.content).toContain('severity: blocker, major or minor');
    expect(entry!.content).toContain('Testing evidence:');
    expect(entry!.content).toContain('Preview / staging evidence:');
    expect(entry!.content).toContain('Implementation quality (advisory):');
    expect(entry!.content).toContain('non-blocking and non-failing unless the brittleness is extremely easy to misconfigure');
    expect(entry!.content).toContain('Change Guide coverage:');
    expect(entry!.content).toContain('Blocking now:');
    expect(entry!.content).toContain('Verdict: <ready to merge | request changes>');
    expect(entry!.content).not.toContain('Adversarial');
  });
});
