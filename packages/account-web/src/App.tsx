import type { DeploymentStatusView } from '@gitspace/protocol';
import { emptyWorkspaceStatus, type WorkspaceStatusSummary } from '@gitspace/protocol-workspace';
import type { SidebarDeploymentProps } from './AppSidebar.js';
import type { GitSpaceShellProps, WorkspaceView } from './GitSpaceShell.js';
import { launchTrackFrom, type LaunchTrack } from './release.js';

const status = (primaryColor: WorkspaceStatusSummary['primaryColor']): WorkspaceStatusSummary => ({
  ...emptyWorkspaceStatus,
  primaryColor,
  agents: { green: primaryColor === 'green' ? 1 : 0, blue: primaryColor === 'blue' ? 1 : 0, orange: primaryColor === 'orange' ? 1 : 0, red: primaryColor === 'red' ? 1 : 0 },
});

const unrelated: Pick<WorkspaceView, 'relations' | 'stack'> = { relations: { dependsOn: [], relatedTo: [], stackedOn: null }, stack: { waitsOn: [], blocks: [], findings: [], position: null } };

export const verticalSliceFixture: GitSpaceShellProps = {
  project: { id: 'project-a', name: 'GitSpace', repository: 'gitspace.sh', connected: true },
  workspace: { kind: 'workspace', id: 'workspace-a', projectId: 'project-a', projectName: 'GitSpace', name: 'agent-blame', branch: 'develop', phase: 'code', generation: 1, possessedBy: 'Desktop', holder: { kind: 'held', machineId: 'desktop', label: 'Desktop' }, status: status('green'), closedAt: null, ...unrelated },
  baseSpace: { kind: 'project', id: 'project-a', projectId: 'project-a', projectName: 'GitSpace', name: 'GitSpace', branch: 'develop', phase: null, generation: 1, possessedBy: 'Desktop', holder: { kind: 'held', machineId: 'desktop', label: 'Desktop' }, status: status('blue'), closedAt: null },
  workspaces: [
    { kind: 'workspace', id: 'workspace-a', projectId: 'project-a', projectName: 'GitSpace', name: 'agent-blame', branch: 'develop', phase: 'code', generation: 1, possessedBy: 'Desktop', holder: { kind: 'held', machineId: 'desktop', label: 'Desktop' }, status: status('green'), closedAt: null, ...unrelated },
    { kind: 'workspace', id: 'workspace-b', projectId: 'project-a', projectName: 'GitSpace', name: 'relay-hardening', branch: 'relay-hardening', phase: 'review', generation: 1, possessedBy: 'Desktop', holder: { kind: 'held', machineId: 'desktop', label: 'Desktop' }, status: status('orange'), closedAt: null, ...unrelated },
    { kind: 'workspace', id: 'workspace-c', projectId: 'project-b', projectName: 'Website', name: 'release', branch: 'release/1.0', phase: 'ship', generation: 1, possessedBy: 'Studio', holder: { kind: 'held', machineId: 'studio', label: 'Studio' }, status: status('blue'), closedAt: null, ...unrelated },
  ],
  mainAgent: { id: 'session-a', title: 'Workspace agent', state: 'running', model: 'GPT-5.6' },
  turns: [{
    id: 'turn-1', type: 'turn', status: 'done',
    user: { id: 'turn-1-user', type: 'message', role: 'user', text: 'Build the GitSpace 1.0 working loop.' },
    items: [
      { id: 'turn-1-thinking', type: 'thinking', text: 'I should update the shell and preserve workspace status semantics.' },
      { id: 'turn-1-tool', type: 'tool-call', toolCallId: 'write-1', tool: 'write', target: 'packages/account-web/src/GitSpaceShell.tsx', status: 'done', result: [{ id: 'write-result', type: 'code', text: 'Created the new panel shell.', language: 'text' }] },
      { id: 'turn-1-message', type: 'message', role: 'assistant', text: 'The workspace now has one main agent, nested side agents, and contextual project surfaces.' },
    ],
    sideAgents: [{ id: 'turn-1-side', type: 'side-agent', agentId: 'reviewer', label: 'UX review', agent: 'reviewer', status: 'done', summary: 'Panel hierarchy is consistent.' }],
  }],
  transport: [],
  artifacts: [
    { url: 'drive://base/reference.txt', name: 'reference.txt', path: 'reference.txt', scope: 'base', size: 824, mediaType: 'text/plain' },
    { url: 'drive://workspace/apps/demo/index.html', name: 'index.html', path: 'apps/demo/index.html', scope: 'workspace', size: 1842, mediaType: 'text/html' },
  ],
};

