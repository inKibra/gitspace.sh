// @vitest-environment happy-dom
import type { FleetMachineDefinition } from '@gitspace/protocol/account-directory';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deploymentStatusFixture, failedUpdateFixture } from './App.js';
import { MachinesPage, type MachinesPageProps } from './MachinesPage.js';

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

function machine(id: string, label: string, state: FleetMachineDefinition['state'], kind: FleetMachineDefinition['kind']): FleetMachineDefinition {
  return { id, label, state, kind, rpcEndpoint: state === 'online' ? `https://${id}.test` : null, notes: '', provider: kind === 'sandbox' ? 'cloudflare-sandbox' : 'physical', desiredState: state === 'online' ? 'online' : 'offline', lifecycleRevision: 1, operationId: null, error: null };
}

it('lists each machine with its state, release and the workspaces placed on it, and sends Configure to Settings → Machines', async () => {
  const onOpenWorkspace = vi.fn<MachinesPageProps['onOpenWorkspace']>();
  const onConfigure = vi.fn<MachinesPageProps['onConfigure']>();
  await act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]}
    machines={[machine('studio', 'Studio desk', 'online', 'physical'), machine('desktop', 'Spare cloud', 'sleeping', 'sandbox')]}
    placements={[
      { spaceId: 'bakery-menu', projectId: 'bakery', kind: 'worktree', holderId: 'studio', state: 'open', generation: 1, endpoint: 'https://studio.test' },
      { spaceId: 'bakery', projectId: 'bakery', kind: 'base', holderId: 'studio', state: 'open', generation: 1, endpoint: 'https://studio.test' },
    ]}
    workspaces={[{ id: 'bakery-menu', projectId: 'bakery', name: 'Menu redesign' }]}
    projects={[{ id: 'bakery', name: 'Bakery' }]}
    deployment={deploymentStatusFixture} error={null} onOpenWorkspace={onOpenWorkspace} onConfigure={onConfigure} />));
  const card = (id: string) => container.querySelector<HTMLElement>(`[data-machine="${id}"]`)!;
  expect(card('studio').textContent).toContain('Online');
  expect(card('studio').textContent).toContain('On agent-blame @ a1b2c3d4e5f6 + 3 uncommitted');
  expect(card('studio').textContent).toContain('Runs 2 workspaces');
  expect(Array.from(card('studio').querySelectorAll('button'), (button) => button.textContent)).toEqual(['Menu redesign', 'Bakery', 'Configure']);
  expect(card('desktop').textContent).toContain('Stopped');
  expect(card('desktop').textContent).toContain('Release unknown');
  expect(card('desktop').textContent).toContain('No workspace on it now');
  expect(container.textContent).toContain('1 of 2 online · 2 workspaces running');

  await act(() => Array.from(card('studio').querySelectorAll('button')).find((button) => button.textContent === 'Menu redesign')!.click());
  expect(onOpenWorkspace).toHaveBeenCalledWith('bakery', 'bakery-menu');
  await act(() => Array.from(card('studio').querySelectorAll('button')).find((button) => button.textContent === 'Bakery')!.click());
  expect(onOpenWorkspace).toHaveBeenLastCalledWith('bakery', null);
  await act(() => card('desktop').querySelector<HTMLButtonElement>('button[aria-label="Configure Spare cloud"]')!.click());
  expect(onConfigure).toHaveBeenCalledTimes(1);
});

it('lists cloud workspaces attached to a machine as execution caches alongside legacy placements', async () => {
  const onOpenWorkspace = vi.fn<MachinesPageProps['onOpenWorkspace']>();
  await act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]}
    machines={[machine('team-1', 'gitspace-team-1', 'online', 'physical')]}
    placements={[]}
    workspaces={[
      { id: 'bac-ws-1', projectId: 'bac', name: 'PR #109', attachedMachineIds: ['team-1'] },
      { id: 'bac', projectId: 'bac', name: 'bakery-core', attachedMachineIds: ['team-1'] },
      { id: 'bac-closed', projectId: 'bac', name: 'Archived ws', lifecycle: 'archived', archivedAt: '2026-12-09T00:00:00Z', attachedMachineIds: ['team-1'] },
    ]}
    projects={[{ id: 'bac', name: 'bakery-core' }]}
    deployment={deploymentStatusFixture} error={null} onOpenWorkspace={onOpenWorkspace} onConfigure={vi.fn()} />));
  const card = container.querySelector<HTMLElement>('[data-machine="team-1"]')!;
  expect(card.textContent).toContain('Runs 2 workspaces');
  expect(Array.from(card.querySelectorAll('button'), (button) => button.textContent)).toEqual(['PR #109', 'bakery-core', 'Configure']);
  await act(() => Array.from(card.querySelectorAll('button')).find((button) => button.textContent === 'PR #109')!.click());
  expect(onOpenWorkspace).toHaveBeenCalledWith('bac', 'bac-ws-1');
  await act(() => Array.from(card.querySelectorAll('button')).find((button) => button.textContent === 'bakery-core')!.click());
  expect(onOpenWorkspace).toHaveBeenLastCalledWith('bac', null);
});

