// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import type { HandleRequest } from '@gitspace/protocol/rpc-contract';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HandleContext, type HandleApi } from './handle.js';
import type * as HandleModule from './handle.js';
import { TookMessageContext } from './board/waits-context.js';
import { HandleRequestsMenu, HandleStrip } from './handle-requests.js';
import { InboxSourcesContext } from './inbox/data.js';
import type { InboxSources } from './inbox/model.js';
import { StackToasts } from './sidebar/stack-toast.js';
import { workspaceStatuses } from './workspace-statuses.js';

const calls = vi.hoisted(() => ({ read: vi.fn(), ask: vi.fn(), decide: vi.fn() })), took = vi.fn();
vi.mock('./rpc-client.js', () => ({ rpcClient: { workspace: { handle: calls } } }));
// The viewer's role comes on the directory; here every caller is a Contributor.
vi.mock('./handle.js', async (original) => {
  const actual = await original<typeof HandleModule>();
  return {
    ...actual,
    useViewerProjectRole: () => DEFAULT_PROJECT_ROLES.contributor,
    LiveHandleMenu: (props: { projectName: string; workspaceId: string; workspaceName: string; requestItems?: ReactNode }) =>
      <actual.HandleMenu {...props} holders={actual.useHandleHolders(props.workspaceId)} role={DEFAULT_PROJECT_ROLES.contributor} />,
  };
});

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
  vi.clearAllMocks();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NAMES: Readonly<Record<string, string>> = { 'principal-rina': 'Rina Okafor', 'principal-theo': 'Theo Lind', 'bot-release': 'Release bot' };
/** `sponsors`: each bot on the account to its sponsor. */
const handleApi = (principalId: string, sponsors: ReadonlyMap<string, string | null> = new Map()): HandleApi => ({
  principalId, viewerName: NAMES[principalId] ?? null, nameOf: (id) => id === principalId ? 'You' : NAMES[id] ?? 'Someone', sponsors, mayAssign: () => true, claim: async () => [principalId], release: async () => [],
});
const idle = { primaryColor: 'blue' as const, agents: { green: 0, blue: 1, orange: 0, red: 0 }, machines: { attached: 0, online: 0, ready: 0 }, sync: { conflicts: 0, problems: 0 } };
const answered = (holders: readonly string[], requests: readonly HandleRequest[]) => ({ status: 'ok' as const, value: { workspaceId: 'w-review', projectId: 'p-crumb', holders: holders.map((principalId) => ({ principalId, since: '2026-12-01T00:00:00.000Z', via: 'claim' as const, by: null })), requests } });
const theoAsks: HandleRequest = { requestId: 'r-1', requester: 'principal-theo', note: 'I can take the review', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-02T00:00:00.000Z' };
const item = (label: string) => document.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${label}"]`);
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === label);

async function render(viewer: string, holders: readonly string[], sponsors: ReadonlyMap<string, string | null> = new Map()): Promise<void> {
  workspaceStatuses.receive({ type: 'status', projectId: 'p-crumb', workspaceId: 'w-review', status: idle, ...(holders.length ? { holders: [...holders] } : {}) });
  await act(() => root.render(<HandleContext.Provider value={handleApi(viewer, sponsors)}><StackToasts>
    <HandleRequestsMenu projectId="p-crumb" projectName="Crumb" workspaceId="w-review" workspaceName="Review" phase="plan" />
  </StackToasts></HandleContext.Provider>));
  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());
}

it('asks the holder for the handle with a note, then shows the request as waiting on them', async () => {
  calls.read.mockResolvedValue(answered(['principal-rina'], []));
  calls.ask.mockResolvedValue(answered(['principal-rina'], [{ ...theoAsks, requester: 'principal-me' }]));
  await render('principal-me', ['principal-rina']);
  await act(async () => item('Ask Rina Okafor for the handle')!.click());
  const note = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'I can take the review');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Ask')!.click());
  expect(calls.ask).toHaveBeenCalledWith({ workspaceId: 'w-review', note: 'I can take the review' });
  expect(document.body.textContent).toContain('Asked Rina Okafor for Review · nothing changes until one of them answers');
  calls.read.mockResolvedValue(await calls.ask.mock.results[0]?.value);
  await act(async () => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());
  expect(document.body.textContent).toContain('You asked · waiting on Rina Okafor');
});

/** The strip of w-review for `viewer`, whose sources say Theo asks for its handle. */
async function strip(viewer: string, holders: readonly string[], sponsors: ReadonlyMap<string, string | null> = new Map()): Promise<HTMLElement | null> {
  workspaceStatuses.receive({ type: 'status', projectId: 'p-crumb', workspaceId: 'w-review', status: idle, holders: [...holders] });
  const request = { ...theoAsks, workspaceId: 'w-review', projectId: 'p-crumb', requester: { principalId: 'principal-theo', name: 'Theo Lind' }, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const sources: InboxSources = { rows: [], directory: null, incidents: [], topics: new Map(), dismissedMachines: new Set(), viewer, managesStorage: false, needsYou: { items: [], notices: [], settings: [], unread: [] }, waits: { requests: [request], later: [] }, reviews: [], sponsors };
  await act(() => root.render(<HandleContext.Provider value={handleApi(viewer, sponsors)}><InboxSourcesContext.Provider value={sources}><TookMessageContext.Provider value={took}><StackToasts>
    <HandleStrip workspaceId="w-review" workspaceName="Review" />
  </StackToasts></TookMessageContext.Provider></InboxSourcesContext.Provider></HandleContext.Provider>));
  return container.querySelector('[data-handle-strip]');
}

it('shows a holder who asks, and sends the answer they pick only on Send', async () => {
  calls.decide.mockResolvedValue(answered(['principal-me', 'principal-theo'], []));
  const shown = await strip('principal-me', ['principal-me']);
  expect(shown?.textContent).toContain('Theo Lind asks for the handle. “I can take the review”');
  await act(() => button('Decline')!.click());
  expect(shown?.textContent).toContain('You keep it, and Theo Lind is told.');
  await act(() => button('Add Theo Lind')!.click());
  expect(shown?.textContent).toContain('You and Theo Lind hold it together.');
  expect(calls.decide).not.toHaveBeenCalled();
  await act(async () => button('Send')!.click());
  expect(calls.decide).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'w-review', requestId: 'r-1', mode: 'add' });
  expect(took).toHaveBeenCalledExactlyOnceWith('w-review');
  expect(container.querySelector('[data-handle-strip]')).toBeNull();
  expect(document.body.textContent).toContain('You and Theo Lind hold Review together');
});

it('asks a bot holder’s sponsor, who answers in the bot’s place', async () => {
  const sponsors = new Map([['bot-release', 'principal-rina']]);
  calls.read.mockResolvedValue(answered(['bot-release'], []));
  await render('principal-me', ['bot-release'], sponsors);
  expect(item('Ask Rina Okafor for the handle')).not.toBeNull();
  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());

  const shown = await strip('principal-rina', ['bot-release'], sponsors);
  expect(shown?.textContent).toContain('Theo Lind asks for the handle from Release bot.');
  await act(() => button('Hand over')!.click());
  expect(shown?.textContent).toContain('Release bot lets go, and Theo Lind holds it.');
});

it('offers no Ask on a free workspace', async () => {
  calls.read.mockResolvedValue(answered([], []));
  await render('principal-me', []);
  expect(document.body.textContent).not.toContain('for the handle');
});
