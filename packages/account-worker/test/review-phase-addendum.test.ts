import { describe, expect, it } from 'vitest';
import { phaseAddendum } from '../src/runtime-services.js';

describe('phaseAddendum', () => {
  it('adds default Review-phase evidence, advisory impl quality, preview-label collection, and verdict guidance', () => {
    const text = phaseAddendum('review', 'Always check migrations.');
    expect(text).toContain('Phase: Review.');
    expect(text).toContain('behaviour evidence, not code size');
    expect(text).toContain('preview* labels');
    expect(text).toContain('record the observed testing evidence in the PR body');
    expect(text).toContain('advisory implementation quality');
    expect(text).toContain('Verdict: <ready to merge | request changes>');
    expect(text).toContain('Always check migrations.');
  });

  it('keeps Plan and Code addenda unchanged', () => {
    expect(phaseAddendum('plan', undefined)).toContain('plan mode');
    expect(phaseAddendum('code', undefined)).not.toContain('preview* labels');
  });
});
