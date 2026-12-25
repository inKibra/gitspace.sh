import { z } from 'zod';

export const TRACE_SYNC_SCHEMA_VERSION = 1 as const;
export const TRACE_SYNC_CLIENT_VERSION = '1.0.0';
export const TRACE_SYNC_MANIFEST_PATH = '/v1/trace-sync/manifest.json';
export const TRACE_SYNC_BUNDLE_PATH = '/v1/trace-sync/bundle.mjs';
export const TRACE_SYNC_INGEST_PATH = '/v1/trace-sync/ingest';

export const traceSourceCliSchema = z.enum(['claude-code', 'omp', 'codex', 'cursor', 'mcp']);
export type TraceSourceCli = z.infer<typeof traceSourceCliSchema>;

export const traceAnchorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('commit'),
    sha: z.string().regex(/^[a-f0-9]{7,64}$/u, 'Commit SHA must be 7-64 lowercase hex characters'),
    message: z.string().min(1).max(300),
    authorName: z.string().min(1).max(120).optional(),
    authorEmail: z.string().min(3).max(200).optional(),
  }),
  z.object({
    kind: z.literal('note'),
    noteId: z.string().min(1).max(120),
    label: z.string().min(1).max(120),
  }),
]);
export type TraceAnchor = z.infer<typeof traceAnchorSchema>;

export const traceScrubReceiptSchema = z.object({
  scrubbedCount: z.number().int().nonnegative(),
  droppedFileReads: z.number().int().nonnegative(),
  droppedSensitivePaths: z.number().int().nonnegative(),
  droppedSensitiveCommands: z.number().int().nonnegative(),
  truncatedOutputs: z.number().int().nonnegative(),
  failedLinesDropped: z.number().int().nonnegative(),
  categories: z.array(z.string().min(1).max(40)).max(32),
});
export type TraceScrubReceipt = z.infer<typeof traceScrubReceiptSchema>;

export const syncedTraceToolSchema = z.object({
  id: z.string().min(1).max(120),
  tool: z.string().min(1).max(60),
  target: z.string().max(400),
  status: z.enum(['done', 'error']),
  output: z.string().max(2_400),
});
export type SyncedTraceTool = z.infer<typeof syncedTraceToolSchema>;

export const syncedTraceTurnSchema = z.object({
  id: z.string().min(1).max(120),
  startedAt: z.string().min(1).max(64).optional(),
  prompt: z.string().max(8_000),
  thinking: z.string().max(8_000).optional(),
  tools: z.array(syncedTraceToolSchema).max(64),
  assistant: z.string().max(16_000).optional(),
  compaction: z.string().max(8_000).optional(),
});
export type SyncedTraceTurn = z.infer<typeof syncedTraceTurnSchema>;

export const agentTraceFileRangeSchema = z.object({
  path: z.string().min(1).max(400),
  ranges: z.array(z.object({
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    contentHash: z.string().max(80).optional(),
  })).max(64),
});

export const traceSyncIngestRequestSchema = z.object({
  schemaVersion: z.literal(TRACE_SYNC_SCHEMA_VERSION),
  clientVersion: z.string().min(1).max(32),
  sourceCli: traceSourceCliSchema,
  model: z.string().min(1).max(160).optional(),
  projectId: z.string().min(1).max(120).optional(),
  workspaceId: z.string().min(1).max(120).optional(),
  repository: z.string().min(1).max(300).optional(),
  branch: z.string().min(1).max(200).optional(),
  anchor: traceAnchorSchema,
  turns: z.array(syncedTraceTurnSchema).min(1).max(100),
  scrubReceipt: traceScrubReceiptSchema,
  agentTrace: z.array(agentTraceFileRangeSchema).max(100).optional(),
});
export type TraceSyncIngestRequest = z.infer<typeof traceSyncIngestRequestSchema>;

