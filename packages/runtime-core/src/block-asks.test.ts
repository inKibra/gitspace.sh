import { expect, test } from 'vitest';
import { AssistantEntry, Harness, MemoryStorage, createRegistry, type EntryRecord } from '@earendil-works/pi-durable';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, createModels, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { RuntimeIdentitySchema, questionClosedAs, questionState } from '@gitspace/protocol-runtime';
import { piMessageRowId } from '@gitspace/blocks';
import { blockAskQuestionId } from '@gitspace/protocol/gitspace-ui';
import { createRuntimeHarness } from './harness.js';
import { BlockAsksDoc, CommentLookupDoc, QuestionsDoc, StagedCommentsDoc } from './documents.js';
import { closeRepliedQuestions, postQuestion, withdrawCard } from './questions.js';
import { followStoredEntries } from './entry-follow-up.js';
import { createSessionControls } from './session-controls.js';

const model: Model<Api> = { id: 'block-asks', name: 'Block asks', provider: 'test', api: 'test', baseUrl: 'https://invalid.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const unused = async (): Promise<never> => { throw new Error('Unexpected service'); };

/** A reply whose gitspace-ui block asks "Which cache?" with two choices; `required` says whether it must be answered. */
function choiceBlock(required: boolean): string {
  const spec = {
    root: 'card',
    elements: {
      card: { type: 'Card', id: 'cache-choice', ask: { required, prompt: 'Which cache?' }, props: { title: 'Which cache?' }, children: ['options'] },
      options: { type: 'RadioGroup', props: { label: null, value: { $bindState: '/choice' }, options: { $state: '/options' } }, children: [] },
    },
    state: { choice: '', options: [{ value: 'kv', label: 'Workers KV' }, { value: 'do', label: 'Durable Object' }] },
  };
  return `Pick one:\n\`\`\`gitspace-ui\n${JSON.stringify(spec)}\n\`\`\`\n`;
}

/** The workspace runtime's harness whose model gives the `replies` in order, the first after thinking, and "Done." to
 * every request after them; every request's messages are recorded. `{ withdraw }` is a script that withdraws that card. */
async function open(reply: string | readonly (string | { withdraw: string })[], storage = new MemoryStorage()) {
  const replies = typeof reply === 'string' ? [reply] : reply;
  const requests: string[] = [];
  const reports: unknown[] = [];
  let arrived = Promise.withResolvers<void>();
  const models = Object.assign(createModels(), { getModel: () => model, streamSimple(_model: Model<Api>, request: { messages: unknown[] }) {
    const next = replies[requests.length] ?? 'Done.';
    const content: AssistantMessage['content'] = typeof next === 'string' ? [...(requests.length === 0 ? [{ type: 'thinking' as const, thinking: 'A choice for the user.' }] : []), { type: 'text', text: next }] : [{ type: 'toolCall', id: 'script', name: 'codemode', arguments: { code: 'await tools.blocks({ op: "withdraw" });' } }];
    const reply: AssistantMessage = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, stopReason: typeof next === 'string' ? 'stop' : 'toolUse', timestamp: Date.now(), usage };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message: reply }); stream.end(reply);
    requests.push(JSON.stringify(request.messages));
    const done = arrived; arrived = Promise.withResolvers(); done.resolve();
    return stream;
  } });
  const runtime = await createRuntimeHarness({
    identity: RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), storage, models, model: { provider: 'test', modelId: model.id },
    tools: { images: { store: async image => image, load: async image => image }, prepareBrowser: unused, takeoverTab: unused, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {}, results: { put: unused, text: unused },
      async invoke(input) {
        const id = replies.flatMap(reply => typeof reply === 'string' ? [] : [reply.withdraw])[0];
        if (input.tool !== 'codemode' || id === undefined) throw new Error(`Unexpected tool ${input.tool}`);
        const outcome = await input.codemodeTools?.({ tool: 'blocks', args: { op: 'withdraw', id }, callId: 'withdraw', signal: new AbortController().signal });
        return { requestId: input.requestId, attemptId: input.attemptId, status: 'completed', content: [{ type: 'text', text: JSON.stringify(outcome) }] };
      } },
    operations: { execute: unused, reconcile: async () => null, cancel: unused, jobScope: () => ({ projectId: 'project', workspaceId: 'workspace' }), controlJob: unused, observeProcess: unused, stopProcess: unused, wakeAt: async () => {} },
    retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
    onReport: error => { reports.push(error); }, admitInference: async () => ({ provider: 'test', modelId: model.id }), bindInferenceConversation: async () => {},
    refuseRequest: unused, unfinished: { begin: () => 0, end: () => {} },
  });
  const controls = createSessionControls({ ...runtime, admitInference: async () => ({ provider: 'test', modelId: model.id }), reload: async () => {}, catalog: async () => ({ models: [], roles: [] }),
    history: { conversation: unused, recent: async () => ({ anchorId: null, prompts: [], tokens: null }), page: unused, resolve: unused, transcriptPage: unused, transcriptContent: unused, usage: unused } });
  /** Submits "Pick a cache" and waits for the turn to end; answers the input's entry and the reply's entry. */
  async function turn(): Promise<{ input: number; reply: EntryRecord }> {
    const submission = await runtime.root.submit({ type: 'input', requestId: 'cache', content: 'Pick a cache' }, context);
    await runtime.root.waitForIdle(context);
    const input = (await submission.status(context)).entry;
    const reply = (await runtime.root.entries({}, 50, undefined, context)).items.find(entry => AssistantEntry.is(entry));
    if (input === undefined || !reply) throw new Error('The turn stored no input or reply');
    return { input: Number(input), reply };
  }
  /** The block-ask questions. */
  async function questions() {
    return (await runtime.harness.snapshot(QuestionsDoc, context))?.items.filter(item => item.id.startsWith('block-ask:')) ?? [];
  }
  /** The block-ask questions once there are `count`: they are posted after the commit that stored the reply. */
  async function posted(count = 1) {
    let committed = Promise.withResolvers<void>();
    const observation = runtime.harness.observeCommits({ end() {}, advance() { const done = committed; committed = Promise.withResolvers(); done.resolve(); } });
    try {
      for (let found = await questions(); ; found = await questions()) {
        if (found.length >= count) return found;
        await committed.promise;
      }
    } finally { observation.detach(); }
  }
  /** Every request the provider received once `count` arrived. */
  async function received(count: number) { while (requests.length < count) await arrived.promise; return requests; }
  return { ...runtime, storage, controls, requests, reports, turn, questions, posted, received };
}

