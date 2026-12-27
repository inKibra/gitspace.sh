// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import type { WorkspaceDataValue, WorkspaceDataView } from '@gitspace/protocol/workspace-data';
import type { AppActDone, AppActInput } from '@gitspace/protocol/app-acts';
import { appAge } from './app-age.js';
import { AppSurface, type AppAnswer, type AppSurfaceProps } from './AppSurface.js';
import { appLabel, appName } from './WorkspaceApps.js';

const minutes = (n: number): number => Date.now() - n * 60_000;
const checks = { kind: 'automation', automationId: 'a-1', name: 'Oven checks' } as const;
const value = (name: string, over: Partial<WorkspaceDataValue> = {}): WorkspaceDataValue => ({ name, value: 164, revision: 1, writtenAt: minutes(4), writtenBy: checks, changedAt: minutes(60), changedBy: checks, before: null, ...over });
const view = (...values: WorkspaceDataValue[]): WorkspaceDataView => ({ values, writes: [], bytes: 1 });
const automation: AutomationView = {
  id: 'a-1', projectId: 'p', revision: 1, name: 'Oven checks', trigger: { kind: 'schedule', cron: '*/5 * * * *' }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'Check', when: 'queue' },
  enabled: true, createdBy: 'person', enabledBy: null, isDefault: false, proposal: null, nextRunAt: new Date(minutes(-1)), lastRun: { at: new Date(minutes(4)), state: 'finished' }, createdAt: new Date(0), updatedAt: new Date(0),
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

/** The app `ovens`, whose page is played by the test: `says` sends what the page would, `heard` is what it was told. */
async function opened(props: Partial<AppSurfaceProps> = {}) {
  const onCall = vi.fn(async (_app: string, route: string): Promise<AppAnswer> => ({ status: 200, body: { asked: route }, from: ['ovens'] }));
  const all: AppSurfaceProps = { name: 'ovens', html: '<p>Ovens</p>', version: 'v1', data: view(value('ovens')), news: { subscribe: () => () => {}, read: () => '' }, automations: [automation], apiVersion: null, onCall, onAct: async () => ({}), onOpen: () => {}, ...props };
  const show = (next: Partial<AppSurfaceProps> = {}) => act(async () => root.render(<AppSurface {...all} {...next} />));
  await show();
  const page = container.querySelector('iframe')?.contentWindow;
  if (!page) throw new Error('The app has no frame');
  const heard: unknown[] = [];
  vi.spyOn(page, 'postMessage').mockImplementation((message: unknown) => { heard.push(message); });
  const says = (message: object, source: MessageEventSource | null = page) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data: { gitspaceApp: 1, ...message }, source })); });
  return { onCall, show, says, heard, age: () => container.querySelector('[data-app-age]') };
}

it('draws a route now and when a value behind it changes, and not for any other', async () => {
  const { onCall, show, says, heard, age } = await opened();
  await says({ kind: 'ready' });
  await says({ kind: 'on', route: '/ovens' });
  expect(heard).toEqual([{ gitspaceApp: 1, kind: 'dark', dark: false }, { gitspaceApp: 1, kind: 'show', route: '/ovens', body: { asked: '/ovens' } }]);
  expect(onCall).toHaveBeenCalledWith('ovens', '/ovens', undefined);
  expect(age()?.textContent).toContain('Checked 4m ago');
  // The same value written again, and another one changed: the page has nothing new to draw.
  await show({ data: view(value('ovens', { writtenAt: minutes(0) }), value('vans')) });
  expect(onCall).toHaveBeenCalledTimes(1);
  expect(age()?.textContent).toContain('Checked just now');
  await show({ data: view(value('ovens', { revision: 2 }), value('vans')) });
  expect(onCall).toHaveBeenCalledTimes(2);
  await show({ data: view(value('ovens', { revision: 2 }), value('vans')), apiVersion: 7 });
  expect(onCall).toHaveBeenCalledTimes(3);
});