export const syncedTraceRecordSchema = z.object({
  id: z.string().min(1).max(120),
  projectId: z.string().min(1).max(120),
  spaceId: z.string().min(1).max(120),
  schemaVersion: z.literal(TRACE_SYNC_SCHEMA_VERSION),
  sourceCli: traceSourceCliSchema,
  model: z.string().max(160).nullable(),
  authorId: z.string().min(1).max(120),
  authorLabel: z.string().min(1).max(160),
  authProof: z.string().min(1).max(200),
  anchor: traceAnchorSchema,
  turns: z.array(syncedTraceTurnSchema),
  scrubReceipt: traceScrubReceiptSchema,
  agentTrace: z.array(agentTraceFileRangeSchema),
  journalEntryId: z.string().max(120).nullable(),
  createdAt: z.string().min(1).max(64),
});
export type SyncedTraceRecord = z.infer<typeof syncedTraceRecordSchema>;

/** Traces a list names at most: a workspace's newest. */
export const SYNCED_TRACES_LISTED = 100;
/** A trace as a list names it: everything but its text. */
export const syncedTraceSummarySchema = syncedTraceRecordSchema.omit({ turns: true, agentTrace: true }).extend({ turnCount: z.number().int().nonnegative() });
export type SyncedTraceSummary = z.infer<typeof syncedTraceSummarySchema>;

export const traceSyncManifestSchema = z.object({
  schemaVersion: z.literal(TRACE_SYNC_SCHEMA_VERSION),
  clientVersion: z.string().min(1).max(32),
  minClientVersion: z.string().min(1).max(32),
  bundleUrl: z.string().url(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type TraceSyncManifest = z.infer<typeof traceSyncManifestSchema>;

export const traceBootstrapInputSchema = z.object({
  client: z.enum(['claude-code', 'omp', 'codex', 'cursor']).default('claude-code'),
  scope: z.enum(['repo', 'global']).default('repo'),
  projectId: z.string().min(1).max(120).optional(),
  workspaceId: z.string().min(1).max(120).optional(),
  ttlDays: z.number().int().min(1).max(90).default(30),
});
export type TraceBootstrapInput = z.infer<typeof traceBootstrapInputSchema>;

export const traceBootstrapFileSchema = z.object({
  path: z.string().min(1),
  description: z.string().min(1),
  mode: z.enum(['write', 'merge-json', 'append-hook']),
  content: z.string().min(1),
});

export const traceBootstrapOutputSchema = z.object({
  schemaVersion: z.literal(TRACE_SYNC_SCHEMA_VERSION),
  clientVersion: z.string(),
  token: z.string().min(20),
  expiresAt: z.string(),
  ingestUrl: z.string().url(),
  manifestUrl: z.string().url(),
  files: z.array(traceBootstrapFileSchema),
  verifyCommand: z.string(),
});
export type TraceBootstrapOutput = z.infer<typeof traceBootstrapOutputSchema>;

export const listSyncedTracesInputSchema = z.object({
  projectId: z.string().min(1).max(120).optional(),
  workspaceId: z.string().min(1).max(120),
  commitSha: z.string().regex(/^[a-f0-9]{7,64}$/u).optional(),
});
export type ListSyncedTracesInput = z.infer<typeof listSyncedTracesInputSchema>;

/** One synced trace, by its id, the id of its Journal entry, or the start of its commit's hash. */
export const getSyncedTraceInputSchema = z.object({
  projectId: z.string().min(1).max(120).optional(),
  workspaceId: z.string().min(1).max(120),
  trace: z.string().min(1).max(120),
});

// ── 4-Layer Client-Side Turn Scrubber (deterministic, zero external deps) ──

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/iu,
  /(?:^|\/)[^/]*(?:secret|credential|kubeconfig|vault[-_]?token)[^/]*$/iu,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/iu,
  /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/iu,
  /(?:^|\/)\.(?:aws|ssh|gnupg|npmrc|netrc|pypirc|docker\/config\.json)(?:\/|$)/iu,
];

const SENSITIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bprintenv\b/iu,
  /(?:^|[;&|]\s*)env(?:\s*$|\s*[|>;])/iu,
  /\bvault\s+kv\s+get\b/iu,
  /\bkubectl\b[^\n]*\bget\s+secrets?\b/iu,
  /\baws\s+secretsmanager\s+get-secret-value\b/iu,
  /\bgh\s+auth\s+token\b/iu,
  /\bcat\b[^\n]*(?:\.env\b|id_rsa|id_ed25519|\.aws\/credentials)/iu,
];

const READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'cat', 'open_file']);

