// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { CreateWorkspaceDialog, type CreateWorkspaceInput, type ProjectLifecycleView } from './GitSpaceShell.js';

vi.mock('./rpc-client.js', () => ({ rpcClient: {} }));

const two: ProjectLifecycleView['repositories'] = [
  { id: 'origin', url: 'https://github.com/acme/storefront', path: '.', baseBranch: 'main' },
  { id: 'payments', url: 'https://github.com/acme/payments-api.git', path: '.', baseBranch: 'main' },
];
const one: ProjectLifecycleView['repositories'] = [two[0]!];

let root: Root;
let container: HTMLDivElement;
let onSubmit: Mock<(input: CreateWorkspaceInput) => Promise<void>>;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  onSubmit = vi.fn(async () => undefined);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

const extra = () => document.body.querySelector<HTMLButtonElement>('[aria-controls="create-workspace-extra"]')!;
/** With everything under "Extra" in sight. */
async function render(repositories: ProjectLifecycleView['repositories'], error: string | null = null) {
  await act(() => root.render(<CreateWorkspaceDialog projectId="alpha" repositories={repositories} workspaces={[]} pending={false} error={error} onOpenChange={vi.fn()} onSubmit={onSubmit} />));
  if (extra().getAttribute('aria-expanded') === 'false') await act(() => extra().click());
}
const checkbox = (label: string) => document.body.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${label}"]`);
const createButton = () => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === 'Create workspace')!;
const checklist = () => document.body.querySelector<HTMLElement>('section[aria-label="Repositories"]');
async function fill() {
  const inputs = document.body.querySelectorAll<HTMLInputElement>('#create-workspace-form input');
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(() => {
    for (const [index, value] of ['checkout-flow', 'feature/checkout-flow'].entries()) {
      setValue.call(inputs[index], value);
      inputs[index]!.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}
const submit = () => act(() => { document.body.querySelector<HTMLFormElement>('#create-workspace-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
async function sourceOptions() {
  await act(() => document.body.querySelector<HTMLElement>('[aria-label="Source"]')!.click());
  return [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
}

it('shows no repository checklist for a project of one repository and sends no selection', async () => {
  await render(one);
  expect(checklist()).toBeNull();
  expect(checkbox('origin')).toBeNull();
  await fill();
  await submit();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('repositories');
});

it('lists every repository of a two-repository project, checked, with the folder each gets', async () => {
  await render(two);
  expect(checkbox('origin')?.getAttribute('aria-checked')).toBe('true');
  expect(checkbox('payments')?.getAttribute('aria-checked')).toBe('true');
  const text = checklist()!.textContent;
  expect(text).toContain('In storefront/');
  expect(text).toContain('In payments-api/');
  // One left checked sits at the workspace root.
  await act(() => checkbox('payments')!.click());
  expect(checklist()!.textContent).toContain('At the workspace root');
  expect(checklist()!.textContent).toContain('Not checked out');
});

it('disables Create workspace when no repository is checked', async () => {
  await render(two);
  await fill();
  await act(() => checkbox('origin')!.click());
  await act(() => checkbox('payments')!.click());
  expect(createButton().disabled).toBe(true);
  expect(checklist()!.textContent).toContain('Choose at least one repository.');
  await submit();
  expect(onSubmit).not.toHaveBeenCalled();
});

it('sends the checked repositories', async () => {
  await render(two);
  await fill();
  await submit();
  expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'alpha', repositories: ['origin', 'payments'] }));
  await act(() => checkbox('origin')!.click());
  await submit();
  expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ repositories: ['payments'] }));
});

it('disables pull request, tag and commit sources while several repositories are checked, and says why', async () => {
  await render(two);
  expect(document.body.textContent).toContain('Pull request, tag and commit sources name one repository’s object');
  const options = await sourceOptions();
  const disabled = options.filter((option) => option.getAttribute('aria-disabled') === 'true' || option.hasAttribute('data-disabled')).map((option) => option.textContent);
  expect(disabled).toEqual(['Pull request', 'Tag', 'Commit']);
  await act(() => options.find((option) => option.textContent === 'Base branch')!.click());
  await act(() => checkbox('payments')!.click());
  expect(document.body.textContent).not.toContain('Pull request, tag and commit sources name one repository’s object');
  // One repository: a commit is allowed; checking a second then blocks creating from it.
  await act(async () => (await sourceOptions()).find((option) => option.textContent === 'Commit')!.click());
  await fill();
  expect(createButton().disabled).toBe(false);
  await act(() => checkbox('payments')!.click());
  expect(createButton().disabled).toBe(true);
});

it('creates from what the person wants alone, on a branch no other workspace has', async () => {
  const taken = { id: 'loaves', projectId: 'alpha', name: 'Loaves', branch: 'every-tenth-loaf-is-free', closedAt: null, holder: { kind: 'unknown' as const } };
  await act(() => root.render(<CreateWorkspaceDialog projectId="alpha" repositories={two} workspaces={[taken]} pending={false} error={null} onOpenChange={vi.fn()} onSubmit={onSubmit} />));
  expect(createButton().disabled).toBe(true);
  const box = document.body.querySelector<HTMLTextAreaElement>('#create-workspace-prompt')!, words = 'Every tenth loaf is free. Show people how many stamps they have.';
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, words);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(extra().textContent).toBe('ExtraPlan · from the base branch · 2 repositories · every-tenth-loaf-is-free-2');
  await submit();
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ projectId: 'alpha', name: 'Every tenth loaf is free', branch: 'every-tenth-loaf-is-free-2', phase: 'plan', sourceKind: 'base', sourceRef: '', dependsOn: [], repositories: ['origin', 'payments'], prompt: words });
});

it('shows the server’s refusal as it is', async () => {
  const refusal = 'Create workspace: docs is not a repository of the project; it has origin, payments';
  await render(two, refusal);
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe(refusal);
});
