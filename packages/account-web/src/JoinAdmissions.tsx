// While an Owner or Admin has GitSpace open, their browser lets in whoever asked to join with GitHub: it signs for the
// passkey each of them made (`signJoinAdmission`), and GitSpace asks GitHub once more before they are in.
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { whyAccount } from '@gitspace/protocol/teams';
import { useEffect, useRef, useState } from 'react';
import { useLiveChanges } from './live-notices.js';
import { signJoinAdmission } from './passkeys.js';
import { rpcClient } from './rpc-client.js';
import { useViewer } from './SynchronizationProvider.js';

/** Somebody who could not be let in, such as while GitHub does not answer, is tried again after this. */
const AGAIN_MS = 60_000;

/** Signs for everybody who waits, where an Owner or Admin signed that they join (`signJoinAdmission`), and not while GitSpace
 * has nobody let in (`held`); answers whether somebody is left whom trying again may let in. */
async function letIn(): Promise<boolean> {
  const waiting = await rpcClient.team.join.waiting({});
  if (waiting.status === 'error') throw waiting.error;
  const { open, held, requests, proof } = waiting.value;
  if (!open || held || requests.length === 0) return false;
  const people = await rpcClient.people.list({});
  if (people.status === 'error') throw people.error;
  let left = false;
  for (const asked of requests) {
    const admission = await signJoinAdmission(asked, proof, people.value);
    if (admission === null) continue;
    const admitted = await rpcClient.team.join.admit({ requestId: asked.requestId, admission });
    if (admitted.status === 'ok') continue;
    left = true;
    console.error('Letting in somebody who joins with GitHub failed', admitted.error);
  }
  return left;
}

export function JoinAdmissions(): null {
  const viewer = useViewer();
  const lets = viewer !== null && whyAccount(viewer.accountRole, 'account.team') === null;
  const changes = useLiveChanges(lets ? accountLiveKey('joins') : null);
  const [round, setRound] = useState(0);
  /** One round at a time: somebody who asks during one is in the next. */
  const last = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (!lets) return;
    let live = true;
    let timer: number | undefined;
    last.current = last.current.then(async () => {
      if (!live) return;
      const left = await letIn().catch((error: unknown) => { console.error('Reading who waits to join failed', error); return true; });
      if (live && left) timer = window.setTimeout(() => setRound((now) => now + 1), AGAIN_MS);
    });
    return () => { live = false; window.clearTimeout(timer); };
  }, [lets, changes, round]);
  return null;
}
