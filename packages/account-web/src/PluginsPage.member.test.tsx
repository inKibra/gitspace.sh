// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { McpConnectionRpcView } from '@gitspace/protocol/mcp-contract';
import { PluginsPage } from './PluginsPage.js';
import { Toasts } from './toasts.js';

const noop = async () => undefined;
const REFUSAL = "Your team role (Member) can't manage team plugins and skills";
const now = new Date();
const teamPlugin: McpConnectionRpcView = {
  principalId: 'account-a', scope: 'team', id: 'paper', label: 'Paper Desktop', enabled: true,
  target: { kind: 'cloud' }, transport: { type: 'http', url: 'https://paper.example/mcp', headers: [] }, timeoutMs: 30_000,
  status: 'ready', statusMessage: null, statusCheckedAt: now, serverFingerprint: null, serverVersion: null, revision: 1, createdAt: now, updatedAt: now,
};

let container: HTMLDivElement;
let root: Root;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  window.history.replaceState(null, '', '/settings?project=crumb&page=plugins');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

async function render(teamRefusal: string | null) {
  await act(() => root.render(<Toasts><PluginsPage kicker="Crumb · Project settings" scope="team" projects={[]} connections={[teamPlugin]} grants={[]} machines={[]}
    composioCatalog={{ configured: true, toolkits: [] }} onAuthorizeComposio={async () => ''} onReconnectComposio={async () => ''} onSignIn={async () => null}
    onRefreshComposio={noop} onLoadComposioTools={async () => []} onUpdateComposioTools={noop} onDisconnectComposio={noop} teamRefusal={teamRefusal}
    onDiscover={async () => []} onRevokeGrant={noop} viewerId="p-maya" onTest={async () => []}
    onCreate={noop} onUpdate={noop} onDelete={noop} onSetGrant={noop} onRefresh={noop} /></Toasts>));
}
const labels = () => [...container.querySelectorAll('button')].map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim());

it('shows a Member the team’s plugins with their state as text and none of the controls they can’t use; an Admin gets them', async () => {
  await render(REFUSAL);
  expect(container.textContent).toContain('Paper Desktop');
  expect(container.querySelector('[role="switch"]')).toBeNull();
  expect(labels()).not.toContain('Delete Paper Desktop');
  expect(labels()).not.toContain('Add custom plugin');
  expect(container.textContent).toContain('Enabled');
  await render(null);
  expect(container.querySelector('[role="switch"]')).not.toBeNull();
  expect(labels()).toContain('Delete Paper Desktop');
  expect(labels()).toContain('Add custom plugin');
});
