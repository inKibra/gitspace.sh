import {
  AgentDoc,
  CompactionEntry,
  SystemEntry,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type Harness,
  type Storage,
} from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { JsonObject, JsonValue as MessageJson, Message, ModelThinkingLevel, SystemMessage, Tool } from '@earendil-works/pi-ai';
import { utf8ByteLength } from '@earendil-works/chord/output';
import type { RuntimeContextSelection } from '@gitspace/protocol-runtime';
import { ContextAddendaDoc } from './addenda.js';
import { SessionControlsDoc } from './session-controls.js';

/** Entry written at the tail of a workspace cloned or seeded from another workspace, carrying provenance and `ghost_ask` pointer. */
export const FORK_CONTEXT_ENTRY = 'gitspace.fork-context';
/** Entry holding a cloned compaction summary without a pi `head` marker so `planSystemEntries` keeps the cloned system baseline cache-warm. */
export const CLONED_COMPACTION_ENTRY = 'gitspace.cloned-compaction';
/** Entry written into a newly spawned subagent conversation with the parent's declaratively selected context. */
export const SELECTED_CONTEXT_ENTRY = 'gitspace.selected-context';

const SCAN_ENTRIES = 128;
/** Maximum UTF-8 bytes of a serialized clone export payload (leaves headroom under DO RPC / SQLite limits). */
const CLONE_MAX_BYTES = 1_400_000;
/** Maximum UTF-8 characters assembled for a `select` context block. */
const SELECT_MAX_CHARS = 140_000;
/** Maximum characters of one tool result or drive file inside a `select` block before clipping with a pointer. */
const SELECT_ITEM_MAX_CHARS = 24_000;
/** Addendum keys tied to the specific workspace identity/branch; stripped on clone so the new workspace emits its own after the cached prefix. */
const WORKSPACE_SCOPED_ADDENDA = new Set(['workspace', 'workspace-base', 'stack', 'project-board', 'cwd', 'directory']);
const EXCLUDED_STOP_REASONS = new Set(['error', 'aborted']);
/** A workspace's own drive, as its conversation names it. */
const OWN_DRIVE = 'drive://workspace/';

export type ExportedCloneEntry = {
  sourceEntryId: number;
  kind: string;
  data?: JsonValue;
  model: Message[];
};

export type ExportedWorkspaceContext =
  | {
      kind: 'clone';
      sourceWorkspaceId: string;
      sourceWorkspaceName: string;
      sourceConversationId: string;
      untilEntryId: number | null;
      compactionEntryId: number | null;
      system: { sections: Record<string, string>; tools: Tool[] } | null;
      entries: ExportedCloneEntry[];
      addenda: { told: Record<string, string>; at: Record<string, number> };
      model: {
        provider: string;
        modelId: string;
        thinkingLevel: ModelThinkingLevel | null;
        role: string | null;
        fastMode: boolean;
      } | null;
      truncated: boolean;
    }
  | {
      kind: 'select';
      sourceWorkspaceId: string;
      sourceWorkspaceName: string;
      sourceConversationId: string;
      untilEntryId: number | null;
      text: string;
      entryCount: number;
      driveCount: number;
    };

export type DriveTextReader = (url: string) => Promise<string | null>;

async function scanAllEntries(storage: Storage, conversationId: ConversationId, context: Context): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanEntries({ conversationId, order: 'ascending' }, SCAN_ENTRIES, cursor, context);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return entries;
}

/** Finds the latest completed entry ID in `entries` with zero unresolved tool calls, never slicing mid-tool-call. */
export function findLatestCompletedEntryId(entries: readonly EntryRecord[], withdrawn?: ReadonlySet<string>): number | null {
  const pending = new Set<string>();
  let lastSafe: number | null = null;
  for (const entry of entries) {
    if (withdrawn?.has(String(entry.id))) continue;
    let failedAttempt = false;
    for (const message of entry.model ?? []) {
      if (message.role === 'assistant') {
        if (EXCLUDED_STOP_REASONS.has(message.stopReason)) {
          failedAttempt = true;
          continue;
        }
        for (const block of message.content) {
          if (block.type === 'toolCall') pending.add(block.id);
        }
      } else if (message.role === 'toolResult') {
        pending.delete(message.toolCallId);
      }
    }
    if (!failedAttempt && pending.size === 0) lastSafe = Number(entry.id);
  }
  return lastSafe;
}

