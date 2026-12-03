// @vitest-environment happy-dom
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import type { HandleRequest } from '@gitspace/protocol/rpc-contract';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HandleContext, type HandleApi } from './handle.js';
import type * as HandleModule from './handle.js';
import { HandleRequestsMenu } from './handle-requests.js';
import { StackToasts } from './sidebar/stack-toast.js';
import { workspaceStatuses } from './workspace-statuses.js';

const calls = vi.hoisted(() => ({ read: vi.fn(), ask: vi.fn(), decide: vi.fn() }));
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
    <HandleRequestsMenu projectId="p-crumb" projectName="Crumb" workspaceId="w-review" workspaceName="Review" />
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

it('lets a holder add, hand over to, or decline whoever asked', async () => {
  calls.read.mockResolvedValue(answered(['principal-me'], [theoAsks]));
  calls.decide.mockResolvedValue(answered(['principal-me', 'principal-theo'], []));
  await render('principal-me', ['principal-me']);
  await act(async () => item('Requests (1)')!.click());
  expect(document.body.textContent).toContain('Theo Lind asks for the handle');
  expect(document.body.textContent).toContain('“I can take the review”');
  expect(button('Hand over')).toBeDefined();
  expect(button('Decline')).toBeDefined();
  await act(async () => button('Add Theo Lind')!.click());
  expect(calls.decide).toHaveBeenCalledWith({ workspaceId: 'w-review', requestId: 'r-1', mode: 'add' });
  expect(document.body.textContent).toContain('You gave Theo Lind the handle on Review · you hold it together');
});

it('asks a bot holder’s sponsor, who answers in the bot’s place', async () => {
  const sponsors = new Map([['bot-release', 'principal-rina']]);
  calls.read.mockResolvedValue(answered(['bot-release'], []));
  await render('principal-me', ['bot-release'], sponsors);
  expect(item('Ask Rina Okafor for the handle')).not.toBeNull();
  await act(() => container.querySelector<HTMLElement>('[aria-label="Handle"]')!.click());

  calls.read.mockResolvedValue(answered(['bot-release'], [theoAsks]));
  calls.decide.mockResolvedValue(answered(['bot-release', 'principal-theo'], []));
  await render('principal-rina', ['bot-release'], sponsors);
  await act(async () => item('Requests (1)')!.click());
  expect(document.body.textContent).toContain('You answer for Release bot, which you sponsor');
  await act(async () => button('Add Theo Lind')!.click());
  expect(calls.decide).toHaveBeenCalledWith({ workspaceId: 'w-review', requestId: 'r-1', mode: 'add' });
  expect(document.body.textContent).toContain('You gave Theo Lind the handle on Review · Theo Lind holds it with Release bot');
});

it('offers no Ask on a free workspace', async () => {
  calls.read.mockResolvedValue(answered([], []));
  await render('principal-me', []);
  expect(document.body.textContent).not.toContain('for the handle');
});
