// What's new, for the square. Whoever changes something a person notices adds one sentence here, in the same change: it is
// new to them until they saw it. The newest first. `at`: when it was written; an entry goes once it is a month old.
// `action`: only for who may do that in the team.
import type { AccountAction } from '@gitspace/protocol/teams';

export interface News { at: string; text: string; action?: AccountAction }

export const NEWS: readonly News[] = [
  { at: '2026-12-28T00:00:00.000Z', text: 'The Board is by phase. Pin a workspace beside its project’s agent.' },
  { at: '2026-12-27T23:59:00.000Z', text: 'The Inbox has all that waits for you.' },
  { at: '2026-12-27T23:58:00.000Z', text: 'Cmd+K, then Tab: chat with GitSpace.' },
  { at: '2026-12-27T23:57:00.000Z', text: 'Apps can act and run your scripts.' },
  { at: '2026-12-27T23:56:00.000Z', text: 'Sign in to AWS with your phone’s code.' },
];
