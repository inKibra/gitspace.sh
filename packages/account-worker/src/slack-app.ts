// The team's Slack bot (TEAMS-DESIGN §7, step 13): one Slack app per account. An Admin creates it in Slack from the
// manifest `slackManifestUrl` fills in, pastes back its client id, client secret and signing secret (sealed in the
// vault), and installs it through Slack's OAuth v2; the callback stores the bot token, also sealed. Channels the bot is a
// member of are added with the projects and kinds of posts they receive. Each post is a sentence written here from
// GitSpace's own records: a phase move, a merged pull request, a failed automation run. No text an agent wrote is posted.
import { z } from 'zod';
import { PHASE_LABEL, type WorkspacePhase } from '@gitspace/protocol-workspace';
import { SLACK_POST_KINDS, SlackChannelSetSchema, SlackCredentialsSchema, SlackPostKindSchema, type SlackChannelView, type SlackState } from '@gitspace/protocol/slack';
import { accountAccessResponse, activeAccount } from './account-access.js';
import { accountObject } from './account-objects.js';
import { base64url } from './github-api.js';
import { acrossRelease } from './release-worker.js';

const SLACK_API = 'https://slack.com/api';
const CALLBACK_PATH = '/slack/oauth/callback';
/** What the bot may do: post, and see public and private channels to find one by name and whether it is a member. */
const BOT_SCOPES = ['chat:write', 'channels:read', 'groups:read'];
const STATE_TTL_MS = 15 * 60_000;
/** `conversations.list` pages read to find a channel by name. */
const CHANNEL_PAGES = 20;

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
`;

const SecretsSchema = z.object({ clientSecret: z.string(), signingSecret: z.string(), botToken: z.string().nullable() }).strict();
type SlackSecrets = z.infer<typeof SecretsSchema>;
const AnswerSchema = z.object({ ok: z.boolean(), error: z.string().optional() });
const AccessSchema = z.object({ access_token: z.string().min(1), app_id: z.string().min(1), team: z.object({ id: z.string().min(1), name: z.string() }) });
const ChannelPageSchema = z.object({
  channels: z.array(z.object({ id: z.string(), name: z.string(), is_member: z.boolean().optional() })),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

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
function escaped(text: string): string {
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
 * this account's OAuth callback. */
export function slackManifestUrl(accountUrl: string): string {
  const manifest = {
    display_information: { name: 'GitSpace', description: 'Posts GitSpace project updates to the channels it is added to.' },
    features: { bot_user: { display_name: 'GitSpace', always_online: true } },
    oauth_config: { redirect_urls: [new URL(CALLBACK_PATH, accountUrl).href], scopes: { bot: BOT_SCOPES } },
    settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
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

/** What the vault lends the Slack app: its storage, sealing under the vault key, and people's names. */
export interface SlackVault {
  readonly sql: SqlStorage;
  readonly env: Env;
  seal(value: string, context: string): Promise<string>;
  open(sealed: string, context: string): Promise<string>;
  personName(principalId: string): string;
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

  /** Revokes the bot token in Slack, then forgets the app, its credentials and its channels. A token Slack no longer
   * knows counts as revoked. */
  async disconnect(): Promise<SlackState> {
    const row = this.row();
    const token = row === undefined ? null : (await this.secrets(row)).botToken;
    if (token !== null) {
      await slackCall('auth.revoke', `Bearer ${token}`, {}, AnswerSchema).catch((error: unknown) => {
        if (!(error instanceof SlackApiError && (error.code === 'invalid_auth' || error.code === 'token_revoked' || error.code === 'account_inactive'))) throw error;
      });
    }
    this.vault.sql.exec('DELETE FROM slack_app');
    this.vault.sql.exec('DELETE FROM slack_channels');
    this.vault.sql.exec('DELETE FROM slack_states');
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

/** `GET /slack/oauth/callback`: Slack's redirect after the install, back to Settings › Plugins with the outcome. */
export async function slackRoute(request: Request, env: Env, url: URL): Promise<Response | null> {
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
