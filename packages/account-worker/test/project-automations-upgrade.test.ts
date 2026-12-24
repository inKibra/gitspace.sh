import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';

/** The runs table and its indexes exactly as `origin/develop` created them, before the `timer` and `webhook` triggers. */
const PREVIOUS_RUNS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS automation_runs(
      id TEXT PRIMARY KEY,
      automation_id TEXT NOT NULL,
      automation_name TEXT NOT NULL,
      trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'github', 'label')),
      kind TEXT NOT NULL CHECK (kind IN ('message', 'start', 'notice')),
      event TEXT,
      subject_json TEXT,
      event_json TEXT,
      checks_json TEXT NOT NULL,
      start_json TEXT,
      state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'finished', 'skipped', 'failed')),
      workspace_id TEXT,
      target_name TEXT NOT NULL,
      message TEXT NOT NULL,
      outcome TEXT,
      timeline_json TEXT NOT NULL,
      scheduled_for INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      submitted INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER,
      phase TEXT,
      skip_reason TEXT,
      batch_key TEXT,
      events_json TEXT,
      deliver_at INTEGER,
      when_busy TEXT,
      head_sha TEXT,
      settle_json TEXT
    );
    CREATE INDEX IF NOT EXISTS automation_runs_automation ON automation_runs(automation_id, created_at);
    CREATE INDEX IF NOT EXISTS automation_runs_state ON automation_runs(state, created_at);
    CREATE INDEX IF NOT EXISTS automation_runs_batch ON automation_runs(batch_key);
`;

const COLUMNS = ['id', 'automation_id', 'automation_name', 'trigger', 'kind', 'event', 'subject_json', 'event_json', 'checks_json', 'start_json', 'state', 'workspace_id', 'target_name', 'message', 'outcome', 'timeline_json', 'scheduled_for', 'created_at', 'started_at', 'finished_at', 'submitted', 'attempts', 'retry_at', 'phase', 'skip_reason', 'batch_key', 'events_json', 'deliver_at', 'when_busy', 'head_sha', 'settle_json'] as const;
const STATES = ['queued', 'running', 'finished', 'skipped', 'failed'] as const;
const TRIGGERS = ['schedule', 'manual', 'github', 'label'] as const;
const KINDS = ['message', 'start', 'notice'] as const;

/** One run per state and previous trigger, every column holding a value of its own. */
function previousRuns(): Array<Record<typeof COLUMNS[number], string | number>> {
  return STATES.flatMap((state, s) => TRIGGERS.map((trigger, t) => {
    const n = s * TRIGGERS.length + t;
    return {
      id: `run-${state}-${trigger}`, automation_id: `automation-${t}`, automation_name: `Automation ${n}`, trigger, kind: KINDS[n % KINDS.length]!,
      event: `event-${n}`, subject_json: JSON.stringify({ subject: n }), event_json: JSON.stringify({ event: n }), checks_json: JSON.stringify([{ check: n }]), start_json: JSON.stringify({ start: n }),
      state, workspace_id: `space-${n}`, target_name: `target ${n}`, message: `message ${n} “quoted” 🚀`, outcome: `outcome ${n}`, timeline_json: JSON.stringify([{ at: n, text: `step ${n}` }]),
      scheduled_for: 1_700_000_000_000 + n, created_at: 1_700_000_100_000 + n, started_at: 1_700_000_200_000 + n, finished_at: 1_700_000_300_000 + n,
      submitted: n % 2, attempts: n, retry_at: 1_700_000_400_000 + n, phase: ['plan', 'code', 'review', 'ship'][n % 4]!, skip_reason: `skip ${n}`,
      batch_key: `batch-${n}`, events_json: JSON.stringify([{ batched: n }]), deliver_at: 1_700_000_500_000 + n, when_busy: n % 2 ? 'queue' : 'skip', head_sha: `sha-${n}`, settle_json: JSON.stringify({ settle: n }),
    };
  }));
}

it.each([['timer and webhook', ''], ['board', ", 'timer', 'webhook'"]])('rebuilds a runs table written before %s triggers once, keeping every run, column, order and index', async (_before, since) => {
  const automations = env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:project-${crypto.randomUUID()}`);
  const runs = previousRuns();
  const read = (state: DurableObjectState) => ({
    rows: state.storage.sql.exec(`SELECT rowid, ${COLUMNS.join(', ')} FROM automation_runs ORDER BY rowid`).toArray(),
    schema: state.storage.sql.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE tbl_name LIKE 'automation_runs%' AND sql IS NOT NULL ORDER BY name").toArray(),
  });
  // The object as the previous release left it: the previous table and indexes, with rowid gaps from deleted runs.
  const before = await runInDurableObject(automations, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec('DROP TABLE automation_runs');
    sql.exec(PREVIOUS_RUNS_SCHEMA.replace("'label')", `'label'${since})`));
    const insert = `INSERT INTO automation_runs(${COLUMNS.join(', ')}) VALUES(${COLUMNS.map(() => '?').join(', ')})`;
    for (const [index, run] of runs.entries()) {
      if (index % 3 === 1) sql.exec(insert, ...COLUMNS.map(column => column === 'id' ? `deleted-${index}` : run[column]));
      sql.exec(insert, ...COLUMNS.map(column => run[column]));
    }
    sql.exec("DELETE FROM automation_runs WHERE id LIKE 'deleted-%'");
    expect(sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name='automation_runs'").one().sql).not.toContain("'board'");
    return read(state);
  });
  expect(before.rows).toHaveLength(STATES.length * TRIGGERS.length);
  const withoutRowid = (rows: Record<string, unknown>[]) => rows.map(({ rowid: _rowid, ...row }) => row);
  expect(withoutRowid(before.rows)).toEqual(runs);

  const reopen = async () => {
    // A fresh stub each time: the one an abort went through is broken.
    await runInDurableObject(env.PROJECT_AUTOMATIONS.get(automations.id), (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
    return runInDurableObject(env.PROJECT_AUTOMATIONS.get(automations.id), (_instance, state) => read(state));
  };
  // First open: every run and column is there, in the order it was written, under a table that takes board runs.
  const upgraded = await reopen();
  expect(withoutRowid(upgraded.rows)).toEqual(runs);
  expect(upgraded.schema.map(entry => entry.name)).toEqual(['automation_runs', 'automation_runs_automation', 'automation_runs_batch', 'automation_runs_state']);
  expect(upgraded.schema[0]!.sql).toContain("'timer', 'webhook', 'board'");
  // The rebuild numbered the rows again from 1: the gaps the previous table had are gone.
  expect(before.rows.map(row => row.rowid)).not.toEqual(runs.map((_run, index) => index + 1));
  expect(upgraded.rows.map(row => row.rowid)).toEqual(runs.map((_run, index) => index + 1));

  // A board run is stored, and a run is deleted, leaving a gap a second rebuild would close.
  const stub = env.PROJECT_AUTOMATIONS.get(automations.id);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`INSERT INTO automation_runs(${COLUMNS.join(', ')}) VALUES(${COLUMNS.map(() => '?').join(', ')})`, ...COLUMNS.map(column => column === 'id' ? 'run-board' : column === 'trigger' ? 'board' : runs[0]![column]));
    state.storage.sql.exec('DELETE FROM automation_runs WHERE id=?', runs[2]!.id);
  });
  const settled = await runInDurableObject(stub, (_instance, state) => read(state));
  expect(settled.rows).toHaveLength(runs.length);
  // Second open: nothing changes, the gap included.
  expect(await reopen()).toEqual(settled);
});
