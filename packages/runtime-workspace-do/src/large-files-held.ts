import type { RuntimeGitCheckpoint } from './artifacts-snapshot.js';
import type { LeftOutLargeFiles } from './artifacts-merge.js';
import { RuntimeGitCheckpointSchema } from '@gitspace/protocol-runtime';
import { z } from 'zod';

/** Which large files were held back in which version, and which a version gave a machine again after it had left them
 * out: what `LeftOutLargeFiles` needs of a machine of a release before rc.145. */
export class LargeFilesHeld {
  constructor(private readonly sql: Pick<SqlStorage, 'exec'>) {
    sql.exec('CREATE TABLE IF NOT EXISTS runtime_lfs_given(machine TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY(machine,repo,path,oid)) WITHOUT ROWID');
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_lfs_held'").toArray().length) return;
    sql.exec('CREATE TABLE runtime_lfs_held(repo TEXT NOT NULL, path TEXT NOT NULL, tree TEXT NOT NULL, PRIMARY KEY(repo,path,tree)) WITHOUT ROWID');
    // The versions made before this table: a machine may have left out a file of one already.
    const before = new Map<string, RuntimeGitCheckpoint>();
    for (const row of sql.exec<{ repo: string; checkpoint: string }>("SELECT repo,checkpoint FROM runtime_code_commits WHERE json_extract(checkpoint,'$.lfs') IS NOT NULL ORDER BY rowid")) {
      const version = RuntimeGitCheckpointSchema.parse(JSON.parse(row.checkpoint));
      this.note(row.repo, before.get(row.repo) ?? null, version);
      before.set(row.repo, version);
    }
  }

  /** Notes the files `version` holds back, once while they stay held back on one commit: what stands in the version at
   * such a path changes only with a commit. */
  note(repo: string, previous: RuntimeGitCheckpoint | null, version: RuntimeGitCheckpoint): void {
    const already = new Set(previous?.headCommit === version.headCommit ? previous.lfs?.heldBack.map(file => file.path) : []);
    for (const { path } of version.lfs?.heldBack ?? []) if (!already.has(path)) this.sql.exec('INSERT OR IGNORE INTO runtime_lfs_held(repo,path,tree) VALUES(?,?,?)', repo, path, version.worktreeTree);
  }

  /** For the snapshot `id` of `machine`: undefined when no file was ever held back. `kept` hears the files that stay. */
  leftOut(repo: string, machine: string, id: string, kept: LeftOutLargeFiles['kept']): LeftOutLargeFiles | undefined {
    const held = new Map<string, string[]>();
    for (const { path, tree } of this.sql.exec<{ path: string; tree: string }>('SELECT path,tree FROM runtime_lfs_held WHERE repo=?', repo)) held.set(path, [...held.get(path) ?? [], tree]);
    if (!held.size) return undefined;
    const prefix = `${machine}:${repo ? `${repo}:` : ''}refs/`;
    const row = this.sql.exec<{ input: string }>('SELECT input FROM runtime_machine_publications WHERE pending IS NULL AND id<>? AND substr(id,1,length(?))=? ORDER BY rowid DESC LIMIT 1', id, prefix, prefix).toArray()[0];
    const sent = row ? z.object({ checkpoint: RuntimeGitCheckpointSchema }).parse(JSON.parse(row.input)).checkpoint.worktreeTree : null;
    return { held, sent, kept, given: (path, oid) => this.sql.exec('SELECT 1 FROM runtime_lfs_given WHERE machine=? AND repo=? AND path=? AND oid=?', machine, repo, path, oid).toArray().length > 0 };
  }

  /** The machine gets `version`, which has these files it had left out. It would leave out again one held back now. */
  give(repo: string, machine: string, version: RuntimeGitCheckpoint, files: readonly { path: string; oid: string }[]): void {
    for (const { path, oid } of files) if (!version.lfs?.heldBack.some(file => file.path === path)) this.sql.exec('INSERT OR IGNORE INTO runtime_lfs_given(machine,repo,path,oid) VALUES(?,?,?,?)', machine, repo, path, oid);
  }
}