it('lists the MCP servers pinned to each machine: whose they are and, for the team’s, the projects that turn them on', async () => {
  await act(() => root.render(<MachinesPage viewerId={null} people={[]}
    machines={[machine('ledger-cloud-2', 'ledger-cloud-2', 'online', 'physical'), machine('studio', 'Studio desk', 'online', 'physical')]}
    placements={[]} workspaces={[]} projects={[{ id: 'crumb', name: 'Crumb' }]}
    servers={[
      { id: 'label-printer', label: 'Label printer', machineId: 'ledger-cloud-2', scope: 'team', projects: ['Crumb'] },
      { id: 'ledger', label: 'Ledger', machineId: 'ledger-cloud-2', scope: 'team', projects: [] },
      { id: 'simulator', label: 'iOS simulator', machineId: 'studio', scope: 'personal', projects: [] },
    ]}
    deployment={null} error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()} />));
  const servers = (id: string) => Array.from(container.querySelectorAll(`[data-machine="${id}"] [data-server]`), (row) => row.textContent);
  expect(servers('ledger-cloud-2')).toEqual(['Label printerTeamOn in Crumb', 'LedgerTeamNot on in any project']);
  expect(servers('studio')).toEqual(['iOS simulatorYours']);
});

it('shows the command sandbox each machine reports, and unknown for one whose release reports none', async () => {
  await act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} placements={[]} workspaces={[]} projects={[]}
    machines={[machine('linux', 'Linux desk', 'online', 'physical'), machine('mac', 'Mac laptop', 'online', 'physical'), machine('ubuntu', 'Ubuntu desk', 'online', 'physical'), { ...machine('mayas', 'Maya’s laptop', 'online', 'physical'), owner: 'maya' }, machine('cloud', 'Cloud', 'online', 'sandbox'), machine('off', 'Docker desk', 'online', 'physical'), machine('older', 'Older desk', 'online', 'physical')]}
    deployment={{ ...deploymentStatusFixture, machineFeatures: { linux: ['repositories', 'command-sandbox:full'], mac: ['command-sandbox:partial'], ubuntu: ['command-sandbox:restricted'], mayas: ['command-sandbox:restricted'], cloud: ['command-sandbox:none'], off: ['command-sandbox:off'], older: ['repositories'] } }}
    error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()} />));
  const card = (id: string) => container.querySelector<HTMLElement>(`[data-machine="${id}"]`)!.textContent;
  const warned = (id: string) => container.querySelector(`[data-machine="${id}"] [role="alert"]`)?.textContent ?? '';
  expect(card('linux')).toContain('Command sandbox: Full.');
  // Any project's work can run on a team machine.
  expect(warned('mac')).toContain('Command sandbox: Not enough for several projects.');
  expect(warned('ubuntu')).toContain('by running this there: gitspace machine allow-full-sandbox');
  expect(card('mayas')).toContain('Command sandbox: Partial.');
  expect(card('mayas')).toContain('by running this there: gitspace machine allow-full-sandbox');
  expect([warned('linux'), warned('mayas')]).toEqual(['', '']);
  expect(warned('cloud')).toContain('Command sandbox: Not sandboxed.');
  expect(warned('off')).toContain('Command sandbox: Off. An Owner or Admin turned the sandbox off');
  expect(warned('older')).toContain('Command sandbox: Unknown.');
});