test('a required block ask in a stored reply posts one open question under its message row, once, and its answer is the next input', async () => {
  const f = await open(choiceBlock(true));
  try {
    const { input, reply } = await f.turn();
    const conversationId = String(f.root.id);
    // The transcript's row for the reply's text (model message 0, content part 1 after the thinking) in the turn its input opened.
    const id = blockAskQuestionId(piMessageRowId(conversationId, input, Number(reply.id), 0, 1), 'cache-choice');
    const [question, ...others] = await f.posted();
    expect(others).toEqual([]);
    expect(question).toMatchObject({ id, conversationId, kind: 'ask', prompt: 'Which cache?', choices: ['Workers KV', 'Durable Object'], answer: null });
    // Open: the workspace status counts it as Needs you.
    expect(question && questionState(question)).toBe('open');
    // Following up its reply again, from storage, finds its question.
    await f.harness.commit(async tx => { (await tx.doc(BlockAsksDoc)).through = 0; }, context);
    await followStoredEntries(f.harness, f.storage);
    expect((await f.questions()).map(item => item.id)).toEqual([id]);
    expect(f.requests).toHaveLength(1);
    await f.controls.execute(conversationId, { type: 'answerAsk', id, answers: [{ id: 'cache-choice', selectedOptions: ['Durable Object'], customInput: null }] });
    const [, next] = await f.received(2);
    expect(next).toContain(`The user answered your question (question ${id}).`);
    expect(next).toContain('Question: Which cache?');
    expect(next).toContain('Answer: Durable Object');
    await f.root.waitForIdle(context);
    const answered = (await f.questions()).find(item => item.id === id);
    expect(answered).toMatchObject({ answer: [{ id: 'cache-choice', selectedOptions: ['Durable Object'], customInput: null }], answeredAt: expect.any(String) });
    expect(answered && questionState(answered)).toBe('answered');
    await expect(f.controls.execute(conversationId, { type: 'answerAsk', id, answers: [{ id: 'cache-choice', selectedOptions: ['Workers KV'], customInput: null }] })).rejects.toThrow(`Question ${id} is already answered`);
    expect(f.reports).toEqual([]);
  } finally { await f.harness.close(context); }
});

