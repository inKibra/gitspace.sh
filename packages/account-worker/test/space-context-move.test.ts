import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spaceContextNames } from '../src/account-objects.js';
import { CONTEXT_MOVED, ContextMove, spaceContext } from '../src/space-context-move.js';
import { SpaceContextDO } from '../src/space-context.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40), at = '2026-12-27T12:00:00.000Z';
const command = { kind: 'command' as const, runId: 'run-1', command: 'bun test ovens', exitCode: 0, artifactUrl: 'artifact://runs/1.json', artifactHash: `sha256:${'1'.repeat(64)}`, generation: 7, label: 'Ovens' };

interface Workspace { identity: { projectId: string; spaceId: string }; names: { old: string; compact: string } }
/** A workspace of the GitSpace source project's kind: its context's old name is past the limit. */
function longWorkspace(): Workspace {
  const identity = { projectId: `gitspace-source-${crypto.randomUUID()}`, spaceId: `proofing-schedule-for-the-overnight-batches-${crypto.randomUUID().slice(0, 8)}` };
  const names = spaceContextNames(env.ACCOUNT_ID, identity.projectId, identity.spaceId);
  expect(names.compact).not.toBe(names.old);
  return { identity, names };
}

/** Called as this release does on Cloudflare: by the old name. A release that switched back calls the same. */
const byOldName = ({ identity }: Workspace) => spaceContext(env, env.ACCOUNT_ID, identity.projectId, identity.spaceId);
/** Called as the next release does everywhere: by the compact name. The objects themselves are not told. */
const byCompactName = ({ identity }: Workspace) => spaceContext({ ...env, CELL_OBJECT_KEYS: 'true' }, env.ACCOUNT_ID, identity.projectId, identity.spaceId);

const goal = (title: string) => ({
  id: 'goal-a', title, summary: 'No loaf waits for an oven.', phase: 'review' as const, updatedBy: 'maya',
  requirements: [{ id: 'ovens', title: 'Ovens', description: '', required: true, status: 'missing' as const, workflowNodeId: null, criterionId: null, evidence: [] }],
});
const decision = (id: string) => ({ id, kind: 'decision' as const, phase: 'review', title: `Decided ${id}`, body: 'Because.', outcome: null, decisions: ['Two ovens.'], evidence: [], createdBy: 'theo' });

