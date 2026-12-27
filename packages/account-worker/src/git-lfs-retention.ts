import { z } from 'zod';
import { GitLfsObjectSchema, GitLfsSnapshotSchema, UNCOMMITTED_LFS_MAX_BYTES, type GitLfsObject } from '@gitspace/protocol-workspace';

export const RetainedLfsSnapshotSchema = z.object({
  snapshotId: z.string().min(1), workspaceId: z.string().min(1), kind: z.enum(['runtime', 'portable', 'migration']),
  objects: GitLfsSnapshotSchema.shape.objects,
});
export type RetainedLfsSnapshot = z.infer<typeof RetainedLfsSnapshotSchema>;

/** Project-owned inventories; migration roots survive edits until their owning workspace is deleted. A snapshot's objects
 * stay for good, but those no commit holds: they stay while a workspace's version or a machine names them (`hold`), and
 * then go (`takeLoose`). */
export class GitLfsRetention {
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS lfs_objects(oid TEXT PRIMARY KEY, size INTEGER NOT NULL, deleting INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS lfs_references(owner TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY(owner,oid));
      CREATE INDEX IF NOT EXISTS lfs_references_oid ON lfs_references(oid);
      CREATE TABLE IF NOT EXISTS lfs_snapshots(snapshot_id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,kind TEXT NOT NULL,inventory TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lfs_uncommitted(workspace_id TEXT NOT NULL, owner TEXT NOT NULL, oid TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY(workspace_id,owner,oid)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS lfs_uncommitted_oid ON lfs_uncommitted(oid);
      DROP TABLE IF EXISTS lfs_origin_sources;`);
    // `loose`: once held for a file no commit holds, so it goes when nothing names it any more.
    if (!storage.sql.exec<{ name: string }>('PRAGMA table_info(lfs_objects)').toArray().some(column => column.name === 'loose')) storage.sql.exec('ALTER TABLE lfs_objects ADD COLUMN loose INTEGER NOT NULL DEFAULT 0');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS lfs_objects_loose ON lfs_objects(oid) WHERE loose=1');
  }

  /** The objects of `workspaceId`'s large files that no commit holds, in place of those `owner` named before: a machine's
   * checkout, until the version has them, or null, the version. */
  hold(workspaceId: string, owner: string | null, objects: readonly GitLfsObject[]): void {
    this.storage.transactionSync(() => {
      this.storage.sql.exec('DELETE FROM lfs_uncommitted WHERE workspace_id=? AND owner=?', workspaceId, owner ?? '');
      for (const { oid, size } of objects) {
        this.storage.sql.exec('INSERT INTO lfs_objects(oid,size,loose) VALUES(?,?,1) ON CONFLICT(oid) DO UPDATE SET loose=1', oid, size);
        this.storage.sql.exec('INSERT OR IGNORE INTO lfs_uncommitted(workspace_id,owner,oid,size) VALUES(?,?,?,?)', workspaceId, owner ?? '', oid, size);
        if (owner === null) this.storage.sql.exec("DELETE FROM lfs_uncommitted WHERE workspace_id=? AND owner<>'' AND oid=?", workspaceId, oid);
      }
    });
  }

  /** Those of `objects`, in order, that fit into what the project may keep (`UNCOMMITTED_LFS_MAX_BYTES`) without what
   * `owner` held before. */
  room(workspaceId: string, owner: string, objects: readonly GitLfsObject[]): GitLfsObject[] {
    const others = new Map(this.storage.sql.exec<{ oid: string; size: number }>('SELECT DISTINCT oid,size FROM lfs_uncommitted WHERE NOT (workspace_id=? AND owner=?)', workspaceId, owner).toArray().map(row => [row.oid, row.size]));
    let used = [...others.values()].reduce((sum, size) => sum + size, 0);
    return objects.filter(({ oid, size }) => {
      if (others.has(oid)) return true;
      if (used + size > UNCOMMITTED_LFS_MAX_BYTES) return false;
      used += size;
      others.set(oid, size);
      return true;
    });
  }

  uncommittedBytes(): number {
    return this.storage.sql.exec<{ bytes: number }>('SELECT COALESCE(SUM(size),0) AS bytes FROM (SELECT DISTINCT oid,size FROM lfs_uncommitted)').one().bytes;
  }

  /** A deleted workspace names none any more. */
  dropWorkspace(workspaceId: string): void { this.storage.sql.exec('DELETE FROM lfs_uncommitted WHERE workspace_id=?', workspaceId); }

  /** Whether one of `objects` is being removed from the store (`takeLoose`). */
  removing(objects: readonly GitLfsObject[]): boolean {
    return objects.some(({ oid }) => this.storage.sql.exec('SELECT 1 FROM lfs_objects WHERE oid=? AND deleting=1', oid).toArray().length > 0);
  }

  /** Marks objects nothing names any more as being removed, those of an unfinished removal included; `removed` ends it. */
  takeLoose(): string[] {
    return this.storage.sql.exec<{ oid: string }>(`UPDATE lfs_objects SET deleting=1 WHERE oid IN (SELECT oid FROM lfs_objects o WHERE loose=1
      AND NOT EXISTS (SELECT 1 FROM lfs_references r WHERE r.oid=o.oid) AND NOT EXISTS (SELECT 1 FROM lfs_uncommitted u WHERE u.oid=o.oid) LIMIT 500) RETURNING oid`).toArray().map(row => row.oid);
  }

  removed(oids: readonly string[]): void {
    this.storage.sql.exec('DELETE FROM lfs_objects WHERE deleting=1 AND oid IN (SELECT value FROM json_each(?))', JSON.stringify(oids));
  }

  retain(owner: string, objects: readonly GitLfsObject[]): void {
    if (!owner) throw new Error('LFS retention owner is required');
    const verified = objects.map(object => GitLfsObjectSchema.parse(object));
    this.storage.transactionSync(() => {
      for (const object of verified) {
        const previous = this.storage.sql.exec<{ size: number }>('SELECT size FROM lfs_objects WHERE oid=?', object.oid).toArray()[0];
        if (previous && previous.size !== object.size) throw new Error('LFS object size conflicts with retained identity');
        this.storage.sql.exec('INSERT OR IGNORE INTO lfs_objects(oid,size) VALUES(?,?)', object.oid, object.size);
        this.storage.sql.exec('INSERT OR IGNORE INTO lfs_references(owner,oid) VALUES(?,?)', owner, object.oid);
      }
    });
  }

  snapshot(input: RetainedLfsSnapshot): void {
    const snapshot = RetainedLfsSnapshotSchema.parse(input);
    this.storage.transactionSync(() => {
      const previous = this.storage.sql.exec<{ inventory: string }>('SELECT inventory FROM lfs_snapshots WHERE snapshot_id=?', snapshot.snapshotId).toArray()[0];
      if (previous) {
        const accepted = RetainedLfsSnapshotSchema.parse(JSON.parse(previous.inventory));
        if (accepted.workspaceId !== snapshot.workspaceId || accepted.kind !== snapshot.kind || accepted.objects.length !== snapshot.objects.length || accepted.objects.some(object => !snapshot.objects.some(candidate => candidate.oid === object.oid && candidate.size === object.size))) throw new Error('LFS snapshot identity changed');
        snapshot.objects = snapshot.objects.map(object => {
          const previousObject = accepted.objects.find(candidate => candidate.oid === object.oid);
          return previousObject?.source === 'origin' ? previousObject : object;
        });
      }
      this.retain(`snapshot:${snapshot.snapshotId}`, snapshot.objects.filter(object => object.source === 'r2' && !object.uncommitted));
      this.storage.sql.exec('INSERT INTO lfs_snapshots VALUES(?,?,?,?) ON CONFLICT(snapshot_id) DO UPDATE SET inventory=excluded.inventory WHERE inventory IS NOT excluded.inventory', snapshot.snapshotId, snapshot.workspaceId, snapshot.kind, JSON.stringify(snapshot));
    });
  }

  release(owner: string): void { this.storage.sql.exec('DELETE FROM lfs_references WHERE owner=?', owner); }
}