function replaySystemBaseline(messages: readonly Message[]): { sections: Record<string, string>; tools: Tool[] } | null {
  const sections = new Map<string, string>();
  const tools: Tool[] = [];
  let sawSystem = false;
  for (const message of messages) {
    if (message.role !== 'system') continue;
    sawSystem = true;
    const sys = message as SystemMessage;
    if (sys.sections) {
      for (const [key, value] of Object.entries(sys.sections)) {
        if (value === null) sections.delete(key);
        else sections.set(key, value);
      }
    }
    if (sys.toolsRemoved) {
      const removed = new Set(sys.toolsRemoved.map(item => item.name));
      for (let i = tools.length - 1; i >= 0; i -= 1) {
        if (removed.has(tools[i]!.name)) tools.splice(i, 1);
      }
    }
    if (sys.toolsAdded) {
      for (const added of sys.toolsAdded) {
        const index = tools.findIndex(item => item.name === added.name);
        if (index >= 0) tools[index] = added;
        else tools.push(added);
      }
    }
  }
  return sawSystem ? { sections: Object.fromEntries(sections), tools: JSON.parse(JSON.stringify(tools)) as Tool[] } : null;
}

function effectiveMessages(entry: EntryRecord, edit: { action: 'omit' } | { action: 'replace'; messages: readonly Message[] } | undefined): Message[] {
  if (edit?.action === 'omit') return [];
  const list = edit?.action === 'replace' ? edit.messages : (entry.model ?? []);
  return list.filter(message => message.role !== 'assistant' || !EXCLUDED_STOP_REASONS.has(message.stopReason));
}

/**
 * Exports a workspace conversation for cache-warm `clone`: replays the active system baseline (`sections` + `tools`)
 * and copies verbatim entries from the latest compaction/reset head through the latest completed entry (never
 * mid-tool-call). Earlier pre-compaction history stays in the source workspace, reachable via `ghost_ask`.
 */