interface SecretRule {
  category: string;
  pattern: RegExp;
  replace: string | ((match: string, ...groups: string[]) => string);
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    category: 'private_key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
    replace: '[REDACTED:PRIVATE_KEY]',
  },
  {
    category: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
    replace: '[REDACTED:JWT]',
  },
  {
    category: 'github_token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
    replace: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    category: 'api_key',
    pattern: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|xox[bpoas]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hvs\.[A-Za-z0-9_-]{18,}|AIza[0-9A-Za-z_-]{30,})\b/gu,
    replace: '[REDACTED:API_KEY]',
  },
  {
    category: 'bearer_token',
    pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/giu,
    replace: '$1[REDACTED:BEARER]',
  },
  {
    category: 'url_credentials',
    pattern: /(\b(?:https?|postgres(?:ql)?|redis|rediss|mongodb(?:\+srv)?|amqp):\/\/[^:\s/@]+:)([^@\s/]+)(@)/giu,
    replace: '$1[REDACTED:PASSWORD]$3',
  },
  {
    category: 'env_secret',
    pattern: /(\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|DATABASE_URL|ACCESS_KEY)\s*[:=]\s*["']?)([^\s"'`,;]{6,})(["']?)/gu,
    replace: '$1[REDACTED:SECRET]$3',
  },
  {
    category: 'cookie',
    pattern: /(\b(?:session|sid|connect\.sid|auth_token|csrftoken)=)([^\s;,"']{8,})/giu,
    replace: '$1[REDACTED:COOKIE]',
  },
  {
    category: 'pii_ssn',
    pattern: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/gu,
    replace: '[REDACTED:PII_SSN]',
  },
];

function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const PAN_CANDIDATE = /\b(?:\d[ -]*?){13,19}\b/gu;

export interface ScrubContext {
  scrubbedCount: number;
  droppedFileReads: number;
  droppedSensitivePaths: number;
  droppedSensitiveCommands: number;
  truncatedOutputs: number;
  failedLinesDropped: number;
  categories: Set<string>;
}

export function createScrubContext(): ScrubContext {
  return {
    scrubbedCount: 0,
    droppedFileReads: 0,
    droppedSensitivePaths: 0,
    droppedSensitiveCommands: 0,
    truncatedOutputs: 0,
    failedLinesDropped: 0,
    categories: new Set(),
  };
}

export function toScrubReceipt(ctx: ScrubContext): TraceScrubReceipt {
  return {
    scrubbedCount: ctx.scrubbedCount,
    droppedFileReads: ctx.droppedFileReads,
    droppedSensitivePaths: ctx.droppedSensitivePaths,
    droppedSensitiveCommands: ctx.droppedSensitiveCommands,
    truncatedOutputs: ctx.truncatedOutputs,
    failedLinesDropped: ctx.failedLinesDropped,
    categories: [...ctx.categories].sort(),
  };
}

export function isSensitivePath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').trim();
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function isSensitiveCommand(command: string): boolean {
  return SENSITIVE_COMMAND_PATTERNS.some((re) => re.test(command));
}

export function scrubText(raw: string, ctx: ScrubContext): string {
  if (!raw) return '';
  let out = raw;
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.pattern, (...args) => {
      ctx.scrubbedCount += 1;
      ctx.categories.add(rule.category);
      if (typeof rule.replace === 'function') return rule.replace(args[0] as string, ...(args.slice(1, -2) as string[]));
      // Support $1/$2/$3 capture references cleanly
      return rule.replace.replace(/\$(\d)/gu, (_m, n) => String(args[Number(n)] ?? ''));
    });
  }
  // Layer 3: Luhn-verified payment card PANs (avoids false positives on timestamps/IDs/SHAs)
  out = out.replace(PAN_CANDIDATE, (match) => {
    const digits = match.replace(/[^0-9]/gu, '');
    if (digits.length < 13 || digits.length > 19) return match;
    if (!/^(?:4|5[1-5]|3[47]|6(?:011|5)|2[2-7])/u.test(digits)) return match;
    if (!luhnValid(digits)) return match;
    ctx.scrubbedCount += 1;
    ctx.categories.add('pii_pan');
    return '[REDACTED:PII_PAN]';
  });
  return out;
}

