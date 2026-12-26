// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import type { PersonView, ProjectMember, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import type { ProjectLifecycleView } from '../GitSpaceShell.js';
import { Toasts } from '../toasts.js';
import type { MembersViewer, ProjectMembersApi } from './members.js';
import { ProjectSettingsPage } from './project.js';

const stamp = '2026-11-02T00:00:00.000Z';
const alpha: ProjectLifecycleView = { id: 'alpha', name: 'Alpha', lifecycle: 'active', repositoryReference: null, baseBranch: 'main', role: null, source: null, revision: 1, remote: null, archivedAt: null, updatedAt: new Date(stamp) };
const roles: ProjectRoleView[] = Object.values(DEFAULT_PROJECT_ROLES).map((role) => ({ roleId: role.id, name: role.name, description: role.description, fixed: role.fixed, custom: role.custom, allowed: [...role.allowed], holders: 0 }));
function member(principalId: string, displayName: string, accountRole: ProjectMember['accountRole'], roleId: string, joinedVia: ProjectMember['joinedVia'] = 'direct'): ProjectMember {
  return { principalId, displayName, accountRole, roleId, role: roles.find((role) => role.roleId === roleId)!.name, joinedVia, addedBy: null, addedAt: joinedVia === 'owner' ? null : stamp };
}
function person(principalId: string, displayName: string, accountRole: PersonView['accountRole']): PersonView {
  return { principalId, kind: 'person', displayName, email: `${principalId}@example.test`, accountRole, status: 'active', createdAt: stamp, passkeys: 1, lastPasskeyUse: null, bot: null };
}
const members: ProjectMember[] = [
  member('p-owner', 'Orla Owner', 'owner', 'lead', 'owner'),
  member('p-admin', 'Ada Admin', 'admin', 'engineer'),
  member('p-lead', 'Lee Lead', 'member', 'lead'),
  member('p-eng', 'Eli Engineer', 'member', 'engineer'),
  member('p-con', 'Cam Contributor', 'member', 'contributor'),
];
const people: PersonView[] = [person('p-owner', 'Orla Owner', 'owner'), person('p-admin', 'Ada Admin', 'admin'), person('p-lead', 'Lee Lead', 'member'), person('p-eng', 'Eli Engineer', 'member'), person('p-con', 'Cam Contributor', 'member'), person('p-new', 'Nia New', 'member')];

let root: Root;
let container: HTMLDivElement;
let api: { [K in keyof ProjectMembersApi]: Mock<ProjectMembersApi[K]> };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  api = {
    members: vi.fn(async () => members), people: vi.fn(async () => people), roles: vi.fn(async () => roles),
    add: vi.fn(async () => undefined), setRole: vi.fn(async () => undefined), remove: vi.fn(async () => undefined), join: vi.fn(async () => undefined),
  };
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const onOpen = vi.fn();
async function open(viewer: MembersViewer, options: { projects?: ProjectLifecycleView[]; joinable?: { projectId: string; name: string; memberCount: number }[] } = {}) {
  await act(() => root.render(<Toasts><ProjectSettingsPage projects={options.projects ?? [alpha]} loading={false} projectId="alpha" page="members" atMenu={false} operations={[]} machines={[]}
    surfaces={{ plugins: null, secrets: null, contacts: null, environment: null, automations: null }} members={{ viewer, api }} joinable={options.joinable ?? []} onOpen={onOpen} onBack={vi.fn()} /></Toasts>));
  await act(async () => { await Promise.resolve(); });
}
const byLabel = (label: string) => document.body.querySelector<HTMLElement>(`[aria-label="${label}"]`);
/** The last button with `text`: an open dialog's, after the page's. */
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].findLast((candidate) => candidate.textContent === text);
async function pick(label: string, option: string) {
  await act(() => byLabel(label)!.click());
  await act(() => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].findLast((entry) => entry.textContent === option)!.click());
}
const disabled = (element: HTMLElement | null) => element !== null && (element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true' || element.hasAttribute('data-disabled'));

it('lets a Lead add a member, change a member’s role and remove one', async () => {
  await open({ principalId: 'p-lead', accountRole: 'member' });
  await vi.waitFor(() => expect(byLabel('Project role for Eli Engineer')).not.toBeNull());
  await act(() => button('Add member')!.click());
  await pick('Person', 'Nia New · Member');
  await act(() => button('Add member')!.click());
  expect(api.add).toHaveBeenCalledWith('alpha', 'p-new', 'contributor');
  await pick('Project role for Eli Engineer', 'Viewer');
  expect(document.body.querySelector('[data-flow="change-role"]')?.textContent).toContain('Engineer → Viewer');
  await act(() => button('Change role')!.click());
  expect(api.setRole).toHaveBeenCalledWith('alpha', 'p-eng', 'viewer');
  await act(() => byLabel('Remove Cam Contributor from Alpha')!.click());
  await act(() => button('Remove from Alpha')!.click());
  expect(api.remove).toHaveBeenCalledWith('alpha', 'p-con');
});

it('keeps a Lead from changing an Admin’s or an Owner’s project role', async () => {
  await open({ principalId: 'p-lead', accountRole: 'member' });
  await vi.waitFor(() => expect(byLabel('Project role for Ada Admin')).not.toBeNull());
  expect(disabled(byLabel('Project role for Ada Admin'))).toBe(true);
  expect(disabled(byLabel('Remove Ada Admin from Alpha'))).toBe(true);
  expect(document.body.querySelector('[data-refused]')?.getAttribute('data-refused')).toBe('Ada Admin is an Admin: a Lead can\'t change an Admin’s project role');
  expect(byLabel('Project role for Orla Owner')).toBeNull();
  expect(byLabel('Remove Orla Owner from Alpha')).toBeNull();
  expect(disabled(byLabel('Project role for Eli Engineer'))).toBe(false);
});

it('shows a Member the members read-only, naming their project role', async () => {
  await open({ principalId: 'p-con', accountRole: 'member' });
  await vi.waitFor(() => expect(document.body.querySelector('[data-read-only]')?.textContent).toBe('Your project role here is Contributor. Your project role in Alpha (Contributor) can\'t manage members.'));
  expect(byLabel('Project role for Eli Engineer')).toBeNull();
  expect(byLabel('Remove Eli Engineer from Alpha')).toBeNull();
  expect(disabled(button('Add member') ?? null)).toBe(true);
});

it('offers an Admin outside the project Join project, which joins it as Lead', async () => {
  await open({ principalId: 'p-admin', accountRole: 'admin' }, { projects: [], joinable: [{ projectId: 'alpha', name: 'Alpha', memberCount: 4 }] });
  expect(api.members).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('4 members');
  await act(() => button('Join project')!.click());
  await act(() => button('Join as Lead')!.click());
  expect(api.join).toHaveBeenCalledWith('alpha');
  expect(onOpen).toHaveBeenCalledWith('alpha', 'members');
});