export async function exportCloneContext(options: {
  harness: Harness;
  storage: Storage;
  conversationId: ConversationId;
  sourceWorkspaceId: string;
  sourceWorkspaceName: string;
  withdrawn?: ReadonlySet<string>;
  context: Context;
}): Promise<Extract<ExportedWorkspaceContext, { kind: 'clone' }>> {
  const { harness, storage, conversationId, sourceWorkspaceId, sourceWorkspaceName, withdrawn, context } = options;
  const allEntries = await scanAllEntries(storage, conversationId, context);
  const untilEntryId = findLatestCompletedEntryId(allEntries, withdrawn);
  const [agent, controls, addendaDoc] = await Promise.all([
    harness.snapshot(AgentDoc, conversationId, context),
    harness.snapshot(SessionControlsDoc, conversationId, context),
    harness.snapshot(ContextAddendaDoc, conversationId, context),
  ]);
  const model = agent?.model
    ? {
        provider: agent.model.provider,
        modelId: agent.model.modelId,
        thinkingLevel: agent.thinkingLevel ?? null,
        role: controls?.role ?? null,
        fastMode: controls?.fastMode ?? false,
      }
    : null;
  if (untilEntryId === null) {
    return {
      kind: 'clone',
      sourceWorkspaceId,
      sourceWorkspaceName,
      sourceConversationId: String(conversationId),
      untilEntryId: null,
      compactionEntryId: null,
      system: null,
      entries: [],
      addenda: { told: {}, at: {} },
      model,
      truncated: false,
    };
  }

  const prefix = allEntries.filter(entry => Number(entry.id) <= untilEntryId && !withdrawn?.has(String(entry.id)));
  // Latest head marker (compaction or reset) determines the active window, matching pi-durable's deriveRange.
  let headEntry: EntryRecord | undefined;
  for (const entry of prefix) {
    if (entry.head !== undefined) headEntry = entry;
  }
  const compactionEntryId = headEntry && CompactionEntry.is(headEntry) ? Number(headEntry.id) : null;
  const windowStart = headEntry ? Math.min(Number(headEntry.id), Number(headEntry.head)) : 0;
  const windowEntries = prefix.filter(entry => Number(entry.id) >= windowStart);

  // Collect edits applied by entries in the window.
  const edits = new Map<number, { action: 'omit' } | { action: 'replace'; messages: readonly Message[] }>();
  for (const entry of windowEntries) {
    for (const edit of entry.edits ?? []) {
      if (edit.action === 'omit') edits.set(Number(edit.target), { action: 'omit' });
      else if (edit.action === 'replace') edits.set(Number(edit.target), { action: 'replace', messages: edit.messages });
    }
  }

  // Active entries in pi-durable replay order: head marker first (when present), then entries >= head.head excluding head itself & older head markers.
  const activeEntries = headEntry
    ? [
        headEntry,
        ...windowEntries.filter(entry => Number(entry.id) >= Number(headEntry.head) && Number(entry.id) !== Number(headEntry.id) && entry.head === undefined),
      ]
    : windowEntries;

  // Replay all system messages across prefix up to untilEntryId (post-head baseline if present, else whole prefix)
  // so the cloned workspace starts with the exact active sections and tools.
  const postHeadSystems = headEntry
    ? activeEntries.filter(entry => SystemEntry.is(entry) && Number(entry.id) > Number(headEntry.id))
    : [];
  const systemSourceEntries = postHeadSystems.length > 0 ? postHeadSystems : prefix.filter(entry => SystemEntry.is(entry));
  const systemMessages = systemSourceEntries.flatMap(entry => effectiveMessages(entry, edits.get(Number(entry.id))));
  const system = replaySystemBaseline(systemMessages);

  const cloned: ExportedCloneEntry[] = [];
  for (const entry of activeEntries) {
    if (SystemEntry.is(entry)) continue;
    const messages = effectiveMessages(entry, edits.get(Number(entry.id))).filter(message => message.role !== 'system');
    if (messages.length === 0) continue;
    cloned.push({
      sourceEntryId: Number(entry.id),
      kind: CompactionEntry.is(entry) ? CLONED_COMPACTION_ENTRY : entry.kind,
      ...(entry.data !== undefined ? { data: entry.data } : {}),
      model: messages,
    });
  }

  // Bound total serialized size safely by trimming oldest non-compaction entries in complete tool-paired chunks if needed.
  let truncated = false;
  while (cloned.length > 1 && utf8ByteLength(JSON.stringify(cloned)) > CLONE_MAX_BYTES) {
    const dropIndex = cloned[0]!.kind === CLONED_COMPACTION_ENTRY ? 1 : 0;
    if (dropIndex >= cloned.length) break;
    // Drop through matching tool results so we never leave an orphan toolResult at the front.
    let end = dropIndex + 1;
    const droppedCalls = new Set<string>();
    for (const msg of cloned[dropIndex]!.model) {
      if (msg.role === 'assistant') {
        for (const block of msg.content) {
          if (block.type === 'toolCall') droppedCalls.add(block.id);
        }
      }
    }
    while (end < cloned.length && droppedCalls.size > 0) {
      for (const msg of cloned[end]!.model) {
        if (msg.role === 'toolResult') droppedCalls.delete(msg.toolCallId);
      }
      end += 1;
    }
    cloned.splice(dropIndex, end - dropIndex);
    truncated = true;
  }

  // Carry over non-workspace-scoped addendum versions still present in the cloned prefix so addendaForRequest
  // does not re-append them after the cached prefix.
  const keptIds = new Set(cloned.map(item => item.sourceEntryId));
  const told: Record<string, string> = {};
  const at: Record<string, number> = {};
  for (const [key, version] of Object.entries(addendaDoc?.told ?? {})) {
    if (WORKSPACE_SCOPED_ADDENDA.has(key)) continue;
    const entryAt = addendaDoc?.at[key];
    if (entryAt === undefined) continue;
    if (entryAt === 0 && compactionEntryId !== null) {
      told[key] = version;
      at[key] = 0;
    } else if (keptIds.has(entryAt)) {
      told[key] = version;
      at[key] = entryAt;
    }
  }

  return {
    kind: 'clone',
    sourceWorkspaceId,
    sourceWorkspaceName,
    sourceConversationId: String(conversationId),
    untilEntryId,
    compactionEntryId,
    system,
    entries: cloned,
    addenda: { told, at },
    model,
    truncated,
  };
}

