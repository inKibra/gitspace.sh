import { expect, test } from 'bun:test';
import { askedItem } from '@gitspace/protocol-workspace';
import { RuntimeSnapshotSchema, RuntimeWorkspaceStatusSchema, type RuntimeWorkspaceStatus } from '@gitspace/protocol-runtime';
import { agentActivity, agentCounts, conversationStatus, standingFailure, workspacePlanStep, workspaceRuns, workspaceStatusSummary, workspaceTodo, workspaceWaiting, type LiveAgents } from '../src/workspace-status.js';

const noMachines: Pick<RuntimeWorkspaceStatus, 'cloud' | 'machines'> = { cloud: { version: null, conflicts: [] }, machines: [] };
const main = { id: 'main', parentId: null, failure: null };
const child = { id: 'child', parentId: 'main', failure: null };

const at = (minute: number) => `2026-12-27T10:${String(minute).padStart(2, '0')}:00.000Z`;

function summarize(live: LiveAgents, status = noMachines, commands: Parameters<typeof workspaceRuns>[0]['commands'] = []) {
  const activity = agentActivity(live);
  const runs = workspaceRuns({ rootId: 'main', activity, agents: new Map([['child', { name: 'researcher', since: at(5) }]]), commands });
  return { summary: workspaceStatusSummary(agentCounts(live.conversations, activity), runs, status), statuses: Object.fromEntries([...activity].map(([id, state]) => [id, conversationStatus(state)])) };
}

test('a conversation stored as running is not green without a live task', () => {
  // The replica a reset object restores still says running; only live tasks decide.
  const stored = RuntimeSnapshotSchema.parse({ version: 1, projectId: 'project', workspaceId: 'workspace', cursor: 7, conversations: [{ id: 'main', parentId: null, title: 'Workspace', status: 'running', messages: [] }], tasks: [], attachments: [], questions: [], documents: {} });
  const result = summarize({ conversations: stored.conversations.map(conversation => ({ ...conversation, failure: conversation.error ?? null })), tasks: [], questions: [] });
  expect(result.summary.primaryColor).toBe('blue');
  expect(result.summary.agents).toEqual({ green: 0, blue: 1, orange: 0, red: 0 });
  expect(result.statuses).toEqual({ main: 'idle' });
});

test('a live foreground task is green; background work that is no command, such as a server\'s watch, is not', () => {
  const working = summarize({ conversations: [main, child], tasks: [{ conversationId: 'main', background: false }], questions: [] });
  expect(working.summary.primaryColor).toBe('green');
  expect(working.summary.runs).toBeUndefined();
  expect(working.statuses).toEqual({ main: 'running', child: 'idle' });
  const background = summarize({ conversations: [main], tasks: [{ conversationId: 'main', background: true }], questions: [] });
  expect(background.summary.primaryColor).toBe('blue');
  expect(background.statuses).toEqual({ main: 'idle' });
});

test('a command or subagent left running keeps a finished turn from being a person\'s, and the status names it', () => {
  const tasks = [{ conversationId: 'main', background: true }];
  const left = summarize({ conversations: [main], tasks, questions: [] }, noMachines, [{ command: 'bun run import\nbun run count', since: at(9) }]);
  // The agent itself is idle: the chat takes a message as before, and no working agent is counted.
  expect(left.summary).toMatchObject({ primaryColor: 'green', runs: { kind: 'command', name: 'bun run import', since: at(9), more: 0 }, agents: { green: 0, blue: 1 } });
  expect(left.statuses).toEqual({ main: 'idle' });
  // Of several, the oldest is named, with since when it runs.
  const live = { conversations: [main, child], tasks: [...tasks, { conversationId: 'child', background: false }], questions: [] };
  expect(summarize(live, noMachines, [{ command: 'bun test', since: at(9) }]).summary.runs).toEqual({ kind: 'agent', name: 'researcher', since: at(5), more: 1 });
  expect(summarize(live, noMachines, [{ command: 'bun test', since: at(9) }, { command: 'x'.repeat(200), since: at(1) }]).summary.runs).toEqual({ kind: 'command', name: `${'x'.repeat(79)}…`, since: at(1), more: 2 });
  // What needs a person still comes first.
  const asks = summarize({ conversations: [main], tasks, questions: [{ conversationId: 'main', kind: 'ask', answer: null }] }, noMachines, [{ command: 'bun run import', since: at(9) }]);
  expect(asks.summary.primaryColor).toBe('orange');
  const failed = summarize({ conversations: [{ ...main, failure: 'The model request failed' }], tasks, questions: [] }, noMachines, [{ command: 'bun run import', since: at(9) }]);
  expect(failed.summary.primaryColor).toBe('red');
  for (const { summary } of [asks, failed]) expect(summary.runs).toBeUndefined();
});

