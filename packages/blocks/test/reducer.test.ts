import { describe, expect, it } from 'bun:test';
import { coalesceTransportEvents, formatConversationEvents, reduceTranscriptToTurns } from '../src/index.js';

const STORED = `gs-image:v1:ws-1:6:1x1:${'a'.repeat(64)}`;

describe('reduceTranscriptToTurns', () => {
  it('groups one main-agent turn with a canonical completed execution', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'Review this' }] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'I should delegate.' },
        { type: 'toolCall', id: 'task-1', name: 'task', arguments: { tasks: [{ task: 'review' }] } },
      ] } } },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', payload: { message: {
        role: 'toolResult', toolCallId: 'task-1', toolName: 'task', content: [{ type: 'text', text: '1 task completed' }], details: {
          results: [{ id: 'reviewer', agent: 'reviewer', description: 'Review', exitCode: 0, output: 'No defects.' }],
        },
      } } },
      { sessionId: 's1', ordinal: 5, kind: 'message_end', payload: {
        message: { role: 'assistant', content: [{ type: 'text', text: 'Looks good.' }] },
      } },
      { sessionId: 's1', ordinal: 6, kind: 'turn_end', payload: {} },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ status: 'done', user: { text: 'Review this' } });
    expect(turns[0]?.items.map((item) => item.type)).toEqual(['thinking', 'execution', 'message']);
    expect(turns[0]?.items[1]).toMatchObject({ kind: 'agent', status: 'done', summary: 'No defects.', historyCount: 1 });
    expect(turns[0]?.sideAgents).toEqual([]);
  });

  it('projects supported user images into persisted message attachments', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'message_end', payload: { message: { role: 'user', content: [
        { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
        { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' },
        { type: 'image', mimeType: 'image/jpeg', data: STORED },
      ] } } },
    ]);

    // A stored image is named with its type until the workspace serving the row resolves it to a URL.
    expect(turns[0]?.user).toEqual(expect.objectContaining({
      text: '',
      images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }, { mimeType: 'image/jpeg', url: `${STORED};image/jpeg` }],
    }));
  });

  it('projects supported tool-result images into expanded tool details', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', payload: { message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'screenshot.png' } },
      ] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: {
        role: 'toolResult',
        toolCallId: 'read-1',
        toolName: 'read',
        content: [
          { type: 'text', text: 'Opened screenshot.png' },
          { type: 'image', mimeType: 'image/webp', data: 'aW1hZ2U=' },
          { type: 'image', mimeType: 'image/png', data: STORED },
        ],
      } } },
    ]);

    expect(turns[0]?.items[0]).toMatchObject({
      type: 'tool-call',
      result: [
        { type: 'code', text: 'Opened screenshot.png' },
        { type: 'image', url: 'data:image/webp;base64,aW1hZ2U=', alt: 'Tool output image 1' },
        { type: 'image', url: `${STORED};image/png`, alt: 'Tool output image 2' },
      ],
    });
  });

  it('times a call from when it started executing to its result, whether the start was streamed or only the result recorded how long it ran', () => {
    const [turn] = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {}, createdAt: '2026-11-08T10:00:00.000Z' },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', createdAt: '2026-11-08T10:00:01.000Z', payload: { message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'streamed', name: 'bash', arguments: { command: 'make' } },
        { type: 'toolCall', id: 'stored', name: 'read', arguments: { path: 'notes.md' } },
      ] } } },
      { sessionId: 's1', ordinal: 3, kind: 'tool_execution_start', createdAt: '2026-11-08T10:00:04.000Z', payload: { toolCallId: 'streamed', toolName: 'bash', args: { command: 'make' } } },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', createdAt: '2026-11-08T10:00:09.000Z', payload: { message: { role: 'toolResult', toolCallId: 'streamed', content: [{ type: 'text', text: 'built' }] } } },
      { sessionId: 's1', ordinal: 5, kind: 'message_end', createdAt: '2026-11-08T10:00:12.000Z', payload: { message: { role: 'toolResult', toolCallId: 'stored', durationMs: 2500, content: [{ type: 'text', text: 'notes' }] } } },
    ]);
    expect(turn?.items.map((item) => item.type === 'tool-call' ? [item.toolCallId, item.startedAt, item.endedAt] : item.type)).toEqual([
      ['streamed', '2026-11-08T10:00:04.000Z', '2026-11-08T10:00:09.000Z'],
      ['stored', '2026-11-08T10:00:09.500Z', '2026-11-08T10:00:12.000Z'],
    ]);
  });

  it('splits a rehydrated transcript without turn markers at each user message', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'first' }] } } },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'one' }] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'second' }] } } },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } } },
      { sessionId: 's1', ordinal: 5, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 6, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'third' }] } } },
      { sessionId: 's1', ordinal: 7, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'three' }] } } },
      { sessionId: 's1', ordinal: 8, kind: 'turn_end', payload: {} },
    ]);
    expect(turns.map((turn) => [turn.user?.text, turn.status, ...turn.items.map((item) => item.type === 'message' ? item.text : item.type)])).toEqual([
      ['first', 'done', 'one'],
      ['second', 'done', 'two'],
      ['third', 'done', 'three'],
    ]);
  });

  it('coalesces message updates into the final stable message block', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'message_update', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'hel' }] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_update', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } } },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } } },
      { sessionId: 's1', ordinal: 5, kind: 'turn_end', payload: {} },
    ]);
    expect(turns[0]?.items).toEqual([expect.objectContaining({ type: 'message', text: 'hello' })]);
  });

  it('projects live assistant text and partial tool output before turn completion', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'message_update', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'Streaming **Markdown**' }] } } },
      { sessionId: 's1', ordinal: 3, kind: 'tool_execution_start', payload: { toolCallId: 'read-1', toolName: 'read', args: { path: 'README.md' } } },
      { sessionId: 's1', ordinal: 4, kind: 'tool_execution_update', payload: { toolCallId: 'read-1', partialResult: '# Partial result' } },
    ]);
    expect(turns[0]?.status).toBe('running');
    expect(turns[0]?.items[0]).toMatchObject({ type: 'message', text: 'Streaming **Markdown**', pending: true });
    expect(turns[0]?.items[1]).toMatchObject({
      type: 'tool-call',
      status: 'running',
      result: [expect.objectContaining({ text: '# Partial result' })],
    });
  });
  it('projects ask tool calls as interactive question blocks', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId: 'ask-1', toolName: 'ask', args: { questions: [
        { id: 'runtime', header: 'Runtime', question: 'Choose a runtime', options: [{ label: 'Bun', description: 'Fast' }], recommended: 0 },
        { id: 'checks', question: 'Which checks?', options: [{ label: 'Types' }, { label: 'Browser' }], multi: true },
      ] } } },
    ]);
    expect(turns[0]?.status).toBe('running');
    expect(turns[0]?.items[0]).toEqual(expect.objectContaining({
      type: 'ask',
      toolCallId: 'ask-1',
      status: 'pending',
      questions: [
        { id: 'runtime', header: 'Runtime', prompt: 'Choose a runtime', options: [{ id: 'Bun', title: 'Bun', description: 'Fast' }], recommended: 0 },
        { id: 'checks', prompt: 'Which checks?', options: [{ id: 'Types', title: 'Types' }, { id: 'Browser', title: 'Browser' }], multiple: true },
      ],
    }));
  });

  it("projects GitSpace's single-question ask with its choices", () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId: 'ask-1', toolName: 'ask', args: { prompt: 'Push now?', choices: ['Push', 'Wait'] } } },
    ]);
    expect(turns[0]?.items[0]).toEqual(expect.objectContaining({
      type: 'ask', status: 'pending',
      questions: [{ id: 'question-1', prompt: 'Push now?', options: [{ id: 'Push', title: 'Push' }, { id: 'Wait', title: 'Wait' }] }],
    }));
  });

  it('keeps who answered an ask when the project agent answered it in the person\'s place', () => {
    const started = [
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId: 'ask-1', toolName: 'ask', args: { prompt: 'Which bucket?', choices: ['assets', 'uploads'] } } },
    ];
    const results = [{ selectedOptions: ['uploads'], customInput: null }];
    const answeredBy = { by: 'project-agent', at: '2026-11-07T10:00:00.000Z' };
    // The project agent's answer carries who answered; a person's carries nothing more than before.
    const [byAgent, byPerson] = [{ results, answeredBy }, { results }].map(details => reduceTranscriptToTurns([...started,
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'toolResult', toolCallId: 'ask-1', details, content: [] } } },
    ])[0]?.items[0]);
    expect(byAgent).toEqual(expect.objectContaining({ status: 'answered', answeredBy, questions: [expect.objectContaining({ answer: 'uploads' })] }));
    expect(byPerson).toEqual(expect.objectContaining({ status: 'answered', questions: [expect.objectContaining({ answer: 'uploads' })] }));
    expect(byPerson).not.toHaveProperty('answeredBy');
  });

  it('keeps an ask whose call posted its question pending with the question, and the turn that posted it ends', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId: 'ask-1', toolName: 'ask', args: { prompt: 'Which bucket?', choices: ['assets', 'uploads'] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'toolResult', toolCallId: 'ask-1', details: { questionId: 'question:7' }, content: [{ type: 'text', text: 'Posted your question.' }] } } },
    ]);
    expect(turns[0]?.items[0]).toEqual(expect.objectContaining({ type: 'ask', status: 'pending', questionId: 'question:7' }));
    expect(turns[0]?.status).toBe('done');
  });

  it('projects a propose_plan call as a plan card: the plan decided by Approve or Reject, then an optional note', () => {
    const started = [
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId: 'plan-1', toolName: 'propose_plan', args: { prompt: '## Streaks\n\nOne mark a day.', choices: [] } } },
    ];
    const [pending] = reduceTranscriptToTurns(started)[0]?.items ?? [];
    expect(pending).toEqual(expect.objectContaining({ type: 'ask', kind: 'plan', status: 'pending', questions: [
      expect.objectContaining({ id: 'decision', prompt: '## Streaks\n\nOne mark a day.', written: false, options: [expect.objectContaining({ id: 'Approve' }), expect.objectContaining({ id: 'Reject' })] }),
      expect.objectContaining({ id: 'note', prompt: 'Anything to add?', optional: true }),
    ] }));
    const [answered] = reduceTranscriptToTurns([...started,
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'toolResult', toolCallId: 'plan-1', details: { results: [
        { id: 'decision', selectedOptions: ['Approve'], customInput: null },
        { id: 'note', selectedOptions: [], customInput: 'Cap the backfill at the start date.' },
      ] }, content: [] } } },
    ])[0]?.items ?? [];
    expect(answered).toEqual(expect.objectContaining({ type: 'ask', kind: 'plan', status: 'answered', questions: [
      expect.objectContaining({ id: 'decision', answer: 'Approve' }),
      expect.objectContaining({ id: 'note', answer: 'Cap the backfill at the start date.' }),
    ] }));
  });

  it('retains submitted ask answers in the completed block', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId: 'ask-1', toolName: 'ask', args: { questions: [
        { id: 'runtime', question: 'Choose a runtime', options: [{ label: 'Bun' }] },
        { id: 'checks', question: 'Which checks?', options: [{ label: 'Types' }, { label: 'Browser' }], multi: true },
        { id: 'notes', question: 'Anything else?', options: [{ label: 'None' }] },
      ] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'toolResult', toolCallId: 'ask-1', details: { results: [
        { id: 'runtime', selectedOptions: ['Bun'] },
        { id: 'checks', selectedOptions: ['Types', 'Browser'] },
        { id: 'notes', selectedOptions: [], customInput: 'Keep it compact' },
      ] }, content: [] } } },
    ]);
    expect(turns[0]?.items[0]).toEqual(expect.objectContaining({
      type: 'ask',
      status: 'answered',
      questions: [
        expect.objectContaining({ id: 'runtime', answer: 'Bun' }),
        expect.objectContaining({ id: 'checks', answer: ['Types', 'Browser'] }),
        expect.objectContaining({ id: 'notes', answer: 'Keep it compact' }),
      ],
    }));
  });

  it('retains the flat answer payload used by single-question asks', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId: 'ask-1', toolName: 'ask', args: { questions: [
        { id: 'choice', question: 'Choose A or B.', options: [{ label: 'A' }, { label: 'B' }] },
      ] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: {
        role: 'toolResult',
        toolCallId: 'ask-1',
        details: { question: 'Choose A or B.', options: ['A', 'B'], multi: false, selectedOptions: ['A'] },
        content: [{ type: 'text', text: 'User selected: A' }],
      } } },
    ]);
    expect(turns[0]?.items[0]).toEqual(expect.objectContaining({
      type: 'ask',
      status: 'answered',
      questions: [expect.objectContaining({ id: 'choice', answer: 'A' })],
    }));
  });


  it('updates asynchronous task progress from a completed Hub result across turns', () => {
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'toolCall', id: 'task-1', name: 'task', arguments: { tasks: [{ task: 'inspect' }] } }] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'toolResult', toolCallId: 'task-1', details: { progress: [{ id: 'Scout', agent: 'scout', modelRole: 'smol', status: 'pending', assignment: 'Inspect README' }] }, content: [] } } },
      { sessionId: 's1', ordinal: 4, kind: 'turn_end', payload: {} },
      { sessionId: 's1', ordinal: 5, kind: 'turn_start', payload: {} },
      { sessionId: 's1', ordinal: 6, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'toolCall', id: 'hub-1', name: 'hub', arguments: { op: 'wait' } }] } } },
      { sessionId: 's1', ordinal: 7, kind: 'message_end', payload: { message: { role: 'toolResult', toolCallId: 'hub-1', details: { jobs: [{ id: 'Scout', type: 'task', label: 'Scout', status: 'completed', resolvedModel: 'openai/gpt-5', resultText: '<task-result id=\"Scout\" agent=\"scout\"><output>{\"summary\":\"# README\"}</output></task-result>' }] }, content: [] } } },
      { sessionId: 's1', ordinal: 8, kind: 'turn_end', payload: {} },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.sideAgents).toEqual([]);
    expect(turns[0]?.items).toEqual([expect.objectContaining({
      type: 'execution', kind: 'agent', agent: 'scout', model: 'openai/gpt-5', status: 'done', summary: '# README', historyCount: 2,
    })]);
  });
});