it('says what still runs outside a machine’s sandbox, by workspace, and lets Owners and Admins end it at once', async () => {
  const onEndEarlier = vi.fn<NonNullable<MachinesPageProps['onEndEarlier']>>().mockRejectedValueOnce(new Error('The machine did not answer')).mockResolvedValue(undefined);
  const show = (end: MachinesPageProps['onEndEarlier']) => act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} placements={[]} projects={[{ id: 'bakery', name: 'Riverbend Bakery' }]}
    workspaces={[{ id: 'menu', projectId: 'bakery', name: 'New menu', attachedMachineIds: ['desk'] }]} machines={[machine('desk', 'Linux desk', 'online', 'physical')]}
    deployment={{ ...deploymentStatusFixture, machineFeatures: { desk: ['command-sandbox:earlier', 'outside:menu=2', 'outside:unseen=1', 'outside-docker:bakery'] } }}
    error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()} onEndEarlier={end} />));
  const button = () => container.querySelector<HTMLButtonElement>('button[aria-label="End them now on Linux desk"]');
  await show(undefined);
  expect(container.querySelector('[data-machine="desk"] [role="alert"]')?.textContent).toContain('Command sandbox: Not everything is inside yet.');
  // A workspace the viewer doesn't see is counted, not named.
  expect(container.querySelector('[data-earlier-programs]')?.textContent).toBe('Still outside: 2 programs of New menu, 1 program of another workspace, Docker of Riverbend Bakery');
  expect(button()).toBeNull();
  await show(onEndEarlier);
  await act(async () => button()?.click());
  expect(container.querySelector('[data-earlier-programs] [role="alert"]')?.textContent).toBe('The machine did not answer');
  await act(async () => button()?.click());
  expect(onEndEarlier).toHaveBeenLastCalledWith('desk');
  expect([button()?.textContent, button()?.disabled]).toEqual(['Ending them', true]);
});

it('names what goes on by an earlier release’s sandbox rules, how to renew it, and renews it when asked', async () => {
  const renew = vi.fn<NonNullable<MachinesPageProps['onEndEarlier']>>().mockResolvedValue(undefined);
  const show = (features: string[], end: MachinesPageProps['onEndEarlier']) => act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} placements={[]} projects={[{ id: 'bakery', name: 'Riverbend Bakery' }]}
    workspaces={[{ id: 'menu', projectId: 'bakery', name: 'New menu', attachedMachineIds: ['desk'] }]} machines={[machine('desk', 'Linux desk', 'online', 'physical')]}
    deployment={{ ...deploymentStatusFixture, machineFeatures: { desk: ['command-sandbox:full', ...features] } }} error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()} onEndEarlier={end} />));
  const older = () => container.querySelector('[data-older-programs]');
  await show([], renew);
  expect(older()).toBeNull();
  await show(['older:menu=2.1.0', 'older:?=0.0.1', 'older-docker:bakery', 'older-docker:unseen'], undefined);
  expect([...older()?.querySelectorAll('li') ?? []].map((entry) => entry.textContent)).toEqual(['New menu: 2 services, 1 terminal', 'Another workspace: 1 other program', 'Docker of Riverbend Bakery', 'Docker of another project']);
  expect(older()?.textContent).toContain('a database in it keeps its data');
  expect(older()?.textContent).toContain('An Owner or Admin can renew all of it at once.');
  expect(older()?.querySelector('button')).toBeNull();
  await show(['older:menu=2.1.0'], renew);
  await act(async () => older()?.querySelector('button')?.click());
  expect(renew).toHaveBeenCalledWith('desk');
});

it('says whether a machine copies project homes instantly or slowly, and how to make them instant', async () => {
  await act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} placements={[]} workspaces={[]} projects={[]}
    machines={[machine('fast', 'Linux desk', 'online', 'physical'), machine('slow', 'Mac laptop', 'online', 'physical'), machine('off', 'Docker desk', 'online', 'physical')]}
    deployment={{ ...deploymentStatusFixture, machineFeatures: { fast: ['command-sandbox:full', 'home-copies:instant'], slow: ['command-sandbox:partial', 'home-copies:full'], off: ['command-sandbox:off'] } }}
    error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()} />));
  const copies = (id: string) => container.querySelector(`[data-machine="${id}"] [data-home-copies]`);
  expect(copies('fast')?.textContent).toContain('Project home copies: instant.');
  expect(copies('fast')?.querySelector('a')).toBeNull();
  expect(copies('slow')?.textContent).toContain('Project home copies: slow.');
  expect(copies('slow')?.textContent).toContain('keep GitSpace’s folder on an XFS, btrfs or APFS disk');
  expect(copies('slow')?.querySelector('a')?.getAttribute('href')).toBe('https://docs.gitspace.sh/environment#instant-copies');
  expect(copies('off')).toBeNull();
});

