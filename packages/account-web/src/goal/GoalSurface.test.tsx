// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoalRequirement, JournalEntryView } from '@gitspace/protocol';
import type { SessionControlView } from '@gitspace/protocol-runtime/session-controls';
import { GoalSurface, type GoalSurfaceProps } from '../inspector/GoalSurface.js';
import { formatDate } from '../inspector/inspector-shared.js';
import type { RuntimeMcpElicitationQuestion, RuntimeQuestion } from '@gitspace/protocol-runtime';
import { QuestionCardsContext, type QuestionCards } from '../QuestionCards.js';

const at = '2026-03-02T09:30:00.000Z';
const requirement = (id: string, title: string, fields: Partial<GoalRequirement>): GoalRequirement => ({ id, title, description: '', required: true, status: 'review', workflowNodeId: null, criterionId: null, evidence: [], ...fields });
const plan: NonNullable<SessionControlView['plan']> = { status: 'approved', revision: 1, summary: 'Move the queue to the new store.', steps: [
  { id: 'schema', title: 'Add the queue table', detail: '', where: ['src/store/schema.ts'], requirementIds: [], status: 'completed' },
  { id: 'writer', title: 'Write jobs to the table', detail: 'Writes go through one transaction.', where: [], requirementIds: [], status: 'active' },
  { id: 'reader', title: 'Read jobs back in order', detail: '', where: [], requirementIds: [], status: 'pending' },
] };
const task = (content: string, status: 'pending' | 'in_progress' | 'completed', planStep?: string) => ({ content, status, blocker: null, ...(planStep ? { planStep } : {}) });
function control(tasks: SessionControlView['todos'][number]['tasks'], value: SessionControlView['plan']): SessionControlView {
  return { sessionId: 'session', role: null, roleLabel: null, roles: [], provider: null, models: [], model: null, thinking: null, fastMode: false, planMode: false, context: null, cost: 0,
    todos: tasks.length ? [{ name: 'Workspace', tasks }] : [], queue: { steering: [], followUp: [] }, historyAnchorId: null, history: [], goal: null, pendingAsk: null, plan: value };
}
const decision = (id: string, sequence: number, title: string, fields: Partial<JournalEntryView>): JournalEntryView => ({
  projectId: 'project', spaceId: 'space', id, sequence, kind: 'decision', phaseRunId: null, phase: 'code', title, body: '', outcome: null, decisions: [], surprises: [], evidence: [],
  snapshot: null, delta: null, reverted: null, createdAt: at, createdBy: 'reviewer', ...fields,
});