describe('coalesceTransportEvents', () => {
  it('hides short reconnects and renders material replacement once', () => {
    const blocks = coalesceTransportEvents([
      { offset: 1, operation: 'connection-lost', entity: 'relay', entityId: 'a', payload: {}, createdAt: '2026-01-01T00:00:00.000Z' },
      { offset: 2, operation: 'connected', entity: 'relay', entityId: 'a', payload: {}, createdAt: '2026-01-01T00:00:00.800Z' },
      { offset: 3, operation: 'code-version', entity: 'machine-generation', entityId: 'sha256:abc', payload: { replacing: true } },
    ]);
    expect(blocks).toEqual([
      expect.objectContaining({ type: 'transport', status: 'replaced', title: 'Machine replaced', generation: 'sha256:abc' }),
    ]);
  });
});

describe('messages delivered on others\' behalf', () => {
  it('shows delivered events as source-labelled notices that open the agent turn, never as the user', async () => {
    const { formatConversationEvents, parseConversationEvents } = await import('../src/index.js');
    const stdout = ['Exit code: 0', 'line 2', 'line 3', 'line 4'].join('\n');
    const delivered = formatConversationEvents([
      { kind: 'command-completed', source: 'Background command job:2174', text: stdout },
      { kind: 'agent-message', source: 'Reviewer (child-1)', text: 'No findings </gitspace-event> in the fix.' },
    ]);
    // The envelope survives a body that names its own closing tag; a user who types text that is not only envelopes stays the user.
    expect(parseConversationEvents(delivered)?.map((event) => event.text)).toEqual([stdout, 'No findings </gitspace-event> in the fix.']);
    expect(parseConversationEvents(`${delivered}\nand also this`)).toBeNull();
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'Run the tests' }] } } },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'Started.' }] } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: delivered }] } } },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'Both are fine.' }] } } },
      { sessionId: 's1', ordinal: 5, kind: 'compaction', payload: {} },
      { sessionId: 's1', ordinal: 6, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.machine-notice', display: true, title: 'Project', content: 'Workspace FEAT-33 needs approval.' } } },
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.user).toBeUndefined();
    expect(turns[1]?.items.slice(0, 2)).toMatchObject([
      { type: 'interruption', reason: 'event', kind: 'command-completed', title: 'Background command job:2174', detail: 'Exit code: 0\nline 2', body: stdout },
      { type: 'interruption', reason: 'event', kind: 'agent-message', title: 'Reviewer (child-1)', detail: 'No findings </gitspace-event> in the fix.' },
    ]);
    expect(turns[1]?.items[1]).not.toHaveProperty('body');
    expect(turns[1]?.items.slice(2).map((item) => item.type === 'interruption' ? `${item.reason}:${item.title}` : item.type)).toEqual(['message', 'compacted:Compacted here', 'machine:Project']);
  });

  it('shows the project agent\'s workspace board as a quiet notice with the board folded, never as the user', () => {
    const board = 'Workspace board, 2026-11-08 21:57:04 UTC (2 workspaces):\n- Billing export (billing) · code · working · since 21:50\n- Search index (search) · plan · idle';
    const failed = 'The workspace board could not be read at 2026-11-08T21:57:04.903Z: Network connection lost.\nTell the person you could not read the current state of this project\'s workspaces; do not answer from memory.';
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'What is waiting on me?' }] } } },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.workspace-board', display: true, title: 'Workspace board', content: board } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.workspace-board', display: true, title: 'Workspace board', content: failed } } },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', payload: { message: { role: 'assistant', content: [{ type: 'text', text: 'Billing export is working.' }] } } },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.user).toMatchObject({ text: 'What is waiting on me?' });
    expect(turns[0]?.items.slice(0, 2)).toEqual([
      expect.objectContaining({ type: 'interruption', reason: 'machine', title: 'Workspace board', detail: 'Workspace board, 2026-11-08 21:57:04 UTC (2 workspaces)', body: board }),
      expect.objectContaining({ type: 'interruption', reason: 'machine', title: 'Workspace board', detail: 'The workspace board could not be read at 2026-11-08T21:57:04.903Z: Network connection lost.', body: failed }),
    ]);
  });

  it('folds a long notice to the agent under what it is about, or under its first line, and shows a short one whole', () => {
    const long = `Ending a turn: people may not be reading along.\n${'- A person must decide something: end with a question card.\n'.repeat(8)}`;
    const notice = (ordinal: number, message: object) => ({ sessionId: 's1', ordinal, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.machine-notice', display: true, ...message } } });
    const [turn] = reduceTranscriptToTurns([notice(1, { title: 'Told the agent', detail: 'how to end a turn', content: long }), notice(2, { title: 'Machine', content: long }), notice(3, { title: 'Machine', content: 'Desktop is online.' })]);
    expect(turn?.items.map((item) => item.type === 'interruption' ? [item.title, item.detail, item.body] : null)).toEqual([
      ['Told the agent', 'how to end a turn', long], ['Machine', 'Ending a turn: people may not be reading along.', long], ['Machine', 'Desktop is online.', undefined],
    ]);
  });

  it('shows a turn\'s Chatter digest as one card: what it holds, the digest folded underneath, never as the user', () => {
    const digest = 'Chatter since your last turn (times UTC):\nAlways heard\nschema change:\n  10:02 Accounts (code, discovery): The users table gains a tenant column. [its stack\'s head]\n2 other posts in 2 topics — chatter_read';
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'Carry on.' }] } } },
      { sessionId: 's1', ordinal: 2, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.chatter-digest', display: true, content: digest, details: { floor: 1, picked: 2, others: 2, tokens: 60, fullTokens: 180 } } } },
      { sessionId: 's1', ordinal: 3, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.chatter-digest', display: true, content: digest, details: { floor: 1, picked: 0, newest: 3, others: 0, tokens: 60, fullTokens: 60 } } } },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.chatter-digest', display: true, content: digest, details: { floor: 1, picked: 0, newest: 0, others: 0, tokens: 30, fullTokens: 30, during: true } } } },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.user).toMatchObject({ text: 'Carry on.' });
    expect(turns[0]?.items).toEqual([
      expect.objectContaining({ type: 'interruption', reason: 'machine', title: 'Chatter since its last turn', detail: '1 always heard · 2 picked by the model · 2 other posts — chatter_read · ~60 tokens instead of ~180', body: digest }),
      // With no model answer, the newest topics are not called model picks.
      expect.objectContaining({ type: 'interruption', title: 'Chatter since its last turn', detail: '1 always heard · 3 from the newest topics' }),
      // A long run's digest at a tool boundary says so.
      expect.objectContaining({ type: 'interruption', title: 'Chatter during this run', detail: '1 always heard' }),
    ]);
  });
});

