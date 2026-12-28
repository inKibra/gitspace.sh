import { expect, test } from 'bun:test';
import { Harness, MemoryStorage, ToolTask, createRegistry, defineExtension, defineTool, type Conversation, type ConversationId, type EntryDraft, type Tx } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { RuntimeIdentitySchema, RuntimeTranscriptSchema } from '@gitspace/protocol-runtime';
import { formatConversationEvents, piMessageRowId, type TranscriptRow } from '@gitspace/blocks';
import { createTranscriptReader, transcriptResponse, type WithdrawnNotices } from '../src/transcript.js';
import { BlockCorrectionsDoc, MediaPinsDoc, QuestionsDoc, createRuntimeHarness, followStoredEntries } from '@gitspace/runtime-core';
import { createSessionControls } from '@gitspace/runtime-core/session-controls';

const fixtureModel: Model<Api> = { id: 'fixture', name: 'Fixture', provider: 'openai', api: 'openai-responses', baseUrl: 'https://invalid.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 };

const context = BACKGROUND_CONTEXT;
const none: WithdrawnNotices = { has: () => false, add: () => {} };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function assistant(content: AssistantMessage['content'], timestamp: number): AssistantMessage {
  return { role: 'assistant', content, api: 'openai-responses', provider: 'openai', model: 'fixture', usage, stopReason: content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop', timestamp };
}
async function fixture(run: (harness: Harness, storage: MemoryStorage, root: Conversation) => Promise<void>) {
  const storage = new MemoryStorage();
  const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, context);
  try { await run(harness, storage, await harness.root(context)); } finally { await harness.close(context); }
}
/** An input as pi places it: its user entry, and the placed submission that makes it open a turn. */
async function input(tx: Tx, conversation: Conversation, model: EntryDraft['model'], requestId?: string) {
  const entry = await tx.appendEntry(conversation.id, { kind: 'pi.user', model });
  await tx.createSubmission({ conversationId: conversation.id, type: 'input', status: 'placed', entry: entry.id, ...requestId === undefined ? {} : { requestId } });
  return entry;
}
/** One user turn that calls `calls` tools, each answered by its own result entry. */
async function turn(root: Conversation, index: number, calls: number) {
  await root.commit(async tx => {
    await input(tx, root, [{ role: 'user', content: `prompt ${index}`, timestamp: index }]);
    for (let call = 0; call < calls; call++) {
      const id = `call-${index}-${call}`;
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'toolCall', id, name: 'read', arguments: { path: `file-${call}` } }], index)] });
      await tx.appendEntry(root.id, { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text: `result ${index}-${call}` }], isError: false, timestamp: index }] });
    }
    await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'text', text: `answer ${index}` }], index)] });
  }, context);
}

test('transcript streams read bounded ordinal ranges of a fork-aware Pi view with a fixed tail', async () => {
  await fixture(async (_harness, storage, root) => {
    const pivot = await root.commit(tx => tx.appendEntry(root.id, { kind: 'pi.user', model: [{ role: 'user', content: 'first', timestamp: 1 }, { role: 'user', content: 'second', timestamp: 2 }] }), context);
    await root.commit(tx => tx.appendEntry(root.id, { kind: 'pi.user', model: [{ role: 'user', content: 'other branch', timestamp: 3 }] }), context);
    const branch = await root.fork(pivot.id, { ownership: { kind: 'ownerless' } }, context);
    const own = await branch.commit(tx => tx.appendEntry(branch.id, { kind: 'pi.user', model: [{ role: 'user', content: 'branch', timestamp: 4 }] }), context);
    const response = await transcriptResponse(storage, branch, none);
    await branch.commit(tx => tx.appendEntry(branch.id, { kind: 'pi.user', model: [{ role: 'user', content: 'too late', timestamp: 5 }] }), context);
    const events = RuntimeTranscriptSchema.parse(await response.json());
    const ordinal = (entry: number, index: number) => entry * 1024 + index;
    expect(events.map(event => event.ordinal)).toEqual([ordinal(Number(pivot.id), 0), ordinal(Number(pivot.id), 1), ordinal(Number(own.id), 0)]);
    expect(events.every(event => event.sessionId === String(branch.id))).toBe(true);
    const tail = RuntimeTranscriptSchema.parse(await (await transcriptResponse(storage, branch, none, 'json', { from: ordinal(Number(pivot.id), 1) })).json());
    expect(tail.map(event => event.ordinal)).toEqual([ordinal(Number(pivot.id), 1), ordinal(Number(own.id), 0), ordinal(Number(own.id) + 1, 0)]);
    const newest = RuntimeTranscriptSchema.parse(await (await transcriptResponse(storage, branch, none, 'json', { newestFirst: true, before: ordinal(Number(own.id), 0) })).json());
    expect(newest.map(event => event.ordinal)).toEqual([ordinal(Number(pivot.id), 1), ordinal(Number(pivot.id), 0)]);
  });
});