it('shows a machine that failed its release update with the reason, in warning style, and one taking it as updating', async () => {
  const render = (deployment: MachinesPageProps['deployment']) => act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} machines={[machine('studio', 'Studio desk', 'online', 'physical')]} placements={[]} workspaces={[]} projects={[]}
    deployment={deployment && { ...deployment, machineFeatures: { studio: ['command-sandbox:full'] } }} error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()} />));
  await render(failedUpdateFixture);
  const release = container.querySelector<HTMLElement>('[data-machine="studio"] [role="alert"]');
  expect(release?.textContent).toBe('On v0.2.0-rc.94 · Update to v0.2.0-rc.95 failed: This release runs on Bun 1.4.4; this machine runs Bun 1.4.0');
  expect(release?.className).toContain('text-warning');
  const execution = failedUpdateFixture.machineExecution!.studio!;
  await render({ ...failedUpdateFixture, machineExecution: { studio: { ...execution, update: { sha: execution.targetSha!, state: 'updating', error: null } } } });
  expect(container.querySelector('[data-machine="studio"]')?.textContent).toContain('On v0.2.0-rc.94 · Updating to v0.2.0-rc.95…');
  expect(container.querySelector('[data-machine="studio"] [role="alert"]')).toBeNull();
  await render({ ...failedUpdateFixture, machineExecution: { studio: { ...execution, update: { sha: execution.targetSha!, state: 'updating', error: null, waitingSince: '2026-12-26T09:05:00.000Z' } } } });
  expect(container.querySelector('[data-machine="studio"]')?.textContent).toContain('On v0.2.0-rc.94 · Updates when its work is done');
});

it('says whose each machine is: the team’s, the viewer’s, or another person’s by name', async () => {
  await act(() => root.render(<MachinesPage servers={[]} placements={[]} workspaces={[]} projects={[]} deployment={null} error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()}
    viewerId="p-maya" people={[{ principalId: 'p-maya', name: 'Maya' }, { principalId: 'p-sam', name: 'Sam' }]}
    machines={[machine('shared', 'Build box', 'online', 'physical'), { ...machine('laptop', 'Maya’s laptop', 'online', 'physical'), owner: 'p-maya' }, { ...machine('desk', 'Sam’s desk', 'offline', 'physical'), owner: 'p-sam' }, { ...machine('gone', 'Old desk', 'offline', 'physical'), owner: 'p-left' }]} />));
  const badge = (id: string) => container.querySelector(`[data-machine="${id}"] [data-slot="card-description"]`)?.textContent ?? container.querySelector(`[data-machine="${id}"]`)?.textContent ?? '';
  expect(badge('shared')).toContain('Team');
  expect(badge('laptop')).toContain('Yours');
  expect(badge('laptop')).not.toContain('Team');
  expect(badge('desk')).toContain('Sam’s');
  expect(badge('gone')).toContain('Someone’s');
});

it('names a machine’s first three workspaces and folds the rest behind Show all, which Show fewer folds again', async () => {
  const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'];
  await act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} placements={[]} projects={[{ id: 'bakery', name: 'Bakery' }]} deployment={null} error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()}
    machines={[machine('studio', 'Studio desk', 'online', 'physical'), machine('spare', 'Spare', 'online', 'physical')]}
    workspaces={[...names.map((name, index) => ({ id: `ws-${index}`, projectId: 'bakery', name, attachedMachineIds: ['studio'] })), { id: 'ws-spare', projectId: 'bakery', name: 'Solo', attachedMachineIds: ['spare'] }]} />));
  const card = container.querySelector<HTMLElement>('[data-machine="studio"]')!;
  const buttons = () => Array.from(card.querySelectorAll('button'), (button) => button.textContent);
  expect(card.textContent).toContain('Runs 5 workspaces');
  expect(buttons()).toEqual(['Alpha', 'Bravo', 'Charlie', 'Show all 5', 'Configure']);
  await act(() => Array.from(card.querySelectorAll('button')).find((button) => button.textContent === 'Show all 5')!.click());
  expect(buttons()).toEqual([...names, 'Show fewer', 'Configure']);
  await act(() => Array.from(card.querySelectorAll('button')).find((button) => button.textContent === 'Show fewer')!.click());
  expect(buttons()).toEqual(['Alpha', 'Bravo', 'Charlie', 'Show all 5', 'Configure']);
  // A machine with few workspaces has nothing to fold.
  expect(Array.from(container.querySelectorAll('[data-machine="spare"] button'), (button) => button.textContent)).toEqual(['Solo', 'Configure']);
});

