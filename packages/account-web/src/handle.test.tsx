// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verticalSliceFixture } from './App.js';
import type { SidebarWorkspace } from './AppSidebar.js';
import { GitSpaceShell, type GitSpaceShellProps, type WorkspaceView } from './GitSpaceShell.js';
import { HandleChips, HandleContext, HandleMenu, type HandleApi } from './handle.js';
import { FilterBar } from './sidebar/FilterBar.js';
import { matches, rowItem } from './sidebar/rows.js';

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
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NAMES: Readonly<Record<string, string>> = { 'principal-rina': 'Rina Okafor', 'principal-theo': 'Theo Lind' };
function api(principalId: string, calls: Partial<Pick<HandleApi, 'claim' | 'release'>> = {}): HandleApi {
  return {
    principalId,
    viewerName: NAMES[principalId] ?? null,
    nameOf: (id) => id === principalId ? 'You' : NAMES[id] ?? 'Someone',
    sponsors: new Map(),
    mayAssign: () => true,
    claim: calls.claim ?? (async () => [principalId]),
    release: calls.release ?? (async () => []),
  };
}

const [open] = verticalSliceFixture.workspaces as [WorkspaceView];
const props: GitSpaceShellProps = { ...verticalSliceFixture, workspace: open, workspaces: [open] };
// The workspace header; the sidebar's rows show chips too.
const header = () => container.querySelector<HTMLElement>('nav[aria-label="Location"]')!;
const item = (label: string) => document.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${label}"]`);

async function renderHeader(handle: HandleApi, holders: readonly string[], role = DEFAULT_PROJECT_ROLES.contributor): Promise<void> {
  await act(() => root.render(<HandleContext.Provider value={handle}>
    <GitSpaceShell {...props} handle={<HandleMenu projectName="Crumb" workspaceId={open.id} workspaceName={open.name} holders={holders} role={role} />} />
  </HandleContext.Provider>));
}

it('shows the holders by name, and a free workspace as Free · claim it', async () => {
  await act(() => root.render(<HandleContext.Provider value={api('principal-me')}>
    <HandleChips holders={['principal-rina', 'principal-theo']} label />
    <HandleChips holders={[]} label />
  </HandleContext.Provider>));
  expect(container.querySelector('[data-handle-holders]')?.getAttribute('data-handle-holders')).toBe('principal-rina,principal-theo');
  expect(container.textContent).toContain('RO');
  expect(container.textContent).toContain('Rina Okafor, Theo Lind hold it');
  expect(container.querySelector('[data-handle-free]')?.textContent).toBe('Free · claim it');
});

it('claims a free workspace from the header menu, then lets go of it', async () => {
  const claim = vi.fn(async () => ['principal-me']);
  const release = vi.fn(async () => []);
  await renderHeader(api('principal-me', { claim, release }), []);
  expect(header().querySelector('[data-handle-free]')?.textContent).toBe('Free · claim it');
  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());
  expect(document.body.textContent).toContain('Handle · free');
  await act(async () => item('Claim the handle')!.click());
  expect(claim).toHaveBeenCalledWith(open.id);
  expect(header().querySelector('[data-handle-holders]')?.getAttribute('data-handle-holders')).toBe('principal-me');
  expect(header().textContent).toContain('You hold it');
  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());
  expect(item('Claim the handle')).toBeNull();
  await act(async () => item('Let go of the handle')!.click());
  expect(release).toHaveBeenCalledWith(open.id);
  expect(header().querySelector('[data-handle-free]')).not.toBeNull();
});

it('a Viewer sees Claim disabled with why; a held workspace names its holder', async () => {
  const claim = vi.fn(async () => ['principal-me']);
  await renderHeader(api('principal-me', { claim }), [], DEFAULT_PROJECT_ROLES.viewer);
  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());
  expect(item('Claim the handle')?.getAttribute('aria-disabled')).toBe('true');
  expect(document.body.textContent).toContain('Your project role in Crumb (Viewer) can\'t claim workspaces');
  await act(async () => item('Claim the handle')!.click());
  expect(claim).not.toHaveBeenCalled();
  await renderHeader(api('principal-me', { claim }), ['principal-rina']);
  expect(document.body.textContent).toContain(`Rina Okafor holds ${open.name}: ask for the handle`);
});

it('Mine keeps the workspaces the viewer holds and Free those no one holds, with their counts', async () => {
  const workspace = (id: string, handleHolders: readonly string[]): SidebarWorkspace => ({ id, projectId: 'project-a', name: id, branch: id, closedAt: null, summary: { closedAt: null, holder: { kind: 'cloud' }, handleHolders } });
  const items = [workspace('mine', ['principal-me', 'principal-rina']), workspace('theirs', ['principal-rina']), workspace('free', [])].map((entry) => rowItem(entry, undefined, api('principal-me')));
  expect(items.filter((entry) => matches(entry, 'mine')).map((entry) => entry.id)).toEqual(['mine']);
  expect(items.filter((entry) => matches(entry, 'free')).map((entry) => entry.id)).toEqual(['free']);
  const onFilter = vi.fn();
  await act(() => root.render(<FilterBar projects={[{ id: 'project-a', name: 'A' }]} items={items} everyItem={items} filter="all" onFilter={onFilter} groupBy="project" onGroupBy={() => undefined} picked={[]} onPick={() => undefined} inline={false} resting={false} />));
  const button = (label: string) => Array.from(container.querySelectorAll('button')).find((candidate) => candidate.textContent?.startsWith(label));
  expect(button('Mine')?.textContent).toBe('Mine1');
  expect(button('Free')?.textContent).toBe('Free1');
  await act(() => button('Free')!.click());
  expect(onFilter).toHaveBeenCalledWith('free');
});
