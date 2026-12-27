// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeSnapshotSchema } from '@gitspace/protocol-runtime';
import { RuntimeServiceMachineSchema, RuntimeServiceSchema, type RuntimeService, type RuntimeServiceResult } from '@gitspace/protocol-runtime/services';
import { ResourceNavigation } from './ResourceNavigation.js';
import { RuntimeServices } from './RuntimeServices.js';
import type { LiveView } from './viewer/live-view.js';
import { LiveViewPane } from './viewer/LiveViews.js';
const rpc = vi.hoisted(() => ({ services: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { runtime: rpc } }));
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container); rpc.services.mockReset(); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const snapshot = RuntimeSnapshotSchema.parse({ version: 1, projectId: 'project', workspaceId: 'workspace', cursor: 0, conversations: [], attachments: [], tasks: [], questions: [], documents: {} });
it('routes duplicate service names to the chosen machine and renders its logs', async () => {
  const machines = ['a', 'b'].map(machineId => ({ machineId, attachmentId: `cache-${machineId}`, generation: 4, available: true, error: null, services: [{ name: 'web', source: 'declared', terminalName: 'web', state: 'ready', url: null, machineUrl: `https://web--${machineId}-aaaa--workspace--test-srv.gssh.dev`, ports: [{ name: 'http', url: null, machineUrl: `https://web--${machineId}-aaaa--workspace--test-srv.gssh.dev`, servedBy: null }] }] }));
  rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines } });
  await act(async () => root.render(<RuntimeServices snapshot={snapshot} machines={[{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }]} />));
  const beta = container.querySelector('[aria-label="Services on Beta"]')!;
  expect(beta.querySelector('a')?.getAttribute('href')).toBe('https://web--b-aaaa--workspace--test-srv.gssh.dev');
  rpc.services.mockResolvedValueOnce({ status: 'ok', value: { op: 'logs', target: machines[1], log: { name: 'web', text: 'Beta service output' } } });
  await act(async () => [...beta.querySelectorAll('button')].find(button => button.textContent === 'Logs')!.click());
  expect(rpc.services).toHaveBeenLastCalledWith({ projectId: 'project', workspaceId: 'workspace', command: { op: 'logs', name: 'web', source: 'declared', machineId: 'b', attachmentId: 'cache-b', generation: 4 } });
  expect(container.querySelector('[aria-label="Service logs"]')?.textContent).toContain('Beta service output');
});
it('shows the workspace URL where it points, every machine URL, and which machine serves a declared service elsewhere', async () => {
  const service = { name: 'web', source: 'declared', terminalName: 'web', state: 'ready' };
  rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [
    { machineId: 'a', attachmentId: 'cache-a', generation: 1, available: true, error: null, services: [{ ...service, url: 'https://web--workspace--test-srv.gssh.dev', machineUrl: 'https://web--alpha-aaaa--workspace--test-srv.gssh.dev', ports: [
      { name: 'http', url: 'https://web--workspace--test-srv.gssh.dev', machineUrl: 'https://web--alpha-aaaa--workspace--test-srv.gssh.dev', servedBy: null },
      { name: 'admin', url: 'https://web-admin--workspace--test-srv.gssh.dev', machineUrl: 'https://web-admin--alpha-aaaa--workspace--test-srv.gssh.dev', servedBy: null },
    ] }] },
    { machineId: 'b', attachmentId: 'cache-b', generation: 1, available: true, error: null, services: [{ ...service, url: null, machineUrl: 'https://web--beta-bbbb--workspace--test-srv.gssh.dev', ports: [{ name: 'http', url: null, machineUrl: 'https://web--beta-bbbb--workspace--test-srv.gssh.dev', servedBy: 'alpha' }] }] },
  ] } });
  await act(async () => root.render(<RuntimeServices snapshot={snapshot} machines={[{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }]} />));
  const alpha = container.querySelector('[aria-label="Services on Alpha"]')!;
  expect([...alpha.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual([
    'https://web--workspace--test-srv.gssh.dev', 'https://web--alpha-aaaa--workspace--test-srv.gssh.dev',
    'https://web-admin--workspace--test-srv.gssh.dev', 'https://web-admin--alpha-aaaa--workspace--test-srv.gssh.dev',
  ]);
  const beta = container.querySelector('[aria-label="Services on Beta"]')!;
  expect([...beta.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual(['https://web--beta-bbbb--workspace--test-srv.gssh.dev']);
  expect(beta.textContent).toContain('Workspace URL served by alpha');
});
it('shows unavailable machines without controls and clears inventory when no machines remain', async () => {
  rpc.services.mockResolvedValueOnce({ status: 'ok', value: { op: 'list', machines: [{ machineId: 'offline', attachmentId: 'cache', generation: 1, available: false, error: 'Machine offline', services: [] }] } });
  await act(async () => root.render(<RuntimeServices snapshot={snapshot} machines={[]} />));
  expect(container.querySelector('[aria-label="Services on offline"]')?.textContent).toContain('Machine offline');
  expect(container.querySelector('[aria-label="Services on offline"]')?.querySelector('button')).toBeNull();
  rpc.services.mockResolvedValueOnce({ status: 'ok', value: { op: 'list', machines: [] } });
  await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Refresh')!.click());
  expect(container.querySelector('[aria-label="Services on offline"]')).toBeNull();
  expect([...container.querySelectorAll('button')].map(item => item.textContent)).toEqual(['Refresh']);
});

const stateControls = {
  running: { enabled: ['Stop', 'Restart', 'Logs'], progress: false },
  ready: { enabled: ['Stop', 'Restart', 'Logs'], progress: false },
  stopped: { enabled: ['Start', 'Logs'], progress: false },
  exited: { enabled: ['Start', 'Logs'], progress: false },
  failed: { enabled: ['Start', 'Logs'], progress: false },
  starting: { enabled: ['Logs'], progress: true },
  stopping: { enabled: ['Logs'], progress: true },
  restarting: { enabled: ['Logs'], progress: true },
} satisfies Record<RuntimeService['state'], { enabled: string[]; progress: boolean }>;

function inventory(source: RuntimeService['source'], state: RuntimeService['state'], available = true) {
  return RuntimeServiceMachineSchema.parse({
    machineId: 'alpha', attachmentId: 'attachment-alpha', generation: 1,
    available, error: available ? null : 'Machine offline',
    services: [{ name: 'web', source, terminalName: 'web', state, url: null, machineUrl: null, ports: [] }],
  });
}
function button(label: string) {
  const found = [...container.querySelectorAll('button')].find(item => item.textContent === label);
  if (!found) throw new Error(`Missing ${label} button`);
  return found;
}
async function renderInventory(machine: Extract<RuntimeServiceResult, { op: 'list' }>['machines'][number]) {
  rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [machine] } });
  await act(async () => root.render(<RuntimeServices snapshot={snapshot} machines={[{ id: 'alpha', label: 'Alpha' }]} />));
}
for (const source of RuntimeServiceSchema.shape.source.options) {
  for (const [rawState, expected] of Object.entries(stateControls)) {
    const state = RuntimeServiceSchema.shape.state.parse(rawState);
    it(`offers only state-appropriate actions for ${source} ${state}`, async () => {
      await renderInventory(inventory(source, state));
      for (const label of ['Start', 'Stop', 'Restart', 'Logs']) {
        expect(button(label).disabled, label).toBe(!expected.enabled.includes(label));
      }
      const progress = container.querySelector('[role="status"]');
      if (expected.progress) expect(progress?.textContent?.toLowerCase()).toContain(state);
      else expect(progress).toBeNull();
    });
  }
  it(`disables every ${source} service control offline while allowing inventory refresh`, async () => {
    await renderInventory(inventory(source, 'ready', false));
    for (const label of ['Start', 'Stop', 'Restart', 'Logs']) expect(button(label).disabled, label).toBe(true);
    expect(container.textContent).toContain('Machine offline');
    expect(button('Refresh').disabled).toBe(false);
    rpc.services.mockClear();
    await act(async () => button('Refresh').click());
    expect(rpc.services).toHaveBeenCalledTimes(1);
  });
  it(`blocks conflicting controls while a ${source} operation is pending and refreshes availability afterward`, async () => {
    await renderInventory(inventory(source, 'stopped'));
    const operation = Promise.withResolvers<{ status: 'ok'; value: RuntimeServiceResult }>();
    rpc.services.mockImplementationOnce(() => operation.promise);
    rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [inventory(source, 'running')] } });
    await act(async () => button('Start').click());
    for (const label of ['Start', 'Stop', 'Restart', 'Refresh']) expect(button(label).disabled, label).toBe(true);
    expect(button('Logs').disabled).toBe(false);
    rpc.services.mockResolvedValueOnce({ status: 'ok', value: { op: 'logs', target: inventory(source, 'starting'), log: { name: 'web', text: 'Listening for startup progress' } } });
    await act(async () => button('Logs').click());
    expect(container.querySelector('[aria-label="Service logs"]')?.textContent).toContain('Listening for startup progress');
    expect(button('Start').disabled).toBe(true);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Starting');
    await act(async () => { operation.resolve({ status: 'ok', value: { op: 'start', target: inventory(source, 'running'), service: RuntimeServiceSchema.parse({ name: 'web', source, terminalName: 'web', state: 'running', url: null, machineUrl: null, ports: [] }) } }); });
    expect(button('Start').disabled).toBe(true);
    for (const label of ['Stop', 'Restart', 'Logs', 'Refresh']) expect(button(label).disabled, label).toBe(false);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });
}