let root: Root;
let container: HTMLDivElement;
let props: GoalSurfaceProps;
const unexpected = async (): Promise<never> => { throw new Error('Unexpected action'); };
async function render() { await act(async () => root.render(<GoalSurface {...props} />)); }
function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(node => node.textContent === label || node.getAttribute('aria-label') === label);
  expect(found, label).toBeDefined();
  return found!;
}
function step(number: number): HTMLElement {
  return container.querySelector<HTMLElement>(`li[aria-label^="Step ${number}:"]`)!;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  props = {
    overview: { projectId: 'project', spaceId: 'space', revision: 1, goal: { projectId: 'project', spaceId: 'space', id: 'goal', revision: 3, title: 'Jobs survive a restart', summary: 'Queued jobs are lost when the worker restarts.', phase: 'code', requirements: [], createdAt: at, updatedAt: at, updatedBy: 'agent' }, workflow: null, rubric: null, journal: { entries: 0, openPhaseRunId: null, recent: [] }, changeGuide: null, review: { total: 0, unresolved: 0 } },
    conversationId: 'main', journalEntries: [], viewerId: 'reviewer',
    onOpenEvidence() {}, onOpenGuideSection() {}, onOpenJournal() {}, onOpenProduct() {},
  };
});
afterEach(async () => { await act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

describe('Goal tab', () => {
  it('shows each plan step’s state and the step the todo list is on', async () => {
    props.controls = control([task('Add the queue table', 'completed', 'schema'), task('Write jobs to the table', 'in_progress', 'writer')], plan);
    await render();
    expect(container.textContent).toContain('1 of 3 steps done');
    expect(container.textContent).toContain('The todo list is on step 2.');
    expect(step(1).textContent).toContain('Done');
    expect(step(2).textContent).toContain('In progress · todo list is here');
    expect(step(3).textContent).not.toContain('todo list is here');
    expect(container.textContent).not.toContain('Detour');
  });

  it('labels a todo list of the agent’s own a detour, naming its current task', async () => {
    props.controls = control([task('Write jobs to the table', 'completed', 'writer'), task('Fix the flaky clock test', 'in_progress')], plan);
    await render();
    expect(container.textContent).toContain('Detour: Fix the flaky clock test');
    expect(container.textContent).not.toContain('todo list is here');
  });

  it('shows no plan until the agent proposes one, and a proposal as awaiting approval', async () => {
    await render();
    expect(container.textContent).toContain('No plan yet');
    props.controls = control([], { ...plan, status: 'proposed', revision: 0 });
    const proposal: RuntimeQuestion = { id: 'plan-1', conversationId: 'main', kind: 'approval', prompt: 'Move the queue to the new store.', choices: ['Approve', 'Reject'], answer: null };
    const show = (question: RuntimeQuestion) => act(async () => root.render(<QuestionCardsContext.Provider value={{ questions: [question], request: unexpected, answer: unexpected }}><GoalSurface {...props} /></QuestionCardsContext.Provider>));
    await show(proposal);
    expect(container.textContent).toContain('Awaiting your approval');
    expect(container.textContent).toContain('Needs you: approve the proposed plan');
    // Answered in the chat instead: the plan stays proposed, and the agent revises it.
    await show({ ...proposal, closed: { reason: 'replied', at } });
    expect(container.textContent).toContain('Not approved');
    expect(container.textContent).not.toContain('Awaiting your approval');
    expect(container.textContent).not.toContain('approve the proposed plan');
  });

  it('approves the proposed plan at once, with nothing staged, and says why it could not', async () => {
    const answer = vi.fn(async () => undefined);
    const cards: QuestionCards = { questions: [{ id: 'plan-1', conversationId: 'main', kind: 'approval', prompt: 'Move the queue to the new store.', choices: ['Approve', 'Reject'], answer: null }], request: unexpected, answer };
    await act(async () => root.render(<QuestionCardsContext.Provider value={cards}><GoalSurface {...props} /></QuestionCardsContext.Provider>));
    answer.mockRejectedValueOnce(new Error('This plan was already answered'));
    await act(async () => button('Approve plan').click());
    expect(container.querySelector('[aria-label="Plan approval"] [role="alert"]')?.textContent).toContain('This plan was already answered');
    await act(async () => button('Approve plan').click());
    expect(answer).toHaveBeenLastCalledWith('plan-1', { approved: true, note: null });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toMatch(/stage/iu);
  });

  it('shows and approves the main conversation’s plan, not a newer one another conversation proposed', async () => {
    const answer = vi.fn(async () => undefined);
    const proposed = (id: string, conversationId: string, prompt: string): RuntimeQuestion => ({ id, conversationId, kind: 'approval', prompt, choices: ['Approve', 'Reject'], answer: null });
    const others = [proposed('plan-before', 'other', 'Rename every tray.'), proposed('plan-main', 'main', 'Move the queue to the new store.'), proposed('plan-after', 'other', 'Rename every oven.')];
    const cards: QuestionCards = { questions: others, request: unexpected, answer };
    await act(async () => root.render(<QuestionCardsContext.Provider value={cards}><GoalSurface {...props} /></QuestionCardsContext.Provider>));
    expect(container.textContent).toContain('Move the queue to the new store.');
    expect(container.textContent).not.toContain('Rename every');
    await act(async () => button('Approve plan').click());
    expect(answer).toHaveBeenCalledExactlyOnceWith('plan-main', { approved: true, note: null });
  });

  it('an open secure-input request needs you as a secret for its origin, linking to its page; an ended one does not', async () => {
    const requestId = 'C'.repeat(43);
    const asked = (callId: string, origin: string): RuntimeQuestion => ({ id: `question:${callId}`, conversationId: 'main', kind: 'secure-input', prompt: 'Sign in', choices: ['Decline'], answer: null, secureInput: {
      requestId, url: `https://acme.gitspace.sh/secure-input/${requestId}`, source: 'cloud', pairingId: null, browser: 'Cloud browser', groupId: '00000000-0000-4000-8000-0000000000a1', targetId: 'tab-a',
      title: 'Sign in', workspace: 'checkout-fix', origin, selector: '#password', kind: 'password', purpose: 'Sign in', expiresAt: at, callId, askedAt: at,
    } });
    const cards: QuestionCards = { questions: [asked('call-1', 'https://github.com'), { ...asked('call-2', 'https://shop.example'), answer: { outcome: 'expired' } }], request: unexpected, answer: unexpected };
    await act(async () => root.render(<QuestionCardsContext.Provider value={cards}><GoalSurface {...props} /></QuestionCardsContext.Provider>));
    expect(container.textContent).toContain('Needs you: Asks for a secret for https://github.com');
    expect(container.textContent).not.toContain('https://shop.example');
    const link = [...container.querySelectorAll('a')].find(anchor => anchor.textContent === 'Asks for a secret for https://github.com');
    expect(link?.getAttribute('href')).toBe(`https://acme.gitspace.sh/secure-input/${requestId}`);
  });

  it('an open MCP server request needs you as what the connection asks, cut short, naming a link\'s host; an answered one does not', async () => {
    const mcp: Omit<RuntimeMcpElicitationQuestion, 'host' | 'request'> = { connectionId: 'conn-1', connection: 'Linear', server: 'mcp.linear.app', workspace: 'checkout-fix', tool: 'create_issue', secretLooking: false, scope: 'request', taskId: null, callId: 'call-1', askedAt: at, expiresAt: at };
    const asked = (id: string, mcpElicitation: RuntimeMcpElicitationQuestion, answer: RuntimeQuestion['answer'] = null): RuntimeQuestion => ({ id, conversationId: 'main', kind: 'mcp-elicitation', prompt: `Linear asks: ${mcpElicitation.request.message}`, choices: ['Decline', 'Cancel'], answer, mcpElicitation });
    const long = `Which team should own the issue about the checkout timeout that customers see after paying? Pick one.`;
    const cards: QuestionCards = { questions: [
      asked('question:form', { ...mcp, host: null, request: { mode: 'form', message: long, requestedSchema: { type: 'object', properties: { team: { type: 'string' } } } } }),
      asked('question:url', { ...mcp, host: 'linear.app', request: { mode: 'url', message: 'Authorize GitSpace', url: 'https://linear.app/oauth/authorize?x=1' } }),
      asked('question:done', { ...mcp, host: null, request: { mode: 'form', message: 'Pick a label', requestedSchema: { type: 'object', properties: {} } } }, { action: 'decline' }),
    ], request: unexpected, answer: unexpected };
    await act(async () => root.render(<QuestionCardsContext.Provider value={cards}><GoalSurface {...props} /></QuestionCardsContext.Provider>));
    const entries = [...container.querySelectorAll('[data-needs-mcp-elicitation]')].map(entry => entry.textContent);
    expect(entries).toEqual([`Linear asks: ${long.slice(0, 79)}…`, 'Linear asks: Authorize GitSpace (opens linear.app)']);
    expect(container.textContent).toContain('Needs you: Linear asks:');
    expect(container.textContent).not.toContain('Pick a label');
  });

  it('accepts a requirement with evidence to check, shows who accepted one and when, and reopens it', async () => {
    const onSetAcceptance = vi.fn(async () => undefined);
    props.onSetAcceptance = onSetAcceptance;
    props.overview = { ...props.overview, goal: { ...props.overview.goal!, requirements: [
      requirement('restart', 'Jobs survive a restart', { status: 'review' }),
      requirement('order', 'Jobs keep their order', { status: 'accepted', acceptedBy: 'reviewer', acceptedAt: at }),
      requirement('metrics', 'Queue depth is measured', { status: 'missing' }),
    ] } };
    await render();
    expect(container.textContent).toContain('1/3 required');
    expect(button('Accept: Queue depth is measured').disabled).toBe(true);
    await act(async () => button('Accept: Jobs survive a restart').click());
    expect(onSetAcceptance).toHaveBeenLastCalledWith('restart', true);
    expect(container.querySelector('li[aria-label="Jobs keep their order"]')!.textContent).toContain(`Accepted by you · ${formatDate(at)}`);
    await act(async () => button('Reopen').click());
    expect(onSetAcceptance).toHaveBeenLastCalledWith('order', false);
  });

  it('shows why acceptance failed', async () => {
    props.onSetAcceptance = async () => { throw new Error('Revision conflict'); };
    props.overview = { ...props.overview, goal: { ...props.overview.goal!, requirements: [requirement('restart', 'Jobs survive a restart', { status: 'review' })] } };
    await render();
    await act(async () => button('Accept: Jobs survive a restart').click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Revision conflict');
  });

  it('lists decisions newest first with their citations, marking a superseded one', async () => {
    props.journalEntries = [
      decision('first', 1, 'Keep jobs in memory', { createdBy: 'device-other' }),
      decision('note', 2, 'Ran the suite', { kind: 'narrative' }),
      decision('second', 3, 'Store jobs in SQLite', { supersedes: 'first', citations: [{ conversationId: 'conversation', messageId: 'message', who: 'Sam', at, quote: 'A restart must not lose jobs.' }] }),
    ];
    await render();
    const decisions = [...container.querySelectorAll('section[aria-label="Decisions"] li[aria-label]')].map(node => node.getAttribute('aria-label'));
    expect(decisions).toEqual(['Store jobs in SQLite', 'Keep jobs in memory']);
    const second = container.querySelector('li[aria-label="Store jobs in SQLite"]')!.textContent;
    expect(second).toContain('Decided by you');
    expect(second).toContain('replaces “Keep jobs in memory”');
    expect(second).toContain('Sam');
    expect(second).toContain('“A restart must not lose jobs.”');
    const first = container.querySelector('li[aria-label="Keep jobs in memory"]')!.textContent;
    expect(first).toContain('Superseded by “Store jobs in SQLite”');
    expect(first).toContain('Decided by device-other');
    expect(container.textContent).not.toContain('Ran the suite');
  });

  it('says automations are unavailable when they could not be read, instead of showing an empty grid', async () => {
    const retry = vi.fn();
    props.scope = { kind: 'workspace', id: 'ws', projectId: 'project', projectName: 'acme', name: 'durable-queue', branch: 'feat/durable-queue', phase: 'code', generation: 1, possessedBy: 'cloud', holder: { kind: 'cloud' }, status: { primaryColor: 'dim', agents: { green: 0, blue: 0, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } }, closedAt: null, relations: { dependsOn: [], relatedTo: [], stackedOn: null }, stack: { waitsOn: [], blocks: [], findings: [], position: null } };
    props.automations = { automations: [], exceptions: [], read: false, busy: null, error: 'Read automations: offline', set() {}, retry };
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Automations are unavailable. Read automations: offline');
    expect(container.textContent).not.toContain('No automation sends to');
    await act(async () => button('Retry').click());
    expect(retry).toHaveBeenCalled();
  });
});
