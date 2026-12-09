// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GITSPACE_SKILLS, type SkillListScope, type SkillView } from '@gitspace/protocol/skills-contract';
import { SkillsPage, type SkillsPageProps } from './SkillsPage.js';
import { Toasts } from './toasts.js';

const team = DEFAULT_GITSPACE_SKILLS.map((skill) => ({ ...skill, revision: 1 }));
const personal = team.map((skill) => ({ ...skill, enabled: false }));
const REFUSAL = 'Your team role (Member) can\'t manage team plugins and skills';
const page = (teamRefusal: string | null, update: SkillsPageProps['update']) => <Toasts><SkillsPage kicker="Crumb & Co" projects={[{ id: 'project-a', name: 'GitSpace' }]} skills={{ team, personal }} teamRefusal={teamRefusal} update={update} /></Toasts>;
const unused: SkillsPageProps['update'] = async () => { throw new Error('not called'); };

let container: HTMLDivElement;
let root: Root;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  window.history.replaceState(null, '', '/settings?page=skills');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function tab(label: 'Team' | 'Yours') {
  const target = container.querySelector(`#skill-scope-tab-${label === 'Team' ? 0 : 1}`);
  if (!(target instanceof HTMLElement)) throw new Error(`Missing tab: ${label}`);
  await act(() => target.click());
}
/** Whose list is shown, its sentence, each row's owner badge and switch, and each row's access button. */
function shown() {
  const owner = container.querySelector('[data-skills-owner]');
  const footers = [...container.querySelectorAll('button')].filter((button) => button.textContent === 'View access' || button.textContent === 'Manage access').map((element) => element.closest('[data-slot="card-footer"]') ?? element.parentElement);
  return {
    whose: owner?.getAttribute('data-skills-owner'), sentence: owner?.textContent,
    badges: footers.map((footer) => footer?.firstElementChild?.textContent),
    switches: [...container.querySelectorAll('[role="switch"]')],
    access: [...container.querySelectorAll('button')].filter((button) => button.textContent === 'View access' || button.textContent === 'Manage access').map((button) => button.textContent),
    states: footers.map((footer) => footer?.lastElementChild?.textContent),
  };
}
/** Opens the first skill's access dialog by its button's text; answers the matrix's switches and its first row's cells. */
async function openAccess(label: 'View access' | 'Manage access') {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`Missing button: ${label}`);
  await act(() => button.click());
  const dialog = document.querySelector('[role="dialog"]');
  if (!dialog) throw new Error('Missing access dialog');
  return { switches: [...dialog.querySelectorAll('[role="switch"]')], cells: [...dialog.querySelectorAll('tbody tr:first-child td')].map((cell) => cell.textContent) };
}

describe('SkillsPage', () => {
  it('renders the durable default GitSpace skill catalog', () => {
    const html = renderToStaticMarkup(page(null, unused));
    expect(html).toContain('review-guide-narrator');
    expect(html).toContain('workspace-services');
    expect(html).toContain('space-artifacts');
    expect(html).toContain('integration-code-mode');
    expect(html).not.toContain('Composio');
  });

  it('shows a Member the team\'s skills read-only with the refusal, and their own to change', async () => {
    const update = vi.fn(async (_list: SkillListScope, skill: SkillView, changes: Pick<SkillView, 'enabled' | 'scope' | 'exceptions' | 'assignments'>) => ({ ...skill, ...changes, revision: skill.revision + 1 }));
    await act(() => root.render(page(REFUSAL, update)));
    expect(shown().whose).toBe('personal');
    await tab('Team');
    const teamView = shown();
    expect(teamView.whose).toBe('team');
    expect(teamView.sentence).toBe(`${REFUSAL}: Owners and Admins turn the team’s skills on and off. Under Yours, turn one on for turns you start and workspaces you hold.`);
    expect(teamView.badges).toEqual(team.map(() => 'Team'));
    expect(teamView.access).toEqual(team.map(() => 'View access'));
    // On and off show as text: a Member gets no switch on the team's side.
    expect(teamView.switches).toEqual([]);
    expect(teamView.badges.length).toBe(team.length);
    for (const [index, skill] of team.entries()) expect(teamView.states[index]).toBe(skill.enabled ? 'On' : 'Off');
    expect(update).not.toHaveBeenCalled();
    // The project matrix reads as text: no switches and no Use default.
    const access = await openAccess('View access');
    expect(access.switches).toEqual([]);
    const first = team[0]!;
    expect(access.cells).toEqual(['GitSpaceInherited default', first.scope === 'project' || first.scope === 'all' ? 'On' : 'Off', first.scope === 'workspaces' || first.scope === 'all' ? 'On' : 'Off']);
    const close = [...document.querySelectorAll('[role="dialog"] button')].find((candidate) => candidate.textContent === 'Done');
    if (!(close instanceof HTMLElement)) throw new Error('Missing Done');
    await act(() => close.click());
    await tab('Yours');
    const own = shown();
    expect(own.badges).toEqual(personal.map(() => 'Yours'));
    expect(own.access).toEqual(personal.map(() => 'Manage access'));
    await act(() => own.switches[0]!.closest('div')!.click());
    expect(update).toHaveBeenCalledWith('personal', personal[0], { enabled: true, scope: personal[0]!.scope, exceptions: [], assignments: [] });
  });

  it('opens an Owner or Admin on the team\'s skills, each row badged Team, and changes the team\'s list', async () => {
    const update = vi.fn(async (_list: SkillListScope, skill: SkillView, changes: Pick<SkillView, 'enabled' | 'scope' | 'exceptions' | 'assignments'>) => ({ ...skill, ...changes, revision: skill.revision + 1 }));
    await act(() => root.render(page(null, update)));
    const view = shown();
    expect(view.whose).toBe('team');
    expect(view.sentence).toBe('The team’s skills: on in every workspace where their projects turn them on, for every turn, automations included.');
    expect(view.badges).toEqual(team.map(() => 'Team'));
    await act(() => view.switches[0]!.closest('div')!.click());
    expect(update).toHaveBeenCalledWith('team', team[0], { enabled: false, scope: team[0]!.scope, exceptions: [], assignments: [] });
    const access = await openAccess('Manage access');
    expect(access.switches.length).toBe(2);
  });
});
