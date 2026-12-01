// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import type { PersonalSecret } from '@gitspace/protocol/rpc-contract';
import { Toasts } from '../toasts.js';
import { PersonalSecretsPage, type PersonalSecretsApi } from './my-secrets.js';

vi.mock('../rpc-client.js', () => ({ rpcClient: {} }));

const stamp = '2026-11-20T09:00:00.000Z';
const bound: PersonalSecret['bound'] = { accountRoles: [], projectRoles: [{ projectId: 'crumb', roles: ['lead', 'engineer'] }], whileHolding: true, delivery: { kind: 'shell', minutes: 15 }, shellForbidden: false };
const figma: PersonalSecret = { projectId: 'crumb', name: 'FIGMA_TOKEN', description: 'Your Figma personal access token', value: null, bound, narrowed: null };
const sentry: PersonalSecret = { projectId: 'crumb', name: 'SENTRY_AUTH_TOKEN', description: 'Your Sentry auth token', value: { revision: 2, updatedAt: stamp }, bound, narrowed: null };

let root: Root;
let container: HTMLDivElement;
let api: { [K in keyof PersonalSecretsApi]: Mock<PersonalSecretsApi[K]> };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  api = {
    list: vi.fn(async () => [figma, sentry]),
    set: vi.fn(async (projectId: string, name: string) => ({ ...figma, projectId, name, value: { revision: 1, updatedAt: stamp } })),
    remove: vi.fn(async () => undefined),
    setRule: vi.fn(async (_projectId: string, _name: string, rule: PersonalSecret['narrowed']) => ({ ...sentry, narrowed: rule })),
    projectRoles: vi.fn(async () => [{ roleId: 'lead', name: 'Lead' }, { roleId: 'engineer', name: 'Engineer' }]),
  };
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function open(): Promise<void> {
  await act(() => root.render(<Toasts><PersonalSecretsPage api={api} projects={[{ id: 'crumb', name: 'Crumb' }]} /></Toasts>));
  await act(async () => {});
}
const section = (label: string) => document.body.querySelector<HTMLElement>(`section[aria-label="${label}"]`);
const dialog = () => document.body.querySelector<HTMLElement>('[data-flow]');
/** A button by its text, a choice card by its id, or a switch by the label it is labelled by. */
function button(text: string, within: ParentNode = document.body): HTMLElement {
  const found = [...within.querySelectorAll<HTMLElement>('button, [role="switch"]')].find((element) => element.textContent?.trim() === text || element.getAttribute('data-choice') === text
    || document.getElementById(element.getAttribute('aria-labelledby') ?? '')?.textContent === text);
  if (!found) throw new Error(`No button ${text}`);
  return found;
}
async function click(element: HTMLElement): Promise<void> {
  await act(() => element.click());
  await act(async () => {});
}
async function type(input: HTMLInputElement | null | undefined, text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('lists what is waiting on the person apart from the values they set, with the project’s rule, never a value', async () => {
  await open();
  expect(section('Waiting on you')?.textContent).toContain('FIGMA_TOKEN· CrumbYour Figma personal access token');
  expect(section('Waiting on you')?.textContent).not.toContain('SENTRY_AUTH_TOKEN');
  expect(section('Your values')?.textContent).toContain('SENTRY_AUTH_TOKEN');
  expect(document.body.querySelector('[data-personal-rule="crumb:SENTRY_AUTH_TOKEN"]')?.textContent).toBe('Crumb’s rule: Leads and Engineers in Crumb · only while holding · in a cleared shell for 15 min with a passkey');
  expect(section('Your values')?.textContent).toContain('Set · revision 2');
});

it('sets a waiting value through a password field and moves it to the person’s values', async () => {
  await open();
  await click(button('Set value', section('Waiting on you') ?? document.body));
  expect(dialog()?.getAttribute('data-flow')).toBe('personal-value');
  const input = dialog()?.querySelector<HTMLInputElement>('input');
  expect(input?.type).toBe('password');
  await click(button('Save', dialog() ?? document.body));
  expect(dialog()?.textContent).toContain('Type your FIGMA_TOKEN.');
  expect(api.set).not.toHaveBeenCalled();
  await type(input, 'figma-secret-value');
  await click(button('Save', dialog() ?? document.body));
  expect(api.set).toHaveBeenCalledWith('crumb', 'FIGMA_TOKEN', 'figma-secret-value');
  expect(dialog()).toBeNull();
  expect(section('Waiting on you')?.textContent).toContain('Nothing is waiting');
  expect(document.body.textContent).not.toContain('figma-secret-value');
});

it('narrows the project’s rule for the person’s own value and shows the cloud’s refusal of a wider one', async () => {
  await open();
  await click(button('Narrow rule', section('Your values') ?? document.body));
  expect(dialog()?.getAttribute('data-flow')).toBe('narrow-rule');
  await click(button('In Crumb’s project space', dialog() ?? document.body));
  await click(button('scripts', dialog() ?? document.body));
  await click(button('Save', dialog() ?? document.body));
  expect(api.setRule).toHaveBeenCalledWith('crumb', 'SENTRY_AUTH_TOKEN', {
    ...bound, projectRoles: [{ projectId: 'crumb', roles: ['lead', 'engineer'], applies: { base: false, workspaces: true } }], delivery: { kind: 'scripts' },
  });
  expect(document.body.querySelector('[data-personal-rule="crumb:SENTRY_AUTH_TOKEN"]')?.textContent).toBe('Narrowed by you: Leads and Engineers in Crumb · only while holding · only to approved scripts · workspaces only');

  api.setRule.mockRejectedValueOnce(new Error('Crumb’s rule allows 15 min at most: you can narrow it, not widen it'));
  await click(button('Narrow rule', section('Your values') ?? document.body));
  await click(button('bound', dialog() ?? document.body));
  await type(dialog()?.querySelector<HTMLInputElement>('input[inputmode="numeric"]'), '30');
  await click(button('Save', dialog() ?? document.body));
  expect(dialog()?.textContent).toContain('Crumb’s rule allows 15 min at most: you can narrow it, not widen it');
  await click(button('Use Crumb’s rule', dialog() ?? document.body));
  expect(api.setRule).toHaveBeenLastCalledWith('crumb', 'SENTRY_AUTH_TOKEN', null);
});
