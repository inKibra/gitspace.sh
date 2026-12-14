// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarProject } from './AppSidebar.js';
import { CommandKModal, matchScore, type AssistantAskFn } from './CommandKModal.js';

let root: Root;
let container: HTMLDivElement;

const PROJECTS: SidebarProject[] = [
  {
    id: 'proj-bac',
    name: 'banking-ai-core',
    lifecycle: 'active',
    workspaces: [
      { id: 'ws-859', projectId: 'proj-bac', name: 'PR #859 review: PDE-15820', branch: 'port/pde-15820-round3', closedAt: null, phase: 'review' },
      { id: 'ws-closed', projectId: 'proj-bac', name: 'Old archived ws', branch: 'old', closedAt: new Date('2026-12-01T00:00:00Z'), phase: 'ship' },
    ],
    graph: {
      baseBranch: 'main',
      relations: {},
      pullRequests: {
        'ws-859': [{ number: 859, state: 'open', checks: 'passing', title: 'PDE-15820 review fixes', url: 'https://github.com/interface-ai/banking-ai-core/pull/859' }],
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
    expect(matchScore('859', ['PR #859 review', 'port/pde-15820', '#859 pr 859'])).toBeGreaterThan(0);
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
        currentProjectId="proj-bac"
        onSelectProject={onSelectProject}
        onSelectWorkspace={onSelectWorkspace}
      />,
    ));

    // Archived workspace is excluded.
    expect(container.textContent).not.toContain('Old archived ws');
    expect(container.textContent).toContain('PR #859 review: PDE-15820');

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search or ask GitSpace"]');
    if (!input) throw new Error('Search input missing');
    await act(async () => { setInput(input, '859'); });

    const options = [...container.querySelectorAll('[role="option"]')];
    expect(options[0]?.textContent).toContain('PR #859 review: PDE-15820');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('proj-bac', 'ws-859');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks GitSpace inline, keeps thread across follow-ups, and turns embedded GitSpace URLs into in-app jump buttons', async () => {
    const askMock = vi.fn<AssistantAskFn>()
      .mockResolvedValueOnce({
        answer: 'PR #859 is in Review: [PR #859 review](https://work.infspace.dev/?project=proj-bac&workspace=ws-859).',
        thread: 'thread-1',
        subject: { kind: 'workspace', id: 'ws-859' },
        suggestions: [{ tool: 'gitspace_workspace_create', arguments: {}, why: 'Create review workspace', task: null }],
      })
      .mockResolvedValueOnce({
        answer: 'CI is green.',
        thread: 'thread-1',
        subject: { kind: 'workspace', id: 'ws-859' },
        suggestions: [],
      });
    const onSelectWorkspace = vi.fn();
    const onClose = vi.fn();
    await act(() => root.render(
      <CommandKModal
        open
        onClose={onClose}
        projects={PROJECTS}
        currentProjectId="proj-bac"
        onSelectProject={() => undefined}
        onSelectWorkspace={onSelectWorkspace}
        askAssistant={askMock}
      />,
    ));

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search or ask GitSpace"]')!;
    await act(async () => { setInput(input, 'what is the status of #859?'); });
    // Question phrasing puts "Ask GitSpace" first; pressing Enter submits it.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(askMock).toHaveBeenCalledWith({ question: 'what is the status of #859?', thread: null, projectId: 'proj-bac' });
    expect(container.textContent).toContain('PR #859 is in Review');
    expect(container.textContent).toContain('Suggested: gitspace_workspace_create');

    // Follow-up reuses thread-1.
    await act(async () => { setInput(input, 'is CI green?'); });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(askMock).toHaveBeenLastCalledWith({ question: 'is CI green?', thread: 'thread-1', projectId: 'proj-bac' });
    expect(container.textContent).toContain('CI is green.');

    // Clicking the in-app link button navigates directly and closes the modal.
    const jumpBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'PR #859 review');
    if (!jumpBtn) throw new Error('Embedded workspace jump button missing');
    await act(async () => { jumpBtn.click(); });
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('proj-bac', 'ws-859');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