describe('todo lists and proposed plans', () => {
  const start = (toolCallId: string, toolName: string, args: Record<string, unknown>) => ({ sessionId: 's1', ordinal: 2, kind: 'tool_execution_start', payload: { toolCallId, toolName, args } });
  const end = (toolCallId: string, details: unknown, isError = false, text = '') => ({ sessionId: 's1', ordinal: 3, kind: 'tool_execution_end', payload: { toolCallId, isError, details, result: { content: [{ type: 'text', text }] } } });
  const items = (events: Parameters<typeof reduceTranscriptToTurns>[0]) => reduceTranscriptToTurns([{ sessionId: 's1', ordinal: 1, kind: 'turn_start', payload: {} }, ...events])[0]?.items ?? [];

  it('shows a todo call as the list it set, from the plan when its items name plan steps, else the agent\'s own list', () => {
    const [own] = items([start('t1', 'todo', { items: [{ id: 'a', text: 'Write the parser', status: 'completed' }, { id: 'b', text: 'Wire the form', status: 'active' }] })]);
    expect(own).toEqual({ id: expect.any(String), type: 'todo', source: 'own', items: [{ text: 'Write the parser', state: 'done' }, { text: 'Wire the form', state: 'active' }] });
    const [linked] = items([start('t2', 'todo', { items: [{ id: 'a', text: 'Add the table', status: 'pending', planStep: 'schema' }] })]);
    expect(linked).toMatchObject({ type: 'todo', source: 'plan', items: [{ text: 'Add the table', state: 'pending', planStep: 'schema' }] });
  });

  it('fills a list loaded from the plan from the call\'s details, and keeps why a call failed', () => {
    const [loaded] = items([start('t1', 'todo', { from: 'plan' }), end('t1', { items: [{ id: 'schema', text: 'Add the table', status: 'active', planStep: 'schema' }] })]);
    expect(loaded).toMatchObject({ type: 'todo', source: 'plan', items: [{ text: 'Add the table', state: 'active', planStep: 'schema' }] });
    const [failed] = items([start('t2', 'todo', { from: 'plan' }), end('t2', undefined, true, 'There is no approved plan with steps to load')]);
    expect(failed).toMatchObject({ type: 'todo', source: 'plan', items: [], error: 'There is no approved plan with steps to load' });
  });

  it('puts the steps a propose_plan call proposes on its card', () => {
    const [card] = items([start('p1', 'propose_plan', { prompt: 'Two steps.', choices: [], steps: [
      { id: 'schema', title: 'Add the table', detail: 'One column per field.', where: ['db/schema.sql'], requirementIds: [] },
      { id: 'form', title: 'Wire the form', detail: '', where: [], requirementIds: [] },
    ] })]);
    expect(card).toMatchObject({ type: 'ask', kind: 'plan', steps: [{ id: 'schema', title: 'Add the table', detail: 'One column per field.', where: ['db/schema.sql'] }, { id: 'form', title: 'Wire the form' }] });
  });
});

