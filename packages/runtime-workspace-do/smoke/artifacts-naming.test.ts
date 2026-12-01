import { test, expect } from 'bun:test';
import { artifactsRepositoryOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime';
import { cloudRepositoryOf } from '../src/cloud-files.js';

const list = workspaceRepositories({ repositories: [{ repoId: 'origin', path: 'app' }, { repoId: 'lib', path: 'vendor/lib' }, { repoId: 'docs', path: 'docs' }] });

test('the first repository keeps workspace-<id>', () => {
  expect(artifactsRepositoryOf(list, 'ws-1', 'origin')).toBe('workspace-ws-1');
  expect(artifactsRepositoryOf(workspaceRepositories({}), 'ws-1', 'origin')).toBe('workspace-ws-1');
  expect(cloudRepositoryOf(list, 'ws-1', list[0]!)).toBe('workspace-ws-1');
});

test('an extra repository is repo- and 32 hex digits, stable per workspace and repository', () => {
  const lib = artifactsRepositoryOf(list, 'ws-1', 'lib');
  expect(lib).toMatch(/^repo-[0-9a-f]{32}$/u);
  expect(artifactsRepositoryOf(list, 'ws-1', 'lib')).toBe(lib);
  expect(new Set([lib, artifactsRepositoryOf(list, 'ws-1', 'docs'), artifactsRepositoryOf(list, 'ws-2', 'lib')]).size).toBe(3);
  // The pair is encoded unambiguously: moving a dash between the ids changes the name.
  const split = workspaceRepositories({ repositories: [{ repoId: 'origin', path: 'a' }, { repoId: 'b-c', path: 'b' }, { repoId: 'c', path: 'c' }] });
  expect(artifactsRepositoryOf(split, 'a', 'b-c')).not.toBe(artifactsRepositoryOf(split, 'a-b', 'c'));
  // Naming an extra repository gives it no cloud checkout until the workspace state holds its entry.
  expect(() => cloudRepositoryOf(list, 'ws-1', list[1]!)).toThrow('Repository lib at vendor/lib has no cloud checkout');
  expect(() => cloudRepositoryOf(list, 'ws-1', list[1]!, {})).toThrow('Repository lib at vendor/lib has no cloud checkout');
  const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/spaces/ws-1/checkpoints', branch: 'main', headCommit: '1'.repeat(40), indexCommit: '2'.repeat(40), trackedWorktreeCommit: '3'.repeat(40), worktreeCommit: '4'.repeat(40), indexTree: '5'.repeat(40), worktreeTree: '6'.repeat(40) });
  expect(cloudRepositoryOf(list, 'ws-1', list[1]!, { lib: { path: 'vendor/lib', branch: 'main', head: checkpoint.headCommit, checkpoint } })).toBe(lib);
});

test('no extra repository takes another workspace first repository name', () => {
  // Under `workspace-<id>-<repo>`, workspace `a` with repository `b` would have been workspace `a-b`'s first repository.
  const extra = artifactsRepositoryOf(workspaceRepositories({ repositories: [{ repoId: 'origin', path: 'x' }, { repoId: 'b', path: 'b' }] }), 'a', 'b');
  expect(extra).not.toBe(artifactsRepositoryOf(workspaceRepositories({}), 'a-b', 'origin'));
  expect(extra.startsWith('workspace-')).toBe(false);
});

test('a repository outside the list has no name', () => {
  expect(() => artifactsRepositoryOf(list, 'ws-1', 'missing')).toThrow('missing names no repository of the workspace');
});