function renderMessageForSelect(message: Message): string {
  if (message.role === 'user') {
    if (typeof message.content === 'string') return message.content;
    return message.content
      .map(block => (block.type === 'text' ? block.text : `[${block.type}]`))
      .join('\n');
  }
  if (message.role === 'assistant') {
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === 'text' && block.text.trim()) parts.push(block.text);
      else if (block.type === 'toolCall') parts.push(`[tool_call ${block.name}: ${JSON.stringify(block.arguments).slice(0, 600)}]`);
    }
    return parts.join('\n');
  }
  if (message.role === 'toolResult') {
    const raw = message.content
      .map(block => (block.type === 'text' ? block.text : `[${block.type}]`))
      .join('\n');
    const body = raw.length > SELECT_ITEM_MAX_CHARS ? `${raw.slice(0, SELECT_ITEM_MAX_CHARS)}\n…(truncated; ${raw.length} chars total)` : raw;
    return `[tool_result ${message.toolName}${message.isError ? ' ERROR' : ''}]:\n${body}`;
  }
  return '';
}

function formatGhostPointer(options: {
  sourceWorkspaceId?: string;
  sourceWorkspaceName?: string;
  sourceConversationId?: string;
  isRootConversation?: boolean;
  untilEntryId: number | null;
}): string {
  const args: Record<string, string | number> = {};
  if (options.sourceWorkspaceId) args.workspaceId = options.sourceWorkspaceId;
  if (options.sourceConversationId && options.isRootConversation === false) args.conversationId = options.sourceConversationId;
  if (options.untilEntryId !== null) args.until = options.untilEntryId;
  const callArgs = Object.entries(args)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(', ');
  const label = options.sourceWorkspaceName
    ? `${options.sourceWorkspaceName} (${options.sourceWorkspaceId})`
    : options.sourceWorkspaceId ?? 'the parent conversation';
  return `For earlier or omitted details from ${label}${options.untilEntryId !== null ? ` up to entry #${options.untilEntryId}` : ''}, call ghost_ask({ ${callArgs ? `${callArgs}, ` : ''}question: "..." }) or history_read({ ${options.sourceWorkspaceId ? `workspaceId: ${JSON.stringify(options.sourceWorkspaceId)}` : ''} }).`;
}

/**
 * Deterministically assembles a verbatim context block from a source conversation according to a
 * `RuntimeContextSelection` (compaction summary, last N completed turns, exact entry IDs/ranges,
 * drive documents, and optional `ghost_ask` pointer). Used by both subagent `select` and workspace `select`.
 */
