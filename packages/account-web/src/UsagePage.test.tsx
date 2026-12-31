// @vitest-environment happy-dom
import type { CredentialSpendRow, ProviderUsageLimit, ProviderView, ServiceUsageRow } from '@gitspace/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { creditRefusalSentence } from '@gitspace/protocol/credits';
import { UsagePage, type ProfileUsage, type UsagePageProps } from './UsagePage.js';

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

const NOW = Date.parse('2026-11-30T12:00:00Z');
function limit(id: string, label: string, used: number): ProviderUsageLimit {
  return { id, label, scope: 'account', window: null, unit: 'percent', used, limit: null, remaining: null, remainingFraction: null, resetsAt: '2026-11-30T14:00:00Z', status: null };
}
function spend(day: string, service: ServiceUsageRow['service'], workspaceId: string, costUsd: number): ServiceUsageRow {
  return { day, service, model: 'fast-model', workspaceId, requests: 1, input: 10, output: 5, costUsd };
}
function paid(day: string, principalId: string | null, costUsd: number, tokens: number, actorId?: string | null): CredentialSpendRow {
  return { day, principalId, model: 'anthropic/claude-test', ...(actorId === undefined ? {} : { actorId }), requests: 2, input: tokens - 100, output: 100, costUsd };
}
const NAMES: Readonly<Record<string, string>> = { 'p-maya': 'Maya', 'p-rina': 'Rina' };
const nameOf = (principalId: string) => NAMES[principalId] ?? 'Someone';
const anthropic: ProviderView = { id: 'anthropic', credentialProvider: 'anthropic', name: 'Anthropic', available: true, loginable: true, supportsOAuth: true, supportsApiKey: true, authKind: 'oauth', hasAuth: true, source: null, hasUsage: true,
  accounts: [{ id: 'max', type: 'oauth', label: 'max@example.test', email: 'max@example.test', disabled: false, outUntil: null, outReason: null }] };
const openai: ProviderView = { ...anthropic, id: 'openai', credentialProvider: 'openai', name: 'OpenAI',
  accounts: [{ id: 'ops', type: 'oauth', label: 'ops@example.test', email: 'ops@example.test', disabled: false, outUntil: null, outReason: null }] };
const profiles: ProfileUsage[] = [
  { id: 'default', name: 'Default', error: null, providers: [anthropic, openai],
    usage: { generatedAt: '2026-11-30T12:00:00Z', reports: [{ credentialId: 'max', provider: 'anthropic', account: 'max@example.test', fetchedAt: '2026-11-30T11:59:00Z', limits: [limit('session', '5-hour', 95), limit('week', 'Weekly', 40)], notes: [] }],
      errors: [{ credentialId: 'ops', provider: 'openai', account: 'ops@example.test', message: 'token expired' }] },
    services: [spend('2026-11-30', 'ghost', 'bakery-menu', 1.5), spend('2026-11-29', 'decision', '', 0.5), spend('2026-11-30', 'decision', 'removed-space', 0.25)],
    payers: [paid('2026-11-30', 'p-maya', 0, 12_000, 'p-maya'), paid('2026-11-29', null, 3, 5_000), paid('2026-11-30', null, 1, 1_000, 'system')] },
  { id: 'work', name: 'Work', error: null, providers: [], usage: { generatedAt: '2026-11-30T12:00:00Z', reports: [], errors: [] }, services: [spend('2026-11-30', 'ghost', 'bakery', 2)],
    payers: [paid('2026-11-30', 'p-rina', 0.5, 2_000, 'p-maya')] },
  { id: 'broken', name: 'Broken', error: 'providers.list: vault locked' },
];

const NOT_OFFERED: UsagePageProps['credits'] = { answer: { offered: false, reason: creditRefusalSentence({ kind: 'not-offered' }), view: null }, error: null };
const OFFERED: UsagePageProps['credits'] = { error: null, answer: { offered: true, reason: null, view: {
  account: { status: 'active', balanceMicros: 12_400_000, reservedMicros: 0, quarantineReason: null },
  allowance: { amountMicros: 5_000_000, period: 'month', leftMicros: 3_100_000, endsAt: '2026-12-01T00:00:00.000Z' },
  caps: [
    { window: 'chat-day', capMicros: 2_000_000, usedMicros: 1_900_000, resetsAt: '2026-12-01T00:00:00.000Z' },
    { window: 'week', capMicros: 10_000_000, usedMicros: 2_500_000, resetsAt: '2026-12-07T00:00:00.000Z' },
    { window: 'month', capMicros: 25_000_000, usedMicros: 5_000_000, resetsAt: '2026-12-01T00:00:00.000Z' },
  ],
  spend: [
    { service: 'chat', model: 'gitspace/claude-haiku-5-5', micros: 400_000 },
    { service: 'chat', model: 'gitspace/claude-sonnet-5-5', micros: 4_200_000 },
    { service: 'chat', model: 'gitspace/claude-haiku-5-5', micros: 400_000 },
  ],
  since: '2026-10-31T12:00:00.000Z',
} } };
const EMPTY_PROFILE: ProfileUsage = { id: 'default', name: 'Default', error: null, providers: [], usage: { generatedAt: '2026-11-30T12:00:00Z', reports: [], errors: [] }, services: [], payers: [] };
const credits = () => container.querySelector<HTMLElement>('section[aria-label="GitSpace credits"]')!;

