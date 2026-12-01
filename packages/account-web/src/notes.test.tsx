// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES, type ProjectRole } from '@gitspace/protocol/teams';
import type { WorkspaceNote } from '@gitspace/protocol/rpc-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HandleContext, type HandleApi } from './handle.js';
import type * as HandleModule from './handle.js';
import { LiveNotes } from './notes.js';
import { StackToasts } from './sidebar/stack-toast.js';
import { workspaceStatuses } from './workspace-statuses.js';

const calls = vi.hoisted(() => ({ list: vi.fn(), add: vi.fn(), edit: vi.fn(), delete: vi.fn(), send: vi.fn(), dismiss: vi.fn() }));
const viewerRole = vi.hoisted((): { current: ProjectRole | undefined } => ({ current: undefined }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { workspace: { notes: calls } } }));
vi.mock('./handle.js', async (original) => ({ ...await original<typeof HandleModule>(), useViewerProjectRole: () => viewerRole.current }));

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  viewerRole.current = undefined;
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NAMES: Readonly<Record<string, string>> = { 'principal-maya': 'Maya Ito', 'principal-jules': 'Jules Park', 'principal-theo': 'Theo Lind' };
const handleApi = (principalId: string): HandleApi => ({
  principalId, nameOf: (id) => id === principalId ? 'You' : NAMES[id] ?? 'Someone', sponsors: new Map(), mayAssign: () => true, claim: async () => [principalId], release: async () => [],
});
const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
const julesNote = (state: WorkspaceNote['state'] = 'open', decidedBy: string | null = null): WorkspaceNote => ({
  noteId: 'note-1', author: 'principal-jules', via: null, text: 'Use the slot holds table', anchor: null, createdAt: '2026-12-01T00:00:00.000Z', editedAt: null, state, decidedBy, decidedAt: decidedBy ? '2026-12-01T00:05:00.000Z' : null,
});
const listed = (notes: readonly WorkspaceNote[]) => ({ status: 'ok' as const, value: { notes } });
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const textButton = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === text);

async function render(viewer: string, holders: readonly string[]): Promise<void> {
  workspaceStatuses.receive({ type: 'status', projectId: 'p-crumb', workspaceId: 'w-holds', status: idle, ...(holders.length ? { holders: [...holders] } : {}) });
  await act(() => root.render(<HandleContext.Provider value={handleApi(viewer)}><StackToasts>
    <LiveNotes projectId="p-crumb" workspaceId="w-holds" archived={false} />
  </StackToasts></HandleContext.Provider>));
}
const click = (target: HTMLElement | null | undefined) => act(async () => { target?.click(); });

it('lets someone without the handle leave a note for its holder, then edit or delete only their own', async () => {
  const theoNote: WorkspaceNote = { ...julesNote(), noteId: 'note-0', author: 'principal-theo', text: 'Check the cache' };
  calls.list.mockResolvedValueOnce(listed([theoNote]));
  await render('principal-jules', ['principal-maya']);
  const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="New note"]');
  expect(box?.placeholder).toBe('Leave a note for Maya Ito…');
  expect(document.querySelector('[data-notes]')?.textContent).toContain('a holder sends or dismisses them');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(box, 'Use the slot holds table');
    box?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  calls.add.mockResolvedValueOnce({ status: 'ok', value: julesNote() });
  calls.list.mockResolvedValue(listed([theoNote, julesNote()]));
  await click(textButton('Leave note'));
  expect(calls.add).toHaveBeenCalledWith({ workspaceId: 'w-holds', text: 'Use the slot holds table' });
  expect(document.querySelector('[data-note="note-1"]')?.textContent).toContain('You · Use the slot holds table');
  expect(button('Edit your note')).not.toBeNull();
  expect(button('Delete your note')).not.toBeNull();
  // Someone else's note is a holder's to send or dismiss, and neither is theirs to edit.
  expect(document.querySelector('[data-note="note-0"]')?.textContent).toContain('Theo Lind · Check the cache');
  expect(document.querySelectorAll('button[aria-label="Edit your note"]')).toHaveLength(1);
  expect(button('Send Theo’s note to the agent')).toBeNull();
  expect(button('Dismiss Theo’s note')).toBeNull();
});

it('a holder sends or dismisses someone else\'s note, and Past notes says who did', async () => {
  calls.list.mockResolvedValue(listed([julesNote()]));
  await render('principal-maya', ['principal-maya']);
  expect(document.querySelector('[data-notes]')?.textContent).toContain('send or dismiss');
  expect(document.querySelector('textarea[aria-label="New note"]')).toBeNull();
  expect(button('Edit your note')).toBeNull();
  expect(button('Delete Jules’s note')).toBeNull();
  calls.send.mockResolvedValueOnce({ status: 'ok', value: julesNote('sent', 'principal-maya') });
  calls.list.mockResolvedValue(listed([julesNote('sent', 'principal-maya')]));
  await click(button('Send Jules’s note to the agent'));
  expect(calls.send).toHaveBeenCalledWith({ workspaceId: 'w-holds', noteId: 'note-1', requestId: expect.any(String) });
  expect(document.querySelector('[data-notes]')?.textContent).toContain('No open notes');
  await click(document.querySelector<HTMLButtonElement>('[data-past-toggle]'));
  expect(document.querySelector('[data-past-note="note-1"]')?.textContent).toBe('Jules Park · Use the slot holds tableSent by you');
});

it('a holder dismisses a note, and a Lead may delete anyone\'s; a holder with no notes sees no panel', async () => {
  viewerRole.current = DEFAULT_PROJECT_ROLES.lead;
  calls.list.mockResolvedValue(listed([julesNote()]));
  await render('principal-maya', ['principal-maya']);
  expect(button('Delete Jules’s note')).not.toBeNull();
  calls.dismiss.mockResolvedValueOnce({ status: 'ok', value: julesNote('dismissed', 'principal-maya') });
  calls.list.mockResolvedValue(listed([julesNote('dismissed', 'principal-maya')]));
  await click(button('Dismiss Jules’s note'));
  expect(calls.dismiss).toHaveBeenCalledWith({ workspaceId: 'w-holds', noteId: 'note-1' });
  await click(document.querySelector<HTMLButtonElement>('[data-past-toggle]'));
  expect(document.querySelector('[data-past-note="note-1"]')?.textContent).toContain('Dismissed by you');
  calls.delete.mockResolvedValueOnce({ status: 'ok', value: { noteId: 'note-1' } });
  calls.list.mockResolvedValue(listed([]));
  await click(button('Delete Jules’s note'));
  expect(calls.delete).toHaveBeenCalledWith({ workspaceId: 'w-holds', noteId: 'note-1' });
  expect(document.querySelector('[data-notes]')).toBeNull();
});
