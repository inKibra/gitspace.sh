import { ArtifactsCodeStore, type ArtifactsRepositoryReader } from '@gitspace/runtime-workspace-do';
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
/** Concurrent tree reads per BFS level during the nested AGENTS.md walk; matches ArtifactsCodeStore's REPOSITORY_READS. */
const NESTED_TREE_CONCURRENCY = 16;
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

/** Every generation's instructions come from here. Each repository's branch commit is resolved each time; the files are
 * read again only when one changed. A read of the first repository that fails while an earlier copy exists keeps that
 * copy (the instructions are degraded until a read succeeds), so one Artifacts error never fails a turn; without a copy
 * the error names the step. Another repository that cannot be read becomes a line saying so. */
export function createRuntimeInstructionLoader(options: { code: ArtifactsCodeStore; repositories(): InstructionRepository[]; onState?(change: InstructionsState): void; now?(): number }): RuntimeInstructionLoader {
  const now = options.now ?? Date.now;
  let loaded: { key: string; commit: string; text: string; at: number } | null = null;
  let degraded: { since: number; failures: number; noticed: boolean } | null = null;
  let lastNoticeAt = -Infinity;
  /** Directory entries by tree oid: a commit's unchanged directories keep their oids, so only changed ones are read. A
   * read in flight is shared; a failed one is not kept. */
  const trees = new Map<string, Promise<TreeEntry[]>>();
  const skillsByCommit = new Map<string, Promise<Skill[]>>();
  async function snapshot(source: InstructionRepository) { const ref = await source.ref(); return ref ? options.code.resolveRef(source.repository, ref) : null; }
  async function file(source: InstructionRepository, commit: string, path: string) { const blob = await options.code.readFile(source.repository, commit, path); if (!blob) return null; if (blob.size > ROOT_FILE_BYTES) throw new Error(`Instruction exceeds 256 KiB: ${path}`); return blob.text(); }
  function tree(source: InstructionRepository, oid: string, reader?: Pick<ArtifactsRepositoryReader, 'readTree'>): Promise<TreeEntry[]> {
    const memo = trees.get(oid);
    if (memo) return memo;
    const read = reader ? reader.readTree(oid) : options.code.readTree(source.repository, oid);
    const entries = read.then(result => { if (!result) throw new Error('Instruction tree unavailable'); return result; });
    if (trees.size >= TREE_MEMO_LIMIT) trees.clear();
    trees.set(oid, entries);
    void entries.catch(() => { if (trees.get(oid) === entries) trees.delete(oid); });
    return entries;
  }
  async function rootTree(source: InstructionRepository, commit: string) {
    const metadata = await options.code.readCommit(source.repository, commit);
    if (!metadata) throw new Error('Instruction source commit unavailable');
    return metadata.treeHash;
  }
  /** The blob oid of `path` at `commit`, null when there is none. */
  async function blobOid(source: InstructionRepository, commit: string, path: string): Promise<string | null> {
    let hash = await rootTree(source, commit);
    const parts = path.split('/');
    for (const [index, part] of parts.entries()) {
      const entry = (await tree(source, hash)).find(item => item.name === part);
      if (!entry || (index < parts.length - 1) !== (entry.type === 'tree')) return null;
      hash = entry.hash;
    }
    return hash;
  }
  async function walkSkills(source: InstructionRepository, commit: string): Promise<Skill[]> {
    const pending = [{ hash: await rootTree(source, commit), path: '' }];
    const result: Skill[] = [];
    while (pending.length) {
      const directory = pending.pop()!;
      for (const entry of await tree(source, directory.hash)) {
        const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
        let skillPath: string | null = null;
        if (entry.type === 'tree' && (path === '.agents' || path === '.omp' || path === '.agents/skills' || path === '.omp/skills' || path.startsWith('.agents/skills/') || path.startsWith('.omp/skills/'))) pending.push({ hash: entry.hash, path });
        else if (entry.type === 'blob' && /^(?:\.agents|\.omp)\/skills\/[^/]+\/SKILL\.md$/u.test(path)) skillPath = path;
        else if (entry.type === 'blob' && entry.mode === '120000' && /^(?:\.agents|\.omp)\/skills\/[^/]+$/u.test(path)) {
          // A skill directory committed as a symlink (`.agents/skills/x -> ../../skills/x`) names the directory it points to.
          const link = await options.code.readBlob(source.repository, entry.hash);
          const target = link && link.size <= 4096 ? resolveLink(directory.path, await link.text()) : null;
          if (target) skillPath = `${target}/SKILL.md`;
        }
        if (skillPath === null) continue;
        const content = await file(source, commit, skillPath);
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
  function skills(source: InstructionRepository, commit: string): Promise<Skill[]> {
    const key = `${source.repository}\0${commit}`;
    let result = skillsByCommit.get(key);
    if (!result) {
      for (const other of skillsByCommit.keys()) if (other.startsWith(`${source.repository}\0`)) skillsByCommit.delete(other);
      result = walkSkills(source, commit);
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
  async function rootText(source: InstructionRepository, commit: string): Promise<string> {
    const parts: string[] = [];
    let used = 0;
    for (const path of ROOT_INSTRUCTION_FILES) {
      const blob = await options.code.readFile(source.repository, commit, path);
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
   * `NESTED_TREE_BUDGET` directories. */
  async function nested(source: InstructionRepository, commit: string): Promise<string> {
    const found: string[] = [];
    const reader = options.code.reader(source.repository);
    try {
      let queue = [{ hash: await rootTree(source, commit), path: '' }];
      let visited = 0;
      let stopped = false;
      while (queue.length && !stopped) {
        if (visited === NESTED_TREE_BUDGET) { stopped = true; break; }
        const budget = NESTED_TREE_BUDGET - visited;
        const level = queue.length > budget ? (stopped = true, queue.slice(0, budget)) : queue;
        visited += level.length;
        const results: TreeEntry[][] = new Array(level.length);
        let cursor = 0;
        let failed = false;
        let firstError: unknown;
        await Promise.allSettled(Array.from({ length: Math.min(NESTED_TREE_CONCURRENCY, level.length) }, async () => {
          while (!failed && cursor < level.length) {
            const index = cursor++;
            try { results[index] = await tree(source, level[index]!.hash, reader); }
            catch (error) { if (!failed) { failed = true; firstError = error; } }
          }
        }));
        if (failed) throw firstError;
        const next: typeof queue = [];
        for (const [index, entries] of results.entries()) {
          const directory = level[index]!;
          for (const entry of entries) {
            const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
            if (entry.type === 'tree' && !SKIPPED_DIRECTORIES.has(entry.name)) next.push({ hash: entry.hash, path });
            else if (directory.path && entry.name === 'AGENTS.md' && entry.type !== 'tree') found.push(path);
          }
        }
        queue = next.sort((a, b) => a.path.localeCompare(b.path));
      }
      if (!found.length) return stopped ? `(No AGENTS.md below the root in the first ${NESTED_TREE_BUDGET} directories searched; the search stopped there.)` : '';
      const depth = (path: string) => path.split('/').length;
      found.sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
      const lines = ['Before changes in these directories, MUST read:', ...found.slice(0, NESTED_LIMIT).map(path => `- ${inFolder(source.folder, path)}`)];
      if (found.length > NESTED_LIMIT) lines.push(`(${found.length - NESTED_LIMIT} more not listed)`);
      if (stopped) lines.push(`(The search stopped after ${NESTED_TREE_BUDGET} directories; more may exist.)`);
      return lines.join('\n');
    } finally {
      await reader.close();
    }
  }

  async function block(source: InstructionRepository, commit: string): Promise<string> {
    const [root, list] = await Promise.all([rootText(source, commit), nested(source, commit)]);
    return [`Applies to files under ${source.folder}/ (commit ${commit}):`, root || 'No AGENTS.md, .agents/instructions.md or .omp/instructions.md at its root.', list].filter(Boolean).join('\n\n');
  }
  /** Each repository's commit; another repository than the first that cannot be resolved is its failure's message. */
  async function commits(sources: readonly InstructionRepository[]): Promise<ResolvedCommits> {
    return Promise.all(sources.map((source, index) => index === 0 ? snapshot(source)
      : snapshot(source).catch((error: unknown) => ({ failure: error instanceof Error ? error.message : String(error) }))));
  }
  async function compose(sources: readonly InstructionRepository[], resolved: ResolvedCommits): Promise<string> {
    const blocks: string[] = [];
    const found: Array<{ source: InstructionRepository; commit: string; skills: Skill[] }> = [];
    for (const [index, source] of sources.entries()) {
      const commit = resolved[index];
      if (commit === null || commit === undefined) { blocks.push(`Files under ${source.folder}/: its branch has no commit to read instructions from yet.`); continue; }
      if (typeof commit !== 'string') { blocks.push(`Files under ${source.folder}/: its instructions could not be read (${commit.failure}); read its AGENTS.md before working in it.`); continue; }
      try {
        const [text, list] = await Promise.all([block(source, commit), skills(source, commit)]);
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
        if (loaded?.key !== key) loaded = { key, commit: first, text: await compose(sources, resolved), at: now() };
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
          const list = await skills(source, commit).catch((error: unknown) => { if (index === 0) throw error; return null; });
          if (list) found.push({ source, commit, skills: list });
        }
        const skill = named(found).find(item => item.name === match[2]);
        if (!skill) throw new Error('Skill not found');
        const suffix = match[3];
        if (suffix?.split('/').some(part => part === '..' || part === '')) throw new Error('Invalid skill subpath');
        const content = await file(skill.source, skill.commit, suffix ? `${skill.path.slice(0, -'SKILL.md'.length)}${suffix}` : skill.path);
        if (content === null) throw new Error('Skill file not found'); return content;
      }
      if (match[3]) throw new Error('Rules do not have subpaths');
      const source = sources[0];
      const commit = source ? await snapshot(source) : null;
      if (!source || !commit) throw new Error('No committed instruction source');
      const rule = (await readRuntimeRules({ code: options.code, repository: source.repository }, commit)).find(item => item.name === match[2]);
      if (rule) { const content = await file(source, commit, rule.path); if (content !== null) return content; }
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
        for (const path of ROOT_INSTRUCTION_FILES) {
          const [before, after] = await Promise.all([blobOid(source, from, path), blobOid(source, commit, path)]);
          if (before !== after) changes.push({ folder: source.folder, path, oid: after, commit });
        }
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
      // cwd's directories in the commit's tree (memoized by oid), outermost first, down to the first one it lacks.
      const levels: TreeEntry[][] = [];
      let entries = await tree(source, await rootTree(source, commit));
      for (const part of parts) {
        const entry = entries.find(item => item.name === part && item.type === 'tree');
        if (!entry) break;
        entries = await tree(source, entry.hash);
        levels.push(entries);
      }
      const truncated = /^\[(?:truncated: |\S+ is \d+ bytes, too large)/mu.test(await rootText(source, commit));
      const dirs = [...truncated ? [''] : [], ...levels.flatMap((level, index) => level.some(item => item.name === 'AGENTS.md' && item.type !== 'tree') ? [parts.slice(0, index + 1).join('/')] : [])];
      const read = await Promise.all(dirs.map(async path => {
        const shown = path ? inFolder(source.folder, path) : source.folder;
        const blob = await options.code.readFile(source.repository, commit, path ? `${path}/AGENTS.md` : 'AGENTS.md');
        if (!blob) return [];
        return [{ dir: shown, text: blob.size > ROOT_FILE_BYTES ? `[AGENTS.md is ${blob.size} bytes, too large to include; read ${shown}/AGENTS.md]` : await blob.text() }];
      }));
      return { folder: source.folder, chain: read.flat(), missing: levels.length < parts.length };
    },
  };
}