it('shows the GitSpace credits balance, the allowance with its reset date, spend against each cap and by model', async () => {
  await act(() => root.render(<UsagePage profiles={[EMPTY_PROFILE]} error={null} credits={OFFERED} workspaces={[]} projects={[]} now={NOW} nameOf={nameOf} onOpenInference={() => undefined} onOpenProject={() => undefined} />));
  expect(credits().textContent).toContain('Balance $12.40');
  expect(credits().querySelector('[data-credits-allowance]')?.textContent).toBe('Free this month: $3.10 of $5.00 left, resets Dec 1 00:00 UTC');
  expect(Array.from(credits().querySelectorAll('[data-usage-limit]'), (meter) => meter.textContent?.split('resets')[0])).toEqual(['Chat today$1.90 / $2.00', 'This week$2.50 / $10.00', 'This month$5.00 / $25.00']);
  expect(Array.from(credits().querySelectorAll('[role="meter"]'), (meter) => meter.getAttribute('aria-valuenow'))).toEqual(['95', '25', '20']);
  expect(credits().textContent).toContain('The GitSpace operator sets the caps and grants credits');
  expect(Array.from(credits().querySelectorAll('tbody tr'), (row) => Array.from(row.querySelectorAll('td'), (cell) => cell.textContent))).toEqual([
    ['gitspace/claude-sonnet-5-5', '$4.20'], ['gitspace/claude-haiku-5-5', '$0.80'],
  ]);
  expect(credits().textContent).toContain('By model, since Oct 31');
  expect(Array.from(credits().querySelectorAll('button'), (button) => button.textContent)).toEqual([]);
});

it('says in one sentence that GitSpace credits are not offered, with no balance or caps', async () => {
  await act(() => root.render(<UsagePage profiles={[EMPTY_PROFILE]} error={null} credits={NOT_OFFERED} workspaces={[]} projects={[]} now={NOW} nameOf={nameOf} onOpenInference={() => undefined} onOpenProject={() => undefined} />));
  expect(credits().textContent).toContain(creditRefusalSentence({ kind: 'not-offered' }));
  expect(credits().textContent).not.toContain('Balance');
  expect(credits().querySelector('[role="meter"]')).toBeNull();
});

