import type { DeploymentStatusView } from '@gitspace/protocol';
import { expect, it } from 'vitest';
import { deploymentStatusFixture } from './App.js';
import { releaseLine, type ReleaseLine } from './release.js';

const record = deploymentStatusFixture.releases[0]!;
const online = [{ id: 'studio', label: 'Studio' }, { id: 'laptop', label: 'Laptop' }];
/** An account that moved from rc.171 to rc.172, with a computer of each: what `change` leaves out has arrived. */
function moved(machines: Record<string, string>, change: Partial<DeploymentStatusView> = {}, outcome: Partial<typeof record.status> = {}): DeploymentStatusView {
  const status = { worker: 'applied', frontend: 'applied', machines: {}, ...outcome } satisfies typeof record.status;
  return {
    ...deploymentStatusFixture, defaultRelease: 'new', desired: { worker: null, machine: null, frontend: null, updatedAt: record.createdAt }, launch: null, machineExecution: {},
    current: { worker: { sha: 'new', version: 'new' }, machines: Object.fromEntries(Object.entries(machines).map(([id, sha]) => [id, { sha, generation: 'g' }])) },
    releases: [{ ...record, sha: 'new', label: 'v0.2.0-rc.172', status }, { ...record, sha: 'old', label: 'v0.2.0-rc.171', status: { worker: 'applied', frontend: 'applied', machines: {} } }],
    ...change,
  };
}
const launch = { ...deploymentStatusFixture.launch!, source: { kind: 'release' as const, sha: 'new' }, sha: 'new' };
const waiting = { version: 1, required: 1 as const, admission: 'updating' as const, targetSha: 'new', error: null, runningSha: 'old', update: { sha: 'new', state: 'updating' as const, error: null, waitingSince: record.createdAt } };

it.each<[string, DeploymentStatusView, boolean, ReleaseLine]>([
  ['the release that runs', moved({ studio: 'new', laptop: 'new' }), false, { tone: 'still', text: 'rc.172' }],
  ['a launch from its start', moved({}, { launch: { ...launch, status: 'running' }, current: { worker: { sha: 'old', version: 'old' }, machines: {} } }), false, { tone: 'moving', text: 'Updating to rc.172…' }],
  ['a build of a workspace, by its step', moved({}, { launch: { ...launch, source: { kind: 'workspace', workspaceId: 'w' }, status: 'running', phase: 'build', message: 'building tenant worker' } }), false, { tone: 'moving', text: 'Building worker…' }],
  ['how many computers follow', moved({ studio: 'new', laptop: 'old' }), false, { tone: 'moving', text: 'Updating to rc.172… 1 of 2 computers' }],
  ['a frontend that is still to come', moved({ studio: 'new' }, {}, { frontend: 'pending' }), false, { tone: 'moving', text: 'Updating to rc.172…' }],
  ['a computer that is busy', moved({ studio: 'new', laptop: 'old' }, { machineExecution: { laptop: waiting } }), false, { tone: 'still', text: 'Laptop updates when its work is done' }],
  ['a newer page before a computer that is busy', moved({ studio: 'new', laptop: 'old' }, { machineExecution: { laptop: waiting } }), true, { tone: 'ready', text: 'rc.172 is ready' }],
  ['a launch that failed', moved({ studio: 'new' }, { launch: { ...launch, status: 'failed' } }), false, { tone: 'failed', text: 'Update failed' }],
  ['a computer that failed', moved({ studio: 'new', laptop: 'old' }, {}, { machines: { laptop: 'failed' } }), false, { tone: 'failed', text: 'Laptop couldn’t update' }],
  // One that is off would be waited for forever.
  ['nothing of a computer that is off', moved({ studio: 'new', attic: 'old' }), false, { tone: 'still', text: 'rc.172' }],
])('says %s', (_, status, ready, line) => { expect(releaseLine(status, ready, online)).toEqual(line); });
