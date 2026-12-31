// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ToolCallBlock } from '@gitspace/blocks';
import type { OwnSites, ProjectSite, ProjectSites } from '@gitspace/protocol/browser-sites';
import { SITE_CHOICES, SITE_OPENED, type RuntimeQuestion } from '@gitspace/protocol-runtime';
import { HandleContext, type HandleApi } from '../handle.js';
import { QuestionCardsContext, type QuestionCards, type SiteAnswers } from '../QuestionCards.js';
import { toolRuns } from './ToolGroup.js';
import { TranscriptItemView } from './TranscriptItemView.js';

const rpc = vi.hoisted(() => ({ project: vi.fn(), own: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { projects: { sites: { get: rpc.project } }, settings: { sites: { get: rpc.own } } } }));

const host = 'orders.example';
const block: ToolCallBlock = { id: 'main:tool:call-1', type: 'tool-call', toolCallId: 'call-1', tool: 'ask_site', status: 'running', args: { url: `https://${host}/`, level: 'interact', reason: 'The mill takes orders only from people who are signed in.' } };
const asked = { host, level: 'interact' as const, reason: 'The mill takes orders only from people who are signed in.', callId: 'call-1', browser: 'Office Chrome', owner: { principalId: 'sam', name: 'Sam' } };
const question: RuntimeQuestion = { id: 'question:1', conversationId: 'main', kind: 'ask', prompt: `Open ${host}?`, choices: Object.values(SITE_CHOICES), answer: null, site: asked };
const sam: HandleApi = { principalId: 'sam', viewerName: 'Sam', nameOf: (id) => id, sponsors: new Map(), mayAssign: () => true, claim: async () => [], release: async () => [] };
const site = (change: Partial<ProjectSite> = {}): ProjectSite => ({ pattern: host, level: 'interact', app: false, by: 'Mina', proposed: false, ...change });
let project: ProjectSites;
let own: OwnSites;
let root: Root;
let container: HTMLDivElement;
const answer = vi.fn<SiteAnswers['answer']>();
const cardsOf = (shown: RuntimeQuestion): QuestionCards => ({
  questions: [shown], request: async () => { throw new Error('A site is not answered through the session'); }, answer: async () => { throw new Error('A site has no approval'); },
  sites: { projectId: 'alpha', projectName: 'Alpha', answer },
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  project = { sites: [], mayAllow: false, leads: ['Mina'] };
  own = { sites: [], projects: [] };
  rpc.project.mockImplementation(async () => ({ status: 'ok', value: project }));
  rpc.own.mockImplementation(async () => ({ status: 'ok', value: own }));
  answer.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render(shown: RuntimeQuestion = question) {
  await act(async () => root.render(<HandleContext.Provider value={sam}><QuestionCardsContext.Provider value={cardsOf(shown)}><TranscriptItemView item={block} active /></QuestionCardsContext.Provider></HandleContext.Provider>));
}
const title = () => container.querySelector('section h2')?.textContent;
const buttons = () => [...container.querySelectorAll('section button')].filter((entry) => entry.getAttribute('role') !== 'combobox').map((entry) => entry.textContent?.trim());
async function click(text: string) {
  const found = [...container.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text);
  if (!found) throw new Error(`Missing button ${text}`);
  await act(async () => found.click());
}

it('adds a site the project allows to the person’s own list, at the level the project has', async () => {
  project = { ...project, sites: [site({ pattern: '*', level: 'full' })], mayAllow: true };
  await render();
  expect(container.textContent).toContain('The mill takes orders only from people who are signed in.');
  expect(title()).toBe(`Open ${host} in your Chrome?`);
  expect(buttons()).toEqual(['Add to my sites and open', 'Use the cloud browser', 'No']);
  await click('Add to my sites and open');
  // A Lead's yes to what is allowed already must not lower it for everybody.
  expect(answer).toHaveBeenCalledWith('question:1', 'open', 'full');
  expect(container.querySelector('[data-flow-success]')?.textContent).toContain(`${host} is open in your Chrome.`);
});

it('has a Lead allow a site at the level the agent asked for', async () => {
  project = { ...project, mayAllow: true };
  await render();
  expect(title()).toBe(`Allow ${host} in Alpha?`);
  expect(container.querySelector(`[aria-label="What agents may do on ${host}"]`)?.textContent).toContain('Click and type');
  await click('Allow and open');
  expect(answer).toHaveBeenCalledWith('question:1', 'open', 'interact');
});

it('asks a Lead to raise what the project allows when the agent needs more than that', async () => {
  project = { ...project, sites: [site({ level: 'read' })], mayAllow: true };
  await render();
  expect(title()).toBe(`Allow ${host} in Alpha?`);
  expect(container.textContent).toContain('only as “Look only”');
});

it('has a Member ask the Lead, then waits with the way out still open', async () => {
  await render();
  expect(title()).toBe(`Ask to allow ${host}?`);
  answer.mockImplementationOnce(async () => {
    project = { ...project, sites: [site({ by: 'Sam', proposed: true })] };
    own = { ...own, sites: [{ pattern: host, projects: [] }] };
  });
  await click('Ask Mina');
  expect(answer).toHaveBeenCalledWith('question:1', 'ask', 'interact');
  expect(title()).toBe('Mina is asked.');
  expect(buttons()).toEqual(['Use the cloud browser', 'No']);
  await click('Use the cloud browser');
  expect(answer).toHaveBeenLastCalledWith('question:1', 'cloud', 'interact');
});

it('keeps the question open and says why when an answer is refused', async () => {
  answer.mockRejectedValueOnce(new Error('Somebody else holds this workspace'));
  await render();
  await click('No');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Somebody else holds this workspace');
  expect(buttons()).toContain('No');
});

it('leaves somebody else’s Chrome to them, whatever the viewer may allow', async () => {
  project = { ...project, mayAllow: true };
  await render({ ...question, site: { ...asked, owner: { principalId: 'mina', name: 'Mina' } } });
  expect(title()).toBe('This is about Mina’s Chrome.');
  expect(buttons()).toEqual(['Use the cloud browser', 'No']);
});

it('goes by the project’s list alone for a team Chrome', async () => {
  project = { ...project, sites: [site()] };
  rpc.own.mockClear();
  await render({ ...question, site: { ...asked, owner: null } });
  expect(title()).toBe(`Open ${host} in Office Chrome?`);
  await click('Open');
  expect(answer).toHaveBeenCalledWith('question:1', 'open', 'interact');
  expect(rpc.own).not.toHaveBeenCalled();
});

it('says what was decided once it is settled, without reading the lists', async () => {
  rpc.project.mockClear();
  for (const [text, said] of [[SITE_OPENED, 'is open in your Chrome'], [SITE_CHOICES.cloud, 'uses the cloud browser'], [SITE_CHOICES.no, 'goes on without it']]) {
    await render({ ...question, answer: [text ?? ''] });
    expect(container.querySelector('[data-flow-success]')?.textContent).toContain(said);
    expect(buttons()).toEqual([]);
  }
  await render({ ...question, closed: { reason: 'stopped', at: '2026-12-30T10:00:00.000Z' } });
  expect(container.textContent).toContain('Closed: the conversation was stopped or reset');
  expect(rpc.project).not.toHaveBeenCalled();
});

it('stands on its own in the transcript; a call without its question groups with the others', () => {
  const entries = [{ item: block, turnId: 'turn' }];
  expect(toolRuns(entries, cardsOf(question)).map(({ tools }) => tools)).toEqual([false]);
  expect(toolRuns(entries, null).map(({ tools }) => tools)).toEqual([true]);
});