test('a run waits on the question its turn asked, and an MCP client\'s answer carries it to the reply of the turn the answer starts', async () => {
  const f = await open(choiceBlock(true));
  try {
    const conversationId = String(f.root.id);
    expect((await f.controls.execute(conversationId, { type: 'run', requestId: 'unknown' })).run).toMatchObject({ state: 'missing' });
    await f.turn();
    const [question] = await f.posted();
    const id = question?.id ?? '';
    expect((await f.controls.execute(conversationId, { type: 'run', requestId: 'cache' })).run).toMatchObject({ conversationId, requestId: 'cache', state: 'waiting', text: expect.stringContaining('Pick one:'), question: { id, prompt: 'Which cache?' } });
    await f.controls.execute(conversationId, { type: 'answerAsk', id, answers: [{ id, selectedOptions: ['Durable Object'], customInput: null }], answeredBy: 'mcp-client' });
    const [, next] = await f.received(2);
    expect(next).toContain(`The user answered your question (question ${id}) through an MCP client.`);
    await f.root.waitForIdle(context);
    expect((await f.controls.execute(conversationId, { type: 'run', requestId: 'cache' })).run).toEqual({ conversationId, requestId: `question-closed:${id}`, state: 'finished', text: 'Done.', question: null });
    expect((await f.questions()).find(item => item.id === id)?.answeredBy).toMatchObject({ by: 'mcp-client', at: expect.any(String) });
    expect(f.reports).toEqual([]);
  } finally { await f.harness.close(context); }
});

test('an optional block ask posts no question', async () => {
  const f = await open(choiceBlock(false));
  try {
    await f.turn();
    await followStoredEntries(f.harness, f.storage);
    expect(await f.questions()).toEqual([]);
    expect(f.reports).toEqual([]);
  } finally { await f.harness.close(context); }
});

test('a reply stored with no scan after it (a reset between its commit and its question\'s) gets its question when the workspace opens', async () => {
  const storage = new MemoryStorage();
  // The last scan read every entry so far; pi stores an input and a reply with a required ask, and the workspace object
  // resets before the commit that posts its question.
  const plain = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, context);
  const root = await plain.root(context);
  const stored = await root.commit(async tx => {
    (await tx.doc(BlockAsksDoc)).through = 0;
    const input = await tx.appendEntry(root.id, { kind: 'pi.user', model: [{ role: 'user', content: 'Pick a cache', timestamp: 1 }] });
    await tx.createSubmission({ conversationId: root.id, type: 'input', status: 'placed', entry: input.id });
    const reply = await tx.appendEntry(root.id, { kind: AssistantEntry.kind, model: [{ role: 'assistant', content: [{ type: 'text', text: choiceBlock(true) }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 2, usage }] });
    return { input: Number(input.id), reply: Number(reply.id) };
  }, context);
  const conversationId = String(root.id);
  // Closing a harness closes its storage; the reset leaves the stored rows to the workspace's next open.
  const f = await open('Done.', storage);
  try {
    expect(String(f.root.id)).toBe(conversationId);
    const [question, ...others] = await f.questions();
    expect(others).toEqual([]);
    expect(question).toMatchObject({ id: blockAskQuestionId(piMessageRowId(conversationId, stored.input, stored.reply, 0, 0), 'cache-choice'), kind: 'ask', prompt: 'Which cache?', answer: null });
    expect(question && questionState(question)).toBe('open');
    expect((await f.harness.snapshot(BlockAsksDoc, context))?.through).toBeGreaterThanOrEqual(stored.reply);
    expect(f.reports).toEqual([]);
  } finally { await f.harness.close(context); }
});

test('a turn that asks nothing moves the follow-up marks to its newest entry, and the next open reads none of its entries', async () => {
  const storage = new MemoryStorage();
  const f = await open('Use KV.', storage);
  try {
    await f.turn();
    const newest = Number((await f.root.entries({}, 1, undefined, context)).items[0]?.id);
    let committed = Promise.withResolvers<void>();
    const observation = f.harness.observeCommits({ end() {}, advance() { const done = committed; committed = Promise.withResolvers(); done.resolve(); } });
    try {
      for (;;) {
        const [asks, lookup] = await Promise.all([f.harness.snapshot(BlockAsksDoc, context), f.harness.snapshot(CommentLookupDoc, context)]);
        if ((asks?.through ?? 0) >= newest && (lookup?.through ?? 0) >= newest) break;
        await committed.promise;
      }
    } finally { observation.detach(); }
    // The workspace object resets: the next open reads entries only after the marks.
    let read = 0;
    const scan = storage.scanEntries.bind(storage);
    storage.scanEntries = async (query, limit, cursor, ctx) => { const page = await scan(query, limit, cursor, ctx); read += page.items.length; return page; };
    const reopened = await open('Use KV.', storage);
    expect(read).toBe(0);
    expect(reopened.reports).toEqual([]);
    expect(f.reports).toEqual([]);
  } finally { await f.harness.close(context); }
});

