import type { ChangeGuideView } from '@gitspace/protocol';

/** The sections `reviewerId` marked read in this revision of the guide, at its head commit; what they read of an earlier
 * one does not count. */
export function readSections(guide: Pick<ChangeGuideView, 'revision' | 'headCommit' | 'reviewerStates'>, reviewerId: string): ReadonlySet<string> {
  const reviewer = guide.reviewerStates.find((state) => state.reviewerId === reviewerId);
  return new Set(reviewer?.revision === guide.revision && reviewer.headCommit === guide.headCommit ? reviewer.readSectionIds : []);
}
