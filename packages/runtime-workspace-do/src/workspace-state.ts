import { canonicalJson, RuntimeGitCheckpointSchema, WorkspaceStateSchema, type RuntimeGitCheckpoint, type WorkspaceRepositoryState, type WorkspaceState } from '@gitspace/protocol-runtime';
import type { WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';

/** A checkpoint's identity for comparisons: an LFS object counts by its `oid` and `size` only, so a change of where it
 * is stored is no change. */
export const checkpointIdentity = (checkpoint: RuntimeGitCheckpoint) => canonicalJson({ ...checkpoint, ...(checkpoint.lfs ? { lfs: { ...checkpoint.lfs, objects: checkpoint.lfs.objects.map(({ oid, size }) => ({ oid, size })) } } : {}) });

/** A repository's entry for `checkpoint`: its mount path from the workspace's list, its branch and head from the checkpoint. */
export function workspaceRepositoryState(repo: WorkspaceRepository, checkpoint: RuntimeGitCheckpoint): WorkspaceRepositoryState {
  return { path: repo.path, branch: checkpoint.branch, head: checkpoint.headCommit, checkpoint };
}

/** The workspace's state as read, and the version of the stored row (0 when there is none): the version
 * `advanceWorkspaceState` expects. They differ when the row is stale. */
export interface WorkspaceStateRead { state: WorkspaceState; stored: number }

function createTables(storage: DurableObjectStorage): void {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_code_snapshot(singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL)');
  storage.sql.exec('CREATE TABLE IF NOT EXISTS runtime_workspace_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, repositories_json TEXT NOT NULL)');
}

/** The workspace's state. `runtime_code_snapshot` holds the first repository's checkpoint and is authoritative for it:
 * the first repository's entry is always derived from it. Without a stored row the state is version 0. A row whose
 * first-repository checkpoint differs from it was left behind by a worker that does not write the row; it reads one
 * version past the row. */
export function readWorkspaceState(storage: DurableObjectStorage, first: WorkspaceRepository): WorkspaceStateRead {
  createTables(storage);
  const snapshot = storage.sql.exec<{ checkpoint: string }>('SELECT checkpoint FROM runtime_code_snapshot WHERE singleton=1').toArray()[0];
  const row = storage.sql.exec<{ version: number; repositories_json: string }>('SELECT version,repositories_json FROM runtime_workspace_state WHERE singleton=1').toArray()[0];
  const repositories = row ? WorkspaceStateSchema.shape.repositories.parse(JSON.parse(row.repositories_json)) : {};
  const stored = row?.version ?? 0;
  if (!snapshot) return { state: { version: stored, repositories }, stored };
  const checkpoint = RuntimeGitCheckpointSchema.parse(JSON.parse(snapshot.checkpoint));
  const entry = repositories[first.repoId];
  const stale = row !== undefined && (!entry || checkpointIdentity(entry.checkpoint) !== checkpointIdentity(checkpoint));
  return { state: { version: stale ? stored + 1 : stored, repositories: { ...repositories, [first.repoId]: workspaceRepositoryState(first, checkpoint) } }, stored };
}

/** Stores `repositories` as version `expected + 1` if the stored row is still version `expected` (0: no row yet), and
 * throws otherwise. */
export function advanceWorkspaceState(storage: DurableObjectStorage, expected: number, repositories: WorkspaceState['repositories']): WorkspaceState {
  createTables(storage);
  const next = WorkspaceStateSchema.parse({ version: expected + 1, repositories });
  const encoded = JSON.stringify(next.repositories);
  if (expected === 0) storage.sql.exec('INSERT INTO runtime_workspace_state(singleton,version,repositories_json) VALUES(1,?,?) ON CONFLICT(singleton) DO NOTHING', next.version, encoded);
  else storage.sql.exec('UPDATE runtime_workspace_state SET version=?,repositories_json=? WHERE singleton=1 AND version=?', next.version, encoded, expected);
  if (storage.sql.exec<{ changed: number }>('SELECT changes() AS changed').one().changed === 0) throw new Error(`Workspace state is no longer version ${expected}`);
  return next;
}
