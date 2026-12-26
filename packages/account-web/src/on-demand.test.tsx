// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitSpaceMarkdown } from './GitSpaceMarkdown.js';
import { PartBoundary, partMissing } from './on-demand.js';
import { productLink } from './routes.js';

const gone = vi.hoisted(() => () => { throw new TypeError('Failed to fetch dynamically imported module: https://crumb.test/assets/part-1.js'); });
// The block parts load, then fail as a part whose file is gone does.
vi.mock('./blocks/UiBlock.js', () => ({ FencedBlock: gone }));
vi.mock('@streamdown/mermaid', () => ({ mermaid: { getMermaid: () => ({ render: async () => gone() }) } }));
vi.mock('@streamdown/math', () => gone());

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const show = (node: ReactNode) => act(async () => root.render(node));
const notices = () => [...container.querySelectorAll('[aria-label="Part that needs a reload"]')].map((notice) => notice.textContent);

it.each([
  ['a diagram', '```mermaid\ngraph LR\n  Oven --> Till\n```', 'This diagram needs'],
  ['a block', '```svg\n<svg xmlns="http://www.w3.org/2000/svg" />\n```', 'This block needs'],
  ['a formula', '$$loaves = trays^2$$', 'A formula here needs'],
])('says %s needs a reload when its part is gone, and keeps the message and the page around it', async (_name, block, says) => {
  await show(<><p>The draft</p><GitSpaceMarkdown>{`Before it.\n\n${block}\n\nAfter it.`}</GitSpaceMarkdown></>);
  await vi.waitFor(() => expect(notices()).toHaveLength(1));
  expect(notices()[0]).toContain(says);
  expect(notices()[0]).toContain('Reload');
  for (const kept of ['The draft', 'Before it.', 'After it.']) expect(container.textContent).toContain(kept);
});

it('knows each browser’s words for a part it could not load, and leaves any other error to the page', async () => {
  for (const words of ['error loading dynamically imported module: https://crumb.test/a.js', 'Importing a module script failed.', 'Unable to preload CSS for /assets/a.css']) expect(partMissing(new Error(words))).toBe(true);
  expect(partMissing(new Error('The tray is not a list'))).toBe(false);
  const Broken = () => { throw new Error('The tray is not a list'); };
  await expect(show(<PartBoundary what="This block"><Broken /></PartBoundary>)).rejects.toThrow('The tray is not a list');
});

it('opens a link to a message or a page of this account in place, and asks before a link out', async () => {
  const address = `${window.location.origin}/?project=crumb&workspace=till&entry=2048`;
  await show(<GitSpaceMarkdown>{`See [the till](${address}) or [the web](https://example.com/bread).`}</GitSpaceMarkdown>);
  const link = container.querySelector<HTMLAnchorElement>(`a[href="${address}"]`);
  expect(link?.textContent).toBe('the till');
  await act(async () => link?.click());
  expect(window.location.href).toBe(address);
  expect(container.querySelector('a[href^="https://example.com"]')).toBeNull();
  for (const page of ['/settings?page=people', '/board', '/automations?for=crumb']) {
    await show(<GitSpaceMarkdown>{`Open [it](${window.location.origin}${page}).`}</GitSpaceMarkdown>);
    await act(async () => [...container.querySelectorAll('a')].find((anchor) => anchor.textContent === 'it')?.click());
    expect(window.location.pathname + window.location.search).toBe(page);
  }
  for (const other of ['https://elsewhere.test/board', `${window.location.origin}/confirm/abc?project=crumb`, `${window.location.origin}/`]) expect(productLink(other)).toBeNull();
});