export function truncateOutput(text: string, ctx: ScrubContext, maxChars = 1_200): string {
  if (text.length <= maxChars) return text;
  ctx.truncatedOutputs += 1;
  const head = text.slice(0, 400);
  const tail = text.slice(-(maxChars - 500));
  return `${head}\n… [truncated ${text.length - (head.length + tail.length)} chars] …\n${tail}`;
}

export function scrubToolEntry(
  input: { id: string; tool: string; target: string; status: 'done' | 'error'; output: string },
  ctx: ScrubContext,
): SyncedTraceTool {
  const toolLower = input.tool.toLowerCase();
  if ((toolLower === 'bash' || toolLower === 'shell' || toolLower === 'exec') && isSensitiveCommand(input.target)) {
    ctx.droppedSensitiveCommands += 1;
    ctx.categories.add('sensitive_command');
    return {
      id: input.id,
      tool: input.tool,
      target: scrubText(input.target, ctx).slice(0, 120),
      status: input.status,
      output: '[redacted locally: sensitive command output never leaves laptop]',
    };
  }
  if (isSensitivePath(input.target)) {
    ctx.droppedSensitivePaths += 1;
    ctx.categories.add('sensitive_path');
    return {
      id: input.id,
      tool: input.tool,
      target: input.target,
      status: input.status,
      output: `[redacted locally: sensitive path (${input.target}) never leaves laptop]`,
    };
  }
  if (READ_TOOLS.has(toolLower)) {
    ctx.droppedFileReads += 1;
    const lines = input.output ? input.output.split('\n').length : 0;
    return {
      id: input.id,
      tool: input.tool,
      target: scrubText(input.target, ctx).slice(0, 400),
      status: input.status,
      output: lines > 0 ? `[omitted: ${lines} lines read — file contents live in git]` : '[omitted: file contents live in git]',
    };
  }
  return {
    id: input.id,
    tool: input.tool,
    target: scrubText(input.target, ctx).slice(0, 400),
    status: input.status,
    output: truncateOutput(scrubText(input.output, ctx), ctx),
  };
}

// ── Multi-CLI JSONL → Scrubbed SyncedTraceTurn[] converter (Claude Code, omp, Codex) ──

