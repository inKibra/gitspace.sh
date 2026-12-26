import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { ACCOUNT_WAIT_EVENT, untilAnswered } from '../src/account-wait.js';
import { CloudSpaceCheckpointAuthority } from '../src/cloud-space-authority.js';

const QUICK = { firstMs: 1, maxMs: 4, answerMs: 50 };
type Answer = () => Response | Promise<Response>;
const refusal = (status: number, code: string, message: string): Answer => () => Response.json({ status: 'error', error: { code, message } }, { status });
const definitions: Answer = () => Response.json({ status: 'ok', value: [{ id: 'oven-mac' }] });
const unreachable = (code: string): Answer => () => { throw Object.assign(new TypeError(code), { code }); };

/** A machine that asks for its definition as it starts, of an account that gives `answers` in turn, the last for good. */
function starting(...answers: Answer[]) {
  let asks = 0;
  const authority = new CloudSpaceCheckpointAuthority({
    baseUrl: 'https://control.example', userId: 'user-a', machineId: 'oven-mac', signingPrivateKey: new Uint8Array(32).fill(5),
    fetcher: Object.assign(async () => (answers[Math.min(asks++, answers.length - 1)] ?? definitions)(), { preconnect: () => undefined }),
  });
  return { start: () => untilAnswered('its own definition', () => authority.listMachineDefinitions(), QUICK), asks: () => asks };
}

const said = spyOn(console, 'info');
afterEach(() => { said.mockClear(); });
const waits = () => said.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(ACCOUNT_WAIT_EVENT)).map((line): unknown => JSON.parse(line));

describe('a machine that starts', () => {
  it.each<[string, Answer]>([
    ['an object still runs the release before', refusal(503, 'RELEASE_UPDATING', 'GitSpace is finishing an update. Try again in a minute.')],
    ['a release up to rc.130 says so', refusal(400, 'BAD_REQUEST', 'GitSpace is finishing an update. Try again in a minute.')],
    ['the account fails', refusal(500, 'INTERNAL', 'Something broke')],
    ['the edge in front of it answers a page', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['it is asked too often', refusal(429, 'RATE_LIMITED', 'Slow down')],
    ['nothing listens', unreachable('ECONNREFUSED')],
    ['the connection breaks', unreachable('ECONNRESET')],
    ['the computer has no network yet', unreachable('ENOTFOUND')],
    ['the request times out', () => { throw new DOMException('The operation timed out.', 'TimeoutError'); }],
    ['no answer comes', () => new Promise<Response>(() => {})],
  ])('asks again until it is answered when %s', async (_why, failure) => {
    const { start, asks } = starting(failure, failure, failure, definitions);
    expect((await start()).map((machine) => machine.id)).toEqual(['oven-mac']);
    expect(asks()).toBe(4);
    // Its host reads that it waits, and how long: longer each time, and no longer than the most.
    expect(waits()).toMatchObject([1, 2, 4].map((againInMs) => ({ event: ACCOUNT_WAIT_EVENT, what: 'its own definition', againInMs })));
  });

  it.each<[string, Answer]>([
    ['its key is no longer good', refusal(401, 'UNAUTHORIZED', 'Device credential was revoked')],
    ['it is not one of the team’s machines', refusal(403, 'MACHINE_ACCESS_DENIED', 'This computer is not one of the team’s machines.')],
    ['its request is wrong', refusal(400, 'BAD_REQUEST', 'Invalid input')],
  ])('ends at once when %s', async (_why, answer) => {
    const { start, asks } = starting(answer, definitions);
    await expect(start()).rejects.toThrow();
    expect(asks()).toBe(1);
    expect(waits()).toEqual([]);
  });

  it('ends at once when something of its own fails', async () => {
    await expect(untilAnswered('the Git identity', async () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }, QUICK)).rejects.toThrow('no space left');
  });
});
