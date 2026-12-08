import { ArtifactsCodeStore, REPOSITORY_READS, type ArtifactsPacedReader } from '@gitspace/runtime-workspace-do';
import { parse as parseYaml } from 'yaml';
import { readRuntimeRules } from './runtime-instructions.js';
import { artifactsRepositoryOf, locate, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import type { DirectoryChain } from '@gitspace/runtime-core';

/** One of the workspace's repositories: its folder in the workspace (`.` for one at the root), its Artifacts repository
 * and the ref its instructions are read at. */
export type InstructionRepository = { folder: string; repository: string; ref(): Promise<string | null> };
/** The repositories a workspace's instructions are read from, each in its own Artifacts repository. A workspace's
 * creation sets its branch in every repository (`runWorkspaceCreation`); a project's base workspace begins its other
 * repositories on their own base branch (`initialCheckpoint`), so those are read there. */
export function instructionRepositories(input: { list: readonly WorkspaceRepository[]; workspaceId: string; base: boolean; workspaceRef(): Promise<string>; baseBranch(repoId: string): Promise<string> }): InstructionRepository[] {
  return input.list.map((repo, index) => ({
    folder: repo.path,
    repository: artifactsRepositoryOf(input.list, input.workspaceId, repo.repoId),
    // An unresolved base branch ('HEAD') is the repository's default branch.
    ref: input.base && index > 0 ? async () => { const branch = await input.baseBranch(repo.repoId); return branch === 'HEAD' ? 'HEAD' : `refs/heads/${branch}`; } : input.workspaceRef,
  }));
}
/** A root instruction file whose blob differs from the one at the commit a pinned text was built from; `oid` is null
 * when the file is gone. */
export type RootFileChange = { folder: string; path: string; oid: string | null; commit: string };
/** The addendum naming a root instruction file a commit changed after the instructions were pinned: once per file and
 * blob. */
export function rootFileAddendum(change: RootFileChange): { key: string; version: string; text: string } {
  const path = inFolder(change.folder, change.path);
  const commit = change.commit.slice(0, 12);
  return { key: `root-file:${path}`, version: change.oid ?? 'deleted', text: change.oid === null ? `${path} was deleted in commit ${commit}; your instructions still show it.` : `${path} changed in commit ${commit}; your instructions show an earlier version: read ${path} again.` };
}
export type RuntimeInstructionLoader = {
  loadInstructions(): Promise<string>;
  read(uri: string): Promise<string>;
  /** The root instruction files that changed since the commits `pinned` (a `loadInstructions` text) names. */
  rootFileChanges(pinned: string): Promise<RootFileChange[]>;
  /** The repository holding the workspace directory `cwd` (`.` for the root) and the AGENTS.md of each of its
   * directories from below its root down to `cwd`, at its current commit, outermost first, named by workspace path; the
   * root's own too when the instructions cut its root files short. A directory without one, or not in the commit, adds
   * none; `missing` says `cwd` isn't in the commit. Throws for a directory in no repository but the workspace root. */
  directory(cwd: string): Promise<DirectoryChain>;
};

/** A change of whether the instructions a generation gets are the repository's current ones. `notify` is true for at
 * most one degraded change an hour, and for the recovery that ends it, so a flapping repository cannot fill the chat. */
export type InstructionsState =
  | { state: 'degraded'; failure: string; commit: string; loadedAt: number; notify: boolean }
  | { state: 'recovered'; failures: number; degradedMs: number; notify: boolean };
/** What composing the instructions read: the repositories, the directories the nested AGENTS.md walks visited, the
 * trees read from Artifacts (none memoized), the repositories whose nested listing was the saved one, and its
 * milliseconds. */
export type InstructionsLoad = { repositories: number; directories: number; treeReads: number; saved: number; ms: number };
type LoadCounts = Omit<InstructionsLoad, 'repositories' | 'ms'>;
const noCounts = (): LoadCounts => ({ directories: 0, treeReads: 0, saved: 0 });
/** One repository's reads in one call: one handle for all of them, and the counts they add to. */
type Reads = { reader: ArtifactsPacedReader; counts: LoadCounts };
/** The least time between two degraded notices. */
const DEGRADED_NOTICE_INTERVAL_MS = 3_600_000;
/** The root instruction files, read in this order. */
export const ROOT_INSTRUCTION_FILES = ['AGENTS.md', '.agents/instructions.md', '.omp/instructions.md'];
/** The most of one repository's joined root files the instructions show. */
const ROOT_TEXT_BYTES = 32 * 1024;
/** A root file past this is not read at all. */
const ROOT_FILE_BYTES = 256 * 1024;
/** The most nested AGENTS.md files listed per repository. */
const NESTED_LIMIT = 200;
/** The most directories one repository's nested AGENTS.md walk visits. */
const NESTED_TREE_BUDGET = 2_000;
/** Directory entries kept by tree oid; the memo is emptied when it grows past this. */
const TREE_MEMO_LIMIT = 50_000;
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

type TreeEntry = { name: string; type: string; hash: string; mode: string };
type Skill = { name: string; path: string; description: string };

/** `link` resolved against the repository directory `directory`, as a checkout resolves a relative symlink; null when it
 * is absolute or leaves the repository. */
function resolveLink(directory: string, link: string): string | null {
  if (link.startsWith('/')) return null;
  const parts = directory ? directory.split('/') : [];
  for (const part of link.trim().split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (!parts.pop()) return null;
  }
  return parts.length ? parts.join('/') : null;
}

/** `path` as the workspace names it: inside `folder`, or itself for the repository at the root. */
const inFolder = (folder: string, path: string) => folder === '.' ? path : `${folder}/${path}`;
/** Each repository's resolved commit: null without one, or the failure of another repository than the first. */
type ResolvedCommits = Array<string | null | { failure: string }>;
const HEADING = /^Applies to files under (.+)\/ \(commit ([0-9a-f]{40})\):$/gmu;
const encoder = new TextEncoder();

/** The longest start of `text` within `bytes` UTF-8 bytes, never splitting a character. */
function cut(text: string, bytes: number): string {
  if (bytes <= 0) return '';
  let end = Math.min(text.length, bytes);
  while (end > 0 && encoder.encode(text.slice(0, end)).length > bytes) end--;
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** `read` of each item, at most `limit` at once, its results in the items' order. A failure starts no further read and
 * stands once every started one has settled, so the handle they use is released with none in flight. */
async function pooled<T, R>(items: readonly T[], limit: number, read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const failures: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && !failures.length) {
      const index = next++;
      try { results[index] = await read(items[index]!); } catch (error) { failures.push(error); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length) throw failures[0];
  return results;
}
/** Both values; a failure stands once both have settled. */
async function both<A, B>(a: Promise<A>, b: Promise<B>): Promise<[A, B]> {
  const [first, second] = await Promise.allSettled([a, b]);
  if (first.status === 'rejected') throw first.reason;
  if (second.status === 'rejected') throw second.reason;
  return [first.value, second.value];
}

/** Each repository's nested AGENTS.md listing at the root tree it was walked at, in the workspace object's SQLite: one
 * row per repository, the latest walk's. A restart, or a new commit of the same files, finds the same root tree. */
function nestedListings(sql: SqlStorage) {
  sql.exec('CREATE TABLE IF NOT EXISTS instruction_nested_listing(repository TEXT PRIMARY KEY, tree TEXT NOT NULL, folder TEXT NOT NULL, listing TEXT NOT NULL)');
  return {
    get: (repository: string, tree: string, folder: string): string | null => sql.exec<{ listing: string }>('SELECT listing FROM instruction_nested_listing WHERE repository=? AND tree=? AND folder=?', repository, tree, folder).toArray()[0]?.listing ?? null,
    put(repository: string, tree: string, folder: string, listing: string) {
      sql.exec('INSERT INTO instruction_nested_listing(repository,tree,folder,listing) VALUES(?,?,?,?) ON CONFLICT(repository) DO UPDATE SET tree=excluded.tree, folder=excluded.folder, listing=excluded.listing', repository, tree, folder, listing);
    },
  };
}

/** Every generation's instructions come from here. Each repository's branch commit is resolved each time; the files are
 * read again only when one changed. A read of the first repository that fails while an earlier copy exists keeps that
 * copy (the instructions are degraded until a read succeeds), so one Artifacts error never fails a turn; without a copy
 * the error names the step. Another repository that cannot be read becomes a line saying so. With `storage`, the
 * workspace object's, each repository's nested AGENTS.md listing outlives the object's restarts. `onLoaded` hears what
 * each composition read. */
export function createRuntimeInstructionLoader(options: { code: ArtifactsCodeStore; repositories(): InstructionRepository[]; storage?: Pick<DurableObjectStorage, 'sql'>; onState?(change: InstructionsState): void; onLoaded?(load: InstructionsLoad): void; now?(): number }): RuntimeInstructionLoader {
  const now = options.now ?? Date.now;
  const listings = options.storage ? nestedListings(options.storage.sql) : null;
  let loaded: { key: string; commit: string; text: string; at: number } | null = null;
  let degraded: { since: number; failures: number; noticed: boolean } | null = null;
  let lastNoticeAt = -Infinity;
  /** Directory entries by tree oid: a commit's unchanged directories keep their oids, so only changed ones are read. A
   * read in flight is shared; a failed one is not kept. */
  const trees = new Map<string, Promise<TreeEntry[]>>();
  const skillsByCommit = new Map<string, Promise<Skill[]>>();
  async function snapshot(source: InstructionRepository) { const ref = await source.ref(); return ref ? options.code.resolveRef(source.repository, ref) : null; }
  /** `run` with one handle on `source`'s repository, released after. */
  async function withReads<T>(source: InstructionRepository, counts: LoadCounts, run: (reads: Reads) => Promise<T>): Promise<T> {
    const reads = { reader: options.code.pacedReader(source.repository), counts };
    try { return await run(reads); } finally { await reads.reader.close(); }
  }
  async function file(reads: Reads, commit: string, path: string) { const blob = await reads.reader.readFile(commit, path); if (!blob) return null; if (blob.size > ROOT_FILE_BYTES) throw new Error(`Instruction exceeds 256 KiB: ${path}`); return blob.text(); }
  function tree(reads: Reads, oid: string): Promise<TreeEntry[]> {
    const memo = trees.get(oid);
    if (memo) return memo;
    reads.counts.treeReads++;
    const entries = reads.reader.readTree(oid).then(read => { if (!read) throw new Error('Instruction tree unavailable'); return read; });
    if (trees.size >= TREE_MEMO_LIMIT) trees.clear();
    trees.set(oid, entries);
    void entries.catch(() => { if (trees.get(oid) === entries) trees.delete(oid); });
    return entries;
  }
  async function rootTree(reads: Reads, commit: string) {
    const metadata = await reads.reader.readCommit(commit);
    if (!metadata) throw new Error('Instruction source commit unavailable');
    return metadata.treeHash;
  }
  /** The blob oid of `path` at `commit`, null when there is none. */
  async function blobOid(reads: Reads, commit: string, path: string): Promise<string | null> {
    let hash = await rootTree(reads, commit);
    const parts = path.split('/');
    for (const [index, part] of parts.entries()) {
      const entry = (await tree(reads, hash)).find(item => item.name === part);
      if (!entry || (index < parts.length - 1) !== (entry.type === 'tree')) return null;
      hash = entry.hash;
    }
    return hash;
  }
  async function walkSkills(reads: Reads, commit: string): Promise<Skill[]> {
    const pending = [{ hash: await rootTree(reads, commit), path: '' }];
    const result: Skill[] = [];
    while (pending.length) {
      const directory = pending.pop()!;
      for (const entry of await tree(reads, directory.hash)) {
        const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
        let skillPath: string | null = null;
        if (entry.type === 'tree' && (path === '.agents' || path === '.omp' || path === '.agents/skills' || path === '.omp/skills' || path.startsWith('.agents/skills/') || path.startsWith('.omp/skills/'))) pending.push({ hash: entry.hash, path });
        else if (entry.type === 'blob' && /^(?:\.agents|\.omp)\/skills\/[^/]+\/SKILL\.md$/u.test(path)) skillPath = path;
        else if (entry.type === 'blob' && entry.mode === '120000' && /^(?:\.agents|\.omp)\/skills\/[^/]+$/u.test(path)) {
          // A skill directory committed as a symlink (`.agents/skills/x -> ../../skills/x`) names the directory it points to.
          const link = await reads.reader.readBlob(entry.hash);
          const target = link && link.size <= 4096 ? resolveLink(directory.path, await link.text()) : null;
          if (target) skillPath = `${target}/SKILL.md`;
        }
        if (skillPath === null) continue;
        const content = await file(reads, commit, skillPath);
        // A symlink to a directory without SKILL.md is not a skill; a listed SKILL.md must be readable.
        if (content === null) {
          if (skillPath === path) throw new Error('Committed skill unavailable');
          continue;
        }
        const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
        // One skill's malformed front matter costs only its description: thrown, it took every instruction with it.
        let metadata: unknown = {};
        let unreadable: string | null = null;
        try { metadata = front ? parseYaml(front[1]!) : {}; } catch (error) { unreadable = error instanceof Error ? error.message.split('\n')[0]! : String(error); }
        const description = unreadable !== null ? `(no description: its front matter is not valid YAML: ${unreadable})`
          : metadata && typeof metadata === 'object' && 'description' in metadata && typeof metadata.description === 'string' ? metadata.description : '';
        result.push({ name: skillPath === path ? path.split('/').at(-2)! : entry.name, path: skillPath, description });
      }
    }
    return result.sort((a, b) => a.path.localeCompare(b.path)).filter((item, index, all) => all.findIndex(other => other.name === item.name) === index);
  }
  /** One repository's skills at `commit`, walked once per commit (only its latest commit is kept). */
  function skills(reads: Reads, source: InstructionRepository, commit: string): Promise<Skill[]> {
    const key = `${source.repository}\0${commit}`;
    let result = skillsByCommit.get(key);
    if (!result) {
      for (const other of skillsByCommit.keys()) if (other.startsWith(`${source.repository}\0`)) skillsByCommit.delete(other);
      result = walkSkills(reads, commit);
      skillsByCommit.set(key, result);
      void result.catch(() => { if (skillsByCommit.get(key) === result) skillsByCommit.delete(key); });
    }
    return result;
  }
  /** Every repository's skills under the names they are listed and read by: the first repository keeps a name, and a
   * later one's skill of the same name is `<folder>-<name>`. */
  function named(found: Array<{ source: InstructionRepository; commit: string; skills: Skill[] }>) {
    const taken = new Set<string>();
    const result: Array<Skill & { source: InstructionRepository; commit: string }> = [];
    for (const { source, commit, skills: list } of found) for (const skill of list) {
      const name = taken.has(skill.name) ? `${source.folder.replaceAll('/', '-')}-${skill.name}` : skill.name;
      if (taken.has(name)) continue;
      taken.add(name);
      result.push({ ...skill, name, source, commit });
    }
    return result;
  }
  /** The root files joined, at most `ROOT_TEXT_BYTES`; a cut file is named with the bytes not shown. */
  async function rootText(reads: Reads, source: InstructionRepository, commit: string): Promise<string> {
    const parts: string[] = [];
    let used = 0;
    for (const path of ROOT_INSTRUCTION_FILES) {
      const blob = await reads.reader.readFile(commit, path);
      if (!blob) continue;
      const shown = inFolder(source.folder, path);
      if (blob.size > ROOT_FILE_BYTES) { parts.push(`[${path} is ${blob.size} bytes, too large to include; read ${shown}]`); continue; }
      const text = await blob.text();
      const room = ROOT_TEXT_BYTES - used - (parts.length ? 2 : 0);
      if (blob.size <= room) { parts.push(text); used += blob.size + (parts.length > 1 ? 2 : 0); continue; }
      const start = cut(text, room);
      if (start) parts.push(start);
      parts.push(`[truncated: ${blob.size - encoder.encode(start).length} bytes of ${path} not shown; read ${shown}]`);
      used = ROOT_TEXT_BYTES;
    }
    return parts.join('\n\n');
  }
  /** The AGENTS.md files below the root, shallowest first, at most `NESTED_LIMIT`, from a walk of at most
   * `NESTED_TREE_BUDGET` directories, breadth first in path order, each level's directories read `REPOSITORY_READS` at a
   * time. A listing saved for the commit's root tree is used without a walk. */
  async function nested(reads: Reads, source: InstructionRepository, commit: string): Promise<string> {
    const root = await rootTree(reads, commit);
    const saved = listings?.get(source.repository, root, source.folder) ?? null;
    if (saved !== null) { reads.counts.saved++; return saved; }
    const found: string[] = [];
    let queue = [{ hash: root, path: '' }];
    let visited = 0;
    let stopped = false;
    while (queue.length && !stopped) {
      // The level's directories within the budget, in order; one past it stops the walk.
      const level = queue.slice(0, NESTED_TREE_BUDGET - visited);
      stopped = level.length < queue.length;
      visited += level.length;
      const listed = await pooled(level, REPOSITORY_READS, directory => tree(reads, directory.hash));
      const next: typeof queue = [];
      for (const [index, directory] of level.entries()) {
        for (const entry of listed[index]!) {
          const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
          if (entry.type === 'tree' && !SKIPPED_DIRECTORIES.has(entry.name)) next.push({ hash: entry.hash, path });
          else if (directory.path && entry.name === 'AGENTS.md' && entry.type !== 'tree') found.push(path);
        }
      }
      queue = next.sort((a, b) => a.path.localeCompare(b.path));
    }
    reads.counts.directories += visited;
    const listing = nestedText(source, found, stopped);
    listings?.put(source.repository, root, source.folder, listing);
    return listing;
  }
  function nestedText(source: InstructionRepository, found: string[], stopped: boolean): string {
    if (!found.length) return stopped ? `(No AGENTS.md below the root in the first ${NESTED_TREE_BUDGET} directories searched; the search stopped there.)` : '';
    const depth = (path: string) => path.split('/').length;
    found.sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
    const lines = ['Before changes in these directories, MUST read:', ...found.slice(0, NESTED_LIMIT).map(path => `- ${inFolder(source.folder, path)}`)];
    if (found.length > NESTED_LIMIT) lines.push(`(${found.length - NESTED_LIMIT} more not listed)`);
    if (stopped) lines.push(`(The search stopped after ${NESTED_TREE_BUDGET} directories; more may exist.)`);
    return lines.join('\n');
  }
  async function block(reads: Reads, source: InstructionRepository, commit: string): Promise<string> {
    const [root, list] = await both(rootText(reads, source, commit), nested(reads, source, commit));
    return [`Applies to files under ${source.folder}/ (commit ${commit}):`, root || 'No AGENTS.md, .agents/instructions.md or .omp/instructions.md at its root.', list].filter(Boolean).join('\n\n');
  }
  /** Each repository's commit; another repository than the first that cannot be resolved is its failure's message. */
  async function commits(sources: readonly InstructionRepository[]): Promise<ResolvedCommits> {
    return Promise.all(sources.map((source, index) => index === 0 ? snapshot(source)
      : snapshot(source).catch((error: unknown) => ({ failure: error instanceof Error ? error.message : String(error) }))));
  }
  async function compose(sources: readonly InstructionRepository[], resolved: ResolvedCommits, counts: LoadCounts): Promise<string> {
    const blocks: string[] = [];
    const found: Array<{ source: InstructionRepository; commit: string; skills: Skill[] }> = [];
    for (const [index, source] of sources.entries()) {
      const commit = resolved[index];
      if (commit === null || commit === undefined) { blocks.push(`Files under ${source.folder}/: its branch has no commit to read instructions from yet.`); continue; }
      if (typeof commit !== 'string') { blocks.push(`Files under ${source.folder}/: its instructions could not be read (${commit.failure}); read its AGENTS.md before working in it.`); continue; }
      try {
        const [text, list] = await withReads(source, counts, reads => both(block(reads, source, commit), skills(reads, source, commit)));
        blocks.push(text);
        found.push({ source, commit, skills: list });
      } catch (error) {
        if (index === 0) throw error;
        blocks.push(`Files under ${source.folder}/: its instructions could not be read (${error instanceof Error ? error.message : String(error)}); read its AGENTS.md before working in it.`);
      }
    }
    const available = named(found);
    if (available.length) blocks.push(`Available project skills (read skill://NAME before using):\n${available.map(skill => `- ${skill.name}: ${skill.description}`).join('\n')}`);
    return blocks.join('\n\n');
  }
  return {
    async loadInstructions() {
      try {
        const sources = options.repositories();
        const resolved = await commits(sources);
        const first = resolved[0];
        if (typeof first !== 'string') return '';
        const key = JSON.stringify(resolved);
        if (loaded?.key !== key) {
          const started = Date.now();
          const counts = noCounts();
          loaded = { key, commit: first, text: await compose(sources, resolved, counts), at: now() };
          options.onLoaded?.({ repositories: sources.length, ...counts, ms: Date.now() - started });
        }
        if (degraded) {
          options.onState?.({ state: 'recovered', failures: degraded.failures, degradedMs: now() - degraded.since, notify: degraded.noticed });
          degraded = null;
        }
        return loaded.text;
      } catch (error) {
        const failure = error instanceof Error ? error.message : String(error);
        if (!loaded) throw new Error(`Loading instructions from the repository: ${failure}`, { cause: error });
        if (degraded) degraded.failures++;
        else {
          const notify = now() - lastNoticeAt >= DEGRADED_NOTICE_INTERVAL_MS;
          if (notify) lastNoticeAt = now();
          degraded = { since: now(), failures: 1, noticed: notify };
          options.onState?.({ state: 'degraded', failure, commit: loaded.commit, loadedAt: loaded.at, notify });
        }
        return loaded.text;
      }
    },
    async read(uri: string) {
      const match = /^(skill|rule):\/\/([A-Za-z0-9._-]+)(?:\/(.*))?$/u.exec(uri);
      if (!match) throw new Error('Invalid instruction URI');
      const sources = options.repositories();
      if (match[1] === 'skill') {
        const resolved = await commits(sources);
        if (typeof resolved[0] !== 'string') throw new Error('No committed instruction source');
        const found: Array<{ source: InstructionRepository; commit: string; skills: Skill[] }> = [];
        for (const [index, source] of sources.entries()) {
          const commit = resolved[index];
          if (typeof commit !== 'string') continue;
          // Another repository that cannot be read only loses its own skills.
          const list = await withReads(source, noCounts(), reads => skills(reads, source, commit)).catch((error: unknown) => { if (index === 0) throw error; return null; });
          if (list) found.push({ source, commit, skills: list });
        }
        const skill = named(found).find(item => item.name === match[2]);
        if (!skill) throw new Error('Skill not found');
        const suffix = match[3];
        if (suffix?.split('/').some(part => part === '..' || part === '')) throw new Error('Invalid skill subpath');
        const content = await withReads(skill.source, noCounts(), reads => file(reads, skill.commit, suffix ? `${skill.path.slice(0, -'SKILL.md'.length)}${suffix}` : skill.path));
        if (content === null) throw new Error('Skill file not found'); return content;
      }
      if (match[3]) throw new Error('Rules do not have subpaths');
      const source = sources[0];
      const commit = source ? await snapshot(source) : null;
      if (!source || !commit) throw new Error('No committed instruction source');
      const rule = (await readRuntimeRules({ code: options.code, repository: source.repository }, commit)).find(item => item.name === match[2]);
      if (rule) { const content = await withReads(source, noCounts(), reads => file(reads, commit, rule.path)); if (content !== null) return content; }
      throw new Error('Rule not found');
    },
    async rootFileChanges(pinned: string) {
      const sources = options.repositories();
      const changes: RootFileChange[] = [];
      for (const [, folder, from] of pinned.matchAll(HEADING)) {
        const source = sources.find(item => item.folder === folder);
        if (!source || !from) continue;
        const commit = await snapshot(source);
        if (!commit || commit === from) continue;
        await withReads(source, noCounts(), async reads => {
          for (const path of ROOT_INSTRUCTION_FILES) {
            const [before, after] = await both(blobOid(reads, from, path), blobOid(reads, commit, path));
            if (before !== after) changes.push({ folder: source.folder, path, oid: after, commit });
          }
        });
      }
      return changes;
    },
    async directory(cwd: string) {
      const sources = options.repositories();
      const found = locate(sources.map(item => ({ repoId: item.folder, path: item.folder })), cwd);
      const source = found && sources.find(item => item.folder === found.repo.path);
      if (!found || !source) {
        if (cwd === '.') return { folder: null, chain: [], missing: false };
        throw new Error(`${cwd} is in no repository of the workspace`);
      }
      const commit = await snapshot(source);
      if (!commit) return { folder: source.folder, chain: [], missing: false };
      const parts = found.repoPath === '.' ? [] : found.repoPath.split('/');
      return withReads(source, noCounts(), async reads => {
        // cwd's directories in the commit's tree (memoized by oid), outermost first, down to the first one it lacks.
        const levels: TreeEntry[][] = [];
        let entries = await tree(reads, await rootTree(reads, commit));
        for (const part of parts) {
          const entry = entries.find(item => item.name === part && item.type === 'tree');
          if (!entry) break;
          entries = await tree(reads, entry.hash);
          levels.push(entries);
        }
        const truncated = /^\[(?:truncated: |\S+ is \d+ bytes, too large)/mu.test(await rootText(reads, source, commit));
        const dirs = [...truncated ? [''] : [], ...levels.flatMap((level, index) => level.some(item => item.name === 'AGENTS.md' && item.type !== 'tree') ? [parts.slice(0, index + 1).join('/')] : [])];
        const read = await pooled(dirs, REPOSITORY_READS, async path => {
          const shown = path ? inFolder(source.folder, path) : source.folder;
          const blob = await reads.reader.readFile(commit, path ? `${path}/AGENTS.md` : 'AGENTS.md');
          if (!blob) return [];
          return [{ dir: shown, text: blob.size > ROOT_FILE_BYTES ? `[AGENTS.md is ${blob.size} bytes, too large to include; read ${shown}/AGENTS.md]` : await blob.text() }];
        });
        return { folder: source.folder, chain: read.flat(), missing: levels.length < parts.length };
      });
    },
  };
}
