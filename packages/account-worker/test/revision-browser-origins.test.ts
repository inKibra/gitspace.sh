import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { approvedBrowserOrigins, approvedBrowserSites, browserOriginHash, type LifecycleActor } from '@gitspace/protocol-environment';
import type { EnvironmentSnapshot } from '@gitspace/protocol/environment-revisions';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import * as committedOrigins from '../src/committed-browser-origins.js';

const human: LifecycleActor = { actorId: 'browser', machineId: 'browser', kind: 'browser', lifecycleControl: true };
const snapshot = (instructions: string, ...origins: string[]): EnvironmentSnapshot => ({ instructions, profiles: [], browser: { origins } });

/** A project of Crumb & Co with one workspace besides its base. */
async function project() {
  const projectId = `project-${crypto.randomUUID()}`;
  const workspaceId = `${projectId}-review`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Crumb', repositoryReference: null, baseBranch: 'main', createdBy: 'machine-a' });
  await runInDurableObject(authority, instance => { instance.ensureBaseWorkspace({ userId: env.ACCOUNT_ID, projectId }); });
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'review', branch: 'review', phase: null, sourceKind: 'branch', sourceRef: 'review', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
  const identity = { projectId, workspaceId };
  const save = async (expected: number | null, value: EnvironmentSnapshot) => {
    const change = await authority.saveEnvironmentRevision({ expected, snapshot: value, summary: 'Sites', by: 'lead', via: null });
    if ('refused' in change) throw new Error(change.refused);
  };
  const approve = async (pattern: string, scope: 'project' | 'workspace') => space.mutateLifecycleState(identity, { op: 'approval', scope, executionHash: await browserOriginHash(pattern), approved: true }, human);
  return { projectId, authority, space, identity, save, approve };
}

describe('browser origins from the Environment revision', () => {
  it('only a saved revision declares origins: an unapproved one grants nothing, an approved one does, a proposal declares nothing', async () => {
    const p = await project();
    await p.save(null, snapshot('# Crumb', 'example.com'));
    const first = await p.space.refreshBrowserOrigins(p.identity);
    expect(first.source).toEqual({ kind: 'environment', n: 1 });
    expect(first.state.browserOrigins).toEqual([{ pattern: 'example.com', hash: await browserOriginHash('example.com') }]);
    expect(approvedBrowserOrigins(first.state)).toEqual([]);
    expect(await p.approve('example.com', 'project')).toMatchObject({ status: 'ok' });
    expect(approvedBrowserSites((await p.space.refreshBrowserOrigins(p.identity)).state)).toEqual([{ pattern: 'example.com', level: 'full' }]);
    const proposed = await p.authority.proposeEnvironmentRevision({ snapshot: snapshot('# Crumb', 'example.com', 'proposed.example.com'), summary: 'More sites', by: 'member', via: null });
    expect(proposed).toMatchObject({ revision: { state: 'proposed' } });
    const after = await p.space.refreshBrowserOrigins(p.identity);
    expect(after.source).toEqual({ kind: 'environment', n: 1 });
    expect(after.state.browserOrigins.map(origin => origin.pattern)).toEqual(['example.com']);
    expect(await p.approve('proposed.example.com', 'project')).toMatchObject({ status: 'error' });
    expect(approvedBrowserOrigins((await p.space.refreshBrowserOrigins(p.identity)).state)).toEqual(['example.com']);
  });

  it('an approval survives a new revision that keeps its pattern; a dropped pattern loses its workspace approval', async () => {
    const p = await project();
    await p.save(null, snapshot('# Crumb', 'example.com', 'old.example.com'));
    await p.space.refreshBrowserOrigins(p.identity);
    for (const pattern of ['example.com', 'old.example.com']) expect(await p.approve(pattern, 'workspace')).toMatchObject({ status: 'ok' });
    await p.save(1, snapshot('# Crumb\nRun bun test.', 'example.com', 'new.example.com'));
    const next = await p.space.refreshBrowserOrigins(p.identity);
    expect(next.source).toEqual({ kind: 'environment', n: 2 });
    expect(approvedBrowserOrigins(next.state)).toEqual(['example.com']);
    expect(next.state.approvals.some(approval => approval.executionHash === next.state.browserOrigins.find(origin => origin.pattern === 'new.example.com')?.hash)).toBe(false);
    // Saved back, the dropped pattern needs approving again.
    await p.save(2, snapshot('# Crumb\nRun bun test.', 'example.com', 'old.example.com'));
    expect(approvedBrowserOrigins((await p.space.refreshBrowserOrigins(p.identity)).state)).toEqual(['example.com']);
  });

  it('a project with no saved revision reads the committed bundle until its first revision is saved', async () => {
    const p = await project();
    const commit = 'c'.repeat(40);
    await runInDurableObject(p.space, async instance => {
      const repository = { id: 'repo', name: 'repo', description: null, defaultBranch: 'main', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastPushAt: null, source: null, readOnly: false, remote: 'https://example.com/repo.git' };
      const initialize = vi.spyOn(ArtifactsCodeStore.prototype, 'ensureEmptyProject').mockResolvedValue(repository);
      const fork = vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(repository);
      const committed = vi.spyOn(committedOrigins, 'committedBrowserOrigins').mockResolvedValue({ commit, origins: [{ pattern: 'bundle.example.com', hash: await browserOriginHash('bundle.example.com') }] });
      // Stubs are per object context: this one is used from inside the workspace object.
      const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${p.projectId}`);
      try {
        const legacy = await instance.refreshBrowserOrigins(p.identity);
        expect(legacy.source).toEqual({ kind: 'repository', commit });
        expect(legacy.state.browserOrigins.map(origin => origin.pattern)).toEqual(['bundle.example.com']);
        expect(await authority.saveEnvironmentRevision({ expected: null, snapshot: snapshot('# Crumb', 'example.com'), summary: 'Sites', by: 'lead', via: null })).toMatchObject({ revision: { n: 1 } });
        const current = await instance.refreshBrowserOrigins(p.identity);
        expect(current.source).toEqual({ kind: 'environment', n: 1 });
        expect(current.state.browserOrigins.map(origin => origin.pattern)).toEqual(['example.com']);
        expect(committed).toHaveBeenCalledTimes(1);
      } finally {
        committed.mockRestore(); fork.mockRestore(); initialize.mockRestore();
      }
    });
  });
});
