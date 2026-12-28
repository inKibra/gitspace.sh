// The team's Slack bot (TEAMS-DESIGN §7, step 13): one Slack app per account. An Admin creates it in Slack from the
// manifest `slackManifestUrl` fills in, pastes back its client id, client secret and signing secret (sealed in the
// vault), and installs it through Slack's OAuth v2; the callback stores the bot token, also sealed. Channels the bot is a
// member of are added with the projects and kinds of posts they receive. Each post is a sentence written here from
// GitSpace's own records: a phase move, a merged pull request, a failed automation run. No text an agent wrote is posted.
// Mentioned or sent a direct message (`/slack/events`, signed with the signing secret and refused once older than five
// minutes), it answers the asker (`slack-answers.ts`). A Slack user is a person of the team by a link that person
// confirmed in GitSpace, else by the verified email Slack reports and the person's email; anyone else is sent a one-time
// link to confirm. An install made from an older manifest lacks SLACK_ASSISTANT_SCOPES: it is answered as before, and the
// Owners and Admins get a Needs-you row to update the app and reinstall it. An Admin may turn on Slack's Agents & AI
// Apps surface (`assistantView`): the manifest then asks for SLACK_ASSISTANT_VIEW_SCOPES and its events, and an install
// that holds that scope gets suggested prompts, a status and a title in its assistant threads (`slack-answers.ts`).
import { waitUntil } from 'cloudflare:workers';
import { z } from 'zod';
import { PHASE_LABEL, type WorkspacePhase } from '@gitspace/protocol-workspace';
import { credentialProtocolBase64 } from '@gitspace/protocol';
import {
  SLACK_ASSISTANT_EVENTS, SLACK_ASSISTANT_SCOPES, SLACK_ASSISTANT_VIEW_EVENTS, SLACK_ASSISTANT_VIEW_SCOPES, SLACK_CHANNEL_EVENTS, SLACK_LINK_PARAM, SLACK_LINK_TTL_MS, SLACK_POST_KINDS,
  SlackAssistantModelSetSchema, SlackAssistantViewSetSchema, SlackChannelSetSchema, SlackCredentialsSchema, SlackPostKindSchema,
  type SlackChannelView, type SlackLinkOffer, type SlackLinks, type SlackPostKind, type SlackState,
} from '@gitspace/protocol/slack';
import type { AuditChange } from '@gitspace/protocol/audit';
import { accountAccessResponse, activeAccount } from './account-access.js';
import { accountObject } from './account-objects.js';
import { base64url } from './github-api.js';
import { readWebhookBody } from './github-app.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { slackInteractivity } from './slack-actions.js';
import { answerSlackMessage, slackAssistantThreadEvent, type SlackAssistantThreadEvent, type SlackMessage } from './slack-answers.js';

const SLACK_API = 'https://slack.com/api';
const CALLBACK_PATH = '/slack/oauth/callback';
const EVENTS_PATH = '/slack/events';
export const INTERACTIVITY_PATH = '/slack/interactivity';
/** Slack's limit on a button's value. */
const ACTION_VALUE_CHARACTERS = 2_000;
/** What the bot may do: post, see public and private channels to find one by name and whether it is a member, hear
 * when it is mentioned, read a mentioning person's name and email to know who is asking, (the assistant's scopes) read
 * the conversation it is asked in and see group DMs, and, with the Agents & AI Apps surface on, set an assistant
 * thread's suggested prompts, status and title. */
const botScopes = (assistantView: boolean): string[] => [
  'chat:write', 'reactions:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email', ...SLACK_ASSISTANT_SCOPES, ...assistantView ? SLACK_ASSISTANT_VIEW_SCOPES : [],
];
/** The events Slack sends `/slack/events`: mentions, direct messages, group DMs, channel messages for opt-in
 * Chatter/Pulse channels, and, with Agents & AI Apps on, assistant thread events. */
const botEvents = (assistantView: boolean): string[] => ['app_mention', ...SLACK_ASSISTANT_EVENTS, ...SLACK_CHANNEL_EVENTS, ...assistantView ? SLACK_ASSISTANT_VIEW_EVENTS : []];
const ASSISTANT_DESCRIPTION = 'Answers with what you can see in GitSpace and suggests changes that only run when you confirm them.';
/** How long a delivery's event id and message are remembered, so a retry or the same message's second event is not
 * answered again. Slack retries within minutes. */
const SEEN_TTL_MS = 60 * 60_000;
/** Messages of the conversation read for an answer: the thread's first ones, or the latest ones before the message. */
const CONTEXT_THREAD_MESSAGES = 30;
const CONTEXT_RECENT_MESSAGES = 15;
/** Characters of one Slack message given to the agent. */
const CONTEXT_MESSAGE_CHARACTERS = 1_000;
const STATE_TTL_MS = 15 * 60_000;
/** `conversations.list` pages read to find a channel by name. */
const CHANNEL_PAGES = 20;
/** A delivery signed further than this from now is refused, so a captured delivery cannot be replayed later. */
export const SLACK_EVENT_WINDOW_MS = 5 * 60_000;
/** How long the email `users.info` reported for a Slack user is used before it is read again. */
const SLACK_USER_TTL_MS = 60 * 60_000;
const LINK_SPENT = 'This Slack link expired or was already used: mention @GitSpace in Slack again for a new one';

export const SLACK_TABLES = `
  -- The account's Slack app (one row). sealed_json holds the client secret, signing secret and, once installed, the bot
  -- token, sealed under 'slack-app' and the row's revision. team_id is null until the install finishes.
  CREATE TABLE IF NOT EXISTS slack_app (
    id INTEGER PRIMARY KEY CHECK (id = 1), client_id TEXT NOT NULL, sealed_json TEXT NOT NULL, revision INTEGER NOT NULL,
    credentials_by TEXT NOT NULL, credentials_at INTEGER NOT NULL,
    app_id TEXT, team_id TEXT, team_name TEXT, installed_by TEXT, installed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS slack_channels (
    channel_id TEXT PRIMARY KEY, name TEXT NOT NULL, projects_json TEXT NOT NULL, kinds_json TEXT NOT NULL,
    added_by TEXT NOT NULL, added_at INTEGER NOT NULL
  );
  -- An install started from Settings, by whom; the OAuth callback consumes its state once.
  CREATE TABLE IF NOT EXISTS slack_states (state TEXT PRIMARY KEY, principal_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
  -- A Slack user who mentioned the bot, as users.info last reported them: their name, and their email only when Slack
  -- says it is confirmed (else null). Read again after SLACK_USER_TTL_MS.
  CREATE TABLE IF NOT EXISTS slack_users (slack_user_id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, checked_at INTEGER NOT NULL);
  -- A Slack user a person linked to themselves by confirming a reply's link. An email match never replaces one.
  CREATE TABLE IF NOT EXISTS slack_links (
    slack_user_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, team_name TEXT NOT NULL, name TEXT NOT NULL, principal_id TEXT NOT NULL, linked_at INTEGER NOT NULL
  );
  -- A link a reply offered a Slack user GitSpace did not know: one use, until expires_at.
  CREATE TABLE IF NOT EXISTS slack_link_offers (token TEXT PRIMARY KEY, team_id TEXT NOT NULL, slack_user_id TEXT NOT NULL, name TEXT NOT NULL, expires_at INTEGER NOT NULL);
  -- A passkey confirmation a Do it click asked for (slack-actions.ts): the Slack thread its outcome is told in, to
  -- whom, and whether as a message only they see. Deleted once told, or after expires_at.
  CREATE TABLE IF NOT EXISTS slack_action_confirmations (
    confirmation_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, slack_user_id TEXT NOT NULL,
    ephemeral INTEGER NOT NULL CHECK (ephemeral IN (0, 1)), expires_at INTEGER NOT NULL
  );
  -- A delivery to /slack/events already taken: 'event:<event_id>' and 'message:<channel>:<ts>', so Slack's retry and a
  -- message's second event (a group DM message that mentions the bot also arrives as app_mention) are answered once.
  -- Kept SEEN_TTL_MS.
  CREATE TABLE IF NOT EXISTS slack_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  -- Layer A: Slack threads subscribed to workspaces or PRs discussed/created in them, for milestone follow-ups.
  CREATE TABLE IF NOT EXISTS slack_thread_subscriptions (
    channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, project_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL DEFAULT '', pr_number INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY (channel_id, thread_ts, project_id, workspace_id, pr_number)
  );
  CREATE TABLE IF NOT EXISTS slack_thread_notices (dedup_key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  -- Layer B/C: per-thread settle queue for opted-in channel chatter/pulse evaluation (never stores message text).
  CREATE TABLE IF NOT EXISTS slack_pulse_queue (
    channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
    settle_at INTEGER NOT NULL, last_msg_ts TEXT NOT NULL,
    PRIMARY KEY (channel_id, thread_ts)
  );
  CREATE TABLE IF NOT EXISTS slack_pulse_state (
    channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL, last_checked_ts TEXT, last_posted_at INTEGER NOT NULL DEFAULT 0,
    last_posted_hash TEXT,
    PRIMARY KEY (channel_id, thread_ts)
  );
`;
/** Creates the Slack tables, and adds the columns an older vault's slack_app lacks: `scopes_json`, the scopes the
 * install granted (null until read), `bot_user_id`, the bot's own Slack user, and `assistant_view`, whether an Admin
 * turned on Slack's Agents & AI Apps surface (off until they do); and slack_thread_notices's `message_ts`, the post of a
 * question that still waits (null for any other notice). */