test('transcript pages page back losslessly through a long turn, a row has one ID in every window, and no page reads far', async () => {
  await fixture(async (_harness, storage, root) => {
    // Turn 6 makes 300 calls: about 600 entries, longer than any one window of the reader.
    for (let index = 0; index < 12; index++) await turn(root, index, index === 6 ? 300 : 2);
    let scanned = 0;
    const scan = storage.scanEntries.bind(storage);
    storage.scanEntries = async (query, limit, cursor, ctx) => { const page = await scan(query, limit, cursor, ctx); scanned += page.items.length; return page; };
    const reader = createTranscriptReader(storage, none);
    const request = { generation: null, before: null, after: null, around: null };
    let page = await reader.page(root.id, request);
    expect(scanned).toBeLessThan(600);
    const generation = page.generation;
    const rows: TranscriptRow[] = [...page.rows];
    let widest = 0;
    for (let pages = 0; page.hasBefore; pages++) {
      expect(pages).toBeLessThan(30);
      expect(page.rows.length).toBeGreaterThan(0);
      scanned = 0;
      page = await reader.page(root.id, { ...request, generation, before: page.rows[0]!.ordinal });
      widest = Math.max(widest, scanned);
      expect(page.rows.at(-1)!.ordinal).toBeLessThan(rows[0]!.ordinal);
      rows.unshift(...page.rows);
    }
    // A page inside the long turn reads a few small windows, never back to the turn's start or forward to its end.
    expect(widest).toBeLessThan(200);
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
    const users = rows.filter(row => row.item.type === 'message' && row.item.role === 'user');
    expect(users.map(row => row.item.type === 'message' ? row.item.text : '')).toEqual(Array.from({ length: 12 }, (_value, index) => `prompt ${index}`));
    // Every call completed, including calls on pages cut inside the long turn; turn identity never splits.
    const tools = rows.filter(row => row.item.type === 'tool-call');
    expect(tools).toHaveLength(322);
    expect(tools.every(row => row.item.type === 'tool-call' && row.item.status === 'done')).toBe(true);
    expect(new Set(rows.map(row => row.turnId)).size).toBe(12);
    expect(rows.every(row => row.turnStatus === 'done')).toBe(true);
    const tool = tools[30]!;
    const content = await reader.content(root.id, { generation, rowId: tool.id, offset: 0 });
    expect(JSON.parse(content.text)).toMatchObject({ id: tool.id, type: 'tool-call', status: 'done' });
    const around = await reader.page(root.id, { ...request, generation, around: users[3]!.id });
    expect(around.rows[0]!.id).toBe(users[3]!.id);
    const after = await reader.page(root.id, { ...request, generation, after: around.rows.at(-1)!.ordinal });
    expect(after.rows[0]!.ordinal).toBeGreaterThan(around.rows.at(-1)!.ordinal);
    expect(rows.findIndex(row => row.id === after.rows[0]!.id)).toBe(rows.findIndex(row => row.id === around.rows.at(-1)!.id) + 1);
    // Every row of the long turn is found again by its ID, at its ordinal or from its ID alone, under that same ID.
    const long = rows.filter(row => row.turnId === users[6]!.turnId);
    for (const row of long.filter((_row, index) => index % 7 === 0)) {
      expect((await reader.page(root.id, { ...request, generation, around: row.id, aroundOrdinal: row.ordinal })).rows[0]!.id).toBe(row.id);
      expect((await reader.page(root.id, { ...request, generation, around: row.id })).rows[0]!.id).toBe(row.id);
      expect(JSON.parse((await reader.content(root.id, { generation, rowId: row.id, ordinal: row.ordinal, offset: 0 })).text)).toMatchObject({ id: row.id });
    }
  });
});

test('a page reads past entries that show no row to the newest rows, and pages past more than it reads at once continue where the last stopped', async () => {
  await fixture(async (_harness, storage, root) => {
    // Entries the transcript shows nothing of: a short stretch after turn 0, longer ones after turns 1 and 2.
    const silent = (count: number) => root.commit(async tx => { for (let index = 0; index < count; index++) await tx.appendEntry(root.id, { kind: 'gitspace.executor-results', data: { results: [] } }); }, context);
    await turn(root, 0, 1);
    await silent(400);
    const reader = createTranscriptReader(storage, none);
    const request = { generation: null, before: null, after: null, around: null };
    const text = (rows: readonly TranscriptRow[]) => rows.map(row => row.item.type === 'message' ? row.item.text : row.item.type);
    expect(text((await reader.page(root.id, request)).rows)).toEqual(['prompt 0', 'tool-call', 'answer 0']);
    await turn(root, 1, 1);
    await silent(5000);
    await turn(root, 2, 1);
    await silent(5000);
    let scanned = 0;
    const scan = storage.scanEntries.bind(storage);
    storage.scanEntries = async (query, limit, cursor, ctx) => { const page = await scan(query, limit, cursor, ctx); scanned += page.items.length; return page; };
    const generation = (await reader.page(root.id, request)).generation;
    // Older pages: the newest 5,000 entries show nothing, so the latest page names where the next reads on from.
    const older: string[][] = [];
    let page = await reader.page(root.id, request);
    older.push(text(page.rows));
    while (page.hasBefore) {
      expect(older.length).toBeLessThan(8);
      const before = page.before ?? page.rows[0]!.ordinal;
      scanned = 0;
      page = await reader.page(root.id, { ...request, generation, before });
      expect(scanned).toBeLessThan(5000);
      expect(page.rows.every(row => row.ordinal < before)).toBe(true);
      older.push(text(page.rows));
    }
    expect(older).toEqual([[], ['prompt 2', 'tool-call', 'answer 2'], [], ['prompt 1', 'tool-call', 'answer 1'], ['prompt 0', 'tool-call', 'answer 0']]);
    // Newer pages from turn 0's answer read on the same way, to the end of the conversation.
    const newer: string[][] = [];
    let after = page.rows.at(-1)!.ordinal;
    for (page = await reader.page(root.id, { ...request, generation, after }); ; page = await reader.page(root.id, { ...request, generation, after })) {
      expect(newer.length).toBeLessThan(8);
      newer.push(text(page.rows));
      if (!page.hasAfter) break;
      after = page.after ?? page.rows.at(-1)!.ordinal;
    }
    expect(newer).toEqual([['prompt 1', 'tool-call', 'answer 1'], [], ['prompt 2', 'tool-call', 'answer 2'], [], []]);
    expect(page.after).toBeUndefined();
  });
});