/** Rows in every table a context has, through `context` where it still writes them. */
async function fill({ identity, names }: Workspace, context = byOldName({ identity, names }), name = names.old): Promise<void> {
  await context.putGoal({ ...identity, expectedRevision: 0, goal: goal('Overnight batches') });
  await context.attachRequirementEvidence({ ...identity, expectedRevision: 1, requirementId: 'ovens', evidence: command });
  await context.putWorkflow({ ...identity, expectedRevision: 0, workflow: {
    id: 'workflow-a', title: 'Bake', description: '', updatedBy: 'maya',
    nodes: [
      { id: 'proof', kind: 'phase', label: 'Proof', position: { x: 0, y: 0 }, status: 'running', role: 'reviewer', reads: [], writes: [] },
      { id: 'gate', kind: 'gate', label: 'Ovens free', position: { x: 100, y: 0 }, requirementIds: ['ovens'] },
    ],
    edges: [{ id: 'proof-gate', from: 'proof', to: 'gate', kind: 'control', label: null }],
  } });
  await context.waiveWorkflowGate({ ...identity, expectedRevision: 1, gateId: 'gate', waiverId: 'waiver-a', reason: 'One oven is enough tonight.', actorId: 'mina', actorKind: 'human' });
  await context.putRubric({ ...identity, expectedRevision: 0, rubric: {
    id: 'rubric-a', title: 'Crumb', description: '', updatedBy: 'maya',
    criteria: [{ id: 'taste', title: 'Taste', description: 'A person tastes it.', workflowNodeId: null, requirementIds: [], judge: { kind: 'human' }, evidence: [] }],
  } });
  await context.appendRubricJudgment({ ...identity, expectedRevision: 1, criterionId: 'taste', judgment: { id: 'judgment-a', kind: 'human', verdict: 'pass', summary: 'Good.', actorId: 'mina', evidence: [], createdAt: at } });
  await context.appendJournalEntry({ ...identity, ...decision('first') });
  await context.putChangeGuide({ ...identity, expectedRevision: 0, guide: {
    headCommit: head, baseRef: 'main', baseCommit: base, title: 'Two ovens', createdBy: 'theo',
    sections: [{ id: 'ovens', title: 'Ovens', kind: 'risk', explanation: 'Both run.', why: 'One was idle.', exhibits: [], requirementIds: ['ovens'] }],
  } }, null);
  await context.markGuideSectionRead({ ...identity, revision: 1, headCommit: head, reviewerId: 'mina', sectionId: 'ovens' });
  // Review threads and synced transcripts, as they are stored; the transcripts are more than one page.
  await runInDurableObject(env.SPACE_CONTEXT.getByName(name), (_context: SpaceContextDO, { storage }) => {
    storage.sql.exec("INSERT INTO inspector_review_threads (thread_id, revision, anchor_json, decision, resolved, created_at, updated_at) VALUES ('thread-a', 1, ?, 'pending', 0, ?, ?)", JSON.stringify({ kind: 'workspace' }), at, at);
    storage.sql.exec("INSERT INTO inspector_review_messages (message_id, thread_id, sequence, value_json) VALUES ('message-a', 'thread-a', 1, ?)", JSON.stringify({ id: 'message-a', authorId: 'mina', body: 'Which oven?', createdAt: at }));
    for (let trace = 0; trace < 7; trace++) storage.sql.exec("INSERT INTO inspector_synced_traces (trace_id, anchor_kind, anchor_key, source_cli, author_id, value_json, created_at) VALUES (?, 'commit', ?, 'cli', 'theo', ?, ?)", `trace-${trace}`, head, JSON.stringify({ text: 'x'.repeat(1_500_000) }), at);
  });
}

/** Every row of the record the object named `name` holds, by table. */
function record(name: string): Promise<Record<string, Record<string, SqlStorageValue>[]>> {
  return runInDurableObject(env.SPACE_CONTEXT.getByName(name), (_context: SpaceContextDO, { storage }) => Object.fromEntries(
    storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'inspector%' ORDER BY name").toArray()
      .map(table => [table.name, storage.sql.exec(`SELECT * FROM ${table.name} ORDER BY rowid`).toArray()]),
  ));
}
const moveState = (name: string) => runInDurableObject(env.SPACE_CONTEXT.getByName(name), (_context: SpaceContextDO, { storage }) =>
  storage.sql.exec("SELECT name FROM sqlite_master WHERE name = '_context_move'").toArray().length ? storage.sql.exec('SELECT state FROM _context_move').one().state : null);

afterEach(() => { vi.restoreAllMocks(); });

