import { z } from 'zod';

/** How many saves are kept. */
const KEPT = 50;
/** Saves are slow when the median of the newest `JUDGED` takes this long: a command waits 15 s for its save. */
const JUDGED = 5, SLOW_MS = 10_000;
/** How often the team hears how long saves take while that is neither newly slow nor newly quick. */
const REPORT_EVERY_MS = 15 * 60_000;
/** While a save runs, how often is looked at what else the workspace does and whether its thread is free. */
const LOOK_MS = 100;

/** One step of a save, in milliseconds from the end of the step before it. `artifacts`: waiting for Artifacts to answer
 * this save. `blocked`: the object's one thread was busy, with this save or other work, so nothing could go on.
 * `others`: what else the workspace was doing, each with how long it was seen. What is left of `ms` is this save's own
 * work and its waits for storage and other objects. The three overlap. */
const SaveStepSchema = z.object({ step: z.string(), ms: z.number(), artifacts: z.number(), blocked: z.number(), others: z.record(z.string(), z.number()) });
export type SaveStep = z.infer<typeof SaveStepSchema>;
/** One save of the working copy in the cloud: a machine's snapshot or a file tool's write. */
export type SaveTime = { at: string; by: 'machine' | 'agent'; ok: boolean; totalMs: number; steps: SaveStep[] };
/** How long a workspace's newest saves took, as its team's Monitoring lists it. */
export type SaveSpeed = { at: string; medianMs: number; slowestMs: number; saves: number; slow: boolean };
/** What the code that saves tells: `mark` names a step as it ends, `waiting` makes a call to Artifacts. */
export type SaveSteps = { mark(step: string): void; waiting<T>(call: () => Promise<T>): Promise<T> };
/** `end` keeps the save; `discard` forgets it (a call that saved nothing). One of them ends every clock. */
export type SaveClock = SaveSteps & { end(ok: boolean): void; discard(): void };

export type SaveTimesOptions = {
  sql: SqlStorage;
  /** The workspace's other work under way now, by name. */
  others(): string[];
  report?(speed: SaveSpeed): void;
  now?: () => number;
  /** Runs `run` after `ms`, once; the answer cancels it. */
  later?: (run: () => void, ms: number) => () => void;
};

/** The times of a workspace's last `KEPT` saves, by step. */
export class SaveTimes {
  private readonly sql: SqlStorage;
  private readonly now: () => number;
  private readonly later: (run: () => void, ms: number) => () => void;
  constructor(private readonly options: SaveTimesOptions) {
    this.sql = options.sql;
    this.now = options.now ?? Date.now;
    this.later = options.later ?? ((run, ms) => { const timer = setTimeout(run, ms); return () => { clearTimeout(timer); }; });
    this.sql.exec('CREATE TABLE IF NOT EXISTS runtime_save_times(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by_machine INTEGER NOT NULL, ok INTEGER NOT NULL, total_ms INTEGER NOT NULL, steps TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS runtime_save_report(singleton INTEGER PRIMARY KEY CHECK(singleton=1), at INTEGER NOT NULL, slow INTEGER NOT NULL)');
  }

  /** `started`: when the save began, if that was before this call. */
  begin(by: SaveTime['by'], started = this.now()): SaveClock {
    const steps: SaveStep[] = [];
    let last = started, looked = started, inFlight = 0, askedAt = 0, artifacts = 0, blocked = 0, others: Record<string, number> = {};
    let due = this.now() + LOOK_MS;
    let stop = (): void => undefined;
    const look = (): number => {
      const now = this.now();
      if (now > looked) for (const name of new Set(this.options.others())) others[name] = (others[name] ?? 0) + now - looked;
      looked = now;
      // The timer should have run by now: the thread was not free for it.
      if (now > due) { blocked += now - due; due = now; }
      return now;
    };
    const watch = () => {
      due = this.now() + LOOK_MS;
      stop = this.later(() => { look(); watch(); }, LOOK_MS);
    };
    watch();
    return {
      mark: step => {
        const now = look();
        if (inFlight) { artifacts += now - askedAt; askedAt = now; }
        steps.push({ step, ms: now - last, artifacts, blocked, others });
        last = now; artifacts = 0; blocked = 0; others = {};
      },
      waiting: async call => {
        // A Worker's clock stands still while it computes. A timer brings it up to date, so what this save computed
        // before the call does not count as waiting for the answer.
        if (!inFlight) {
          const told = Promise.withResolvers<void>();
          this.later(told.resolve, 0);
          await told.promise;
        }
        if (!inFlight++) askedAt = this.now();
        try { return await call(); }
        finally { if (!--inFlight) artifacts += this.now() - askedAt; }
      },
      end: ok => {
        stop();
        const now = this.now();
        const { id } = this.sql.exec<{ id: number }>('INSERT INTO runtime_save_times(at,by_machine,ok,total_ms,steps) VALUES(?,?,?,?,?) RETURNING id', started, by === 'machine' ? 1 : 0, ok ? 1 : 0, now - started, JSON.stringify(steps)).one();
        this.sql.exec('DELETE FROM runtime_save_times WHERE id<=?', id - KEPT);
        this.tell(now);
      },
      discard: () => { stop(); },
    };
  }

  /** The kept saves, newest first. */
  list(): SaveTime[] {
    return this.sql.exec<{ at: number; by_machine: number; ok: number; total_ms: number; steps: string }>('SELECT at,by_machine,ok,total_ms,steps FROM runtime_save_times ORDER BY id DESC').toArray().map(row => ({
      at: new Date(row.at).toISOString(), by: row.by_machine ? 'machine' : 'agent', ok: row.ok === 1, totalMs: row.total_ms, steps: z.array(SaveStepSchema).parse(JSON.parse(row.steps)),
    }));
  }

  private tell(now: number): void {
    const newest = this.sql.exec<{ total_ms: number }>('SELECT total_ms FROM runtime_save_times ORDER BY id DESC LIMIT ?', JUDGED).toArray().map(row => row.total_ms).sort((a, b) => a - b);
    const medianMs = newest[Math.floor(newest.length / 2)] ?? 0, slow = medianMs >= SLOW_MS;
    const told = this.sql.exec<{ at: number; slow: number }>('SELECT at,slow FROM runtime_save_report').toArray()[0];
    if (told && (told.slow === 1) === slow && now - told.at < REPORT_EVERY_MS) return;
    this.sql.exec('INSERT OR REPLACE INTO runtime_save_report(singleton,at,slow) VALUES(1,?,?)', now, slow ? 1 : 0);
    this.options.report?.({ at: new Date(now).toISOString(), medianMs, slowestMs: newest.at(-1) ?? 0, saves: newest.length, slow });
  }
}
