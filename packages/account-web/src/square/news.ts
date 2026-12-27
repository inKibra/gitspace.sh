// What's new, for the square. Whoever changes something a person notices adds one sentence here, in the same change: it is
// new to them until they saw it. The newest first. `at`: when it was written; an entry goes once it is a month old.
// `action`: only for who may do that in the team.
import type { AccountAction } from '@gitspace/protocol/teams';

export interface News { at: string; text: string; action?: AccountAction }

export const NEWS: readonly News[] = [
  { at: '2026-12-28T00:00:00.000Z', text: 'The Board is by phase, says what each workspace needs from you, and you can pin one beside the project’s agent.' },
  { at: '2026-12-27T23:59:00.000Z', text: 'The Inbox has everything that waits for you, and you deal with it there.' },
  { at: '2026-12-27T23:58:00.000Z', text: 'Cmd+K finds a workspace by what it was about. Tab turns it into a chat with GitSpace.' },
  { at: '2026-12-27T23:57:00.000Z', text: 'Apps can start, message and move workspaces, and run your scripts.' },
  { at: '2026-12-27T23:56:00.000Z', text: 'Sign in to AWS with the code from your phone, once for all your workspaces.' },
  { at: '2026-12-27T22:00:00.000Z', text: 'This square: what you can set up, news and tips.' },
  { at: '2026-12-27T21:00:00.000Z', text: 'A workspace’s app is the first tab of its Inspector.' },
  { at: '2026-12-27T18:00:00.000Z', text: 'Undoing an archive brings its computers and services back.' },
  { at: '2026-12-26T20:00:00.000Z', text: 'Comment on pictures, videos, PDFs and the lines of files.' },
];