test('a question or approval waiting on a person is orange even while its task runs', () => {
  const tasks = [{ conversationId: 'main', background: false }];
  const approval = summarize({ conversations: [main], tasks, questions: [{ conversationId: 'main', kind: 'approval', answer: null }] });
  expect(approval.summary.primaryColor).toBe('orange');
  expect(approval.statuses).toEqual({ main: 'waiting' });
  const question = summarize({ conversations: [main], tasks, questions: [{ conversationId: 'main', kind: 'ask', answer: null }] });
  expect(question.summary.primaryColor).toBe('orange');
  const answered = summarize({ conversations: [main], tasks, questions: [{ conversationId: 'main', kind: 'approval', answer: true }] });
  expect(answered.summary.primaryColor).toBe('green');
});

test('a closed question waits on no one: the workspace is not orange for it', () => {
  for (const reason of ['dismissed', 'stopped', 'expired', 'replied'] as const) {
    const closed = summarize({ conversations: [main], tasks: [], questions: [{ conversationId: 'main', kind: 'ask', answer: null, closed: { reason, at: '2026-11-13T10:00:00.000Z' } }] });
    expect(closed.summary.primaryColor).toBe('blue');
    expect(closed.statuses).toEqual({ main: 'idle' });
  }
});

test('a failed main conversation is red until a task runs again; a failed subagent reports to its parent', () => {
  const failed = { ...main, failure: 'The model request failed' };
  const red = summarize({ conversations: [failed], tasks: [], questions: [] });
  expect(red.summary.primaryColor).toBe('red');
  expect(red.statuses).toEqual({ main: 'failed' });
  const working: LiveAgents = { conversations: [failed], tasks: [{ conversationId: 'main', background: false }], questions: [] };
  expect(summarize(working).summary.primaryColor).toBe('green');
  // Its failed reply is still the newest one, but it is stuck no more; with a question open it still is.
  expect(standingFailure('main', [failed], agentActivity(working))).toBeNull();
  expect(standingFailure('main', [failed], agentActivity({ ...working, tasks: [] }))).toBe('The model request failed');
  expect(standingFailure('main', [failed], agentActivity({ ...working, questions: [{ conversationId: 'main', kind: 'ask', answer: null }] }))).toBe('The model request failed');
  expect(summarize({ conversations: [main, { ...child, failure: 'The model request failed' }], tasks: [], questions: [] }).summary).toMatchObject({ primaryColor: 'blue', agents: { blue: 1, red: 0 } });
});

test('sync conflicts need a person; machines and sync problems are counted', () => {
  const machine = { machineId: 'desk', attachmentId: 'a', generation: 1, online: true, ready: false, setup: [], sync: { lastSyncAt: null, unsent: null, unapplied: false, problem: 'push rejected', conflicts: ['src/a.ts'] } };
  const machines = RuntimeWorkspaceStatusSchema.shape.machines.parse([machine, { ...machine, attachmentId: 'b', machineId: 'laptop', online: false, sync: { ...machine.sync, problem: null } }]);
  const result = summarize({ conversations: [main], tasks: [], questions: [] }, { cloud: { version: 'abc', conflicts: ['src/a.ts'] }, machines });
  expect(result.summary).toEqual({ primaryColor: 'orange', agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 2, online: 1, ready: 0 }, sync: { conflicts: 1, problems: 1 } });
});

test('a workspace with two open questions and an approval reports all three, with who asks and what it waits on', () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const questions = [
    { id: 'bucket', conversationId: 'main', kind: 'ask' as const, prompt: 'Which bucket should exports go to?', choices: ['archive', 'hot'], answer: null, askedAt: '2026-11-23T10:00:00.000Z', request: 'automation:run-1' },
    { id: 'region', conversationId: 'child', kind: 'ask' as const, prompt: 'Which region?', choices: [], answer: null, askedAt: '2026-11-23T10:01:00.000Z', request: 'a-person' },
    { id: 'setup', conversationId: 'main', kind: 'lifecycle-approval' as const, prompt: 'Run materialize', choices: [], answer: null, askedAt: '2026-11-23T10:02:00.000Z',
      lifecycle: { phase: 'workspace/materialize' as const, callId: 'call-1', scripts: [{ hash, kind: 'script' as const, label: 'Materialize', phase: 'workspace/materialize' as const, fileName: 'scripts/materialize.sh', content: 'npm ci', previous: null }] } },
    { id: 'done', conversationId: 'main', kind: 'ask' as const, prompt: 'Answered already', choices: [], answer: 'yes', askedAt: '2026-11-23T09:00:00.000Z' },
  ];
  const automationOf = (requestId: string) => requestId === 'automation:run-1' ? { name: 'Nightly exports', setUpBy: 'maya' } : null;
  const waiting = workspaceWaiting({ rootId: 'main', agents: new Map([['child', 'researcher']]), questions, automationOf, failure: null, machines: [], attachments: [], conflicts: [] });
  expect(waiting).toEqual({ more: 0, items: [
    { kind: 'ask', key: 'bucket', since: '2026-11-23T10:00:00.000Z', title: 'Which bucket should exports go to?', characters: 34, conversation: { id: 'main', agent: null }, choices: ['archive', 'hot'], automation: { name: 'Nightly exports', setUpBy: 'maya' } },
    { kind: 'ask', key: 'region', since: '2026-11-23T10:01:00.000Z', title: 'Which region?', characters: 13, conversation: { id: 'child', agent: 'researcher' }, choices: [] },
    { kind: 'lifecycle-approval', key: 'setup', since: '2026-11-23T10:02:00.000Z', title: 'Run materialize', characters: 15, conversation: { id: 'main', agent: null }, phase: 'workspace/materialize', more: 0,
      scripts: [{ hash, label: 'Materialize', fileName: 'scripts/materialize.sh', phase: 'workspace/materialize' }] },
  ] });
});

