import { z } from 'zod';
import {
  buildTraceBootstrapFiles,
  createScrubContext,
  scrubText,
  scrubToolEntry,
  syncedTraceRecordSchema,
  toScrubReceipt,
  TRACE_SYNC_BUNDLE_PATH,
  TRACE_SYNC_CLIENT_VERSION,
  TRACE_SYNC_INGEST_PATH,
  TRACE_SYNC_MANIFEST_PATH,
  TRACE_SYNC_SCHEMA_VERSION,
  traceBootstrapInputSchema,
  traceBootstrapOutputSchema,
  traceSyncIngestRequestSchema,
  type SyncedTraceRecord,
  type TraceBootstrapInput,
  type TraceBootstrapOutput,
  type TraceSyncManifest,
} from '@gitspace/protocol/trace-sync';
import { scopeAllowsProject } from '@gitspace/protocol/device-grant';
import { accountObject } from './account-objects.js';
import { InspectorWorkspaceMissing, readInspectorContext } from './account-inspector-data.js';
import { projectRefusal } from './runtime-access.js';
import { openToken, sealToken, type SealedTokenKind } from './sealed-token.js';
import { sha256Hex } from './service-tokens.js';
import { acrossRelease } from './release-worker.js';
import { personGitIdentity, phaseRefusal } from './turn-starters.js';
import { createCloudWorkspace } from './cloud-workspace-lifecycle.js';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { linkCaller } from './wait-link.js';

const TRACE_SYNC_TOKEN_KIND: SealedTokenKind = { scope: 'trace-sync:v1', context: 'gitspace-trace-sync-v1' };
const MIN_TRACE_CLIENT_VERSION = '1.0.0';
const INGEST_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB ceiling for scrubbed turn slices

const TraceSyncGrantSchema = z.object({
  version: z.literal(1),
  accountId: z.string().min(1),
  authorId: z.string().min(1),
  authorLabel: z.string().min(1),
  /** The connection that asked for the token. The token is good for what that connection may do when it is used, so
   * revoking it, or its person leaving, ends the token. */
  device: z.string().min(1),
  projectId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  expiresAt: z.number().int(),
});
export type TraceSyncGrant = z.infer<typeof TraceSyncGrantSchema>;

/** Mints a narrow, revocable, expiring trace-ingest token for one user/project/workspace scope. */
export async function mintTraceSyncToken(
  env: Env,
  input: Omit<TraceSyncGrant, 'version' | 'accountId' | 'expiresAt'> & { ttlDays: number },
): Promise<{ token: string; expiresAt: string }> {
  const expiresMs = Date.now() + Math.min(90, Math.max(1, input.ttlDays)) * 24 * 60 * 60_000;
  const grant = TraceSyncGrantSchema.parse({
    version: 1,
    accountId: env.ACCOUNT_ID,
    authorId: input.authorId,
    authorLabel: input.authorLabel,
    device: input.device,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    expiresAt: expiresMs,
  });
  const token = await sealToken(env, TRACE_SYNC_TOKEN_KIND, grant);
  return { token, expiresAt: new Date(expiresMs).toISOString() };
}

/** Verifies a bearer trace-sync token; throws if malformed, wrong account, or expired. */
export async function verifyTraceSyncToken(env: Env, token: string): Promise<TraceSyncGrant> {
  const grant = TraceSyncGrantSchema.parse(await openToken(env, TRACE_SYNC_TOKEN_KIND, token));
  if (grant.accountId !== env.ACCOUNT_ID) throw new Error('Token does not belong to this account');
  return grant;
}

/** Builds the complete MCP `inspector.traces.bootstrap` response (token + thin self-updating shim + hooks). */
export async function createTraceBootstrap(
  env: Env,
  caller: { authorId: string; authorLabel: string; device: string },
  rawInput: TraceBootstrapInput,
): Promise<TraceBootstrapOutput> {
  const input = traceBootstrapInputSchema.parse(rawInput);
  const { token, expiresAt } = await mintTraceSyncToken(env, {
    authorId: caller.authorId,
    authorLabel: caller.authorLabel,
    device: caller.device,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ttlDays: input.ttlDays,
  });
  const accountOrigin = new URL(env.ACCOUNT_URL).origin;
  const { files, verifyCommand } = buildTraceBootstrapFiles({
    client: input.client,
    scope: input.scope,
    token,
    accountOrigin,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
  });
  return traceBootstrapOutputSchema.parse({
    schemaVersion: TRACE_SYNC_SCHEMA_VERSION,
    clientVersion: TRACE_SYNC_CLIENT_VERSION,
    token,
    expiresAt,
    ingestUrl: `${accountOrigin}${TRACE_SYNC_INGEST_PATH}`,
    manifestUrl: `${accountOrigin}${TRACE_SYNC_MANIFEST_PATH}`,
    files,
    verifyCommand,
  });
}

