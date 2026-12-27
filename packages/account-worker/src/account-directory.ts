import { accountObject } from './account-objects.js';
import { z } from 'zod';
import { cloudProjectOperationSchema, cloudProjectSummarySchema, cloudWorkspaceDefinitionSchema, type CloudProjectOperation, type CloudWorkspaceDefinition } from '@gitspace/protocol/project-authority';
import { accountDirectorySnapshotSchema, type AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';
import { streamCursorSchema } from '@gitspace/protocol-sync';
import { emptyRelations, SpaceAuthorityRecordSchema, WorkspaceRelationsSchema, type WorkspaceRelations } from '@gitspace/protocol-workspace';
import { RuntimeIdentitySchema, RuntimeMachineOutOfStepSchema } from '@gitspace/protocol-runtime';
import type { CloudProjectSummary } from '@gitspace/protocol';

export const directoryPublicationSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('project'), cursor: streamCursorSchema, project: cloudProjectSummarySchema, workspaces: z.array(cloudWorkspaceDefinitionSchema), operations: z.array(cloudProjectOperationSchema).default([]),
    /** Each workspace's relations by workspace id; a workspace without a row has none. */
    relations: z.record(z.string(), WorkspaceRelationsSchema) }),
  /** `runtime` is set once the space has cloud runtime state; such a workspace lives in the cloud and its legacy placement is ignored.
   * `outOfStep`: the attached machines whose copy of it fails to sync. */
  z.object({ source: z.literal('space'), cursor: streamCursorSchema, state: SpaceAuthorityRecordSchema.nullable(), runtime: RuntimeIdentitySchema.nullable().default(null), attachedMachineIds: z.array(z.string()).default([]), outOfStep: z.array(RuntimeMachineOutOfStepSchema).optional() }),
  z.object({ source: z.literal('fleet'), cursor: streamCursorSchema, machines: accountDirectorySnapshotSchema.shape.machines, machineWorkspaces: z.record(z.string(), z.array(z.string())).optional() }),
]);
export type DirectoryPublication = z.infer<typeof directoryPublicationSchema>;
export type DirectorySource = DirectoryPublication extends infer P ? P extends DirectoryPublication ? Omit<P, 'cursor'> : never : never;
interface SourceRow extends Record<string, SqlStorageValue> { cursor: number; value_json: string }

/** Sends this source's current directory entry to the account's socket object after each change. A failed send is
 * logged; the source's next change sends its whole entry again. */
export class DirectoryPublisher {
  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS directory_version(id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL)');
    // One-time: the version continues from the retired outbox's, so the directory keeps accepting this source.
    if (ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='directory_outbox'").toArray().length) {
      ctx.storage.sql.exec('INSERT OR IGNORE INTO directory_version(id,cursor) SELECT 1,cursor FROM directory_outbox WHERE singleton=1');
      ctx.storage.sql.exec('DROP TABLE directory_outbox');
    }
  }
  version(): number {
    return this.ctx.storage.sql.exec<{ cursor: number }>('SELECT cursor FROM directory_version WHERE id=1').toArray()[0]?.cursor ?? 0;
  }
  /** This source's entry under a new version, newer than every entry it published before. */
  next<Source extends DirectorySource>(source: Source): Source & { cursor: number } {
    const cursor = streamCursorSchema.parse(this.ctx.storage.sql.exec<{ cursor: number }>('INSERT INTO directory_version(id,cursor) VALUES(1,1) ON CONFLICT(id) DO UPDATE SET cursor=cursor+1 RETURNING cursor').one().cursor);
    return { ...source, cursor };
  }
  /** After the source's change committed. */
  publish(source: DirectorySource): void {
    const publication = this.next(source);
    // Never fails the source's change: the next change sends the whole entry again.
    this.ctx.waitUntil(Promise.resolve().then(() => accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).publishDirectory(publication))
      .then(() => undefined, (error: unknown) => console.error(JSON.stringify({ event: 'directory_publication_failed', source: source.source, message: error instanceof Error ? error.message : String(error) }))));
  }
}