test('a script waiting for approval turns the workspace orange and is one open item naming its version, until it is decided', () => {
  const question = { id: 'script:script-7@2', conversationId: 'main', kind: 'script-approval' as const, prompt: 'read-run-log v2 is waiting for approval to run by name.', choices: [], answer: null, askedAt: '2026-12-01T10:00:00.000Z',
    script: { scriptId: 'script-7', n: 2, name: 'read-run-log' } };
  const waiting = summarize({ conversations: [main], tasks: [], questions: [question] });
  expect(waiting.summary.primaryColor).toBe('orange');
  expect(waiting.statuses).toEqual({ main: 'waiting' });
  expect(workspaceWaiting({ rootId: 'main', agents: new Map(), questions: [question], failure: null, machines: [], attachments: [], conflicts: [] })).toEqual({ more: 0, items: [
    { kind: 'script', key: 'script:script-7@2', since: '2026-12-01T10:00:00.000Z', title: 'read-run-log v2 is waiting for approval to run by name.', characters: 55, conversation: { id: 'main', agent: null }, scriptId: 'script-7', n: 2, name: 'read-run-log' },
  ] });
  const decided = { ...question, answer: 'approved' };
  expect(summarize({ conversations: [main], tasks: [], questions: [decided] }).summary.primaryColor).toBe('blue');
  expect(workspaceWaiting({ rootId: 'main', agents: new Map(), questions: [decided], failure: null, machines: [], attachments: [], conflicts: [] }).items).toEqual([]);
});

test('a failed setup step reports its last log line, and past twenty items the rest are counted', () => {
  const machine = { machineId: 'desk', attachmentId: 'a', generation: 1, online: true, ready: false, sync: { lastSyncAt: null, unsent: null, unapplied: false, problem: null, conflicts: [] },
    setup: [{ phase: 'workspace/materialize' as const, state: 'failed' as const, runId: 'run-7', error: 'fetching certificate\nerror: certificate expired\n' }] };
  const questions = Array.from({ length: 21 }, (_, index) => ({ id: `q${index}`, conversationId: 'main', kind: 'ask' as const, prompt: `Question ${index}`, choices: [], answer: null, askedAt: `2026-11-23T10:${String(index).padStart(2, '0')}:00.000Z` }));
  const waiting = workspaceWaiting({ rootId: 'main', agents: new Map(), questions, failure: 'Provider refused', machines: RuntimeWorkspaceStatusSchema.shape.machines.parse([machine]), attachments: [{ attachmentId: 'a', updatedAt: '2026-11-23T09:00:00.000Z' }], conflicts: [] });
  expect(waiting.items).toHaveLength(20);
  expect(waiting.more).toBe(3);
  expect(waiting.items[0]).toMatchObject({ kind: 'setup-failed', machineId: 'desk', runId: 'run-7', lastLine: 'error: certificate expired', since: '2026-11-23T09:00:00.000Z' });
});

