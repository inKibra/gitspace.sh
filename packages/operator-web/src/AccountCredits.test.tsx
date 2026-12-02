// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountCredits, type AccountCreditsState, type CreditsAction } from './AccountCredits.js';

const account: AccountCreditsState = {
  creditsView: { account: null, allowance: null, caps: [], spend: [], since: '2026-11-02T00:00:00.000Z' },
  grants: [],
  ledger: [],
  allowanceMissing: true,
  defaultAllowance: { amountMicros: 5_000_000, period: 'month' },
};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function type(form: Element, label: string, value: string): void {
  const field = Array.from(form.querySelectorAll('label')).find((element) => element.textContent?.startsWith(label))?.querySelector('input');
  if (!field) throw new Error(`No field ${label}`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit(form: Element): Promise<void> {
  await act(async () => { form.querySelector('button[type="submit"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

it('posts a grant typed in dollars as micros with its reason', async () => {
  const onAction = vi.fn(async (_action: CreditsAction) => {});
  act(() => root.render(<AccountCredits account={account} pending={false} onAction={onAction} />));
  const form = container.querySelector('form[aria-label="Grant"]');
  if (!form) throw new Error('No Grant form');
  type(form, 'Amount', '12.50');
  type(form, 'Reason', 'Trial top-up');
  await submit(form);
  expect(onAction).toHaveBeenCalledWith({ action: 'grant', amountMicros: 12_500_000, reason: 'Trial top-up' });
});

it('refuses an allowance over $100 in the form and retries the missing default allowance', async () => {
  const onAction = vi.fn(async (_action: CreditsAction) => {});
  act(() => root.render(<AccountCredits account={account} pending={false} onAction={onAction} />));
  const form = container.querySelector('form[aria-label="Allowance"]');
  if (!form) throw new Error('No Allowance form');
  type(form, 'Amount', '100.01');
  await submit(form);
  expect(onAction).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('An allowance is $0 to $100 per period.');
  expect(container.textContent).toContain('Allowance not applied');
  await act(async () => { Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Retry')?.click(); });
  expect(onAction).toHaveBeenCalledWith({ action: 'allowance', amountMicros: 5_000_000, period: 'month' });
});
