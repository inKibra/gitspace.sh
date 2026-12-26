// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useSandboxWarning } from './sandbox-warning.js';
import type { Toast } from './toasts.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
afterEach(() => window.localStorage.clear());

const machines = [{ id: 'desk', label: 'Studio desk' }, { id: 'laptop', label: 'Maya’s laptop' }, { id: 'old', label: 'Old desk' }, { id: 'ubuntu', label: 'Ubuntu desk' }, { id: 'new', label: 'New desk' }, { id: 'mayas', label: 'Maya’s Ubuntu', owner: 'maya' }, { id: 'waiting', label: 'Desk to update' }];
const features = { desk: ['command-sandbox:none'], laptop: ['command-sandbox:full'], old: ['command-sandbox:lost'], ubuntu: ['command-sandbox:restricted'], new: ['command-sandbox:restart'], mayas: ['command-sandbox:restart'], waiting: ['command-sandbox:landlock-abi-7'] };

async function warning(manager: boolean) {
  const root = createRoot(document.createElement('div'));
  const seen: { toast: Toast | null } = { toast: null };
  function Probe() { seen.toast = useSandboxWarning({ manager, machines, features, onOpenMachines: () => undefined }); return null; }
  await act(() => root.render(<Probe />));
  return { seen, close: () => act(() => root.unmount()) };
}

it('tells an Owner or Admin once about a machine that can’t sandbox commands', async () => {
  const first = await warning(true);
  expect(first.seen.toast?.message).toContain('Not sandboxed: Studio desk.');
  expect(first.seen.toast?.message).toContain('Commands stopped: Old desk.');
  // Maya's own computer is hers alone; the team's is for any project.
  expect(first.seen.toast?.message).toContain('Not enough for several projects: Ubuntu desk.');
  expect(first.seen.toast?.message).toContain('Full once the computer restarts: New desk.');
  expect(first.seen.toast?.message).not.toContain('Desk to update');
  await act(() => first.seen.toast?.onDismiss?.());
  expect(first.seen.toast).toBeNull();
  await first.close();
  const later = await warning(true);
  expect(later.seen.toast).toBeNull();
  await later.close();
});

it('tells no one else', async () => {
  const member = await warning(false);
  expect(member.seen.toast).toBeNull();
  await member.close();
});