export function migrateSlackTables(sql: SqlStorage): void {
  sql.exec(SLACK_TABLES);
  const columns = sql.exec<{ name: string }>('PRAGMA table_info(slack_app)').toArray().map((column) => column.name);
  if (!columns.includes('scopes_json')) sql.exec('ALTER TABLE slack_app ADD COLUMN scopes_json TEXT');
  if (!columns.includes('bot_user_id')) sql.exec('ALTER TABLE slack_app ADD COLUMN bot_user_id TEXT');
  if (!columns.includes('assistant_view')) sql.exec('ALTER TABLE slack_app ADD COLUMN assistant_view INTEGER NOT NULL DEFAULT 0');
  if (!columns.includes('assistant_model')) sql.exec('ALTER TABLE slack_app ADD COLUMN assistant_model TEXT');
  const channelColumns = sql.exec<{ name: string }>('PRAGMA table_info(slack_channels)').toArray().map((column) => column.name);
  if (!channelColumns.includes('description')) sql.exec("ALTER TABLE slack_channels ADD COLUMN description TEXT NOT NULL DEFAULT ''");
  const noticeColumns = sql.exec<{ name: string }>('PRAGMA table_info(slack_thread_notices)').toArray().map((column) => column.name);
  if (!noticeColumns.includes('message_ts')) sql.exec('ALTER TABLE slack_thread_notices ADD COLUMN message_ts TEXT');
  // One-time cleanup: prune PR thread subscriptions polluted by earlier whole-channel history scraping
  // (any single thread subscribed to >= 3 distinct PR numbers).
  const pruned = sql.exec<{ dedup_key: string }>("SELECT dedup_key FROM slack_thread_notices WHERE dedup_key = 'migration:prune-polluted-pr-subs-v1'").toArray();
  if (pruned.length === 0) {
    sql.exec(`
      DELETE FROM slack_thread_subscriptions
      WHERE pr_number > 0
        AND (channel_id, thread_ts) IN (
          SELECT channel_id, thread_ts
          FROM slack_thread_subscriptions
          WHERE pr_number > 0
          GROUP BY channel_id, thread_ts
          HAVING COUNT(DISTINCT pr_number) >= 3
        )
    `);
    sql.exec("INSERT OR IGNORE INTO slack_thread_notices(dedup_key, at) VALUES ('migration:prune-polluted-pr-subs-v1', ?)", Date.now());
  }
}

/** `actionKey`: the key Do it buttons are signed with (`actionValue`), minted on first use; absent in older rows. */
const SecretsSchema = z.object({ clientSecret: z.string(), signingSecret: z.string(), botToken: z.string().nullable(), actionKey: z.string().optional() }).strict();
type SlackSecrets = z.infer<typeof SecretsSchema>;

/** What a Do it button carries, signed with the app's action key: the Slack thread (team, channel, thread timestamp),
 * the asker (their principal and Slack user), the suggestion's nonce in that thread, and when it expires (ms). */
