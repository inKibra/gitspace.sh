// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeGuideView, EvidenceReference, JournalEntryView } from '@gitspace/protocol';
import { Toasts } from '../toasts.js';
import { Inspector, type InspectorProps } from './Inspector.js';
import { InspectorLayout } from './inspector-shared.js';
import type { DriveFileView } from './DriveSurface.js';

vi.mock('@pierre/trees/react', () => ({
  useFileTree: ({ onSelectionChange }: { onSelectionChange(paths: string[]): void }) => ({ model: { resetPaths() {}, setGitStatus() {}, open: () => onSelectionChange(['file.ts']) } }),
  FileTree: ({ model }: { model: { open(): void } }) => <button onClick={model.open}>Open file.ts</button>,
}));

const date = '2026-11-01T10:00:00.000Z';
let root: Root;
let container: HTMLDivElement;
let props: InspectorProps;
let animationDescriptor: PropertyDescriptor | undefined;
const unavailable = async (): Promise<never> => { throw new Error('Unexpected action'); };

/** The shell's side of full width: it holds the state and gives the Inspector the toggle. */
function Pane({ inspector }: { inspector: InspectorProps }) {
  const [full, setFull] = useState(false);
  const [whole, setWhole] = useState(false);
  return <InspectorLayout.Provider value={{ full, onFull: setFull, room: { whole, alone: false, onWhole: setWhole } }}><Inspector {...inspector} /></InspectorLayout.Provider>;
}
async function render(withPane = false) { await act(async () => root.render(<Toasts>{withPane ? <Pane inspector={props} /> : <Inspector {...props} />}</Toasts>)); }
function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].findLast((node) => node.textContent === label || node.getAttribute('aria-label') === label);
}
async function click(label: string) {
  const target = button(label);
  expect(target, label).toBeDefined();
  await act(async () => { target!.click(); await vi.dynamicImportSettled(); });
}
/** Selects an Inspector tab by the start of its label (a count may follow). */
async function tab(label: string) {
  const target = [...container.querySelectorAll<HTMLElement>('[aria-label="Inspector views"] [role="tab"]')].find((node) => node.textContent?.startsWith(label));
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
}
async function type(placeholder: string, text: string) {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function layout(): string | null { return container.querySelector('[aria-label="Workspace Inspector"]')!.getAttribute('data-inspector-layout'); }
/** The open-file chips the shown tab draws (a hidden kept-mounted tab draws the same strip). */
function chips(): string[] { return [...container.querySelectorAll('[role="tablist"][aria-label="Open files"] [role="tab"]')].filter((node) => !node.closest('[hidden]')).map((node) => node.textContent ?? ''); }
function driveFile(path: string): DriveFileView {
  return { url: `drive://workspace/${path}`, path, hash: `sha256:${'0'.repeat(64)}`, size: 10, mediaType: 'text/plain', scope: 'workspace', workspaceId: 'space', writtenAt: date };
}
function entry(overrides: Partial<JournalEntryView> & Pick<JournalEntryView, 'id' | 'sequence' | 'kind' | 'title'>): JournalEntryView {
  return { projectId: 'project', spaceId: 'space', phaseRunId: null, phase: 'code', body: '', outcome: null, decisions: [], surprises: [], evidence: [], snapshot: null, delta: null, reverted: null, createdAt: date, createdBy: 'agent', ...overrides };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  props = {
    overview: { projectId: 'project', spaceId: 'space', revision: 1, goal: null, workflow: null, rubric: null, journal: { entries: 0, openPhaseRunId: null, recent: [] }, review: { total: 0, unresolved: 0 }, changeGuide: null },
    initialView: 'journal', workspaces: [], onSelectWorkspace() {}, repositoryEntries: [], repositoryMode: 'current', onRepositoryModeChange() {}, repositoryFile: null, repositoryDiff: null, journalEntries: [], threads: [], services: [], subagents: [],
    usage: { sessionId: null, report: null, status: 'idle', load() {}, refresh() {} }, agentSetup: { sessionId: null, report: null, status: 'idle', load: unavailable, refresh: unavailable, save: unavailable }, reviewerId: 'reviewer', onRequestArtifact: () => Promise.withResolvers<never>().promise, onRequestRepositoryFile() {}, onRequestRepositoryDiff() {}, onLoadGuideDiff: unavailable, onMarkGuideSectionRead: unavailable,
  };
});
afterEach(async () => { await act(() => root.unmount()); container.remove(); if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations'); vi.unstubAllGlobals(); });

describe('Inspector full width', () => {
  it('opens any tab at full width and returns on Back to conversation or Escape, but not on Escape inside a dialog', async () => {
    props.onClose = () => undefined;
    await render(true);
    expect(layout()).toBe('side');
    expect(button('Back to conversation')).toBeUndefined();

    await click('Open at full width');
    expect(layout()).toBe('full');
    expect(button('Close Inspector')).toBeUndefined();
    await tab('Usage');
    expect(layout()).toBe('full');

    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(layout()).toBe('side');

    await click('Open at full width');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    container.append(dialog);
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(layout()).toBe('full');

    await click('Back to conversation');
    expect(layout()).toBe('side');
  });

  it('offers no full-width toggle where it has no pane to fill', async () => {
    await render();
    expect(button('Open at full width')).toBeUndefined();
  });
});

describe('Inspector with an app', () => {
  /** The tab shown. Its label is drawn twice, once for its width. */
  const shown = () => { const text = container.querySelector('[role="tab"][aria-selected="true"]')?.textContent ?? ''; return text.slice(0, text.length / 2); };

  it('opens on it once the drive is read, unless another tab was asked for or chosen', async () => {
    const app = { label: 'Oven fleet', view: <p>Ovens</p> };
    props = { ...props, initialView: undefined };
    await render();
    expect(shown()).toBe('Goal');
    props = { ...props, app };
    await render();
    expect(shown()).toBe('Oven fleet');
    expect(container.querySelector('[role="tab"]')?.getAttribute('aria-selected')).toBe('true');
    await tab('Usage');
    props = { ...props, app: { ...app, label: 'Ovens' } };
    await render();
    expect(shown()).toBe('Usage');
    await tab('Ovens');
    props = { ...props, app: undefined };
    await render();
    expect(shown()).toBe('Goal');
  });

  it('leaves a tab that was asked for', async () => {
    props = { ...props, app: { label: 'Oven fleet', view: <p>Ovens</p> } };
    await render();
    expect(shown()).toBe('Journal');
  });
});

describe('Inspector open files', () => {
  it('keeps one strip of open files across Files and Drive', async () => {
    props = {
      ...props, initialView: 'files',
      repositoryEntries: [{ spaceId: 'space', generation: 7, mode: 'current', path: 'file.ts', name: 'file.ts', kind: 'file', status: 'modified', oldPath: null, blobId: null, size: null }],
      drive: { files: [driveFile('plan.md')], own: 'workspace', captures: new Map(), remove: unavailable },
      artifactReferences: [{ kind: 'artifact', url: 'drive://workspace/plan.md', hash: 'hash', label: 'plan.md', mediaType: 'text/plain', generation: 1 }],
    };
    await render();
    expect(chips()).toEqual([]);

    await click('Open file.ts');
    expect(chips()).toEqual(['file.ts']);
    expect(container.querySelector('[aria-label="Loading file.ts…"]')).not.toBeNull();

    await tab('Drive');
    await click('Drive');
    expect(chips()).toEqual(['file.ts']);
    await act(async () => { [...container.querySelectorAll('button')].find((node) => node.textContent?.startsWith('plan.md'))!.click(); await vi.dynamicImportSettled(); });
    expect(chips()).toEqual(['file.ts', 'plan.md']);
    expect(container.querySelector('[role="tab"][aria-selected="true"][data-open-file]')?.textContent).toBe('plan.md');

    await tab('Files');
    expect(chips()).toEqual(['file.ts', 'plan.md']);
    expect(container.querySelector('[data-viewer]')?.getAttribute('aria-label')).toBe('plan.md');

    await click('Close plan.md');
    expect(chips()).toEqual(['file.ts']);
    expect(container.querySelector('[data-viewer]')?.getAttribute('aria-label')).toBe('file.ts');

    await click('Close file.ts');
    expect(chips()).toEqual([]);
    expect(button('Open file.ts')?.closest('[hidden]')).toBeNull();
  });

  it('shows the browser beside the open file at full width', async () => {
    props = { ...props, initialView: 'files', repositoryEntries: [{ spaceId: 'space', generation: 7, mode: 'current', path: 'file.ts', name: 'file.ts', kind: 'file', status: 'modified', oldPath: null, blobId: null, size: null }] };
    await render(true);
    await click('Open file.ts');
    expect(button('Open file.ts')?.closest('[hidden]')).not.toBeNull();
    await click('Open at full width');
    expect(button('Open file.ts')?.closest('[hidden]')).toBeNull();
    expect(container.querySelector('[aria-label="Loading file.ts…"]')).not.toBeNull();
  });
});

describe('Inspector journal', () => {
  const first = entry({ id: 'retry-old', sequence: 1, kind: 'decision', title: 'Retry three times', body: 'Retries stay bounded.' });
  const phase = entry({ id: 'phase', sequence: 2, kind: 'phase-start', title: 'Work phase started' });
  const note = entry({ id: 'note', sequence: 3, kind: 'narrative', title: 'Benchmarked the queue', body: 'Queue latency halved.' });
  const decision = entry({
    id: 'retry-new', sequence: 4, kind: 'decision', title: 'Retry once', body: 'A second retry hid outages.', sectionId: 'section', supersedes: 'retry-old',
    citations: [{ conversationId: 'conversation', messageId: 'message', who: 'Bradley', at: date, quote: 'one retry is enough' }],
  });

  it('narrows the log by search and by kind', async () => {
    props.journalEntries = [first, phase, note, decision];
    await render();
    expect(container.textContent).toContain('4 entries');

    await type('Search the journal', 'retry');
    expect([...container.querySelectorAll('[data-journal-entry]')].map((node) => node.getAttribute('data-journal-entry'))).toEqual(['retry-new', 'retry-old']);
    expect(container.textContent).toContain('2 of 4 entries');

    await type('Search the journal', 'bradley');
    expect([...container.querySelectorAll('[data-journal-entry]')].map((node) => node.getAttribute('data-journal-entry'))).toEqual(['retry-new']);

    await type('Search the journal', '');
    await click('Phases1');
    expect([...container.querySelectorAll('[data-journal-entry]')].map((node) => node.getAttribute('data-journal-entry'))).toEqual(['phase']);
    await click('Decisions2');
    expect([...container.querySelectorAll('[data-journal-entry]')].map((node) => node.getAttribute('data-journal-entry'))).toEqual(['retry-new', 'retry-old']);

    await type('Search the journal', 'nothing like this');
    expect(container.textContent).toContain('Nothing in the journal matches.');
  });

  it('shows what a decision rests on and links to its guide section', async () => {
    props.journalEntries = [first, decision];
    props.overview = { ...props.overview, changeGuide: { projectId: 'project', spaceId: 'space', revision: 1, headCommit: 'b'.repeat(40), baseRef: 'main', baseCommit: 'c'.repeat(40), title: 'Guide', createdAt: date, createdBy: 'author', reviewerStates: [], sections: [{ id: 'section', title: 'Retry policy', kind: 'behavior', explanation: 'Retries once', why: '', requirementIds: [], exhibits: [] }] } };
    await render();
    const newer = container.querySelector('[data-journal-entry="retry-new"]')!;
    expect(newer.querySelector('[aria-label="Citations"]')?.textContent).toContain('“one retry is enough”');
    expect(newer.querySelector('[aria-label="Citations"]')?.textContent).toContain('Bradley');
    expect(newer.textContent).toContain('Replaces Retry three times');
    const older = container.querySelector('[data-journal-entry="retry-old"]')!;
    expect(older.textContent).toContain('Superseded');
    expect(older.textContent).toContain('Replaced by Retry once');

    await click('§ Retry policy');
    expect(container.querySelector('[aria-label="Inspector views"] [role="tab"][aria-selected="true"]')?.textContent).toMatch(/^Review Guide/u);
  });
});

describe('Inspector guide captures', () => {
  it('requests a capture again when its read was cancelled before it settled', async () => {
    const capture: EvidenceReference = { kind: 'artifact', url: 'drive://workspace/shots/after.webm', hash: `sha256:${'1'.repeat(64)}`, generation: 1, label: 'After', mediaType: 'video/webm' };
    const guide: ChangeGuideView = { projectId: 'project', spaceId: 'space', revision: 1, headCommit: 'b'.repeat(40), baseRef: 'main', baseCommit: 'c'.repeat(40), title: 'Guide', createdAt: date, createdBy: 'author', reviewerStates: [], captures: [capture],
      sections: [{ id: 'section', title: 'Retry policy', kind: 'behavior', explanation: 'Retries once', why: '', requirementIds: [], exhibits: [] }] };
    const signals: AbortSignal[] = [];
    props.onRequestArtifact = (_reference, signal) => {
      if (signal) signals.push(signal);
      const { promise, reject } = Promise.withResolvers<never>();
      signal?.addEventListener('abort', () => reject(new Error('aborted')));
      return promise;
    };
    props.initialView = 'guide';
    props.overview = { ...props.overview, changeGuide: guide };
    await render();
    expect(signals).toHaveLength(1);
    // The Inspector moves to another space and cancels its reads; the same guide stays on screen, so its capture must be read again.
    props.overview = { ...props.overview, spaceId: 'other' };
    await render();
    expect(signals[0]!.aborted).toBe(true);
    expect(signals).toHaveLength(2);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading the capture…');
  });
});

describe('Inspector scripts waiting for approval', () => {
  const waitingLine = () => container.querySelector('[data-waiting-scripts]');

  it('shows no line while no script waits, and names the versions that do', async () => {
    await render();
    expect(waitingLine()).toBeNull();
    props.waitingScripts = [{ scriptId: 'script-7', n: 2, name: 'read-run-log' }];
    await render();
    expect(waitingLine()?.textContent).toContain('1 script waiting for approval');
    expect(waitingLine()?.textContent).toContain('read-run-log v2');
    props.waitingScripts = [{ scriptId: 'script-7', n: 2, name: 'read-run-log' }, { scriptId: 'script-9', n: 1, name: 'seed-db' }];
    await render();
    expect(waitingLine()?.textContent).toContain('2 scripts waiting for approval');
    expect(waitingLine()?.textContent).toContain('read-run-log v2, seed-db v1');
  });

  it('Review scrolls the conversation to the first script\'s approval card, or opens its approval page when the card is not on screen', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, href: 'https://crumbco.gitspace.test/?project=crumb', origin: 'https://crumbco.gitspace.test' });
    props.waitingScripts = [{ scriptId: 'script-7', n: 2, name: 'read-run-log' }];
    await render();
    // Another version's card is not the one waiting.
    const other = document.createElement('section');
    other.setAttribute('data-script-card', 'script-7'); other.setAttribute('data-script-version', '1');
    const card = document.createElement('section');
    card.setAttribute('data-script-card', 'script-7'); card.setAttribute('data-script-version', '2');
    const scrolled = vi.fn();
    card.scrollIntoView = scrolled;
    other.scrollIntoView = () => { throw new Error('Scrolled to another version'); };
    document.body.append(other, card);
    try {
      await click('Review');
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(assign).not.toHaveBeenCalled();
      card.remove();
      await click('Review');
      expect(assign).toHaveBeenCalledTimes(1);
      expect(String(assign.mock.calls[0]?.[0])).toBe('https://crumbco.gitspace.test/approve/script-7/2');
    } finally { other.remove(); card.remove(); }
  });
});
