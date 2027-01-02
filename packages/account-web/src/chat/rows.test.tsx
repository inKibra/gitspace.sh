// @vitest-environment happy-dom
import { APPROVAL_DECISION, APPROVE, planQuestions, type TranscriptItem } from '@gitspace/blocks';
import { automationMessage, type AutomationMessageEvent } from '@gitspace/protocol/automations-contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PresenceRow } from './PresenceRow.js';
import { duration, toolRuns } from './ToolGroup.js';
import { TranscriptItemView } from './TranscriptItemView.js';

function html(item: TranscriptItem): string {
  return renderToStaticMarkup(<TranscriptItemView item={item} active={false} />);
}

function text(item: TranscriptItem): string {
  return new DOMParser().parseFromString(html(item), 'text/html').body.textContent ?? '';
}

describe('the todo row', () => {
  it('says whether the list follows the plan or is the agent\'s own list', () => {
    const plan = text({ id: 't1', type: 'todo', source: 'plan', items: [{ text: 'Add the table', state: 'done', planStep: 'schema' }, { text: 'Wire the form', state: 'active', planStep: 'form' }] });
    expect(plan).toContain('from the plan');
    expect(plan).not.toContain('own list');
    expect(plan).toContain('1/2');
    expect(plan).toContain('Wire the form');
    const own = text({ id: 't2', type: 'todo', source: 'own', items: [{ text: 'Reproduce the crash', state: 'pending' }] });
    expect(own).toContain('own list');
    expect(own).not.toContain('from the plan');
  });

  it('shows why a todo call left the list unchanged', () => {
    expect(text({ id: 't3', type: 'todo', source: 'plan', items: [], error: 'There is no approved plan with steps to load' })).toContain('The list did not change: There is no approved plan with steps to load');
  });
});

describe('the plan approval card', () => {
  const steps = [{ id: 'schema', title: 'Add the table', detail: 'One column per field.', where: ['db/schema.sql'] }, { id: 'form', title: 'Wire the form' }];
  it('lists the proposed steps while it waits and once answered', () => {
    const pending = text({ id: 'p1', type: 'ask', kind: 'plan', toolCallId: 'p1', status: 'pending', steps, questions: planQuestions('Two steps to ship the form.') });
    expect(pending).toContain('Proposed steps · 2');
    expect(pending).toContain('Add the table');
    expect(pending).toContain('db/schema.sql');
    const answered = text({ id: 'p2', type: 'ask', kind: 'plan', toolCallId: 'p2', status: 'answered', steps, questions: planQuestions('Two steps to ship the form.').map((question) => question.id === APPROVAL_DECISION ? { ...question, answer: APPROVE } : question) });
    expect(answered).toContain('Proposed steps · 2');
    expect(answered).toContain('Wire the form');
  });
});