it('dispatches startAll and stopAll to the chosen machine for declared services', async () => {
  const machine = RuntimeServiceMachineSchema.parse({
    machineId: 'alpha', attachmentId: 'attachment-alpha', generation: 2, available: true, error: null,
    services: [
      { name: 'cfg', source: 'declared', terminalName: 'cfg', state: 'stopped', url: null, machineUrl: null, ports: [] },
      { name: 'api', source: 'declared', terminalName: 'api', state: 'ready', url: null, machineUrl: null, ports: [] },
    ],
  });
  await renderInventory(machine);
  expect(button('Start all').disabled).toBe(false);
  expect(button('Stop all').disabled).toBe(false);
  rpc.services.mockResolvedValueOnce({ status: 'ok', value: { op: 'startAll', target: machine, services: machine.services } });
  await act(async () => button('Start all').click());
  expect(rpc.services).toHaveBeenCalledWith({ projectId: 'project', workspaceId: 'workspace', command: { op: 'startAll', machineId: 'alpha', attachmentId: 'attachment-alpha', generation: 2 } });
  rpc.services.mockResolvedValueOnce({ status: 'ok', value: { op: 'stopAll', target: machine, services: machine.services } });
  await act(async () => button('Stop all').click());
  expect(rpc.services).toHaveBeenCalledWith({ projectId: 'project', workspaceId: 'workspace', command: { op: 'stopAll', machineId: 'alpha', attachmentId: 'attachment-alpha', generation: 2 } });
});

