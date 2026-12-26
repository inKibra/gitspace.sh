import { accountUnanswered } from './cloud-space-authority.js';

/** The event of the line a starting machine writes each time it asks the account again. Its host reads it
 * (`waitForReady`): a machine that waits is not one that hangs. */
export const ACCOUNT_WAIT_EVENT = 'machine_waits_for_account';
/** `firstMs` before the second ask, twice as long before each next, `maxMs` at most; an ask with no answer within
 * `answerMs` counts as unanswered. */
const WAITS = { firstMs: 1_000, maxMs: 30_000, answerMs: 30_000 };

/** The answer to `ask`, which a machine cannot start without: asked again, without end, while the account does not
 * answer (`accountUnanswered`). A computer that ended its start instead stayed off until someone started it. What the
 * account refuses is thrown at once. */
export async function untilAnswered<T>(what: string, ask: () => Promise<T>, waits: Partial<typeof WAITS> = {}): Promise<T> {
  const { firstMs, maxMs, answerMs } = { ...WAITS, ...waits };
  for (let waitMs = firstMs; ; waitMs = Math.min(waitMs * 2, maxMs)) {
    const silence = Promise.withResolvers<'silent'>();
    const timer = setTimeout(() => silence.resolve('silent'), answerMs);
    let why: string;
    try {
      const answer = await Promise.race([ask().then((value) => ({ value })), silence.promise]);
      if (answer !== 'silent') return answer.value;
      why = `no answer within ${answerMs / 1000} s`;
    } catch (error) {
      if (!accountUnanswered(error)) throw error;
      why = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
    }
    console.info(JSON.stringify({ event: ACCOUNT_WAIT_EVENT, what, why: why.slice(0, 500), againInMs: waitMs }));
    await Bun.sleep(waitMs);
  }
}