describe('a long-named workspace\'s goals, journal, Review Guide and reviews never open empty', () => {
  it('moves nothing while it is called by its old name', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    expect((await byOldName(workspace).getOverview(workspace.identity)).goal?.title).toBe('Overnight batches');
    expect(await moveState(workspace.names.old)).toBeNull();
    expect((await record(workspace.names.compact)).inspector_goals).toEqual([]);
  });

  it('forward: the compact name opens with every row the old one held', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    const before = await record(workspace.names.old), shown = await byOldName(workspace).getOverview(workspace.identity);
    // Every table, so one a later release adds is moved too, or this fails.
    expect(Object.entries(before).filter(([, rows]) => rows.length === 0)).toEqual([]);

    // Several at once: they wait for the one move.
    const [overview, journal, guide, threads] = await Promise.all([
      byCompactName(workspace).getOverview(workspace.identity), byCompactName(workspace).listJournal(workspace.identity),
      byCompactName(workspace).getChangeGuide(workspace.identity), byCompactName(workspace).listReviewThreads(workspace.identity),
    ]);
    expect(overview).toEqual(shown);
    expect(journal.map(entry => entry.id)).toEqual(['first']);
    expect(guide?.reviewerStates).toMatchObject([{ readSectionIds: ['ovens'] }]);
    expect(threads.map(thread => thread.messages.length)).toEqual([1]);
    expect(await record(workspace.names.compact)).toEqual(before);
    expect(await record(workspace.names.old)).toEqual(before);
    expect([await moveState(workspace.names.old), await moveState(workspace.names.compact)]).toEqual(['moved', 'settled']);
  });

  it('back: the old name shows what was written since, and what it writes is there forward again', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    await byCompactName(workspace).putGoal({ ...workspace.identity, expectedRevision: 2, goal: goal('Two ovens a night') });
    await byCompactName(workspace).appendJournalEntry({ ...workspace.identity, ...decision('after-the-move') });

    expect((await byOldName(workspace).getGoal(workspace.identity))?.title).toBe('Two ovens a night');
    expect((await byOldName(workspace).listJournal(workspace.identity)).map(entry => entry.id)).toEqual(['first', 'after-the-move']);
    await byOldName(workspace).appendJournalEntry({ ...workspace.identity, ...decision('gone-back') });
    expect((await byCompactName(workspace).listJournal(workspace.identity)).map(entry => [entry.sequence, entry.id])).toEqual([[1, 'first'], [2, 'after-the-move'], [3, 'gone-back']]);
  });

  it('back: a workspace made under its compact name is there under the old one', async () => {
    const workspace = longWorkspace();
    await fill(workspace, byCompactName(workspace), workspace.names.compact);
    expect((await byOldName(workspace).getOverview(workspace.identity)).goal?.title).toBe('Overnight batches');
    expect((await byOldName(workspace).getChangeGuide(workspace.identity))?.title).toBe('Two ovens');
    expect((await record(workspace.names.old)).inspector_goals).toEqual([]);
  });

  it('takes no write under the old name once it moved, from a caller that does not follow either', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    await byCompactName(workspace).getGoal(workspace.identity);
    const old = await record(workspace.names.old);
    await runInDurableObject(env.SPACE_CONTEXT.getByName(workspace.names.old), (context: SpaceContextDO) => {
      expect(() => context.appendJournalEntry({ ...workspace.identity, ...decision('stray') })).toThrow(CONTEXT_MOVED);
      expect(() => context.getGoal(workspace.identity)).toThrow(CONTEXT_MOVED);
    });
    expect(await record(workspace.names.old)).toEqual(old);
  });

  it('a copy that breaks off is an error, not an empty record, and starts again whole', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    const before = await record(workspace.names.old);
    const page = SpaceContextDO.prototype.handOverRows;
    let pages = 0;
    vi.spyOn(SpaceContextDO.prototype, 'handOverRows').mockImplementation(function (this: SpaceContextDO, table, after) {
      if (++pages === 5) throw new Error('the ovens lost power');
      return page.call(this, table, after);
    });
    await expect(byCompactName(workspace).getGoal(workspace.identity)).rejects.toThrow('the ovens lost power');
    expect(await moveState(workspace.names.compact)).toBe('taking');
    // The release before finds it too: it follows, and finishes the copy.
    expect((await byOldName(workspace).getGoal(workspace.identity))?.title).toBe('Overnight batches');
    expect(await record(workspace.names.compact)).toEqual(before);
  });

  it('an old object that cannot be read is an error, not an empty record', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    vi.spyOn(SpaceContextDO.prototype, 'handOver').mockImplementation(() => { throw new Error('storage is unavailable'); });
    await expect(byCompactName(workspace).getGoal(workspace.identity)).rejects.toThrow('storage is unavailable');
    vi.restoreAllMocks();
    expect((await byCompactName(workspace).getGoal(workspace.identity))?.title).toBe('Overnight batches');
  });

  it('waits for both objects to run one release\'s schema, and marks nothing until then', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    const schema = (sql: string) => runInDurableObject(env.SPACE_CONTEXT.getByName(workspace.names.old), (_context: SpaceContextDO, { storage }) => { storage.sql.exec(sql); });
    await schema("INSERT INTO _inspector_schema_migrations (version, applied_at) VALUES (999, 'later')");
    await expect(byCompactName(workspace).getGoal(workspace.identity)).rejects.toThrow();
    expect(await moveState(workspace.names.old)).toBeNull();
    await schema('DELETE FROM _inspector_schema_migrations WHERE version = 999');
    expect((await byCompactName(workspace).getGoal(workspace.identity))?.title).toBe('Overnight batches');
  });

  it('refuses where both names hold a record, and changes neither', async () => {
    const workspace = longWorkspace();
    await fill(workspace);
    await runInDurableObject(env.SPACE_CONTEXT.getByName(workspace.names.compact), (_context: SpaceContextDO, { storage }) => {
      storage.sql.exec("INSERT INTO inspector_goals (id, goal_id, revision, title, summary, phase, created_at, updated_at, updated_by) VALUES (1, 'goal-b', 1, 'Another goal', '', 'plan', ?, ?, 'theo')", at, at);
    });
    const [old, compact] = [await record(workspace.names.old), await record(workspace.names.compact)];
    await expect(byCompactName(workspace).getGoal(workspace.identity)).rejects.toThrow('under both its old and its compact name');
    expect([await record(workspace.names.old), await record(workspace.names.compact)]).toEqual([old, compact]);
    expect((await byOldName(workspace).getGoal(workspace.identity))?.title).toBe('Overnight batches');
  });
});