describe('when items happened', () => {
  it('keeps the creating event\'s time on messages and cards, the first event\'s for a streamed reply, and none without one', () => {
    const at = (second: number) => `2026-11-04T18:48:${String(second).padStart(2, '0')}.000Z`;
    const reply = (text: string) => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } });
    const turns = reduceTranscriptToTurns([
      { sessionId: 's1', ordinal: 1, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: 'Run the tests' }] } }, createdAt: at(1) },
      { sessionId: 's1', ordinal: 2, kind: 'message_start', payload: { message: { role: 'assistant', content: [] } }, createdAt: at(2) },
      { sessionId: 's1', ordinal: 3, kind: 'message_update', payload: reply('Start'), createdAt: at(3) },
      { sessionId: 's1', ordinal: 4, kind: 'message_end', payload: reply('Started.'), createdAt: new Date(at(9)) },
      { sessionId: 's1', ordinal: 5, kind: 'message_end', payload: { message: { role: 'user', content: [{ type: 'text', text: formatConversationEvents([{ kind: 'agent-message', source: 'Reviewer', text: 'No findings.' }]) }] } }, createdAt: at(10) },
      { sessionId: 's1', ordinal: 6, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.machine-notice', display: true, title: 'Machine', content: 'Desktop is online.' } }, createdAt: at(11) },
      { sessionId: 's1', ordinal: 7, kind: 'message_end', payload: { message: { role: 'custom', customType: 'gitspace.workspace', display: true, content: '', details: { projectId: 'p', workspaceId: 'w', name: 'FEAT-1', requestId: 'r', outcome: 'finished', excerpt: null } } }, createdAt: at(12) },
      { sessionId: 's1', ordinal: 8, kind: 'compaction', payload: {} },
    ]);
    expect(turns[0]?.user).toMatchObject({ text: 'Run the tests', at: at(1) });
    expect(turns[0]?.items).toMatchObject([{ type: 'message', role: 'assistant', text: 'Started.', pending: false, at: at(2) }]);
    expect(turns[1]?.items.map((item) => item.type === 'interruption' || item.type === 'workspace-report' ? [item.type, item.at] : [item.type])).toEqual([
      ['interruption', at(10)], ['interruption', at(11)], ['workspace-report', at(12)], ['interruption', undefined],
    ]);
    expect(turns[1]?.items[3]).not.toHaveProperty('at');
  });
});