test('an execution whose calls span many windows shows as one row where it started, with its newest state, on every page', async () => {
  await fixture(async (_harness, storage, root) => {
    await turn(root, 0, 1);
    // A background job launched, then polled by 400 calls the execution row stands for: about 800 entries, many windows.
    const startedAt = new Date(1_000).toISOString();
    const job = (status: string) => ({ id: 'bg_1', type: 'bash', status, label: 'long build', startedAt });
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'prompt 1', timestamp: 1 }]);
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'toolCall', id: 'launch', name: 'bash', arguments: { command: 'build' } }], 1)] });
      await tx.appendEntry(root.id, { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'launch', toolName: 'bash', content: [{ type: 'text', text: 'started bg_1' }], details: { async: { type: 'bash', jobId: 'bg_1', state: 'running', startedAt } }, isError: false, timestamp: 1 }] });
      for (let call = 0; call < 400; call++) {
        const id = `poll-${call}`;
        await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'toolCall', id, name: 'hub', arguments: { op: 'jobs' } }], 1)] });
        await tx.appendEntry(root.id, { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: id, toolName: 'hub', content: [{ type: 'text', text: 'bg_1' }], details: { op: 'jobs', jobs: [job(call === 399 ? 'completed' : 'running')] }, isError: false, timestamp: 1 }] });
      }
    }, context);
    const reader = createTranscriptReader(storage, none);
    const request = { generation: null, before: null, after: null, around: null };
    const latest = await reader.page(root.id, request);
    const executions = latest.rows.filter(row => row.item.type === 'execution');
    expect(executions).toHaveLength(1);
    expect(executions[0]!.item).toMatchObject({ type: 'execution', status: 'done' });
    expect(latest.rows.map(row => row.item.type === 'message' ? row.item.text : row.item.type)).toEqual(['prompt 0', 'tool-call', 'answer 0', 'prompt 1', 'execution']);
    expect(new Set(latest.rows.map(row => row.id)).size).toBe(latest.rows.length);
    // Read forward from the start, the execution is again one row, at the same place.
    const forward = await reader.page(root.id, { ...request, generation: latest.generation, after: latest.rows[2]!.ordinal });
    expect(forward.rows.map(row => [row.id, row.ordinal])).toEqual(latest.rows.slice(3).map(row => [row.id, row.ordinal]));
    expect(forward.rows.at(-1)!.item).toMatchObject({ type: 'execution', status: 'done' });
    // The execution's own page lists each of its calls once.
    const calls = await reader.page(root.id, { ...request, executionId: executions[0]!.id });
    expect(new Set(calls.rows.map(row => row.id)).size).toBe(calls.rows.length);
  });
});

test('withdrawn notices leave the transcript while the other notices stay', async () => {
  await fixture(async (_harness, storage, root) => {
    await turn(root, 0, 1);
    const notice = (text: string) => root.commit(tx => tx.appendEntry(root.id, { kind: 'gitspace.machine-notice', data: { source: 'Machine' }, model: [{ role: 'user', content: text, timestamp: 1 }] }), context);
    const flood = await Promise.all([notice('Sync with Desktop failed: internal error; reference = a'), notice('Sync with Desktop failed: internal error; reference = b')]);
    await notice('Machine Desktop went offline.');
    await turn(root, 1, 1);
    const ids = new Set(flood.map(entry => String(entry.id)));
    const withdrawn: WithdrawnNotices = { has: id => ids.has(id), add: () => {} };
    const page = await createTranscriptReader(storage, withdrawn).page(root.id, { generation: null, before: null, after: null, around: null });
    const text = JSON.stringify(page.rows);
    expect(text).not.toContain('Sync with Desktop failed');
    expect(text).toContain('Machine Desktop went offline.');
    expect(text).toContain('answer 1');
  });
});

test('the project agent\'s workspace board shows as a notice inside the person\'s turn, never as their message', async () => {
  await fixture(async (_harness, storage, root) => {
    const board = 'Workspace board, 2026-11-08 21:57:04 UTC (1 workspace):\n- Billing export (billing) · code · working · since 21:50';
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'What is waiting on me?', timestamp: 1 }]);
      await tx.appendEntry(root.id, { kind: 'gitspace.workspace-board', data: {}, model: [{ role: 'user', content: board, timestamp: 2 }] });
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'text', text: 'Billing export is working.' }], 3)] });
    }, context);
    const { rows } = await createTranscriptReader(storage, none).page(root.id, { generation: null, before: null, after: null, around: null });
    expect(rows.map(row => row.item.type === 'message' ? `${row.item.role}: ${row.item.text}` : row.item.type === 'interruption' ? `${row.item.title}: ${row.item.detail}` : row.item.type))
      .toEqual(['user: What is waiting on me?', 'Workspace board: Workspace board, 2026-11-08 21:57:04 UTC (1 workspace)', 'assistant: Billing export is working.']);
    expect(new Set(rows.map(row => row.turnId)).size).toBe(1);
  });
});

