// What a Settings page's tests share: a page mounted for one test, and what a person does to it.
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, vi } from 'vitest';

/** Lets what a press or a read started finish. */
export async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; });
}
export async function press(element: Element | null | undefined): Promise<void> {
  if (!(element instanceof HTMLElement)) throw new Error('No such element');
  await act(() => element.click());
  await settle();
}
/** The latest button named `name`: a dialog's comes after the page's. */
export function button(name: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].findLast((entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name);
}
/** Why the button named `name` is refused to the viewer, or null. */
export function refused(name: string): string | null {
  return button(name)?.closest('[data-refused]')?.getAttribute('data-refused') ?? null;
}
/** The switch named `label`. */
export function switchOf(label: string): HTMLElement | null {
  return [...document.body.querySelectorAll('[id]')].filter((entry) => entry.textContent === label).map((entry) => document.body.querySelector<HTMLElement>(`[aria-labelledby="${entry.id}"]`)).findLast((entry) => entry !== null) ?? null;
}
/** What the menu named `label` says is picked, or null without that menu. */
export const picked = (label: string): string | null => document.body.querySelector(`button[aria-label="${label}"]`)?.textContent ?? null;
/** Opens the menu named `label` and answers what it offers. */
export async function offers(label: string): Promise<HTMLElement[]> {
  await press(document.body.querySelector(`button[aria-label="${label}"]`));
  return [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
}
export async function pick(label: string, option: string): Promise<void> {
  await press((await offers(label)).findLast((entry) => entry.textContent === option));
}
export async function type(input: Element | null | undefined, value: string): Promise<void> {
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) throw new Error('No such field');
  await act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
/** What the page's change line, or the open dialog, says went wrong or was done. */
export const line = (): string | null => document.body.querySelector('[data-change-line]')?.textContent ?? null;
export const dialog = (): HTMLElement | null => document.body.querySelector<HTMLElement>('[data-flow]');

/** Mounts pages for a file's tests at `address`; each test starts with an empty document. */
export function usePageTests(address: string): { show(page: ReactNode): Promise<void>; again(): Promise<void> } {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // Happy DOM has no Web Animations, which the scroll areas ask for.
    if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
    window.history.replaceState(null, '', address);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(() => root.unmount());
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  return {
    show: async (page) => { await act(async () => root.render(page)); await settle(); },
    again: async () => { await act(() => root.unmount()); root = createRoot(container); },
  };
}