it('shows each account’s plan windows and what ghosts, decisions and personal agents spent by project, service and profile, with links to them', async () => {
  const onOpenInference = vi.fn<UsagePageProps['onOpenInference']>();
  const onOpenProject = vi.fn<UsagePageProps['onOpenProject']>();
  await act(() => root.render(<UsagePage profiles={profiles} error={null} credits={NOT_OFFERED} workspaces={[{ id: 'bakery-menu', projectId: 'bakery' }]} projects={[{ id: 'bakery', name: 'Bakery' }]}
    now={NOW} nameOf={nameOf} onOpenInference={onOpenInference} onOpenProject={onOpenProject} />));
  expect(container.textContent).toContain('1 of 2 plan windows at 90% or more · ghosts, decisions and personal agents $3.75 today, $4.25 in the last 7 days');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Broken: providers.list: vault locked');
  const account = container.querySelector<HTMLElement>('[data-usage-account="max"]')!;
  expect(account.textContent).toContain('Claude subscription');
  expect(account.textContent).toContain('max@example.test');
  expect(account.textContent).toContain('Default');
  expect(Array.from(account.querySelectorAll('[role="meter"]'), (meter) => meter.getAttribute('aria-valuenow'))).toEqual(['95', '40']);
  const failed = container.querySelector<HTMLElement>('[data-usage-account="ops"]')!;
  expect(failed.textContent).toContain('ChatGPT subscription');
  expect(failed.textContent).toContain('Usage unavailable: token expired');

  const rows = (table: string) => Array.from(container.querySelectorAll(`section[aria-label="${table}"] tbody tr`), (row) => Array.from(row.querySelectorAll('td'), (cell) => cell.textContent));
  expect(rows('By project')).toEqual([['Bakery', '$3.50', '$3.50'], ['No workspace', '$0.00', '$0.50'], ['Workspaces no longer listed', '$0.25', '$0.25']]);
  expect(rows('By service')).toEqual([['Ghosts', '$3.50', '$3.50'], ['Decisions', '$0.25', '$0.75']]);
  expect(rows('By profile')).toEqual([['Default', '$1.75', '$2.25'], ['Work', '$2.00', '$2.00']]);
  // Who paid for model requests across profiles: the team's accounts, then each holder's own (a subscription costs nothing).
  expect(rows('By payer')).toEqual([
    ['Team’s accounts', '4', '6,000', '$1.00', '$4.00'], ['Rina · own accounts', '2', '2,000', '$0.50', '$0.50'], ['Maya · own accounts', '2', '12,000', '$0.00', '$0.00'],
  ]);
  // Who started the turns, whoever paid: Maya's turn on Rina's account is Maya's; a row from before GitSpace kept the
  // starter, or from a worker that does not send it, is not recorded.
  expect(rows('By person')).toEqual([
    ['Not recorded', '2', '5,000', '$0.00', '$3.00'], ['GitSpace automation', '2', '1,000', '$1.00', '$1.00'], ['Maya', '4', '14,000', '$0.50', '$0.50'],
  ]);

  await act(() => container.querySelector<HTMLButtonElement>('section[aria-label="By project"] tbody button')!.click());
  expect(onOpenProject).toHaveBeenCalledWith('bakery');
  await act(() => account.querySelector<HTMLButtonElement>('button[aria-label="Connections of Default"]')!.click());
  expect(onOpenInference).toHaveBeenLastCalledWith('default');
  await act(() => Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Inference settings')!.click());
  expect(onOpenInference).toHaveBeenLastCalledWith(null);
});

it('says when no account reports usage and nothing was spent', async () => {
  await act(() => root.render(<UsagePage profiles={[{ id: 'default', name: 'Default', error: null, providers: [], usage: { generatedAt: '2026-11-30T12:00:00Z', reports: [], errors: [] }, services: [], payers: [] }]}
    error={null} credits={NOT_OFFERED} workspaces={[]} projects={[]} now={NOW} nameOf={nameOf} onOpenInference={() => undefined} onOpenProject={() => undefined} />));
  expect(container.textContent).toContain('No signed-in account reports its usage.');
  expect(container.textContent).toContain('Nothing spent in the last 7 days.');
  expect(container.textContent).toContain('No model request was paid in the last 7 days.');
  expect(container.querySelector('table')).toBeNull();
});

it('shows a Member’s own payer rows by name and the rest of the team as one total, as the server sends them', async () => {
  const others: CredentialSpendRow = { day: '2026-11-30', principalId: null, model: 'anthropic/claude-test', actorId: null, projectId: null, workspaceId: null, requests: 3, input: 900, output: 100, costUsd: 2, others: true };
  await act(() => root.render(<UsagePage profiles={[{ ...EMPTY_PROFILE, payers: [paid('2026-11-30', 'p-maya', 0, 12_000, 'p-maya'), paid('2026-11-30', null, 1, 1_000, 'system'), others] }]}
    error={null} credits={NOT_OFFERED} workspaces={[]} projects={[]} now={NOW} nameOf={nameOf} onOpenInference={() => undefined} onOpenProject={() => undefined} />));
  const rows = (table: string) => Array.from(container.querySelectorAll(`section[aria-label="${table}"] tbody tr`), (row) => Array.from(row.querySelectorAll('td'), (cell) => cell.textContent));
  expect(rows('By payer')).toEqual([['Everyone else', '3', '1,000', '$2.00', '$2.00'], ['Team’s accounts', '2', '1,000', '$1.00', '$1.00'], ['Maya · own accounts', '2', '12,000', '$0.00', '$0.00']]);
  expect(rows('By person')).toEqual([['Everyone else', '3', '1,000', '$2.00', '$2.00'], ['GitSpace automation', '2', '1,000', '$1.00', '$1.00'], ['Maya', '2', '12,000', '$0.00', '$0.00']]);
});

it('shows why the profiles could not be read in place of the loading line', async () => {
  await act(() => root.render(<UsagePage profiles={undefined} error="Inference: vault unavailable" credits={NOT_OFFERED} workspaces={[]} projects={[]} now={NOW} nameOf={nameOf} onOpenInference={() => undefined} onOpenProject={() => undefined} />));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Inference: vault unavailable');
  expect(container.textContent).not.toContain('Reading usage');
});