// ── Self-updating client bundle served at /v1/trace-sync/bundle.mjs ──

export const TRACE_SYNC_CLIENT_BUNDLE_SOURCE = `// GitSpace Commit-Anchored Trace Sync Bundle v${TRACE_SYNC_CLIENT_VERSION}
// Runs locally on engineer laptop (read-only on session JSONL); scrubs secrets/PII before POSTing.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VERSION = '${TRACE_SYNC_CLIENT_VERSION}';
const SENSITIVE_PATH = /(?:^|\\/)(?:\\.env(?:\\.[^/]+)?|[^/]*(?:secret|credential|kubeconfig|vault[-_]?token)[^/]*|id_(?:rsa|ed25519|ecdsa|dsa)(?:\\.pub)?|\\.(?:aws|ssh|gnupg|npmrc|netrc|pypirc)(?:\\/|$))|\\.(?:pem|key|p12|pfx)$/iu;
const SENSITIVE_CMD = /\\b(?:printenv|vault\\s+kv\\s+get|kubectl\\b[^\\n]*\\bget\\s+secrets?|aws\\s+secretsmanager\\s+get-secret-value|gh\\s+auth\\s+token)\\b/iu;
const READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'cat', 'open_file']);
const RULES = [
  ['private_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '[REDACTED:PRIVATE_KEY]'],
  ['jwt', /\\beyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b/gu, '[REDACTED:JWT]'],
  ['github_token', /\\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\\b/gu, '[REDACTED:GITHUB_TOKEN]'],
  ['api_key', /\\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|xox[bpoas]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hvs\\.[A-Za-z0-9_-]{18,}|AIza[0-9A-Za-z_-]{30,})\\b/gu, '[REDACTED:API_KEY]'],
  ['bearer_token', /(\\bBearer\\s+)[A-Za-z0-9._~+/=-]{16,}/giu, '$1[REDACTED:BEARER]'],
  ['url_credentials', /(\\b(?:https?|postgres(?:ql)?|redis|rediss|mongodb(?:\\+srv)?):\\/\\/[^:\\s/@]+:)([^@\\s/]+)(@)/giu, '$1[REDACTED:PASSWORD]$3'],
  ['env_secret', /(\\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|DATABASE_URL)\\s*[:=]\\s*["']?)([^\\s"'\`,;]{6,})(["']?)/gu, '$1[REDACTED:SECRET]$3'],
  ['pii_ssn', /\\b(?!000|666|9\\d\\d)\\d{3}-(?!00)\\d{2}-(?!0000)\\d{4}\\b/gu, '[REDACTED:PII_SSN]'],
];

function scrub(text, ctx) {
  if (!text) return '';
  let out = String(text);
  for (const [cat, re, rep] of RULES) {
    out = out.replace(re, (...a) => {
      ctx.scrubbedCount++;
      ctx.categories.add(cat);
      return rep.replace(/\\$(\\d)/gu, (_m, n) => String(a[Number(n)] ?? ''));
    });
  }
  return out;
}

function git(args) {
  try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
}

function statePaths() {
  const gitDir = git(['rev-parse', '--git-dir']);
  if (!gitDir) return null;
  return { state: join(gitDir, 'gitspace-trace-state.json'), map: join(gitDir, 'gitspace-trace-map.json') };
}

function readJson(p, fallback) {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback; } catch { return fallback; }
}

function parseSlice(jsonl) {
  const ctx = { scrubbedCount: 0, droppedFileReads: 0, droppedSensitivePaths: 0, droppedSensitiveCommands: 0, truncatedOutputs: 0, failedLinesDropped: 0, categories: new Set() };
  const turns = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    turns.push({
      id: cur.id,
      ...(cur.startedAt ? { startedAt: cur.startedAt } : {}),
      prompt: scrub(cur.prompt, ctx).slice(0, 8000),
      ...(cur.thinking.length ? { thinking: scrub(cur.thinking.join('\\n\\n'), ctx).slice(0, 8000) } : {}),
      tools: [...cur.tools.values()].slice(0, 64),
      ...(cur.assistant.length ? { assistant: scrub(cur.assistant.join('\\n\\n'), ctx).slice(0, 16000) } : {}),
      ...(cur.compaction ? { compaction: scrub(cur.compaction, ctx).slice(0, 8000) } : {}),
    });
    cur = null;
  };
  for (const raw of jsonl.split('\\n').map((l) => l.trim()).filter(Boolean)) {
    let rec;
    try { rec = JSON.parse(raw); } catch { ctx.failedLinesDropped++; continue; }
    if (!rec || typeof rec !== 'object') { ctx.failedLinesDropped++; continue; }
    if (rec.type === 'summary' || rec.type === 'compaction' || rec.type === 'compact_boundary') {
      const s = String(rec.summary ?? rec.text ?? rec.content ?? '').trim();
      if (s) { cur ??= { id: \`turn-\${turns.length + 1}\`, prompt: '(compaction)', thinking: [], tools: new Map(), assistant: [] }; cur.compaction = s; }
      continue;
    }
    const msg = rec.message && typeof rec.message === 'object' ? rec.message : rec;
    const role = msg.role ?? rec.type;
    const content = msg.content ?? rec.text;
    if (role === 'user' && typeof content === 'string' && content.trim()) {
      flush();
      cur = { id: String(rec.uuid ?? rec.id ?? \`turn-\${turns.length + 1}\`), startedAt: rec.timestamp, prompt: content, thinking: [], tools: new Map(), assistant: [] };
    } else if (role === 'assistant' && Array.isArray(content)) {
      cur ??= { id: \`turn-\${turns.length + 1}\`, prompt: '(resumed)', thinking: [], tools: new Map(), assistant: [] };
      for (const p of content) {
        if (!p || typeof p !== 'object') continue;
        if (p.type === 'thinking' && p.thinking) cur.thinking.push(p.thinking);
        if (p.type === 'text' && p.text) cur.assistant.push(p.text);
        if ((p.type === 'tool_use' || p.type === 'toolCall') && p.name) {
          const args = p.input ?? p.arguments ?? {};
          const target = String(args.path ?? args.file_path ?? args.command ?? '');
          const low = String(p.name).toLowerCase();
          let output = '';
          if ((low === 'bash' || low === 'shell') && SENSITIVE_CMD.test(target)) { ctx.droppedSensitiveCommands++; output = '[redacted locally: sensitive command]'; }
          else if (SENSITIVE_PATH.test(target)) { ctx.droppedSensitivePaths++; output = '[redacted locally: sensitive path]'; }
          else if (READ_TOOLS.has(low)) { ctx.droppedFileReads++; output = '[omitted: file contents live in git]'; }
          cur.tools.set(String(p.id ?? cur.tools.size), { id: String(p.id ?? cur.tools.size), tool: String(p.name), target: scrub(target, ctx).slice(0, 400), status: 'done', output });
        }
      }
    }
  }
  flush();
  return { turns, scrubReceipt: { ...ctx, categories: [...ctx.categories].sort() } };
}

async function upload(entry, config) {
  const lines = readFileSync(entry.transcriptPath, 'utf8').split('\\n').slice(entry.startLine, entry.endLine).join('\\n');
  const { turns, scrubReceipt } = parseSlice(lines);
  if (!turns.length) { entry.synced = true; return 200; }
  const res = await fetch(config.ingestUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: \`Bearer \${config.token}\` },
    body: JSON.stringify({
      schemaVersion: ${TRACE_SYNC_SCHEMA_VERSION},
      clientVersion: VERSION,
      sourceCli: entry.cli,
      ...entry.pushed,
      ...(config.projectId ? { projectId: config.projectId } : {}),
      ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
      anchor: { kind: 'commit', sha: entry.sha, message: entry.message, authorName: entry.authorName, authorEmail: entry.authorEmail },
      turns,
      scrubReceipt,
    }),
  });
  if (res.ok) entry.synced = true;
  return res.status;
}

const waiting = (map) => Object.values(map).filter((entry) => !entry.synced && entry.transcriptPath && existsSync(entry.transcriptPath));

// At the end of a turn, sends what a push could not: its branch had no workspace and no pull request yet.
async function uploadPushed(paths, config) {
  const map = readJson(paths.map, {});
  const pushed = waiting(map).filter((entry) => entry.pushed);
  if (!pushed.length) return;
  for (const entry of pushed) if (await upload(entry, config) !== 200) break;
  writeFileSync(paths.map, JSON.stringify(map, null, 2));
}

export async function runTraceSync(args, config) {
  const cmd = args[0] ?? '';
  if (cmd === '--verify') {
    const res = await fetch(config.manifestUrl);
    console.log(JSON.stringify({ ok: res.ok, clientVersion: VERSION, manifestStatus: res.status }));
    return { ok: res.ok };
  }
  const paths = statePaths();
  if (!paths) return { ok: true };
  if (cmd === 'cursor') {
    const stdin = existsSync('/dev/stdin') ? readFileSync(0, 'utf8').trim() : '';
    let payload = {};
    try { payload = stdin ? JSON.parse(stdin) : {}; } catch {}
    const transcriptPath = payload.transcript_path ?? payload.transcriptPath ?? process.env.GITSPACE_TRANSCRIPT_PATH;
    if (!transcriptPath || !existsSync(transcriptPath)) { await uploadPushed(paths, config); return { ok: true }; }
    const lineCount = readFileSync(transcriptPath, 'utf8').split('\\n').length;
    const prev = readJson(paths.state, {});
    writeFileSync(paths.state, JSON.stringify({ ...prev, cli: args[2] ?? config.client ?? 'claude-code', transcriptPath, lastLine: lineCount, updatedAt: new Date().toISOString() }, null, 2));
    await uploadPushed(paths, config);
    return { ok: true };
  }
  if (cmd === 'post-commit') {
    const sha = git(['rev-parse', 'HEAD']);
    const message = git(['log', '-1', '--pretty=%s']);
    const authorName = git(['log', '-1', '--pretty=%an']);
    const authorEmail = git(['log', '-1', '--pretty=%ae']);
    const state = readJson(paths.state, null);
    if (!sha || !state?.transcriptPath || !existsSync(state.transcriptPath)) return { ok: true };
    const totalLines = readFileSync(state.transcriptPath, 'utf8').split('\\n').length;
    const startLine = state.committedLine ?? 0;
    const map = readJson(paths.map, {});
    map[sha] = { sha, message, authorName, authorEmail, cli: state.cli ?? config.client ?? 'claude-code', transcriptPath: state.transcriptPath, startLine, endLine: totalLines, synced: false };
    writeFileSync(paths.map, JSON.stringify(map, null, 2));
    writeFileSync(paths.state, JSON.stringify({ ...state, committedLine: totalLines }, null, 2));
    return { ok: true };
  }
  if (cmd === 'pre-push') {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const repository = git(['remote', 'get-url', 'origin']);
    const map = readJson(paths.map, {});
    let upgradeRequired = false;
    for (const entry of waiting(map)) {
      entry.pushed = { repository, branch };
      if (await upload(entry, config) === 426) { upgradeRequired = true; break; }
    }
    writeFileSync(paths.map, JSON.stringify(map, null, 2));
    return { ok: !upgradeRequired, upgradeRequired };
  }
  return { ok: true };
}
`;

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

