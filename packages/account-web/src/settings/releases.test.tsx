// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { INSTALL_UPGRADES_SENTENCE, type DeploymentStatusView } from '@gitspace/protocol';
import type { AccountRole } from '@gitspace/protocol/teams';
import { deploymentStatusFixture, failedUpdateFixture } from '../App.js';
import type { SettingsMachineView } from './props.js';
import { button, dialog, line, press, refused, switchOf, usePageTests } from './page-test-kit.js';
import { ReleasesPage } from './releases.js';

const rpc = vi.hoisted(() => ({ launchRelease: vi.fn(), backToDefault: vi.fn(), launch: vi.fn(), checkCanonical: vi.fn(), discardLaunch: vi.fn() }));
vi.mock('../rpc-client.js', () => ({ rpcClient: { deployment: rpc } }));
vi.mock('../SynchronizationProvider.js', () => ({ useAccountDirectorySnapshot: () => ({ value: undefined }) }));

const [built] = deploymentStatusFixture.releases;
if (!built) throw new Error('The fixture has no release');
const NEW = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const GONE = 'c'.repeat(40);
const WHY = 'The team’s storage has changed since this release was built. That can’t be undone, and this release can’t run on it.';
const release = (sha: string, label: string, createdAt: string, refusal: string | null = null): DeploymentStatusView['releases'][number] => ({ ...built, sha, label, createdAt, refusal, source: { kind: 'release', tag: label, pin: sha }, status: { worker: 'applied', frontend: 'applied', machines: {} } });
const status: DeploymentStatusView = {
  ...deploymentStatusFixture, defaultRelease: NEW, launch: null, desired: { worker: null, machine: null, frontend: null, updatedAt: '2026-11-20T10:00:00.000Z' },
  current: { worker: { sha: NEW, version: NEW }, machines: {} },
  releases: [release(NEW, 'v3', '2026-11-20T09:00:00.000Z'), release(OLD, 'v2', '2026-11-10T09:00:00.000Z'), release(GONE, 'v1', '2026-11-01T09:00:00.000Z', WHY)],
};
const running = (sha: string, targets: readonly ('worker' | 'machine' | 'frontend')[]) => ({ status: 'ok', value: { ...status, launch: { launchId: 'launch-9', source: { kind: 'release', sha }, targets, sha, phase: 'launch', message: 'launching', status: 'running', error: null, startedAt: '2026-11-21T10:00:00.000Z', updatedAt: '2026-11-21T10:00:00.000Z' } } });
const studio: SettingsMachineView = { id: 'studio', label: 'Studio desk', state: 'online', kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 1, operationId: null, error: null };

const { show } = usePageTests('/settings?page=source');
beforeEach(() => { for (const mock of Object.values(rpc)) mock.mockReset(); });
const open = (deployment: DeploymentStatusView | null, role: AccountRole = 'owner', machines: readonly SettingsMachineView[] = []) =>
  show(<ReleasesPage heading={{ kicker: 'Team', title: 'Releases' }} deployment={deployment} onRefreshDeployment={async () => undefined} machines={machines} machineViewer={{ principalId: 'maya', accountRole: role }} />);
const row = (sha: string) => press(document.body.querySelector(`[data-item="${sha}"]`));
const text = () => document.body.textContent ?? '';

it('launches an older release whole, or only the parts chosen', async () => {
  rpc.launchRelease.mockImplementation(async ({ sha, targets }) => running(sha, targets));
  await open(status);
  await row(OLD);
  await press(button('Launch v2…'));
  expect(dialog()?.textContent).toContain('v2 becomes the default');
  await press(switchOf('Machine'));
  expect(dialog()?.textContent).toContain('This is a trial. The default stays v3');
  await press(switchOf('Frontend'));
  // One of the two that are made for each other: said before it is launched.
  expect(dialog()?.textContent).toContain('a page from another release can fail against this Worker');
  await press(switchOf('Worker'));
  expect(button('Launch')?.disabled).toBe(true);
  await press(switchOf('Worker'));
  await press(button('Launch'));
  expect(rpc.launchRelease).toHaveBeenCalledExactlyOnceWith({ sha: OLD, targets: ['worker'] });
  expect(dialog()).toBeNull();
  expect(line()).toContain('v2 is launching.');
});

it('says why a release the storage moved past can’t be launched, and offers it nowhere', async () => {
  await open(status);
  expect(document.body.querySelector(`[data-item="${GONE}"]`)?.textContent).toContain('Can’t be launched any more');
  await row(GONE);
  expect(document.body.querySelector('[data-release-refusal]')?.textContent).toContain(WHY);
  expect(button('Launch v1…')).toBeUndefined();
});

it('keeps a launch the server refuses in its dialog, with the reason', async () => {
  rpc.launchRelease.mockResolvedValue({ status: 'error', error: new Error('Another launch is running') });
  await open(status);
  await row(OLD);
  await press(button('Launch v2…'));
  await press(button('Launch'));
  expect(dialog()?.textContent).toContain('Another launch is running');
  expect(text()).not.toContain('Launch failed');
});

