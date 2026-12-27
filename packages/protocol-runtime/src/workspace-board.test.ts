import { expect, test } from 'bun:test';
import { askedItem, emptyWorkspaceStatus, questionHead, type WaitingItem, type WorkspaceStatusSummary } from '@gitspace/protocol-workspace';
import { workspaceBoard, workspaceBoardChanges, workspaceBoardLine, workspaceState, type BoardPullRequest, type WorkspaceBoardRow } from './workspace-board.js';

const colored = (primaryColor: WorkspaceStatusSummary['primaryColor'], conflicts = 0): WorkspaceStatusSummary => ({ ...emptyWorkspaceStatus, primaryColor, sync: { conflicts, problems: 0 } });
const at = new Date('2026-11-08T18:46:05Z');
const row = (workspaceId: string, name: string, changes: Partial<WorkspaceBoardRow>): WorkspaceBoardRow => ({
  workspaceId, name, phase: 'code', lifecycle: 'active', status: colored('blue'), waitingOn: null, pullRequests: [], since: '2026-11-08T17:02:00Z', lastReply: null, lastReplySource: null, journal: [], ...changes,
});
const rows = [
  row('billing', 'Billing export', { status: colored('orange'), waitingOn: { kind: 'ask', prompt: 'Which bucket should\nexports go to?', characters: 34 }, pullRequests: [{ number: 42, state: null, checks: null }], since: '2026-11-08T18:31:00Z' }),
  row('search', 'Search index', { phase: 'plan', status: colored('green'), since: '2026-11-07T23:10:00Z' }),
  row('docs', 'Docs refresh', { phase: 'review' }),
  row('sync', 'Sync repair', { status: colored('orange', 2), since: null }),
  row('import', 'Importer', { lifecycle: 'provisioning', status: null, since: null }),
  row('old', 'Old spike', { lifecycle: 'archived' }),
];

test('a finished agent is a person\'s turn, and orange is a question, an approval or a conflict by what the workspace waits on, a subagent\'s question too', () => {
  const item = (kind: 'ask' | 'plan', agent: string | null): WaitingItem => ({ kind, key: `${kind}-${agent}`, since: null, title: 'Rye or wheat?', characters: 13, conversation: { id: '1', agent }, choices: [] });
  const orange = (items: WaitingItem[], conflicts = 0) => {
    const asked = askedItem({ items, more: 0 });
    return workspaceState(colored('orange', conflicts), asked && questionHead(asked).kind);
  };
  expect(workspaceState(colored('blue'), null)).toBe('person_turn');
  expect([orange([item('ask', null)]), orange([item('plan', null)]), orange([], 2), orange([item('plan', 'Mina')]), orange([item('plan', 'Mina'), item('ask', null)])]).toEqual(['question', 'approval', 'conflict', 'approval', 'question']);
  expect([workspaceState(colored('green'), null), workspaceState(colored('red'), 'ask'), workspaceState(colored('dim'), null), workspaceState(null, null)]).toEqual(['working', 'failed', 'not_started', 'not_started']);
});

test('a board line shows each workspace\'s phase, what it is doing and on what it waits, its pull request and since when', () => {
  expect(workspaceBoard(rows, at)).toBe([
    'Workspace board, 2026-11-08 18:46:05 UTC (5 workspaces):',
    '- Billing export (billing) · code · waiting for an answer: "Which bucket should exports go to?" · PR #42 · since 18:31',
    '- Search index (search) · plan · working · since 11-07 23:10',
    '- Docs refresh (docs) · review · a person\'s turn (the agent finished) · since 17:02',
    '- Sync repair (sync) · code · sync conflicts to resolve',
    '- Importer (import) · code · provisioning · nothing has run yet',
  ].join('\n'));
  const approval = workspaceBoard([row('plan', 'Planner', { status: colored('orange'), waitingOn: { kind: 'approval', prompt: 'x'.repeat(200), characters: 640 } }), row('broken', 'Broken', { status: colored('red') })], at);
  // A cut question says how long it is and where the whole is.
  expect(approval).toContain(`Planner (plan) · code · waiting for an approval: "${'x'.repeat(120)}…" (120 of 640 characters; whole: space_workspace questions { workspaceId: "plan" })`);
  expect(approval).toContain('Broken (broken) · code · failed');
  const left = row('import', 'Importer', { status: { ...colored('green'), runs: { kind: 'command', name: 'bun run import', since: null, more: 0 } } });
  expect(workspaceBoard([left], at)).toContain('Importer (import) · code · working (Runs: bun run import) · since 17:02');
  expect(workspaceBoard([rows[5]!], at)).toBe('Workspace board, 2026-11-08 18:46:05 UTC: no workspaces.');
});

test('a workspace\'s pull requests show their state and checks, open and draft ones before merged and closed ones', () => {
  const pulls = row('billing', 'Billing export', { pullRequests: [
    { number: 12, state: 'merged', checks: 'passing' },
    { number: 15, state: 'open', checks: 'failing' },
    { number: 9, state: 'closed', checks: 'none' },
    { number: 18, state: 'draft', checks: 'pending' },
    { number: 21, state: 'open', checks: 'none' },
  ] });
  expect(workspaceBoardLine(pulls, at)).toBe('Billing export (billing) · code · a person\'s turn (the agent finished) · PR #15 (open, checks fail) · PR #18 (draft, checks running) · PR #21 (open) · PR #12 (merged) · PR #9 (closed) · since 17:02');
  // A pull request merging is a change of its workspace's line.
  const merged: WorkspaceBoardRow = { ...pulls, pullRequests: pulls.pullRequests.map((pull): BoardPullRequest => pull.number === 15 ? { ...pull, state: 'merged' } : pull) };
  expect(workspaceBoardChanges([pulls], [merged], at, at)).toContain('PR #18 (draft, checks running) · PR #21 (open) · PR #12 (merged) · PR #15 (merged)');
});