it('draws workspaces again when a row it shows changed, once in a while, and by the minute where it shows pull requests', async () => {
  vi.useFakeTimers();
  try {
    let board = 'timers works';
    const listeners = new Set<() => void>(), news = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, read: () => board };
    const happens = async (next: string, ms: number) => { await act(async () => { board = next; for (const listener of listeners) listener(); await vi.advanceTimersByTimeAsync(ms); }); };
    const row = { name: 'timers' }, answer = (pullRequests: object[]): AppAnswer => ({ status: 200, body: { more: 0, workspaces: [{ ...row, pullRequests }] } as unknown as AppAnswer['body'], from: [], workspaces: { projects: ['p'], lastMessages: false } });
    const onCall = vi.fn(async (): Promise<AppAnswer> => answer([]));
    const { says, age } = await opened({ news, onCall });
    await says({ kind: 'on', route: '/board' });
    expect(onCall).toHaveBeenCalledTimes(1);
    expect(age()?.textContent).toContain('Live from the board');
    // Something the app doesn't show, then many changes at once.
    await happens('timers works', 5_000);
    expect(onCall).toHaveBeenCalledTimes(1);
    for (const next of ['timers asks', 'timers works on', 'timers is done']) await happens(next, 500);
    expect(onCall).toHaveBeenCalledTimes(1);
    onCall.mockResolvedValue(answer([{ number: 7, checks: 'pending' }]));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(onCall).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(onCall).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('does what a click asks for and nothing without one, saves a value at the revision it shows, and tells the agent of an error', async () => {
  const onAct = vi.fn(async (_app: string, act: AppActInput): Promise<AppActDone> => act.act === 'save' ? { moved: { value: 7, revision: 5 } } : act.act === 'run' ? { ran: { exitCode: 0, output: 'Exit code: 0' } } : {});
  const onOpen = vi.fn(), { says, heard } = await opened({ onAct, onOpen, data: view(value('scores', { value: 3, revision: 4 })) });
  const activation = { isActive: false };
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { userActivation: activation }));
  await says({ kind: 'act', id: 1, act: { act: 'archive', workspaceId: 'w' } });
  await says({ kind: 'open', workspaceId: 'w' });
  expect(heard.at(-1)).toEqual({ gitspaceApp: 1, kind: 'answer', id: 1, error: 'GitSpace does this from a click or a key on the page only' });

  // A click elsewhere on GitSpace's page doesn't count either.
  activation.isActive = true;
  await says({ kind: 'act', id: 2, act: { act: 'archive', workspaceId: 'w' } });
  expect(onAct).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  vi.spyOn(document, 'activeElement', 'get').mockReturnValue(container.querySelector('iframe'));
  await says({ kind: 'act', id: 3, act: { act: 'message', text: 'Look at the ovens' } });
  await says({ kind: 'act', id: 4, act: { act: 'run', script: 'repair', inputs: { OVEN: 'four' } } });
  await says({ kind: 'open', workspaceId: 'w' });
  expect(onAct.mock.calls.map(([app, act]) => [app, act.act])).toEqual([['ovens', 'message'], ['ovens', 'run']]);
  expect(heard.at(-1)).toMatchObject({ id: 4, body: { ran: { exitCode: 0 } } });
  expect(onOpen).toHaveBeenCalledWith('w');

  activation.isActive = false;
  await says({ kind: 'value', id: 5, name: 'scores' });
  expect(heard.at(-1)).toMatchObject({ id: 5, body: { value: 3, revision: 4 } });
  await says({ kind: 'act', id: 6, act: { act: 'save', name: 'scores', value: 4, revision: 4 } });
  expect(heard.at(-1)).toMatchObject({ id: 6, body: { moved: { value: 7, revision: 5 } } });
  await says({ kind: 'act', id: 7, act: { act: 'explode' } });
  expect(heard.at(-1)).toMatchObject({ id: 7, error: expect.stringContaining('act') });
  await says({ kind: 'broke', why: 'ovens is not defined' });
  expect(onAct).toHaveBeenLastCalledWith('ovens', { act: 'broke', page: 'v1', why: 'ovens is not defined' });
  vi.restoreAllMocks();
});

it('draws only the newest of two answers that cross', async () => {
  const first = Promise.withResolvers<AppAnswer>();
  const onCall = vi.fn(async (): Promise<AppAnswer> => ({ status: 200, body: 'new', from: ['ovens'] })).mockImplementationOnce(() => first.promise);
  const { show, says, heard } = await opened({ onCall });
  await says({ kind: 'on', route: '/ovens' });
  await show({ apiVersion: 1 });
  await act(async () => first.resolve({ status: 200, body: 'old', from: ['ovens'] }));
  expect(heard).toEqual([{ gitspaceApp: 1, kind: 'show', route: '/ovens', body: 'new' }]);
});

