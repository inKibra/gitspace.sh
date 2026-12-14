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
const page = (whose: SkillListScope, update: SkillsPageProps['update']) => <Toasts><SkillsPage kicker="Crumb & Co" whose={whose} projects={[{ id: 'project-a', name: 'GitSpace' }]} skills={whose === 'team' ? team : personal} update={update} /></Toasts>;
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

/** Each row's switch, and its access button. */
function shown() {
  return {
    switches: [...container.querySelectorAll('[role="switch"]')],
    access: [...container.querySelectorAll('button')].filter((button) => button.textContent === 'Manage access').map((button) => button.textContent),
  };
}
/** Opens the first skill's access dialog; answers the matrix's switches. */
async function openAccess() {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Manage access');
  if (!button) throw new Error('Missing button: Manage access');
  await act(() => button.click());
  const dialog = document.querySelector('[role="dialog"]');
  if (!dialog) throw new Error('Missing access dialog');
  return { switches: [...dialog.querySelectorAll('[role="switch"]')] };
}

describe('SkillsPage', () => {
  it('renders the durable default GitSpace skill catalog', () => {
    const html = renderToStaticMarkup(page('team', unused));
    expect(html).toContain('review-guide-narrator');
    expect(html).toContain('workspace-services');
    expect(html).toContain('space-artifacts');
    expect(html).toContain('integration-code-mode');
    expect(html).not.toContain('Composio');
  });

  it('changes the viewer’s own list on You › Skills', async () => {
    const update = vi.fn(async (_list: SkillListScope, skill: SkillView, changes: Pick<SkillView, 'enabled' | 'scope' | 'exceptions' | 'assignments'>) => ({ ...skill, ...changes, revision: skill.revision + 1 }));
    await act(() => root.render(page('personal', update)));
    expect(container.textContent).toContain('Your own skills');
    const own = shown();
    expect(own.access).toEqual(personal.map(() => 'Manage access'));
    await act(() => own.switches[0]!.closest('div')!.click());
    expect(update).toHaveBeenCalledWith('personal', personal[0], { enabled: true, scope: personal[0]!.scope, exceptions: [], assignments: [] });
  });

  it('changes the team’s list on Team › Skills', async () => {
    const update = vi.fn(async (_list: SkillListScope, skill: SkillView, changes: Pick<SkillView, 'enabled' | 'scope' | 'exceptions' | 'assignments'>) => ({ ...skill, ...changes, revision: skill.revision + 1 }));
    await act(() => root.render(page('team', update)));
    expect(container.textContent).toContain('The team’s skill library');
    const view = shown();
    await act(() => view.switches[0]!.closest('div')!.click());
    expect(update).toHaveBeenCalledWith('team', team[0], { enabled: false, scope: team[0]!.scope, exceptions: [], assignments: [] });
    const access = await openAccess();
    expect(access.switches.length).toBe(2);
  });
});