export async function buildSelectedContext(options: {
  storage: Storage;
  conversationId: ConversationId;
  selection: RuntimeContextSelection;
  sourceWorkspaceId?: string;
  sourceWorkspaceName?: string;
  isRootConversation?: boolean;
  withdrawn?: ReadonlySet<string>;
  readDrive?: DriveTextReader;
  context: Context;
}): Promise<{ text: string; untilEntryId: number | null; entryCount: number; driveCount: number }> {
  const { storage, conversationId, selection, sourceWorkspaceId, sourceWorkspaceName, isRootConversation, withdrawn, readDrive, context } = options;
  const allEntries = await scanAllEntries(storage, conversationId, context);
  const untilEntryId = findLatestCompletedEntryId(allEntries, withdrawn);
  const visible = untilEntryId === null ? [] : allEntries.filter(entry => Number(entry.id) <= untilEntryId && !withdrawn?.has(String(entry.id)));
  const byId = new Map<number, EntryRecord>(visible.map(entry => [Number(entry.id), entry]));

  const sections: string[] = [];
  const headerSource = sourceWorkspaceName
    ? `workspace "${sourceWorkspaceName}" (${sourceWorkspaceId})`
    : sourceWorkspaceId ?? `conversation ${String(conversationId)}`;
  sections.push(`<selected-context source=${JSON.stringify(headerSource)}${untilEntryId !== null ? ` until="${untilEntryId}"` : ''}>`);

  // 1. Latest compaction summary
  let compactionIncludedId: number | null = null;
  if (selection.compaction) {
    let latestCompaction: EntryRecord | undefined;
    for (const entry of visible) {
      if (CompactionEntry.is(entry)) latestCompaction = entry;
    }
    if (latestCompaction) {
      compactionIncludedId = Number(latestCompaction.id);
      const text = (latestCompaction.model ?? []).map(renderMessageForSelect).filter(Boolean).join('\n').trim();
      if (text) {
        sections.push(`## Compaction summary ([#${compactionIncludedId}])\n${text}`);
      }
    }
  }

  // 2. Collect selected entry IDs (explicit entries/ranges)
  const wantedIds = new Set<number>();
  if (selection.entries) {
    for (const item of selection.entries) {
      if (typeof item === 'number') {
        if (byId.has(item)) wantedIds.add(item);
      } else {
        const rawStart = item[0];
        const rawEnd = item[1];
        if (rawStart === undefined || rawEnd === undefined) continue;
        const start = Math.min(rawStart, rawEnd);
        const end = Math.max(rawStart, rawEnd);
        for (const entry of visible) {
          const id = Number(entry.id);
          if (id >= start && id <= end && !SystemEntry.is(entry)) wantedIds.add(id);
        }
      }
    }
  }
  if (compactionIncludedId !== null) wantedIds.delete(compactionIncludedId);

  const sortedIds = [...wantedIds].sort((a, b) => a - b);
  let entryCount = 0;
  if (sortedIds.length > 0) {
    const renderedEntries: string[] = [];
    for (const id of sortedIds) {
      const entry = byId.get(id);
      if (!entry) continue;
      const lines = (entry.model ?? [])
        .filter(msg => msg.role !== 'system' && (msg.role !== 'assistant' || !EXCLUDED_STOP_REASONS.has(msg.stopReason)))
        .map(msg => {
          const body = renderMessageForSelect(msg).trim();
          return body ? `[#${id} ${msg.role}]\n${body}` : '';
        })
        .filter(Boolean);
      if (lines.length > 0) {
        renderedEntries.push(lines.join('\n\n'));
        entryCount += 1;
      }
    }
    if (renderedEntries.length > 0) {
      sections.push(`## Selected transcript entries (${entryCount})\n${renderedEntries.join('\n\n')}`);
    }
  }

  // 3. Drive documents
  let driveCount = 0;
  if (selection.drive && selection.drive.length > 0) {
    const uniqueUrls = [...new Set(selection.drive)];
    const docBlocks: string[] = [];
    for (const url of uniqueUrls) {
      if (!readDrive) {
        docBlocks.push(`### ${url}\n(Drive reader unavailable in this context; read ${url} directly.)`);
        continue;
      }
      try {
        const content = await readDrive(url);
        if (content === null) {
          docBlocks.push(`### ${url}\n(Not found or non-text artifact.)`);
        } else {
          const clipped = content.length > SELECT_ITEM_MAX_CHARS ? `${content.slice(0, SELECT_ITEM_MAX_CHARS)}\n…(truncated; read ${url} for full file)` : content;
          docBlocks.push(`### ${url}\n${clipped}`);
          driveCount += 1;
        }
      } catch (error) {
        docBlocks.push(`### ${url}\n(Could not read: ${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (docBlocks.length > 0) {
      sections.push(`## Selected drive documents\n${docBlocks.join('\n\n')}`);
    }
  }

  // 4. Ghost pointer (default true)
  if (selection.ghostRef !== false) {
    sections.push(`## History pointer\n${formatGhostPointer({ sourceWorkspaceId, sourceWorkspaceName, sourceConversationId: String(conversationId), isRootConversation, untilEntryId })}`);
  }

  sections.push('</selected-context>');
  let text = sections.join('\n\n');
  if (text.length > SELECT_MAX_CHARS) {
    const footer = `\n\n…(selected context truncated at ${SELECT_MAX_CHARS} chars)\n\n${formatGhostPointer({ sourceWorkspaceId, sourceWorkspaceName, sourceConversationId: String(conversationId), isRootConversation, untilEntryId })}\n</selected-context>`;
    text = `${text.slice(0, Math.max(0, SELECT_MAX_CHARS - footer.length))}${footer}`;
  }
  return { text, untilEntryId, entryCount, driveCount };
}

/** The workspace a fork-context marker's context was copied from, and how; null for any other entry. */
export function forkSource(entry: { readonly kind: string; readonly data?: JsonValue }): { mode: 'clone' | 'select'; workspaceId: string } | null {
  const data = entry.data;
  if (entry.kind !== FORK_CONTEXT_ENTRY || data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const { mode, sourceWorkspaceId } = data;
  return (mode === 'clone' || mode === 'select') && typeof sourceWorkspaceId === 'string' && sourceWorkspaceId !== '' ? { mode, workspaceId: sourceWorkspaceId } : null;
}

function linkedObject(value: JsonObject, drive: string): { [key: string]: JsonValue } {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, linkedJson(item, drive)]));
}