test('what GitSpace tells the agent beside its instructions shows as one line that says what it is about', async () => {
  await fixture(async (_harness, storage, root) => {
    const told = `Ending a turn: people may not be reading along.\n\nEnabled skills:\n${'- workspace-merge: how to merge\n'.repeat(20)}`;
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'Carry on.', timestamp: 1 }]);
      await tx.appendEntry(root.id, { kind: 'gitspace.addendum', data: { keys: ['asking', 'skills'] }, model: [{ role: 'user', content: told, timestamp: 2 }] });
    }, context);
    const { rows } = await createTranscriptReader(storage, none).page(root.id, { generation: null, before: null, after: null, around: null });
    expect(rows.at(-1)?.item).toMatchObject({ type: 'interruption', title: 'Told the agent', detail: 'how to end a turn and the skills that are on', body: told });
  });
});

test('a compaction shows where it happened, counting the turns before the first entry it kept, with its summary', async () => {
  await fixture(async (_harness, storage, root) => {
    const say = (text: string, timestamp: number) => root.commit(async tx => {
      const entry = await input(tx, root, [{ role: 'user', content: text, timestamp }]);
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'text', text: `Done: ${text}` }], timestamp + 1)] });
      return entry;
    }, context);
    await say('Move the bucket.', 1);
    await say('Rename it.', 3);
    const kept = await say('Tag it.', 5);
    const reader = createTranscriptReader(storage, none);
    const request = { generation: null, before: null, after: null, around: null };
    expect((await reader.page(root.id, request)).rows.some(row => row.item.type === 'interruption' && row.item.reason === 'compacted')).toBe(false);
    const summary = '## Goal\nMove the bucket, rename it and tag it.';
    const compaction = await root.commit(tx => tx.appendEntry(root.id, { kind: 'pi.compaction', head: kept.id, data: { reason: 'threshold' }, model: [{ role: 'user', content: [{ type: 'text', text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>` }], timestamp: 7 }] }), context);
    await say('Thanks.', 8);
    const { rows } = await reader.page(root.id, request);
    expect(rows.map(row => row.item.type === 'message' ? `${row.item.role}: ${row.item.text}` : row.item.type === 'interruption' ? `${row.item.title}: ${row.item.detail}` : row.item.type)).toEqual([
      'user: Move the bucket.', 'assistant: Done: Move the bucket.', 'user: Rename it.', 'assistant: Done: Rename it.', 'user: Tag it.', 'assistant: Done: Tag it.',
      'Compacted here: 2 earlier turns summarized', 'user: Thanks.', 'assistant: Done: Thanks.',
    ]);
    expect(rows[6]!.item).toMatchObject({ type: 'interruption', reason: 'compacted', entryId: String(compaction.id), summarizedTurns: 2, body: summary });
  });
});

test('a retained rule\'s instruction and a rewind report land inside the running turn as notices; only an input opens a turn', async () => {
  await fixture(async (_harness, storage, root) => {
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'Rename the bucket.', timestamp: 1 }]);
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'text', text: 'Renaming.' }], 2)] });
      // Appended by the runtime mid-run, with no submission: pi.user (a rule's instruction) and a rewind's report.
      await tx.appendEntry(root.id, { kind: 'pi.user', model: [{ role: 'user', content: 'Never touch the prod bucket.', timestamp: 3 }] });
      await tx.appendEntry(root.id, { kind: 'gitspace.rewind', model: [{ role: 'user', content: 'Rewound to the checkpoint.', timestamp: 4 }] });
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'text', text: 'Renamed the staging bucket.' }], 5)] });
      await input(tx, root, [{ role: 'user', content: 'Thanks.', timestamp: 6 }]);
    }, context);
    const { rows } = await createTranscriptReader(storage, none).page(root.id, { generation: null, before: null, after: null, around: null });
    expect(rows.map(row => row.item.type === 'message' ? `${row.item.role}: ${row.item.text}` : row.item.type === 'interruption' ? `${row.item.title}: ${row.item.detail}` : row.item.type))
      .toEqual(['user: Rename the bucket.', 'assistant: Renaming.', 'Instruction: Never touch the prod bucket.', 'Context rewound: Rewound to the checkpoint.', 'assistant: Renamed the staging bucket.', 'user: Thanks.']);
    expect(rows.map(row => row.turnId)).toEqual([...Array<string>(5).fill(rows[0]!.turnId), rows[5]!.turnId]);
    expect(rows[5]!.turnId).not.toBe(rows[0]!.turnId);
  });
});

test('a failed model attempt shows as one notice, not as its partial reply with calls that never ran', async () => {
  await fixture(async (_harness, storage, root) => {
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'Write the concept page.', timestamp: 1 }]);
      const failed: AssistantMessage = { ...assistant([{ type: 'thinking', thinking: 'Planning the page.' }, { type: 'toolCall', id: 'write-1', name: 'write', arguments: { path: 'concept.html' } }], 2), stopReason: 'error', errorMessage: 'Network connection lost.' };
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [failed] });
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'text', text: 'Wrote the concept page.' }], 3)] });
    }, context);
    const { rows } = await createTranscriptReader(storage, none).page(root.id, { generation: null, before: null, after: null, around: null });
    expect(rows.map(row => row.item.type === 'message' ? `${row.item.role}: ${row.item.text}` : row.item.type === 'interruption' ? `${row.item.title}: ${row.item.detail}` : row.item.type))
      .toEqual(['user: Write the concept page.', 'Model request failed: Network connection lost.', 'assistant: Wrote the concept page.']);
  });
});

test('workspace turn reports show as compact rows, never as the user\'s messages or as event notices', async () => {
  await fixture(async (_harness, storage, root) => {
    await turn(root, 0, 0);
    const report = (requestId: string, outcome: string, excerpt: string, text: string) => ({ requestId: `workspace:feat-33:${requestId}`, text, sender: { id: 'feat-33', name: 'FEAT-33' }, payload: { projectId: 'project', workspaceId: 'feat-33', name: 'FEAT-33', requestId, outcome, excerpt } });
    // Quiet: the line is the project agent's context and starts nothing.
    const quiet = report('start:a', 'finished', 'Plan drafted.', 'Workspace FEAT-33 finished: Plan drafted.');
    await root.commit(tx => tx.appendEntry(root.id, { kind: 'gitspace.workspace', data: quiet, model: [{ role: 'user', content: quiet.text, timestamp: 2 }] }), context);
    // Wake: a display entry, then the event that starts the agent's turn and carries the line to the model.
    const wake = report('start:b', 'failed', 'Model request failed', 'Workspace FEAT-33 failed: Model request failed');
    await root.commit(tx => tx.appendEntry(root.id, { kind: 'gitspace.workspace', data: wake }), context);
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: formatConversationEvents([{ kind: 'workspace', source: 'FEAT-33', text: wake.text }]), timestamp: 3 }]);
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'text', text: 'Retrying FEAT-33.' }], 3)] });
    }, context);
    const { rows } = await createTranscriptReader(storage, none).page(root.id, { generation: null, before: null, after: null, around: null });
    expect(rows.map(row => row.item.type === 'message' ? `${row.item.role}: ${row.item.text}` : row.item.type === 'workspace-report' ? `${row.item.name} ${row.item.outcome}: ${row.item.excerpt}` : row.item.type))
      .toEqual(['user: prompt 0', 'assistant: answer 0', 'FEAT-33 finished: Plan drafted.', 'FEAT-33 failed: Model request failed', 'assistant: Retrying FEAT-33.']);
    expect(rows.find(row => row.item.type === 'workspace-report')?.item).toMatchObject({ projectId: 'project', workspaceId: 'feat-33', requestId: 'start:a' });
    // The agent's answer to the event is a turn of its own.
    expect(new Set(rows.map(row => row.turnId)).size).toBe(2);
  });
});

test('stored images show by the URL the workspace resolves, in rows and in full content; inline images and ones it gives no URL for stay as they are', async () => {
  await fixture(async (_harness, storage, root) => {
    const stored = `gs-image:v1:ws-1:6:1x1:${'a'.repeat(64)}`;
    const gone = `gs-image:v1:ws-gone:6:1x1:${'b'.repeat(64)}`;
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: stored }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }, { type: 'image', mimeType: 'image/png', data: gone }], timestamp: 1 }]);
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'toolCall', id: 'shot', name: 'read', arguments: { path: 'shot.png' } }], 2)] });
      await tx.appendEntry(root.id, { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'shot', toolName: 'read', content: [{ type: 'image', mimeType: 'image/webp', data: stored }], isError: false, timestamp: 3 }] });
    }, context);
    const asked: string[][] = [];
    const reader = createTranscriptReader(storage, none, { imageUrl: async (names) => {
      asked.push([...names].sort());
      return new Map(names.filter(name => !name.includes(':ws-gone:')).map(name => [name, `/images/${encodeURIComponent(name)}`]));
    } });
    const page = await reader.page(root.id, { generation: null, before: null, after: null, around: null });
    const rows = JSON.stringify(page.rows);
    expect(rows).toContain(`"url":"/images/${encodeURIComponent(`${stored};image/png`)}"`);
    expect(rows).toContain(`"url":"/images/${encodeURIComponent(`${stored};image/webp`)}"`);
    expect(rows).toContain('"data":"aW1hZ2U="');
    expect(rows).not.toContain(`"url":"${stored}`);
    expect(rows).toContain(`"url":"${gone};image/png"`);
    // The page's images are resolved together, each named once.
    expect(asked).toEqual([[`${stored};image/png`, `${stored};image/webp`, `${gone};image/png`].sort()]);
    const tool = page.rows.find(row => row.item.type === 'tool-call');
    if (!tool) throw new Error('Tool row missing');
    const content = await reader.content(root.id, { generation: page.generation, rowId: tool.id, offset: 0 });
    expect(content.text).toContain(`"url":"/images/${encodeURIComponent(`${stored};image/webp`)}"`);
  });
});

test('a call shows when it started executing while it runs, and once finished spans from that start to its result', async () => {
  const storage = new MemoryStorage();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const wait = defineTool({ name: 'wait', description: 'Wait until released', parameters: { type: 'object', properties: {} }, async execute() {
    started.resolve();
    await release.promise;
    return { output: [{ type: 'text', text: 'released' }] };
  } });
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'waiting', tools: [wait] }));
  const harness = await Harness.open(storage, { registry, models: createModels() }, context);
  try {
    const root = await harness.root(context, { agent: { model: { provider: 'openai', modelId: 'fixture' }, tools: [wait] } });
    const before = Date.now();
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'wait for it', timestamp: before }]);
      const call = await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'toolCall', id: 'slow', name: 'wait', arguments: {} }], before)] });
      await tx.createTask(ToolTask, { kind: 'model', assistant: call.id, callId: 'slow' }, { conversationId: root.id, ownership: { kind: 'conversation' } });
    }, context);
    harness.resume();
    await started.promise;
    const reader = createTranscriptReader(storage, none);
    const call = async () => (await reader.page(root.id, { generation: null, before: null, after: null, around: null })).rows.find(row => row.item.type === 'tool-call')?.item;
    const running = await call();
    if (running?.type !== 'tool-call' || !running.startedAt) throw new Error('The running call has no start');
    expect(running.status).toBe('running');
    expect(Date.parse(running.startedAt)).toBeGreaterThanOrEqual(before);
    // Pi measures how long a call executed with `performance.now()`, which a fake clock does not move.
    await Bun.sleep(60);
    release.resolve();
    await root.waitForIdle(context);
    const finished = await call();
    if (finished?.type !== 'tool-call' || !finished.startedAt || !finished.endedAt) throw new Error('The finished call is not timed');
    expect(finished.status).toBe('done');
    expect(Date.parse(finished.startedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(finished.endedAt) - Date.parse(finished.startedAt)).toBeGreaterThanOrEqual(50);
  } finally {
    release.resolve();
    await harness.close(context);
  }
});