export const SlackActionSchema = z.strictObject({
  v: z.literal(1), team: z.string().min(1), channel: z.string().min(1), threadTs: z.string().min(1), asker: z.string().min(1),
  user: z.string().min(1), nonce: z.string().min(1), exp: z.number().int(),
});
export type SlackAction = z.infer<typeof SlackActionSchema>;
/** The signed text of an action: its fields in a fixed order. */
const actionText = (action: SlackAction) => JSON.stringify([action.v, action.team, action.channel, action.threadTs, action.asker, action.user, action.nonce, action.exp]);
/** The bytes base64 `text` encodes; throws on text that is not base64. */
const base64Bytes = (text: string) => new Uint8Array(credentialProtocolBase64.decode(text));
const AnswerSchema = z.object({ ok: z.boolean(), error: z.string().optional() });
/** `oauth.v2.access`: the bot token, the app, the team, the scopes granted (comma-separated) and the bot's user. */
const AccessSchema = z.object({
  access_token: z.string().min(1), app_id: z.string().min(1), team: z.object({ id: z.string().min(1), name: z.string() }), scope: z.string(), bot_user_id: z.string().optional(),
});
const AuthTestSchema = z.object({ user_id: z.string().min(1) });
/** A message as `conversations.history` and `conversations.replies` list it. */
const MessagesSchema = z.object({ messages: z.array(z.object({
  ts: z.string(), text: z.string().optional(), user: z.string().optional(), bot_id: z.string().optional(), subtype: z.string().optional(),
})) });
const ConversationSchema = z.object({ channel: z.object({ name: z.string().optional() }) });
const PostedSchema = z.object({ ts: z.string().min(1).default('') });
const ChannelPageSchema = z.object({
  channels: z.array(z.object({ id: z.string(), name: z.string(), is_member: z.boolean().optional() })),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
/** `users.info` for a user: their handle, profile name and email, and whether Slack confirmed that email. */
const UserInfoSchema = z.object({ user: z.object({
  name: z.string(), deleted: z.boolean().optional(), is_bot: z.boolean().optional(), is_email_confirmed: z.boolean().optional(),
  profile: z.object({ email: z.string().optional(), display_name: z.string().optional() }),
}) });
const AccountRoleSchema = z.enum(['owner', 'admin', 'member']);

/** Who a Slack user who mentioned the bot is: a person of the team (`viewer`), mapped `by` a link that person confirmed
 * in GitSpace or by the email Slack confirmed, or someone GitSpace does not know, sent `linkUrl` (one use,
 * SLACK_LINK_TTL_MS) with the verified email Slack reported for them, if any. `foreign`: a delivery from a Slack
 * workspace the app is not installed in. */
export type SlackAsker =
  | { status: 'mapped'; viewer: ProjectViewer; by: 'link' | 'email' }
  | { status: 'unmapped'; email: string | null; linkUrl: string }
  | { status: 'foreign' };

/** The device id the assistant's calls for Slack user `slackUserId` of team `teamId` run under: no grant holds it. */
export function slackDeviceId(teamId: string, slackUserId: string): string {
  return `slack:${teamId}:${slackUserId}`;
}

/** The Slack team and user a `slackDeviceId` names; null for any other device id. */
export function slackDeviceUser(deviceId: string): { teamId: string; slackUserId: string } | null {
  const match = /^slack:([A-Z0-9]+):([A-Z0-9]+)$/u.exec(deviceId);
  return match?.[1] === undefined || match[2] === undefined ? null : { teamId: match[1], slackUserId: match[2] };
}

/** One post: what happened, in a project. Each kind names only GitSpace's records, never message text. */
export type SlackPost =
  | { kind: 'phase'; projectId: string; workspace: string; workspaceId?: string; to: WorkspacePhase }
  | { kind: 'merged'; projectId: string; repository: string; number: number }
  | { kind: 'failed'; projectId: string; automation: string };
/** Layer A: a discrete milestone posted back to any Slack thread subscribed to the workspace or PR. */
export type SlackThreadMilestone =
  | { kind: 'change-guide'; projectId: string; workspaceId: string; workspaceName: string; revision: number; title: string }
  | { kind: 'phase'; projectId: string; workspaceId: string; workspaceName: string; to: WorkspacePhase }
  | { kind: 'merged'; projectId: string; repository: string; number: number }
  | { kind: 'question'; projectId: string; workspaceId: string; workspaceName: string; itemId: string; question: string }
  /** The agent replaced or withdrew a question posted before: its post is rewritten to say so. */
  | { kind: 'question-closed'; projectId: string; workspaceId: string; workspaceName: string; itemId: string; question: string; as: 'replaced' | 'withdrawn' };
export interface DueSlackPulseThread {
  channelId: string;
  threadTs: string;
  lastMsgTs: string;
  projectIds: string[];
  kinds: SlackPostKind[];
  channelName: string;
  lastCheckedTs: string | null;
  lastPostedAt: number;
  lastPostedHash: string | null;
}
export interface SlackUpdateChannel { channelId: string; name: string; description: string }
export interface SlackUpdatePostResult {
  status: 'posted' | 'none' | 'ambiguous' | 'not_allowed' | 'rate_limited';
  /** `threadTs`: the thread the post replied in, when it did. */
  posted?: Array<{ channelId: string; channel: string; ts: string; threadTs?: string }>;
  channels: SlackUpdateChannel[];
  message: string;
}
export class SlackApiError extends Error {
  constructor(readonly method: string, readonly code: string) {
    super(`Slack refused ${method}: ${code}`);
  }
}

/** One Slack Web API call, form-encoded, authorized by `authorization` (a bot token or the app's Basic credentials). */
async function slackCall<T>(method: string, authorization: string, form: Readonly<Record<string, string>>, schema: z.ZodType<T>): Promise<T> {
  const response = await fetch(`${SLACK_API}/${method}`, {
    method: 'POST', headers: { authorization, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form),
  });
  if (!response.ok) throw new Error(`Slack answered ${method} with HTTP ${response.status}`);
  const body: unknown = await response.json();
  const answer = AnswerSchema.parse(body);
  if (!answer.ok) throw new SlackApiError(method, answer.error ?? 'unknown_error');
  return schema.parse(body);
}

/** Slack's mrkdwn treats `&`, `<` and `>` as markup. */
export function escaped(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The sentence a post says, after the project's name. */
function postText(post: SlackPost, project: string, accountUrl?: string): string {
  const head = `*${escaped(project)}* · `;
  switch (post.kind) {
    case 'phase': {
      const label = escaped(post.workspace);
      if (post.workspaceId && accountUrl) {
        const url = new URL('/', accountUrl);
        url.searchParams.set('project', post.projectId);
        url.searchParams.set('workspace', post.workspaceId);
        return `${head}<${escaped(url.href)}|${label}> moved into ${PHASE_LABEL[post.to]}`;
      }
      return `${head}${label} moved into ${PHASE_LABEL[post.to]}`;
    }
    case 'merged': return `${head}<https://github.com/${post.repository}/pull/${post.number}|${escaped(post.repository)}#${post.number}> merged`;
    case 'failed': return `${head}automation “${escaped(post.automation)}” failed`;
  }
}

/** GitSpace's manifest: a bot named GitSpace with `botScopes` and a messages tab, redirecting to this account's OAuth
 * callback, and sending `botEvents` to this account's `/slack/events`; with `assistantView`, also Slack's Agents & AI
 * Apps surface. */
export function slackManifest(accountUrl: string, assistantView: boolean) {
  return {
    display_information: { name: 'GitSpace', description: 'Posts GitSpace project updates to channels and answers mentions or DMs with what you can see in GitSpace.' },
    features: {
      bot_user: { display_name: 'GitSpace', always_online: true },
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      ...assistantView ? { assistant_view: { assistant_description: ASSISTANT_DESCRIPTION } } : {},
    },
    oauth_config: { redirect_urls: [new URL(CALLBACK_PATH, accountUrl).href], scopes: { bot: botScopes(assistantView) } },
    settings: {
      event_subscriptions: { request_url: new URL(EVENTS_PATH, accountUrl).href, bot_events: botEvents(assistantView) },
      interactivity: { is_enabled: true, request_url: new URL(INTERACTIVITY_PATH, accountUrl).href },
      org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false,
    },
  };
}

/** Slack's Create app page with `slackManifest` filled in. */
export function slackManifestUrl(accountUrl: string, assistantView: boolean): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest(accountUrl, assistantView)))}`;
}

/** The scopes beyond the first app's that `scopes` lacks: the assistant's, and with `assistantView` the Agents & AI
 * Apps surface's. */
export function missingSlackScopes(scopes: readonly string[], assistantView: boolean): string[] {
  return [...SLACK_ASSISTANT_SCOPES, ...assistantView ? SLACK_ASSISTANT_VIEW_SCOPES : []].filter((scope) => !scopes.includes(scope));
}

/** The conversation a message was sent in, as read for its answer or for a channel's `chatter`/`pulse` evaluation; the
 * read itself is never stored (`slack-pulse.ts` says what `chatter` copies from it): the channel's name (null for a
 * direct message or when Slack did not say), its messages oldest first (who wrote each, optional Slack user id and ts,
 * and the text cut at CONTEXT_MESSAGE_CHARACTERS), and Slack's error code when they could not be read. */
export interface SlackConversation {
  channelName: string | null;
  thread: boolean;
  messages: Array<{ author: string; text: string; userId?: string | null; ts?: string }>;
  problem: string | null;
}
/** What the event intake needs of the install: its team, the bot's own Slack user, whether it holds every assistant
 * scope (`ready`), and whether an Admin turned on the Agents & AI Apps surface and the install holds its scope
 * (`assistantView`). */
export interface SlackInstallFacts { teamId: string; botUserId: string | null; ready: boolean; assistantView: boolean }

interface AppRow extends Record<string, SqlStorageValue> {
  client_id: string; sealed_json: string; revision: number; credentials_by: string; credentials_at: number;
  app_id: string | null; team_id: string | null; team_name: string | null; installed_by: string | null; installed_at: number | null;
  scopes_json: string | null; bot_user_id: string | null; assistant_view: number; assistant_model: string | null;
}
interface ChannelRow extends Record<string, SqlStorageValue> {
  channel_id: string; name: string; projects_json: string; kinds_json: string; description: string | null; added_by: string; added_at: number;
}

/** What the vault lends the Slack app: its storage, sealing under the vault key, people's names, its audit log, and
 * the Owners' and Admins' Needs-you row asking to update the app: open while `missing` names a scope, resolved as `by`
 * (null: GitSpace) when it is empty. */
export interface SlackVault {
  readonly sql: SqlStorage;
  readonly env: Env;
  seal(value: string, context: string): Promise<string>;
  open(sealed: string, context: string): Promise<string>;
  personName(principalId: string): string;
  audit(change: AuditChange): void;
  updateNeeded(missing: readonly string[], by: string | null): void;
}

const sealContext = (revision: number) => `slack-app\n${revision}`;
const ScopesSchema = z.array(z.string());
const KindsSchema = z.array(SlackPostKindSchema);
const ProjectsSchema = z.array(z.string());

/** The account's Slack app, kept in the credential vault's storage. */
export class SlackApp {
  constructor(private readonly vault: SlackVault) {}

  state(): SlackState {
    const row = this.row();
    const at = (ms: number) => new Date(ms).toISOString();
    const assistantView = row?.assistant_view === 1;
    const scopes = row?.scopes_json == null ? null : ScopesSchema.parse(JSON.parse(row.scopes_json));
    const missing = scopes === null ? [] : missingSlackScopes(scopes, assistantView);
    const events = [
      ...SLACK_ASSISTANT_SCOPES.some((scope) => missing.includes(scope)) ? SLACK_ASSISTANT_EVENTS : [],
      ...SLACK_ASSISTANT_VIEW_SCOPES.some((scope) => missing.includes(scope)) ? SLACK_ASSISTANT_VIEW_EVENTS : [],
    ];
    return {
      manifestUrl: slackManifestUrl(this.vault.env.ACCOUNT_URL, assistantView),
      manifest: JSON.stringify(slackManifest(this.vault.env.ACCOUNT_URL, assistantView), null, 2),
      app: row === undefined ? null : {
        clientId: row.client_id, credentialsBy: this.vault.personName(row.credentials_by), credentialsAt: at(row.credentials_at), assistantView,
        ...(row.assistant_model ? { assistantModel: row.assistant_model } : {}),
        installation: row.team_id === null || row.app_id === null || row.installed_by === null || row.installed_at === null ? null : {
          teamName: row.team_name ?? row.team_id, appId: row.app_id, installedBy: this.vault.personName(row.installed_by), installedAt: at(row.installed_at),
          scopes, update: missing.length === 0 ? null : { scopes: missing, events },
        },
      },
      channels: this.channels().map((channel): SlackChannelView => ({ ...channel, addedBy: this.vault.personName(channel.addedBy) })),
    };
  }

  /** What the event intake needs of the install (`SlackInstallFacts`); null when the app is not installed in `teamId`.
   * An install made before GitSpace stored its scopes and bot user reads them once (`readInstall`). */
  async install(teamId: string): Promise<SlackInstallFacts | null> {
    const row = this.row();
    if (!row?.team_id || row.team_id !== teamId) return null;
    const read = row.scopes_json === null || row.bot_user_id === null ? await this.readInstall(row) : { scopes: ScopesSchema.parse(JSON.parse(row.scopes_json)), botUserId: row.bot_user_id };
    return {
      teamId, botUserId: read.botUserId, ready: missingSlackScopes(read.scopes, false).length === 0,
      assistantView: row.assistant_view === 1 && missingSlackScopes(read.scopes, true).length === 0,
    };
  }

  /** Turns Slack's Agents & AI Apps surface on or off: the manifest asks for it from now on, and the Needs-you row
   * opens while the install lacks a scope the manifest asks for (resolved as `principalId` once it has them all). */
  setAssistantView(principalId: string, input: unknown): SlackState {
    const { enabled } = SlackAssistantViewSetSchema.parse(input);
    const row = this.row();
    if (row === undefined) throw new Error('Save the Slack app’s credentials first');
    this.vault.sql.exec('UPDATE slack_app SET assistant_view = ? WHERE id = 1', enabled ? 1 : 0);
    if (row.team_id !== null && row.scopes_json !== null) this.vault.updateNeeded(missingSlackScopes(ScopesSchema.parse(JSON.parse(row.scopes_json)), enabled), principalId);
    return this.state();
  }

  /** Explicit team-provider model override for Slack's @GitSpace assistant, or null for the roles of the team's default profile. */
  assistantModel(): string | null {
    return this.row()?.assistant_model ?? null;
  }

  /** Sets (or clears with null) the explicit team model for Slack's @GitSpace assistant. */
  setAssistantModel(input: unknown): SlackState {
    const { model } = SlackAssistantModelSetSchema.parse(input);
    const row = this.row();
    if (row === undefined) throw new Error('Save the Slack app’s credentials first');
    this.vault.sql.exec('UPDATE slack_app SET assistant_model = ? WHERE id = 1', model);
    return this.state();
  }

  /** Reads, for an install made before GitSpace stored them, the bot's user and the scopes its token holds from
   * `auth.test` (its `x-oauth-scopes` header; none when Slack sends no header), stores both, and opens or resolves the
   * Needs-you row. Nothing when the app is not installed. */
  async readInstall(row: AppRow | undefined = this.row()): Promise<{ scopes: string[]; botUserId: string | null }> {
    const token = row?.team_id ? (await this.secrets(row)).botToken : null;
    if (row === undefined || token === null) return { scopes: [], botUserId: null };
    const response = await fetch(`${SLACK_API}/auth.test`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' } });
    if (!response.ok) throw new Error(`Slack answered auth.test with HTTP ${response.status}`);
    const body: unknown = await response.json();
    const answer = AnswerSchema.parse(body);
    if (!answer.ok) throw new SlackApiError('auth.test', answer.error ?? 'unknown_error');
    const botUserId = AuthTestSchema.parse(body).user_id;
    const scopes = row.scopes_json === null ? (response.headers.get('x-oauth-scopes') ?? '').split(',').map((scope) => scope.trim()).filter((scope) => scope !== '') : ScopesSchema.parse(JSON.parse(row.scopes_json));
    this.vault.sql.exec('UPDATE slack_app SET scopes_json = ?, bot_user_id = ? WHERE id = 1', JSON.stringify(scopes), botUserId);
    this.vault.updateNeeded(missingSlackScopes(scopes, row.assistant_view === 1), null);
    return { scopes, botUserId };
  }

  /** Takes the delivery `eventId` of the message `ts` in `channel`: false when either was taken within SEEN_TTL_MS. */
  claim(eventId: string, channel: string, ts: string): boolean {
    const now = Date.now();
    const keys = [`event:${eventId}`, `message:${channel}:${ts}`];
    this.vault.sql.exec('DELETE FROM slack_seen WHERE at <= ?', now - SEEN_TTL_MS);
    if (this.vault.sql.exec('SELECT 1 FROM slack_seen WHERE key IN (?, ?)', ...keys).toArray().length > 0) return false;
    for (const key of keys) this.vault.sql.exec('INSERT INTO slack_seen(key, at) VALUES (?, ?)', key, now);
    return true;
  }

  /** Reads the conversation message `ts` was sent in, for its answer only: the thread `threadTs` from its start, or the
   * latest messages before `ts`, without `ts` itself, and the channel's name (none for a direct message). Authors are
   * named from the Slack users GitSpace already read, else by their Slack id. Best effort: Slack's refusal is returned
   * as `problem`. Nothing read is stored. */
  async conversation(input: { channel: string; threadTs: string | null; ts: string; includeCurrent?: boolean }): Promise<SlackConversation> {
    const token = await this.botToken();
    const thread = input.threadTs !== null;
    if (token === null) return { channelName: null, thread, messages: [], problem: 'not_installed' };
    const bearer = `Bearer ${token}`;
    const direct = input.channel.startsWith('D');
    const channelName = direct ? null : await slackCall('conversations.info', bearer, { channel: input.channel }, ConversationSchema)
      .then((info) => info.channel.name ?? null, () => null);
    let listed: z.infer<typeof MessagesSchema>['messages'];
    try {
      listed = input.threadTs === null
        ? (await slackCall('conversations.history', bearer, { channel: input.channel, latest: input.ts, inclusive: input.includeCurrent ? 'true' : 'false', limit: String(CONTEXT_RECENT_MESSAGES) }, MessagesSchema)).messages.toReversed()
        : (await slackCall('conversations.replies', bearer, { channel: input.channel, ts: input.threadTs, limit: String(CONTEXT_THREAD_MESSAGES) }, MessagesSchema)).messages;
    } catch (error) {
      return { channelName, thread, messages: [], problem: error instanceof SlackApiError ? error.code : 'unreachable' };
    }
    const botUserId = this.row()?.bot_user_id ?? null;
    const names = new Map(this.vault.sql.exec<{ slack_user_id: string; name: string }>('SELECT slack_user_id, name FROM slack_users').toArray().map((user) => [user.slack_user_id, user.name]));
    const messages = listed
      .filter((message) => (input.includeCurrent === true || message.ts !== input.ts) && (message.text ?? '') !== '')
      .slice(0, CONTEXT_THREAD_MESSAGES)
      .map((message) => ({
        author: message.user !== undefined && message.user === botUserId ? 'GitSpace' : message.user !== undefined ? names.get(message.user) ?? message.user : 'a bot',
        text: (message.text ?? '').slice(0, CONTEXT_MESSAGE_CHARACTERS),
        userId: message.user !== undefined && message.user !== botUserId ? message.user : null,
        ts: message.ts,
      }));
    return { channelName, thread, messages, problem: null };
  }

  /** Seals the app's credentials. Refused while installed: the bot token belongs to the app they name. */
  async setCredentials(principalId: string, input: unknown): Promise<SlackState> {
    const credentials = SlackCredentialsSchema.parse(input);
    if (this.row()?.team_id) throw new Error('Disconnect the Slack app before replacing its credentials');
    const revision = (this.row()?.revision ?? 0) + 1;
    const secrets: SlackSecrets = { clientSecret: credentials.clientSecret, signingSecret: credentials.signingSecret, botToken: null };
    const sealed = await this.vault.seal(JSON.stringify(secrets), sealContext(revision));
    this.vault.sql.exec(`
      INSERT INTO slack_app(id, client_id, sealed_json, revision, credentials_by, credentials_at) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET client_id = excluded.client_id, sealed_json = excluded.sealed_json, revision = excluded.revision,
        credentials_by = excluded.credentials_by, credentials_at = excluded.credentials_at
    `, credentials.clientId, sealed, revision, principalId, Date.now());
    return this.state();
  }

  /** Slack's install page for the app, with a one-time state naming who started it. */
  startInstall(principalId: string): { url: string } {
    const row = this.row();
    if (row === undefined) throw new Error('Save the Slack app’s credentials first');
    const now = Date.now();
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    this.vault.sql.exec('DELETE FROM slack_states WHERE expires_at <= ?', now);
    this.vault.sql.exec('INSERT INTO slack_states(state, principal_id, expires_at) VALUES (?, ?, ?)', state, principalId, now + STATE_TTL_MS);
    const url = new URL('https://slack.com/oauth/v2/authorize');
    url.searchParams.set('client_id', row.client_id);
    url.searchParams.set('scope', botScopes(row.assistant_view === 1).join(','));
    url.searchParams.set('redirect_uri', new URL(CALLBACK_PATH, this.vault.env.ACCOUNT_URL).href);
    url.searchParams.set('state', state);
    return { url: url.href };
  }

  /** Slack's OAuth callback: exchanges `code` for the bot token and seals it, once per state. */
  async completeInstall(code: string, state: string): Promise<void> {
    const started = this.vault.sql.exec<{ principal_id: string; expires_at: number }>('DELETE FROM slack_states WHERE state = ? RETURNING principal_id, expires_at', state).toArray()[0];
    if (started === undefined || started.expires_at <= Date.now()) throw new Error('This Slack install link expired or was already used; start again from Settings');
    if (!/^[A-Za-z0-9._-]{1,512}$/u.test(code)) throw new Error('Slack did not authorize the install');
    const row = this.row();
    if (row === undefined) throw new Error('This team has no Slack app');
    const secrets = await this.secrets(row);
    const access = await slackCall('oauth.v2.access', `Basic ${btoa(`${row.client_id}:${secrets.clientSecret}`)}`,
      { code, redirect_uri: new URL(CALLBACK_PATH, this.vault.env.ACCOUNT_URL).href }, AccessSchema);
    const revision = row.revision + 1;
    const sealed = await this.vault.seal(JSON.stringify({ ...secrets, botToken: access.access_token } satisfies SlackSecrets), sealContext(revision));
    const scopes = access.scope.split(',').map((scope) => scope.trim()).filter((scope) => scope !== '');
    this.vault.sql.exec('UPDATE slack_app SET sealed_json = ?, revision = ?, app_id = ?, team_id = ?, team_name = ?, installed_by = ?, installed_at = ?, scopes_json = ?, bot_user_id = ? WHERE id = 1',
      sealed, revision, access.app_id, access.team.id, access.team.name, started.principal_id, Date.now(), JSON.stringify(scopes), access.bot_user_id ?? null);
    this.vault.updateNeeded(missingSlackScopes(scopes, row.assistant_view === 1), started.principal_id);
  }

  /** Revokes the bot token in Slack, then forgets the app, its credentials, its channels, the Slack users it read and
   * the links it offered. A token Slack no longer knows counts as revoked. People's own links stay theirs to see and
   * unlink; they answer again only if the app is installed in the same Slack workspace. */
  async disconnect(): Promise<SlackState> {
    const row = this.row();
    const token = row === undefined ? null : (await this.secrets(row)).botToken;
    if (token !== null) {
      await slackCall('auth.revoke', `Bearer ${token}`, {}, AnswerSchema).catch((error: unknown) => {
        if (!(error instanceof SlackApiError && (error.code === 'invalid_auth' || error.code === 'token_revoked' || error.code === 'account_inactive'))) throw error;
      });
    }
    for (const table of ['slack_app', 'slack_channels', 'slack_states', 'slack_users', 'slack_link_offers', 'slack_seen']) this.vault.sql.exec(`DELETE FROM ${table}`);
    this.vault.updateNeeded([], null);
    return this.state();
  }

  /** Adds `#name` for its projects and kinds, or replaces them. The bot must already be a member: Slack lists a private
   * channel to it only then, and posting to a public one needs it too. */
  async setChannel(principalId: string, input: unknown): Promise<SlackState> {
    const wanted = SlackChannelSetSchema.parse(input);
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    const invite = `Invite GitSpace in Slack first: run /invite @GitSpace in #${wanted.channel}, then add it again.`;
    const channel = await this.findChannel(token, wanted.channel);
    if (channel === null || channel.is_member !== true) throw new Error(`GitSpace is not in #${wanted.channel}. ${invite}`);
    const description = wanted.description?.trim() ?? '';
    this.vault.sql.exec(`
      INSERT INTO slack_channels(channel_id, name, projects_json, kinds_json, description, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET name = excluded.name, projects_json = excluded.projects_json, kinds_json = excluded.kinds_json, description = excluded.description
    `, channel.id, channel.name, JSON.stringify([...new Set(wanted.projectIds)]), JSON.stringify(SLACK_POST_KINDS.filter((kind) => wanted.kinds.includes(kind))), description, principalId, Date.now());
    return this.state();
  }

  removeChannel(channelId: string): SlackState {
    this.vault.sql.exec('DELETE FROM slack_channels WHERE channel_id = ?', channelId);
    return this.state();
  }

  /** The projects whose updates `channelId` receives; none when it is not one of the app's channels. */
  channelProjects(channelId: string): string[] {
    const row = this.vault.sql.exec<{ projects_json: string }>('SELECT projects_json FROM slack_channels WHERE channel_id = ?', channelId).toArray()[0];
    return row === undefined ? [] : ProjectsSchema.parse(JSON.parse(row.projects_json));
  }

  /** Posts `post` to every channel subscribed to its project and kind; returns how many took it. A channel Slack
   * refuses is logged and skipped. */
  async post(post: SlackPost): Promise<number> {
    const channels = this.channels().filter((channel) => channel.projectIds.includes(post.projectId) && channel.kinds.includes(post.kind));
    if (channels.length === 0) return 0;
    const token = await this.botToken();
    if (token === null) return 0;
    const project = (await accountObject(this.vault.env.USER_PROJECTS, this.vault.env.ACCOUNT_ID).list('active')).find((candidate) => candidate.id === post.projectId);
    if (project === undefined) return 0;
    const text = postText(post, project.name, this.vault.env.ACCOUNT_URL);
    const sent = await Promise.allSettled(channels.map((channel) => slackCall('chat.postMessage', `Bearer ${token}`, { channel: channel.channelId, text, unfurl_links: 'false' }, AnswerSchema)));
    sent.forEach((result, index) => {
      if (result.status === 'rejected') console.error(JSON.stringify({ event: 'slack_post_failed', channel: channels[index]?.channelId, kind: post.kind, message: result.reason instanceof Error ? result.reason.message : String(result.reason) }));
    });
    return sent.filter((result) => result.status === 'fulfilled').length;
  }

  /** Channels opted into Workspace updates (`updates`) for `projectId`, with their descriptions. */
  updateChannels(projectId: string): SlackUpdateChannel[] {
    return this.channels()
      .filter((channel) => channel.projectIds.includes(projectId) && channel.kinds.includes('updates'))
      .map((channel) => ({ channelId: channel.channelId, name: channel.name, description: channel.description ?? '' }));
  }

  /** The Slack thread in `channelId` that most recently asked `workspaceId` for work (`subscribeThread`) and is still
   * subscribed to it, or null. */
  private askingThread(projectId: string, workspaceId: string, channelId: string): string | null {
    return this.vault.sql.exec<{ thread_ts: string }>(
      'SELECT thread_ts FROM slack_thread_subscriptions WHERE project_id = ? AND workspace_id = ? AND channel_id = ? AND expires_at > ? ORDER BY expires_at DESC, thread_ts DESC LIMIT 1',
      projectId, workspaceId, channelId, Date.now(),
    ).toArray()[0]?.thread_ts ?? null;
  }

  /** Posts a workspace-authored update to opted-in channel(s) for `input.projectId`, rate-limited per workspace. With
   * no `threadTs`, a channel where a thread asked this workspace for work gets the update as a reply in that thread
   * (the most recent one), not on its main timeline. */
  async postUpdate(input: { projectId: string; workspaceId: string | null; workspaceName: string; text: string; channel?: string; threadTs?: string }): Promise<SlackUpdatePostResult> {
    const channels = this.updateChannels(input.projectId);
    const describe = (list: readonly SlackUpdateChannel[]) => list.map((ch) => ch.description ? `#${ch.name} (${ch.description})` : `#${ch.name}`).join(', ');
    if (channels.length === 0) {
      return { status: 'none', channels, message: 'No Slack channels have Workspace updates enabled for this project. Turn on Workspace updates on a channel in Settings › Slack.' };
    }
    let targets: SlackUpdateChannel[];
    const wanted = input.channel?.trim().replace(/^#/u, '').toLowerCase();
    if (!wanted) {
      if (channels.length === 1) targets = channels;
      else return { status: 'ambiguous', channels, message: `Multiple Slack channels accept Workspace updates for this project: ${describe(channels)}. Pass channel to pick one (or channel: "all").` };
    } else if (wanted === 'all') {
      targets = channels;
    } else {
      const match = channels.find((ch) => ch.name.toLowerCase() === wanted || ch.channelId.toLowerCase() === wanted);
      if (!match) return { status: 'not_allowed', channels, message: `Channel #${wanted} is not enabled for Workspace updates in this project. Allowed channels: ${describe(channels)}.` };
      targets = [match];
    }
    const token = await this.botToken();
    if (token === null) return { status: 'none', channels: [], message: 'Install the Slack app first.' };
    // Rate limit: at most 5 workspace Slack posts per 10 minutes.
    const now = Date.now();
    const windowMs = 10 * 60_000;
    const bucket = `update:${input.workspaceId ?? input.projectId}:`;
    this.vault.sql.exec("DELETE FROM slack_seen WHERE key LIKE 'update:%' AND at <= ?", now - windowMs);
    const recent = this.vault.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM slack_seen WHERE key LIKE ? AND at > ?', `${bucket}%`, now - windowMs).one().n;
    if (recent >= 5) {
      return { status: 'rate_limited', channels, message: 'Rate limit reached: a workspace can post at most 5 Slack updates per 10 minutes.' };
    }
    const project = (await accountObject(this.vault.env.USER_PROJECTS, this.vault.env.ACCOUNT_ID).list('active')).find((candidate) => candidate.id === input.projectId);
    const projectLabel = escaped(project?.name ?? input.projectId);
    const wsLabel = escaped(input.workspaceName);
    let actor = wsLabel;
    if (input.workspaceId) {
      const url = new URL('/', this.vault.env.ACCOUNT_URL);
      url.searchParams.set('project', input.projectId);
      url.searchParams.set('workspace', input.workspaceId);
      actor = `<${escaped(url.href)}|${wsLabel}>`;
    }
    const body = `*${projectLabel}* · ${actor}\n${input.text.trim().slice(0, 1_500)}`;
    const posted: Array<{ channelId: string; channel: string; ts: string; threadTs?: string }> = [];
    for (const target of targets) {
      const threadTs = input.threadTs || (input.workspaceId ? this.askingThread(input.projectId, input.workspaceId, target.channelId) : null);
      const res = await slackCall('chat.postMessage', `Bearer ${token}`, {
        channel: target.channelId, text: body, unfurl_links: 'false', ...(threadTs ? { thread_ts: threadTs } : {}),
      }, PostedSchema);
      posted.push({ channelId: target.channelId, channel: target.name, ts: res.ts, ...(threadTs ? { threadTs } : {}) });
    }
    this.vault.sql.exec('INSERT OR REPLACE INTO slack_seen(key, at) VALUES (?, ?)', `${bucket}${now}:${crypto.randomUUID().slice(0, 8)}`, now);
    return { status: 'posted', posted, channels, message: `Posted to ${posted.map((p) => `#${p.channel}`).join(', ')}.` };
  }

  /** Whether a delivery to `/slack/events` is Slack's: `signature` is `v0=` and the HMAC-SHA256 of
   * `v0:<timestamp>:<body>` under the signing secret. A signed delivery sent more than SLACK_EVENT_WINDOW_MS from now is
   * `stale`, so a captured one cannot be replayed. No app: every delivery is refused. */
  async verifyEvent(body: Uint8Array<ArrayBuffer>, timestamp: string, signature: string): Promise<'ok' | 'stale' | 'refused'> {
    const row = this.row();
    const digest = /^v0=([0-9a-f]{64})$/u.exec(signature)?.[1];
    if (row === undefined || digest === undefined || !/^[0-9]{1,12}$/u.test(timestamp)) return 'refused';
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode((await this.secrets(row)).signingSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const prefix = encoder.encode(`v0:${timestamp}:`);
    const signed = new Uint8Array(prefix.length + body.length);
    signed.set(prefix);
    signed.set(body, prefix.length);
    const mac = Uint8Array.from(digest.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));
    if (!await crypto.subtle.verify('HMAC', key, mac, signed)) return 'refused';
    return Math.abs(Date.now() - Number(timestamp) * 1000) > SLACK_EVENT_WINDOW_MS ? 'stale' : 'ok';
  }

  /** Who the Slack user `slackUserId` of `teamId` is: the active person who linked them (`by: 'link'`), else the active
   * person whose email is the one Slack confirmed for them (`by: 'email'`), else no one, with a new one-time link to
   * offer them. */
  async asker(teamId: string, slackUserId: string): Promise<SlackAsker> {
    const row = this.row();
    if (!row?.team_id || row.team_id !== teamId) return { status: 'foreign' };
    const byLink = this.linkedPerson(teamId, slackUserId);
    if (byLink) return { status: 'mapped', viewer: byLink, by: 'link' };
    const user = await this.slackUser(row, slackUserId);
    const byEmail = user.email === null ? null : this.activePerson('lower(email) = ?', user.email);
    if (byEmail) return { status: 'mapped', viewer: byEmail, by: 'email' };
    return { status: 'unmapped', email: user.email, linkUrl: this.offerLink(teamId, slackUserId, user.name) };
  }

  /** A new one-time link (SLACK_LINK_TTL_MS) that lets the person behind Slack user `slackUserId` link it to themselves:
   * offered to an email-matched user whose click needs a link. Null for another team. */
  async linkOfferUrl(teamId: string, slackUserId: string): Promise<string | null> {
    const row = this.row();
    if (!row?.team_id || row.team_id !== teamId) return null;
    return this.offerLink(teamId, slackUserId, (await this.slackUser(row, slackUserId)).name);
  }

  private offerLink(teamId: string, slackUserId: string, name: string): string {
    const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const now = Date.now();
    this.vault.sql.exec('DELETE FROM slack_link_offers WHERE expires_at <= ?', now);
    this.vault.sql.exec('INSERT INTO slack_link_offers(token, team_id, slack_user_id, name, expires_at) VALUES (?, ?, ?, ?, ?)', token, teamId, slackUserId, name, now + SLACK_LINK_TTL_MS);
    const linkUrl = new URL('/settings', this.vault.env.ACCOUNT_URL);
    linkUrl.searchParams.set('page', 'profile');
    linkUrl.searchParams.set(SLACK_LINK_PARAM, token);
    return linkUrl.href;
  }

  /** The active person who linked the Slack user `slackUserId` of the installed team `teamId` to themselves, by a link
   * they confirmed in GitSpace; null for an email match, an unlinked user or another team. Reads Slack nothing. */
  linkedPerson(teamId: string, slackUserId: string): ProjectViewer | null {
    if (this.row()?.team_id !== teamId) return null;
    const linked = this.vault.sql.exec<{ principal_id: string }>('SELECT principal_id FROM slack_links WHERE slack_user_id = ? AND team_id = ?', slackUserId, teamId).toArray()[0];
    return linked === undefined ? null : this.activePerson('principal_id = ?', linked.principal_id);
  }

  /** Sends `user` `text` in their direct messages with the bot. */
  async notify(user: string, text: string): Promise<void> {
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    await slackCall('chat.postMessage', `Bearer ${token}`, { channel: user, text }, AnswerSchema);
  }

  /** Answers `user` in `channel`, under `threadTs` when given, with a message only they see: `text`, shown as `blocks`
   * (Block Kit) when given. */
  async reply(input: { channel: string; user: string; threadTs: string | null; text: string; blocks: readonly unknown[] | null }): Promise<void> {
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    await slackCall('chat.postEphemeral', `Bearer ${token}`, {
      channel: input.channel, user: input.user, text: input.text, ...(input.threadTs === null ? {} : { thread_ts: input.threadTs }), ...(input.blocks === null ? {} : { blocks: JSON.stringify(input.blocks) }),
    }, AnswerSchema);
  }

  /** Posts `text` (shown as `blocks` when given) in `channel`, under `threadTs` when given, for everyone in it: a
   * direct message's answer. Returns the message's timestamp. */
  async say(input: { channel: string; threadTs: string | null; text: string; blocks: readonly unknown[] | null }): Promise<{ ts: string }> {
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    const posted = await slackCall('chat.postMessage', `Bearer ${token}`, {
      channel: input.channel, text: input.text, unfurl_links: 'false', ...(input.threadTs === null ? {} : { thread_ts: input.threadTs }), ...(input.blocks === null ? {} : { blocks: JSON.stringify(input.blocks) }),
    }, PostedSchema);
    return { ts: posted.ts };
  }

  /** Replaces the text of the bot's own message `ts` in `channel` (`chat.update`). */
  async update(input: { channel: string; ts: string; text: string }): Promise<void> {
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    await slackCall('chat.update', `Bearer ${token}`, { channel: input.channel, ts: input.ts, text: input.text }, AnswerSchema);
  }

  /** One of Slack's `assistant.threads.*` calls on the assistant thread `threadTs` of the direct message `channel`:
   * `setStatus` (`status`; empty clears it), `setSuggestedPrompts` (`prompts`, as JSON) or `setTitle` (`title`). */
  async assistantThread(method: 'setStatus' | 'setSuggestedPrompts' | 'setTitle', input: { channel: string; threadTs: string; fields: Readonly<Record<string, string>> }): Promise<void> {
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    await slackCall(`assistant.threads.${method}`, `Bearer ${token}`, { channel_id: input.channel, thread_ts: input.threadTs, ...input.fields }, AnswerSchema);
  }

  /** Adds or removes an emoji reaction on `timestamp` in `channel`. Benign Slack refusals (already reacted, missing
   * scope, message removed) are ignored so reactions never break message handling. */
  async react(input: { channel: string; timestamp: string; name: string; remove?: boolean }): Promise<void> {
    const token = await this.botToken();
    if (token === null) return;
    const method = input.remove ? 'reactions.remove' : 'reactions.add';
    await slackCall(method, `Bearer ${token}`, { channel: input.channel, timestamp: input.timestamp, name: input.name }, AnswerSchema).catch((error: unknown) => {
      if (error instanceof SlackApiError && (error.code === 'already_reacted' || error.code === 'no_reaction' || error.code === 'missing_scope' || error.code === 'message_not_found' || error.code === 'not_in_channel')) return;
      throw error;
    });
  }

  /** The Slack user and workspace a link names, while it is unused and unexpired; reading it binds nothing. */
  linkOffer(token: string): SlackLinkOffer {
    const offer = this.vault.sql.exec<{ team_id: string; slack_user_id: string; name: string; expires_at: number }>('SELECT team_id, slack_user_id, name, expires_at FROM slack_link_offers WHERE token = ?', token).toArray()[0];
    if (offer === undefined || offer.expires_at <= Date.now()) throw new Error(LINK_SPENT);
    return { slackUserId: offer.slack_user_id, slackName: offer.name, teamName: this.teamName(offer.team_id), expiresAt: new Date(offer.expires_at).toISOString() };
  }

  /** Spends a link and links its Slack user to `principalId`. Refused when that Slack user is linked to another active
   * person, who must unlink it first. */
  confirmLink(principalId: string, token: string): SlackLinks {
    const offer = this.vault.sql.exec<{ team_id: string; slack_user_id: string; name: string; expires_at: number }>('DELETE FROM slack_link_offers WHERE token = ? RETURNING team_id, slack_user_id, name, expires_at', token).toArray()[0];
    if (offer === undefined || offer.expires_at <= Date.now()) throw new Error(LINK_SPENT);
    if (this.row()?.team_id !== offer.team_id) throw new Error('GitSpace is no longer installed in the Slack workspace this link is for');
    const holder = this.vault.sql.exec<{ principal_id: string }>('SELECT principal_id FROM slack_links WHERE slack_user_id = ?', offer.slack_user_id).toArray()[0];
    if (holder && holder.principal_id !== principalId && this.activePerson('principal_id = ?', holder.principal_id)) {
      throw new Error(`Slack user @${offer.name} is linked to someone else on this team; they must unlink it in GitSpace first`);
    }
    const team = this.teamName(offer.team_id);
    this.vault.sql.exec(`
      INSERT INTO slack_links(slack_user_id, team_id, team_name, name, principal_id, linked_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(slack_user_id) DO UPDATE SET team_id = excluded.team_id, team_name = excluded.team_name, name = excluded.name, principal_id = excluded.principal_id, linked_at = excluded.linked_at
    `, offer.slack_user_id, offer.team_id, team, offer.name, principalId, Date.now());
    this.vault.audit({ actor: principalId, action: 'slack.link', subject: null, detail: { slackUserId: offer.slack_user_id, name: offer.name, team } });
    return this.links(principalId);
  }

  /** `principalId`'s own Slack links, oldest first. */
  links(principalId: string): SlackLinks {
    return { links: this.vault.sql.exec<{ slack_user_id: string; name: string; team_name: string; linked_at: number }>('SELECT slack_user_id, name, team_name, linked_at FROM slack_links WHERE principal_id = ? ORDER BY linked_at', principalId).toArray()
      .map((row) => ({ slackUserId: row.slack_user_id, slackName: row.name, teamName: row.team_name, linkedAt: new Date(row.linked_at).toISOString() })) };
  }

  /** Removes one of `principalId`'s own links; the bot stops answering that Slack user as them at once. */
  unlink(principalId: string, slackUserId: string): SlackLinks {
    const removed = this.vault.sql.exec<{ name: string; team_name: string }>('DELETE FROM slack_links WHERE slack_user_id = ? AND principal_id = ? RETURNING name, team_name', slackUserId, principalId).toArray()[0];
    if (removed === undefined) throw new Error('You have no link to that Slack user');
    this.vault.audit({ actor: principalId, action: 'slack.unlink', subject: null, detail: { slackUserId, name: removed.name, team: removed.team_name } });
    return this.links(principalId);
  }

  /** The active person a principals row matches `where` for (`value` its one parameter), as a project viewer; a null
   * account role reads as Owner. */
  private activePerson(where: 'principal_id = ?' | 'lower(email) = ?', value: string): ProjectViewer | null {
    const person = this.vault.sql.exec<{ principal_id: string; account_role: string | null }>(
      `SELECT principal_id, account_role FROM principals WHERE ${where} AND kind = 'person' AND COALESCE(status, 'active') = 'active' ORDER BY created_at LIMIT 1`, value).toArray()[0];
    return person === undefined ? null : { principalId: person.principal_id, accountRole: AccountRoleSchema.parse(person.account_role ?? 'owner') };
  }

  /** A Slack user's name and confirmed email, from `users.info` at most once per SLACK_USER_TTL_MS. */
  private async slackUser(row: AppRow, slackUserId: string): Promise<{ name: string; email: string | null }> {
    const cached = this.vault.sql.exec<{ name: string; email: string | null; checked_at: number }>('SELECT name, email, checked_at FROM slack_users WHERE slack_user_id = ?', slackUserId).toArray()[0];
    if (cached && cached.checked_at > Date.now() - SLACK_USER_TTL_MS) return { name: cached.name, email: cached.email };
    const token = (await this.secrets(row)).botToken;
    if (token === null) throw new Error('Install the Slack app first');
    const { user } = await slackCall('users.info', `Bearer ${token}`, { user: slackUserId }, UserInfoSchema);
    const email = user.is_email_confirmed === true && user.deleted !== true && user.is_bot !== true ? user.profile.email?.trim().toLowerCase() || null : null;
    const name = user.profile.display_name || user.name;
    this.vault.sql.exec('INSERT INTO slack_users(slack_user_id, name, email, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT(slack_user_id) DO UPDATE SET name = excluded.name, email = excluded.email, checked_at = excluded.checked_at',
      slackUserId, name, email, Date.now());
    return { name, email };
  }

  /** The installed Slack workspace's name when it is `teamId`, else the id. */
  private teamName(teamId: string): string {
    const row = this.row();
    return row?.team_id === teamId ? row.team_name ?? teamId : teamId;
  }

  private async findChannel(token: string, name: string): Promise<z.infer<typeof ChannelPageSchema>['channels'][number] | null> {
    // Prefer users.conversations: it lists only channels the bot is already in, avoiding 20-page scans across large orgs.
    try {
      let cursor = '';
      for (let page = 0; page < CHANNEL_PAGES; page++) {
        const listed = await slackCall('users.conversations', `Bearer ${token}`,
          { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200', ...(cursor ? { cursor } : {}) }, ChannelPageSchema);
        const found = listed.channels.find((channel) => channel.name === name);
        if (found) return { ...found, is_member: true };
        cursor = listed.response_metadata?.next_cursor ?? '';
        if (!cursor) return null;
      }
      return null;
    } catch {
      // Fall back to conversations.list if users.conversations fails.
    }
    let cursor = '';
    for (let page = 0; page < CHANNEL_PAGES; page++) {
      const listed = await slackCall('conversations.list', `Bearer ${token}`,
        { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000', ...(cursor ? { cursor } : {}) }, ChannelPageSchema);
      const found = listed.channels.find((channel) => channel.name === name);
      if (found) return found;
      cursor = listed.response_metadata?.next_cursor ?? '';
      if (!cursor) return null;
    }
    return null;
  }

  private channels(): SlackChannelView[] {
    return this.vault.sql.exec<ChannelRow>('SELECT * FROM slack_channels ORDER BY name').toArray().map((row) => ({
      channelId: row.channel_id, name: row.name, projectIds: ProjectsSchema.parse(JSON.parse(row.projects_json)), kinds: KindsSchema.parse(JSON.parse(row.kinds_json)),
      ...(row.description ? { description: row.description } : {}),
      addedBy: row.added_by, addedAt: new Date(row.added_at).toISOString(),
    }));
  }

  /** A Do it button's value for `action`: the action as base64 JSON, a dot, and its HMAC-SHA256 (base64) under the
   * app's action key (minted and sealed on first use). Null when the app is not installed in `action.team` or the value would
   * pass Slack's limit. */
  async actionValue(action: SlackAction): Promise<string | null> {
    const row = this.row();
    if (!row?.team_id || row.team_id !== action.team) return null;
    const key = await this.actionKey(row);
    const body = credentialProtocolBase64.encode(new TextEncoder().encode(JSON.stringify(SlackActionSchema.parse(action))));
    const mac = credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(actionText(action)))));
    const value = `${body}.${mac}`;
    return value.length > ACTION_VALUE_CHARACTERS ? null : value;
  }

  /** The action a button's `value` carries when its MAC is the app's and it names the installed team; else null. Its
   * expiry is the caller's to check. */
  async verifyAction(value: string): Promise<SlackAction | null> {
    const row = this.row();
    const [body, mac, extra] = value.split('.');
    if (!row?.team_id || body === undefined || mac === undefined || extra !== undefined) return null;
    let action: SlackAction;
    try {
      const parsed = SlackActionSchema.safeParse(JSON.parse(new TextDecoder().decode(base64Bytes(body))));
      if (!parsed.success) return null;
      action = parsed.data;
    } catch { return null; }
    if (action.team !== row.team_id) return null;
    let macBytes: Uint8Array<ArrayBuffer>;
    try { macBytes = base64Bytes(mac); } catch { return null; }
    const signed = await crypto.subtle.verify('HMAC', await this.actionKey(row), macBytes, new TextEncoder().encode(actionText(action)));
    return signed ? action : null;
  }

  /** Posts `text` in `channel` under `threadTs` for everyone, as `slackUserId` shared it. */
  async share(input: { channel: string; threadTs: string; slackUserId: string; text: string }): Promise<void> {
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    await slackCall('chat.postMessage', `Bearer ${token}`,
      { channel: input.channel, thread_ts: input.threadTs, text: `<@${input.slackUserId}> shared GitSpace's answer:\n${input.text}`, unfurl_links: 'false' }, AnswerSchema);
  }

  /** Posts a public action confirmation in `channel` under `threadTs` so channel members see what GitSpace ran. */
  async announce(input: { channel: string; threadTs: string; text: string }): Promise<void> {
    const token = await this.botToken();
    if (token === null) return;
    await slackCall('chat.postMessage', `Bearer ${token}`,
      { channel: input.channel, thread_ts: input.threadTs, text: input.text, unfurl_links: 'false' }, AnswerSchema);
  }

  /** Keeps where a Do it click's confirmation `confirmationId` is told how it ended, until `expiresAt`. */
  rememberConfirmation(input: { confirmationId: string; channel: string; threadTs: string; slackUserId: string; ephemeral: boolean; expiresAt: number }): void {
    this.vault.sql.exec('DELETE FROM slack_action_confirmations WHERE expires_at <= ?', Date.now());
    this.vault.sql.exec('INSERT OR REPLACE INTO slack_action_confirmations(confirmation_id, channel_id, thread_ts, slack_user_id, ephemeral, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      input.confirmationId, input.channel, input.threadTs, input.slackUserId, input.ephemeral ? 1 : 0, input.expiresAt);
  }

  /** Tells `slackUserId` `text` about confirmation `confirmationId`: in the Slack thread its Do it click came from, else
   * in their direct messages with the bot. */
  async confirmationSettled(confirmationId: string, slackUserId: string, text: string): Promise<void> {
    const place = this.vault.sql.exec<{ channel_id: string; thread_ts: string; slack_user_id: string; ephemeral: number }>(
      'DELETE FROM slack_action_confirmations WHERE confirmation_id = ? AND slack_user_id = ? RETURNING channel_id, thread_ts, slack_user_id, ephemeral', confirmationId, slackUserId).toArray()[0];
    if (place === undefined) return this.notify(slackUserId, text);
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    const where = { channel: place.channel_id, thread_ts: place.thread_ts, text };
    if (place.ephemeral === 1) await slackCall('chat.postEphemeral', `Bearer ${token}`, { ...where, user: slackUserId }, AnswerSchema);
    else await slackCall('chat.postMessage', `Bearer ${token}`, where, AnswerSchema);
  }

  /** Layer A: subscribes `(channelId, threadTs)` to milestone updates for workspaces and/or PRs in `projectId` (72h TTL). */
  subscribeThread(input: { channelId: string; threadTs: string; projectId: string; workspaceIds?: readonly string[]; prNumbers?: readonly number[] }): void {
    if (input.channelId.startsWith('D')) return;
    const now = Date.now();
    const expiresAt = now + 72 * 60 * 60_000;
    this.vault.sql.exec('DELETE FROM slack_thread_subscriptions WHERE expires_at <= ?', now);
    for (const workspaceId of new Set(input.workspaceIds ?? [])) {
      if (!workspaceId) continue;
      this.vault.sql.exec(
        'INSERT INTO slack_thread_subscriptions(channel_id, thread_ts, project_id, workspace_id, pr_number, created_at, expires_at) VALUES (?, ?, ?, ?, 0, ?, ?) ON CONFLICT(channel_id, thread_ts, project_id, workspace_id, pr_number) DO UPDATE SET expires_at = excluded.expires_at',
        input.channelId, input.threadTs, input.projectId, workspaceId, now, expiresAt,
      );
    }
    for (const prNumber of new Set(input.prNumbers ?? [])) {
      if (!Number.isSafeInteger(prNumber) || prNumber <= 0) continue;
      this.vault.sql.exec(
        'INSERT INTO slack_thread_subscriptions(channel_id, thread_ts, project_id, workspace_id, pr_number, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(channel_id, thread_ts, project_id, workspace_id, pr_number) DO UPDATE SET expires_at = excluded.expires_at',
        input.channelId, input.threadTs, input.projectId, '', prNumber, now, expiresAt,
      );
    }
  }

  /** Rewrites the posts of the question under `baseKey` in `subs` as `text`, once each. */
  private async closeQuestionNotices(token: string, subs: readonly { channel_id: string; thread_ts: string }[], baseKey: string, text: string): Promise<number> {
    let rewritten = 0;
    for (const sub of subs) {
      const dedupKey = `${sub.channel_id}:${sub.thread_ts}:${baseKey}`;
      const ts = this.vault.sql.exec<{ message_ts: string | null }>('SELECT message_ts FROM slack_thread_notices WHERE dedup_key = ?', dedupKey).toArray()[0]?.message_ts;
      if (!ts) continue;
      this.vault.sql.exec('UPDATE slack_thread_notices SET message_ts = NULL WHERE dedup_key = ?', dedupKey);
      try {
        await slackCall('chat.update', `Bearer ${token}`, { channel: sub.channel_id, ts, text }, AnswerSchema);
        rewritten++;
      } catch (error) {
        console.error(JSON.stringify({ event: 'slack_thread_milestone_failed', channel: sub.channel_id, kind: 'question-closed', message: error instanceof Error ? error.message : String(error) }));
      }
    }
    return rewritten;
  }

  /** Layer A: posts one deduped milestone follow-up into every active Slack thread subscribed to the workspace or PR. */
  async notifyThreadMilestone(milestone: SlackThreadMilestone): Promise<number> {
    const now = Date.now();
    this.vault.sql.exec('DELETE FROM slack_thread_subscriptions WHERE expires_at <= ?', now);
    this.vault.sql.exec('DELETE FROM slack_thread_notices WHERE at <= ?', now - 7 * 24 * 60 * 60_000);
    const subs = milestone.kind === 'merged'
      ? this.vault.sql.exec<{ channel_id: string; thread_ts: string }>('SELECT DISTINCT channel_id, thread_ts FROM slack_thread_subscriptions WHERE project_id = ? AND pr_number = ?', milestone.projectId, milestone.number).toArray()
      : this.vault.sql.exec<{ channel_id: string; thread_ts: string }>('SELECT DISTINCT channel_id, thread_ts FROM slack_thread_subscriptions WHERE project_id = ? AND workspace_id = ?', milestone.projectId, milestone.workspaceId).toArray();
    if (subs.length === 0) return 0;
    const token = await this.botToken();
    if (token === null) return 0;
    const wsLink = (projectId: string, workspaceId: string, name: string) => {
      const url = new URL('/', this.vault.env.ACCOUNT_URL);
      url.searchParams.set('project', projectId);
      url.searchParams.set('workspace', workspaceId);
      return `<${escaped(url.href)}|${escaped(name)}>`;
    };
    let text: string;
    let baseKey: string;
    switch (milestone.kind) {
      case 'change-guide':
        baseKey = `guide:${milestone.workspaceId}:${milestone.revision}`;
        text = `Review Guide is ready for ${wsLink(milestone.projectId, milestone.workspaceId, milestone.workspaceName)}: *${escaped(milestone.title)}*`;
        break;
      case 'phase':
        baseKey = `phase:${milestone.workspaceId}:${milestone.to}`;
        text = `${wsLink(milestone.projectId, milestone.workspaceId, milestone.workspaceName)} moved into *${PHASE_LABEL[milestone.to]}*.`;
        break;
      case 'merged':
        baseKey = `merged:${milestone.projectId}:${milestone.number}`;
        text = `<https://github.com/${milestone.repository}/pull/${milestone.number}|${escaped(milestone.repository)}#${milestone.number}> merged.`;
        break;
      case 'question':
        baseKey = `question:${milestone.workspaceId}:${milestone.itemId}`;
        text = `${wsLink(milestone.projectId, milestone.workspaceId, milestone.workspaceName)} has a question for you: “${escaped(milestone.question.slice(0, 300))}”`;
        break;
      case 'question-closed':
        baseKey = `question:${milestone.workspaceId}:${milestone.itemId}`;
        text = `${wsLink(milestone.projectId, milestone.workspaceId, milestone.workspaceName)} ${milestone.as === 'replaced' ? 'replaced this question with a newer one' : 'withdrew this question'}, so it needs no answer: “${escaped(milestone.question.slice(0, 300))}”`;
        break;
    }
    if (milestone.kind === 'question-closed') return this.closeQuestionNotices(token, subs, baseKey, text);
    let posted = 0;
    for (const sub of subs) {
      const dedupKey = `${sub.channel_id}:${sub.thread_ts}:${baseKey}`;
      if (this.vault.sql.exec('SELECT 1 FROM slack_thread_notices WHERE dedup_key = ?', dedupKey).toArray().length > 0) continue;
      this.vault.sql.exec('INSERT OR REPLACE INTO slack_thread_notices(dedup_key, at) VALUES (?, ?)', dedupKey, now);
      try {
        const { ts } = await slackCall('chat.postMessage', `Bearer ${token}`, { channel: sub.channel_id, thread_ts: sub.thread_ts, text, unfurl_links: 'false' }, AnswerSchema.extend({ ts: z.string().optional() }));
        if (milestone.kind === 'question' && ts !== undefined) this.vault.sql.exec('UPDATE slack_thread_notices SET message_ts = ? WHERE dedup_key = ?', ts, dedupKey);
        posted++;
      } catch (error) {
        console.error(JSON.stringify({ event: 'slack_thread_milestone_failed', channel: sub.channel_id, kind: milestone.kind, message: error instanceof Error ? error.message : String(error) }));
      }
    }
    return posted;
  }

  /** Layer B/C: queues channel/thread activity for opted-in `chatter`/`pulse` channels with a 90s settle window (5m max). */
  queueChannelActivity(input: { teamId: string; channel: string; threadTs: string; ts: string; user: string; settleMs?: number; maxWaitMs?: number }): { queued: boolean; settleAt: number | null } {
    const row = this.row();
    if (!row?.team_id || row.team_id !== input.teamId || input.user === row.bot_user_id) return { queued: false, settleAt: null };
    const ch = this.channels().find((candidate) => candidate.channelId === input.channel);
    if (!ch || ch.projectIds.length === 0 || (!ch.kinds.includes('chatter') && !ch.kinds.includes('pulse'))) {
      return { queued: false, settleAt: null };
    }
    const now = Date.now();
    const settleMs = input.settleMs ?? 90_000;
    const maxWaitMs = input.maxWaitMs ?? 5 * 60_000;
    const existing = this.vault.sql.exec<{ first_at: number }>('SELECT first_at FROM slack_pulse_queue WHERE channel_id = ? AND thread_ts = ?', input.channel, input.threadTs).toArray()[0];
    const firstAt = existing?.first_at ?? now;
    const settleAt = Math.min(now + settleMs, firstAt + maxWaitMs);
    this.vault.sql.exec(
      'INSERT INTO slack_pulse_queue(channel_id, thread_ts, first_at, last_at, settle_at, last_msg_ts) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(channel_id, thread_ts) DO UPDATE SET last_at = excluded.last_at, settle_at = excluded.settle_at, last_msg_ts = excluded.last_msg_ts',
      input.channel, input.threadTs, firstAt, now, settleAt, input.ts,
    );
    return { queued: true, settleAt };
  }

  /** Earliest pending settle alarm across queued Slack channel threads, or null when idle. */
  nextPulseAlarm(): number | null {
    const row = this.vault.sql.exec<{ next: number | null }>('SELECT MIN(settle_at) AS next FROM slack_pulse_queue').toArray()[0];
    return row?.next ?? null;
  }

  /** Claims and returns every settled Slack thread ready for Chatter/Pulse evaluation at `now`. */
  duePulseThreads(now: number): DueSlackPulseThread[] {
    const rows = this.vault.sql.exec<{ channel_id: string; thread_ts: string; last_msg_ts: string }>(
      'DELETE FROM slack_pulse_queue WHERE settle_at <= ? RETURNING channel_id, thread_ts, last_msg_ts', now,
    ).toArray();
    if (rows.length === 0) return [];
    const byChannel = new Map(this.channels().map((ch) => [ch.channelId, ch]));
    const out: DueSlackPulseThread[] = [];
    for (const item of rows) {
      const ch = byChannel.get(item.channel_id);
      if (!ch || ch.projectIds.length === 0 || (!ch.kinds.includes('chatter') && !ch.kinds.includes('pulse'))) continue;
      const state = this.vault.sql.exec<{ last_checked_ts: string | null; last_posted_at: number; last_posted_hash: string | null }>(
        'SELECT last_checked_ts, last_posted_at, last_posted_hash FROM slack_pulse_state WHERE channel_id = ? AND thread_ts = ?', item.channel_id, item.thread_ts,
      ).toArray()[0];
      out.push({
        channelId: item.channel_id,
        threadTs: item.thread_ts,
        lastMsgTs: item.last_msg_ts,
        projectIds: ch.projectIds,
        kinds: ch.kinds,
        channelName: ch.name,
        lastCheckedTs: state?.last_checked_ts ?? null,
        lastPostedAt: state?.last_posted_at ?? 0,
        lastPostedHash: state?.last_posted_hash ?? null,
      });
    }
    return out;
  }

  /** Records that `(channelId, threadTs)` was evaluated through `checkedTs` (and optionally posted `postedHash`). */
  recordPulseOutcome(input: { channelId: string; threadTs: string; checkedTs: string; postedHash?: string | null; now?: number }): void {
    const now = input.now ?? Date.now();
    if (input.postedHash) {
      this.vault.sql.exec(
        'INSERT INTO slack_pulse_state(channel_id, thread_ts, last_checked_ts, last_posted_at, last_posted_hash) VALUES (?, ?, ?, ?, ?) ON CONFLICT(channel_id, thread_ts) DO UPDATE SET last_checked_ts = excluded.last_checked_ts, last_posted_at = excluded.last_posted_at, last_posted_hash = excluded.last_posted_hash',
        input.channelId, input.threadTs, input.checkedTs, now, input.postedHash,
      );
    } else {
      this.vault.sql.exec(
        'INSERT INTO slack_pulse_state(channel_id, thread_ts, last_checked_ts, last_posted_at, last_posted_hash) VALUES (?, ?, ?, 0, NULL) ON CONFLICT(channel_id, thread_ts) DO UPDATE SET last_checked_ts = excluded.last_checked_ts',
        input.channelId, input.threadTs, input.checkedTs,
      );
    }
  }

  /** Returns the linked active GitSpace person (with display name) for `slackUserId` in `teamId`, else null. */
  linkedUserInfo(teamId: string, slackUserId: string): { principalId: string; accountRole: 'owner' | 'admin' | 'member'; displayName: string } | null {
    const viewer = this.linkedPerson(teamId, slackUserId);
    if (viewer === null) return null;
    return { ...viewer, displayName: this.vault.personName(viewer.principalId) };
  }

  /** Installed Slack workspace team id, or null when not installed. */
  teamId(): string | null {
    return this.row()?.team_id ?? null;
  }
  private async actionKey(row: AppRow): Promise<CryptoKey> {
    const secrets = await this.secrets(row);
    let actionKey = secrets.actionKey;
    if (actionKey === undefined) {
      actionKey = credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32)));
      const revision = row.revision + 1;
      const sealed = await this.vault.seal(JSON.stringify({ ...secrets, actionKey } satisfies SlackSecrets), sealContext(revision));
      this.vault.sql.exec('UPDATE slack_app SET sealed_json = ?, revision = ? WHERE id = 1 AND revision = ?', sealed, revision, row.revision);
    }
    return crypto.subtle.importKey('raw', base64Bytes(actionKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  }

  private row(): AppRow | undefined {
    return this.vault.sql.exec<AppRow>('SELECT * FROM slack_app WHERE id = 1').toArray()[0];
  }

  private async secrets(row: AppRow): Promise<SlackSecrets> {
    return SecretsSchema.parse(JSON.parse(await this.vault.open(row.sealed_json, sealContext(row.revision))));
  }

  private async botToken(): Promise<string | null> {
    const row = this.row();
    return row?.team_id ? (await this.secrets(row)).botToken : null;
  }
}

/** Posts `post` through the vault; a failure is logged and never reaches the caller's own write. */
export async function slackPostBestEffort(env: Env, post: SlackPost): Promise<void> {
  await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).slackPost(post)).catch((error: unknown) => {
    console.error(JSON.stringify({ event: 'slack_post_failed', kind: post.kind, projectId: post.projectId, message: error instanceof Error ? error.message : String(error) }));
  });
}

