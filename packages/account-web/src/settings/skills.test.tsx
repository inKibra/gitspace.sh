// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import type { LibrarySkill, SkillListScope, SkillSwitches } from '@gitspace/protocol/skills-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import { skillName } from './skill-flows.js';
import { SkillsSettings } from './skills.js';

const rpc = vi.hoisted(() => ({ library: vi.fn(), read: vi.fn(), create: vi.fn(), edit: vi.fn(), configure: vi.fn(), assign: vi.fn(), remove: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { skills: { library: rpc.library, read: rpc.read, create: rpc.create, edit: rpc.edit, configure: rpc.configure, assign: rpc.assign, delete: rpc.remove } } }));
const session = vi.hoisted(() => ({ led: ['riverbend'] }));
vi.mock('../SynchronizationProvider.js', () => ({
  useViewer: () => null,
  useAccountDirectorySnapshot: () => ({ value: { projects: ['riverbend', 'storefront'].map((id) => ({ id, name: id, viewerRole: { id: 'role', name: 'Role', allowed: session.led.includes(id) ? ['connections.edit'] : [] } })) } }),
}));

const ok = <T,>(value: T) => ({ status: 'ok' as const, value });
const refused = (error: Error) => ({ status: 'error' as const, error });
const ALL: SkillSwitches = { projectSpaceEnabled: true, workspacesEnabled: true };
const OFF: SkillSwitches = { projectSpaceEnabled: false, workspacesEnabled: false };
const builtIn = (id: string, more: Partial<LibrarySkill> = {}): LibrarySkill => ({ id, description: `What agents read about ${id}.`, source: 'gitspace', enabled: true, standard: ALL, assignments: [], offered: true, revision: 1, written: null, ...more });
const written = (id: string, by: string, more: Partial<LibrarySkill> = {}): LibrarySkill => ({ ...builtIn(id), description: `When to use ${id}.`, source: 'user', standard: OFF, offered: false, written: { by, at: new Date('2026-12-20T09:00:00Z') }, ...more });

/** The two lists behind the page: a change with a revision that isn't the current one is refused, as the server does. */
let lists: Record<SkillListScope, LibrarySkill[]>;
const change = (list: SkillListScope, id: string, expectedRevision: number, next: (now: LibrarySkill) => LibrarySkill) => {
  const now = lists[list].find((skill) => skill.id === id);
  if (!now || now.revision !== expectedRevision) return refused(rpcErrors.skillConflict({ skillId: id, expected: expectedRevision, actual: now?.revision ?? 0 }));
  const saved = { ...next(now), revision: now.revision + 1 };
  lists[list] = lists[list].map((skill) => skill === now ? saved : skill);
  return ok(saved);
};

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  for (const mock of Object.values(rpc)) mock.mockReset();
  session.led = ['riverbend'];
  lists = {
    team: [builtIn('space-artifacts'), builtIn('gitspace-ui', { enabled: false }), written('recipe-style', 'maya', { assignments: [{ projectId: 'riverbend', ...ALL }] }), written('screen-style', 'theo')],
    personal: [builtIn('space-artifacts', { enabled: false }), builtIn('gitspace-ui', { enabled: false }), written('commit-style', 'mina', { standard: ALL })],
  };
  rpc.library.mockImplementation(async ({ scope }: { scope: SkillListScope }) => ok(lists[scope]));
  rpc.read.mockImplementation(async ({ id }: { id: string }) => ok({ id, text: `# How ${id} goes` }));
  rpc.configure.mockImplementation(async ({ scope, id, expectedRevision, ...reach }: { scope: SkillListScope; id: string; expectedRevision: number } & Pick<LibrarySkill, 'enabled' | 'standard' | 'assignments' | 'offered'>) => change(scope, id, expectedRevision, (now) => ({ ...now, ...reach })));
  rpc.assign.mockImplementation(async ({ projectId, id, expectedRevision, place }: { projectId: string; id: string; expectedRevision: number; place: SkillSwitches | null }) => change('team', id, expectedRevision, (now) => {
    const others = now.assignments.filter((entry) => entry.projectId !== projectId);
    return { ...now, assignments: place === null ? others : [...others, { projectId, ...place }] };
  }));
  rpc.edit.mockImplementation(async ({ scope, id, expectedRevision, description }: { scope: SkillListScope; id: string; expectedRevision: number; description: string }) => change(scope, id, expectedRevision, (now) => ({ ...now, description })));
  rpc.create.mockImplementation(async ({ scope, id, description, standard, assignments }: { scope: SkillListScope } & Pick<LibrarySkill, 'id' | 'description' | 'standard' | 'assignments'>) => {
    const made = written(id, 'mina', { description, standard, assignments });
    lists[scope] = [...lists[scope], made];
    return ok(made);
  });
  rpc.remove.mockImplementation(async ({ scope, id }: { scope: SkillListScope; id: string }) => { lists[scope] = lists[scope].filter((skill) => skill.id !== id); return ok({ id }); });
  window.history.replaceState(null, '', '/settings?page=skills');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 5; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