test('the reply the model is writing shows as pending text and thinking while its turn runs, and none is left once it ends', async () => {
  const storage = new MemoryStorage();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const wait = defineTool({ name: 'wait', description: 'Wait until released', parameters: { type: 'object', properties: {} }, async execute() {
    started.resolve();
    await release.promise;
    return { output: [{ type: 'text', text: 'released' }] };
  } });
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'waiting', tools: [wait] }));
  const harness = await Harness.open(storage, { registry, models: createModels() }, context);
  try {
    const root = await harness.root(context, { agent: { model: { provider: 'openai', modelId: 'fixture' }, tools: [wait] } });
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'think it over', timestamp: Date.now() }]);
      const call = await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'toolCall', id: 'slow', name: 'wait', arguments: {} }], Date.now())] });
      await tx.createTask(ToolTask, { kind: 'model', assistant: call.id, callId: 'slow' }, { conversationId: root.id, ownership: { kind: 'conversation' } });
    }, context);
    harness.resume();
    await started.promise;
    const partial = { role: 'assistant', content: [{ type: 'thinking', thinking: 'Weighing the options' }, { type: 'text', text: 'The first half of' }] };
    const reader = createTranscriptReader(storage, none, { inProgress: async () => partial });
    const page = (around: string | null = null, aroundOrdinal?: number) => reader.page(root.id, { generation: null, before: null, after: null, around, ...(aroundOrdinal === undefined ? {} : { aroundOrdinal }) });
    const streamingPage = await page();
    const streaming = streamingPage.rows.map(row => row.item);
    expect(streaming).toContainEqual(expect.objectContaining({ type: 'message', role: 'assistant', text: 'The first half of', pending: true }));
    expect(streaming).toContainEqual(expect.objectContaining({ type: 'thinking', text: 'Weighing the options' }));
    const held = streamingPage.rows.find(row => row.item.type === 'message' && row.item.pending === true)!;
    release.resolve();
    await root.waitForIdle(context);
    expect((await page()).rows.some(row => row.item.type === 'message' && row.item.pending === true)).toBe(false);
    // A reader who held their place by the pending reply still gets the transcript once the turn ends: nothing was stored
    // after it here, so the latest page, with or without its ordinal.
    const latest = (await page()).rows;
    expect(latest.length).toBeGreaterThan(0);
    expect((await page(held.id, held.ordinal)).rows).toEqual(latest);
    expect((await page(held.id)).rows).toEqual(latest);
  } finally {
    release.resolve();
    await harness.close(context);
  }
});

