// Completes, in the cloud, the history of a branch that reached it without: releases up to rc.145 sent a rewritten
// branch's last commit alone when it held several new ones. A computer that has the commits sends them by itself.
import type { Database } from 'bun:sqlite';
import { runGit } from './git-command.js';

/** Rounds of asking and sending for one head: a branch can have been cut off several times, each below the last. */
const ROUNDS = 5;
/** Times one head is asked about while the account's answer or the sending fails. */
const ATTEMPTS = 3;

export interface CheckoutHistory {
  /** The checkout's key in the snapshot journal, and its folder. */
  key: string;
  root: string;
  /** The branch's last commit the cloud has saved. */
  head: string;
  /** The commits of `head`'s history the cloud lacks. */
  missing(): Promise<readonly string[]>;
  send(missing: readonly string[]): Promise<'sent' | 'absent' | 'refused'>;
}

/** Checks one checkout after another: the account takes up to seconds for an answer, and after an update every computer
 * checks all it has. A head known to be whole is remembered in `database`, and so is one that grew from it, since a
 * branch that only grows is sent whole. One that could not be completed is asked about again when this process starts
 * anew. */
export function createHistoryRepairs(database: Database, signal: AbortSignal) {
  database.exec('CREATE TABLE IF NOT EXISTS whole_history (attachment TEXT PRIMARY KEY, head TEXT NOT NULL)');
  const tried = new Map<string, { head: string; attempts: number }>();
  let line: Promise<void> = Promise.resolve();
  const whole = (key: string, head: string): void => { database.query('INSERT INTO whole_history (attachment, head) VALUES (?, ?) ON CONFLICT (attachment) DO UPDATE SET head=excluded.head').run(key, head); };
  const repair = async ({ key, root, head, missing, send }: CheckoutHistory): Promise<void> => {
    const before = tried.get(key), attempts = before?.head === head ? before.attempts : 0;
    if (attempts >= ATTEMPTS) return;
    const known = database.query<{ head: string }, [string]>('SELECT head FROM whole_history WHERE attachment=?').get(key)?.head;
    if (known === head) return;
    // Git may have dropped a commit rewritten long ago: then the head did not grow from it.
    if (known !== undefined && await runGit(root, ['merge-base', '--is-ancestor', known, head], { signal }).then(() => true, () => false)) { whole(key, head); return; }
    tried.set(key, { head, attempts: attempts + 1 });
    for (let round = 0; round < ROUNDS; round++) {
      const lacking = await missing();
      if (!lacking.length) { whole(key, head); return; }
      const outcome = await send(lacking);
      console.info(JSON.stringify({ event: 'missing_history', checkout: root, head, commits: lacking.length, outcome }));
      if (outcome !== 'sent') { tried.set(key, { head, attempts: ATTEMPTS }); return; }
    }
  };
  return {
    /** Never waited for, and never a reason for anything to fail. `current` is read when its turn comes. */
    check(current: () => CheckoutHistory | null): Promise<void> {
      line = line.then(async () => {
        const checkout = signal.aborted ? null : current();
        if (checkout) await repair(checkout);
      }).catch((error: unknown) => { if (!signal.aborted) console.warn(JSON.stringify({ event: 'missing_history_failed', message: error instanceof Error ? error.message : String(error) })); });
      return line;
    },
  };
}
