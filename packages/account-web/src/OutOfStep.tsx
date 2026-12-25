import type { RuntimeOutOfStep } from '@gitspace/protocol-runtime';

const SYNC_NOW = 'Press Sync now on its card in the workspace’s Environment tab.';

/** What a sync failure means and what to do about it, by the machine's own words for it: Git's, or GitSpace's. */
const CAUSES: readonly { pattern: RegExp; why: string; action: string }[] = [
  { pattern: /\bunmerged\b/u, why: 'A merge there is not finished.', action: 'Finish or abort the merge on that machine.' },
  { pattern: /HEAD must name a branch|HEAD is not a symbolic ref/u, why: 'It has a single commit checked out instead of a branch.', action: 'Check out a branch on that machine.' },
  { pattern: /incompatible with Artifacts/u, why: 'A file there is over 32 MB, the most GitSpace stores in Git.', action: 'Track that file with Git LFS, or take it out of the workspace.' },
  { pattern: /No space left/u, why: 'Its disk is full.', action: `Free some space on it. ${SYNC_NOW}` },
  // A machine on a release before 2026-12-25 with several shallow boundaries.
  { pattern: /Could not read [0-9a-f]{40}/u, why: 'It holds only part of the project’s history, and the GitSpace release on it cannot send from that.', action: 'Update GitSpace on that machine; it then syncs by itself.' },
  { pattern: /patch failed|patch does not apply|already exists in working directory|with unsent (?:changes|files) here|beyond a symbolic link|would be overwritten|not uptodate|changed during reconciliation/u,
    why: 'Files there are not as the last sync left them, so the workspace’s newer version cannot be put over them.', action: `${SYNC_NOW} If that fails too, ask the agent to discard this machine’s changes: they are backed up first, and it then takes the workspace’s version.` },
  { pattern: /timed out|took longer than|did not (?:commit|answer)|internal error|HTTP 5\d\d|returned error: 5\d\d|Could not resolve host|Failed to connect|unable to access/iu,
    why: 'The cloud could not be reached, or did not answer in time.', action: SYNC_NOW },
];

/** A machine out of step with a workspace, in plain words. */
export function explainOutOfStep(machine: string, { direction, message }: Pick<RuntimeOutOfStep, 'direction' | 'message'>): { what: string; why: string; action: string } {
  const what = direction === 'receiving' ? `${machine} is out of step: it does not have the workspace’s latest changes, and commands there run on older files.`
    : direction === 'sending' ? `${machine} is out of step: changes made there do not reach the workspace.`
      : `${machine} is out of step: its copy of the workspace fails to sync.`;
  const cause = CAUSES.find(({ pattern }) => pattern.test(message));
  return { what, why: cause?.why ?? 'It reported an error GitSpace cannot explain further.', action: cause?.action ?? `${SYNC_NOW} If that fails too, show the agent what the machine reported.` };
}

/** Which machine is out of step, since when, why, and what to do; the machine's own words behind a line of their own. */
export function OutOfStepNotice({ machine, state }: { machine: string; state: RuntimeOutOfStep }) {
  const { what, why, action } = explainOutOfStep(machine, state);
  return <div role="status" aria-label={`${machine} is out of step`} className="flex flex-col gap-1 break-words text-caption">
    <p className="font-medium text-warning">{what}</p>
    <p className="tabular-nums text-muted-foreground">Since {new Date(state.since).toLocaleString()}. {why}</p>
    <p>{action}</p>
    <details>
      <summary className="cursor-pointer text-muted-foreground">What the machine reported</summary>
      <code className="whitespace-pre-wrap break-words font-mono">{state.message}</code>
    </details>
  </div>;
}