test('a setup that waits for a script is an open item of its machine, asked by no agent; one that failed before the agent last wrote waits for nobody, unless it lacks a secret', () => {
  const hash = `sha256:${'b'.repeat(64)}`;
  const machine = (setup: { phase: 'checks' | 'workspace/materialize'; state: 'failed' | 'waiting-for-approval'; runId: string; error: string }[]) => RuntimeWorkspaceStatusSchema.shape.machines.parse([{ machineId: 'desk', attachmentId: 'a', generation: 1, online: true, ready: false, sync: { lastSyncAt: null, unsent: null, unapplied: false, problem: null, conflicts: [] }, setup }]);
  const read = (setup: Parameters<typeof machine>[0], repliedAt: string | null) => workspaceWaiting({
    rootId: 'main', agents: new Map(), questions: [], failure: null, machines: machine(setup), attachments: [{ attachmentId: 'a', updatedAt: '2026-11-25T09:00:00.000Z' }], conflicts: [], repliedAt, setupEnded: () => '2026-11-23T09:00:00.000Z',
    setupApproval: runId => runId === 'run-1' ? { since: '2026-11-23T08:00:00.000Z', scripts: [{ hash, label: 'Printer', fileName: '10-printer.sh', phase: 'workspace/materialize' }] } : null,
  });
  const waiting = read([{ phase: 'workspace/materialize', state: 'waiting-for-approval', runId: 'run-1', error: 'Awaiting human approval' }, { phase: 'checks', state: 'waiting-for-approval', runId: 'run-2', error: 'not approved for this machine' }], null);
  expect(waiting.items).toEqual([{ kind: 'lifecycle-approval', key: 'setup:desk:workspace/materialize', since: '2026-11-23T08:00:00.000Z', title: 'workspace/materialize waits for 10-printer.sh', characters: 'workspace/materialize waits for 10-printer.sh'.length, conversation: { id: 'main', agent: null }, phase: 'workspace/materialize', scripts: [{ hash, label: 'Printer', fileName: '10-printer.sh', phase: 'workspace/materialize' }], more: 0, machineId: 'desk' }]);
  expect(askedItem(waiting)).toBeNull();
  const failed = [{ phase: 'checks' as const, state: 'failed' as const, runId: 'run-3', error: 'docker is missing' }];
  expect(read(failed, '2026-11-22T09:00:00.000Z').items).toMatchObject([{ kind: 'setup-failed', since: '2026-11-23T09:00:00.000Z' }]);
  expect(read(failed, '2026-11-24T09:00:00.000Z').items).toEqual([]);
  expect(read([{ ...failed[0]!, error: 'Required environment secret RECEIPT_KEY is missing' }], '2026-11-24T09:00:00.000Z').items).toHaveLength(1);
});

test('a setup that waits for a script stops asking once the agent went on in a workspace that was set up before', () => {
  const script = { hash: `sha256:${'c'.repeat(64)}`, label: 'Printer', fileName: '10-printer.sh', phase: 'workspace/materialize' };
  const asks = (repliedAt: string | null, before: boolean) => workspaceWaiting({
    rootId: 'main', agents: new Map(), questions: [], failure: null, attachments: [], conflicts: [], repliedAt, setUpBefore: phase => before && phase === 'workspace/materialize',
    machines: RuntimeWorkspaceStatusSchema.shape.machines.parse([{ machineId: 'laptop', attachmentId: 'b', generation: 1, online: true, ready: false, sync: { lastSyncAt: null, unsent: null, unapplied: false, problem: null, conflicts: [] }, setup: [{ phase: 'workspace/materialize', state: 'waiting-for-approval', runId: 'run-1', error: null }] }]),
    setupApproval: () => ({ since: '2026-12-28T18:14:00.000Z', scripts: [script] }),
  }).items.length;
  expect(asks('2026-12-28T19:00:00.000Z', true)).toBe(0);
  // Until the agent goes on, and wherever nothing was ever set up, somebody has to approve it.
  expect([asks('2026-12-28T18:00:00.000Z', true), asks(null, true), asks('2026-12-28T19:00:00.000Z', false)]).toEqual([1, 1, 1]);
});

test('the plan step is the active step of the plan in effect; none without an approved plan', () => {
  const step = (id: string, status: 'pending' | 'active' | 'completed') => ({ id, title: `Step ${id}`, detail: '', where: [], requirementIds: [], status });
  expect(workspacePlanStep({ status: 'approved', steps: [step('a', 'completed'), step('b', 'active'), step('c', 'pending')] })).toEqual({ index: 2, count: 3, title: 'Step b' });
  // A revision waiting for approval leaves the approved plan in effect.
  expect(workspacePlanStep({ status: 'proposed', steps: [step('x', 'pending')], approved: { steps: [step('a', 'completed'), step('b', 'pending')] } })).toEqual({ index: 2, count: 2, title: 'Step b' });
  expect(workspacePlanStep({ status: 'proposed', steps: [step('x', 'pending')], approved: null })).toBeNull();
  expect(workspacePlanStep(undefined)).toBeNull();
});

test('a to-do list says how much is done, what runs and what comes next', () => {
  const item = (text: string, status: 'pending' | 'active' | 'completed') => ({ id: text, text, status });
  expect(workspaceTodo([])).toBeNull();
  expect(workspaceTodo([item('Bake', 'completed'), item('Slice  the\nrye', 'active'), item('Pack', 'active'), item('Label', 'pending')])).toEqual({ done: 1, total: 4, running: 'Slice the rye', more: 1, next: 'Label' });
  expect(workspaceTodo([item('Bake', 'completed')])).toEqual({ done: 1, total: 1, running: null, more: 0, next: null });
});