/** Layer A: posts a milestone follow-up into any subscribed Slack threads; failures are logged and never block callers. */
export async function slackNotifyThreadMilestoneBestEffort(env: Env, milestone: SlackThreadMilestone): Promise<void> {
  await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).slackNotifyThreadMilestone(milestone)).catch((error: unknown) => {
    console.error(JSON.stringify({ event: 'slack_thread_milestone_failed', kind: milestone.kind, projectId: milestone.projectId, message: error instanceof Error ? error.message : String(error) }));
  });
}
/** What Slack sends `/slack/events`: its one-time check of the request URL, or an event of a workspace the app is in. */
const DeliverySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('url_verification'), challenge: z.string().max(512) }),
  z.object({ type: z.literal('event_callback'), team_id: z.string().min(1), event_id: z.string().min(1), event: z.unknown() }),
]);
/** The events answered: a mention, and a message in a direct message with the bot or in a group DM. Any other event,
 * and a message in a channel, is acknowledged and ignored. */
const MessageEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('app_mention'), user: z.string().min(1), channel: z.string().min(1), text: z.string(), ts: z.string().min(1),
    thread_ts: z.string().optional(), bot_id: z.string().optional(), subtype: z.string().optional(),
  }),
  z.object({
    type: z.literal('message'), channel_type: z.enum(['im', 'mpim', 'channel', 'group']), user: z.string().optional(), channel: z.string().min(1), text: z.string().optional(),
    ts: z.string().min(1), thread_ts: z.string().optional(), bot_id: z.string().optional(), subtype: z.string().optional(),
  }),
]);
/** Slack's Agents & AI Apps events: a person opened an assistant thread with the bot (a thread of their direct message
 * with it), or changed the channel it is about (`context.channel_id`, absent when it is about none). */
