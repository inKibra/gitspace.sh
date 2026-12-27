// What's new, for the square. Whoever changes something a person notices adds one sentence here, in the same change: it is
// new to them until they saw it. The newest first. `at`: when it was written; an entry goes once it is a month old.
// `action`: only for who may do that in the team.
import type { AccountAction } from '@gitspace/protocol/teams';

export interface News { at: string; text: string; action?: AccountAction }

export const NEWS: readonly News[] = [
  { at: '2026-12-27T22:00:00.000Z', text: 'This square: what you can set up, news and tips.' },
  { at: '2026-12-27T21:00:00.000Z', text: 'A workspace’s app is the first tab of its Inspector.' },
  { at: '2026-12-27T18:00:00.000Z', text: 'Undoing an archive brings its computers and services back.' },
  { at: '2026-12-26T20:00:00.000Z', text: 'Comment on pictures, videos, PDFs and the lines of files.' },
];