async function render(role: AccountRole, whose: 'yours' | 'team') {
  await act(() => root.render(<SkillsSettings whose={whose} heading={{ kicker: 'Team', title: 'Skills', description: 'Instructions.' }} projects={[{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'storefront', name: 'Storefront' }]}
    machineViewer={{ principalId: role === 'member' ? 'mina' : 'maya', accountRole: role }} machinePeople={[{ principalId: 'maya', name: 'Maya' }, { principalId: 'mina', name: 'Mina' }]} />));
  await settle();
}
const listed = () => [...container.querySelectorAll('[data-item]')].map((entry) => entry.getAttribute('data-item'));
const row = (id: string) => container.querySelector<HTMLElement>(`[data-item="${id}"]`);
const panel = () => container.querySelector<HTMLElement>('[data-side-panel]');
const dialog = () => document.body.querySelector<HTMLElement>('[data-flow]');
const line = () => container.querySelector('[data-change-line]')?.textContent;
const menus = () => [...panel()?.querySelectorAll('[role="combobox"]') ?? []].map((menu) => menu.getAttribute('aria-label'));
const button = (name: string) => [...document.body.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
async function press(element: Element | null | undefined) {
  if (!(element instanceof HTMLElement)) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
const click = (name: string) => press(button(name));
async function pick(menu: string, option: string, within: ParentNode = document.body) {
  await press(within.querySelector(`[role="combobox"][aria-label="${menu}"]`));
  await press([...document.body.querySelectorAll('[role="option"]')].find((entry) => entry.textContent === option));
}
async function type(label: string, value: string) {
  const field = [...document.body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-flow] input, [data-flow] textarea')].find((entry) => entry.getAttribute('aria-label') === label || entry.closest('label')?.textContent?.startsWith(label) || [...entry.labels ?? []].some((name) => name.textContent?.startsWith(label)));
  if (!field) throw new Error(`No field ${label}`);
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(() => { Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })); });
}
const switchFor = (label: string) => [...container.querySelectorAll<HTMLElement>('[role="switch"]')].find((entry) => document.getElementById(entry.getAttribute('aria-labelledby') ?? '')?.textContent === label);

it('a Member sees one row a skill, whose it is by its heading, and never the team’s that is on nowhere of theirs', async () => {
  session.led = [];
  await render('member', 'yours');
  expect([...container.querySelectorAll('[data-list-group]')].map((entry) => entry.textContent)).toEqual(['Written by you', 'Written by the team', 'Built into GitSpace']);
  expect(listed()).toEqual(['commit-style', 'recipe-style', 'gitspace-ui', 'space-artifacts']);
  expect(row('space-artifacts')?.textContent).toContain('Saves files and proof so people can open them later.');
  await press(row('recipe-style'));
  expect(panel()?.textContent).toContain('On in Riverbend Bakery, turned on by the team.');
  expect(panel()?.textContent).toContain('# How recipe-style goes');
  expect(panel()?.textContent).toContain('Last edited by Maya, ');
  expect(menus()).toEqual([]);
  for (const name of ['Edit…', 'Delete…', 'Turn off everywhere']) expect(button(name), name).toBeUndefined();
});

it('writes a skill of one’s own: saved under a tidy name, on in every project unless chosen otherwise', async () => {
  await render('member', 'yours');
  await click('New skill…');
  await click('Create skill');
  expect(dialog()?.textContent).toContain('Give it a name.');
  await type('Name', 'Commit Style');
  await type('When should an agent use it?', 'When writing a release note.');
  await type('Instructions, in Markdown', '# Say what changed');
  await click('Create skill');
  expect(dialog()?.textContent).toContain('You already have a skill called commit-style.');
  expect(rpc.create).not.toHaveBeenCalled();
  await type('Name', 'Mina’s release notes!');
  expect(dialog()?.textContent).toContain('Saved as minas-release-notes.');
  await click('Create skill');
  expect(rpc.create).toHaveBeenCalledWith({ scope: 'personal', id: 'minas-release-notes', description: 'When writing a release note.', text: '# Say what changed', standard: ALL, assignments: [] });
  expect(line()).toContain('minas-release-notes is on in every project, new ones too.');
  expect(panel()?.getAttribute('data-side-panel')).toBe('minas-release-notes');
  expect(skillName('  Übung & Größe  ')).toBe('bung-gr-e');
});

it('writes a team skill on only where it is chosen, for the agents chosen', async () => {
  await render('admin', 'team');
  await click('New skill');
  await click('For the team…');
  await type('Name', 'space-artifacts');
  await type('When should an agent use it?', 'When taking a photo.');
  await type('Instructions, in Markdown', 'Use daylight.');
  expect(button('Create skill, off for now')).toBeDefined();
  await click('Create skill, off for now');
  expect(dialog()?.textContent).toContain('The team already has a skill called space-artifacts.');
  await type('Name', 'Photo style');
  await press([...dialog()!.querySelectorAll('[aria-label="Projects"] button')].find((chip) => chip.textContent === 'Storefront'));
  await pick('Which agents', 'Workspaces only', dialog()!);
  await click('Create skill');
  expect(rpc.create).toHaveBeenCalledWith(expect.objectContaining({ scope: 'team', id: 'photo-style', standard: OFF, assignments: [{ projectId: 'storefront', projectSpaceEnabled: false, workspacesEnabled: true }] }));
});

