// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarProject } from './AppSidebar.js';
import type { ChatChange, ChatEntry, ChatEvent, ChatPlace } from '@gitspace/protocol/assistant-chat';
import type { WorkspaceFound } from '@gitspace/protocol/workspace-search';
import { workspaceFrom, type ChatClient } from './command-chat.js';
import { CommandKModal, matchScore, type CommandKModalProps } from './CommandKModal.js';

let root: Root;
let container: HTMLDivElement;

const PROJECTS: SidebarProject[] = [
  {
    id: 'proj-rb',
    name: 'riverbend-bakery',
    lifecycle: 'active',
    workspaces: [
      { id: 'ws-859', projectId: 'proj-rb', name: 'PR #859 review: ORD-15820', branch: 'port/ord-15820-round3', closedAt: null, phase: 'review' },
      { id: 'ws-closed', projectId: 'proj-rb', name: 'Old archived ws', branch: 'old', closedAt: new Date('2026-12-01T00:00:00Z'), phase: 'ship' },
    ],
    graph: {
      baseBranch: 'main',
      relations: {},
      pullRequests: {
        'ws-859': [{ number: 859, state: 'open', checks: 'passing', title: 'ORD-15820 review fixes', url: 'https://github.com/crumbco/riverbend-bakery/pull/859' }],
      },
    },
  },
  {
    id: 'proj-gs',
    name: 'GitSpace',
    lifecycle: 'active',
    workspaces: [
      { id: 'ws-sync', projectId: 'proj-gs', name: 'Quint sync fixes', branch: 'fix/sync', closedAt: null, phase: 'code' },
    ],
  },
];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('CommandKModal', () => {
  it('scores workspace, branch, and PR matches accurately', () => {
    expect(matchScore('859', ['PR #859 review', 'port/ord-15820', '#859 pr 859'])).toBeGreaterThan(0);
    expect(matchScore('nonexistent', ['PR #859 review', 'main'])).toBe(0);
  });

  it('filters active workspaces by name/PR/branch, hides archived ones, and opens selected workspace on Enter', async () => {
    const onSelectWorkspace = vi.fn();
    const onSelectProject = vi.fn();
    const onClose = vi.fn();
    await act(() => root.render(
      <CommandKModal
        open
        onClose={onClose}
        projects={PROJECTS}
        currentProjectId="proj-rb"
        onSelectProject={onSelectProject}
        onSelectWorkspace={onSelectWorkspace}
      />,
    ));

    // Archived workspace is excluded.
    expect(container.textContent).not.toContain('Old archived ws');
    expect(container.textContent).toContain('PR #859 review: ORD-15820');

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search or ask GitSpace"]');
    if (!input) throw new Error('Search input missing');
    await act(async () => { setInput(input, '859'); });

    const options = [...container.querySelectorAll('[role="option"]')];
    expect(options[0]?.textContent).toContain('PR #859 review: ORD-15820');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('proj-rb', 'ws-859');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('the chat with GitSpace in Cmd+K', () => {
  const said = (n: number, more: Partial<ChatEntry> = {}): ChatEntry => ({
    id: `e${n}`, askedAt: new Date(Date.UTC(2026, 11, 20, 10, n)).toISOString(), question: `Question ${n}`, state: 'answered', answer: `Answer ${n}`, failure: null,
    about: null, projectId: 'proj-rb', workspace: null, changes: [], ...more,
  });
  /** GitSpace's side of the chat: it outlives a page, and answers when the test says so. */
  function gitspace(entries: ChatEntry[]) {
    const asked: { question: string; place: ChatPlace | null }[] = [];
    let send: ((event: ChatEvent) => void) | undefined;
    const client: ChatClient = {
      async read({ before, after, around }) {
        const at = entries.findIndex((entry) => entry.id === (before ?? after ?? around));
        const [from, to] = before !== undefined ? [Math.max(0, at - 3), at] : after !== undefined ? [at + 1, at + 4] : around !== undefined ? [Math.max(0, at - 1), at + 2] : [Math.max(0, entries.length - 3), entries.length];
        return { entries: entries.slice(from, to), older: from > 0, newer: to < entries.length };
      },
      search: vi.fn(async (query: string) => entries.filter((entry) => `${entry.question} ${entry.answer ?? ''}`.toLowerCase().includes(query.toLowerCase())).map(({ id, askedAt, question, answer }) => ({ id, askedAt, question, excerpt: answer ?? '' }))),
      find: async () => [],
      async ask({ id, question, place }) {
        asked.push({ question, place });
        const entry = said(entries.length + 1, { id, question, state: 'answering', answer: null });
        entries.push(entry);
        return entry;
      },
      async *follow(id) {
        const events: ChatEvent[] = [];
        let wake = Promise.withResolvers<void>();
        send = (event) => { events.push(event); wake.resolve(); };
        for (;;) {
          for (let event = events.shift(); event !== undefined; event = events.shift()) {
            if (event.type === 'entry') entries.splice(entries.findIndex((entry) => entry.id === id), 1, event.entry);
            yield event;
            if (event.type === 'entry') return;
          }
          await wake.promise;
          wake = Promise.withResolvers<void>();
        }
      },
      delete: vi.fn(async (id: string) => { entries.splice(entries.findIndex((entry) => entry.id === id), 1); }),
      clear: vi.fn(async () => { entries.length = 0; }),
    };
    const tell = (event: ChatEvent) => act(async () => { send?.(event); });
    return { client, asked, send: tell, finish: (answer: string) => tell({ type: 'entry', entry: said(entries.length, { ...entries.at(-1), state: 'answered', answer }) }) };
  }

  async function show(client: ChatClient, props: Partial<CommandKModalProps> = {}) {
    await act(async () => root.render(<CommandKModal open onClose={() => undefined} projects={PROJECTS} currentProjectId="proj-rb" currentWorkspaceId="ws-859" onSelectProject={() => undefined} onSelectWorkspace={() => undefined} client={client} {...props} />));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search or ask GitSpace"]');
    if (!input) throw new Error('The field is missing');
    return input;
  }
  const press = (on: Element | null | undefined, key: string, more: KeyboardEventInit = {}) => act(async () => { on?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more })); });
  const button = (name: string) => [...container.querySelectorAll('button')].find((candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent) === name);
  const click = (name: string) => act(async () => { const found = button(name); if (!found) throw new Error(`No button ${name}`); found.click(); });
  const questions = () => [...container.querySelectorAll('[data-chat-entry]')].map((row) => row.querySelector('p')?.textContent);

  it('turns from search to the chat and back with Tab, keeps what was typed, and asks nothing of GitSpace until then', async () => {
    const { client } = gitspace([said(1)]);
    const read = vi.spyOn(client, 'read');
    const input = await show(client);
    expect(read).not.toHaveBeenCalled();
    await act(async () => { setInput(input, '85'); });
    expect(container.querySelector('[role="option"]')?.textContent).toContain('PR #859 review');
    await press(input, 'Tab');
    expect(questions()).toEqual(['Question 1']);
    expect(input.value).toBe('85');
    await press(input, 'Tab');
    expect(container.querySelector('[role="option"]')?.textContent).toContain('PR #859 review');
  });

  it('asks with what is open behind it, writes the answer as it comes, and has it again after a reload', async () => {
    const { client, asked, send, finish } = gitspace([]);
    const input = await show(client);
    await act(async () => { setInput(input, 'what is the status of #859?'); });
    await press(input, 'Enter');
    expect(asked).toEqual([{ question: 'what is the status of #859?', place: { projectId: 'proj-rb', workspaceId: 'ws-859' } }]);
    expect(input.value).toBe('');
    await send({ type: 'text', round: 0, delta: 'Let me look.' });
    expect(container.textContent).toContain('Let me look.');
    // The page its browser looks at stays in sight while the words go on.
    await send({ type: 'page', url: 'https://bakery.example/', title: 'The bakery', picture: 'SlBFRw==' });
    await send({ type: 'text', round: 1, delta: 'It is in ' });
    await send({ type: 'text', round: 1, delta: 'Review.' });
    expect(container.textContent).toContain('It is in Review.');
    expect(container.querySelector('figure')?.textContent).toBe('GitSpace’s browser: The bakery');
    expect(container.textContent).not.toContain('Let me look.');
    await finish('It is in Review.');

    await act(() => root.unmount());
    root = createRoot(container);
    await press(await show(client), 'Tab');
    expect(questions()).toEqual(['what is the status of #859?']);
    expect(container.textContent).toContain('It is in Review.');
  });

  it('puts a question back into the field when it was not taken', async () => {
    const { client } = gitspace([]);
    client.ask = async () => { throw new Error('You are offline'); };
    const input = await show(client);
    await press(input, 'Tab');
    await act(async () => { setInput(input, 'Is it done?'); });
    await press(input, 'Enter');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('You are offline');
    expect(input.value).toBe('Is it done?');
  });

  it('lists what was said below the workspaces, and opens it with what is around it', async () => {
    vi.useFakeTimers();
    try {
      const { client } = gitspace([said(1), said(2, { question: 'Where is the review checklist?' }), said(3), said(4), said(5), said(6)]);
      const input = await show(client);
      // The end of the chat was read already.
      await press(input, 'Tab');
      await press(input, 'Tab');
      await act(async () => { setInput(input, 'review'); });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
      expect(options[0]?.textContent).toContain('PR #859 review');
      expect(options.at(-1)?.textContent).toContain('Where is the review checklist?');
      await act(async () => { options.at(-1)?.click(); });
      expect(questions()).toEqual(['Question 1', 'Where is the review checklist?', 'Question 3']);
      expect(document.activeElement?.getAttribute('data-chat-entry')).toBe('e2');
      await click('Go to the end');
      expect(questions()).toEqual(['Question 4', 'Question 5', 'Question 6']);
    } finally { vi.useRealTimers(); }
  });

  it('lists workspaces by what their work was about below the others, an archived one too, and opens one', async () => {
    vi.useFakeTimers();
    try {
      const { client } = gitspace([]);
      const oven: WorkspaceFound = { projectId: 'proj-rb', projectName: 'riverbend-bakery', workspaceId: 'ws-closed', name: 'Old archived ws', branch: 'old', phase: 'ship', archived: true, pullRequests: [812], exact: false, found: [{ in: 'message', text: 'The review timer rings late' }] };
      const find = vi.spyOn(client, 'find').mockResolvedValue([{ ...oven, workspaceId: 'ws-859' }, oven]);
      const onSelectWorkspace = vi.fn();
      const input = await show(client, { onSelectWorkspace });
      await act(async () => { setInput(input, 'round3'); });
      expect(container.textContent).not.toContain('Archived');
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
      // The one the browser found by itself is there once.
      expect(options().map((option) => option.textContent)).toEqual([expect.stringContaining('PR #859 review'), expect.stringContaining('Ask GitSpace'), expect.stringContaining('First message: The review timer rings late')]);
      expect(options()[2]?.textContent).toContain('Archived#812');
      // The workspace of the very pull request typed comes first, when the browser holds none.
      find.mockResolvedValue([{ ...oven, exact: true, found: [] }]);
      await act(async () => { setInput(input, '812'); });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(options()[0]?.textContent).toContain('Old archived ws');
      await press(input, 'Enter');
      expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('proj-rb', 'ws-closed');
    } finally { vi.useRealTimers(); }
  });

  it('goes back through the chat with the arrow keys, reads further back, and deletes one with the keyboard after asking', async () => {
    const { client } = gitspace([said(1), said(2), said(3), said(4), said(5)]);
    const input = await show(client);
    await press(input, 'Tab');
    expect(questions()).toEqual(['Question 3', 'Question 4', 'Question 5']);
    await press(input, 'ArrowUp');
    for (let up = 0; up < 3; up++) await press(document.activeElement, 'ArrowUp');
    expect(questions()).toEqual(['Question 1', 'Question 2', 'Question 3', 'Question 4', 'Question 5']);
    expect(document.activeElement?.getAttribute('data-chat-entry')).toBe('e3');
    await press(document.activeElement, 'Delete');
    // What has the focus keeps it.
    expect(document.activeElement?.textContent).toBe('Keep');
    expect(client.delete).not.toHaveBeenCalled();
    await click('Delete');
    expect(client.delete).toHaveBeenCalledExactlyOnceWith('e3');
    expect(questions()).toEqual(['Question 1', 'Question 2', 'Question 4', 'Question 5']);
    await click('Delete all…');
    await click('Delete');
    expect(questions()).toEqual([]);
    expect(client.clear).toHaveBeenCalledOnce();
  });

  it('opens what an answer is about and what it links, and closes', async () => {
    const link = `${window.location.origin}/?project=proj-rb&workspace=ws-orders`;
    const { client } = gitspace([said(1, { answer: `See [the orders](${link}).`, about: { kind: 'workspace', id: 'ws-sync', projectId: 'proj-gs', name: 'Quint sync fixes' } })]);
    const [onSelectWorkspace, onClose] = [vi.fn(), vi.fn()];
    const input = await show(client, { onSelectWorkspace, onClose });
    await press(input, 'Tab');
    await vi.waitFor(() => expect(container.querySelector('a')).not.toBeNull());
    await act(async () => { container.querySelector('a')?.click(); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(new URL(window.location.href).searchParams.get('workspace')).toBe('ws-orders');
    await click('Open Quint sync fixes');
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('proj-gs', 'ws-sync');
  });

  it('shows what an answer changed and how it went, and asks for nothing more', async () => {
    const rename = (state: ChatChange['state'], more: Partial<ChatChange> = {}): ChatChange => ({ nonce: state, title: 'Rename the workspace', why: 'It says what it is.', detail: null, state, reason: null, confirmUrl: null, workspace: null, ...more });
    const { client } = gitspace([
      said(1, { changes: [rename('done', { workspace: { projectId: 'proj-rb', workspaceId: 'ws-859', name: 'Orders' } }), rename('confirm', { confirmUrl: 'https://crumb.example/confirm/1' })] }),
      said(2, { changes: [rename('failed', { reason: 'Somebody else renamed it' }), rename('expired')] }),
      said(3, { state: 'failed', answer: null, changes: [rename('making')] }),
    ]);
    const onSelectWorkspace = vi.fn();
    await press(await show(client, { onSelectWorkspace }), 'Tab');
    const text = container.textContent ?? '';
    for (const words of ['Somebody else renamed it', 'Not done', 'GitSpace restarted here. Check whether it was done.']) expect(text).toContain(words);
    expect([...container.querySelectorAll('a')].find((link) => link.textContent === 'Confirm with your passkey')?.href).toBe('https://crumb.example/confirm/1');
    expect(button('Do it')).toBeUndefined();
    await click('Done · open Orders');
    expect(onSelectWorkspace).toHaveBeenCalledWith('proj-rb', 'ws-859');
  });

  it('starts a workspace from an answer in its project, or asks which when it is about none', async () => {
    const { client } = gitspace([said(1), said(2, { projectId: null, question: 'Can we take cards?' })]);
    const onStartWorkspace = vi.fn();
    await press(await show(client, { onStartWorkspace }), 'Tab');
    const starts = [...container.querySelectorAll('button')].filter((candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent) === 'Start a workspace for this');
    await act(async () => { starts[0]?.click(); });
    expect(onStartWorkspace).toHaveBeenLastCalledWith('proj-rb', expect.objectContaining({ id: 'e1' }));
    await act(async () => { starts[1]?.click(); });
    await click('GitSpace');
    expect(onStartWorkspace).toHaveBeenLastCalledWith('proj-gs', expect.objectContaining({ id: 'e2' }));
  });

  it('names a workspace after the question and tells its agent both sides', () => {
    expect(workspaceFrom({ question: 'Can the café take card payments?', answer: 'Not yet.' })).toEqual({
      name: 'Can the café take card payments', branch: 'can-the-cafe-take-card-payments', prompt: 'Can the café take card payments?\n\nWhen I asked GitSpace this, it answered:\n\nNot yet.',
    });
    expect(workspaceFrom({ question: `${'word '.repeat(30)}`, answer: null }).name.length).toBeLessThanOrEqual(60);
  });
});