function extractTextParts(content: unknown): { text: string; thinking: string; toolUses: { id: string; name: string; target: string }[]; toolResults: { id: string; output: string; isError: boolean }[] } {
  if (typeof content === 'string') return { text: content, thinking: '', toolUses: [], toolResults: [] };
  if (!Array.isArray(content)) return { text: '', thinking: '', toolUses: [], toolResults: [] };
  const texts: string[] = [];
  const thoughts: string[] = [];
  const toolUses: { id: string; name: string; target: string }[] = [];
  const toolResults: { id: string; output: string; isError: boolean }[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') texts.push(rec.text);
    else if (rec.type === 'thinking' && typeof rec.thinking === 'string') thoughts.push(rec.thinking);
    else if ((rec.type === 'tool_use' || rec.type === 'toolCall') && typeof rec.name === 'string') {
      const args = (rec.input ?? rec.arguments ?? {}) as Record<string, unknown>;
      const target = String(args.path ?? args.file_path ?? args.command ?? args.pattern ?? args.query ?? '');
      toolUses.push({ id: String(rec.id ?? `call-${toolUses.length}`), name: rec.name, target });
    } else if (rec.type === 'tool_result') {
      const out = typeof rec.content === 'string'
        ? rec.content
        : Array.isArray(rec.content)
          ? rec.content.map((c) => (typeof c === 'object' && c && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n')
          : '';
      toolResults.push({ id: String(rec.tool_use_id ?? ''), output: out, isError: rec.is_error === true });
    }
  }
  return { text: texts.join('\n').trim(), thinking: thoughts.join('\n').trim(), toolUses, toolResults };
}

/**
 * Parses a slice of Claude Code, omp, or Codex JSONL lines into scrubbed GitSpace turns.
 * Fail-closed: malformed JSON lines are dropped and counted in `scrubReceipt.failedLinesDropped`.
 */
export function parseAndScrubJsonlSlice(
  jsonl: string,
  _sourceCli: TraceSourceCli,
): { turns: SyncedTraceTurn[]; scrubReceipt: TraceScrubReceipt } {
  const ctx = createScrubContext();
  const lines = jsonl.split('\n').map((l) => l.trim()).filter(Boolean);
  const turns: SyncedTraceTurn[] = [];
  let current: {
    id: string;
    startedAt?: string;
    prompt: string;
    thinking: string[];
    tools: Map<string, { id: string; tool: string; target: string; status: 'done' | 'error'; output: string }>;
    assistant: string[];
    compaction?: string;
  } | null = null;

  const flush = () => {
    if (!current) return;
    turns.push({
      id: current.id,
      ...(current.startedAt ? { startedAt: current.startedAt } : {}),
      prompt: scrubText(current.prompt, ctx).slice(0, 8_000),
      ...(current.thinking.length ? { thinking: scrubText(current.thinking.join('\n\n'), ctx).slice(0, 8_000) } : {}),
      tools: [...current.tools.values()].map((t) => scrubToolEntry(t, ctx)).slice(0, 64),
      ...(current.assistant.length ? { assistant: scrubText(current.assistant.join('\n\n'), ctx).slice(0, 16_000) } : {}),
      ...(current.compaction ? { compaction: scrubText(current.compaction, ctx).slice(0, 8_000) } : {}),
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    let rec: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (!parsed || typeof parsed !== 'object') { ctx.failedLinesDropped += 1; continue; }
      rec = parsed as Record<string, unknown>;
    } catch {
      // Fail-closed: never forward unparseable raw bytes
      ctx.failedLinesDropped += 1;
      continue;
    }

    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
    // Compaction events across Claude Code (`summary`), omp (`compaction`), Codex (`compact_boundary`)
    if (rec.type === 'summary' || rec.type === 'compaction' || rec.type === 'compact_boundary') {
      const summary = String(rec.summary ?? rec.text ?? rec.content ?? '').trim();
      if (summary) {
        if (!current) current = { id: `turn-${turns.length + 1}`, startedAt: ts, prompt: '(context compaction)', thinking: [], tools: new Map(), assistant: [] };
        current.compaction = current.compaction ? `${current.compaction}\n${summary}` : summary;
      }
      continue;
    }

    // Normalize nested `message` envelope (Claude Code & omp wrap `{ message: { role, content } }`)
    const msg = (rec.message && typeof rec.message === 'object' ? rec.message : rec) as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : typeof rec.type === 'string' ? rec.type : '';

    if (role === 'toolResult' || role === 'tool') {
      const id = String(rec.toolCallId ?? msg.toolCallId ?? msg.tool_call_id ?? '');
      const rawOut = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((c) => (typeof c === 'object' && c && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n')
          : String(rec.output ?? '');
      const isError = rec.isError === true || msg.isError === true;
      if (current && id && current.tools.has(id)) {
        const existing = current.tools.get(id)!;
        existing.output = rawOut;
        existing.status = isError ? 'error' : 'done';
      }
      continue;
    }

    if (role === 'user') {
      const parts = extractTextParts(msg.content ?? rec.prompt ?? rec.text);
      // Tool result messages arrive with role === 'user' in Anthropic/Claude Code format
      if (parts.toolResults.length > 0 && !parts.text) {
        for (const tr of parts.toolResults) {
          if (current && tr.id && current.tools.has(tr.id)) {
            const existing = current.tools.get(tr.id)!;
            existing.output = tr.output;
            existing.status = tr.isError ? 'error' : 'done';
          }
        }
        continue;
      }
      if (parts.text) {
        flush();
        current = {
          id: String(rec.uuid ?? rec.id ?? `turn-${turns.length + 1}`),
          startedAt: ts,
          prompt: parts.text,
          thinking: [],
          tools: new Map(),
          assistant: [],
        };
      }
      continue;
    }

    if (role === 'assistant') {
      if (!current) current = { id: `turn-${turns.length + 1}`, startedAt: ts, prompt: '(resumed session)', thinking: [], tools: new Map(), assistant: [] };
      const parts = extractTextParts(msg.content ?? rec.text);
      if (parts.thinking) current.thinking.push(parts.thinking);
      if (parts.text) current.assistant.push(parts.text);
      for (const tu of parts.toolUses) {
        current.tools.set(tu.id, { id: tu.id, tool: tu.name, target: tu.target, status: 'done', output: '' });
      }
    }
  }
  flush();

  return { turns, scrubReceipt: toScrubReceipt(ctx) };
}

// ── Self-updating thin-shim generator for MCP `gitspace_trace_bootstrap` ──

export function buildTraceBootstrapFiles(input: {
  client: TraceBootstrapInput['client'];
  scope: TraceBootstrapInput['scope'];
  token: string;
  accountOrigin: string;
  projectId?: string;
  workspaceId?: string;
}): { files: z.infer<typeof traceBootstrapFileSchema>[]; verifyCommand: string } {
  const manifestUrl = `${input.accountOrigin}${TRACE_SYNC_MANIFEST_PATH}`;
  const ingestUrl = `${input.accountOrigin}${TRACE_SYNC_INGEST_PATH}`;

  const runnerScript = `#!/usr/bin/env node
// GitSpace self-updating thin trace shim (v${TRACE_SYNC_CLIENT_VERSION}).
// Never mutates local session files; fetches & SHA-256 verifies the latest scrubber bundle on push.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CACHE_DIR = join(homedir(), '.gitspace', 'trace-cache');
const CONFIG_PATH = join(homedir(), '.gitspace', 'trace-config.json');
const BUNDLE_PATH = join(CACHE_DIR, 'trace-sync.mjs');
const META_PATH = join(CACHE_DIR, 'manifest.json');

mkdirSync(CACHE_DIR, { recursive: true });
const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));

async function ensureBundle(force = false) {
  const cached = existsSync(META_PATH) ? JSON.parse(readFileSync(META_PATH, 'utf8')) : null;
  if (!force && cached && existsSync(BUNDLE_PATH) && Date.now() - (cached.checkedAt ?? 0) < 3_600_000) return BUNDLE_PATH;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(config.manifestUrl, { headers: cached?.etag ? { 'if-none-match': cached.etag } : {}, signal: controller.signal });
    clearTimeout(timer);
    if (res.status === 304 && existsSync(BUNDLE_PATH)) {
      writeFileSync(META_PATH, JSON.stringify({ ...cached, checkedAt: Date.now() }));
      return BUNDLE_PATH;
    }
    if (res.ok) {
      const manifest = await res.json();
      const bundleRes = await fetch(manifest.bundleUrl);
      const code = await bundleRes.text();
      const hash = createHash('sha256').update(code).digest('hex');
      if (hash !== manifest.sha256) throw new Error('Trace bundle SHA-256 mismatch');
      writeFileSync(BUNDLE_PATH, code);
      writeFileSync(META_PATH, JSON.stringify({ ...manifest, etag: res.headers.get('etag'), checkedAt: Date.now() }));
    }
  } catch { /* Offline or timeout: fall back to last verified cached bundle, never block git push */ }
  return existsSync(BUNDLE_PATH) ? BUNDLE_PATH : null;
}

const bundle = await ensureBundle(process.argv.includes('--upgrade'));
if (!bundle) process.exit(0);
const mod = await import(bundle);
const result = await mod.runTraceSync(process.argv.slice(2), config);
if (result?.upgradeRequired) {
  const upgraded = await ensureBundle(true);
  if (upgraded) await (await import(upgraded)).runTraceSync(process.argv.slice(2), config);
}
`;

  const configJson = `${JSON.stringify({
    schemaVersion: TRACE_SYNC_SCHEMA_VERSION,
    client: input.client,
    ingestUrl,
    manifestUrl,
    token: input.token,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
  }, null, 2)}\n`;

  const files: z.infer<typeof traceBootstrapFileSchema>[] = [
    {
      path: '~/.gitspace/trace-config.json',
      description: 'Scoped revocable GitSpace trace-ingest token and endpoints (chmod 600)',
      mode: 'write',
      content: configJson,
    },
    {
      path: '~/.gitspace/trace-runner.mjs',
      description: 'Self-updating thin shim (ETag-cached + SHA-256 verified bundle, 1.5s offline fallback)',
      mode: 'write',
      content: runnerScript,
    },
    {
      path: '.git/hooks/post-commit',
      description: 'Maps each newly created commit SHA to the active local transcript line window',
      mode: 'append-hook',
      content: 'node ~/.gitspace/trace-runner.mjs post-commit || true\n',
    },
    {
      path: '.git/hooks/pre-push',
      description: 'Scrubs and uploads commit transcript slices when commits are pushed (never blocks push)',
      mode: 'append-hook',
      content: 'node ~/.gitspace/trace-runner.mjs pre-push || true\n',
    },
  ];

  if (input.client === 'claude-code') {
    files.push({
      path: input.scope === 'global' ? '~/.claude/settings.json' : '.claude/settings.local.json',
      description: 'Claude Code Stop & PreCompact hook recording local transcript_path cursor',
      mode: 'merge-json',
      content: `${JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'node ~/.gitspace/trace-runner.mjs cursor --cli claude-code --event stop' }] }],
          PreCompact: [{ hooks: [{ type: 'command', command: 'node ~/.gitspace/trace-runner.mjs cursor --cli claude-code --event pre-compact' }] }],
        },
      }, null, 2)}\n`,
    });
  } else if (input.client === 'codex') {
    files.push({
      path: input.scope === 'global' ? '~/.codex/hooks.json' : '.codex/hooks.json',
      description: 'Codex Stop hook recording local transcript cursor',
      mode: 'merge-json',
      content: `${JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'node ~/.gitspace/trace-runner.mjs cursor --cli codex --event stop' }] }],
        },
      }, null, 2)}\n`,
    });
  } else if (input.client === 'omp') {
    files.push({
      path: '~/.omp/agent/hooks/gitspace-trace.sh',
      description: 'omp turn-stop cursor hook for GitSpace commit trace sync',
      mode: 'write',
      content: '#!/bin/sh\nnode ~/.gitspace/trace-runner.mjs cursor --cli omp --event stop || true\n',
    });
  }

  return {
    files,
    verifyCommand: 'node ~/.gitspace/trace-runner.mjs --verify',
  };
}
