import { describe, expect, it } from 'bun:test';
import { extractReviewVerdict, extractVerdictDetail, REVIEW_VERDICT_CHARACTERS } from '../src/review-verdict.js';

describe('extractReviewVerdict', () => {
  it('extracts an explicit Verdict: line from a long review reply', () => {
    const findings = 'Finding 1: '.concat('a'.repeat(350), '\n\nFinding 2: fix the retry backoff.\n\n**Verdict:** Needs changes — fix retry backoff before merging.');
    expect(extractReviewVerdict(findings)).toBe('Needs changes — fix retry backoff before merging.');
  });

  it('extracts the first prose line after a Verdict heading', () => {
    const reply = [
      'Reviewed the diff and callers.',
      '',
      '## Verdict',
      '',
      'Ready to merge; no blocking findings.',
    ].join('\n');
    expect(extractReviewVerdict(reply)).toBe('Ready to merge; no blocking findings.');
  });

  it('handles bold wrapping the whole Verdict line or the verdict value', () => {
    expect(extractReviewVerdict('Checked everything.\n\n**Verdict: Ready to ship.**')).toBe('Ready to ship.');
    expect(extractReviewVerdict('Checked everything.\n\nVerdict: **Ready to ship**.')).toBe('Ready to ship.');
    expect(extractReviewVerdict('Checked everything.\n\nVerdict: **Ready** — fix **foo**.')).toBe('Ready — fix foo.');
  });

  it('falls back to the final prose line when no Verdict label is present', () => {
    const reply = [
      '### Findings',
      `- Major: ${'x'.repeat(320)}`,
      '',
      'Ready once the null check in auth.ts is added.',
    ].join('\n');
    expect(extractReviewVerdict(reply)).toBe('Ready once the null check in auth.ts is added.');
  });

  it('ignores trailing fenced code or UI blocks', () => {
    const reply = [
      'Verdict: Ready to merge.',
      '',
      '```gitspace-ui Stats',
      '{"tiles":[{"label":"Findings","value":"0"}]}',
      '```',
    ].join('\n');
    expect(extractReviewVerdict(reply)).toBe('Ready to merge.');
  });

  it('bounds overly long verdicts to REVIEW_VERDICT_CHARACTERS', () => {
    const long = `Verdict: ${'w'.repeat(REVIEW_VERDICT_CHARACTERS + 50)}`;
    const verdict = extractReviewVerdict(long);
    expect(verdict).not.toBeNull();
    expect(verdict!.length).toBe(REVIEW_VERDICT_CHARACTERS);
    expect(verdict!.endsWith('…')).toBe(true);
  });

  it('returns null for empty or fence-only replies', () => {
    expect(extractReviewVerdict('')).toBeNull();
    expect(extractReviewVerdict('   \n---\n  ')).toBeNull();
    expect(extractReviewVerdict('```ts\nconst x = 1;\n```')).toBeNull();
  });

  it('distinguishes explicit Verdict lines from fallback closing lines in extractVerdictDetail', () => {
    const commitTied = 'Reviewed 12 files.\n\nVerdict: ready to merge (a1b2c3d) — 0 blockers, 0 major, 1 minor · Impl: Holistic (advisory) · Evidence: Good';
    expect(extractVerdictDetail(commitTied)).toEqual({
      verdict: 'ready to merge (a1b2c3d) — 0 blockers, 0 major, 1 minor · Impl: Holistic (advisory) · Evidence: Good',
      explicit: true,
    });
    expect(extractVerdictDetail('Updated the retry helper.\nAll tests pass now.')).toEqual({
      verdict: 'All tests pass now.',
      explicit: false,
    });
    expect(extractVerdictDetail('Findings above.\n\n`Verdict: ready to merge (a1b2c3d) — 0 blockers · Impl: Holistic (advisory) · Evidence: Good`')).toEqual({
      verdict: 'ready to merge (a1b2c3d) — 0 blockers · Impl: Holistic (advisory) · Evidence: Good',
      explicit: true,
    });
  });
});
