// The team's Slack bot (TEAMS-DESIGN §7, step 13): one Slack app per account. An Admin creates it in Slack from the
// manifest `slackManifestUrl` fills in, pastes back its client id, client secret and signing secret (sealed in the
// vault), and installs it through Slack's OAuth v2; the callback stores the bot token, also sealed. Channels the bot is a
// member of are added with the projects and kinds of posts they receive. Each post is a sentence written here from
// GitSpace's own records: a phase move, a merged pull request, a failed automation run. No text an agent wrote is posted.
// Mentioned (`/slack/events`, signed with the signing secret and refused once older than five minutes), it answers the
// asker alone (`slack-answers.ts`). A Slack user is a person of the team by a link that person confirmed in GitSpace,
// else by the verified email Slack reports and the person's email; anyone else is sent a one-time link to confirm.
import { waitUntil } from 'cloudflare:workers';
import { z } from 'zod';
import { PHASE_LABEL, type WorkspacePhase } from '@gitspace/protocol-workspace';
import {
  SLACK_LINK_PARAM, SLACK_LINK_TTL_MS, SLACK_POST_KINDS, SlackChannelSetSchema, SlackCredentialsSchema, SlackPostKindSchema,
  type SlackChannelView, type SlackLinkOffer, type SlackLinks, type SlackState,
} from '@gitspace/protocol/slack';
import type { AuditChange } from '@gitspace/protocol/audit';
import { accountAccessResponse, activeAccount } from './account-access.js';
import { accountObject } from './account-objects.js';
import { base64url } from './github-api.js';
import { readWebhookBody } from './github-app.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { answerSlackMention, type SlackMention } from './slack-answers.js';

const SLACK_API = 'https://slack.com/api';
const CALLBACK_PATH = '/slack/oauth/callback';
const EVENTS_PATH = '/slack/events';
/** What the bot may do: post, see public and private channels to find one by name and whether it is a member, hear
 * when it is mentioned, and read a mentioning person's name and email to know who is asking. */
const BOT_SCOPES = ['chat:write', 'channels:read', 'groups:read', 'app_mentions:read', 'users:read', 'users:read.email'];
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
`;

const SecretsSchema = z.object({ clientSecret: z.string(), signingSecret: z.string(), botToken: z.string().nullable() }).strict();
type SlackSecrets = z.infer<typeof SecretsSchema>;
const AnswerSchema = z.object({ ok: z.boolean(), error: z.string().optional() });
const AccessSchema = z.object({ access_token: z.string().min(1), app_id: z.string().min(1), team: z.object({ id: z.string().min(1), name: z.string() }) });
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
  | { kind: 'phase'; projectId: string; workspace: string; to: WorkspacePhase }
  | { kind: 'merged'; projectId: string; repository: string; number: number }
  | { kind: 'failed'; projectId: string; automation: string };

/** Slack refused a call with `error` (its error code). */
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
function postText(post: SlackPost, project: string): string {
  const head = `*${escaped(project)}* · `;
  switch (post.kind) {
    case 'phase': return `${head}${escaped(post.workspace)} moved into ${PHASE_LABEL[post.to]}`;
    case 'merged': return `${head}<https://github.com/${post.repository}/pull/${post.number}|${escaped(post.repository)}#${post.number}> merged`;
    case 'failed': return `${head}automation “${escaped(post.automation)}” failed`;
  }
}

/** Slack's Create app page with GitSpace's manifest filled in: a bot named GitSpace with `BOT_SCOPES`, redirecting to
 * this account's OAuth callback, and sending its mentions to this account's `/slack/events`. */
