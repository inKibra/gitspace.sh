import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { parse as parseYaml } from 'yaml';
import { readRuntimeRules } from './runtime-instructions.js';
export type RuntimeInstructionLoader = { loadInstructions(): Promise<string>; read(uri: string): Promise<string> };

/** A change of whether the instructions a generation gets are the repository's current ones. `notify` is true for at
 * most one degraded change an hour, and for the recovery that ends it, so a flapping repository cannot fill the chat. */
export type InstructionsState =
  | { state: 'degraded'; failure: string; commit: string; loadedAt: number; notify: boolean }
  | { state: 'recovered'; failures: number; degradedMs: number; notify: boolean };
/** The least time between two degraded notices. */
const DEGRADED_NOTICE_INTERVAL_MS = 3_600_000;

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

/** Every generation's instructions come from here. The branch's commit is resolved each time; the files are read again
 * only when it changed. A read that fails while an earlier copy exists keeps that copy (the instructions are degraded
 * until a read succeeds), so one Artifacts error never fails a turn; without a copy the error names the step.
 * `AGENTS.md`, `.agents/` and `.omp/` are read at the root of `repository`, the workspace's first repository. */
export function createRuntimeInstructionLoader(options: { code: ArtifactsCodeStore; repository: string; ref(): Promise<string | null>; onState?(change: InstructionsState): void; now?(): number }): RuntimeInstructionLoader {
  const now = options.now ?? Date.now;
  let loaded: { commit: string; text: string; at: number } | null = null;
  let degraded: { since: number; failures: number; noticed: boolean } | null = null;
  let lastNoticeAt = -Infinity;
  async function snapshot() { const ref = await options.ref(); return ref ? options.code.resolveRef(options.repository, ref) : null; }
  async function file(commit: string, path: string) { const blob = await options.code.readFile(options.repository, commit, path); if (!blob) return null; if (blob.size > 262144) throw new Error(`Instruction exceeds 256 KiB: ${path}`); return blob.text(); }
  async function skills(commit: string) {
    const metadata = await options.code.readCommit(options.repository, commit);
    if (!metadata) throw new Error('Instruction source commit unavailable');
    const pending = [{ hash: metadata.treeHash, path: '' }];
    const result: { name: string; path: string; description: string }[] = [];
    while (pending.length) {
      const directory = pending.pop()!;
      const tree = await options.code.readTree(options.repository, directory.hash);
      if (!tree) throw new Error('Instruction tree unavailable');
      for (const entry of tree) {
        const path = directory.path ? `${directory.path}/${entry.name}` : entry.name;
        let skillPath: string | null = null;
        if (entry.type === 'tree' && (path === '.agents' || path === '.omp' || path === '.agents/skills' || path === '.omp/skills' || path.startsWith('.agents/skills/') || path.startsWith('.omp/skills/'))) pending.push({ hash: entry.hash, path });
        else if (entry.type === 'blob' && /^(?:\.agents|\.omp)\/skills\/[^/]+\/SKILL\.md$/u.test(path)) skillPath = path;
        else if (entry.type === 'blob' && entry.mode === '120000' && /^(?:\.agents|\.omp)\/skills\/[^/]+$/u.test(path)) {
          // A skill directory committed as a symlink (`.agents/skills/x -> ../../skills/x`) names the directory it points to.
          const link = await options.code.readBlob(options.repository, entry.hash);
          const target = link && link.size <= 4096 ? resolveLink(directory.path, await link.text()) : null;
          if (target) skillPath = `${target}/SKILL.md`;
        }
        if (skillPath === null) continue;
        const content = await file(commit, skillPath);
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
  async function compose(commit: string): Promise<string> {
    const instructions = await Promise.all(['AGENTS.md', '.agents/instructions.md', '.omp/instructions.md'].map(path => file(commit, path)));
    const available = await skills(commit);
    return [...instructions.filter((value): value is string => value !== null), available.length ? `Available project skills (read skill://NAME before using):\n${available.map(skill => `- ${skill.name}: ${skill.description}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
  }
  return {
    async loadInstructions() {
      try {
        const commit = await snapshot(); if (!commit) return '';
        if (loaded?.commit !== commit) loaded = { commit, text: await compose(commit), at: now() };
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
      const commit = await snapshot(); if (!commit) throw new Error('No committed instruction source');
      if (match[1] === 'skill') {
        const skill = (await skills(commit)).find(item => item.name === match[2]);
        if (!skill) throw new Error('Skill not found');
        const suffix = match[3];
        if (suffix?.split('/').some(part => part === '..' || part === '')) throw new Error('Invalid skill subpath');
        const content = await file(commit, suffix ? `${skill.path.slice(0, -'SKILL.md'.length)}${suffix}` : skill.path);
        if (content === null) throw new Error('Skill file not found'); return content;
      }
      if (match[3]) throw new Error('Rules do not have subpaths');
      const rule = (await readRuntimeRules(options, commit)).find(item => item.name === match[2]);
      if (rule) { const content = await file(commit, rule.path); if (content !== null) return content; }
      throw new Error('Rule not found');
    },
  };
}