/** `GET /v1/trace-sync/manifest.json` — self-updating shim manifest with real SHA-256 + ETag. */
export async function serveTraceSyncManifest(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  const digest = await sha256Hex(TRACE_SYNC_CLIENT_BUNDLE_SOURCE);
  const etag = `"${digest.slice(0, 16)}"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { etag, 'cache-control': 'public, max-age=300' } });
  }
  const accountOrigin = new URL(env.ACCOUNT_URL).origin;
  const manifest: TraceSyncManifest = {
    schemaVersion: TRACE_SYNC_SCHEMA_VERSION,
    clientVersion: TRACE_SYNC_CLIENT_VERSION,
    minClientVersion: MIN_TRACE_CLIENT_VERSION,
    bundleUrl: `${accountOrigin}${TRACE_SYNC_BUNDLE_PATH}`,
    sha256: digest,
  };
  return Response.json(manifest, {
    headers: { etag, 'cache-control': 'public, max-age=300' },
  });
}

/** `GET /v1/trace-sync/bundle.mjs` — serves the verified client scrubber & hook bundle. */
export async function serveTraceSyncBundle(request: Request): Promise<Response> {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  const digest = await sha256Hex(TRACE_SYNC_CLIENT_BUNDLE_SOURCE);
  return new Response(TRACE_SYNC_CLIENT_BUNDLE_SOURCE, {
    status: 200,
    headers: {
      'content-type': 'text/javascript; charset=utf-8',
      etag: `"${digest.slice(0, 16)}"`,
      'cache-control': 'public, max-age=300',
    },
  });
}

function normalizeRepoSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/[^/]+\//u, '')
    .replace(/^git@[^:]+:/u, '')
    .replace(/\.git$/u, '')
    .replace(/^\/+|\/+$/gu, '');
}

export function formatSyncedTraceNotice(record: SyncedTraceRecord): string {
  const authorParts = record.authorLabel.split(' · ');
  const author = authorParts[0]?.trim() || record.authorId;
  const tool = record.sourceCli;
  const anchorKind = record.anchor.kind;
  const anchorLabel = record.anchor.kind === 'commit'
    ? record.anchor.sha.slice(0, 7)
    : record.anchor.label;
  const turns = `${record.turns.length} turn${record.turns.length === 1 ? '' : 's'}`;
  const baseSummary = record.anchor.kind === 'commit'
    ? `${record.anchor.message} (${turns})`
    : `${record.turns[0]?.prompt.slice(0, 96) || record.anchor.label} (${turns})`;
  const scrubbed = record.scrubReceipt.scrubbedCount > 0 ? ` · ${record.scrubReceipt.scrubbedCount} scrubbed` : '';
  const payload = {
    transcriptId: record.id,
    anchorKind,
    anchorLabel,
    author,
    tool,
    summary: `${baseSummary}${scrubbed}`,
    tone: anchorKind === 'commit' ? 'blue' : 'violet',
  };
  return `<!--gitspace:outside-sync:${JSON.stringify(payload)}-->`;
}

/** Defense-in-depth server-side scrub so no unredacted secret can ever persist even from a custom client. */
export function defenseInDepthScrub(req: z.infer<typeof traceSyncIngestRequestSchema>) {
  const ctx = createScrubContext();
  const turns = req.turns.map((turn) => ({
    ...turn,
    prompt: scrubText(turn.prompt, ctx),
    ...(turn.thinking ? { thinking: scrubText(turn.thinking, ctx) } : {}),
    ...(turn.assistant ? { assistant: scrubText(turn.assistant, ctx) } : {}),
    ...(turn.compaction ? { compaction: scrubText(turn.compaction, ctx) } : {}),
    tools: turn.tools.map((tool) => scrubToolEntry(tool, ctx)),
  }));
  const serverReceipt = toScrubReceipt(ctx);
  return {
    turns,
    scrubReceipt: {
      scrubbedCount: req.scrubReceipt.scrubbedCount + serverReceipt.scrubbedCount,
      droppedFileReads: req.scrubReceipt.droppedFileReads + serverReceipt.droppedFileReads,
      droppedSensitivePaths: req.scrubReceipt.droppedSensitivePaths + serverReceipt.droppedSensitivePaths,
      droppedSensitiveCommands: req.scrubReceipt.droppedSensitiveCommands + serverReceipt.droppedSensitiveCommands,
      truncatedOutputs: req.scrubReceipt.truncatedOutputs + serverReceipt.truncatedOutputs,
      failedLinesDropped: req.scrubReceipt.failedLinesDropped + serverReceipt.failedLinesDropped,
      categories: [...new Set([...req.scrubReceipt.categories, ...serverReceipt.categories])].sort(),
    },
  };
}

/** The addresses a person commits with, as far as GitSpace knows: their Git identity's and the one they were invited by. */
async function emailsOf(env: Env, principalId: string): Promise<ReadonlySet<string>> {
  const [git, people] = await Promise.all([personGitIdentity(env, principalId, true), accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople()]);
  return new Set([git?.email, people.find((person) => person.principalId === principalId)?.email].flatMap((email) => email ? [email.toLowerCase()] : []));
}

/** The workspace for a branch that has none: the one its open pull request has already, else a new one in Review, held by
 * who sent the trace, whose agent writes the Review Guide. One for each pull request; null while the branch has none. */
async function reviewWorkspaceOf(env: Env, project: { id: string; repositoryReference: string | null }, branch: string, creator: string): Promise<{ workspaceId: string; created: boolean } | null> {
  const repository = project.repositoryReference === null ? null : githubRepositoryOf(project.repositoryReference);
  if (repository === null) return null;
  const pull = await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).openPullRequestOf(repository, branch, project.id).catch((error: unknown) => {
    console.warn(JSON.stringify({ event: 'trace_pull_request_read_failed', projectId: project.id, repository, branch, message: error instanceof Error ? error.message : String(error) }));
    return null;
  });
  if (pull === null) return null;
  const { number, title } = pull;
  const existing = async (): Promise<{ workspaceId: string; created: boolean } | null> => {
    const [{ links }, workspaces] = await Promise.all([
      accountObject(env.PROJECT_AUTOMATIONS, `${env.ACCOUNT_ID}:${project.id}`).list(project.id),
      accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${project.id}`).listWorkspaces(),
    ]);
    // In a project with several repositories a link names its own.
    const linked = links.find((link) => link.subject.kind === 'pullRequest' && link.subject.number === number && (link.repository ?? repository).toLowerCase() === repository.toLowerCase())?.workspaceId;
    const own = workspaces.find((workspace) => workspace.id === linked) ?? workspaces.find((workspace) => workspace.sourceKind === 'pull-request' && workspace.sourceRef === String(number));
    return own ? { workspaceId: own.id, created: false } : null;
  };
  const known = await existing();
  if (known) return known;
  try {
    const { workspace } = await createCloudWorkspace(env, env.ACCOUNT_ID, {
      // Named by its pull request, so two uploads at once make one.
      id: `review-pr-${number}-${(await sha256Hex(`${project.id} ${number}`)).slice(0, 8)}`,
      projectId: project.id, name: title.trim().slice(0, 160) || `Review PR ${number}`, branch, phase: 'review', sourceKind: 'pull-request', sourceRef: String(number),
      prompt: `The work on pull request #${number} was done outside GitSpace. This workspace's Journal has a transcript of it for each commit: read them with space_journal (list, then transcript). Read the change, then write the Review Guide with the review-guide-narrator skill. Don't change the code.`,
    }, creator);
    return { workspaceId: workspace.id, created: true };
  } catch (error) {
    const made = await existing();
    if (made) return made;
    throw error;
  }
}

