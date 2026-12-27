import { describe, expect, it } from 'vitest';
import { compareCloudHistory, forwardPosition, walkCloudHistory } from '../src/cloud-stack-status.js';

function history(entries: { hash: string; parents: string[]; committedAt: number }[]) {
  const commits = new Map(entries.map(entry => [entry.hash, {
    ...entry, treeHash: 'f'.repeat(40), message: '',
    author: { name: 'Fixture', email: 'f@example.invalid' }, committer: { name: 'Fixture', email: 'f@example.invalid' }, authoredAt: entry.committedAt,
  } satisfies ArtifactsCommitMetadata]));
  return {
    async readCommit(_repository: string, hash: string) { return commits.get(hash) ?? null; },
    async log(_repository: string, hash: string, limit = 50) {
      if (!commits.has(hash)) throw new Error('Missing log root');
      const page: ArtifactsCommitMetadata[] = [];
      let next: string | undefined = hash;
      while (next && page.length < limit) {
        const commit = commits.get(next);
        if (!commit) break;
        page.push(commit);
        next = commit.parents[0];
      }
      return page;
    },
  };
}

const tip = (head: string) => ({ head, repositories: ['workspace'] });

describe('cloud history comparisons at shallow boundaries', () => {
  it('computes the exact position above a shared boundary without requiring its absent parent', async () => {
    const code = history([
      { hash: 'base', parents: ['absent'], committedAt: 1 },
      { hash: 'parent', parents: ['base'], committedAt: 2 },
      { hash: 'child', parents: ['base'], committedAt: 3 },
    ]);
    expect(await compareCloudHistory(code, tip('parent'), tip('child'))).toMatchObject({ complete: true, bases: ['base'], missing: [], leftAhead: 1, rightAhead: 1 });
    expect(await compareCloudHistory(code, tip('base'), tip('parent'))).toMatchObject({ complete: true, bases: ['base'], missing: [], leftAhead: 0, rightAhead: 1 });
  });

  it('does not turn a shared missing ancestor into a merge base or prove histories unrelated', async () => {
    const code = history([
      { hash: 'left', parents: ['absent'], committedAt: 2 },
      { hash: 'right', parents: ['absent'], committedAt: 3 },
    ]);
    expect(await compareCloudHistory(code, tip('left'), tip('right'))).toMatchObject({ complete: false, bases: [], missing: ['absent'], leftAhead: null, rightAhead: null });
    await expect(compareCloudHistory(code, tip('absent'), tip('right'))).rejects.toThrow('missing');
  });

  it('searches merge parents rather than declaring first-parent histories unrelated', async () => {
    const code = history([
      { hash: 'base', parents: ['absent'], committedAt: 1 },
      { hash: 'other', parents: [], committedAt: 2 },
      { hash: 'topic', parents: ['base'], committedAt: 3 },
      { hash: 'merge', parents: ['other', 'topic'], committedAt: 4 },
    ]);
    const comparison = await compareCloudHistory(code, tip('topic'), tip('merge'));
    expect(comparison.bases).toEqual(['topic']);
    expect(comparison.leftAhead).toBe(0);
    expect(comparison.complete).toBe(true);
  });

  it('can prove separation only when both traversed histories are complete', async () => {
    const code = history([
      { hash: 'left', parents: [], committedAt: 1 },
      { hash: 'right', parents: [], committedAt: 2 },
    ]);
    expect(await compareCloudHistory(code, tip('left'), tip('right'))).toMatchObject({ complete: true, bases: [], missing: [], leftAhead: 1, rightAhead: 1 });
  });

  it('names the commits a branch lacks, and none that a common commit makes irrelevant', async () => {
    const code = history([
      { hash: 'main', parents: ['older'], committedAt: 2 },
      { hash: 'cut', parents: ['lost', 'main'], committedAt: 5 },
      { hash: 'head', parents: ['cut'], committedAt: 6 },
    ]);
    expect(await compareCloudHistory(code, tip('head'), tip('main'))).toMatchObject({ complete: false, missing: ['lost'] });
  });

  it('knows a branch with a root of its own without reading the other side to its first commit', async () => {
    const day = 86_400;
    const main = Array.from({ length: 9_000 }, (_, at) => ({ hash: `main-${at}`, parents: at ? [`main-${at - 1}`] : [], committedAt: at * day }));
    const code = history([...main, { hash: 'root', parents: [], committedAt: 8_990 * day }, { hash: 'began', parents: ['root'], committedAt: 8_991 * day }, { hash: 'head', parents: ['began'], committedAt: 8_999 * day }]);
    const comparison = await compareCloudHistory(code, tip('head'), tip('main-8999'));
    expect(comparison).toMatchObject({ complete: true, bases: [], missing: [], leftAhead: 3, rightAhead: null });
    expect([comparison.holds('began'), comparison.holds('main-8999')]).toEqual([true, false]);
  });

  it('counts what some tip of one side reaches and no tip of the other does, as a rewritten base branch is counted', async () => {
    // The copy at `copy` and a base checkout one commit past it; origin was last seen at `seen` and rewrote to `origin`.
    const code = history([
      { hash: 'root', parents: [], committedAt: 1 },
      { hash: 'seen', parents: ['root'], committedAt: 2 },
      { hash: 'copy', parents: ['seen'], committedAt: 3 },
      { hash: 'checkout', parents: ['copy'], committedAt: 4 },
      { hash: 'new', parents: ['root'], committedAt: 5 },
      { hash: 'origin', parents: ['new'], committedAt: 6 },
    ]);
    expect(await walkCloudHistory(code, [tip('copy')], [tip('origin')])).toMatchObject({ complete: true, leftAhead: 2, rightAhead: 2 });
    expect(await walkCloudHistory(code, [tip('copy'), tip('checkout')], [tip('origin'), tip('seen')])).toMatchObject({ complete: true, leftAhead: 2, rightAhead: 2 });
  });

  it('proves a busy branch moved forward when more merged commits than the full walk reads lie between its tips', async () => {
    // `old`, then 3,000 merges into the branch, each bringing one side commit: 6,000 commits between the tips.
    const entries: { hash: string; parents: string[]; committedAt: number }[] = [{ hash: 'old', parents: ['absent'], committedAt: 1 }];
    let previous = 'old';
    for (let index = 0; index < 3_000; index++) {
      entries.push({ hash: `side-${index}`, parents: [previous], committedAt: 2 + index * 2 });
      entries.push({ hash: `merge-${index}`, parents: [previous, `side-${index}`], committedAt: 3 + index * 2 });
      previous = `merge-${index}`;
    }
    const code = history(entries);
    expect(await forwardPosition(code, ['project'], 'old', previous)).toEqual({ kind: 'forward' });
    expect(await forwardPosition(code, ['project'], previous, 'old')).toEqual({ kind: 'holds' });
  });
});