const AssistantThreadEventSchema = z.object({
  type: z.enum(SLACK_ASSISTANT_VIEW_EVENTS),
  assistant_thread: z.object({
    user_id: z.string().min(1), channel_id: z.string().min(1), thread_ts: z.string().min(1),
    context: z.object({ channel_id: z.string().min(1).optional() }).optional(),
  }),
});

/** `POST /slack/events`: answers Slack's URL check, and acknowledges a mention, a message or an assistant thread event
 * at once, handling it after the response (Slack retries an event not acknowledged within 3 seconds;
 * `answerSlackMessage` answers each message once, and an assistant thread event sets the same thing again). */
async function slackEvents(request: Request, env: Env): Promise<Response> {
  const headers = { 'cache-control': 'no-store' };
  const body = await readWebhookBody(request);
  if (!body) return new Response('Slack delivery is too large', { status: 413, headers });
  const verdict = await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).verifySlackEvent(body,
    request.headers.get('x-slack-request-timestamp') ?? '', request.headers.get('x-slack-signature') ?? ''));
  if (verdict === 'refused') return new Response('Slack delivery signature rejected', { status: 401, headers });
  if (verdict === 'stale') return new Response('Slack delivery is more than 5 minutes old', { status: 401, headers });
  const delivery = DeliverySchema.safeParse(JSON.parse(new TextDecoder().decode(body)));
  if (!delivery.success) return new Response(null, { status: 200, headers });
  if (delivery.data.type === 'url_verification') return Response.json({ challenge: delivery.data.challenge }, { headers });
  const callback = delivery.data;
  const event = MessageEventSchema.safeParse(callback.event);
  if (event.success) {
    const { channel, ts } = event.data;
    if (event.data.type === 'message' && (event.data.channel_type === 'channel' || event.data.channel_type === 'group')) {
      const { user, bot_id: botId, subtype, text = '', thread_ts: threadTs } = event.data;
      if (user && !botId && !subtype && text.trim() !== '') {
        waitUntil((async () => {
          const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
          const install = await vault.slackInstall(callback.team_id);
          // Direct @GitSpace mentions are already handled by `app_mention`; skip double-queuing them here.
          if (!install || user === install.botUserId || (install.botUserId && text.includes(`<@${install.botUserId}>`))) return;
          await vault.slackQueueChannelActivity({ teamId: callback.team_id, channel, threadTs: threadTs ?? ts, ts, user });
        })().catch((error: unknown) => {
          console.error(JSON.stringify({ event: 'slack_channel_activity_failed', channel, message: error instanceof Error ? error.message : String(error) }));
        }));
      }
    } else {
      const kind: SlackMessage['kind'] = event.data.type === 'app_mention' ? 'mention' : event.data.channel_type === 'im' ? 'im' : 'mpim';
      const message: SlackMessage = {
        eventId: callback.event_id, teamId: callback.team_id, kind,
        user: event.data.user ?? null, channel, text: event.data.text ?? '', ts, threadTs: event.data.thread_ts ?? null,
        botId: event.data.bot_id ?? null, subtype: event.data.subtype ?? null,
      };
      waitUntil(answerSlackMessage(env, message).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'slack_answer_failed', channel, message: error instanceof Error ? error.message : String(error) }));
      }));
    }
  }
  const thread = AssistantThreadEventSchema.safeParse(callback.event);
  if (thread.success) {
    const opened = thread.data.assistant_thread;
    const event: SlackAssistantThreadEvent = {
      teamId: delivery.data.team_id, kind: thread.data.type === 'assistant_thread_started' ? 'started' : 'context', user: opened.user_id,
      channel: opened.channel_id, threadTs: opened.thread_ts, contextChannel: opened.context?.channel_id ?? null,
    };
    waitUntil(slackAssistantThreadEvent(env, event).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'slack_assistant_thread_failed', channel: event.channel, message: error instanceof Error ? error.message : String(error) }));
    }));
  }
  return new Response(null, { status: 200, headers });
}