it('answers a call with what the route said or why not, and says so above the page when one it draws can’t be read', async () => {
  const { onCall, says, heard, age } = await opened();
  await says({ kind: 'call', id: 1, route: '/score', body: { loaf: 'rye' } });
  expect(onCall).toHaveBeenCalledWith('ovens', '/score', { loaf: 'rye' });
  onCall.mockResolvedValue({ status: 404, body: { error: 'Space API is not enabled for this workspace' }, from: [] });
  await says({ kind: 'call', id: 2, route: '/score' });
  expect(heard).toEqual([{ gitspaceApp: 1, kind: 'answer', id: 1, body: { asked: '/score' } }, { gitspaceApp: 1, kind: 'answer', id: 2, error: 'Space API is not enabled for this workspace' }]);
  await says({ kind: 'on', route: '/ovens' });
  await says({ kind: 'broke', why: 'draw is not defined' });
  expect(age()?.textContent).toContain('/ovens: Space API is not enabled for this workspace');
  expect(age()?.textContent).toContain('The app has an error: draw is not defined');
  // Another frame, and what no app says, are not listened to.
  onCall.mockClear();
  await says({ kind: 'call', id: 3, route: '/score' }, window);
  await says({ kind: 'run', id: 4, route: '/score' });
  await says({ kind: 'call', id: 5, route: 'https://elsewhere.example' });
  expect(onCall).not.toHaveBeenCalled();
});

it('says how old the values are and what is wrong with the automation behind them', async () => {
  const names = new Set(['ovens', 'tonight']), now = Date.now();
  const maya = { kind: 'person', principalId: 'p', name: 'Maya' } as const;
  const of = (changes: Partial<AutomationView>) => appAge(names, view(value('ovens')), [{ ...automation, ...changes }], now)?.trouble;
  expect(of({})).toBeNull();
  expect(of({ nextRunAt: new Date(minutes(26)) })).toMatchObject({ kind: 'late' });
  expect(of({ lastRun: { at: new Date(minutes(1)), state: 'failed' } })).toMatchObject({ kind: 'failed' });
  const skipped = new Date(minutes(1));
  expect(of({ lastRun: { at: skipped, state: 'skipped' } })).toEqual({ kind: 'late', due: skipped.getTime() });
  expect(of({ enabled: false, nextRunAt: null })).toEqual({ kind: 'off' });
  expect(appAge(names, view(value('ovens')), [], now)?.trouble).toEqual({ kind: 'gone' });
  expect(appAge(names, view(value('ovens')), null, now)?.trouble).toBeNull();
  // The oldest check counts, whatever people changed since; without checks, who changed it last.
  const old = value('tonight', { writtenAt: minutes(30) }), typed = value('ovens', { writtenBy: maya, changedBy: maya, writtenAt: minutes(1), changedAt: minutes(1) });
  expect(appAge(names, view(value('ovens'), old, value('vans', { writtenAt: 0 })), [automation], now)).toMatchObject({ kind: 'checked', at: old.writtenAt });
  expect(appAge(names, view(typed), [automation], now)).toMatchObject({ kind: 'changed', by: maya, trouble: null });
  expect(appAge(new Set(), view(value('ovens')), [automation], now)).toBeNull();

  const onCheck = vi.fn(async () => {});
  const { says, age } = await opened({ onCheck, automations: [{ ...automation, nextRunAt: new Date(minutes(26)) }] });
  await says({ kind: 'on', route: '/ovens' });
  expect(age()?.getAttribute('data-app-age')).toBe('late');
  await act(async () => [...container.querySelectorAll('button')].find((entry) => entry.textContent === 'Check now')?.click());
  expect(onCheck).toHaveBeenCalledWith('a-1');
});

it('takes the pages of the drive’s folder for apps, by their names', () => {
  expect(['apps/oven-fleet.html', 'apps/old/ovens.html', 'apps/ovens.md', 'ovens.html'].map(appName)).toEqual(['oven-fleet', null, null, null]);
  expect(appLabel('oven-fleet')).toBe('Oven fleet');
});
