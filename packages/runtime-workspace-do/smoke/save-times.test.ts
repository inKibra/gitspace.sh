import { expect, test } from 'bun:test';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { SaveTimes, type SaveSpeed } from '../src/save-times.js';

/** Save times on a clock and timers the test moves. `pass` lets time go by with the thread free, so timers run when they
 * are due; `busy` lets it go by with the thread taken, so they run late. */
function bed() {
  const database = new Database(':memory:');
  const exec = (query: string, ...bindings: SQLQueryBindings[]) => {
    const rows = database.query(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0] };
  };
  const sql: SqlStorage = Object.assign(Object.create(null), { exec });
  let now = Date.parse('2026-12-27T08:00:00.000Z');
  let timers: { at: number; run: () => void }[] = [];
  const fire = () => {
    const ready = timers.filter(timer => timer.at <= now);
    timers = timers.filter(timer => timer.at > now);
    for (const timer of ready) timer.run();
  };
  const running: string[] = [], reports: SaveSpeed[] = [];
  const times = new SaveTimes({
    sql, now: () => now, others: () => running, report: speed => { reports.push(speed); },
    later: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => { timers = timers.filter(item => item !== timer); };
    },
  });
  return {
    times, running, reports, timers: () => timers.length,
    pass(ms: number) { for (const end = now + ms; now < end;) { now = Math.min(end, ...timers.map(timer => Math.max(timer.at, now + 1))); fire(); } },
    busy(ms: number) { now += ms; fire(); },
    /** One call to Artifacts that answers after `ms`. */
    async asks(clock: { waiting<T>(call: () => Promise<T>): Promise<T> }, ms: number) {
      const answer = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
      const call = clock.waiting(() => { asked.resolve(); return answer.promise; });
      fire();
      await asked.promise;
      this.pass(ms);
      answer.resolve();
      await call;
    },
    saves(count: number, ms: number) { for (let at = 0; at < count; at++) { const clock = times.begin('machine'); this.pass(ms); clock.end(true); } },
  };
}

test('a step tells waiting for Artifacts, a busy thread and other work apart', async () => {
  const space = bed(), clock = space.times.begin('machine');
  await space.asks(clock, 700); space.pass(50);
  clock.mark('only Artifacts');
  space.busy(900);
  clock.mark('only its own work');
  space.running.push('code search');
  space.pass(300);
  space.running.length = 0;
  space.pass(200);
  clock.mark('only another object');
  clock.end(true);
  expect(space.times.list()).toEqual([{
    at: '2026-12-27T08:00:00.000Z', by: 'machine', ok: true, totalMs: 2_150,
    steps: [
      { step: 'only Artifacts', ms: 750, artifacts: 700, blocked: 0, others: {} },
      { step: 'only its own work', ms: 900, artifacts: 0, blocked: expect.any(Number), others: {} },
      { step: 'only another object', ms: 500, artifacts: 0, blocked: 0, others: { 'code search': 300 } },
    ],
  }]);
  // The timer was due within the first 100 ms of the 900 the thread was taken.
  const blocked = space.times.list()[0]?.steps[1]?.blocked ?? 0;
  expect(blocked).toBeGreaterThanOrEqual(800);
  expect(blocked).toBeLessThanOrEqual(900);
});

test('what the save computed before a call is not counted as waiting for the answer, and calls side by side count once', async () => {
  const space = bed(), clock = space.times.begin('machine');
  const answers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const calls = answers.map(answer => clock.waiting(() => answer.promise));
  // The thread computes for 400 ms before the runtime can send them.
  space.busy(400);
  await Promise.resolve(); await Promise.resolve();
  space.pass(300); answers[0]!.resolve(); await calls[0];
  space.pass(200); answers[1]!.resolve(); await calls[1];
  clock.mark('verify');
  clock.end(true);
  expect(space.times.list()[0]?.steps[0]).toMatchObject({ ms: 900, artifacts: 500 });
});

test('a call that goes on into the next step counts in both', async () => {
  const space = bed(), clock = space.times.begin('machine'), answer = Promise.withResolvers<void>();
  const call = clock.waiting(() => answer.promise);
  space.busy(0);
  await Promise.resolve(); await Promise.resolve();
  space.pass(200); clock.mark('first');
  space.pass(300); answer.resolve(); await call;
  clock.mark('second'); clock.end(true);
  expect(space.times.list()[0]?.steps.map(step => step.artifacts)).toEqual([200, 300]);
});

test('the last 50 saves are kept, newest first, and no timer outlives its save', () => {
  const space = bed();
  for (let at = 1; at <= 53; at++) { const clock = space.times.begin(at % 2 ? 'machine' : 'agent'); space.pass(at); clock.end(at !== 53); }
  const forgotten = space.times.begin('agent'); space.pass(10); forgotten.discard();
  const kept = space.times.list();
  expect(kept.map(save => save.totalMs)).toEqual(Array.from({ length: 50 }, (_, at) => 53 - at));
  expect(kept[0]).toMatchObject({ by: 'machine', ok: false });
  expect(space.timers()).toBe(0);
});

test('a save counts from when it began, also before the clock was made', () => {
  const space = bed(), started = Date.parse('2026-12-27T08:00:00.000Z');
  space.pass(2_000);
  const clock = space.times.begin('machine', started);
  clock.mark('openRuntime'); clock.end(true);
  expect(space.times.list()[0]).toMatchObject({ at: '2026-12-27T08:00:00.000Z', totalMs: 2_000, steps: [{ step: 'openRuntime', ms: 2_000 }] });
});

test('the team hears when saves turn slow and quick again at once, and otherwise every 15 minutes', () => {
  const space = bed();
  space.saves(1, 1_000);
  expect(space.reports.map(({ slow, medianMs }) => ({ slow, medianMs }))).toEqual([{ slow: false, medianMs: 1_000 }]);
  space.saves(10, 1_000);
  expect(space.reports).toHaveLength(1);
  // One slow save among quick ones is no slow workspace.
  space.saves(2, 24_000);
  expect(space.reports).toHaveLength(1);
  space.saves(1, 24_000);
  expect(space.reports.at(-1)).toMatchObject({ slow: true, medianMs: 24_000, slowestMs: 24_000, saves: 5 });
  space.saves(3, 1_000);
  expect(space.reports.at(-1)).toMatchObject({ slow: false, medianMs: 1_000 });
  expect(space.reports).toHaveLength(3);
  space.pass(15 * 60_000); space.saves(1, 1_000);
  expect(space.reports).toHaveLength(4);
});