test('a person\'s message taken before a reply\'s question is posted makes it post closed as replied; a later reply\'s question opens', async () => {
  const storage = new MemoryStorage();
  const plain = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, context);
  try {
    const root = await plain.root(context);
    const conversationId = String(root.id);
    // pi stores a reply with a required ask; its question is not posted yet.
    const stored = await root.commit(async tx => {
      (await tx.doc(BlockAsksDoc)).through = 0;
      const input = await tx.appendEntry(root.id, { kind: 'pi.user', model: [{ role: 'user', content: 'Pick a cache', timestamp: 1 }] });
      await tx.createSubmission({ conversationId: root.id, type: 'input', status: 'placed', entry: input.id });
      const reply = await tx.appendEntry(root.id, { kind: AssistantEntry.kind, model: [{ role: 'assistant', content: [{ type: 'text', text: choiceBlock(true) }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 2, usage }] });
      return { input: Number(input.id), reply: Number(reply.id) };
    }, context);
    // The person writes in the chat first: the commit that takes their message, as a prompt from a device makes it.
    await root.commit(async tx => {
      await closeRepliedQuestions(tx, root.id);
      await root.submit(tx, { type: 'input', requestId: 'person', content: 'Use KV.' });
    }, context);
    await followStoredEntries(plain, storage);
    const id = blockAskQuestionId(piMessageRowId(conversationId, stored.input, stored.reply, 0, 0), 'cache-choice');
    const [question, ...others] = (await plain.snapshot(QuestionsDoc, context))?.items ?? [];
    expect(others).toEqual([]);
    expect(question).toMatchObject({ id, kind: 'ask', answer: null, closed: { reason: 'replied' } });
    // Nothing waits on the person: Needs you counts open questions only.
    expect(question && questionState(question)).toBe('closed');

    // A reply stored after the person's message asks anew: its question opens.
    const later = await root.commit(async tx => {
      const input = await tx.appendEntry(root.id, { kind: 'pi.user', model: [{ role: 'user', content: 'Pick again', timestamp: 3 }] });
      await tx.createSubmission({ conversationId: root.id, type: 'input', status: 'placed', entry: input.id });
      const reply = await tx.appendEntry(root.id, { kind: AssistantEntry.kind, model: [{ role: 'assistant', content: [{ type: 'text', text: choiceBlock(true) }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 4, usage }] });
      return { input: Number(input.id), reply: Number(reply.id) };
    }, context);
    await followStoredEntries(plain, storage);
    const reasked = (await plain.snapshot(QuestionsDoc, context))?.items.find(item => item.id !== id);
    expect(reasked && questionState(reasked)).toBe('open');
    expect(later.reply).toBeGreaterThan(stored.reply);
  } finally { await plain.close(context); }
});

/** A reply whose AskCard `id` asks `question`. */
const card = (id: string, question: string): string => `\`\`\`gitspace-ui AskCard id=${id} ask=required\n${JSON.stringify({ question, options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] })}\n\`\`\``;

test('a new card with the id of an open one takes its place in the same commit: no turn starts, its staged answer leaves the message with why, and an answer to it is refused with the newer one', async () => {
  const f = await open([card('merge-214', 'Merge #214?'), `${card('merge-214', 'Merge #214 without the browser check?')}\n${card('name', 'Which name?')}`]);
  try {
    const id = String(f.root.id);
    await f.turn();
    const [first] = await f.posted();
    if (!first) throw new Error('No card was posted');
    const yes = [{ id: 'merge-214', selectedOptions: ['Yes'], customInput: null }];
    await f.controls.execute(id, { type: 'stageAnswer', questionId: first.id, answer: yes }, false, 'phone');
    // The checks finish: a turn nobody started looks again and asks anew.
    await f.root.submit({ type: 'input', requestId: 'checks', content: 'The checks failed.' }, context);
    await f.root.waitForIdle(context);
    const [old, newer, other] = await f.posted(3);
    if (!old || !newer || !other) throw new Error('No newer card was posted');
    expect(old).toMatchObject({ id: first.id, answer: null, closed: { reason: 'expired', replacedBy: newer.id } });
    expect(old.closed && questionClosedAs(old.closed)).toBe('replaced');
    expect([newer, other].map(item => [item.prompt, questionState(item)])).toEqual([['Merge #214 without the browser check?', 'open'], ['Which name?', 'open']]);
    expect(await f.harness.snapshot(StagedCommentsDoc, context)).toMatchObject({ answers: [], taken: [{ questionId: first.id, answer: yes, prompt: 'Merge #214?', why: 'replaced' }] });
    // Every way to answer the old one is refused, and none answers the new one.
    const refused = `Question ${first.id} was replaced by a newer question, so this answer was not applied. Open in its place is question ${newer.id}: “Merge #214 without the browser check?” Its choices: Yes, No.`;
    await expect(f.controls.execute(id, { type: 'answerAsk', id: first.id, answers: yes }, false, 'phone')).rejects.toThrow(refused);
    await expect(f.controls.execute(id, { type: 'stageAnswer', questionId: first.id, answer: yes }, false, 'phone')).rejects.toThrow(refused);
    await expect(f.controls.execute(id, { type: 'prompt', text: 'Go on', answers: [{ questionId: first.id, answer: yes }] }, false, 'phone')).rejects.toThrow(refused);
    expect((await f.questions()).filter(item => questionState(item) === 'open')).toHaveLength(2);
    // Reading the stored replies again changes nothing, and neither closing started a turn.
    await followStoredEntries(f.harness, f.storage);
    expect((await f.questions()).filter(item => questionState(item) === 'open')).toHaveLength(2);
    expect(f.requests).toHaveLength(2);
    // The note on the answer goes when it is hidden, or with the person's next message.
    await f.controls.execute(id, { type: 'unstageAnswer', questionId: first.id }, false, 'phone');
    expect((await f.harness.snapshot(StagedCommentsDoc, context))?.taken).toEqual([]);
    expect(f.reports).toEqual([]);
  } finally { await f.harness.close(context); }
});

test('an agent withdraws its own open card by its id: it is asked no more, no turn starts, and a card of another conversation is not touched', async () => {
  const f = await open([card('merge-214', 'Merge #214?'), { withdraw: 'merge-214' }]);
  try {
    const id = String(f.root.id);
    await f.turn();
    const [asked] = await f.posted();
    if (!asked) throw new Error('No card was posted');
    // Another conversation of this workspace has a card with the same id.
    const theirs = asked.id.replace(`pi:${id}:`, 'pi:77:');
    await f.harness.commit(tx => postQuestion(tx, { id: theirs, conversationId: '77', kind: 'ask', prompt: 'Merge #214?', choices: ['Yes'] }), context);
    const answer = [{ id: 'merge-214', selectedOptions: ['Yes'], customInput: null }];
    await f.controls.execute(id, { type: 'stageAnswer', questionId: asked.id, answer }, false, 'phone');
    await f.root.submit({ type: 'input', requestId: 'merged', content: 'Mina merged it on GitHub.' }, context);
    await f.root.waitForIdle(context);
    const [mine, other] = await f.questions();
    expect(mine).toMatchObject({ id: asked.id, answer: null, closed: { reason: 'expired', withdrawn: true } });
    expect(other && questionState(other)).toBe('open');
    expect((await f.harness.snapshot(StagedCommentsDoc, context))?.taken).toEqual([{ questionId: asked.id, answer, prompt: 'Merge #214?', why: 'withdrawn' }]);
    // The turn went on to its end with the call's answer; the withdrawal itself started none.
    expect(f.requests).toHaveLength(3);
    expect(f.requests[2]).toContain('Withdrew question card merge-214');
    await expect(f.controls.execute(id, { type: 'answerAsk', id: asked.id, answers: answer }, false, 'phone')).rejects.toThrow('its agent withdrew it');
    const withdraw = (element: string) => f.harness.commit(tx => withdrawCard(tx, id, element), context);
    // Made again by a retried call it says the same; it reaches no other conversation's card and none that is over.
    expect(await withdraw('merge-214')).toContain('Withdrew question card merge-214');
    await f.harness.commit(tx => postQuestion(tx, { id: theirs.replace('merge-214', 'name'), conversationId: '77', kind: 'ask', prompt: 'Which name?', choices: [] }), context);
    await expect(withdraw('name')).rejects.toThrow('This conversation posted no question card name');
    // The person's next message takes the note with it.
    await f.controls.execute(id, { type: 'prompt', text: 'Thanks' }, false, 'phone');
    expect((await f.harness.snapshot(StagedCommentsDoc, context))?.taken).toEqual([]);
  } finally { await f.harness.close(context); }
});