/**
 * `POST /v1/trace-sync/ingest` — commit-anchored & note-anchored trace ingest.
 * No workspace handle lock required. The token's person needs the right to claim workspaces in the workspace's project
 * as they are now (`linkCaller`); a workspace they can't see reads as none. A trace is its sender's: the commit's author
 * is what their machine says, and people commit under addresses GitSpace does not know, so another address is noted on
 * the trace (`authProof`), never refused, and two people's traces of one commit are both kept (`putSyncedTrace`).
 * A branch with an open pull request and no workspace gets one in Review (`reviewWorkspaceOf`).
 */
export async function serveTraceSyncIngest(request: Request, env: Env): Promise<Response> {
  const jsonHeaders = { 'cache-control': 'no-store' };
  if (request.method !== 'POST') return Response.json({ status: 'error', error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, { status: 405, headers: jsonHeaders });

  const auth = request.headers.get('authorization') ?? '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!bearer) return Response.json({ status: 'error', error: { code: 'UNAUTHORIZED', message: 'Missing trace-sync Bearer token' } }, { status: 401, headers: jsonHeaders });

  let grant: TraceSyncGrant;
  try { grant = await verifyTraceSyncToken(env, bearer); }
  catch { return Response.json({ status: 'error', error: { code: 'TOKEN_INVALID', message: 'Trace-sync token is invalid' } }, { status: 401, headers: jsonHeaders }); }
  if (grant.expiresAt <= Date.now()) {
    return Response.json({ status: 'error', error: { code: 'TRACE_TOKEN_EXPIRED', message: 'Trace-sync token expired; re-run gitspace_inspector_traces_bootstrap' } }, { status: 410, headers: jsonHeaders });
  }
  const caller = await linkCaller(env, grant.device);
  if (caller === 'unavailable') return Response.json({ status: 'error', error: { code: 'UNAVAILABLE', message: 'GitSpace could not check this token; push again' } }, { status: 503, headers: jsonHeaders });
  if (caller === 'over') return Response.json({ status: 'error', error: { code: 'TOKEN_INVALID', message: 'The connection this trace-sync token came from was revoked; re-run gitspace_inspector_traces_bootstrap' } }, { status: 401, headers: jsonHeaders });

  const contentLength = Number(request.headers.get('content-length') ?? 0);
  if (contentLength > INGEST_MAX_BYTES) {
    return Response.json({ status: 'error', error: { code: 'PAYLOAD_TOO_LARGE', message: 'Trace slice exceeds 2 MiB limit' } }, { status: 413, headers: jsonHeaders });
  }
  const rawBody = await request.text();
  if (rawBody.length > INGEST_MAX_BYTES) {
    return Response.json({ status: 'error', error: { code: 'PAYLOAD_TOO_LARGE', message: 'Trace slice exceeds 2 MiB limit' } }, { status: 413, headers: jsonHeaders });
  }

  let parsedReq: z.infer<typeof traceSyncIngestRequestSchema>;
  try { parsedReq = traceSyncIngestRequestSchema.parse(JSON.parse(rawBody)); }
  catch (error) {
    return Response.json({ status: 'error', error: { code: 'INVALID_TRACE', message: error instanceof Error ? error.message : 'Invalid trace payload' } }, { status: 400, headers: jsonHeaders });
  }

  // Enforce minimum scrubber/client version so security scrubber updates propagate automatically
  if (compareSemver(parsedReq.clientVersion, MIN_TRACE_CLIENT_VERSION) < 0) {
    const accountOrigin = new URL(env.ACCOUNT_URL).origin;
    return Response.json(
      { status: 'error', error: { code: 'UPGRADE_REQUIRED', message: `Trace client ${parsedReq.clientVersion} is older than ${MIN_TRACE_CLIENT_VERSION}`, manifestUrl: `${accountOrigin}${TRACE_SYNC_MANIFEST_PATH}` } },
      { status: 426, headers: { ...jsonHeaders, 'x-trace-min-version': MIN_TRACE_CLIENT_VERSION } },
    );
  }

  // Verify token scope boundaries
  if (grant.projectId && parsedReq.projectId && parsedReq.projectId !== grant.projectId) {
    return Response.json({ status: 'error', error: { code: 'SCOPE_MISMATCH', message: 'Token is scoped to a different project' } }, { status: 403, headers: jsonHeaders });
  }
  if (grant.workspaceId && parsedReq.workspaceId && parsedReq.workspaceId !== grant.workspaceId) {
    return Response.json({ status: 'error', error: { code: 'SCOPE_MISMATCH', message: 'Token is scoped to a different workspace' } }, { status: 403, headers: jsonHeaders });
  }

  // Resolve target workspace among those the token's person sees: explicit workspaceId -> match (project/repo, branch)
  const index = accountObject(env.USER_PROJECTS, env.ACCOUNT_ID);
  let targetSpaceId = parsedReq.workspaceId ?? grant.workspaceId ?? null;
  let targetProjectId = parsedReq.projectId ?? grant.projectId;
  let created = false;
  if (!targetSpaceId && parsedReq.branch) {
    const projects = (await index.visibleProjects(caller.viewer, 'active')).filter((project) => scopeAllowsProject(caller.scope, project.id));
    const wantedSlug = parsedReq.repository ? normalizeRepoSlug(parsedReq.repository) : null;
    const candidates = targetProjectId
      ? projects.filter((p) => p.id === targetProjectId)
      : wantedSlug
        ? projects.filter((p) => p.repositoryReference && normalizeRepoSlug(p.repositoryReference) === wantedSlug)
        : projects;
    for (const proj of candidates) {
      const workspaces = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${proj.id}`).listWorkspaces();
      const matched = workspaces.find((w) => w.branch === parsedReq.branch && w.kind === 'worktree');
      if (matched) {
        targetProjectId = proj.id;
        targetSpaceId = matched.id;
        break;
      }
    }
    const [project] = candidates;
    // Only where the project is certain: named, or the one with this repository.
    if (targetSpaceId === null && project && candidates.length === 1 && (targetProjectId !== undefined || wantedSlug !== null)
      && (wantedSlug === null || (project.repositoryReference !== null && normalizeRepoSlug(project.repositoryReference) === wantedSlug))) {
      const refused = projectRefusal(await index.projectAccess(caller.viewer, project.id), 'workspace.claim')
        ?? await phaseRefusal(env, { projectId: project.id, phase: 'review', by: { principalId: caller.viewer.principalId }, workspaceId: null });
      if (refused !== null) return Response.json({ status: 'error', error: { code: 'PROJECT_ROLE_FORBIDDEN', message: refused } }, { status: 403, headers: jsonHeaders });
      const review = await reviewWorkspaceOf(env, project, parsedReq.branch, caller.viewer.principalId);
      if (review) {
        targetProjectId = project.id;
        targetSpaceId = review.workspaceId;
        created = review.created;
      }
    }
  }

  const located = targetSpaceId === null ? null : await index.locateWorkspace(targetSpaceId, caller.viewer);
  if (targetSpaceId === null || located === null || (targetProjectId !== undefined && targetProjectId !== located) || !scopeAllowsProject(caller.scope, located)) {
    return Response.json({ status: 'error', error: { code: 'WORKSPACE_NOT_FOUND', message: 'No workspace has this branch, and no open pull request does; the trace is sent again once one is open' } }, { status: 404, headers: jsonHeaders });
  }
  const refused = projectRefusal(await index.projectAccess(caller.viewer, located), 'workspace.claim');
  if (refused !== null) return Response.json({ status: 'error', error: { code: 'PROJECT_ROLE_FORBIDDEN', message: refused } }, { status: 403, headers: jsonHeaders });

  let inspector;
  try {
    inspector = await readInspectorContext(env, env.ACCOUNT_ID, targetSpaceId, located);
  } catch (error) {
    if (error instanceof InspectorWorkspaceMissing) {
      return Response.json({ status: 'error', error: { code: 'WORKSPACE_NOT_FOUND', message: error.message } }, { status: 404, headers: jsonHeaders });
    }
    throw error;
  }

  const scrubbed = defenseInDepthScrub(parsedReq);
  const { anchor } = parsedReq;
  const anchorKey = anchor.kind === 'commit' ? anchor.sha : anchor.noteId;
  // A note is named whole, so two that begin alike are two traces.
  const traceId = anchor.kind === 'commit' ? `commit-${anchorKey.slice(0, 12)}` : `note-${anchorKey}`.slice(0, 100);
  const authProof = anchor.kind !== 'commit' ? 'Attached to workspace note · no handle lock required'
    : anchor.authorEmail !== undefined && (await emailsOf(env, grant.authorId)).has(anchor.authorEmail.toLowerCase()) ? 'Commit author email is theirs · no handle lock required'
      : 'Commit author email is not one of theirs · no handle lock required';

  const record: SyncedTraceRecord = syncedTraceRecordSchema.parse({
    id: traceId,
    projectId: inspector.identity.projectId,
    spaceId: inspector.identity.spaceId,
    schemaVersion: TRACE_SYNC_SCHEMA_VERSION,
    sourceCli: parsedReq.sourceCli,
    model: parsedReq.model ?? null,
    authorId: grant.authorId,
    authorLabel: `${grant.authorLabel} · ${parsedReq.sourceCli}`,
    authProof,
    anchor: parsedReq.anchor,
    turns: scrubbed.turns,
    scrubReceipt: scrubbed.scrubReceipt,
    agentTrace: parsedReq.agentTrace ?? [],
    journalEntryId: null,
    createdAt: new Date().toISOString(),
  });

  const saved = await acrossRelease(() => inspector.context.putSyncedTrace(inspector.identity, record));
  await inspector.authority.appendEvent({
    scope: 'workspace',
    entity: 'journal',
    entityId: inspector.identity.spaceId,
    revision: 0,
    operation: 'updated',
    payload: { spaceId: inspector.identity.spaceId, traceId: saved.id, anchorKind: saved.anchor.kind },
  });
  // A workspace just made has no conversation yet; its first message names the transcripts.
  if (!created) {
    await acrossRelease(() => accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${inspector.identity.spaceId}`)
      .runtimeWorkspaceNotice({ projectId: inspector.identity.projectId, workspaceId: inspector.identity.spaceId }, formatSyncedTraceNotice(saved), 'External trace'))
      .catch(() => {});
  }

  return Response.json({
    status: 'ok',
    value: {
      traceId: saved.id,
      projectId: saved.projectId,
      workspaceId: saved.spaceId,
      journalEntryId: saved.journalEntryId,
      scrubReceipt: saved.scrubReceipt,
    },
  }, { status: 200, headers: jsonHeaders });
}