describe('a service in the viewer', () => {
  const web = (state: RuntimeService['state']) => RuntimeServiceMachineSchema.parse({
    machineId: 'alpha', attachmentId: 'attachment-alpha', generation: 2, available: true, error: null,
    services: [{ name: 'web', source: 'declared', terminalName: 'web', state, url: null, machineUrl: 'https://web.example/', ports: [{ name: 'http', url: null, machineUrl: 'https://web.example/', servedBy: null }] }],
  });
  function Services() {
    const [view, setView] = useState<LiveView | null>(null);
    return <ResourceNavigation.Provider value={(request) => { if ('view' in request) setView(request.view); }}>
      <RuntimeServices snapshot={snapshot} machines={[]} />
      {view ? <section aria-label="Viewer"><LiveViewPane view={view} snapshot={snapshot} browsers={{ request: async () => { throw new Error('A service asks no browser'); }, overview: null, error: null, read: async () => undefined }} frame={{ projectId: 'project', spaceId: 'workspace', run: null, room: null, width: 'computer', onWidth: () => undefined }} /></section> : null}
    </ResourceNavigation.Provider>;
  }
  const viewer = () => container.querySelector('[aria-label="Viewer"]');

  it('opens the running page, goes to another of its pages, and never to another site', async () => {
    rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [web('ready')] } });
    await act(async () => root.render(<Services />));
    await act(async () => button('Open').click());
    expect(viewer()?.querySelector('iframe')?.getAttribute('src')).toBe('https://web.example/');
    const go = async (path: string): Promise<void> => {
      const field = viewer()?.querySelector<HTMLInputElement>('input[aria-label="Page of the service"]');
      await act(async () => { if (field) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, path); field.dispatchEvent(new Event('input', { bubbles: true })); } });
      await act(async () => field?.form?.requestSubmit());
    };
    await go('/orders?day=1');
    expect(viewer()?.querySelector('iframe')?.getAttribute('src')).toBe('https://web.example/orders?day=1');
    await go('https://elsewhere.example/');
    expect(viewer()?.querySelector('iframe')?.getAttribute('src')).toBe('https://web.example/');
  });

  it('says that it is stopped, starts it, and shows its page once it runs', async () => {
    rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [web('ready')] } });
    await act(async () => root.render(<Services />));
    rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [web('stopped')] } });
    await act(async () => button('Open').click());
    expect(viewer()?.textContent).toContain('web is stopped');
    expect(viewer()?.querySelector('iframe')).toBeNull();
    rpc.services.mockResolvedValue({ status: 'ok', value: { op: 'list', machines: [web('ready')] } });
    await act(async () => [...viewer()?.querySelectorAll('button') ?? []].find((item) => item.textContent === 'Start')?.click());
    expect(rpc.services).toHaveBeenCalledWith({ projectId: 'project', workspaceId: 'workspace', command: { op: 'start', name: 'web', source: 'declared', machineId: 'alpha', attachmentId: 'attachment-alpha', generation: 2 } });
    expect(viewer()?.querySelector('iframe')?.getAttribute('src')).toBe('https://web.example/');
  });
});