const isList = (value: MessageJson): value is readonly MessageJson[] => Array.isArray(value);

/** `value` with `drive` in place of `drive://workspace/` in every string it holds; its keys stay as they are. */
function linkedJson(value: MessageJson, drive: string): JsonValue {
  if (typeof value === 'string') return value.replaceAll(OWN_DRIVE, drive);
  if (value === null || typeof value !== 'object') return value;
  return isList(value) ? value.map(item => linkedJson(item, drive)) : linkedObject(value, drive);
}

/**
 * An entry written in `workspaceId`, as a workspace that copied it keeps it: every `drive://workspace/` in what it shows
 * or sends to a model names `drive://workspaces/<workspaceId>/`, the address any workspace of the project reads that
 * drive by, since in the copy `drive://workspace/` is the copy's own drive. That is the text of user messages,
 * replies and tool results, tool call arguments, tool result details and the entry's data. Thinking blocks stay as
 * they are (a provider signs them and refuses changed ones), as do system messages, which describe the workspace
 * holding them. An address already naming a workspace or the project (`drive://workspaces/…`, `drive://base/…`) is not
 * one of these, so linking twice changes nothing more.
 */
export function linkSourceDrive<T extends { readonly data?: JsonValue; readonly model?: readonly Message[] }>(entry: T, workspaceId: string): T {
  const drive = `drive://workspaces/${encodeURIComponent(workspaceId)}/`;
  const text = <P extends { type: string }>(part: P) => part.type === 'text' && 'text' in part && typeof part.text === 'string' ? { ...part, text: part.text.replaceAll(OWN_DRIVE, drive) } : part;
  const model = entry.model?.map((message): Message => {
    if (message.role === 'user') return { ...message, content: typeof message.content === 'string' ? message.content.replaceAll(OWN_DRIVE, drive) : message.content.map(text) };
    if (message.role === 'toolResult') return { ...message, content: message.content.map(text), ...(message.details === undefined ? {} : { details: linkedJson(message.details, drive) }) };
    if (message.role === 'assistant') return { ...message, content: message.content.map(block => block.type === 'toolCall' ? { ...block, arguments: linkedObject(block.arguments, drive) } : text(block)) };
    return message;
  });
  return { ...entry, ...(entry.data === undefined ? {} : { data: linkedJson(entry.data, drive) }), ...(model ? { model } : {}) };
}

/**
 * Seeds a newly created workspace's root conversation with an exported `clone` or `select` context.
 * Idempotent: returns `{ imported: false }` if the conversation already has entries.
 * The copied text names the drives it was written about (`linkSourceDrive`): the source's, and for entries the source
 * itself copied from another workspace, that workspace's, which the fork-context marker after them names.
 */
