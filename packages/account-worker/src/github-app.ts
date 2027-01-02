import { accountObject } from './account-objects.js';
import { z } from 'zod';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import {
  GITHUB_REMOVED_KEPT, GitHubAppOwnerSchema, GitHubLoginSchema, GitHubRepositoryNameSchema, GitHubStateSchema, githubRepositoryOf,
  type GitHubAppManifestForm, type GitHubAppOwner, type GitHubAttemptToken, type GitHubInstallationView, type GitHubInstallRequestView, type GitHubPerson,
  type GitHubProjectAccess, type GitHubProjectBridge, type GitHubRepositoryAccess, type GitHubRepositoryReach, type GitHubRepositoryToken, type GitHubState,
} from '@gitspace/protocol/github';
import { projectRepositories, type CloudProjectSummary, type CloudWorkspaceDefinition, type ProjectRepository } from '@gitspace/protocol';
import { JOIN_RETURN_PARAM, type ChangedRepository, type JoinAnswer, type JoinAsk, type JoinPreview, type JoinState, type RepositoryChangePreview, type WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import { ArtifactsCodeStore, projectCode } from '@gitspace/runtime-workspace-do';
import { workspaceLayoutOf } from '@gitspace/protocol/workspace-repositories';
import { accountAccessResponse, activeAccount } from './account-access.js';
import { AutomationEventSchema, automationEvent, type AutomationEvent, type WatchedItem } from './automation-events.js';
import type { PullRequestFacts } from '@gitspace/protocol/account-directory';
import { isBotLogin, type AutomationWatchOn, type PullRequestState } from '@gitspace/protocol/automations-contract';
import type { TeamActor } from './application.js';
import { GitHubApiError, base64url, githubRequest } from './github-api.js';
import type { ReviewDecision } from '@gitspace/protocol/rpc-contract';
import { reviewPull, type PullReviewOutcome, type ReviewedPull } from './github-pull-review.js';
import type { GitHubRead } from './github-access.js';
import { GITHUB_JOINING_TABLES, GitHubJoining, JOIN_COOKIE, type InstalledOrganization, type JoinStarted, type NumberedRepository, type RepositoryPlace } from './github-joining.js';
import { CHANGED_REPOSITORIES_TABLE, RepositoryNumbers, type RepositoryIdentity } from './github-repositories.js';
import { REPOSITORY_CHANGES_TABLES, RepositoryChanges, type WaitsForDeciders } from './github-repository-changes.js';
import { serviceCookie } from './service-sessions.js';
import { answerReviewThread, readReviewThreads, type PullRequestThreads, type ReviewThreadAnswer, type ReviewThreadRequest } from './github-review-threads.js';
import { completeGuideReaderSignIn } from './guide-shares.js';
import { completeServiceGitHubSignIn } from './service-shares.js';
import { githubPrivateEmail, holderRepositoryToken, personRepositoryToken } from './github-person.js';
import { notifyBrowsers } from './live-notices.js';
import { notifyMachines } from './machine-notices.js';
import { AUTOMATION_DEFAULTS_REVISION } from './project-automations.js';
import { queueAutoBaseUpdate, queueBaseRewriteCheck } from './cloud-workspace-lifecycle.js';
import { CLOUD_READ_REMOTE } from './origin-access.js';
import { projectBranches } from './project-remote.js';
import { acrossRelease } from './release-worker.js';
import { slackNotifyThreadMilestoneBestEffort, slackPostBestEffort } from './slack-app.js';
import { BudgetedDurableObject } from './storage-quarantine.js';

/** How long GitHub gets to work out whether a pull request conflicts before it is asked again. */
const MERGEABLE_WAIT_MS = 3_000;
const PullRequestReadSchema = z.object({
  state: z.enum(['open', 'closed']), draft: z.boolean().optional(), merged: z.boolean(), title: z.string(), html_url: z.string(), head: z.object({ sha: z.string() }),
  mergeable: z.boolean().nullable().optional(), base: z.object({ ref: z.string() }).optional(),
  changed_files: z.number().int().nonnegative().optional(), additions: z.number().int().nonnegative().optional(), deletions: z.number().int().nonnegative().optional(),
});
const PullRequestReviewSchema = z.object({ state: z.string(), user: z.object({ login: z.string(), type: z.string().optional() }).nullable() });

/** What a pull request's reviews, oldest first, come to: each person's latest that decides, a dismissed one deciding
 * nothing. A comment decides nothing either, and leaves what its author said before. */
function reviewOutcome(reviews: readonly z.infer<typeof PullRequestReviewSchema>[]): PullRequestFacts['review'] {
  const latest = new Map<string, string>();
  for (const { state, user } of reviews) if (user && user.type !== 'Bot' && !isBotLogin(user.login) && (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED')) latest.set(user.login, state);
  const states = [...latest.values()];
  return states.includes('CHANGES_REQUESTED') ? 'changes' : states.includes('APPROVED') ? 'approved' : 'none';
}

/** Checks that passed of all that count: a skipped or neutral one says nothing about the commit. */
function checksCounted(runs: readonly { status: string; conclusion: string | null }[], statuses: readonly { state: string }[]): PullRequestFacts['checks'] {
  const counting = runs.filter(({ conclusion }) => conclusion !== 'skipped' && conclusion !== 'neutral');
  return { passed: counting.filter(({ conclusion }) => conclusion === 'success').length + statuses.filter(({ state }) => state === 'success').length, total: counting.length + statuses.length };
}

const STATE_TTL_MS = 15 * 60_000;
/** How long an installation nothing explains stays before GitSpace uninstalls it: a setup callback carrying GitSpace's
 * state (an install on an account the person owns) can still claim it meanwhile. */
const UNCLAIMED_GRACE_MS = 10 * 60_000;
/** How long an installation that may answer a request of unknown organization waits for the account to confirm it. */
const CONFIRM_MS = 7 * 24 * 60 * 60_000;
const UNINSTALL_RETRY_MS = 5 * 60_000;
/** What GitHub says changed in an installation is read this much later, so several events at once are one read. */
const INSTALLATION_SETTLE_MS = 5_000;
/** The first repeat of a read GitHub did not answer; each later one waits twice as long, and the last failure ends it: the
 * next event reads the installation again. */
const INSTALLATION_RETRY_MS = 60_000;
const INSTALLATION_READ_FAILURES = 8;
/** What GitHub says of the App itself, or of a repository that moved, is asked again after this long. */
const APP_READ_MS = 10 * 60_000;
/** An installation token is reused while more than this remains of its hour. */
const TOKEN_REUSE_MARGIN_MS = 5 * 60_000;
const KEPT_DELIVERIES = 500;
/** A pull request's changed files are read up to GitHub's own limit for the endpoint. */
const PULL_REQUEST_FILE_PAGES = 30;
/** Check run conclusions that fail a pull request's checks; neutral and skipped ones pass. */
const FAILED_CONCLUSIONS: Record<string, true> = { failure: true, timed_out: true, cancelled: true, action_required: true, startup_failure: true, stale: true };
/** A recorded delivery about a project's repository: by its number where both are known, whatever its name was then, else
 * by its name. */
const OWN_DELIVERY = '(CASE WHEN repository_number IS NULL OR ?2 IS NULL THEN lower(repository) = lower(?1) ELSE repository_number = ?2 END)';

/** A check suite GitHub lists for a pull request's head commit: its app, `status` (`queued`, `in_progress`,
 * `completed`), `conclusion` once completed, and how many check runs it has. */
export interface PullRequestCheckSuite { app: string; status: string; conclusion: string | null; runs: number }

/** What `GitHubAppDO.pullRequestSettling` reads: the head commit, its check suites, and the review bots working on it,
 * named without `[bot]` (`coderabbitai`). */
export interface PullRequestSettling { headSha: string; suites: PullRequestCheckSuite[]; reviewBots: string[] }

/** A bot as a review bot is named and matched: its login or app slug, lowercased, without `[bot]`. */
function reviewBotName(login: string): string {
  return login.replace(/\[bot\]$/iu, '').toLowerCase();
}

const LISTED_DELIVERIES = 50;
const REPOSITORY_PAGE_SIZE = 100;
const REPOSITORY_PAGES = 100;
/** GitHub caps webhook payloads at 25 MB. */
const WEBHOOK_MAX_BYTES = 25 * 1024 * 1024;
/** `members`, read only, says who is in an organization, for joining with GitHub. */
const DEFAULT_PERMISSIONS: Record<string, 'read' | 'write'> = {
  metadata: 'read', contents: 'write', workflows: 'write', pull_requests: 'write', issues: 'write', checks: 'write', statuses: 'write', deployments: 'read', actions: 'write', members: 'read',
};
/** What tells GitSpace that who is in an organization, or what they can do in its repositories, may have changed. */
const ACCESS_EVENTS = ['organization', 'membership', 'member', 'team', 'team_add', 'repository'];
/** Installation events reach every App without subscribing, so they are not listed. `release` and `deployment_status`
 * reach watch automations (docs/AUTOMATIONS-DESIGN.md §4a). */
const DEFAULT_EVENTS = ['pull_request', 'pull_request_review', 'issue_comment', 'pull_request_review_comment', 'issues', 'push', 'check_suite', 'release', 'deployment_status', ...ACCESS_EVENTS];
/** GitHub remotes as projects record them: https, scp-style SSH and ssh:// URLs, with or without `.git`. */

const GitHubAccountPayloadSchema = z.object({ login: GitHubLoginSchema, type: z.string() });
const ManifestConversionSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1).max(100),
  name: z.string().min(1).max(100),
  html_url: z.string().url(),
  owner: GitHubAccountPayloadSchema,
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  webhook_secret: z.string().min(1),
  pem: z.string().min(1),
});
const InstallationSchema = z.object({
  id: z.number().int().positive(),
  /** `id`: the account's number, which stays when it is renamed. */
  account: GitHubAccountPayloadSchema.extend({ id: z.number().int().positive() }),
  repository_selection: z.enum(['all', 'selected']),
  permissions: z.record(z.string(), z.string()),
  created_at: z.string(),
});
const RepositoriesPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  /** `id`: the repository's number, which stays when it is renamed or moved. */
  repositories: z.array(z.object({ id: z.number().int().positive(), full_name: GitHubRepositoryNameSchema })),
});
/** Only what recording and routing a delivery reads; everything else in the payload is ignored. */
const DeliveryPayloadSchema = z.object({
  action: z.string().max(100).optional(),
  installation: z.object({ id: z.number().int().positive() }).optional(),
  repository: z.object({ id: z.number().int().positive().optional(), full_name: z.string().max(200) }).optional(),
  /** `push`: the pushed ref, its new head, and whether the push deleted it. */
  ref: z.string().max(1_024).optional(),
  after: z.string().max(100).optional(),
  deleted: z.boolean().optional(),
  /** `push`: whether the push rewrote the ref (a force-push). */
  forced: z.boolean().optional(),
  sender: z.object({ login: z.string().min(1).max(100) }).optional(),
});
/** An `installation.created` delivery: who installed the App where, and on which repositories. */
const InstallationCreatedSchema = z.object({
  installation: z.object({ id: z.number().int().positive(), account: GitHubAccountPayloadSchema, repository_selection: z.enum(['all', 'selected']) }),
  sender: z.object({ login: z.string().min(1).max(100) }),
  repositories: z.array(z.object({ full_name: GitHubRepositoryNameSchema })).optional(),
});
type InstallationCreated = z.infer<typeof InstallationCreatedSchema>;
/** A commit id as a push reports a branch's new head. */
const PushedHeadSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
type DeliveryPayload = z.infer<typeof DeliveryPayloadSchema>;
const SetupActionSchema = z.enum(['install', 'update', 'request']);
type SetupAction = z.infer<typeof SetupActionSchema>;
type StatePurpose = 'create' | 'install';
/** What an install state was started for: a project's repository names the account it is meant for. */
interface InstallTarget {
  organization: string;
  projectId: string;
  repository: string;
}

interface AppRow extends Record<string, SqlStorageValue> {
  id: number;
  slug: string;
  name: string;
  html_url: string;
  owner_login: string;
  owner_kind: string;
  client_id: string;
  created_at: number;
  key_updated_at: number;
}
interface InstallationRow extends Record<string, SqlStorageValue> {
  id: number;
  account_login: string;
  account_kind: string;
  repository_selection: string;
  permissions_json: string;
  installed_at: number;
}
interface DeliveryRow extends Record<string, SqlStorageValue> {
  id: string;
  event: string;
  action: string | null;
  installation_id: number | null;
  repository: string | null;
  received_at: number;
  outcome: string;
  /** The delivery as automations read it (`AutomationEvent`); null for events automations do not start on. */
  event_json: string | null;
}
/** An installation not kept yet. What its delivery said is null on rows recorded before GitSpace kept it. */
interface UnclaimedRow extends Record<string, SqlStorageValue> {
  installation_id: number;
  deadline: number;
  confirm: number;
  account_login: string | null;
  account_kind: string | null;
  installed_by: string | null;
  installed_at: number | null;
  repository_selection: string | null;
  repositories_json: string | null;
}
interface RequestRow extends Record<string, SqlStorageValue> {
  id: string;
  organization: string | null;
  project_id: string | null;
  repository: string | null;
  first_requested_at: number;
  last_requested_at: number;
  times: number;
}
/** One GitHub repository of a project; `repository` is lowercased `owner/name` for matching, and `number` GitHub's number
 * for it, null until GitSpace asked. A project with several has one row each. `first`: the project's first repository,
 * the one its GitHub link names. */
interface RepositoryProject {
  id: string;
  name: string;
  repository: string;
  number: number | null;
  first: boolean;
}
/** Why a project is linked: the installation account and the repository name as GitHub reports it. */
interface ProjectLink {
  account: string;
  repository: string;
}

async function installationRepositories(token: string): Promise<z.infer<typeof RepositoriesPageSchema>['repositories']> {
  const listed: z.infer<typeof RepositoriesPageSchema>['repositories'] = [];
  for (let page = 1; page <= REPOSITORY_PAGES; page++) {
    const result = await githubRequest(`/installation/repositories?per_page=${REPOSITORY_PAGE_SIZE}&page=${page}`, { token, schema: RepositoriesPageSchema });
    listed.push(...result.repositories);
    if (result.repositories.length < REPOSITORY_PAGE_SIZE || listed.length >= result.total_count) return listed;
  }
  throw new Error(`This installation covers more than ${REPOSITORY_PAGE_SIZE * REPOSITORY_PAGES} repositories; select fewer on GitHub`);
}

/** The raw body of a webhook delivery up to GitHub's payload cap (Slack's events are far smaller); null beyond it. */
export async function readWebhookBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > WEBHOOK_MAX_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > WEBHOOK_MAX_BYTES) { await reader.cancel(); return null; }
      chunks.push(chunk.value);
    }
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