describe('a Cell install, whose platform refuses the old name', () => {
  const refusing = (message: string) => ({ ...env, SPACE_CONTEXT: new Proxy(env.SPACE_CONTEXT, { get: (target, property) => property === 'get' ? () => { throw new Error(message); }
    : typeof Reflect.get(target, property, target) === 'function' ? Reflect.get(target, property, target).bind(target) : Reflect.get(target, property, target) }) });
  // As Cell's `objectKey` words it.
  const noKey = 'a Durable Object name this long (153 characters) has no cell key: at most 160 characters, or about 118 bytes of a name with other characters than letters, digits, _ - .';
  const insert = "INSERT INTO inspector_goals (id, goal_id, revision, title, summary, phase, created_at, updated_at, updated_by) VALUES (1, 'goal-a', 1, 'Kept on Cell', '', 'plan', 'then', 'then', 'maya')";

  it('serves its compact object as it is while the install says so, asking nobody', async () => {
    const { identity, names } = longWorkspace();
    await runInDurableObject(env.SPACE_CONTEXT.getByName(names.compact), (_context: SpaceContextDO, state) => {
      expect(() => new ContextMove(state, { ...refusing(noKey), CELL_OBJECT_KEYS: 'true' }).assertHome(identity)).not.toThrow();
    });
    expect(await moveState(names.compact)).toBeNull();
  });

  it.each([['with a record', true], ['new', false]])('settles a compact object %s once Cell refuses the old name', async (_kind, holds) => {
    const { identity, names } = longWorkspace();
    await runInDurableObject(env.SPACE_CONTEXT.getByName(names.compact), async (_context: SpaceContextDO, state) => {
      if (holds) state.storage.sql.exec(insert);
      const move = new ContextMove(state, refusing(noKey));
      expect(() => move.assertHome(identity)).toThrow();
      await move.takeOver(identity);
      expect(() => move.assertHome(identity)).not.toThrow();
      expect(state.storage.sql.exec('SELECT title FROM inspector_goals').toArray()).toEqual(holds ? [{ title: 'Kept on Cell' }] : []);
    });
    expect(await moveState(names.compact)).toBe('settled');
  });

  it('takes any other failure for a failure', async () => {
    const { identity, names } = longWorkspace();
    await runInDurableObject(env.SPACE_CONTEXT.getByName(names.compact), async (_context: SpaceContextDO, state) => {
      const move = new ContextMove(state, refusing('the cell is starting'));
      await expect(move.takeOver(identity)).rejects.toThrow('the cell is starting');
      expect(() => move.assertHome(identity)).toThrow();
    });
  });
});