it('says which workspace a machine is out of step with, since when, why and what to do, ahead of the ones it folds', async () => {
  const names = ['Alpha', 'Bravo', 'Charlie', 'Storefront'];
  const since = '2026-11-15T10:02:00.000Z';
  await act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} placements={[]} projects={[{ id: 'bakery', name: 'Bakery' }]} deployment={null} error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()}
    machines={[machine('studio', 'Studio desk', 'online', 'physical'), machine('spare', 'Spare', 'online', 'physical')]}
    workspaces={names.map((name) => ({ id: name, projectId: 'bakery', name, attachedMachineIds: ['spare', 'studio'], ...(name === 'Storefront' ? { outOfStep: [{ machineId: 'studio', since, direction: 'receiving' as const, message: 'git apply: error: patch failed: prices.txt:1' }] } : {}) }))} />));
  const card = container.querySelector<HTMLElement>('[data-machine="studio"]')!;
  expect(Array.from(card.querySelectorAll('button'), (button) => button.textContent)).toEqual(['Storefront', 'Alpha', 'Bravo', 'Show all 4', 'Configure']);
  const notice = card.querySelector('[aria-label="Studio desk is out of step"]')?.textContent;
  expect(notice).toContain('Studio desk is out of step: it does not have the workspace’s latest changes');
  expect(notice).toContain(`Since ${new Date(since).toLocaleString()}. Files there are not as the last sync left them`);
  expect(notice).toContain('Press Sync now');
  expect(notice).toContain('patch failed: prices.txt:1');
  expect(container.textContent).toContain('1 copy out of step');
  expect(container.querySelector('[data-machine="spare"]')?.textContent).not.toContain('out of step');
});

it('renders live CPU, memory, and disk gauges, load sparkline, and tight-disk alert when telemetry is present', async () => {
  const GIB = 1024 ** 3;
  const team1: FleetMachineDefinition = {
    ...machine('team-1', 'gitspace-team-1', 'online', 'physical'),
    telemetry: {
      measuredAt: '2026-12-13T12:00:00.000Z',
      cpu: { load1m: 1.6, cores: 16, percent: 10 },
      memory: { totalBytes: 64 * GIB, usedBytes: 8 * GIB, availableBytes: 56 * GIB, percent: 13 },
      disk: { totalBytes: 290 * GIB, usedBytes: 245 * GIB, availableBytes: 45 * GIB, percent: 84 },
      loadHistory: [8, 12, 10],
    },
  };
  await act(() => root.render(<MachinesPage servers={[]} viewerId={null} people={[]} placements={[]} workspaces={[]} projects={[]}
    machines={[team1, machine('older', 'Older desk', 'online', 'physical')]}
    deployment={null} error={null} onOpenWorkspace={vi.fn()} onConfigure={vi.fn()} />));
  expect(container.textContent).toContain('1 machine ≥80% disk');
  const card = container.querySelector<HTMLElement>('[data-machine="team-1"]')!;
  expect(card.querySelector('[aria-label="CPU 10%"]')).not.toBeNull();
  expect(card.querySelector('[aria-label="Memory 13%"]')).not.toBeNull();
  expect(card.querySelector('[aria-label="Disk 84%"]')).not.toBeNull();
  expect(card.textContent).toContain('245 GB / 290 GB');
  expect(card.querySelector('svg[aria-label="gitspace-team-1 CPU load history"]')).not.toBeNull();
  expect(container.querySelector('[data-machine="older"] [data-machine-telemetry]')).toBeNull();
});