test('a board line carries the workspace\'s latest message on one line, cut with how much it is and where the whole is, and its newest journal entries', () => {
  const whole = `Exports now land in\n\nthe archive bucket. ${'y'.repeat(4_000)}`;
  const reported = row('billing', 'Billing export', {
    lastReply: whole.slice(0, 280), lastReplySource: { conversationId: '1', ordinal: 13_498_368, characters: whole.length },
    journal: [{ kind: 'decision', title: 'Exports go to the archive bucket', at: '2026-11-08T18:40:00Z' }, { kind: 'finding', title: 'Old bucket is read-only', at: '2026-11-07T09:15:00Z' }],
  });
  const reply = `Exports now land in the archive bucket. ${'y'.repeat(250)}`.slice(0, 200);
  expect(workspaceBoardLine(reported, at)).toBe([
    'Billing export (billing) · code · a person\'s turn (the agent finished) · since 17:02',
    `  last message: "${reply}…" (200 of 4,041 characters; whole: tools.history_read({ workspaceId: "billing", conversationId: "1", offset: 13498368, limit: 1, textOnly: true }))`,
    '  journal: decision "Exports go to the archive bucket" (18:40) · finding "Old bucket is read-only" (11-07 09:15)',
  ].join('\n'));
  // A row from before sources: the cut points at the workspace's latest reply.
  expect(workspaceBoardLine({ ...reported, lastReplySource: null, journal: [] }, at)).toContain('(the first 200 characters; whole: tools.history_read({ workspaceId: "billing", fromEnd: true, role: "assistant", textOnly: true, limit: 1 }))');
  // Whole text is shown as it is, with nothing added.
  expect(workspaceBoardChanges([rows[0]!], [{ ...rows[0]!, lastReply: 'Done.', lastReplySource: { conversationId: '1', ordinal: 2048, characters: 5 } }], at, at)?.endsWith('  last message: "Done."')).toBe(true);
});

test('the changes between two reads name only the workspaces whose line changed, new ones and those that left', () => {
  const later = new Date('2026-11-08T19:05:00Z');
  const current = [
    row('billing', 'Billing export', { status: colored('green'), pullRequests: [{ number: 42, state: null, checks: null }], since: '2026-11-08T18:50:00Z' }),
    rows[1]!,
    row('docs', 'Docs refresh', { phase: 'review', lifecycle: 'archived' }),
    rows[3]!,
    rows[4]!,
    row('onboarding', 'Onboarding', { phase: 'plan', since: '2026-11-08T19:01:00Z' }),
  ];
  expect(workspaceBoardChanges(rows, current, at, later)).toBe([
    'Workspace board changes since 18:46 (now 2026-11-08 19:05:00 UTC); each line replaces that workspace\'s line:',
    '- Billing export (billing) · code · working · PR #42 · since 18:50',
    '- New: Onboarding (onboarding) · plan · a person\'s turn (the agent finished) · since 19:01',
    '- Removed: Docs refresh (docs), archived',
  ].join('\n'));
  expect(workspaceBoardChanges(rows, rows.filter(item => item.workspaceId !== 'sync'), at, later)).toContain('- Removed: Sync repair (sync), deleted');
  expect(workspaceBoardChanges(rows, rows, at, later)).toBeNull();
});

test('a stack head\'s board line says what the member is stacked on and its stack state, under the board\'s own title', () => {
  const members = [
    row('ledger', 'Ledger', { stack: { on: 'Billing export', position: { behind: 3, baseRewritten: false, parentMerged: false } } }),
    row('invoices', 'Invoices', { stack: { on: 'Ledger', position: { behind: 0, baseRewritten: true, parentMerged: true } } }),
    row('receipts', 'Receipts', { stack: { on: 'Ledger', position: null } }),
  ];
  expect(workspaceBoard(members, at, 'Stack board')).toBe([
    'Stack board, 2026-11-08 18:46:05 UTC (3 workspaces):',
    '- Ledger (ledger) · on Billing export · 3 behind · code · a person\'s turn (the agent finished) · since 17:02',
    '- Invoices (invoices) · on Ledger · base rewritten · parent merged · code · a person\'s turn (the agent finished) · since 17:02',
    '- Receipts (receipts) · on Ledger · code · a person\'s turn (the agent finished) · since 17:02',
  ].join('\n'));
  expect(workspaceBoardChanges(members, [members[0]!, members[1]!, row('receipts', 'Receipts', { stack: { on: 'Ledger', position: { behind: 1, baseRewritten: false, parentMerged: false } } })], at, at, 'Stack board')).toBe([
    'Stack board changes since 18:46 (now 2026-11-08 18:46:05 UTC); each line replaces that workspace\'s line:',
    '- Receipts (receipts) · on Ledger · 1 behind · code · a person\'s turn (the agent finished) · since 17:02',
  ].join('\n'));
});