test('a required block ask\'s question names the row the transcript reader shows its message as, and the input that led to it', async () => {
  await fixture(async (harness, storage, root) => {
    const block = { root: 'ship', elements: { ship: { type: 'Card', id: 'ship', ask: { required: true, prompt: 'Ship it?' }, props: { title: 'Ship it?' }, children: ['go'] }, go: { type: 'Button', props: { label: 'Ship it' }, on: { press: { action: 'stage', params: { kind: 'answer', label: 'Ship it' } } }, children: [] } }, state: {} };
    await turn(root, 0, 1);
    // A follow-up before the reply: the reply below is stored after the newest entry it followed up.
    await followStoredEntries(harness, storage);
    await root.commit(async tx => {
      await input(tx, root, [{ role: 'user', content: 'Ready?', timestamp: 2 }], 'automation:run-1');
      await tx.appendEntry(root.id, { kind: 'pi.assistant', model: [assistant([{ type: 'thinking', thinking: 'Ask first.' }, { type: 'text', text: `One question:\n\`\`\`gitspace-ui\n${JSON.stringify(block)}\n\`\`\`` }], 3)] });
    }, context);
    await followStoredEntries(harness, storage);
    const questions = (await harness.snapshot(QuestionsDoc, context))?.items ?? [];
    const page = await createTranscriptReader(storage, none).page(root.id, { generation: null, before: null, after: null, around: null });
    const row = page.rows.find(candidate => candidate.item.type === 'message' && candidate.item.role === 'assistant' && candidate.item.text.includes('gitspace-ui'));
    expect(row).toBeDefined();
    // `blockAskQuestionId(<message row id>, <element id>)`: the row id is the one this reader gives the message.
    expect(questions.map(question => [question.id, question.request])).toEqual([[`block-ask:${row?.item.id ?? ''}:ship`, 'automation:run-1']]);
  });
});