/** GitHub's requests to the tenant: signed webhooks and the browser callbacks that end in Settings → GitHub, or, for a
 * person's sign-in with the App, in Settings › Profile, whose page finishes it (`github.person.connect`). */
export async function githubRoute(request: Request, env: Env, url: URL): Promise<Response | null> {
  const route = `${request.method} ${url.pathname}`;
  if (route !== 'POST /github/webhook' && route !== 'GET /github/app/created' && route !== 'GET /github/installed' && route !== 'GET /github/callback') return null;
  const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
  if (denied) return denied;
  const github = accountObject(env.GITHUB_APP, env.ACCOUNT_ID);
  if (route === 'GET /github/callback') {
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code') ?? '';
    if (await acrossRelease(() => github.receiveJoin(state, code, serviceCookie(request, JOIN_COOKIE)))) {
      const page = new URL('/', env.ACCOUNT_URL);
      page.searchParams.set(JOIN_RETURN_PARAM, 'done');
      return new Response(null, { status: 303, headers: { location: page.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
    }
    const answer = await acrossRelease(() => github.receivePersonAnswer(state, code));
    if (answer === null) {
      const serviceShare = await completeServiceGitHubSignIn(request, env, url);
      return serviceShare ?? completeGuideReaderSignIn(request, env, url);
    }
    const target = new URL('/settings', env.ACCOUNT_URL);
    target.searchParams.set('page', 'profile');
    target.searchParams.set('part', 'github');
    if (code === '') {
      target.searchParams.set('github', 'error');
      target.searchParams.set('message', 'GitHub did not authorize the sign-in.');
    } else target.searchParams.set('github-sign-in', answer);
    return new Response(null, { status: 303, headers: { location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }
  if (route === 'POST /github/webhook') {
    const event = request.headers.get('x-github-event') ?? '';
    const deliveryId = request.headers.get('x-github-delivery') ?? '';
    const signature = request.headers.get('x-hub-signature-256') ?? '';
    if (!/^[a-z_]{1,100}$/u.test(event) || !/^[A-Za-z0-9-]{1,100}$/u.test(deliveryId) || !signature) {
      return new Response('GitHub delivery headers are missing', { status: 400, headers: { 'cache-control': 'no-store' } });
    }
    const body = await readWebhookBody(request);
    if (!body) return new Response('GitHub delivery is too large', { status: 413, headers: { 'cache-control': 'no-store' } });
    if (!await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).verifyGitHubWebhook(body, signature)) {
      return new Response('GitHub delivery signature rejected', { status: 401, headers: { 'cache-control': 'no-store' } });
    }
    await github.webhook(event, deliveryId, new TextDecoder().decode(body));
    return new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } });
  }
  const target = new URL('/settings', env.ACCOUNT_URL);
  target.searchParams.set('section', 'github');
  try {
    if (route === 'GET /github/app/created') {
      await github.appCreated(url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '');
      target.searchParams.set('github', 'created');
    } else {
      const setupAction = SetupActionSchema.safeParse(url.searchParams.get('setup_action'));
      if (!setupAction.success) throw new Error('GitHub sent an unknown setup action');
      const installationId = url.searchParams.get('installation_id') ?? '';
      target.searchParams.set('github', await github.installed({
        installationId: /^[1-9][0-9]{0,14}$/u.test(installationId) ? Number(installationId) : null,
        setupAction: setupAction.data,
        state: url.searchParams.get('state'),
      }));
    }
  } catch (error) {
    target.searchParams.set('github', 'error');
    target.searchParams.set('message', (error instanceof Error ? error.message : String(error)).slice(0, 200));
  }
  return new Response(null, { status: 303, headers: { location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}

/** The account's GitHub App: its public record, the installations GitSpace started, and recorded webhook deliveries.
 * Secrets live in the credential vault. */
export class GitHubAppDO extends BudgetedDurableObject {
  /** Installation tokens issued, by installation, repository and access; memory only, never stored. */
  private readonly issued = new Map<string, GitHubRepositoryToken>();
  /** The number of the repository a person's token reaches by a name, null when it reaches none, by name and token, until
   * `until`; memory only. */
  private readonly reached = new Map<string, { number: number | null; until: number }>();
  /** A manifest conversion is in flight: a second callback must not create another App meanwhile. */
  private creating = false;
  /** Where a repository GitSpace has no installation for by its name turned out to be, until `until`; memory only. */
  private readonly moved = new Map<string, { place: RepositoryPlace | null; until: number }>();
  /** Whether the App itself asks for the Members permission, as last read; memory only. */
  private asks: { members: boolean; until: number } | null = null;
  /** Which repositories the projects mean (`github-repositories.ts`). */
  private readonly numbers: RepositoryNumbers;
  /** The changes of a project's repository that wait for an Owner or Admin (`github-repository-changes.ts`). */
  private readonly changes: RepositoryChanges;
  /** Joining with GitHub (`github-joining.ts`). */
  private readonly joining: GitHubJoining;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS app (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        id INTEGER NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        html_url TEXT NOT NULL,
        owner_login TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        client_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        key_updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS states (
        state TEXT PRIMARY KEY,
        purpose TEXT NOT NULL CHECK (purpose IN ('create', 'install')),
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS installations (
        id INTEGER PRIMARY KEY,
        account_login TEXT NOT NULL,
        account_kind TEXT NOT NULL,
        repository_selection TEXT NOT NULL,
        permissions_json TEXT NOT NULL,
        installed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS installation_repositories (
        installation_id INTEGER NOT NULL,
        full_name TEXT NOT NULL,
        PRIMARY KEY (installation_id, full_name)
      );
      CREATE TABLE IF NOT EXISTS unclaimed_installations (
        installation_id INTEGER PRIMARY KEY,
        deadline INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS install_requests (
        id TEXT PRIMARY KEY,
        organization TEXT,
        project_id TEXT,
        repository TEXT,
        first_requested_at INTEGER NOT NULL,
        last_requested_at INTEGER NOT NULL,
        times INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS removed_installations (
        account_login TEXT NOT NULL,
        installed_by TEXT NOT NULL,
        removed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS uninstalled_installations (
        id INTEGER PRIMARY KEY,
        account_login TEXT NOT NULL,
        account_kind TEXT NOT NULL,
        uninstalled_by TEXT NOT NULL,
        uninstalled_at INTEGER NOT NULL,
        projects_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS automation_defaults (project_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS installation_reads (installation_id INTEGER PRIMARY KEY, due_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS person (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), login TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS person_sign_ins (state TEXT PRIMARY KEY, principal_id TEXT NOT NULL, code TEXT, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        event TEXT NOT NULL,
        action TEXT,
        installation_id INTEGER,
        repository TEXT,
        received_at INTEGER NOT NULL,
        outcome TEXT NOT NULL
      );
    `);
    const added: Array<[table: string, column: string, type: string]> = [
      ['deliveries', 'event_json', 'TEXT'],
      ['states', 'organization', 'TEXT'], ['states', 'project_id', 'TEXT'], ['states', 'repository', 'TEXT'],
      // An unclaimed installation that waits for confirmation (`confirm` 1) is shown with what its delivery said.
      ['unclaimed_installations', 'confirm', 'INTEGER NOT NULL DEFAULT 0'], ['unclaimed_installations', 'account_login', 'TEXT'],
      ['unclaimed_installations', 'account_kind', 'TEXT'], ['unclaimed_installations', 'installed_by', 'TEXT'],
      ['unclaimed_installations', 'installed_at', 'INTEGER'], ['unclaimed_installations', 'repository_selection', 'TEXT'],
      ['unclaimed_installations', 'repositories_json', 'TEXT'],
      // Projects given defaults before revisions were recorded received the first revision.
      ['automation_defaults', 'revision', 'INTEGER NOT NULL DEFAULT 1'],
      // The account's number on GitHub; null on installations recorded before it, until they are next read.
      ['installations', 'account_number', 'INTEGER'],
      // The repository's number on GitHub; null on what was recorded before it, until the installation is next read.
      ['installation_repositories', 'repository_number', 'INTEGER'], ['deliveries', 'repository_number', 'INTEGER'],
    ];
    for (const [table, column, type] of added) {
      if (!ctx.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some(existing => existing.name === column)) ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    // One login per person; the account-wide `person` row, from before, becomes its first Owner's and stays as it was.
    if (ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person_logins'").toArray().length === 0) {
      ctx.storage.sql.exec('CREATE TABLE person_logins (principal_id TEXT PRIMARY KEY, login TEXT NOT NULL)');
      ctx.storage.sql.exec('INSERT INTO person_logins(principal_id, login) SELECT ?, login FROM person WHERE singleton = 1', env.ACCOUNT_ID);
    }
    // Requests recorded before organizations were: one request whose organization is unknown.
    if (ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_requests'").toArray().length > 0) {
      const pending = ctx.storage.sql.exec<{ first: number | null; last: number | null; times: number }>('SELECT MIN(requested_at) AS first, MAX(requested_at) AS last, COUNT(*) AS times FROM pending_requests').one();
      if (pending.first !== null && pending.last !== null) {
        ctx.storage.sql.exec('INSERT INTO install_requests(id, organization, project_id, repository, first_requested_at, last_requested_at, times) VALUES (?, NULL, NULL, NULL, ?, ?, ?)',
          base64url(crypto.getRandomValues(new Uint8Array(12))), pending.first, pending.last, pending.times);
      }
      ctx.storage.sql.exec('DROP TABLE pending_requests');
    }
    ctx.storage.sql.exec(CHANGED_REPOSITORIES_TABLE);
    this.numbers = new RepositoryNumbers({
      env, sql: ctx.storage.sql,
      listed: (repository) => this.listedNumber(repository),
      token: (repository) => {
        const installationId = this.coverage(repository);
        return installationId === null ? this.anyToken() : this.wideToken(installationId, { metadata: 'read' });
      },
      listAgain: async () => {
        for (const { installation_id: id } of ctx.storage.sql.exec<{ installation_id: number }>('SELECT DISTINCT installation_id FROM installation_repositories WHERE repository_number IS NULL').toArray()) await this.syncInstallation(id, false);
      },
      changed: () => this.changed(),
      armAlarm: () => this.armAlarm(),
    });
    ctx.storage.sql.exec(GITHUB_JOINING_TABLES);
    ctx.storage.sql.exec(REPOSITORY_CHANGES_TABLES);
    this.changes = new RepositoryChanges({
      env, sql: ctx.storage.sql, changed: () => this.changed(),
      letInBy: (project, repositoryUrl) => this.joining.letInBy(project, repositoryUrl),
      couldJoin: (project, repositoryUrl) => this.joining.couldJoin(project, repositoryUrl),
    });
    this.joining = new GitHubJoining({
      env, sql: ctx.storage.sql,
      organizations: () => this.organizations(),
      refresh: (installationId) => this.refreshOrganization(installationId),
      read: (installationId, members) => this.reader(installationId, members),
      locate: (projectId, repository, installationId) => this.locate(projectId, repository, installationId),
      find: (name) => this.find(name),
      accountNumber: (login) => this.accountNumber(login),
      accepted: (projectId, number) => this.changes.accepted(projectId, number),
      accept: (projectIds, by) => this.changes.accept(projectIds, by),
      entered: (projectId, url, organization) => this.changes.entered(projectId, url, organization),
      stopped: (organization) => this.changes.stopped(organization),
      app: () => {
        const app = this.app();
        const settings = app?.owner_kind === 'organization' ? `organizations/${app.owner_login}/settings` : 'settings';
        return app ? { clientId: app.client_id, name: app.name, settingsUrl: `https://github.com/${settings}/apps/${app.slug}/permissions`, owner: app.owner_kind === 'user' ? app.owner_login : null } : null;
      },
      asksForMembers: () => this.asksForMembers(),
      savePersonLogin: (principalId, login) => { ctx.storage.sql.exec('INSERT OR REPLACE INTO person_logins(principal_id, login) VALUES (?, ?)', principalId, login); },
      armAlarm: () => this.armAlarm(),
    });
    // One-time: the repositories of projects from before get their numbers on the alarm.
    if (ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repository_number_reads'").toArray().length === 0) {
      ctx.storage.sql.exec('CREATE TABLE repository_number_reads (id INTEGER PRIMARY KEY CHECK (id = 1), due_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0)');
      if (this.app()) void ctx.blockConcurrencyWhile(() => this.numbers.read(Date.now()));
    }
  }

  /** Whether the App is installed on any organization or account. */
  isInstalled(): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM installations LIMIT 1').toArray().length > 0;
  }

  /** The installs waiting for somebody to say they are the account's, oldest first. */
  unconfirmedInstalls(): GitHubState['unconfirmed'] {
    return GitHubStateSchema.shape.unconfirmed.parse(this.ctx.storage.sql.exec<UnclaimedRow>('SELECT * FROM unclaimed_installations WHERE confirm = 1 ORDER BY installed_at, installation_id').toArray().map((row) => ({
      id: row.installation_id, account: { login: row.account_login, kind: row.account_kind },
      installedBy: row.installed_by, installedAt: new Date(row.installed_at ?? row.deadline).toISOString(), removeAt: new Date(row.deadline).toISOString(),
      repositorySelection: row.repository_selection, repositories: JSON.parse(row.repositories_json ?? '[]'),
    })));
  }

  async state(): Promise<GitHubState> {
    const projects = await this.repositoryProjects();
    const app = this.app();
    return GitHubStateSchema.parse({
      app: app ? {
        id: app.id, slug: app.slug, name: app.name, htmlUrl: app.html_url,
        owner: { login: app.owner_login, kind: app.owner_kind },
        createdAt: new Date(app.created_at).toISOString(), keyUpdatedAt: new Date(app.key_updated_at).toISOString(),
      } : null,
      installations: this.installationViews(projects),
      requests: this.requestViews(projects),
      unconfirmed: this.unconfirmedInstalls(),
      removed: this.ctx.storage.sql.exec<{ account_login: string; installed_by: string; removed_at: number }>('SELECT * FROM removed_installations ORDER BY removed_at DESC, rowid DESC').toArray()
        .map((row) => ({ account: row.account_login, installedBy: row.installed_by, removedAt: new Date(row.removed_at).toISOString() })),
      uninstalled: this.ctx.storage.sql.exec<{ id: number; account_login: string; account_kind: string; uninstalled_by: string; uninstalled_at: number; projects_json: string }>('SELECT * FROM uninstalled_installations ORDER BY uninstalled_at DESC').toArray()
        .map((row) => ({ id: row.id, account: { login: row.account_login, kind: row.account_kind }, uninstalledBy: row.uninstalled_by, uninstalledAt: new Date(row.uninstalled_at).toISOString(), projects: JSON.parse(row.projects_json) })),
      deliveries: this.ctx.storage.sql.exec<DeliveryRow>('SELECT * FROM deliveries ORDER BY received_at DESC, rowid DESC LIMIT ?', LISTED_DELIVERIES).toArray()
        .map((row) => ({
          id: row.id, event: row.event, action: row.action, installationId: row.installation_id,
          repository: row.repository, receivedAt: new Date(row.received_at).toISOString(), outcome: row.outcome,
        })),
    });
  }

  /** A person's own GitHub (`GitHubPersonSchema`): their saved login, else for the account's first Owner the owner of a
   * user-owned App, and the tokens they connected. */
  async person(principalId: string): Promise<GitHubPerson> {
    const saved = this.ctx.storage.sql.exec<{ login: string }>('SELECT login FROM person_logins WHERE principal_id = ?', principalId).toArray()[0];
    const app = this.app();
    const login = saved ? { login: saved.login, source: 'settings' as const }
      : principalId === this.env.ACCOUNT_ID && app?.owner_kind === 'user' ? { login: app.owner_login, source: 'app-owner' as const } : { login: null, source: null };
    return { ...login, tokens: await acrossRelease(() => accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubPersonTokens(principalId)), appName: app?.name ?? null };
  }

  /** Saves a person's own GitHub login (a leading `@` is dropped); null forgets it. */
  async setPerson(principalId: string, login: string | null): Promise<GitHubPerson> {
    if (login === null) this.ctx.storage.sql.exec('DELETE FROM person_logins WHERE principal_id = ?', principalId);
    else this.ctx.storage.sql.exec('INSERT OR REPLACE INTO person_logins(principal_id, login) VALUES (?, ?)', principalId, GitHubLoginSchema.parse(login.trim().replace(/^@/u, '')));
    return this.person(principalId);
  }

  /** Every login agents may post as: each person's saved login, and the first Owner's App owner when they saved none. */
  ownLogins(): string[] {
    const saved = this.ctx.storage.sql.exec<{ principal_id: string; login: string }>('SELECT principal_id, login FROM person_logins').toArray();
    const app = this.app();
    const owner = app?.owner_kind === 'user' && !saved.some(row => row.principal_id === this.env.ACCOUNT_ID) ? [app.owner_login] : [];
    return [...saved.map(row => row.login), ...owner];
  }

  /** Starts a person's sign-in with the App: GitHub's authorization page, whose answer `/github/callback` records
   * (`receivePersonSignIn`) for the same person to finish (`connectPerson`). */
  startPersonSignIn(principalId: string): { url: string } {
    const app = this.app();
    if (!app) throw new Error('This team has no GitHub App to sign in with. An Admin creates it in Settings › GitHub App.');
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    this.ctx.storage.sql.exec('DELETE FROM person_sign_ins WHERE principal_id = ? OR expires_at < ?', principalId, Date.now());
    this.ctx.storage.sql.exec('INSERT INTO person_sign_ins(state, principal_id, code, expires_at) VALUES (?, ?, NULL, ?)', state, principalId, Date.now() + STATE_TTL_MS);
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', app.client_id);
    url.searchParams.set('redirect_uri', new URL('/github/callback', this.env.ACCOUNT_URL).href);
    url.searchParams.set('state', state);
    return { url: url.href };
  }

  /** Records GitHub's `code` for a person's open sign-in, and answers what finishes it (`connectPerson`); null when `state`
   * is none of theirs (a shared guide's reader). The callback is GitHub's redirect and proves no one, so what finishes it
   * is made here: only the browser GitHub sent back has it, and only the person who started may use it. */
  receivePersonAnswer(state: string, code: string): string | null {
    const row = this.ctx.storage.sql.exec<{ expires_at: number }>('SELECT expires_at FROM person_sign_ins WHERE state = ? AND code IS NULL', state).toArray()[0];
    if (!row) return null;
    if (row.expires_at <= Date.now() || code === '') return state;
    const answer = base64url(crypto.getRandomValues(new Uint8Array(32)));
    this.ctx.storage.sql.exec('UPDATE person_sign_ins SET code = ?, state = ? WHERE state = ?', code, answer, state);
    return answer;
  }

  /** Finishes `principalId`'s own sign-in, once, with what `receivePersonAnswer` gave their browser: their App user token is
   * kept as theirs, and its login saved as theirs. */
  async connectPerson(principalId: string, state: string): Promise<GitHubPerson> {
    const app = this.app();
    const row = this.ctx.storage.sql.exec<{ principal_id: string; code: string | null; expires_at: number }>('SELECT principal_id, code, expires_at FROM person_sign_ins WHERE state = ?', state).toArray()[0];
    if (!app || !row || row.principal_id !== principalId || row.code === null || row.expires_at <= Date.now()) throw new Error('This GitHub sign-in expired or is someone else\'s. Connect GitHub again.');
    this.ctx.storage.sql.exec('DELETE FROM person_sign_ins WHERE state = ?', state);
    const code = row.code;
    const { login } = await acrossRelease(() => accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).connectGitHubPerson(principalId, app.client_id, code, new URL('/github/callback', this.env.ACCOUNT_URL).href));
    return this.setPerson(principalId, login);
  }

  /** The private address GitHub gives the account a person connected (`githubPrivateEmail`), asked of GitHub with their
   * token, App user token first, so it names the account's current login. */
  async personEmail(principalId: string): Promise<string> {
    const clientId = this.app()?.client_id ?? null;
    const tokens = await acrossRelease(() => accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).openGitHubPersonTokens(principalId, clientId));
    return githubPrivateEmail(tokens, token => githubRequest('/user', { token: token.token, schema: z.object({ id: z.number().int().positive(), login: GitHubLoginSchema }) }).catch((error: unknown) => {
      // A token that expired or was revoked on GitHub.
      if (error instanceof GitHubApiError && error.status === 401) return null;
      throw error;
    }));
  }

  /** The token an agent command uses for `repository`, one of `projectId`'s (`personRepositoryToken`): its person's, else,
   * and always for a command no person started (`principalId` null), the installation token. `holders`: on a team machine,
   * the workspace's handle holders, so a push to an origin no installation covers goes as a holder
   * (`holderRepositoryToken`); null on a person's or bot's own machine. Refused while that name is another repository's. */
  async personRepositoryToken(principalId: string | null, repository: string, access: GitHubRepositoryAccess, holders: readonly string[] | null, projectId: string): Promise<GitHubAttemptToken> {
    const number = await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).repositoryNumber(projectId, repository);
    if (holders !== null && this.coverage(repository, number) === null) return this.holderRepositoryToken(principalId, holders, repository, projectId);
    const clientId = this.app()?.client_id ?? null;
    return personRepositoryToken({
      repository, access, covered: this.coverage(repository, number) !== null,
      tokens: async () => principalId === null ? [] : acrossRelease(() => accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).openGitHubPersonTokens(principalId, clientId)),
      reaches: token => this.reaches(projectId, repository, token.token),
      canWrite: login => this.canWrite(repository, login, projectId),
      installation: () => this.repositoryToken(repository, access, projectId),
    });
  }

  /** A team machine's token for pushing to `repository`, one of `projectId`'s that no installation covers
   * (`holderRepositoryToken`): `acting`, the person of the command that pushes (null: no person started it; undefined: no
   * command sent it), when they hold the workspace, else its first holder. */
  async holderRepositoryToken(acting: string | null | undefined, holders: readonly string[], repository: string, projectId: string): Promise<GitHubAttemptToken> {
    const clientId = this.app()?.client_id ?? null;
    return holderRepositoryToken({
      repository, acting, holders,
      tokens: principalId => acrossRelease(() => accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).openGitHubPersonTokens(principalId, clientId)),
      reaches: token => this.reaches(projectId, repository, token.token),
    });
  }

  /** Whether GitHub serves a project's `repository` to a person's `token`; refused when it serves another one by that
   * name. What GitHub answered is remembered in memory for `TOKEN_REUSE_MARGIN_MS`. */
  private async reaches(projectId: string, repository: string, token: string): Promise<boolean> {
    const key = `${repository.toLowerCase()}\0${token}`;
    const known = this.reached.get(key);
    const number = known && known.until > Date.now() ? known.number : await githubRequest(`/repos/${repository}`, { token, schema: z.object({ id: z.number().int().positive() }) }).then(({ id }) => id, (error: unknown) => {
      // A token that expired, was revoked, or does not name the repository.
      if (error instanceof GitHubApiError && (error.status === 401 || error.status === 403 || error.status === 404)) return null;
      throw error;
    });
    if (!known || known.until <= Date.now()) this.reached.set(key, { number, until: Date.now() + TOKEN_REUSE_MARGIN_MS });
    if (number === null) return false;
    await this.numbers.check(projectId, repository, number);
    return true;
  }

  /** Whether the cloud reads a project's repository itself: `repositoryAccess` of its first repository. */
  async projectAccess(projectId: string): Promise<GitHubProjectAccess> {
    const { project, workspaces, bridge } = await this.accessContext(projectId);
    return this.repositoryAccess(project, projectRepositories(project)[0], workspaces, bridge);
  }

  /** Each of a project's repositories (`projectRepositories`) with whether the cloud reads it (`repositoryAccess`). */
  async projectRepositoryAccess(projectId: string): Promise<GitHubRepositoryReach[]> {
    const { project, workspaces, bridge } = await this.accessContext(projectId);
    return Promise.all(projectRepositories(project).map(async (repository) => ({ id: repository.id, url: repository.url, access: await this.repositoryAccess(project, repository, workspaces, bridge) })));
  }

  /** An active project with its workspaces and its bridge (`projectBridge`), the inputs of `repositoryAccess`. */
  private async accessContext(projectId: string): Promise<{ project: CloudProjectSummary; workspaces: CloudWorkspaceDefinition[]; bridge: GitHubProjectBridge | null }> {
    const project = (await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).list('active')).find((candidate) => candidate.id === projectId);
    if (!project) throw new Error(`Project ${projectId} was not found`);
    const [workspaces, bridge] = await Promise.all([accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).listWorkspaces(), this.projectBridge(projectId)]);
    return { project, workspaces, bridge };
  }

  /**
   * Whether the cloud reads one of a project's repositories itself. An HTTPS origin off GitHub, a public repository, or
   * one an installation covers is ready, unless the cloud's import was refused anyway (`awaits-copy`: private outside
   * GitHub, or too large). An SSH origin off GitHub is read only through the machine attached to the project's base
   * workspace, its `bridge` (`needs-machine`); so is a private one the App does not cover, and the answer then also says
   * what stands in the way of the App: no install on its owner, a request an owner there has not answered, or an install
   * that leaves this repository out. Both name the branches the bridge reads (`projectBranches`) and whether the
   * project's repository waits for a machine to copy it in (`awaitsCopy`).
   */
  private async repositoryAccess(project: CloudProjectSummary, repository: ProjectRepository, workspaces: CloudWorkspaceDefinition[], bridge: GitHubProjectBridge | null): Promise<GitHubProjectAccess> {
    if (repository.url === null) return { state: 'ready' };
    const awaitsCopy = await new ArtifactsCodeStore(this.env.ARTIFACTS).awaitsMachineSeed(projectCode(project.id, { list: workspaceLayoutOf(projectRepositories(project)), repoId: repository.id }), repository.baseBranch);
    const github = githubRepositoryOf(repository.url);
    const number = github === null ? null : await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).repositoryNumber(project.id, github);
    return this.originAccess(repository.url, number, bridge, projectBranches(repository.baseBranch, workspaces), awaitsCopy);
  }

  /** Whether the cloud reads a repository no project holds yet (in `normalizeRemoteRepositoryUrl` form), in
   * `repositoryAccess`'s terms with no bridge, no branches, and no copy awaited. */
  async remoteAccess(origin: string): Promise<GitHubProjectAccess> {
    return this.originAccess(origin, null, null, [], false);
  }

  /** `repositoryAccess` of one origin, given its number, its project's bridge and branches, and `awaitsCopy`. */
  private async originAccess(origin: string, number: number | null, bridge: GitHubProjectBridge | null, branches: string[], awaitsCopy: boolean): Promise<GitHubProjectAccess> {
    const github = githubRepositoryOf(origin);
    if (github === null && !CLOUD_READ_REMOTE.test(origin.trim())) return { state: 'needs-machine', origin, bridge, branches, awaitsCopy };
    if (github === null || this.coverage(github, number) !== null || await this.publicOnGitHub(github)) return awaitsCopy ? { state: 'awaits-copy', origin } : { state: 'ready' };
    const organization = github.slice(0, github.indexOf('/'));
    const appName = this.app()?.name ?? null;
    if (appName === null) return { state: 'needs-app', repository: github, organization, appName, bridge, branches, awaitsCopy };
    const projects = await this.repositoryProjects();
    const request = this.requestViews(projects).find((candidate) => candidate.organization?.toLowerCase() === organization.toLowerCase());
    if (request) return { state: 'requested', repository: github, organization, appName, request, bridge, branches, awaitsCopy };
    const installation = this.installationViews(projects).find((candidate) => candidate.account.login.toLowerCase() === organization.toLowerCase());
    if (installation) return { state: 'not-selected', repository: github, organization, appName, installation, bridge, branches, awaitsCopy };
    return { state: 'needs-app', repository: github, organization, appName, bridge, branches, awaitsCopy };
  }

  /** The machine a ref import or a checkout's origin fetch goes through: one attached (not detached) to the project's
   * base workspace, an online one first. Its attachments are read without starting the workspace's runtime. */
  private async projectBridge(projectId: string): Promise<GitHubProjectBridge | null> {
    const attachments = (await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).runtimeAttachmentRecords({ projectId, workspaceId: projectId }))
      .filter((attachment) => attachment.state !== 'detached');
    const attachment = attachments.find((candidate) => candidate.online) ?? attachments[0];
    if (!attachment) return null;
    const machine = await accountObject(this.env.FLEET_CATALOG, this.env.ACCOUNT_ID).getMachine(attachment.machineId);
    return { machineId: attachment.machineId, label: machine?.label ?? attachment.machineId, online: attachment.online };
  }

  /** The manifest form that creates the App on GitHub; its state is good for one creation callback. */
  startApp(owner: GitHubAppOwner): GitHubAppManifestForm {
    const parsed = GitHubAppOwnerSchema.parse(owner);
    if (this.app() || this.creating) throw new Error('This team already has a GitHub App');
    const state = this.createState('create', null);
    const manifest = {
      name: `GitSpace ${this.env.TENANT_ID}`,
      url: this.env.ACCOUNT_URL,
      description: `Connects GitHub to the GitSpace team ${this.env.TENANT_ID}.`,
      hook_attributes: { url: new URL('/github/webhook', this.env.ACCOUNT_URL).href, active: true },
      redirect_url: new URL('/github/app/created', this.env.ACCOUNT_URL).href,
      setup_url: new URL('/github/installed', this.env.ACCOUNT_URL).href,
      setup_on_update: true,
      callback_urls: [new URL('/github/callback', this.env.ACCOUNT_URL).href],
      public: true,
      default_permissions: DEFAULT_PERMISSIONS,
      default_events: DEFAULT_EVENTS,
    };
    const action = parsed.kind === 'organization'
      ? `https://github.com/organizations/${encodeURIComponent(parsed.login)}/settings/apps/new`
      : 'https://github.com/settings/apps/new';
    return { action: `${action}?state=${state}`, manifest: JSON.stringify(manifest) };
  }

  /** GitHub's redirect after the App was created: exchange the code for the App and its secrets, once. */
  async appCreated(code: string, state: string): Promise<void> {
    if (this.consumeState(state, 'create') === null) throw new Error('This GitHub App link expired or was already used; start again from Settings');
    if (!/^[A-Za-z0-9_-]{1,256}$/u.test(code)) throw new Error('GitHub sent an invalid App code');
    if (this.app() || this.creating) throw new Error('This team already has a GitHub App');
    this.creating = true;
    try {
      const created = await githubRequest(`/app-manifests/${code}/conversions`, { method: 'POST', schema: ManifestConversionSchema });
      await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).putGitHubApp({
        appId: created.id, privateKey: created.pem, webhookSecret: created.webhook_secret, clientSecret: created.client_secret,
      });
      const now = Date.now();
      this.ctx.storage.sql.exec(
        'INSERT INTO app(singleton, id, slug, name, html_url, owner_login, owner_kind, client_id, created_at, key_updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        created.id, created.slug, created.name, created.html_url, created.owner.login,
        created.owner.type === 'Organization' ? 'organization' : 'user', created.client_id, now, now,
      );
    } finally {
      this.creating = false;
    }
    this.changed();
  }

  /** The App's install page, carrying a state the setup callback must present. Started from a project, the state names
   * the account owning the project's repository, and GitHub opens with that account chosen when its id can be read. */
  async startInstall(projectId?: string): Promise<{ url: string }> {
    const app = this.app();
    if (!app) throw new Error('Create the GitHub App first');
    const base = `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`;
    if (projectId === undefined) return { url: `${base}?state=${this.createState('install', null)}` };
    const target = await this.installTarget(projectId);
    const state = this.createState('install', target);
    const account = await githubRequest(`/users/${encodeURIComponent(target.organization)}`, { token: await this.anyToken(), schema: z.object({ id: z.number().int().positive() }) })
      .catch((error: unknown) => { console.error(JSON.stringify({ event: 'github_install_target_unread', organization: target.organization, message: error instanceof Error ? error.message : String(error) })); return null; });
    return { url: account ? `${base}/permissions?target_id=${account.id}&state=${state}` : `${base}?state=${state}` };
  }

  /** GitHub's setup redirect. An install GitSpace started is kept, and a request it started is recorded (one per
   * organization; requests whose organization is unknown are one). An update of a kept installation refreshes it.
   * GitHub drops the state when it routes an install through its own pages (a request already pending sends it to
   * the target picker), so a request without one is left for the signed-in app to record (`recordStartedRequest`);
   * this unauthenticated redirect never records one. Any other redirect changes nothing: the installation webhook
   * decides. */
  async installed(input: { installationId: number | null; setupAction: SetupAction; state: string | null }): Promise<'installed' | 'updated' | 'requested' | 'request-unrecorded' | 'received'> {
    if (!this.app()) throw new Error('This team has no GitHub App');
    const started = this.consumeState(input.state, 'install');
    if (input.setupAction === 'request') {
      if (started === null) return 'request-unrecorded';
      this.recordRequest(started.target);
      this.changed();
      return 'requested';
    }
    if (input.installationId === null) throw new Error('GitHub did not say which installation changed');
    if (started !== null) {
      await this.syncInstallation(input.installationId, true);
      return input.setupAction === 'update' ? 'updated' : 'installed';
    }
    if (input.setupAction === 'update' && this.installation(input.installationId)) {
      await this.syncInstallation(input.installationId, false);
      return 'updated';
    }
    return 'received';
  }

  /** Records a request the account's own browser reports making on GitHub after GitHub returned without state: for a
   * project's repository owner when it started from that project, of unknown organization otherwise. */
  async recordStartedRequest(projectId?: string): Promise<GitHubState> {
    if (!this.app()) throw new Error('This team has no GitHub App');
    this.recordRequest(projectId === undefined ? null : await this.installTarget(projectId));
    this.changed();
    return this.state();
  }

  /** The account owning a project's GitHub repository, which an install started from the project is meant for. */
  private async installTarget(projectId: string): Promise<InstallTarget> {
    const project = (await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).list('active')).find((candidate) => candidate.id === projectId);
    const repository = project?.repositoryReference ? githubRepositoryOf(project.repositoryReference) : null;
    if (!project || repository === null) throw new Error('This project has no GitHub repository');
    return { organization: repository.slice(0, repository.indexOf('/')), projectId, repository };
  }

  /** Forgets a request. GitHub keeps its own until an organization owner answers or the requester cancels it there. */
  async cancelRequest(requestId: string): Promise<GitHubState> {
    this.ctx.storage.sql.exec('DELETE FROM install_requests WHERE id = ?', requestId);
    this.changed();
    return this.state();
  }

  /** Keeps an installation that waited for confirmation. It answers the request whose organization was unknown, which
   * then counts one fewer. */
  async confirmInstallation(installationId: number): Promise<GitHubState> {
    const waiting = this.ctx.storage.sql.exec('SELECT 1 FROM unclaimed_installations WHERE installation_id = ? AND confirm = 1', installationId).toArray().length > 0;
    if (!waiting) throw new Error('This installation is not waiting for confirmation');
    await this.syncInstallation(installationId, true);
    this.ctx.storage.sql.exec('DELETE FROM install_requests WHERE organization IS NULL AND times <= 1');
    this.ctx.storage.sql.exec('UPDATE install_requests SET times = times - 1 WHERE organization IS NULL');
    this.changed();
    return this.state();
  }

  /** Uninstalls the App from an account on GitHub: a kept installation, or one waiting for confirmation. GitSpace stops
   * using it first, so the deletion's webhook finds nothing to record. */
  async uninstall(installationId: number): Promise<GitHubState> {
    const known = this.installation(installationId) !== undefined
      || this.ctx.storage.sql.exec('SELECT 1 FROM unclaimed_installations WHERE installation_id = ?', installationId).toArray().length > 0;
    if (!known) throw new Error('GitSpace has no such installation');
    await this.deleteOnGitHub(installationId);
    await this.removeInstallation(installationId, null);
    this.changed();
    return this.state();
  }

  /** Removes the App from GitSpace: uninstalled wherever it is, its keys and the sign-ins through it deleted. An account
   * GitHub doesn't answer for is named in `left`: GitSpace stops using that one all the same, since the App's own
   * deletion, which only its owner can do, on `deleteUrl`, ends it. */
  async removeApp(): Promise<{ state: GitHubState; deleteUrl: string; left: string[]; people: number }> {
    const app = this.app();
    if (!app) throw new Error('This team has no GitHub App');
    const { sql } = this.ctx.storage;
    const installs = [
      ...sql.exec<{ id: number; login: string | null }>('SELECT id, account_login AS login FROM installations').toArray(),
      ...sql.exec<{ id: number; login: string | null }>('SELECT installation_id AS id, account_login AS login FROM unclaimed_installations').toArray(),
    ];
    const left: string[] = [];
    for (const { id, login } of installs) {
      await this.deleteOnGitHub(id).catch((error: unknown) => {
        left.push(login ?? 'an account GitHub didn’t name');
        console.error(JSON.stringify({ event: 'github_app_uninstall_failed', installationId: id, message: error instanceof Error ? error.message : String(error) }));
      });
      await this.removeInstallation(id, null);
    }
    const { people } = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).removeGitHubApp(app.client_id);
    this.issued.clear();
    this.ctx.storage.transactionSync(() => {
      for (const table of ['app', 'states', 'install_requests', 'uninstalled_installations', 'removed_installations', 'installation_reads', 'person_sign_ins', 'deliveries']) sql.exec(`DELETE FROM ${table}`);
    });
    this.changed();
    const owner = app.owner_kind === 'organization' ? `organizations/${app.owner_login}/` : '';
    return { state: await this.state(), deleteUrl: `https://github.com/${owner}settings/apps/${app.slug}/advanced`, left, people };
  }

  async dismissUninstalled(installationId: number): Promise<GitHubState> {
    this.ctx.storage.sql.exec('DELETE FROM uninstalled_installations WHERE id = ?', installationId);
    this.changed();
    return this.state();
  }

  async clearRemoved(): Promise<GitHubState> {
    this.ctx.storage.sql.exec('DELETE FROM removed_installations');
    this.changed();
    return this.state();
  }

  /** A delivery whose signature the vault verified. Its id is recorded once; a redelivery changes nothing. */
  async webhook(event: string, deliveryId: string, payloadJson: string): Promise<void> {
    // A delivery can change what an installation covers: tokens are minted afresh after it.
    this.issued.clear();
    let payload: DeliveryPayload | null = null;
    let raw: unknown = null;
    try {
      raw = JSON.parse(payloadJson);
      payload = DeliveryPayloadSchema.parse(raw);
    } catch {
      // Recorded below as unreadable.
    }
    const installationId = payload?.installation?.id ?? null;
    const inserted = this.ctx.storage.sql.exec(
      `INSERT INTO deliveries(id, event, action, installation_id, repository, repository_number, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, 'received')
       ON CONFLICT(id) DO NOTHING RETURNING id`,
      deliveryId, event, payload?.action ?? null, installationId, payload?.repository?.full_name ?? null, payload?.repository?.id ?? null, Date.now(),
    ).toArray();
    if (inserted.length === 0) return;
    let outcome: string;
    try {
      outcome = payload ? await this.deliver(event, deliveryId, payload, raw) : 'dropped: unreadable payload';
    } catch (error) {
      outcome = `failed: ${error instanceof Error ? error.message : String(error)}`;
      console.error(JSON.stringify({ event: 'github_delivery_failed', deliveryId, githubEvent: event, message: outcome }));
    }
    this.ctx.storage.sql.exec('UPDATE deliveries SET outcome = ? WHERE id = ?', outcome.slice(0, 300), deliveryId);
    this.ctx.storage.sql.exec('DELETE FROM deliveries WHERE id NOT IN (SELECT id FROM deliveries ORDER BY received_at DESC, rowid DESC LIMIT ?)', KEPT_DELIVERIES);
    this.changed();
  }

  /** Reads the installations GitHub said something changed in; numbers the repositories that have no number yet; looks at
   * the people who joined with GitHub whose look is due; and uninstalls installations nobody claimed or confirmed before
   * their deadline, and lists each one removed. */
  async alarm(): Promise<void> {
    await this.readInstallations();
    if (await this.numbers.runDue()) await this.joining.projectsChanged();
    await this.joining.runDue();
    const due = this.ctx.storage.sql.exec<UnclaimedRow>('SELECT * FROM unclaimed_installations WHERE deadline <= ?', Date.now()).toArray();
    for (const row of due) {
      if (!this.installation(row.installation_id)) {
        try {
          await this.deleteOnGitHub(row.installation_id);
        } catch (error) {
          console.error(JSON.stringify({ event: 'github_uninstall_failed', installationId: row.installation_id, message: error instanceof Error ? error.message : String(error) }));
          this.ctx.storage.sql.exec('UPDATE unclaimed_installations SET deadline = ? WHERE installation_id = ?', Date.now() + UNINSTALL_RETRY_MS, row.installation_id);
          continue;
        }
        if (row.account_login !== null) {
          this.ctx.storage.sql.exec('INSERT INTO removed_installations(account_login, installed_by, removed_at) VALUES (?, ?, ?)', row.account_login, row.installed_by ?? 'unknown', Date.now());
          this.ctx.storage.sql.exec('DELETE FROM removed_installations WHERE rowid NOT IN (SELECT rowid FROM removed_installations ORDER BY removed_at DESC, rowid DESC LIMIT ?)', GITHUB_REMOVED_KEPT);
        }
      }
      this.ctx.storage.sql.exec('DELETE FROM unclaimed_installations WHERE installation_id = ?', row.installation_id);
    }
    if (due.length > 0) this.changed();
    // The alarm that fired is no longer set: arm the next deadline explicitly.
    await this.armAlarm();
  }

  /** The installation covering a repository (`owner/name`, any case), or null: by its name, else by its `number`, when
   * GitHub has it by another name now. A covered repository is reached only with installation tokens; the account SSH key
   * serves only repositories no installation covers. */
  coverage(repository: string, number: number | null = null): number | null {
    return this.covering(repository, number)?.installation_id ?? null;
  }
  private covering(repository: string, number: number | null): { installation_id: number; full_name: string; repository_number: number | null } | undefined {
    return this.ctx.storage.sql.exec<{ installation_id: number; full_name: string; repository_number: number | null }>(
      'SELECT installation_id, full_name, repository_number FROM installation_repositories WHERE lower(full_name) = lower(?1) OR repository_number = ?2 ORDER BY lower(full_name) <> lower(?1), installation_id LIMIT 1', repository, number,
    ).toArray()[0];
  }

  /** The name GitHub has now for `projectId`'s repository (null: one no project has yet), when an installation covers it;
   * null when none does. */
  async coveredName(repository: string, projectId: string | null): Promise<string | null> {
    const number = projectId === null ? null : await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).repositoryNumber(projectId, repository);
    const name = this.covering(repository, number)?.full_name ?? null;
    return name?.toLowerCase() === repository.toLowerCase() ? repository : name;
  }

  /** The number of the repository an installation covers by this name, as GitHub last listed it. */
  private listedNumber(repository: string): number | null {
    return this.covering(repository, null)?.repository_number ?? null;
  }

  /** The number of `projectId`'s repository (`RepositoryNumbers.check`), refused while its name is another repository's;
   * null while it is not known, and for a repository read for no project. */
  private async ownNumber(repository: string, projectId: string | null): Promise<number | null> {
    return projectId === null ? null : this.numbers.check(projectId, repository, this.listedNumber(repository));
  }

  /** A token for one covered repository of `projectId`, narrowed to it and to reading or writing its contents, workflows,
   * plus any Actions / checks / PR / issue scopes the covering installation actually holds. `projectId` null: a repository
   * no project has yet. Refused while the repository's name is another's. */
  async repositoryToken(repository: string, access: GitHubRepositoryAccess, projectId: string | null): Promise<GitHubRepositoryToken> {
    const permissions: Record<string, 'read' | 'write'> = access === 'write'
      ? { contents: 'write', workflows: 'write', metadata: 'read' }
      : { contents: 'read', metadata: 'read' };
    const number = await this.ownNumber(repository, projectId);
    const installationId = this.coverage(repository, number);
    const row = installationId === null ? undefined : this.installation(installationId);
    if (row) {
      const granted = z.record(z.string(), z.string()).safeParse(JSON.parse(row.permissions_json));
      if (granted.success) {
        const g = granted.data;
        const grant = (key: string, wantWrite: boolean): 'read' | 'write' | null => {
          if (wantWrite && g[key] === 'write') return 'write';
          if (g[key] === 'read' || g[key] === 'write') return 'read';
          return null;
        };
        for (const [key, wantWrite] of [
          ['actions', access === 'write'],
          ['checks', false],
          ['statuses', false],
          ['pull_requests', access === 'write'],
          ['issues', access === 'write'],
        ] as const) {
          const level = grant(key, wantWrite);
          if (level) permissions[key] = level;
        }
      }
    }
    return this.installationToken(repository, number, permissions, `Reaching ${repository} from the cloud`);
  }

  /** Whether anyone may read `repository`. A private repository must be covered by an installation: a reader's user
   * token sees only repositories the App is installed on. */
  async repositoryIsPublic(repository: string): Promise<boolean> {
    if (await this.publicOnGitHub(repository)) return true;
    if (this.coverage(repository) === null) {
      throw new Error(`${repository} is private and the GitHub App is not installed on it, so GitSpace cannot check who may read it. Install the App on ${repository} in Settings → GitHub.`);
    }
    return false;
  }

  /** GitHub serves a public repository's refs without credentials (the request the cloud already makes for origins; the
   * REST API's anonymous limit is shared across Cloudflare's addresses), and answers 401 or 404 for a private one. */
  private async publicOnGitHub(repository: string): Promise<boolean> {
    const response = await fetch(`https://github.com/${repository}.git/info/refs?service=git-upload-pack`, {
      headers: { 'user-agent': 'GitSpace' }, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    }).catch((error: unknown) => { throw new Error(`GitHub could not be reached: ${error instanceof Error ? error.message : String(error)}`); });
    await response.body?.cancel();
    if (response.ok) return true;
    if (response.status !== 401 && response.status !== 404) throw new Error(`GitHub answered ${response.status} for ${repository}`);
    return false;
  }

  /** Every project the App covers gets the default automations (docs/AUTOMATIONS-DESIGN.md §4), whenever its coverage
   * began: projects linked before the defaults existed, and projects created under an existing installation. The
   * revision of the defaults a project received is recorded here, so later calls open no project's automations until
   * the defaults gain one; its automations object offers each default at most once, so one a person deleted does not
   * come back. */
  async provideAutomationDefaults(): Promise<void> {
    const bot = this.botHandle();
    if (bot === null) return;
    const provided = new Set(this.ctx.storage.sql.exec<{ project_id: string }>('SELECT project_id FROM automation_defaults WHERE revision >= ?', AUTOMATION_DEFAULTS_REVISION).toArray().map(row => row.project_id));
    const due = [...this.links(await this.repositoryProjects()).keys()].filter(projectId => !provided.has(projectId));
    const results = await Promise.allSettled(due.map(async projectId => {
      await accountObject(this.env.PROJECT_AUTOMATIONS, `${this.env.ACCOUNT_ID}:${projectId}`).addDefaults({ projectId, bot });
      this.ctx.storage.sql.exec('INSERT INTO automation_defaults(project_id, revision) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision', projectId, AUTOMATION_DEFAULTS_REVISION);
    }));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') console.error('Default automations were not added', { projectId: due[index], error: result.reason });
    }
  }

  /** The tenant's bot as people mention it, `@<slug>`; null without an App. */
  botHandle(): string | null {
    const app = this.app();
    return app ? `@${app.slug}` : null;
  }

  /** Whether `login` may write to `repository`, one of `projectId`'s (admin, maintain or write), read through the
   * installation covering it. */
  async canWrite(repository: string, login: string, projectId: string): Promise<boolean> {
    const number = await this.ownNumber(repository, projectId);
    const token = await this.installationToken(repository, number, { metadata: 'read' }, `Checking who may write to ${repository}`);
    try {
      const access = await githubRequest(`${addressOf(repository, number)}/collaborators/${encodeURIComponent(login)}/permission`, { token: token.token, schema: z.object({ permission: z.string() }) });
      return access.permission === 'admin' || access.permission === 'write';
    } catch (error) {
      // Not a collaborator, or not a user at all (an App's bot).
      if (error instanceof GitHubApiError && error.status === 404) return false;
      throw error;
    }
  }

  /** The paths a pull request changes, read through the installation covering its repository, `projectId`'s when it is one
   * of a project's. */
  async pullRequestFiles(repository: string, number: number, projectId: string | null): Promise<string[]> {
    const own = await this.ownNumber(repository, projectId);
    const token = await this.installationToken(repository, own, { pull_requests: 'read', metadata: 'read' }, `Reading the files of ${repository} pull request #${number}`);
    const paths: string[] = [];
    for (let page = 1; page <= PULL_REQUEST_FILE_PAGES; page++) {
      const files = await githubRequest(`${addressOf(repository, own)}/pulls/${number}/files?per_page=${REPOSITORY_PAGE_SIZE}&page=${page}`, { token: token.token, schema: z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })) });
      for (const file of files) paths.push(file.filename, ...(file.previous_filename ? [file.previous_filename] : []));
      if (files.length < REPOSITORY_PAGE_SIZE) break;
    }
    return paths;
  }

  /** The `count` files a pull request changes most, by lines added and removed, of the first page GitHub lists; read as
   * `pullRequestFiles` reads them. */
  async mostChangedFiles(repository: string, number: number, projectId: string, count: number): Promise<{ path: string; added: number; removed: number }[]> {
    const own = await this.ownNumber(repository, projectId);
    const { token } = await this.installationToken(repository, own, { pull_requests: 'read', metadata: 'read' }, `Reading the files of ${repository} pull request #${number}`);
    const files = await githubRequest(`${addressOf(repository, own)}/pulls/${number}/files?per_page=${REPOSITORY_PAGE_SIZE}`, { token, schema: z.array(z.object({ filename: z.string(), additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() })) });
    return files.map((file) => ({ path: file.filename, added: file.additions, removed: file.deletions }))
      .sort((left, right) => right.added + right.removed - left.added - left.removed).slice(0, count);
  }

  /** Reviews pull requests on GitHub as `principalId`, with a token they connected; null when they connected none. The
   * caller has checked that they are `projectId`'s. */
  async reviewAsPerson(principalId: string, projectId: string, pulls: readonly ReviewedPull[], decision: ReviewDecision, note: string | null): Promise<PullReviewOutcome[] | null> {
    const clientId = this.app()?.client_id ?? null;
    const tokens = await acrossRelease(() => accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).openGitHubPersonTokens(principalId, clientId));
    if (!tokens.length) return null;
    return Promise.all(pulls.map(async (pull): Promise<PullReviewOutcome> => {
      try { return await reviewPull(tokens, addressOf(pull.repository, await this.ownNumber(pull.repository, projectId)), pull, decision, note); }
      catch (error) { return { number: pull.number, outcome: 'failed', problem: error instanceof Error ? error.message : String(error) }; }
    }));
  }

  /** The open pull request of a branch of `projectId`'s repository; null for none. Read through the installation covering
   * it. */
  async openPullRequestOf(repository: string, branch: string, projectId: string): Promise<{ number: number; title: string } | null> {
    const own = await this.ownNumber(repository, projectId);
    const { token } = await this.installationToken(repository, own, { pull_requests: 'read', metadata: 'read' }, `Finding the pull request of ${repository} ${branch}`);
    const head = encodeURIComponent(`${repository.slice(0, repository.indexOf('/'))}:${branch}`);
    const [pull] = await githubRequest(`${addressOf(repository, own)}/pulls?state=open&per_page=1&head=${head}`, { token, schema: z.array(z.object({ number: z.number().int().positive(), title: z.string() })) });
    return pull ?? null;
  }

  /** An open pull request's review threads. The caller has checked whose pull request it is, here and below. */
  async reviewThreads(repository: string, number: number, projectId: string): Promise<PullRequestThreads> {
    return readReviewThreads(await this.reviewThreadToken(repository, number, projectId, { pull_requests: 'read', metadata: 'read' }), repository, number);
  }

  /** Replies in one of its threads, resolves it, or both. GitHub lets an App resolve a thread only with a token that also
   * writes contents (undocumented: github.com/orgs/community/discussions/204269), so only resolving asks for that. */
  async answerReviewThread(repository: string, number: number, projectId: string, request: ReviewThreadRequest): Promise<ReviewThreadAnswer> {
    const token = await this.reviewThreadToken(repository, number, projectId, { pull_requests: 'write', metadata: 'read', ...(request.resolve ? { contents: 'write' as const } : {}) });
    return answerReviewThread(token, repository, number, request);
  }

  private async reviewThreadToken(repository: string, number: number, projectId: string, permissions: Readonly<Record<string, 'read' | 'write'>>): Promise<string> {
    const own = await this.ownNumber(repository, projectId);
    try {
      return (await this.installationToken(repository, own, permissions, `Reaching the review threads of ${repository} #${number}`)).token;
    } catch (error) {
      // GitHub mints no token with a permission the installation was not granted.
      if (!(error instanceof GitHubApiError && error.status === 422)) throw error;
      const needed = Object.entries(permissions).filter(([name]) => name !== 'metadata').map(([name, level]) => `${name === 'contents' ? 'Contents' : 'Pull requests'}: ${level}`).join(' and ');
      throw new Error(`The GitSpace App is missing a permission on ${repository}. This needs ${needed}; whoever manages the App on GitHub can grant it. (${error.message})`);
    }
  }

  /** The state, title and link of a pull request of `projectId`'s repository, and its head commit's check runs and commit statuses together (see
   * `PullRequestState`), read through the installation covering its repository; of an open one also its `facts`, null
   * when its reviews can't be read. GitHub works conflicts out when first asked, so it is asked once more when it
   * hasn't. */
  async pullRequestState(repository: string, number: number, projectId: string): Promise<PullRequestState & { title: string; url: string; facts: PullRequestFacts | null }> {
    const own = await this.ownNumber(repository, projectId), at = addressOf(repository, own);
    const token = (await this.installationToken(repository, own, { pull_requests: 'read', checks: 'read', statuses: 'read', metadata: 'read' }, `Reading ${repository} pull request #${number}`)).token;
    const read = () => githubRequest(`${at}/pulls/${number}`, { token, schema: PullRequestReadSchema });
    let pull = await read();
    if (pull.state === 'open' && pull.mergeable === null) {
      await scheduler.wait(MERGEABLE_WAIT_MS);
      pull = await read();
    }
    const [runs, statuses, review] = await Promise.all([
      githubRequest(`${at}/commits/${pull.head.sha}/check-runs?per_page=100`, { token, schema: z.object({ check_runs: z.array(z.object({ status: z.string(), conclusion: z.string().nullable() })) }) }),
      githubRequest(`${at}/commits/${pull.head.sha}/status`, { token, schema: z.object({ statuses: z.array(z.object({ state: z.string() })) }) }),
      pull.state !== 'open' ? null : githubRequest(`${at}/pulls/${number}/reviews?per_page=100`, { token, schema: z.array(PullRequestReviewSchema) }).then(reviewOutcome).catch((error: unknown) => {
        console.warn(JSON.stringify({ event: 'pull_request_reviews_unread', repository, number, error: error instanceof Error ? error.message : String(error) }));
        return null;
      }),
    ]);
    const outcomes = [
      ...runs.check_runs.map(run => run.status !== 'completed' ? 'pending' : Object.hasOwn(FAILED_CONCLUSIONS, run.conclusion ?? '') ? 'failing' : 'passing'),
      ...statuses.statuses.map(status => status.state === 'pending' ? 'pending' : status.state === 'success' ? 'passing' : 'failing'),
    ];
    return {
      state: pull.merged ? 'merged' : pull.state === 'closed' ? 'closed' : pull.draft ? 'draft' : 'open',
      checks: outcomes.includes('failing') ? 'failing' : outcomes.includes('pending') ? 'pending' : outcomes.length ? 'passing' : 'none',
      readAt: new Date().toISOString(), title: pull.title, url: pull.html_url,
      facts: review === null || pull.base === undefined ? null : {
        checks: checksCounted(runs.check_runs, statuses.statuses), conflicts: pull.mergeable == null ? null : !pull.mergeable, review,
        base: pull.base.ref, files: pull.changed_files ?? 0, added: pull.additions ?? 0, removed: pull.deletions ?? 0,
      },
    };
  }

  /**
   * What a pull request's batch waits on before it is delivered (docs/AUTOMATIONS-DESIGN.md §7): the head commit, the
   * check suites GitHub lists for it, and the review bots still working on it. A bot is a `[bot]` login or a `Bot`
   * account, or the app that owns a check run; it is working while its check run or its latest commit status on the
   * head commit is not completed (`queued`, `in_progress`, `pending`), and it reviews the pull request when it reviewed
   * it before, is requested to, or wrote one of `authors`. Read through the installation covering its repository,
   * `projectId`'s when it is one of a project's.
   */
  async pullRequestSettling(repository: string, number: number, authors: readonly string[], projectId: string | null): Promise<PullRequestSettling> {
    const own = await this.ownNumber(repository, projectId);
    const at = addressOf(repository, own);
    const token = (await this.installationToken(repository, own, { pull_requests: 'read', checks: 'read', statuses: 'read', metadata: 'read' }, `Reading the checks of ${repository} pull request #${number}`)).token;
    const account = z.object({ login: z.string(), type: z.string().optional() });
    const pull = await githubRequest(`${at}/pulls/${number}`, { token, schema: z.object({ head: z.object({ sha: z.string() }), requested_reviewers: z.array(account).optional() }) });
    const sha = pull.head.sha;
    const [suites, runs, statuses] = await Promise.all([
      githubRequest(`${at}/commits/${sha}/check-suites?per_page=100`, { token, schema: z.object({ check_suites: z.array(z.object({ status: z.string(), conclusion: z.string().nullable(), latest_check_runs_count: z.number().int(), app: z.object({ name: z.string() }).nullable() })) }) }),
      githubRequest(`${at}/commits/${sha}/check-runs?per_page=100`, { token, schema: z.object({ check_runs: z.array(z.object({ status: z.string(), app: z.object({ slug: z.string() }).nullable() })) }) }),
      githubRequest(`${at}/commits/${sha}/statuses?per_page=100`, { token, schema: z.array(z.object({ state: z.string(), context: z.string(), creator: account.nullable() })) }),
    ]);
    const isBot = (user: z.infer<typeof account>) => isBotLogin(user.login) || user.type === 'Bot';
    // GitHub lists a commit's statuses newest first; each context's newest counts.
    const latest = new Map<string, (typeof statuses)[number]>();
    for (const status of statuses) if (!latest.has(status.context)) latest.set(status.context, status);
    const working = new Set([
      ...runs.check_runs.flatMap(run => run.status !== 'completed' && run.app ? [reviewBotName(run.app.slug)] : []),
      ...[...latest.values()].flatMap(status => status.state === 'pending' && status.creator && isBot(status.creator) ? [reviewBotName(status.creator.login)] : []),
    ]);
    const reviewBots: string[] = [];
    if (working.size > 0) {
      const reviews = await githubRequest(`${at}/pulls/${number}/reviews?per_page=100`, { token, schema: z.array(z.object({ user: account.nullable() })) });
      const reviewers = new Set([
        ...authors.filter(isBotLogin),
        ...(pull.requested_reviewers ?? []).filter(isBot).map(user => user.login),
        ...reviews.flatMap(review => review.user && isBot(review.user) ? [review.user.login] : []),
      ].map(reviewBotName));
      reviewBots.push(...[...working].filter(bot => reviewers.has(bot)));
    }
    return {
      headSha: sha,
      suites: suites.check_suites.map(suite => ({ app: suite.app?.name ?? 'An app', status: suite.status, conclusion: suite.conclusion, runs: suite.latest_check_runs_count })),
      reviewBots,
    };
  }

  /**
   * What a watched repository published lately, newest first (docs/AUTOMATIONS-DESIGN.md §4a): its releases, its tags,
   * or its deployments with each one's latest status. Read with a token of the installation covering it, else of any of
   * the account's installations (which reads any public repository), else anonymously. `projectId`: the project whose own
   * repository it is, null for any other.
   */
  async watchedItems(repository: string, on: AutomationWatchOn, projectId: string | null): Promise<WatchedItem[]> {
    const number = await this.ownNumber(repository, projectId);
    const at = addressOf(repository, number);
    const token = await this.readToken(repository, number);
    const user = z.object({ login: z.string() }).nullish();
    switch (on) {
      case 'release': {
        const releases = await githubRequest(`${at}/releases?per_page=30`, { token, schema: z.array(z.object({ tag_name: z.string(), name: z.string().nullish(), html_url: z.string(), body: z.string().nullish(), published_at: z.string().nullish(), prerelease: z.boolean(), draft: z.boolean(), author: user })) });
        return releases.filter(release => !release.draft).map(release => ({
          on: 'release', tag: release.tag_name, name: release.name ?? release.tag_name, url: release.html_url, notes: release.body ?? '',
          publishedAt: release.published_at ?? '', prerelease: release.prerelease, author: release.author?.login ?? null,
        }));
      }
      case 'tag': {
        const tags = await githubRequest(`${at}/tags?per_page=100`, { token, schema: z.array(z.object({ name: z.string(), commit: z.object({ sha: z.string() }) })) });
        return tags.map(tag => ({ on: 'tag', name: tag.name, commit: tag.commit.sha, url: `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag.name)}` }));
      }
      case 'deployment': {
        const deployments = await githubRequest(`${at}/deployments?per_page=20`, { token, schema: z.array(z.object({ id: z.number().int(), environment: z.string(), sha: z.string(), ref: z.string(), url: z.string(), creator: user })) });
        const items: WatchedItem[] = [];
        for (const deployment of deployments) {
          const [latest] = await githubRequest(`${at}/deployments/${deployment.id}/statuses?per_page=1`, { token, schema: z.array(z.object({ state: z.string(), environment_url: z.string().nullish(), target_url: z.string().nullish() })) });
          if (latest) items.push({ on: 'deployment', id: deployment.id, environment: deployment.environment, state: latest.state, sha: deployment.sha, ref: deployment.ref, url: latest.environment_url ?? latest.target_url ?? deployment.url, creator: deployment.creator?.login ?? null });
        }
        return items;
      }
    }
  }

  /** The repository `projectId`'s was forked from, or null for one that is not a fork. */
  async upstreamOf(repository: string, projectId: string): Promise<string | null> {
    const number = await this.ownNumber(repository, projectId);
    const found = await githubRequest(addressOf(repository, number), { token: await this.readToken(repository, number), schema: z.object({ fork: z.boolean(), parent: z.object({ full_name: z.string() }).optional() }) });
    return found.fork && found.parent ? found.parent.full_name : null;
  }

  /** A token that reads `repository`, numbered `number` where that is known: the covering installation's, else any
   * installation's (any public repository), else none (anonymous, under GitHub's limit per address). */
  private async readToken(repository: string, number: number | null): Promise<string | undefined> {
    if (this.coverage(repository, number) !== null) return (await this.installationToken(repository, number, { metadata: 'read', contents: 'read' }, `Reading ${repository}`)).token;
    return this.anyToken();
  }

  /** Any installation's token, for what GitHub answers anyone; undefined without one. */
  private async anyToken(): Promise<string | undefined> {
    const installationId = this.ctx.storage.sql.exec<{ id: number }>('SELECT id FROM installations ORDER BY installed_at, id LIMIT 1').toArray()[0]?.id;
    return installationId === undefined || !this.app() ? undefined : this.wideToken(installationId, { metadata: 'read' });
  }

  /** An installation's token over everything it covers, narrowed to `permissions`, reused until shortly before it expires;
   * held in memory only. */
  private async wideToken(installationId: number, permissions: Readonly<Record<string, 'read'>>): Promise<string> {
    const key = `${installationId}:*:${JSON.stringify(permissions)}`;
    const held = this.issued.get(key);
    if (held && Date.parse(held.expiresAt) - Date.now() > TOKEN_REUSE_MARGIN_MS) return held.token;
    const jwt = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubAppJwt();
    const issued = await githubRequest(`/app/installations/${installationId}/access_tokens`, { method: 'POST', token: jwt, body: { permissions }, schema: z.object({ token: z.string().min(1), expires_at: z.string().datetime() }) });
    this.issued.set(key, { token: issued.token, expiresAt: issued.expires_at });
    return issued.token;
  }

  /** The recorded deliveries of `projectId`'s repository as automations read them, newest first: Test with a past event
   * replays them. */
  async recordedEvents(repository: string, limit: number, projectId: string): Promise<AutomationEvent[]> {
    const number = await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).repositoryNumber(projectId, repository);
    return this.ctx.storage.sql.exec<DeliveryRow>(`SELECT * FROM deliveries WHERE event_json IS NOT NULL AND ${OWN_DELIVERY} ORDER BY received_at DESC, rowid DESC LIMIT ?`, repository, number, limit).toArray()
      .map(row => eventFor(repository, AutomationEventSchema.parse(JSON.parse(row.event_json ?? 'null'))));
  }

  /** Who wrote the latest `limit` recorded deliveries of `events` in `projectId`'s repository, newest first; one without an
   * author (a check suite) is left out. */
  async recordedAuthors(repository: string, events: readonly string[], limit: number, projectId: string): Promise<Array<{ login: string; receivedAt: number }>> {
    if (events.length === 0) return [];
    const number = await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).repositoryNumber(projectId, repository);
    return this.ctx.storage.sql.exec<{ login: string | null; received_at: number }>(
      `SELECT json_extract(event_json, '$.author') AS login, received_at FROM deliveries WHERE event_json IS NOT NULL AND ${OWN_DELIVERY} AND event IN (${events.map(() => '?').join(', ')}) ORDER BY received_at DESC, rowid DESC LIMIT ?`,
      repository, number, ...events, limit,
    ).toArray().flatMap(row => row.login === null ? [] : [{ login: row.login, receivedAt: row.received_at }]);
  }

  /** One recorded delivery as automations read it, if it belongs to `projectId`'s `repository`. */
  async recordedEvent(repository: string, deliveryId: string, projectId: string): Promise<AutomationEvent | null> {
    const number = await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).repositoryNumber(projectId, repository);
    const row = this.ctx.storage.sql.exec<DeliveryRow>(`SELECT * FROM deliveries WHERE ${OWN_DELIVERY} AND id = ? AND event_json IS NOT NULL`, repository, number, deliveryId).toArray()[0];
    return row ? eventFor(repository, AutomationEventSchema.parse(JSON.parse(row.event_json ?? 'null'))) : null;
  }

  /** The App's OAuth client id: a visitor of a share signs in with GitHub through the App's user authorization. Null for
   * a team with no App, whose visitors have no way to. */
  readerClientId(): string | null {
    return this.app()?.client_id ?? null;
  }

  /** Stores a key generated on GitHub once the vault confirmed GitHub accepts it for this App. */
  async rotateKey(privateKey: string): Promise<GitHubState> {
    if (!this.app()) throw new Error('This team has no GitHub App');
    await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).rotateGitHubAppKey(privateKey);
    this.ctx.storage.sql.exec('UPDATE app SET key_updated_at = ?', Date.now());
    this.changed();
    return this.state();
  }

  /** An installation token narrowed to one covered repository, `number` once that is known, and `permissions`. A token
   * lasts an hour: machines authenticate git to GitHub on every fetch and push, and minted one each time (about 5,400 a
   * day). Reused until shortly before it expires; held in memory only. `feature` names what needs it in the error an
   * uncovered repository gets. */
  private async installationToken(repository: string, number: number | null, permissions: Readonly<Record<string, 'read' | 'write'>>, feature: string): Promise<GitHubRepositoryToken> {
    const installationId = this.coverage(repository, number);
    if (installationId === null) throw new Error(`${feature} needs the GitSpace App on ${repository.slice(0, repository.indexOf('/'))}: install it from the project's page.`);
    const key = `${installationId}:${number ?? repository.toLowerCase()}:${JSON.stringify(permissions)}`;
    const held = this.issued.get(key);
    if (held && Date.parse(held.expiresAt) - Date.now() > TOKEN_REUSE_MARGIN_MS) return held;
    const jwt = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubAppJwt();
    const issued = await githubRequest(`/app/installations/${installationId}/access_tokens`, {
      method: 'POST', token: jwt, body: { ...number === null ? { repositories: [repository.slice(repository.indexOf('/') + 1)] } : { repository_ids: [number] }, permissions },
      schema: z.object({ token: z.string().min(1), expires_at: z.string().datetime() }),
    });
    const token = { token: issued.token, expiresAt: issued.expires_at };
    this.issued.set(key, token);
    return token;
  }

  private async deliver(event: string, deliveryId: string, payload: DeliveryPayload, raw: unknown): Promise<string> {
    const action = payload.action ?? null;
    const installationId = payload.installation?.id ?? null;
    if (installationId === null) return 'recorded';
    const claimed = this.installation(installationId) !== undefined;
    const unclaimed = this.ctx.storage.sql.exec('SELECT 1 FROM unclaimed_installations WHERE installation_id = ?', installationId).toArray().length > 0;
    if (event === 'installation' && action === 'created') {
      if (claimed) return 'recorded';
      const created = InstallationCreatedSchema.safeParse(raw);
      return created.success ? this.installationCreated(created.data) : 'dropped: unreadable installation';
    }
    if (!claimed && !unclaimed) return 'dropped: unknown installation';
    if (event === 'installation' && action === 'deleted') {
      const by = payload.sender?.login ?? 'someone';
      await this.removeInstallation(installationId, claimed ? by : null);
      return claimed ? `installation removed on GitHub by ${by}` : 'installation removed';
    }
    if (!claimed) return 'recorded: installation not kept';
    if (event === 'repository' || event === 'installation_target' || (event === 'organization' && action === 'renamed')) {
      // A repository or the organization itself may have another name, or another owner. The first of several events sets
      // when it is read.
      this.ctx.storage.sql.exec('INSERT INTO installation_reads(installation_id, due_at) VALUES (?, ?) ON CONFLICT(installation_id) DO UPDATE SET due_at = MIN(due_at, excluded.due_at)', installationId, Date.now() + INSTALLATION_SETTLE_MS);
      await this.armAlarm();
      return `${event}: the installation is read again`;
    }
    if (ACCESS_EVENTS.includes(event)) {
      // What the event says is not taken for granted: it only says when to look.
      await this.joining.changed(installationId);
      return 'who can use what is read again';
    }
    const routed = await this.routeToAutomations(event, deliveryId, raw, payload.repository?.id ?? null);
    if (event === 'push') return routed === null ? this.recordPush(payload) : `${await this.recordPush(payload)}; ${routed}`;
    if (routed !== null) return routed;
    if (event === 'installation_repositories') {
      await this.syncInstallation(installationId, false);
      return 'repositories refreshed';
    }
    if (event === 'installation' && (action === 'new_permissions_accepted' || action === 'unsuspend')) {
      await this.syncInstallation(installationId, false);
      return 'installation refreshed';
    }
    return event === 'installation' && action === 'suspend' ? 'installation suspended on GitHub' : 'recorded';
  }

  /**
   * Decides an installation GitSpace's setup callback has not claimed. Kept when the App's owner made it, or when a
   * request names its account. Otherwise, while a request whose organization is unknown is pending, it waits for the
   * account to confirm it; with none pending it is uninstalled after a grace a setup callback carrying GitSpace's state
   * can still claim it in. Until kept, GitSpace uses none of it.
   */
  private async installationCreated(created: InstallationCreated): Promise<string> {
    const { installation, sender } = created;
    const account = installation.account.login;
    const app = this.app();
    if (app?.owner_kind === 'user' && sender.login.toLowerCase() === app.owner_login.toLowerCase()) {
      await this.syncInstallation(installation.id, true);
      return `kept: installed on ${account} by the App's owner`;
    }
    if (this.ctx.storage.sql.exec('SELECT 1 FROM install_requests WHERE lower(organization) = lower(?)', account).toArray().length > 0) {
      await this.syncInstallation(installation.id, true);
      return `kept: answers the request for ${account}`;
    }
    const confirm = this.ctx.storage.sql.exec('SELECT 1 FROM install_requests WHERE organization IS NULL').toArray().length > 0;
    const now = Date.now();
    this.ctx.storage.sql.exec(`
      INSERT OR REPLACE INTO unclaimed_installations(installation_id, deadline, confirm, account_login, account_kind, installed_by, installed_at, repository_selection, repositories_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, installation.id, now + (confirm ? CONFIRM_MS : UNCLAIMED_GRACE_MS), confirm ? 1 : 0, account, installation.account.type === 'Organization' ? 'organization' : 'user',
    sender.login, now, installation.repository_selection, JSON.stringify((created.repositories ?? []).map((repository) => repository.full_name)));
    await this.armAlarm();
    return confirm
      ? `waiting for confirmation: installed on ${account} by ${sender.login} while a request of unknown organization is pending`
      : `not expected: installed on ${account} by ${sender.login}; removed in 10 minutes unless GitSpace's setup callback claims it`;
  }

  /** An event automations start on is kept trimmed (Test with a past event replays it) and sent to the automations of
   * every project one of whose repositories it is (`isOwn`; several may share one), by the name the project has for it, which
   * keys its links. A release, tag or deployment goes to every project, whose watches may name any repository, but for one
   * that has this name for another repository. Null for other events. */
  private async routeToAutomations(event: string, deliveryId: string, raw: unknown, number: number | null): Promise<string | null> {
    const app = this.app();
    const normalized = automationEvent({ event, deliveryId, payload: raw, slug: app?.slug ?? null, receivedAt: Date.now() });
    if (!normalized) return null;
    this.ctx.storage.sql.exec('UPDATE deliveries SET event_json = ? WHERE id = ?', JSON.stringify(normalized), deliveryId);
    const repository = normalized.repository.toLowerCase();
    const all = await this.repositoryProjects();
    const own = all.filter((project) => isOwn(project, repository, number));
    const projects = normalized.watchKey === null ? own
      : (await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).list()).filter((project) => project.lifecycle !== 'deleting' && !all.some((entry) => entry.id === project.id && entry.repository === repository && !isOwn(entry, repository, number)))
        .map((project) => ({ id: project.id, repository: own.find((entry) => entry.id === project.id)?.repository ?? repository }));
    const merged = normalized.subjects[0];
    if (normalized.event === 'pull_request' && normalized.action === 'closed' && normalized.merged === true && merged?.kind === 'pullRequest' && merged.number !== null) {
      for (const project of projects) {
        this.ctx.waitUntil(slackPostBestEffort(this.env, { kind: 'merged', projectId: project.id, repository: normalized.repository, number: merged.number }));
        this.ctx.waitUntil(slackNotifyThreadMilestoneBestEffort(this.env, { kind: 'merged', projectId: project.id, repository: normalized.repository, number: merged.number }));
      }
    }
    const bot = app ? `@${app.slug}` : null;
    const results = await Promise.allSettled(projects.map((project) =>
      accountObject(this.env.PROJECT_AUTOMATIONS, `${this.env.ACCOUNT_ID}:${project.id}`).receive({ projectId: project.id, event: eventFor(project.repository, normalized), bot })));
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
    const runs = results.reduce((sum, result) => sum + (result.status === 'fulfilled' ? result.value : 0), 0);
    const sent = `automations: ${runs} ${runs === 1 ? 'run' : 'runs'} in ${projects.length} ${projects.length === 1 ? 'project' : 'projects'}`;
    return failures.length === 0 ? sent : `${sent}; ${failures.length} failed: ${failures[0]}`;
  }

  /** A push to a branch moves that branch's origin head in every project whose first repository it is (several may
   * share one): remote state is kept for the first repository only. A force-push to a project's base branch also
   * queues Update base to read it (`queueBaseRewriteCheck`), which records the rewrite, or resets the project's copy
   * when the project follows rewrites. A push to any other ref is only recorded. */
  private async recordPush(payload: DeliveryPayload): Promise<string> {
    const branch = payload.ref?.startsWith('refs/heads/') ? payload.ref.slice('refs/heads/'.length) : '';
    const repository = payload.repository?.full_name.toLowerCase();
    if (!branch || !repository) return 'recorded';
    const pushed = PushedHeadSchema.safeParse(payload.after);
    if (!payload.deleted && !pushed.success) return 'dropped: push without a head commit';
    const head = payload.deleted || !pushed.success ? null : pushed.data;
    const projects = (await this.repositoryProjects()).filter((project) => project.first && isOwn(project, repository, payload.repository?.id ?? null));
    const results = await Promise.allSettled(projects.map((project) =>
      accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${project.id}`).recordRemoteHeads([{ branch, head }], 'cloud')));
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
    const moved = `${branch} → ${head === null ? 'deleted' : head.slice(0, 7)} for ${projects.length} ${projects.length === 1 ? 'project' : 'projects'}`;
    const queued = payload.forced && head !== null ? await Promise.allSettled(projects.map((project) => queueBaseRewriteCheck(this.env, project.id, branch, 'push'))) : [];
    const autoQueued = !payload.forced && head !== null ? await Promise.allSettled(projects.map((project) => queueAutoBaseUpdate(this.env, project.id, branch, 'push'))) : [];
    const checks = queued.filter((result) => result.status === 'fulfilled' && result.value !== null).length;
    const autoUpdates = autoQueued.filter((result) => result.status === 'fulfilled' && result.value !== null).length;
    const parts = [moved];
    if (checks > 0) parts.push(`rewrite checked in ${checks} ${checks === 1 ? 'project' : 'projects'}`);
    if (autoUpdates > 0) parts.push(`base update queued in ${autoUpdates} ${autoUpdates === 1 ? 'project' : 'projects'}`);
    const recorded = parts.join('; ');
    return failures.length === 0 ? recorded : `${recorded}; ${failures.length} failed: ${failures[0]}`;
  }

  /** The installations whose read is due, for the object's alarm. An event that comes while one is read has it read again. */
  private async readInstallations(): Promise<void> {
    for (const { installation_id: id, failures } of this.ctx.storage.sql.exec<{ installation_id: number; failures: number }>('SELECT installation_id, failures FROM installation_reads WHERE due_at <= ?', Date.now()).toArray()) {
      this.ctx.storage.sql.exec('DELETE FROM installation_reads WHERE installation_id = ?', id);
      if (!this.installation(id)) continue;
      try { await this.syncInstallation(id, false); }
      catch (error) {
        console.error(JSON.stringify({ event: 'github_installation_unread', installationId: id, failures: failures + 1, message: error instanceof Error ? error.message : String(error) }));
        if (failures + 1 >= INSTALLATION_READ_FAILURES) continue;
        this.ctx.storage.sql.exec('INSERT INTO installation_reads(installation_id, due_at, failures) VALUES (?, ?, ?) ON CONFLICT(installation_id) DO UPDATE SET failures = excluded.failures', id, Date.now() + INSTALLATION_RETRY_MS * 2 ** failures, failures + 1);
      }
    }
  }

  /** Reads the installation and its repositories from GitHub and stores them. `claim` records a new installation;
   * otherwise only one still recorded is refreshed. */
  private async syncInstallation(installationId: number, claim: boolean): Promise<void> {
    const jwt = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubAppJwt();
    const installation = await githubRequest(`/app/installations/${installationId}`, { token: jwt, schema: InstallationSchema });
    const access = await githubRequest(`/app/installations/${installationId}/access_tokens`, { method: 'POST', token: jwt, schema: z.object({ token: z.string().min(1) }) });
    const repositories = await installationRepositories(access.token);
    const projects = await this.repositoryProjects();
    const before = this.links(projects);
    const installedAt = Date.parse(installation.created_at);
    const stored = this.ctx.storage.transactionSync(() => {
      if (!claim && !this.installation(installationId)) return false;
      this.ctx.storage.sql.exec(`
        INSERT INTO installations(id, account_login, account_kind, repository_selection, permissions_json, installed_at, account_number) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET account_login=excluded.account_login, account_kind=excluded.account_kind,
          repository_selection=excluded.repository_selection, permissions_json=excluded.permissions_json, account_number=excluded.account_number
      `, installationId, installation.account.login, installation.account.type === 'Organization' ? 'organization' : 'user',
      installation.repository_selection, JSON.stringify(installation.permissions), Number.isFinite(installedAt) ? installedAt : Date.now(), installation.account.id);
      this.ctx.storage.sql.exec('DELETE FROM installation_repositories WHERE installation_id = ?', installationId);
      for (const repository of repositories) {
        this.ctx.storage.sql.exec('INSERT OR IGNORE INTO installation_repositories(installation_id, full_name, repository_number) VALUES (?, ?, ?)', installationId, repository.full_name, repository.id);
      }
      if (claim) {
        this.ctx.storage.sql.exec('DELETE FROM unclaimed_installations WHERE installation_id = ?', installationId);
        this.ctx.storage.sql.exec('DELETE FROM install_requests WHERE lower(organization) = lower(?)', installation.account.login);
        this.ctx.storage.sql.exec('DELETE FROM uninstalled_installations WHERE lower(account_login) = lower(?)', installation.account.login);
      }
      return true;
    });
    if (!stored) return;
    this.moved.clear();
    await this.numbers.settle(projects.map((project) => ({ projectId: project.id, repository: project.repository, number: project.number })));
    this.announce(before, this.links(await this.repositoryProjects()));
    this.changed();
    if (installation.account.type === 'Organization') {
      await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubOrganizationRenamed(installation.account.id, installation.account.login);
      await this.joining.installed(installation.account.id);
    }
  }

  /** Stops using an installation. `uninstalledBy` names who removed a kept one on GitHub: it stays listed, with the
   * projects it covered, until dismissed or installed again. */
  private async removeInstallation(installationId: number, uninstalledBy: string | null): Promise<void> {
    const projects = await this.repositoryProjects();
    const before = this.links(projects);
    const kept = this.installation(installationId);
    const covered = new Map(this.ctx.storage.sql.exec<{ full_name: string }>('SELECT full_name FROM installation_repositories WHERE installation_id = ?', installationId).toArray()
      .map((row) => [row.full_name.toLowerCase(), row.full_name]));
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM installation_repositories WHERE installation_id = ?', installationId);
      this.ctx.storage.sql.exec('DELETE FROM installations WHERE id = ?', installationId);
      this.ctx.storage.sql.exec('DELETE FROM unclaimed_installations WHERE installation_id = ?', installationId);
      if (kept && uninstalledBy !== null) {
        const affected = projects.flatMap((project) => {
          const repository = covered.get(project.repository);
          return repository ? [{ id: project.id, name: project.name, repository }] : [];
        });
        this.ctx.storage.sql.exec('INSERT OR REPLACE INTO uninstalled_installations(id, account_login, account_kind, uninstalled_by, uninstalled_at, projects_json) VALUES (?, ?, ?, ?, ?, ?)',
          installationId, kept.account_login, kept.account_kind, uninstalledBy, Date.now(), JSON.stringify(affected));
      }
    });
    this.announce(before, this.links(projects));
  }

  /** Uninstalls the App from an installation's account; already gone counts as done. */
  private async deleteOnGitHub(installationId: number): Promise<void> {
    const token = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubAppJwt();
    await githubRequest(`/app/installations/${installationId}`, { method: 'DELETE', token, schema: z.null() }).catch((error: unknown) => {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
    });
  }

  /** Records a request GitSpace started: one per organization, repeats counted; one for every unknown organization. */
  private recordRequest(target: InstallTarget | null): void {
    const now = Date.now();
    const existing = target === null
      ? this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM install_requests WHERE organization IS NULL').toArray()[0]
      : this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM install_requests WHERE lower(organization) = lower(?)', target.organization).toArray()[0];
    if (existing) {
      this.ctx.storage.sql.exec('UPDATE install_requests SET last_requested_at = ?, times = times + 1, project_id = coalesce(?, project_id), repository = coalesce(?, repository) WHERE id = ?',
        now, target?.projectId ?? null, target?.repository ?? null, existing.id);
      return;
    }
    this.ctx.storage.sql.exec('INSERT INTO install_requests(id, organization, project_id, repository, first_requested_at, last_requested_at, times) VALUES (?, ?, ?, ?, ?, ?, 1)',
      base64url(crypto.getRandomValues(new Uint8Array(12))), target?.organization ?? null, target?.projectId ?? null, target?.repository ?? null, now, now);
  }

  private installationViews(projects: RepositoryProject[]): GitHubInstallationView[] {
    const repositories = new Map<number, string[]>();
    for (const row of this.ctx.storage.sql.exec<{ installation_id: number; full_name: string }>('SELECT installation_id, full_name FROM installation_repositories ORDER BY full_name').toArray()) {
      repositories.set(row.installation_id, [...repositories.get(row.installation_id) ?? [], row.full_name]);
    }
    return this.ctx.storage.sql.exec<InstallationRow>('SELECT * FROM installations ORDER BY installed_at, id').toArray().map((row) => {
      const names = repositories.get(row.id) ?? [];
      return {
        id: row.id, account: { login: row.account_login, kind: row.account_kind === 'organization' ? 'organization' : 'user' },
        repositorySelection: row.repository_selection === 'all' ? 'all' : 'selected', repositories: names,
        permissions: z.record(z.string(), z.string()).parse(JSON.parse(row.permissions_json)), installedAt: new Date(row.installed_at).toISOString(),
        projects: projects.flatMap((project) => {
          const covering = this.covering(project.repository, project.number);
          return covering?.installation_id === row.id && isOwn(project, covering.full_name.toLowerCase(), covering.repository_number) ? [{ id: project.id, name: project.name, repository: covering.full_name }] : [];
        }),
      };
    });
  }

  private requestViews(projects: RepositoryProject[]): GitHubInstallRequestView[] {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    return this.ctx.storage.sql.exec<RequestRow>('SELECT * FROM install_requests ORDER BY first_requested_at').toArray().map((row) => {
      const name = row.project_id === null ? undefined : names.get(row.project_id);
      return {
        id: row.id, organization: row.organization, repository: row.repository,
        project: row.project_id !== null && name !== undefined ? { id: row.project_id, name } : null,
        firstRequestedAt: new Date(row.first_requested_at).toISOString(), lastRequestedAt: new Date(row.last_requested_at).toISOString(), times: row.times,
      };
    });
  }

  /** One row per GitHub repository of each active project (`projectRepositories`), its first repository first. */
  private async repositoryProjects(): Promise<RepositoryProject[]> {
    const index = accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID);
    const [projects, kept] = await Promise.all([index.list('active'), index.repositoryNumbers()]);
    const numbers = new Map(kept.map((entry) => [`${entry.projectId}:${entry.repository}`, entry.number]));
    return projects.flatMap((project) => projectRepositories(project).flatMap((entry, index) => {
      const repository = (entry.url === null ? null : githubRepositoryOf(entry.url))?.toLowerCase();
      return repository ? [{ id: project.id, name: project.name, repository, number: numbers.get(`${project.id}:${repository}`) ?? null, first: index === 0 }] : [];
    }));
  }

  /** Each linked project, by id, with the installation that covers its repository. */
  private links(projects: RepositoryProject[]): Map<string, ProjectLink> {
    const links = new Map<string, ProjectLink>();
    for (const project of projects) {
      const covering = project.first ? this.covering(project.repository, project.number) : undefined;
      const account = covering && this.installation(covering.installation_id)?.account_login;
      if (covering && account && isOwn(project, covering.full_name.toLowerCase(), covering.repository_number)) links.set(project.id, { account, repository: covering.full_name });
    }
    return links;
  }

  /** A line in each project's conversation whose link changed; a failed notice is logged, never fails the change. */
  private announce(before: Map<string, ProjectLink>, after: Map<string, ProjectLink>): void {
    const appName = this.app()?.name ?? 'The GitHub App';
    const notices: Array<[string, string]> = [];
    for (const [projectId, link] of after) {
      if (!before.has(projectId)) notices.push([projectId, `Linked to GitHub: ${appName} on ${link.account} covers ${link.repository}.`]);
    }
    for (const [projectId, link] of before) {
      if (!after.has(projectId)) notices.push([projectId, `Unlinked from GitHub: ${link.account} no longer covers ${link.repository}.`]);
    }
    for (const [projectId, text] of notices) {
      this.ctx.waitUntil(accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).runtimeProjectNotice({ projectId, workspaceId: projectId }, text)
        .catch((error: unknown) => console.error('GitHub link notice was not sent', { projectId, error })));
    }
    // Every covered project gets the default automations that send events to linked workspaces, once.
    this.ctx.waitUntil(this.provideAutomationDefaults());
    // Machines re-apply each checkout's origin route (installation tokens or the SSH key) as they do Git settings.
    if (notices.length > 0) this.ctx.waitUntil(notifyMachines(this.env, 'all', ['settings']));
  }

  // ── Joining with GitHub: what the joining page, Settings and the person's own requests ask ──

  async joinOpen(cookie: string | null): Promise<{ open: boolean; going: boolean }> { return { open: await this.joining.open(), going: await this.joining.going(cookie) }; }
  startJoin(client: string): Promise<JoinStarted> { return this.joining.start(client); }
  receiveJoin(state: string, code: string, cookie: string | null): Promise<boolean> { return this.joining.receive(state, code, cookie); }
  joinBecame(cookie: string | null): Promise<JoinAnswer> { return this.joining.became(cookie); }
  askJoin(cookie: string | null, ask: JoinAsk): Promise<JoinAnswer> { return this.joining.ask(cookie, ask); }
  resumeJoin(principalId: string): Promise<void> { return this.joining.resume(principalId); }
  joinerSigningIn(principalId: string): Promise<boolean> { return this.joining.signingIn(principalId); }
  /** A project's repositories were set here, `repositories` of them anew: each gets its number (`number`, where one was
   * decided by it), what waited for the project is over, and who joined with GitHub is looked at again. `by`: the Owner or
   * Admin who set them, and so lets people join by them; null for anybody else. */
  async projectRepositoriesSet(projectId: string, repositories: readonly string[], number: number | null, by: string | null): Promise<void> {
    this.changes.end(projectId);
    await this.numbers.set(projectId, repositories, number);
    if (by === null) await this.joining.projectsChanged();
    else await this.acceptRepositories(projectId, by);
  }
  /** `by`, an Owner or Admin, lets people join the project by the repositories it has now. */
  async acceptRepositories(projectId: string, by: string): Promise<void> {
    await this.changes.accept([projectId], by);
    await this.joining.projectsChanged();
  }
  askRepositoryChange(project: CloudProjectSummary, repositoryUrl: string, by: string): Promise<WaitsForDeciders | null> { return this.changes.ask(project, repositoryUrl, by); }
  previewRepositoryChange(project: CloudProjectSummary, repositoryUrl: string): Promise<RepositoryChangePreview> { return this.changes.preview(project, repositoryUrl); }
  waitingRepositoryChanges(): Promise<WaitingRepositoryChange[]> { return this.changes.waiting(); }
  whatKeepsFromRestoring(project: CloudProjectSummary): Promise<WaitsForDeciders | null> { return this.changes.restoring(project); }
  repositoryChangeOf(projectId: string): Promise<{ change: WaitingRepositoryChange | null; deciders: string[] }> { return this.changes.of(projectId); }
  async decideRepositoryChange(project: CloudProjectSummary, input: { changeId: string; accept: boolean; number: number | null }, by: string): Promise<{ repositoryUrl: string; number: number | null } | null> {
    const change = await this.changes.decide(project, input, by);
    if (input.accept && change === null) await this.joining.projectsChanged();
    return change;
  }
  endRepositoryChange(projectId: string, changeId: string): void { this.changes.end(projectId, changeId); }
  /** The project repositories whose names another repository has on GitHub now. */
  changedRepositories(): Promise<ChangedRepository[]> { return this.numbers.changed(); }
  /** `by`, an Owner or Admin, says the repository numbered `number`, which they were shown, is the project's. */
  async confirmRepository(input: { projectId: string; repository: string; number: number }, by: string): Promise<void> {
    await this.numbers.confirmShown(input.projectId, input.repository, input.number);
    this.issued.clear();
    await this.acceptRepositories(input.projectId, by);
  }
  /** Refuses a share by `projectId`'s `repositories` when GitHub answers one of their names with another repository now.
   * Answers the first whose number GitSpace can't read, by which nobody could be let in; null when there is none. */
  async checkRepositories(projectId: string, repositories: readonly string[]): Promise<string | null> {
    let unread: string | null = null;
    for (const repository of repositories) if (await this.numbers.checkNow(projectId, repository) === null) unread ??= repository;
    return unread;
  }
  /** Whether the repository numbered `number`, which a visitor of a share can read as `repository`, is the one that was
   * shared: the one the project means, or the project of the workspace, by that name. */
  async sharedRepository(of: { projectId: string } | { workspaceId: string }, repository: string, number: number): Promise<RepositoryIdentity> {
    const projectId = 'projectId' in of ? of.projectId : await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).locateWorkspace(of.workspaceId, { principalId: this.env.ACCOUNT_ID, accountRole: 'owner' });
    return projectId === null ? 'unknown' : this.numbers.whose(projectId, repository, number);
  }
  joinState(): Promise<JoinState> { return this.joining.state(); }
  unseenOrganizations(): Promise<{ organizationId: number; login: string; people: string[] }[]> { return this.joining.unseen(); }
  previewJoin(input: { organizationId: number; writers: boolean }): Promise<JoinPreview> { return this.joining.preview(input); }
  setJoin(input: { organizationId: number; on: boolean; writers: boolean; signed: string | null; shown: readonly string[] }, actor: TeamActor): Promise<JoinState> { return this.joining.set(input, actor); }
  letIn(input: { requestId: string; signed: string }, actor: TeamActor): Promise<'in' | 'refused'> { return this.joining.letIn(input, actor); }
  letBack(input: { principalId: string; login: string }, actor: TeamActor): Promise<JoinState> { return this.joining.letBack(input, actor); }
  settleKeptOut(input: { principalId: string; login: string; correct: string | null }, actor: TeamActor): Promise<JoinState> { return this.joining.settle(input, actor); }
  keepJoiners(organizationId: number, by: string): Promise<JoinState> { return this.joining.keep(organizationId, by); }
  followGitHubAgain(input: { principalId: string; projectId: string; actor: string }): Promise<string | null> { return this.joining.again(input); }

  /** The number of the account called `login` now; null when nobody on GitHub is. Throws when GitHub does not answer. */
  async accountNumber(login: string): Promise<number | null> {
    const token = await this.anyToken().catch(() => undefined);
    return githubRequest(`/users/${encodeURIComponent(login)}`, { ...(token === undefined ? {} : { token }), schema: z.object({ id: z.number().int().positive() }) }).then((account) => account.id, (error: unknown) => {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    });
  }

  /** The organizations with a kept installation. One recorded before accounts had numbers is read first; where GitHub does
   * not answer it is left out. */
  private async organizations(): Promise<InstalledOrganization[]> {
    const rows = () => this.ctx.storage.sql.exec<InstallationRow & { account_number: number | null }>("SELECT * FROM installations WHERE account_kind = 'organization' ORDER BY account_login").toArray();
    for (const row of rows()) {
      if (row.account_number === null) await this.syncInstallation(row.id, false).catch((error: unknown) => console.error(JSON.stringify({ event: 'github_installation_unread', installationId: row.id, message: error instanceof Error ? error.message : String(error) })));
    }
    return rows().flatMap((row) => row.account_number === null ? [] : [{ installationId: row.id, id: row.account_number, login: row.account_login, members: seesMembers(z.record(z.string(), z.string()).parse(JSON.parse(row.permissions_json))) }]);
  }

  private async refreshOrganization(installationId: number): Promise<InstalledOrganization | null> {
    const jwt = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubAppJwt();
    const now = await githubRequest(`/app/installations/${installationId}`, { token: jwt, schema: InstallationSchema }).catch((error: unknown) => {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    });
    if (now === null) return null;
    if (this.installation(installationId)?.account_login !== now.account.login) await this.syncInstallation(installationId, false);
    return { installationId, id: now.account.id, login: now.account.login, members: seesMembers(now.permissions) };
  }

  private async asksForMembers(): Promise<boolean> {
    if (this.asks && this.asks.until > Date.now()) return this.asks.members;
    try {
      const jwt = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).githubAppJwt();
      const app = await githubRequest('/app', { token: jwt, schema: z.object({ permissions: z.record(z.string(), z.string()) }) });
      this.asks = { members: seesMembers(app.permissions), until: Date.now() + APP_READ_MS };
      return this.asks.members;
    } catch (error) {
      console.error(JSON.stringify({ event: 'github_app_unread', message: error instanceof Error ? error.message : String(error) }));
      return true;
    }
  }

  /** GitHub reads with an installation's token over everything it covers, narrowed to reading metadata, and with `members`
   * who is in its organization. */
  private async reader(installationId: number, members: boolean): Promise<GitHubRead> {
    const token = await this.wideToken(installationId, members ? { metadata: 'read', members: 'read' } : { metadata: 'read' });
    return {
      get: (path, schema) => githubRequest(path, { token, schema }),
      query: (query, variables, schema) => githubRequest('/graphql', { method: 'POST', token, body: { query, variables }, schema }),
    };
  }

  /** The repository GitHub answers `name` with now (`GitHubJoiningHost.find`). */
  private async find(name: string): Promise<{ number: number | null; place: RepositoryPlace | null; owner: string }> {
    const covering = this.coverage(name);
    const found = await githubRequest(`/repos/${name}`, { token: covering === null ? await this.anyToken() : await this.wideToken(covering, { metadata: 'read' }), schema: z.object({ id: z.number().int().positive(), full_name: GitHubRepositoryNameSchema }) }).catch((error: unknown) => {
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 403)) return null;
      throw error;
    });
    const row = found === null ? undefined : this.ctx.storage.sql.exec<{ installation_id: number; full_name: string }>('SELECT installation_id, full_name FROM installation_repositories WHERE repository_number = ? ORDER BY installation_id LIMIT 1', found.id).toArray()[0];
    const now = found?.full_name ?? name;
    return { number: found?.id ?? null, place: found && row ? { installationId: row.installation_id, repository: row.full_name, number: found.id } : null, owner: now.slice(0, now.indexOf('/')) };
  }

  /** Where GitSpace reads a project's repository (`GitHubJoiningHost.locate`). A name no installation covers may be a former
   * one: GitHub answers it with the repository it was, asked with `installationId`'s token. */
  private async locate(projectId: string, { name, number }: NumberedRepository, installationId: number): Promise<RepositoryPlace | null> {
    if (number === null) return null;
    const covering = this.coverage(name);
    if (covering !== null) {
      const listed = this.listedNumber(name);
      if (listed !== null) this.numbers.compared(projectId, name, number, listed);
      return listed === number ? { installationId: covering, repository: name, number } : null;
    }
    const key = `${installationId}:${projectId}:${number}:${name.toLowerCase()}`;
    const known = this.moved.get(key);
    if (known && known.until > Date.now()) return known.place;
    const found = await githubRequest(`/repos/${name}`, { token: await this.wideToken(installationId, { metadata: 'read' }), schema: z.object({ id: z.number().int().positive() }) }).catch((error: unknown) => {
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 403)) return null;
      throw error;
    });
    if (found !== null) this.numbers.compared(projectId, name, number, found.id);
    const now = found?.id !== number ? undefined
      : this.ctx.storage.sql.exec<{ installation_id: number; full_name: string }>('SELECT installation_id, full_name FROM installation_repositories WHERE repository_number = ? ORDER BY installation_id LIMIT 1', number).toArray()[0];
    const place = now === undefined ? null : { installationId: now.installation_id, repository: now.full_name, number };
    this.moved.set(key, { place, until: Date.now() + APP_READ_MS });
    return place;
  }

  private app(): AppRow | undefined {
    return this.ctx.storage.sql.exec<AppRow>('SELECT * FROM app WHERE singleton = 1').toArray()[0];
  }

  private installation(installationId: number): InstallationRow | undefined {
    return this.ctx.storage.sql.exec<InstallationRow>('SELECT * FROM installations WHERE id = ?', installationId).toArray()[0];
  }

  private createState(purpose: StatePurpose, target: InstallTarget | null): string {
    const now = Date.now();
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    this.ctx.storage.sql.exec('DELETE FROM states WHERE expires_at <= ?', now);
    this.ctx.storage.sql.exec('INSERT INTO states(state, purpose, expires_at, organization, project_id, repository) VALUES (?, ?, ?, ?, ?, ?)',
      state, purpose, now + STATE_TTL_MS, target?.organization ?? null, target?.projectId ?? null, target?.repository ?? null);
    return state;
  }

  /** One use: the row is deleted whether or not it is still fresh. Null when the state is unknown or expired. */
  private consumeState(state: string | null, purpose: StatePurpose): { target: InstallTarget | null } | null {
    if (!state) return null;
    const row = this.ctx.storage.sql.exec<{ expires_at: number; organization: string | null; project_id: string | null; repository: string | null }>(
      'DELETE FROM states WHERE state = ? AND purpose = ? RETURNING expires_at, organization, project_id, repository', state, purpose,
    ).toArray()[0];
    if (row === undefined || row.expires_at <= Date.now()) return null;
    return { target: row.organization !== null && row.project_id !== null && row.repository !== null ? { organization: row.organization, projectId: row.project_id, repository: row.repository } : null };
  }

  private async armAlarm(): Promise<void> {
    const unclaimed = this.ctx.storage.sql.exec<{ deadline: number | null }>('SELECT MIN(deadline) AS deadline FROM unclaimed_installations').one().deadline;
    const read = this.ctx.storage.sql.exec<{ due: number | null }>('SELECT MIN(due_at) AS due FROM installation_reads').one().due;
    const next = Math.min(unclaimed ?? Infinity, read ?? Infinity, this.joining.nextCheck() ?? Infinity, this.numbers.nextRead() ?? Infinity);
    if (next === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  private changed(): void {
    this.ctx.waitUntil(notifyBrowsers(this.env, [accountLiveKey('github'), accountLiveKey('needs-you')].map((key) => ({ ...key, version: Date.now() }))));
  }
}

/** Where GitHub answers a repository: by its number once that is known, so it is that one whatever its name means now. */
function addressOf(repository: string, number: number | null): string {
  return number === null ? `/repos/${repository}` : `/repositories/${number}`;
}

/** Whether the repository GitHub calls `name` (in lowercase), numbered `number`, is the project's: by its number where both
 * are known, else by its name. */
function isOwn(project: Pick<RepositoryProject, 'repository' | 'number'>, name: string, number: number | null): boolean {
  return project.number === null || number === null ? project.repository === name : project.number === number;
}

/** An event of a project's repository under the name the project has for it. */
function eventFor(repository: string, event: AutomationEvent): AutomationEvent {
  return event.repository.toLowerCase() === repository.toLowerCase() ? event : { ...event, repository };
}

/** Whether an installation, or the App itself, may read who is in an organization. */
function seesMembers(permissions: Readonly<Record<string, string>>): boolean {
  return permissions.members === 'read' || permissions.members === 'write';
}
