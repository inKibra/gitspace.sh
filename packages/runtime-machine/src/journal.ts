import { Database } from 'bun:sqlite';
import { RuntimeAttachmentSchema, RuntimeToolResultSchema, WorkspaceRepositorySchema, type RuntimeToolResult } from '@gitspace/protocol-runtime';
import { checkoutRootOf, workspaceRepositories, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { z } from 'zod';

/** `repositories`: the workspace's repositories from its assignment; absent means the default, one repository at `.`. */
const LocalAttachmentSchema = z.object({ attachment: RuntimeAttachmentSchema, rootPath: z.string().min(1), executionSecret: z.string().min(1), prerequisitesComplete: z.boolean(), repositories: z.array(WorkspaceRepositorySchema).optional() });
export type LocalAttachment = z.infer<typeof LocalAttachmentSchema>;

/** The repository the checkout's source and checkpoint belong to, and its Git root: the workspace's first repository.
 * `list` is the workspace's repositories. */
export function checkpointRepository(local: LocalAttachment): { list: WorkspaceRepository[]; repo: WorkspaceRepository; root: string } {
  const list = workspaceRepositories(local);
  const repo = list[0];
  if (!repo) throw new Error(`Workspace ${local.attachment.workspaceId} has no repositories`);
  return { list, repo, root: checkoutRootOf(list, local.rootPath, repo.repoId) };
}

/** A workspace repository and its Git root on the machine. */
export interface CheckoutRepository { repo: WorkspaceRepository; root: string }
/** Every repository of the checkout and its Git root, in the workspace's order: the first is `checkpointRepository`'s. */
export function checkpointRepositories(local: LocalAttachment): CheckoutRepository[] {
  const list = workspaceRepositories(local);
  return list.map(repo => ({ repo, root: checkoutRootOf(list, local.rootPath, repo.repoId) }));
}
/** The `repoId` a repository of the checkout is keyed by where the first keeps the key it had before there were others
 * (journal rows, origin grants, origin caches): absent for the first. */
export function extraRepoId(local: LocalAttachment, target: Pick<CheckoutRepository, 'repo'>): string | undefined {
  return workspaceRepositories(local)[0]?.repoId === target.repo.repoId ? undefined : target.repo.repoId;
}
const RowSchema = z.object({ payload: z.string() });

/** How long the record of a call that started and left no result is kept: far longer than the cloud asks for one. */
const STARTED_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
/** The machine's local checkouts (one row per attachment), staged AST proposals, the calls that have started, and the
 * results of those finished in the last day, so a call sent again is answered and never made twice. */
export class ExecutorJournal {
  private readonly database: Database;
  constructor(path: string, options: { readonly?: boolean } = {}) {
    this.database = new Database(path, options.readonly ? { readonly: true } : { create: true });
    if (options.readonly) return;
    this.database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS executor_attachments (id TEXT PRIMARY KEY, payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS executor_proposals(id TEXT PRIMARY KEY, payload TEXT NOT NULL); DROP TABLE IF EXISTS executor_attempts;');
    // Attempt ids are unique only within one workspace (`tool:<pi task id>`), so results are kept per attachment: keyed by
    // the attempt alone, one workspace's command refused another's with the same id. Old rows are 24-hour replay records.
    if (!this.database.query('PRAGMA table_info(executor_results)').all().some(column => z.object({ name: z.string() }).parse(column).name === 'attachment_id')) this.database.exec('DROP TABLE IF EXISTS executor_results');
    this.database.exec('CREATE TABLE IF NOT EXISTS executor_results(attachment_id TEXT NOT NULL, attempt_id TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY(attachment_id, attempt_id))');
    // Older releases don't know this table and leave it alone.
    this.database.exec('CREATE TABLE IF NOT EXISTS executor_started(attachment_id TEXT NOT NULL, attempt_id TEXT NOT NULL, fingerprint TEXT NOT NULL, started_at INTEGER NOT NULL, PRIMARY KEY(attachment_id, attempt_id))');
    // Rows from the old attachment lifecycle: lost/draining become detached and an old-shape cache observation is
    // dropped (the next heartbeat sends a new one). A row that still does not parse is removed; the cloud reassigns it.
    const OldRowSchema = z.object({ id: z.string(), payload: z.string() });
    for (const row of this.database.query('SELECT id, payload FROM executor_attachments').all().map(value => OldRowSchema.parse(value))) {
      if (LocalAttachmentSchema.safeParse(JSON.parse(row.payload)).success) continue;
      const old = z.object({ attachment: z.record(z.string(), z.unknown()) }).passthrough().safeParse(JSON.parse(row.payload));
      const state = old.success ? old.data.attachment.state : undefined;
      const upgraded = old.success ? LocalAttachmentSchema.safeParse({ ...old.data, attachment: { ...old.data.attachment, state: state === 'attaching' || state === 'ready' ? state : 'detached', cache: undefined, failure: null } }) : undefined;
      if (upgraded?.success) this.database.query('UPDATE executor_attachments SET payload=? WHERE id=?').run(JSON.stringify(upgraded.data), row.id);
      else this.database.query('DELETE FROM executor_attachments WHERE id=?').run(row.id);
    }
  }
  attachment(id: string): LocalAttachment | null {
    const row = this.database.query('SELECT payload FROM executor_attachments WHERE id = ?').get(id);
    return row === null ? null : LocalAttachmentSchema.parse(JSON.parse(RowSchema.parse(row).payload));
  }
  attachments(): LocalAttachment[] {
    return this.database.query('SELECT payload FROM executor_attachments').all().map(row => LocalAttachmentSchema.parse(JSON.parse(RowSchema.parse(row).payload)));
  }
  installAttachment(value: LocalAttachment): void {
    const record = LocalAttachmentSchema.parse(value);
    const previous = this.attachment(record.attachment.attachmentId);
    if (previous && (previous.attachment.generation > record.attachment.generation || previous.attachment.machineId !== record.attachment.machineId || previous.attachment.workspaceId !== record.attachment.workspaceId || previous.attachment.projectId !== record.attachment.projectId)) throw new Error('Attachment identity or generation conflict');
    for (const other of this.attachments()) {
      if (other.attachment.attachmentId === record.attachment.attachmentId || other.attachment.workspaceId !== record.attachment.workspaceId || other.attachment.projectId !== record.attachment.projectId) continue;
      if (other.attachment.generation > record.attachment.generation) throw new Error('New cache attachment has stale authority generation');
      if (other.attachment.state !== 'detached') {
        this.database.query('UPDATE executor_attachments SET payload=? WHERE id=?').run(JSON.stringify({ ...other, attachment: { ...other.attachment, state: 'detached' } }), other.attachment.attachmentId);
      }
    }
    this.database.query('INSERT INTO executor_attachments(id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(record.attachment.attachmentId, JSON.stringify(record));
  }
  /** Forgets a checkout removed from disk, with its kept command results. */
  removeAttachment(id: string): void {
    this.database.query('DELETE FROM executor_attachments WHERE id=?').run(id);
    this.database.query('DELETE FROM executor_results WHERE attachment_id=?').run(id);
    this.database.query('DELETE FROM executor_started WHERE attachment_id=?').run(id);
  }
  proposal(id: string): unknown | null {
    const row = this.database.query('SELECT payload FROM executor_proposals WHERE id=?').get(id);
    return row === null ? null : JSON.parse(RowSchema.parse(row).payload);
  }
  saveProposal(id: string, value: unknown): void { this.database.query('INSERT INTO executor_proposals(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(id, JSON.stringify(value)); }
  /** A finished command's result and the fingerprint of the dispatch that ran it. */
  executionResult(attachmentId: string, attemptId: string): { fingerprint: string; result: RuntimeToolResult } | null {
    const row = this.database.query('SELECT fingerprint, result FROM executor_results WHERE attachment_id = ? AND attempt_id = ?').get(attachmentId, attemptId);
    if (row === null) return null;
    const { fingerprint, result } = z.object({ fingerprint: z.string(), result: z.string() }).parse(row);
    return { fingerprint, result: RuntimeToolResultSchema.parse(JSON.parse(result)) };
  }
  /** Records that a call's effect begins now. A process that ends before the result is saved leaves the record. */
  startExecution(attachmentId: string, attemptId: string, fingerprint: string): void {
    const now = Date.now();
    this.database.query('DELETE FROM executor_started WHERE started_at < ?').run(now - STARTED_KEPT_MS);
    this.database.query('INSERT OR REPLACE INTO executor_started(attachment_id, attempt_id, fingerprint, started_at) VALUES (?, ?, ?, ?)').run(attachmentId, attemptId, fingerprint, now);
  }
  /** The fingerprint of the dispatch that started a call without a saved result, null when none did. */
  startedExecution(attachmentId: string, attemptId: string): string | null {
    const row = this.database.query('SELECT fingerprint FROM executor_started WHERE attachment_id = ? AND attempt_id = ?').get(attachmentId, attemptId);
    return row === null ? null : z.object({ fingerprint: z.string() }).parse(row).fingerprint;
  }
  saveExecutionResult(attachmentId: string, attemptId: string, fingerprint: string, result: RuntimeToolResult): void {
    const now = Date.now();
    this.database.transaction(() => {
      this.database.query('DELETE FROM executor_results WHERE completed_at < ?').run(now - 24 * 60 * 60 * 1000);
      this.database.query('INSERT OR REPLACE INTO executor_results(attachment_id, attempt_id, fingerprint, result, completed_at) VALUES (?, ?, ?, ?, ?)').run(attachmentId, attemptId, fingerprint, JSON.stringify(result), now);
      this.database.query('DELETE FROM executor_started WHERE attachment_id = ? AND attempt_id = ?').run(attachmentId, attemptId);
    })();
  }
  close(): void { this.database.close(); }
}