export function slackManifestUrl(accountUrl: string): string {
  const manifest = {
    display_information: { name: 'GitSpace', description: 'Posts GitSpace project updates to the channels it is added to, and answers people who mention it with what they can see in GitSpace.' },
    features: { bot_user: { display_name: 'GitSpace', always_online: true } },
    oauth_config: { redirect_urls: [new URL(CALLBACK_PATH, accountUrl).href], scopes: { bot: BOT_SCOPES } },
    settings: {
      event_subscriptions: { request_url: new URL(EVENTS_PATH, accountUrl).href, bot_events: ['app_mention'] },
      org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false,
    },
  };
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

interface AppRow extends Record<string, SqlStorageValue> {
  client_id: string; sealed_json: string; revision: number; credentials_by: string; credentials_at: number;
  app_id: string | null; team_id: string | null; team_name: string | null; installed_by: string | null; installed_at: number | null;
}
interface ChannelRow extends Record<string, SqlStorageValue> {
  channel_id: string; name: string; projects_json: string; kinds_json: string; added_by: string; added_at: number;
}

/** What the vault lends the Slack app: its storage, sealing under the vault key, people's names and its audit log. */
export interface SlackVault {
  readonly sql: SqlStorage;
  readonly env: Env;
  seal(value: string, context: string): Promise<string>;
  open(sealed: string, context: string): Promise<string>;
  personName(principalId: string): string;
  audit(change: AuditChange): void;
}

const sealContext = (revision: number) => `slack-app\n${revision}`;
const KindsSchema = z.array(SlackPostKindSchema);
const ProjectsSchema = z.array(z.string());

/** The account's Slack app, kept in the credential vault's storage. */
export class SlackApp {
  constructor(private readonly vault: SlackVault) {}

  state(): SlackState {
    const row = this.row();
    const at = (ms: number) => new Date(ms).toISOString();
    return {
      manifestUrl: slackManifestUrl(this.vault.env.ACCOUNT_URL),
      app: row === undefined ? null : {
        clientId: row.client_id, credentialsBy: this.vault.personName(row.credentials_by), credentialsAt: at(row.credentials_at),
        installation: row.team_id === null || row.app_id === null || row.installed_by === null || row.installed_at === null ? null
          : { teamName: row.team_name ?? row.team_id, appId: row.app_id, installedBy: this.vault.personName(row.installed_by), installedAt: at(row.installed_at) },
      },
      channels: this.channels().map((channel): SlackChannelView => ({ ...channel, addedBy: this.vault.personName(channel.addedBy) })),
    };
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
    url.searchParams.set('scope', BOT_SCOPES.join(','));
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
    if (row === undefined) throw new Error('This account has no Slack app');
    const secrets = await this.secrets(row);
    const access = await slackCall('oauth.v2.access', `Basic ${btoa(`${row.client_id}:${secrets.clientSecret}`)}`,
      { code, redirect_uri: new URL(CALLBACK_PATH, this.vault.env.ACCOUNT_URL).href }, AccessSchema);
    const revision = row.revision + 1;
    const sealed = await this.vault.seal(JSON.stringify({ ...secrets, botToken: access.access_token } satisfies SlackSecrets), sealContext(revision));
    this.vault.sql.exec('UPDATE slack_app SET sealed_json = ?, revision = ?, app_id = ?, team_id = ?, team_name = ?, installed_by = ?, installed_at = ? WHERE id = 1',
      sealed, revision, access.app_id, access.team.id, access.team.name, started.principal_id, Date.now());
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
    for (const table of ['slack_app', 'slack_channels', 'slack_states', 'slack_users', 'slack_link_offers']) this.vault.sql.exec(`DELETE FROM ${table}`);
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
    this.vault.sql.exec(`
      INSERT INTO slack_channels(channel_id, name, projects_json, kinds_json, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET name = excluded.name, projects_json = excluded.projects_json, kinds_json = excluded.kinds_json
    `, channel.id, channel.name, JSON.stringify([...new Set(wanted.projectIds)]), JSON.stringify(SLACK_POST_KINDS.filter((kind) => wanted.kinds.includes(kind))), principalId, Date.now());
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
    const text = postText(post, project.name);
    const sent = await Promise.allSettled(channels.map((channel) => slackCall('chat.postMessage', `Bearer ${token}`, { channel: channel.channelId, text, unfurl_links: 'false' }, AnswerSchema)));
    sent.forEach((result, index) => {
      if (result.status === 'rejected') console.error(JSON.stringify({ event: 'slack_post_failed', channel: channels[index]?.channelId, kind: post.kind, message: result.reason instanceof Error ? result.reason.message : String(result.reason) }));
    });
    return sent.filter((result) => result.status === 'fulfilled').length;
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
    const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const now = Date.now();
    this.vault.sql.exec('DELETE FROM slack_link_offers WHERE expires_at <= ?', now);
    this.vault.sql.exec('INSERT INTO slack_link_offers(token, team_id, slack_user_id, name, expires_at) VALUES (?, ?, ?, ?, ?)', token, teamId, slackUserId, user.name, now + SLACK_LINK_TTL_MS);
    const linkUrl = new URL('/settings', this.vault.env.ACCOUNT_URL);
    linkUrl.searchParams.set('page', 'profile');
    linkUrl.searchParams.set(SLACK_LINK_PARAM, token);
    return { status: 'unmapped', email: user.email, linkUrl: linkUrl.href };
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

  /** Answers `user` in `channel`, under `threadTs` when given, with a message only they see. */
  async reply(input: { channel: string; user: string; threadTs: string | null; text: string }): Promise<void> {
    const token = await this.botToken();
    if (token === null) throw new Error('Install the Slack app first');
    await slackCall('chat.postEphemeral', `Bearer ${token}`,
      { channel: input.channel, user: input.user, text: input.text, ...(input.threadTs === null ? {} : { thread_ts: input.threadTs }) }, AnswerSchema);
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
      addedBy: row.added_by, addedAt: new Date(row.added_at).toISOString(),
    }));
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

/** What Slack sends `/slack/events`: its one-time check of the request URL, or an event of a workspace the app is in. */
const DeliverySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('url_verification'), challenge: z.string().max(512) }),
  z.object({ type: z.literal('event_callback'), team_id: z.string().min(1), event: z.unknown() }),
]);
const MentionSchema = z.object({ type: z.literal('app_mention'), user: z.string().min(1), channel: z.string().min(1), text: z.string(), ts: z.string().min(1), thread_ts: z.string().optional() });

/** `POST /slack/events`: answers Slack's URL check, and acknowledges a mention at once, answering it after the response
 * (Slack retries an event not acknowledged within 3 seconds; a retry is acknowledged and not answered again). */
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
  const mention = MentionSchema.safeParse(delivery.data.event);
  if (mention.success && request.headers.get('x-slack-retry-num') === null) {
    const { user, channel, text, ts, thread_ts: threadTs } = mention.data;
    const asked: SlackMention = { teamId: delivery.data.team_id, user, channel, text, ts, threadTs: threadTs ?? null };
    waitUntil(answerSlackMention(env, asked).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'slack_answer_failed', channel, message: error instanceof Error ? error.message : String(error) }));
    }));
  }
  return new Response(null, { status: 200, headers });
}

/** `GET /slack/oauth/callback`: Slack's redirect after the install, back to Settings › Plugins with the outcome.
 * `POST /slack/events`: Slack's events (`slackEvents`). */
export async function slackRoute(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (request.method === 'POST' && url.pathname === EVENTS_PATH) {
    const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
    return denied ?? slackEvents(request, env);
  }
  if (request.method !== 'GET' || url.pathname !== CALLBACK_PATH) return null;
  const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
  if (denied) return denied;
  const target = new URL('/settings', env.ACCOUNT_URL);
  target.searchParams.set('page', 'plugins');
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