/**
 * One launched release from `workspace-a` (worker/frontend applied, machine
 * converging) while a second launch from `workspace-b` builds here.
 */
export const deploymentStatusFixture: DeploymentStatusView = {
  desired: { worker: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', machine: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', frontend: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', updatedAt: '2026-08-30T10:00:00.000Z' },
  defaultRelease: 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00',
  current: {
    worker: { sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', version: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0' },
    machines: { desktop: { sha: null, generation: 'gen-0f3a9c' }, studio: { sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', generation: 'gen-77ab21' } },
  },
  releases: [{
    sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    label: 'agent-blame @ a1b2c3d4e5f6 + 3 uncommitted',
    source: { kind: 'workspace', workspaceId: 'workspace-a', commit: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', uncommittedFiles: 3 },
    builtBy: 'desktop',
    createdAt: '2026-08-30T09:58:00.000Z',
    artifacts: {
      worker: { key: 'releases/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0/worker.mjs', hash: `sha256:${'1'.repeat(64)}`, size: 1024 },
      machine: { key: 'releases/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0/machine.js', hash: `sha256:${'2'.repeat(64)}`, size: 2048 },
      frontend: { key: 'releases/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0/frontend', hash: `sha256:${'3'.repeat(64)}`, size: 4096 },
    },
    status: { worker: 'applied', frontend: 'applied', machines: { studio: 'applied' } },
    error: null,
  }],
  launch: {
    launchId: 'launch-7',
    source: { kind: 'workspace', workspaceId: 'workspace-b' },
    targets: ['worker', 'machine', 'frontend'],
    sha: 'b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6',
    phase: 'build',
    message: 'building machine daemon',
    status: 'running',
    error: null,
    startedAt: '2026-08-30T10:04:00.000Z',
    updatedAt: '2026-08-30T10:05:10.000Z',
  },
  canonical: { repository: 'https://github.com/inKibra/gitspace.sh.git', branch: 'develop', commit: 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00', checkedAt: '2026-08-30T10:01:00.000Z' },
};

const RC94 = '9494949494949494949494949494949494949494';
const RC95 = '9595959595959595959595959595959595959595';
const BUN_MISMATCH = 'This release runs on Bun 1.4.4; this machine runs Bun 1.4.0';
/** `studio` is asked to follow v0.2.0-rc.95, failed it for its Bun, and runs v0.2.0-rc.94. */
export const failedUpdateFixture: DeploymentStatusView = {
  ...deploymentStatusFixture,
  desired: { ...deploymentStatusFixture.desired, machine: RC95 },
  current: { ...deploymentStatusFixture.current, machines: { studio: { sha: RC94, generation: 'gen-94' } } },
  releases: [
    { ...deploymentStatusFixture.releases[0]!, sha: RC95, label: 'v0.2.0-rc.95', status: { worker: 'applied', frontend: 'applied', machines: { studio: 'failed' } }, machineErrors: { studio: BUN_MISMATCH } },
    { ...deploymentStatusFixture.releases[0]!, sha: RC94, label: 'v0.2.0-rc.94', status: { worker: 'applied', frontend: 'applied', machines: { studio: 'applied' } } },
  ],
  machineExecution: { studio: { version: 1, required: 1, admission: 'ready', targetSha: RC95, error: null, runningSha: RC94, update: { sha: RC95, state: 'failed', error: BUN_MISMATCH } } },
};

/** The running launch above as this browser followed it: install done, worker built and uploaded, machine building. */
export const launchTrackFixture: LaunchTrack = {
  ...launchTrackFrom(deploymentStatusFixture.launch!),
  log: [
    { phase: 'install', message: 'bun install --frozen-lockfile in /srv/workspaces/relay-hardening', at: '2026-08-30T10:04:05.000Z' },
    { phase: 'build', message: 'building tenant worker', at: '2026-08-30T10:04:30.000Z' },
    { phase: 'upload', message: 'uploading releases/b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6/worker.mjs', at: '2026-08-30T10:05:00.000Z' },
    { phase: 'build', message: 'building machine daemon', at: '2026-08-30T10:05:10.000Z' },
  ],
};

export const sidebarDeploymentFixture: SidebarDeploymentProps = {
  status: deploymentStatusFixture,
  launch: launchTrackFixture,
  isGitSpaceProject: true,
  onLaunch: () => undefined,
  branch: 'develop',
  onLaunchBranch: () => undefined,
  onBackToDefault: () => undefined,
};

