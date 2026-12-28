// Which workspace has the context (`workspace.search`, Cmd+K, the assistant's `find_workspaces`): a search over what each
// workspace was for and what it changed, as people and agents wrote it. The words are the workspace's own (goal, first
// message, Review Guide, changed files), kept by the account's index (`WorkspaceWordsKept`) so that a search opens no
// workspace it has read before; titles of pull requests and issues come from the project's links. No model writes any.
import { z } from 'zod';
import { scopeAllowsProject, type DeviceScope } from '@gitspace/protocol';
import type { AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';
import type { WorkspaceFound, WorkspaceFoundIn } from '@gitspace/protocol/workspace-search';
import { withoutChatAttachments } from '@gitspace/protocol-runtime/chat-attachments';
import { accountObject } from './account-objects.js';
import { isEventText } from './last-words.js';
import type { ProjectViewer } from './project-authority.js';
import type { SubjectLink } from './project-automations.js';
import { acrossRelease } from './release-worker.js';
import { spaceContext } from './space-context-move.js';

/** Characters kept of a goal and of a first message, and changed files kept of a workspace. */
const TEXT_KEPT = 2_000;
const FILES_KEPT = 100;
/** Workspaces read at once, and how long a search waits for them; the rest is read for the next one. */
const READS_AT_ONCE = 8;
const READ_WAIT_MS = 4_000;
/** Characters of an excerpt, and matching files shown. */
const EXCERPT = 140;
const FILES_SHOWN = 3;

const WordsSchema = z.object({ goal: z.string().nullable(), message: z.string().nullable(), guide: z.string().nullable(), files: z.array(z.string()) });
/** What a workspace says of itself: its goal, the first message in it, its Review Guide's headline, its changed files. */
export type SearchWords = z.infer<typeof WordsSchema>;
type Workspace = AccountDirectorySnapshot['workspaces'][number];

/** The first message a person or another agent wrote in a workspace's main conversation, read from its storage without
 * opening its runtime; null before one. What GitSpace told the agent before that is no message, and what a message
 * carries beside the words (answers, comments, files) stands after them and is left out. */
export function firstMessage(sql: SqlStorage): string | null {
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('conversations','entries')").toArray().length < 2) return null;
  for (const { content } of sql.exec<{ content: string | null }>(`SELECT json_extract(record,'$.model[0].content') AS content FROM entries
    WHERE conversation_id=(SELECT id FROM conversations WHERE json_extract(record,'$.parent') IS NULL ORDER BY id LIMIT 1) AND json_extract(record,'$.kind')='pi.user' ORDER BY id LIMIT 20`)) {
    if (!content) continue;
    const parts = content.startsWith('[') ? MessagePartsSchema.safeParse(JSON.parse(content)) : null;
    const text = parts?.success ? parts.data.flatMap((part) => part.type === 'text' && part.text ? [part.text] : []).join('\n') : content;
    if (!isEventText(text)) return withoutChatAttachments(text).split('\n~~~')[0]?.replace(/\s+/gu, ' ').trim().slice(0, TEXT_KEPT) || null;
  }
  return null;
}
const MessagePartsSchema = z.array(z.looseObject({ type: z.string(), text: z.string().optional() }));

/** The words of the account's workspaces, in its index. `wanted` counts how often they may have changed and `read` which
 * of those was read, so a change during a read is read again. */
export class WorkspaceWordsKept {
  readonly #sql: SqlStorage;
  readonly #reading = new Set<string>();
  /** Workspaces that could not be read: not tried again before they change or this object restarts. */
  readonly #failed = new Set<string>();
  #work: Promise<unknown> = Promise.resolve();

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    this.#sql = ctx.storage.sql;
    this.#sql.exec('CREATE TABLE IF NOT EXISTS workspace_words(workspace_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,words_json TEXT,wanted INTEGER NOT NULL,read INTEGER NOT NULL)');
  }

  /** The words of `workspaceId` may be others now. */
  changed(projectId: string, workspaceId: string): void {
    this.#failed.delete(workspaceId);
    this.#sql.exec('INSERT INTO workspace_words(workspace_id,project_id,wanted,read) VALUES(?,?,1,0) ON CONFLICT(workspace_id) DO UPDATE SET project_id=excluded.project_id,wanted=wanted+1', workspaceId, projectId);
  }

  /** A workspace's agent did something: its first message may be there now. */
  worked(projectId: string, workspaceId: string): void {
    const known = this.#sql.exec("SELECT 1 FROM workspace_words WHERE workspace_id=? AND (read<>wanted OR json_extract(words_json,'$.message') IS NOT NULL)", workspaceId).toArray().length > 0;
    if (!known) this.changed(projectId, workspaceId);
  }

  forget(at: { projectId: string } | { workspaceId: string }): void {
    if ('projectId' in at) this.#sql.exec('DELETE FROM workspace_words WHERE project_id=?', at.projectId);
    else this.#sql.exec('DELETE FROM workspace_words WHERE workspace_id=?', at.workspaceId);
  }

  /** The words of `workspaces` by id. Those not read since they changed are read first, the newest workspaces before
   * the others, for at most `READ_WAIT_MS`; what is not back by then is kept for the next search. */
  async of(workspaces: readonly Workspace[]): Promise<Record<string, SearchWords>> {
    const current = new Set(this.#sql.exec<{ id: string }>('SELECT workspace_id AS id FROM workspace_words WHERE read=wanted').toArray().map(({ id }) => id));
    const queue = workspaces.filter(({ id }) => !current.has(id) && !this.#reading.has(id) && !this.#failed.has(id))
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    if (queue.length > 0) {
      for (const { id } of queue) this.#reading.add(id);
      const readers = Array.from({ length: Math.min(READS_AT_ONCE, queue.length) }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) await this.#read(next);
      });
      this.#work = Promise.all([this.#work, ...readers]);
      this.ctx.waitUntil(this.#work);
    }
    if (workspaces.some(({ id }) => this.#reading.has(id))) await Promise.race([this.#work, scheduler.wait(READ_WAIT_MS)]);
    const shown = new Set(workspaces.map(({ id }) => id));
    return Object.fromEntries(this.#sql.exec<{ id: string; words: string }>('SELECT workspace_id AS id,words_json AS words FROM workspace_words WHERE words_json IS NOT NULL').toArray()
      .filter(({ id }) => shown.has(id)).map(({ id, words }) => [id, WordsSchema.parse(JSON.parse(words))]));
  }

  async #read({ id, projectId }: Workspace): Promise<void> {
    try {
      const { env } = this;
      if (this.#sql.exec('SELECT 1 FROM workspace_words WHERE workspace_id=?', id).toArray().length === 0) this.changed(projectId, id);
      const { wanted } = this.#sql.exec<{ wanted: number }>('SELECT wanted FROM workspace_words WHERE workspace_id=?', id).one();
      const [own, record] = await Promise.all([
        acrossRelease(() => accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${id}`).searchWords()),
        acrossRelease(() => spaceContext(env, env.ACCOUNT_ID, projectId, id).searchWords()),
      ]);
      const words: SearchWords = { goal: record.goal?.slice(0, TEXT_KEPT) ?? null, message: own.message, guide: record.guide, files: [...new Set([...record.files, ...own.files])].slice(0, FILES_KEPT) };
      this.#sql.exec('UPDATE workspace_words SET words_json=?,read=? WHERE workspace_id=?', JSON.stringify(words), wanted, id);
    } catch (error) {
      this.#failed.add(id);
      console.warn(JSON.stringify({ event: 'workspace_words_failed', workspaceId: id, error: error instanceof Error ? error.message : String(error) }));
    } finally { this.#reading.delete(id); }
  }
}

/** Words a search is not about. */
const COMMON = new Set('a an and any are at did do does for from had has have how in is it its me my of on or our that the there this to us was we were what when where which who why with work worked workspace workspaces'.split(' '));

/** The pull requests and issues a search names: a GitHub address, `#12`, `PR 12`, `issue 12`, or a number alone. */
interface Reference { number: number; kind: 'pullRequest' | 'issue' | null; repository: string | null }
export function references(query: string): Reference[] {
  const found: Reference[] = [];
  const rest = query.replace(/github\.com\/([^/\s]+\/[^/\s]+)\/(pull|issues)\/(\d+)\S*/giu, (_whole, repository: string, kind: string, number: string) => {
    found.push({ number: Number(number), kind: kind.toLowerCase() === 'pull' ? 'pullRequest' : 'issue', repository: repository.toLowerCase() });
    return ' ';
  });
  for (const [, kind, number] of rest.matchAll(/(?:\b(pr|pull request|issue)\s*#?|#)(\d+)\b/giu)) {
    found.push({ number: Number(number), kind: kind === undefined ? null : kind.toLowerCase() === 'issue' ? 'issue' : 'pullRequest', repository: null });
  }
  if (/^\s*\d+\s*$/u.test(query)) found.push({ number: Number(query), kind: null, repository: null });
  return found;
}

/** The words a search looks for, lower case, without the common ones unless there are no others. */
export function searchTerms(query: string): string[] {
  const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_./-]+/u).map((word) => word.replace(/^[./-]+|[./-]+$/gu, '')).filter((word) => word.length > 1))];
  const telling = words.filter((word) => !COMMON.has(word));
  return telling.length > 0 ? telling : words;
}

/** `text` around the first of `terms` in it. */
function excerpt(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase();
  const first = Math.min(...terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0));
  const start = first > EXCERPT / 2 ? first - EXCERPT / 4 : 0;
  return `${start > 0 ? '…' : ''}${text.slice(start, start + EXCERPT).trim()}${start + EXCERPT < text.length ? '…' : ''}`;
}

/** What is searched of one workspace. */
export interface Searched { workspace: Workspace; projectName: string; words: SearchWords | undefined; links: readonly SubjectLink[] }
/** What a word counts for by where it is: names and headlines say what a workspace is, a file only where it went. */
const WEIGHT: Record<WorkspaceFoundIn | 'name', number> = { name: 10, goal: 8, guide: 8, pullRequest: 8, issue: 8, message: 5, file: 3 };

function named({ workspace, links }: Searched, { number, kind, repository }: Reference): boolean {
  const linked = links.some((link) => link.number === number && link.kind !== 'branch' && (kind === null || link.kind === kind)
    && (repository === null || link.url === null || link.url.toLowerCase().includes(`/${repository}/`)));
  if (linked || kind === 'issue' || repository !== null) return linked;
  const pattern = new RegExp(`(?:^|[^0-9])(?:pr[\\s#_/-]*|#)${number}(?:[^0-9]|$)`, 'iu');
  return pattern.test(workspace.name) || pattern.test(workspace.branch);
}

/** The workspaces `query` finds, best first. One of the very pull request or issue it names wins outright. Else those with
 * all its words, or, when none has, those with at least half of them; open ones before archived, then the newest. */
export function rankWorkspaces(searched: readonly Searched[], query: string): WorkspaceFound[] {
  const view = ({ workspace, projectName, links }: Searched, exact: boolean, found: WorkspaceFound['found']): WorkspaceFound => ({
    projectId: workspace.projectId, projectName, workspaceId: workspace.id, name: workspace.name, branch: workspace.branch, phase: workspace.phase ?? null,
    archived: workspace.lifecycle !== 'active', pullRequests: links.flatMap((link) => link.kind === 'pullRequest' && link.number !== null ? [link.number] : []), exact, found,
  });
  const order = (left: Searched, right: Searched) => Number(left.workspace.lifecycle !== 'active') - Number(right.workspace.lifecycle !== 'active') || right.workspace.updatedAt.localeCompare(left.workspace.updatedAt);
  const wanted = references(query);
  const exact = searched.filter((one) => wanted.some((reference) => named(one, reference)));
  if (exact.length > 0) {
    return exact.toSorted(order).map((one) => view(one, true, one.links.flatMap((link) => link.kind !== 'branch' && link.title && wanted.some(({ number }) => number === link.number) ? [{ in: link.kind, text: link.title }] : [])));
  }
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const matches = searched.map((one) => {
    const { workspace, words, links } = one;
    const texts: { in: WorkspaceFoundIn | 'name'; text: string }[] = [
      { in: 'name', text: `${workspace.name} ${workspace.branch} ${workspace.id}` },
      ...(words?.goal ? [{ in: 'goal' as const, text: words.goal }] : []),
      ...(words?.guide ? [{ in: 'guide' as const, text: words.guide }] : []),
      ...links.flatMap((link) => link.kind !== 'branch' && link.title ? [{ in: link.kind, text: link.title }] : []),
      ...(words?.message ? [{ in: 'message' as const, text: words.message }] : []),
      ...(words?.files ?? []).map((text) => ({ in: 'file' as const, text })),
    ];
    const hits = texts.map((entry) => ({ ...entry, terms: terms.filter((term) => entry.text.toLowerCase().includes(term)) })).filter((hit) => hit.terms.length > 0);
    const matched = new Set(hits.flatMap((hit) => hit.terms)).size;
    const score = terms.reduce((sum, term) => sum + Math.max(0, ...hits.filter((hit) => hit.terms.includes(term)).map((hit) => WEIGHT[hit.in])), 0);
    const files = hits.filter((hit) => hit.in === 'file').toSorted((left, right) => right.terms.length - left.terms.length).slice(0, FILES_SHOWN);
    const found = [...hits.filter((hit) => hit.in !== 'file'), ...files].flatMap((hit) => hit.in === 'name' ? [] : [{ in: hit.in, text: excerpt(hit.text, hit.terms) }]);
    return { one, matched, score, found };
  }).toSorted((left, right) => right.matched - left.matched || right.score - left.score || order(left.one, right.one));
  const least = matches[0]?.matched === terms.length ? terms.length : Math.ceil(terms.length / 2);
  return matches.filter(({ matched }) => matched >= least).map(({ one, found }) => view(one, false, found));
}

/** The workspaces `query` finds among those `viewer` sees through a device of `scope`, archived ones too, in `projectId`
 * or everywhere. */
export async function searchWorkspaces(env: Env, viewer: ProjectViewer, scope: DeviceScope, query: string, projectId?: string): Promise<WorkspaceFound[]> {
  const { directory, words } = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).searchDirectory(viewer);
  const projects = directory.projects.filter((project) => project.archivedAt === null && scopeAllowsProject(scope, project.id) && (projectId === undefined || project.id === projectId));
  const names = new Map(projects.map(({ id, name }) => [id, name]));
  const links = new Map<string, SubjectLink[]>();
  await Promise.all(projects.map(async ({ id }) => {
    const read = await acrossRelease(() => accountObject(env.PROJECT_AUTOMATIONS, `${env.ACCOUNT_ID}:${id}`).subjectLinks(id)).catch((error: unknown): SubjectLink[] => {
      console.warn(JSON.stringify({ event: 'workspace_search_links_failed', projectId: id, error: error instanceof Error ? error.message : String(error) }));
      return [];
    });
    for (const link of read) links.set(link.workspaceId, [...links.get(link.workspaceId) ?? [], link]);
  }));
  return rankWorkspaces(directory.workspaces.flatMap((workspace) => {
    const projectName = names.get(workspace.projectId);
    return projectName === undefined || workspace.kind !== 'worktree' || workspace.lifecycle === 'deleting' ? [] : [{ workspace, projectName, words: words[workspace.id], links: links.get(workspace.id) ?? [] }];
  }), query);
}
