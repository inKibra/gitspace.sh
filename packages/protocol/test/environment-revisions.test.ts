import { describe, expect, it } from 'bun:test';
import { EnvironmentSnapshotSchema, lineDiff, parseSignedCallers, proposalStale, rebase, revisionDiff, signedCallerLines, snapshotError, type EnvironmentSnapshot } from '../src/environment-revisions.js';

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

  it('reads Signed callers one route per line, grouped by service port in listed order, and refuses what services.json ingress refuses', () => {
    expect(parseSignedCallers('api http POST /hooks/* tokens\n\n  api admin GET /status\napi http POST /events\n')).toEqual({ signedCallers: [
      { service: 'api', port: 'http', routes: [{ method: 'POST', path: '/hooks/*', tokens: true }, { method: 'POST', path: '/events' }] },
      { service: 'api', port: 'admin', routes: [{ method: 'GET', path: '/status' }] },
    ] });
    expect(parseSignedCallers('')).toEqual({ signedCallers: [] });
    expect(parseSignedCallers('api http POST /hooks/*\napi http TRACE /')).toEqual({ error: expect.stringContaining('Signed callers line 2: the method') });
    expect(parseSignedCallers('api http GET /a/../b')).toEqual({ error: expect.stringContaining('line 1: use an exact path') });
    expect(parseSignedCallers('api http GET / always')).toEqual({ error: expect.stringContaining('line 1: write <service> <port> <METHOD> <path>') });
    expect(parseSignedCallers('API http GET /')).toEqual({ error: expect.stringContaining('lowercase DNS labels') });
    const parsed = parseSignedCallers('web http GET /health tokens');
    if ('error' in parsed) throw new Error(parsed.error);
    expect(signedCallerLines(parsed)).toEqual(['web http GET /health tokens']);
    expect(EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), signedCallers: [...parsed.signedCallers, ...parsed.signedCallers] }).success).toBe(false);
  });

  it('re-applies the signed-caller routes a proposal adds and removes, and diffs them after origins', () => {
    const routes = (text: string) => { const parsed = parseSignedCallers(text); if ('error' in parsed) throw new Error(parsed.error); return parsed.signedCallers; };
    const base = { ...snapshot('# A'), signedCallers: routes('api http POST /hooks/*') };
    const proposal = { ...snapshot('# A'), signedCallers: routes('api http POST /hooks/* tokens\napi admin GET /status') };
    const current = { ...snapshot('# A'), signedCallers: routes('api http POST /hooks/*\nweb http GET /') };
    expect(signedCallerLines(rebase(base, proposal, current) ?? snapshot(''))).toEqual(['web http GET /', 'api http POST /hooks/* tokens', 'api admin GET /status']);
    expect(rebase(base, snapshot('# A'), current)).toEqual({ ...snapshot('# A'), signedCallers: routes('web http GET /') });
    expect(revisionDiff(base, proposal)).toEqual(['+ Signed caller: api http POST /hooks/* tokens', '+ Signed caller: api admin GET /status', '- Signed caller: api http POST /hooks/*']);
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

  describe('variants', () => {
    const withVariants = (instructions: string, variants: EnvironmentSnapshot['variants']): EnvironmentSnapshot => ({ ...snapshot(instructions), variants });

    it('accepts the sections, drops empty ones, and refuses a section over 32 KiB by its name', () => {
      const parsed = EnvironmentSnapshotSchema.parse({ ...snapshot('# A'), variants: { project: 'Triage first.', workspace: '', phases: { ship: 'Tag it.', plan: '' } } });
      expect(parsed.variants).toEqual({ project: 'Triage first.', phases: { ship: 'Tag it.' } });
      expect(EnvironmentSnapshotSchema.parse({ ...snapshot('# A'), variants: { workspace: '', phases: {} } }).variants).toBeUndefined();
      const tooLong = EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), variants: { phases: { review: 'x'.repeat(33 * 1024) } } });
      expect(tooLong.success).toBe(false);
      expect(tooLong.error?.issues[0]?.message).toBe('The Phase: Review section is at most 32 KiB');
      expect(EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), variants: { phases: { review: 'x'.repeat(32 * 1024) } } }).success).toBe(true);
      expect(EnvironmentSnapshotSchema.safeParse({ ...snapshot('# A'), variants: { design: 'x' } }).success).toBe(false);
    });

    it('re-applies a variant hunk against a current revision whose section changed elsewhere', () => {
      const base = withVariants('# A', { workspace: lines('Use bun.', '', 'Small commits.') });
      const proposal = withVariants('# A', { workspace: lines('Use bun test.', '', 'Small commits.'), phases: { ship: 'Tag the release.' } });
      const current = withVariants(lines('# A', 'More base.'), { workspace: lines('Intro.', 'Use bun.', '', 'Small commits, signed.') });
      expect(rebase(base, proposal, current)).toEqual(withVariants(lines('# A', 'More base.'), { workspace: lines('Intro.', 'Use bun test.', '', 'Small commits, signed.'), phases: { ship: 'Tag the release.' } }));
    });

    it('refuses a proposal whose variant lines are gone, whatever the other sections hold', () => {
      const base = withVariants('# A', { project: 'Triage daily.', workspace: 'Use bun.' });
      const proposal = withVariants(lines('# A', 'Added.'), { project: 'Triage hourly.', workspace: 'Use bun.' });
      expect(rebase(base, proposal, withVariants('# A', { project: 'Triage weekly.', workspace: 'Use bun.' }))).toBeNull();
      expect(rebase(base, proposal, withVariants('# A', { project: 'Triage daily.', workspace: 'Use npm.' }))).toEqual(withVariants(lines('# A', 'Added.'), { project: 'Triage hourly.', workspace: 'Use npm.' }));
    });

    it('labels each changed section in the diff, after Base and before the lists', () => {
      const before = withVariants('# A', { project: 'Triage daily.' });
      const after = { ...withVariants(lines('# A', 'B'), { phases: { ship: 'Tag it.' } }), profiles: ['node'] };
      expect(revisionDiff(before, after)).toEqual(['  # A', '+ B', '@ Project agent only', '- Triage daily.', '@ Phase: Ship', '+ Tag it.', '+ Machine profile: node']);
      expect(revisionDiff(before, withVariants('# A', { project: 'Triage daily.', workspace: 'W' }))).toEqual(['@ Workspace agents only', '+ W']);
    });

    it('requires the heading in Base only, names the section of a secret, and counts section changes', () => {
      expect(snapshotError(withVariants('# A', { workspace: 'No heading here.' }), null)).toBeNull();
      expect(snapshotError(withVariants('Plain.', { workspace: '# Heading' }), null)).toContain('Start with a heading');
      const stripeLike = ['sk', 'live', 'abcdefgh1234'].join('_');
      expect(snapshotError(withVariants('# A', { phases: { code: lines('Fine.', `Key ${stripeLike}`) } }), null)).toStartWith('Phase: Code section, line 2 looks like a secret value (sk_live_abcd…)');
      expect(snapshotError(withVariants('# A', { project: 'P' }), snapshot('# A'))).toBeNull();
      expect(snapshotError(withVariants('# A', { project: 'P' }), withVariants('# A', { project: 'P' }))).toBe('Nothing changed yet.');
    });
  });
});