describe('turns that are not the person\'s or the agent\'s', () => {
  const comment = (author: string, path: string, line: number, text: string, id: number): AutomationMessageEvent => ({ kind: 'comment', event: 'pull_request_review_comment.created', author, path, line, state: null, text, url: `https://github.com/acme/widgets/pull/1434#discussion_r${id}` });
  const events: AutomationMessageEvent[] = [
    comment('dana', 'src/cart/total.ts', 12, 'Round after summing, not per line.', 1),
    comment('dana', 'src/cart/total.ts', 40, 'This branch is never reached.', 2),
    comment('sam', 'src/cart/tax.ts', 7, 'Tax belongs to the shipping address.', 3),
    { kind: 'review', event: 'pull_request_review.submitted', author: 'sam', path: null, line: null, state: 'changes_requested', text: 'Close, two fixes left.', url: 'https://github.com/acme/widgets/pull/1434#pullrequestreview-9' },
  ];
  const run = automationMessage({ run: 'run-7', name: 'Review feedback', source: 'github', subject: 'PR #1434', instruction: 'Read the review and address it.', events });

  it('shows an automation run\'s message as a compact collapsed trigger strip with GitHub link and expands on click', async () => {
    const turnText = text({ id: 'u1', type: 'message', role: 'user', text: run });
    expect(turnText).not.toContain('Automation input');
    expect(turnText).not.toContain('"kind"');
    expect(turnText).toContain('Review feedback · PR #1434 · 3 comments, 1 review');
    expect(turnText).toContain('GitHub');
    // Collapsed by default so boilerplate prompt does not bloat the transcript.
    expect(turnText).not.toContain('Read the review and address it.');

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(() => root.render(<TranscriptItemView item={{ id: 'u1', type: 'message', role: 'user', text: run }} active={false} />));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click());
    expect(container.textContent).toContain('Read the review and address it.');
    expect(container.textContent).toContain('Started this turn');
    await act(() => root.render(<TranscriptItemView item={{ id: 'n1', type: 'interruption', reason: 'machine', title: 'GitHub', detail: run }} active={false} />));
    expect(container.textContent).toContain('The agent reads this on its next turn');
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it('lists the run\'s events when expanded: who, where, what they said and the link to GitHub', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(() => root.render(<TranscriptItemView item={{ id: 'u2', type: 'message', role: 'user', text: run }} active={false} />));
    expect(container.textContent).not.toContain('Round after summing');
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click());
    const rows = [...container.querySelectorAll('[aria-label="Events"] > li')];
    expect(rows.map(row => row.textContent)).toEqual([
      '@danasrc/cart/total.ts:12GitHubRound after summing, not per line.',
      '@danasrc/cart/total.ts:40GitHubThis branch is never reached.',
      '@samsrc/cart/tax.ts:7GitHubTax belongs to the shipping address.',
      '@samreview · requested changesGitHubClose, two fixes left.',
    ]);
    expect(rows.map(row => row.querySelector('a')?.getAttribute('href'))).toEqual(events.map(event => event.url));
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it('renders codemode automation envelopes as distinct Codemode trigger strips instead of user bubbles', () => {
    const codemodeMsg = automationMessage({
      run: 'run-cm-1',
      name: 'CI Guardian',
      source: 'codemode',
      subject: 'PR #1136',
      trigger: 'check_suite.completed',
      summary: 'Debounced 2 CI failures',
      instruction: 'Inspect the failing CI suite and fix.',
      events: [{ kind: 'event', event: 'check_suite.completed', author: null, path: null, line: null, state: null, text: 'ci.yaml failed', url: 'https://github.com/acme/repo/runs/99' }],
    });
    const markup = html({ id: 'u-cm', type: 'message', role: 'user', text: codemodeMsg });
    expect(markup).toContain('data-automation-source="codemode"');
    expect(markup).toContain('https://github.com/acme/repo/runs/99');
    const rendered = text({ id: 'u-cm', type: 'message', role: 'user', text: codemodeMsg });
    expect(rendered).toContain('Codemode');
    expect(rendered).toContain('CI Guardian · PR #1136 · 1 event');
    expect(rendered).toContain('Debounced 2 CI failures');
  });

  it('shows an automation message stored in the single-event form as the run\'s strip, not as the person\'s message', async () => {
    const fields = {
      action: 'created', 'sender.login': 'dana', 'repository.full_name': 'acme/widgets', 'subject.title': 'Cart totals', 'subject.url': 'https://github.com/acme/widgets/pull/14',
      'pull_request.html_url': 'https://github.com/acme/widgets/pull/14', 'pull_request.title': 'Cart totals', 'pull_request.number': '14', 'pull_request.user.login': 'robin',
      'pull_request.base.ref': 'main', 'pull_request.head.ref': 'cart-totals', 'comment.html_url': 'https://github.com/acme/widgets/pull/14#discussion_r5',
      'comment.user.login': 'dana', 'comment.body': 'Round after summing, not per line.', 'comment.path': 'src/cart/total.ts',
    };
    const stored = `Automation "Review feedback to its workspace" · pull_request_review_comment.created · Review comment from @dana on PR #14 · Cart totals\n\nA person reviewed this workspace's pull request or commented on it. Read the feedback and address it.\n\nThe event:\n${JSON.stringify(fields, null, 2)}`;
    const turn = text({ id: 'u3', type: 'message', role: 'user', text: stored });
    expect(turn).toContain('Review feedback to its workspace · PR #14 · 1 comment');
    expect(turn).not.toContain('The event:');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(() => root.render(<TranscriptItemView item={{ id: 'u3', type: 'message', role: 'user', text: stored }} active={false} />));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click());
    expect(container.textContent).toContain('Started this turn');
    expect([...container.querySelectorAll('[aria-label="Events"] > li')].map(row => row.textContent)).toEqual(['@danasrc/cart/total.tsGitHubRound after summing, not per line.']);
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it('shows GitSpace\'s own notices as quiet rows and delivered events as compact expandable strips', async () => {
    const stack = html({ id: 'n2', type: 'interruption', reason: 'machine', title: 'Stack', detail: '3 commits behind the parent branch.' });
    expect(stack).toContain('data-notice="Stack"');
    expect(text({ id: 'n2', type: 'interruption', reason: 'machine', title: 'Stack', detail: '3 commits behind the parent branch.' })).toBe('Stack · 3 commits behind the parent branch.');
    const replyItem: TranscriptItem = { id: 'e1', type: 'interruption', reason: 'event', kind: 'agent-message', title: 'Reviewer (child-1)', detail: 'No findings.' };
    expect(text(replyItem)).toContain('Message from Reviewer (child-1)');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(() => root.render(<TranscriptItemView item={replyItem} active={false} />));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click());
    expect(container.textContent).toContain('Delivered to the agent');
    await act(() => root.unmount());
    vi.unstubAllGlobals();
    expect(html({ id: 'e2', type: 'interruption', reason: 'event', kind: 'machine-ready', title: 'Machine', detail: 'The build machine is ready.' })).toContain('data-notice="Machine"');
  });

  it('shows a computer that came and went as one line: how it is now, how often it was gone, and every time underneath', () => {
    const said = (id: string, away: boolean, at: string, turnId = 'turn-1', machine = 'Desktop') => ({ turnId, item: { id, type: 'interruption', reason: 'machine', title: 'Machine', at, detail: away
      ? `Machine ${machine} went offline. Commands on it fail until it reconnects; attach another machine if this work cannot wait.` : `Machine ${machine} is back online; commands can run on it again.` } satisfies TranscriptItem });
    const local = (day: number, hour: number, minute: number) => new Date(2025, 10, day, hour, minute).toISOString();
    const other = { turnId: 'turn-1', item: { id: 'n9', type: 'interruption', reason: 'machine', title: 'Machine', detail: 'Sync with Desktop failed: disk full' } satisfies TranscriptItem };
    const runs = toolRuns([said('a', false, local(3, 5, 23)), said('b', true, local(3, 6, 27)), said('c', false, local(3, 6, 44)), said('d', true, local(4, 20, 56)), other, said('e', false, local(5, 8, 0)), said('f', true, local(5, 9, 0), 'turn-2')], null);
    expect(runs.map(({ tools, entries }) => [tools, entries.length])).toEqual([[false, 4], [false, 1], [false, 1], [false, 1]]);
    const page = new DOMParser().parseFromString(renderToStaticMarkup(<PresenceRow items={runs[0]?.entries.map(({ item }) => item) ?? []} />), 'text/html');
    expect(page.querySelector('summary')?.textContent).toBe('Desktop is offline · 3 times since Nov 3');
    expect([...page.querySelectorAll('li')].map((row) => row.textContent)).toEqual(['until Nov 3 · 05:23', 'Nov 3 · 06:27 – 06:4417m', 'since Nov 4 · 20:56']);
    expect([duration(11.5 * 3_600_000), duration(48 * 3_600_000), duration(211 * 3_600_000)]).toEqual(['11h 30m', '2d', '8d 19h']);
    // One alone is that line, without what was written for the agent.
    expect(text(said('e', false, local(5, 8, 0)).item)).toContain('Desktop is back online');
    expect(text(said('e', false, local(5, 8, 0)).item)).not.toContain('commands');
  });

  it('shows the workspace board as one quiet line with the whole board folded underneath', () => {
    const board = 'Workspace board, 2026-11-08 21:57:04 UTC (2 workspaces):\n- Billing export (billing) · code · working\n- Search index (search) · plan · idle';
    const item: TranscriptItem = { id: 'b1', type: 'interruption', reason: 'machine', title: 'Workspace board', detail: 'Workspace board, 2026-11-08 21:57:04 UTC (2 workspaces)', body: board };
    const page = new DOMParser().parseFromString(html(item), 'text/html');
    expect(page.querySelector('[data-notice="Workspace board"]')).not.toBeNull();
    expect(page.querySelector('details pre')?.textContent).toBe(board);
    expect(page.body.textContent?.startsWith('Workspace board · Workspace board, 2026-11-08 21:57:04 UTC (2 workspaces)')).toBe(true);
  });

  it('formats command-completed strips cleanly: surfaces failure snippet inline and strips LLM truncation hint', async () => {
    const raw = [
      'Background command job:390 completed:',
      '[Output truncated: its last 276 of 2392 lines follow (156.4 KB in all). The whole output is kept as result://ws/1/job%3A390: read it with offset and limit, grep it, or call this tool from codemode, which receives it whole.]',
      '',
      '  FAIL  src/SSOWizard.spec.tsx > F-T2 autosave',
    ].join('\n');
    const item: TranscriptItem = { id: 'c390', type: 'interruption', reason: 'event', kind: 'command-completed', title: 'Background command job:390', detail: raw, body: raw };
    const collapsed = text(item);
    expect(collapsed).toContain('Background command job:390 failed');
    expect(collapsed).toContain('FAIL  src/SSOWizard.spec.tsx');
    expect(collapsed).not.toContain('call this tool from codemode');
    expect(collapsed).not.toContain('Background command job:390 completed:');

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(() => root.render(<TranscriptItemView item={item} active={false} />));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click());
    expect(container.textContent).toContain('Output truncated · its last 276 of 2392 lines follow (156.4 KB in all)');
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  });
});
