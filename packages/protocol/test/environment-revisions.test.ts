import { describe, expect, it } from 'bun:test';
import { EnvironmentSnapshotSchema, lineDiff, proposalStale, rebase, revisionDiff, snapshotError, type EnvironmentSnapshot } from '../src/environment-revisions.js';

const snapshot = (instructions: string, profiles: string[] = [], origins: string[] = []): EnvironmentSnapshot => ({ instructions, profiles, browser: { origins } });
const lines = (...text: string[]) => text.join('\n');

describe('environment revisions', () => {
  it('folds unchanged lines further than one line from a change', () => {
    expect(lineDiff(['a', 'b', 'c', 'd', 'e', 'f', 'g'], ['a', 'b', 'c', 'D', 'e', 'f', 'g'])).toEqual(['  c', '+ D', '- d', '  e', '  …']);
    expect(lineDiff(['a', 'b'], ['a', 'b'])).toEqual([]);
  });

  it('lists an addition before the removal it replaces when both are equally long', () => {
    expect(lineDiff(['x'], ['y'])).toEqual(['+ y', '- x']);
    expect(lineDiff(['a', 'x', 'b'], ['a', 'y', 'b'])).toEqual(['  a', '+ y', '- x', '  b']);
  });

  it('re-applies a hunk to a current revision that changed elsewhere, and refuses one whose lines are gone', () => {
    const base = snapshot(lines('# Crumb', 'Run tests with bun test.', '', 'Deploy on Fridays.'));
    const proposal = snapshot(lines('# Crumb', 'Run tests with bun run test.', '', 'Deploy on Fridays.'));
    const current = snapshot(lines('# Crumb', 'Intro line.', 'Run tests with bun test.', '', 'Deploy on Mondays.'));
    expect(rebase(base, proposal, current)?.instructions).toBe(lines('# Crumb', 'Intro line.', 'Run tests with bun run test.', '', 'Deploy on Mondays.'));
    const rewritten = snapshot(lines('# Crumb', 'Tests: npm test.', '', 'Deploy on Fridays.'));
    expect(rebase(base, proposal, rewritten)).toBeNull();
  });

  it('anchors a pure addition on the unchanged line before it', () => {
    const base = snapshot(lines('# Crumb', 'Ports', 'End'));
    const proposal = snapshot(lines('# Crumb', 'Ports', 'Web on 3000.', 'End'));
    const current = snapshot(lines('# Crumb', 'Intro', 'Ports', 'End', 'Appendix'));
    expect(rebase(base, proposal, current)?.instructions).toBe(lines('# Crumb', 'Intro', 'Ports', 'Web on 3000.', 'End', 'Appendix'));
  });

  it('applies the profiles and origins a proposal adds and removes to the current lists', () => {
    const base = snapshot('# A', ['node', 'python'], ['https://a.example']);
    const proposal = snapshot('# A', ['node', 'rust'], ['https://b.example']);
    const current = snapshot('# A', ['go', 'node', 'python'], ['https://a.example', 'https://c.example']);
    expect(rebase(base, proposal, current)).toEqual(snapshot('# A', ['go', 'node', 'rust'], ['https://c.example', 'https://b.example']));
  });

  it('takes a proposal’s command environment only where the current revision kept the base’s', () => {
    const base = snapshot('# A');
    const proposal = { ...snapshot('# A'), terminal: { path: ['node_modules/.bin'] } };
    expect(rebase(base, proposal, snapshot('# A'))?.terminal).toEqual({ path: ['node_modules/.bin'] });
    expect(rebase(base, proposal, { ...snapshot('# A'), terminal: { path: ['bin'] } })).toBeNull();
    expect(rebase(base, snapshot('# A'), { ...snapshot('# A'), terminal: { path: ['bin'] } })?.terminal).toEqual({ path: ['bin'] });
  });

  it('diffs profiles and origins after the Instructions', () => {
    expect(revisionDiff(snapshot('# A', ['node']), snapshot('# A', ['rust'], ['https://a.example']), (id) => id.toUpperCase()))
      .toEqual(['+ Machine profile: RUST', '- Machine profile: NODE', '+ Browser origin: https://a.example']);
  });

  it('marks a proposal stale once another revision is current', () => {
    expect(proposalStale({ baseN: 2 }, 2)).toBe(false);
    expect(proposalStale({ baseN: 2 }, 3)).toBe(true);
    expect(proposalStale({ baseN: null }, 1)).toBe(true);
  });

  it('refuses empty text, a missing heading, a secret value by its line, and no change', () => {
    expect(snapshotError(snapshot('  '), null)).toBe('Write the instructions: agents read them before every turn.');
    expect(snapshotError(snapshot('Run tests.'), null)).toContain('Start with a heading');
    // Built at runtime so secret scanners don't read the fixture as a real key.
    const stripeLike = ['sk', 'live', 'abcdefgh1234'].join('_');
    expect(snapshotError(snapshot(lines('# Crumb', '', `Use ${stripeLike} for Stripe.`)), null)).toStartWith('Line 3 looks like a secret value (sk_live_abcd…)');
    expect(snapshotError(snapshot(lines('# Crumb', 'postgres://app:hunter2@db/app')), null)).toStartWith('Line 2 looks like a secret value');
    expect(snapshotError(snapshot('# Crumb'), snapshot('# Crumb'))).toBe('Nothing changed yet.');
    expect(snapshotError(snapshot('# Crumb', ['node']), snapshot('# Crumb'))).toBeNull();
  });

  it('validates the command environment with the bundle’s terminal rules', () => {
    expect(EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), terminal: { env: { GITSPACE_X: '1' } } }).success).toBe(false);
    expect(EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), terminal: { env: { API_TOKEN: 'x' } } }).success).toBe(false);
    expect(EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), terminal: { path: ['/usr/bin'] } }).success).toBe(false);
    expect(EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), terminal: { path: ['node_modules/.bin'], env: { NODE_ENV: 'test' } } }).success).toBe(true);
  });
});