test('a reply whose block the agent corrected shows once, as one message row with the correction in place and marked; its fix step shows nothing', async () => {
  const storage = new MemoryStorage();
  const fence = '```';
  const reply = `Here is the flow:\n${fence}mermaid\n\n${fence}\nThat is all.`;
  const script: AssistantMessage['content'][] = [
    [{ type: 'thinking', thinking: 'Draw it.' }, { type: 'text', text: reply }],
    [{ type: 'thinking', thinking: 'Fix it.' }, { type: 'toolCall', id: 'bad', name: 'fix_block', arguments: { block: 1, source: '' } }],
    [{ type: 'toolCall', id: 'good', name: 'fix_block', arguments: { block: 1, source: 'graph TD; A-->B' } }],
  ];
  let requests = 0;
  const models = Object.assign(createModels(), { getModel: () => fixtureModel, streamSimple() {
    const content = script[requests++] ?? [{ type: 'text', text: 'Done.' }];
    const message = assistant(content, Date.now());
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }); stream.end(message);
    return stream;
  } });
  const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
  const runtime = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage, models, model: { provider: 'openai', modelId: 'fixture' },
    tools: { images: { store: async image => image, load: async image => image }, invoke: unused, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {}, results: { put: unused, text: unused } },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit', onReport: error => { throw error; },
    admitInference: async () => ({ provider: 'openai', modelId: 'fixture' }), bindInferenceConversation: async () => {}, refuseRequest: unused, unfinished: { begin: () => 0, end: () => {} },
  });
  try {
    const root = runtime.root;
    await runtime.lifecycle.admit(root.id, 'draw');
    await root.submit({ type: 'input', content: 'Draw the flow', requestId: 'draw' }, context);
    await root.waitForIdle(context);
    expect(requests).toBe(3);
    const corrections = async (id: ConversationId) => (await runtime.harness.snapshot(BlockCorrectionsDoc, id, context))?.replies ?? {};
    const by = { kind: 'person' as const, principalId: 'p-maya', via: 'Claude' };
    const { rows } = await createTranscriptReader(storage, none, { blockCorrections: corrections, messageAuthors: requestIds => Object.fromEntries(requestIds.map(requestId => [requestId, requestId === 'draw' ? by : { kind: 'agent' }])) }).page(root.id, { generation: null, before: null, after: null, around: null });
    // Only the message names who wrote it: nothing the agent wrote does.
    expect(rows.flatMap(row => row.item.type === 'message' ? [[row.item.role, row.item.by]] : [])).toEqual([['user', by], ['assistant', undefined]]);
    const entries = (await root.entries({}, 64, undefined, context)).items.toReversed();
    const [input] = entries;
    const stored = entries.find(entry => entry.kind === 'pi.assistant');
    // The stored reply is as the model wrote it; its row is the one it always was, with the corrected block in place.
    expect(stored?.model?.[0]).toMatchObject({ content: [{ type: 'thinking', thinking: 'Draw it.' }, { type: 'text', text: reply }] });
    expect(rows.map(row => ({ id: row.id, turn: row.turnId, status: row.turnStatus, item: row.item }))).toEqual([
      { id: `pi:${String(root.id)}:turn:${Number(input?.id) * 1024}:user`, turn: `pi:${String(root.id)}:turn:${Number(input?.id) * 1024}`, status: 'done', item: expect.objectContaining({ type: 'message', role: 'user', text: 'Draw the flow' }) },
      { id: expect.stringContaining(':thinking:'), turn: `pi:${String(root.id)}:turn:${Number(input?.id) * 1024}`, status: 'done', item: expect.objectContaining({ type: 'thinking', text: 'Draw it.' }) },
      {
        id: piMessageRowId(String(root.id), Number(input?.id), Number(stored?.id), 0, 1), turn: `pi:${String(root.id)}:turn:${Number(input?.id) * 1024}`, status: 'done',
        item: expect.objectContaining({ type: 'message', role: 'assistant', text: `Here is the flow:\n${fence}mermaid\ngraph TD; A-->B\n${fence}\nThat is all.`, corrected: [{ block: 0, at: expect.any(String), issues: ['the Mermaid source is empty'] }] }),
      },
    ]);
    // The fix step is stored, for the inspector and the model; the person's transcript has none of it.
    expect(entries.map(entry => entry.kind)).toEqual(expect.arrayContaining(['gitspace.block-fix', 'gitspace.block-correction', 'pi.tool-result']));
    expect(rows.some(row => JSON.stringify(row.item).includes('fix_block') || JSON.stringify(row.item).includes('Fix it.'))).toBe(false);
  } finally { await runtime.harness.close(context); }
});