it('Owners and Admins set a team skill’s default and each project, and Undo puts back what was there', async () => {
  await render('admin', 'team');
  await press(row('recipe-style'));
  expect(menus()).toEqual(['Default', 'Riverbend Bakery', 'Storefront']);
  await pick('Default', 'Workspaces only', panel()!);
  expect(rpc.configure).toHaveBeenLastCalledWith({ scope: 'team', id: 'recipe-style', expectedRevision: 1, enabled: true, standard: { projectSpaceEnabled: false, workspacesEnabled: true }, assignments: [{ projectId: 'riverbend', ...ALL }], offered: false });
  await pick('Riverbend Bakery', 'Default (Workspaces only)', panel()!);
  expect(rpc.configure).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 2, assignments: [] }));
  await click('Undo');
  expect(rpc.configure).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 3, assignments: [{ projectId: 'riverbend', ...ALL }] }));
  await click('Turn off everywhere');
  expect(panel()?.textContent).toContain('Off everywhere.');
  expect(rpc.configure).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
});

it('a Lead turns a team skill on in their project alone, and does not get to change its text or its default', async () => {
  await render('member', 'yours');
  await press(row('recipe-style'));
  expect(menus()).toEqual(['Riverbend Bakery']);
  await pick('Riverbend Bakery', 'Project agent only', panel()!);
  expect(rpc.assign).toHaveBeenCalledWith({ projectId: 'riverbend', id: 'recipe-style', expectedRevision: 1, place: { projectSpaceEnabled: true, workspacesEnabled: false } });
  expect(rpc.configure).not.toHaveBeenCalled();
  expect(panel()?.textContent).toContain('Owners and Admins can edit this.');
  expect(button('Edit…')).toBeUndefined();
  await click('Turn on a team skill… · 1 off');
  await click('Turn on screen-style in Riverbend Bakery');
  expect(rpc.assign).toHaveBeenLastCalledWith({ projectId: 'riverbend', id: 'screen-style', expectedRevision: 1, place: ALL });
  await click('Done');
  expect(listed()).toContain('screen-style');
});

it('keeps a built-in skill on for one’s own work, whatever the team does, and never offers to change its text', async () => {
  await render('member', 'yours');
  await press(row('gitspace-ui'));
  expect(panel()?.textContent).toContain('Built in. Its text can’t be changed.');
  expect(switchFor('Also offered to your MCP clients (Claude, ChatGPT)')).toBeUndefined();
  await press(switchFor('Keep it on for my work'));
  expect(rpc.configure).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'personal', id: 'gitspace-ui', enabled: true }));
  expect(line()).toContain('gitspace-ui stays on for your work, whatever the team does.');
  await press(switchFor('Also offered to your MCP clients (Claude, ChatGPT)'));
  expect(rpc.configure).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'personal', id: 'gitspace-ui', offered: false }));
  expect(button('Edit…')).toBeUndefined();
});

it('edits, copies and deletes a skill one wrote', async () => {
  await render('member', 'yours');
  await press(row('commit-style'));
  await click('Edit…');
  await type('When should an agent use it?', '  ');
  await click('Save skill');
  expect(dialog()?.textContent).toContain('Say when an agent should use it.');
  await type('When should an agent use it?', 'When committing.');
  await click('Save skill');
  expect(rpc.edit).toHaveBeenCalledWith({ scope: 'personal', id: 'commit-style', expectedRevision: 1, description: 'When committing.', text: '# How commit-style goes' });
  expect(dialog()).toBeNull();
  await click('Duplicate…');
  await click('Create skill, off for now');
  expect(rpc.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'commit-style-copy', standard: OFF, assignments: [] }));
  await click('Delete…');
  expect(rpc.remove).not.toHaveBeenCalled();
  await click('Delete skill');
  expect(rpc.remove).toHaveBeenCalledWith({ scope: 'personal', id: 'commit-style-copy', expectedRevision: 1 });
  expect(listed()).not.toContain('commit-style-copy');
});

it('on an Owner’s own page says what comes from the team, and leads there to change it', async () => {
  await render('owner', 'yours');
  expect(listed()).toEqual(['commit-style', 'gitspace-ui', 'space-artifacts']);
  expect(row('space-artifacts')?.textContent).toContain('From the team');
  await press(row('space-artifacts'));
  await click('Change it for the team');
  expect(new URLSearchParams(window.location.search).get('page')).toBe('skills');
  expect(new URLSearchParams(window.location.search).get('item')).toBe('space-artifacts');
});