/** `GET /slack/oauth/callback`: Slack's redirect after the install, back to Settings › Slack with the outcome.
 * `POST /slack/events`: Slack's events (`slackEvents`). `POST /slack/interactivity`: button clicks (`slack-actions.ts`). */
export async function slackRoute(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (request.method === 'POST' && url.pathname === INTERACTIVITY_PATH) {
    const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
    return denied ?? slackInteractivity(request, env);
  }
  if (request.method === 'POST' && url.pathname === EVENTS_PATH) {
    const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
    return denied ?? slackEvents(request, env);
  }
  if (request.method !== 'GET' || url.pathname !== CALLBACK_PATH) return null;
  const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
  if (denied) return denied;
  const target = new URL('/settings', env.ACCOUNT_URL);
  target.searchParams.set('page', 'team-slack');
  try {
    const refused = url.searchParams.get('error');
    if (refused !== null) throw new Error(refused === 'access_denied' ? 'The install was cancelled in Slack.' : `Slack refused the install: ${refused}`);
    await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).completeSlackInstall(url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? ''));
    target.searchParams.set('slack', 'installed');
  } catch (error) {
    target.searchParams.set('slack', 'error');
    target.searchParams.set('message', (error instanceof Error ? error.message : String(error)).slice(0, 200));
  }
  return new Response(null, { status: 303, headers: { location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}