test('a message shows a drive file it embeds at the version it had when stored: its own tool call rewriting the file, a later message, a missing file and a person\'s message', async () => {
  const storage = new MemoryStorage();
  const dot = 'drive://workspace/check/dot.svg';
  const red = `sha256:${'a'.repeat(64)}`;
  const blue = `sha256:${'b'.repeat(64)}`;
  const files: Record<string, string> = { [dot]: red };
  const script: AssistantMessage[] = [
    assistant([{ type: 'text', text: `Red: ![dot](${dot})` }, { type: 'toolCall', id: 'paint', name: 'write', arguments: { path: dot, content: '<svg fill="blue"/>', message: 'Paint it blue' } }], 1_001),
    assistant([{ type: 'text', text: `Blue: ![dot](${dot}), and ![gone](drive://workspace/check/gone.svg).` }], 1_002),
  ];
  const models = Object.assign(createModels(), { getModel: () => fixtureModel, streamSimple() {
    const message = script.shift();
    if (!message) throw new Error('No more replies');
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }); stream.end(message);
    return stream;
  } });
  const admit = async () => ({ provider: 'openai', modelId: 'fixture' });
  const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };
  const runtime = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage, models, model: { provider: 'openai', modelId: 'fixture' },
    tools: { images: { store: async image => image, load: async image => image }, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {}, results: { put: unused, text: unused },
      // The write the reply's own call makes rewrites the file it shows.
      async invoke(input) {
        files[dot] = blue;
        return { requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: 'Wrote it.' }] };
      },
      driveVersions: async urls => Object.fromEntries(urls.flatMap(url => files[url] ? [[url, files[url]]] : [])) },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit', onReport: error => { throw error; },
    admitInference: admit, bindInferenceConversation: async () => {}, refuseRequest: unused, unfinished: { begin: () => 0, end: () => {} },
  });
  const controls = createSessionControls({ ...runtime, admitInference: admit, reload: async () => {}, catalog: async () => ({ models: [], roles: [] }),
    history: { conversation: unused, recent: async () => ({ anchorId: null, prompts: [], tokens: null }), page: unused, resolve: unused, transcriptPage: unused, transcriptContent: unused, usage: unused } });
  try {
    const root = runtime.root;
    await controls.execute(String(root.id), { type: 'prompt', text: `Draw this: ![mine](${dot})` }, false, 'device-a');
    await root.waitForIdle(context);
    expect(files[dot]).toBe(blue);
    const media = async (id: ConversationId) => (await runtime.harness.snapshot(MediaPinsDoc, id, context)) ?? { inputs: {}, replies: {} };
    // A fresh read of the stored rows, as after a reload.
    const { rows } = await createTranscriptReader(storage, none, { mediaPins: media }).page(root.id, { generation: null, before: null, after: null, around: null });
    const messages = rows.flatMap(row => row.item.type === 'message' ? [{ role: row.item.role, text: row.item.text, pins: row.item.pins }] : []);
    expect(messages).toEqual([
      { role: 'user', text: `Draw this: ![mine](${dot})`, pins: { [dot]: red } },
      // Pinned before its own call wrote the file blue.
      { role: 'assistant', text: `Red: ![dot](${dot})`, pins: { [dot]: red } },
      // A file that does not exist is not pinned.
      { role: 'assistant', text: `Blue: ![dot](${dot}), and ![gone](drive://workspace/check/gone.svg).`, pins: { [dot]: blue } },
    ]);
  } finally { await runtime.harness.close(context); }
});

test('a compaction reads back as its summary, why it ran and head, the first entry it kept; the entries it summarized stay readable', async () => {
  await fixture(async (_harness, storage, root) => {
    await turn(root, 1, 0);
    const kept = await root.commit(tx => input(tx, root, [{ role: 'user', content: 'prompt 2', timestamp: 2 }]), context);
    const summary = '## Goal\nRename the bucket.\n\n<summary> stays as written inside it.';
    // As pi places it: the summary wrapped for the model, `head` the first entry the new context keeps.
    const compaction = await root.commit(tx => tx.appendEntry(root.id, { kind: 'pi.compaction', head: kept.id, data: { reason: 'threshold' }, model: [{ role: 'user', content: [{ type: 'text', text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>` }], timestamp: 3 }] }), context);
    const events = RuntimeTranscriptSchema.parse(await (await transcriptResponse(storage, root, none)).json());
    expect(events.find(event => event.kind === 'compaction')).toEqual({ sessionId: String(root.id), ordinal: Number(compaction.id) * 1024, kind: 'compaction', createdAt: new Date(3).toISOString(), payload: { entryId: String(compaction.id), reason: 'threshold', head: Number(kept.id) * 1024, summary } });
    const summarized = RuntimeTranscriptSchema.parse(await (await transcriptResponse(storage, root, none, 'json', { before: Number(kept.id) * 1024 })).json());
    expect(summarized.map(event => event.payload.message)).toEqual([{ role: 'user', content: 'prompt 1', timestamp: 1 }, assistant([{ type: 'text', text: 'answer 1' }], 1)]);
  });
});