it('lets only an Owner launch, go back or discard: an Admin sees each off, with the reason', async () => {
  const reason = "Your team role (Admin) can't manage source, releases and the GitHub App";
  const trial: DeploymentStatusView = { ...status, desired: { ...status.desired, frontend: OLD } };
  for (const role of ['owner', 'admin'] as const) {
    await open(trial, role);
    if (!button('Launch v2…')) await row(OLD);
    const expected = role === 'admin' ? reason : null;
    expect([role, refused('Launch v2…'), refused('Back to default…'), refused('Launch develop…')]).toEqual([role, expected, expected, expected]);
    await open({ ...trial, launch: deploymentStatusFixture.launch }, role);
    expect([role, refused('Discard launch…')]).toEqual([role, expected]);
  }
});

it('offers Back to default only while a part runs something else, and says what changes', async () => {
  await open(status);
  expect(button('Back to default…')).toBeUndefined();
  await open({ ...status, desired: { ...status.desired, worker: NEW } });
  expect(button('Back to default…')).toBeUndefined();
  rpc.backToDefault.mockResolvedValue(running(NEW, ['worker', 'machine', 'frontend']));
  await open({ ...status, desired: { ...status.desired, frontend: OLD } });
  await press(button('Back to default…'));
  expect(dialog()?.textContent).toContain('v2 → v3');
  await press(button('Go back'));
  expect(rpc.backToDefault).toHaveBeenCalledWith({});
});

it('shows a launch that failed until something else launches, and offers it again', async () => {
  const launch = { ...running(OLD, ['worker', 'machine', 'frontend']).value.launch, source: { kind: 'release' as const, sha: OLD }, phase: 'launch' as const, status: 'failed' as const, error: 'The new worker did not answer' };
  await open({ ...status, launch });
  expect(text()).toContain('Launch failed');
  expect(text()).toContain('The new worker did not answer');
  await press(button('Try again…'));
  expect(dialog()?.textContent).toContain('Launch v2?');
  await press(button('Cancel'));
  await press(button('Close'));
  expect(text()).not.toContain('Launch failed');
  await open({ ...status, launch: { ...launch, launchId: 'launch-10' }, desired: { ...status.desired, updatedAt: '2026-11-22T10:00:00.000Z' } });
  expect(text()).not.toContain('Launch failed');
});

it('names a machine that couldn’t update, with its reason, and says what it still runs', async () => {
  await open(failedUpdateFixture, 'owner', [studio]);
  expect(document.body.querySelector('[data-failed-machines]')?.textContent).toContain('Studio desk couldn’t update.');
  const machine = document.body.querySelector('[data-release-machine="studio"]')?.textContent ?? '';
  expect(machine).toContain('Update to v0.2.0-rc.95 failed: This release runs on Bun 1.4.4; this machine runs Bun 1.4.0');
  expect(machine).toContain('v0.2.0-rc.94');
  const execution = failedUpdateFixture.machineExecution?.studio;
  if (!execution) throw new Error('The fixture has no machine');
  await open({ ...failedUpdateFixture, machineExecution: { studio: { ...execution, update: { sha: execution.targetSha ?? '', state: 'updating', error: null, waitingSince: '2026-12-26T09:05:00.000Z' } } } }, 'owner', [studio]);
  expect(document.body.querySelector('[data-release-machine="studio"]')?.textContent).toContain('Updates when its work is done');
});

it('builds the branch on a machine chosen, and says so where none is online', async () => {
  rpc.launch.mockResolvedValue({ status: 'ok', value: running(NEW, ['worker', 'frontend', 'machine']).value.launch });
  await open(status, 'owner', [{ ...studio, state: 'offline' }]);
  await press(button('Launch develop…'));
  expect(dialog()?.textContent).toContain('No machine is online to build it.');
  expect(button('Launch')?.disabled).toBe(true);
  await press(button('Cancel'));
  await open(status, 'owner', [studio]);
  await press(button('Launch develop…'));
  await press(button('Launch'));
  expect(rpc.launch).toHaveBeenCalledWith({ source: expect.objectContaining({ kind: 'canonical', branch: 'develop' }), machineId: 'studio', targets: ['worker', 'frontend', 'machine'] });
});

it('on an install that upgrades by its deploy, launches to machines only and has no Back to default', async () => {
  await open({ ...status, upgrades: 'install', desired: { ...status.desired, machine: OLD } });
  expect(text()).toContain(INSTALL_UPGRADES_SENTENCE);
  expect(button('Back to default…')).toBeUndefined();
  await row(NEW);
  await press(button('Launch v3…'));
  expect(switchOf('Machine')).not.toBeNull();
  expect(switchOf('Worker')).toBeNull();
});

it('says it asks the team while the answer is on its way', async () => {
  await open(null);
  expect(text()).toContain('Asking the team what it runs…');
});