/** Projection only: source cursors fence duplicates, reordering and late migration reads. */
export class AccountDirectoryProjection {
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS directory_sources(source TEXT NOT NULL,source_id TEXT NOT NULL,cursor INTEGER NOT NULL,value_json TEXT NOT NULL,PRIMARY KEY(source,source_id));
      CREATE TABLE IF NOT EXISTS directory_metadata(name TEXT PRIMARY KEY,value INTEGER NOT NULL);`);
  }
  hydrated(): boolean {
    return this.storage.sql.exec('SELECT value FROM directory_metadata WHERE name=\'hydrated\'').toArray().length > 0;
  }
  finishHydration(): void { this.storage.sql.exec('INSERT OR IGNORE INTO directory_metadata(name,value) VALUES(\'hydrated\',1)'); }
  /** Projects whose entry was stored before entries carried relations. */
  projectsWithoutRelations(): string[] {
    return this.storage.sql.exec<{ source_id: string }>("SELECT source_id FROM directory_sources WHERE source='project' AND json_extract(value_json,'$.relations') IS NULL").toArray().map((row) => row.source_id);
  }
  /** The workspaces a project's stored entry names. */
  workspacesOf(projectId: string): string[] {
    return this.storage.sql.exec<{ id: string }>("SELECT json_extract(workspace.value,'$.id') AS id FROM directory_sources, json_each(value_json,'$.workspaces') AS workspace WHERE source='project' AND source_id=?", projectId).toArray().map((row) => row.id);
  }
  apply(publication: DirectoryPublication): boolean {
    const id = publication.source === 'project' ? publication.project.id : publication.source === 'space' ? publication.state?.spaceId ?? publication.runtime?.workspaceId : 'fleet';
    if (id === undefined) return false;
    return this.storage.sql.exec(`INSERT INTO directory_sources(source,source_id,cursor,value_json) VALUES(?,?,?,?)
      ON CONFLICT(source,source_id) DO UPDATE SET cursor=excluded.cursor,value_json=excluded.value_json WHERE excluded.cursor>directory_sources.cursor`,
    publication.source, id, publication.cursor, JSON.stringify(publication)).rowsWritten > 0;
  }
  snapshot(projects: CloudProjectSummary[]): AccountDirectorySnapshot {
    const visible = projects.filter((project) => project.lifecycle !== 'deleting');
    const ids = new Set(visible.map((project) => project.id));
    const sources = this.storage.sql.exec<SourceRow>('SELECT cursor,value_json FROM directory_sources ORDER BY source,source_id').toArray()
      .map((row) => JSON.parse(row.value_json) as DirectoryPublication);
    const definitions: CloudWorkspaceDefinition[] = [];
    const operations: CloudProjectOperation[] = [];
    const relations: Record<string, WorkspaceRelations | null> = {};
    const projectRevisions: Record<string, number> = Object.fromEntries(visible.map((project) => [project.id, 0]));
    let machines: AccountDirectorySnapshot['machines'] = [];
    let fleetWorkspaces: Record<string, string[]> = {};
    for (const source of sources) {
      if (source.source === 'fleet') {
        machines = source.machines;
        fleetWorkspaces = source.machineWorkspaces ?? {};
      }
      if (source.source === 'project' && ids.has(source.project.id)) {
        projectRevisions[source.project.id] = source.cursor;
        definitions.push(...source.workspaces.filter((workspace) => workspace.projectId === source.project.id));
        // Rows stored before `operations` existed decode without it.
        operations.push(...(source.operations ?? []));
        // Rows stored before `relations` existed decode without it: their workspaces' relations are unknown until the
        // directory reads the project again.
        const stored: Readonly<Record<string, WorkspaceRelations>> | undefined = source.relations;
        for (const workspace of source.workspaces) relations[workspace.id] = stored ? stored[workspace.id] ?? emptyRelations() : null;
      }
    }
    // Rows stored before `runtime` existed decode without it.
    const cloud = new Set<string>(sources.flatMap((source) => source.source === 'space' && source.runtime ? [source.runtime.workspaceId] : []));
    const attachedBySpace = new Map<string, Set<string>>();
    for (const [workspaceId, idsForWorkspace] of Object.entries(fleetWorkspaces)) {
      if (idsForWorkspace.length > 0) attachedBySpace.set(workspaceId, new Set(idsForWorkspace));
    }
    for (const source of sources) {
      if (source.source === 'space' && source.runtime && (source.attachedMachineIds?.length ?? 0) > 0) {
        const set = attachedBySpace.get(source.runtime.workspaceId) ?? new Set<string>();
        for (const machineId of source.attachedMachineIds!) set.add(machineId);
        attachedBySpace.set(source.runtime.workspaceId, set);
      }
    }
    const outOfStep = new Map<string, NonNullable<AccountDirectorySnapshot['workspaces'][number]['outOfStep']>>(sources.flatMap((source) => source.source === 'space' && source.runtime && source.outOfStep?.length ? [[source.runtime.workspaceId, source.outOfStep]] : []));
    const workspaces = definitions.map((workspace) => {
      const attached = attachedBySpace.get(workspace.id), behind = outOfStep.get(workspace.id);
      return { ...workspace, cloudRuntime: cloud.has(workspace.id), relations: relations[workspace.id] ?? null, ...(attached && attached.size > 0 ? { attachedMachineIds: [...attached].sort() } : {}), ...(behind ? { outOfStep: behind } : {}) };
    });
    const bySpace = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    const byMachine = new Map(machines.map((machine) => [machine.id, machine]));
    const placements: AccountDirectorySnapshot['placements'] = [];
    for (const source of sources) {
      if (source.source !== 'space' || !source.state) continue;
      const state = source.state;
      const definition = bySpace.get(state.spaceId);
      // A cloud workspace has no placement: machines only attach to it as execution caches.
      if (!definition || definition.projectId !== state.projectId || definition.cloudRuntime) continue;
      const machine = state.machineId ? byMachine.get(state.machineId) : undefined;
      placements.push({ spaceId: state.spaceId, projectId: state.projectId, kind: definition.kind, holderId: state.machineId ?? 'unassigned', state: state.state, generation: state.generation,
        endpoint: machine?.state === 'online' && machine.desiredState === 'online' ? machine.rpcEndpoint : null });
    }
    return { projects: visible, workspaces, placements, machines, projectRevisions, operations };
  }
}