export async function importWorkspaceContext(options: {
  harness: Harness;
  storage: Storage;
  conversationId: ConversationId;
  payload: ExportedWorkspaceContext;
  context: Context;
}): Promise<{ imported: boolean; entriesWritten: number }> {
  const { harness, storage, conversationId, payload, context } = options;
  const existing = await storage.scanEntries({ conversationId, order: 'ascending' }, 4, undefined, context);
  if (existing.items.length > 0) return { imported: false, entriesWritten: 0 };

  let entriesWritten = 0;
  const now = Date.now();
  await harness.commit(async tx => {
    if (payload.kind === 'clone') {
      if (payload.system) {
        await tx.appendEntry(SystemEntry, conversationId, {
          model: [{
            role: 'system',
            content: '',
            sections: payload.system.sections,
            toolsAdded: payload.system.tools,
            toolsRemoved: [],
            timestamp: now,
          }],
        });
        entriesWritten += 1;
      }
      const remappedEntryIds = new Map<number, number>();
      // Newest first, so each entry is linked to the workspace the marker after it names.
      let writtenIn = payload.sourceWorkspaceId;
      const linked: ExportedCloneEntry[] = [];
      for (const entry of payload.entries.toReversed()) {
        const copied = forkSource(entry);
        linked.push(linkSourceDrive(entry, copied?.mode === 'select' ? copied.workspaceId : writtenIn));
        if (copied?.mode === 'clone') writtenIn = copied.workspaceId;
      }
      for (const entry of linked.reverse()) {
        const written = await tx.appendEntry(conversationId, {
          kind: entry.kind,
          ...(entry.data !== undefined ? { data: entry.data } : {}),
          model: entry.model,
        });
        remappedEntryIds.set(entry.sourceEntryId, Number(written.id));
        entriesWritten += 1;
      }
      // Restore carried-over addenda so the model's Turn-1 request doesn't re-emit them after the cloned prefix.
      const addenda = await tx.doc(ContextAddendaDoc, conversationId);
      for (const [key, version] of Object.entries(payload.addenda.told)) {
        const oldAt = payload.addenda.at[key];
        if (oldAt === undefined) continue;
        addenda.told[key] = version;
        addenda.at[key] = oldAt === 0 ? 0 : (remappedEntryIds.get(oldAt) ?? 0);
      }
      // Preserve source model/role/fastMode so Turn-1 hits the same model's KV prompt cache.
      if (payload.model) {
        const controls = await tx.doc(SessionControlsDoc, conversationId);
        if (payload.model.role !== null) controls.role = payload.model.role;
        controls.fastMode = payload.model.fastMode;
        const agent = await tx.doc(AgentDoc, conversationId);
        agent.model = { provider: payload.model.provider, modelId: payload.model.modelId };
        if (payload.model.thinkingLevel !== null) agent.thinkingLevel = payload.model.thinkingLevel;
      }
      const compactionNote = payload.compactionEntryId !== null ? ` (from compaction #${payload.compactionEntryId})` : '';
      const truncatedNote = payload.truncated ? ' Some oldest post-compaction entries were trimmed to fit the transfer budget.' : '';
      const pointer = formatGhostPointer({
        sourceWorkspaceId: payload.sourceWorkspaceId,
        sourceWorkspaceName: payload.sourceWorkspaceName,
        sourceConversationId: payload.sourceConversationId,
        isRootConversation: true,
        untilEntryId: payload.untilEntryId,
      });
      const forkNotice = payload.untilEntryId !== null
        ? `Cloned from workspace "${payload.sourceWorkspaceName}" (${payload.sourceWorkspaceId}) at entry #${payload.untilEntryId}${compactionNote}.${truncatedNote}\n${pointer}`
        : `Cloned from workspace "${payload.sourceWorkspaceName}" (${payload.sourceWorkspaceId}) (source conversation had no completed entries yet).`;
      await tx.appendEntry(conversationId, {
        kind: FORK_CONTEXT_ENTRY,
        data: {
          mode: 'clone',
          sourceWorkspaceId: payload.sourceWorkspaceId,
          sourceWorkspaceName: payload.sourceWorkspaceName,
          untilEntryId: payload.untilEntryId,
          compactionEntryId: payload.compactionEntryId,
        },
        model: [{ role: 'user', content: forkNotice, timestamp: Date.now() }],
      });
      entriesWritten += 1;
    } else {
      await tx.appendEntry(conversationId, {
        kind: FORK_CONTEXT_ENTRY,
        data: {
          mode: 'select',
          sourceWorkspaceId: payload.sourceWorkspaceId,
          sourceWorkspaceName: payload.sourceWorkspaceName,
          untilEntryId: payload.untilEntryId,
          entryCount: payload.entryCount,
          driveCount: payload.driveCount,
        },
        model: [{ role: 'user', content: payload.text.replaceAll(OWN_DRIVE, `drive://workspaces/${encodeURIComponent(payload.sourceWorkspaceId)}/`), timestamp: now }],
      });
      entriesWritten += 1;
    }
  }, context);

  return { imported: true, entriesWritten };
}
