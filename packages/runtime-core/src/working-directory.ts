import { defineDoc, type ConversationId, type Harness, type Storage } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import type { Addendum, AddendumSource } from './addenda.js';
import { boundedReplay } from './documents.js';

/** A workspace directory's instructions: the folder of the repository holding it (null outside every repository), and
 * the AGENTS.md of each directory from below that repository's root down to it, outermost first (the root's too when
 * the system instructions cut it short). `dir` is workspace-relative. `missing`: the directory isn't in its repository's
 * committed tree at the workspace head (it may still exist on the machine, uncommitted or empty). */
export type DirectoryChain = { folder: string | null; chain: readonly { dir: string; text: string }[]; missing: boolean };
/** The chain of `cwd`, a workspace-relative directory (`.` for the root); throws when it is in no repository. */
export type DirectoryChainService = (cwd: string, context: Context) => Promise<DirectoryChain>;

/**
 * The conversation's session working directory (`cd`, `checkpoint {cwd}`, a subagent's spawn `cwd`): null is the
 * workspace root, otherwise a workspace-relative directory or an absolute one under /tmp. bash and proc start run there
 * when a call names no `cwd`. `folder` is its repository's folder (null for /tmp and a root holding no repository), and
 * `lastCd` the latest `cd` call's attempt and output, which a replay of that attempt returns unchanged.
 */
export type WorkingDirectory = { cwd: string | null; folder: string | null; lastCd: { attemptId: string; output: string } | null };
export const WorkingDirectoryDoc = defineDoc<WorkingDirectory>({ kind: 'gitspace.working-directory', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({ cwd: null, folder: null, lastCd: null }), checkpointWhen: boundedReplay });

/** A conversation's directory and what it was told, as a checkpoint saves them for `rewind` to restore. */
export type DirectoryState = { cwd: string | null; folder: string | null; told: Record<string, string>; at: Record<string, number> };

/** Context past this share of the bound model's window gets the size nudge once. */
export const SIZE_NUDGE_SHARE = 0.6;
/** The guidance the size nudge repeats. */
const STRETCH = '`checkpoint` before the next stretch of work and `rewind` with a report that keeps the file paths, commands run and open problems';

/** `path` resolved from `from` (null: the workspace root): relative to it, `..` allowed, or absolute under /tmp. Null
 * is the workspace root. Throws for a path that leaves the workspace or /tmp. */
export function resolveCwd(path: string, from: string | null): string | null {
  const absolute = path.startsWith('/');
  const base = absolute ? [] : from?.startsWith('/') ? from.split('/').filter(Boolean) : from ? from.split('/') : [];
  const parts = [...base];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (!parts.pop()) throw new Error(`${path} leaves the workspace`);
  }
  if (absolute || from?.startsWith('/')) {
    if (parts[0] !== 'tmp') throw new Error(`${path} is outside the workspace and /tmp`);
    return `/${parts.join('/')}`;
  }
  if (parts.includes('.git')) throw new Error(`${path} reaches into .git`);
  return parts.length ? parts.join('/') : null;
}

/** A short digest of a text: the version an addendum key is told under. */
function digest(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return `${hash.toString(16)}:${text.length}`;
}

/** Each chain file as an addendum keyed by its directory. */
export function chainAddenda(chain: DirectoryChain['chain']): Addendum[] {
  return chain.map(item => ({ key: `dir:${item.dir}`, version: digest(item.text), text: `Instructions for files under ${item.dir}/ (from ${item.dir}/AGENTS.md):\n\n${item.text}` }));
}

/** The chain of a session cwd: none for /tmp, or without a chain service. */
export async function cwdChain(service: DirectoryChainService | undefined, cwd: string | null, context: Context): Promise<DirectoryChain> {
  if (!service || cwd?.startsWith('/')) return { folder: null, chain: [], missing: false };
  return service(cwd ?? '.', context);
}

export function repositoryNudge(folder: string): Addendum {
  return { key: `nudge:repo:${folder}`, version: '1', text: `You moved into ${folder}/ without a checkpoint. Work in each repository as a checkpointed stretch: ${STRETCH}.` };
}

/** What entering `cwd` tells a conversation that was told `told`: the chain files it was not told, and the repository
 * nudge when it moves into another repository with no checkpoint open. */
export function entering(entered: DirectoryChain, previousFolder: string | null, open: boolean, told: Readonly<Record<string, string>>): Addendum[] {
  const nudge = entered.folder !== null && entered.folder !== previousFolder && !open ? [repositoryNudge(entered.folder)] : [];
  return [...nudge, ...chainAddenda(entered.chain)].filter(item => told[item.key] !== item.version);
}

/** The newest entry's id plus one: where the tool result being written lands at the earliest, so a compaction that
 * keeps it keeps what it told. */
export async function nextEntry(storage: Storage, conversationId: ConversationId, context: Context): Promise<number> {
  const page = await storage.scanEntries({ conversationId, order: 'descending' }, 1, undefined, context);
  return Number(page.items[0]?.id ?? 0) + 1;
}

/** Records that `items` were told at `entry`. */
export function markTold(doc: { told: Record<string, string>; at: Record<string, number> }, items: readonly Addendum[], entry: number): void {
  for (const item of items) { doc.told[item.key] = item.version; doc.at[item.key] = entry; }
}

/** The addenda a conversation's working directory keeps in context: its cwd's chain, said again once a compaction or a
 * rewind dropped it; and once its context passes SIZE_NUDGE_SHARE of the model's window, the size nudge, said again
 * only once a compaction or a rewind dropped it. */
export function workingDirectorySources(harness: Harness, conversationId: ConversationId, service: DirectoryChainService | undefined, size: ContextSize | undefined): AddendumSource[] {
  return [{ name: 'working directory', async read(_input, context) {
    const cwd = (await harness.snapshot(WorkingDirectoryDoc, conversationId, context))?.cwd ?? null;
    return cwd === null ? [] : chainAddenda((await cwdChain(service, cwd, context)).chain);
  } }, { name: 'context size', async read() {
    if (!size || size.window <= 0 || size.tokens <= size.window * SIZE_NUDGE_SHARE) return [];
    return [{ key: 'nudge:size', version: '1', text: `The context is large (${Math.round(size.tokens / size.window * 100)}% of the model's window). Consider ${STRETCH}.` }];
  } }];
}

/** A request's context: the latest reply's token count and the model's window. */
export type ContextSize = { tokens: number; window: number };
/** The context size a request starts from: the latest reply's token count, against the model's window. */
export function contextSize(messages: readonly Message[], window: number | undefined): ContextSize | undefined {
  const last = messages.findLast(message => message.role === 'assistant');
  return last?.role === 'assistant' && window ? { tokens: last.usage.totalTokens, window } : undefined;
}

