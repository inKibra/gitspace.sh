// Bots (TEAMS-DESIGN §10, step 10): principals an Admin or Owner creates and sponsors. A bot acts only over MCP, as
// itself: it has no passkey, so no browser device and never a cleared shell. Its account role is Member, its project
// roles are given like a person's, and its sponsor's name goes on its actions. When the sponsor leaves or loses Admin,
// its sign-ins are blocked (kept, refused) until an Admin or Owner takes it over, and expire 30 days after. Pure data
// and functions: the cloud enforces with them and the web renders the same sentences.
import { whyAccount, whyMembers, type AccountRole, type ProjectRole } from './teams.js';

/** The longest bot handle. */
export const BOT_HANDLE_MAX = 32;
/** A blocked bot's sign-ins expire this long after it was blocked. */
export const BLOCKED_SIGNIN_TTL_MS = 30 * 24 * 60 * 60_000;
/** Admins are warned a week before a blocked bot's sign-ins expire. */
export const BLOCKED_WARNING_MS = 23 * 24 * 60 * 60_000;
/** An unanswered sponsor request expires this long after it was made, and the step that needed it fails (Q-B10). */
export const SPONSOR_REQUEST_TTL_MS = 60 * 60_000;
/** An agent question in a workspace only bots hold goes to their sponsors at once, and to the project's Leads after
 * this long unanswered (Q-B5). */
export const BOT_QUESTION_ESCALATION_MS = 30 * 60_000;

/** Why `handle` can't name a new bot, or null: lowercase letters, digits and hyphens, starting with a letter and
 * ending in `-bot`, at most 32 characters, and not `taken`. */
export function botHandleRefusal(handle: string, taken: readonly string[]): string | null {
  if (!handle) return 'Give it a handle';
  if (!/^[a-z0-9-]+$/.test(handle)) return 'Lowercase letters, digits and hyphens only';
  if (!/^[a-z][a-z0-9-]*-bot$/.test(handle)) return 'Start with a letter and end in “-bot”, like release-bot';
  if (handle.length > BOT_HANDLE_MAX) return `At most ${BOT_HANDLE_MAX} characters`;
  if (taken.includes(handle)) return `${handle} is taken: pick another`;
  return null;
}

/** The handle a bot's name suggests: "Release bot" → "release-bot", "Deps" → "deps-bot"; '' for a name with no
 * letters or digits. */
export function handleFor(name: string): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!base) return '';
  return base.endsWith('-bot') ? base : `${base}-bot`;
}

/** A bot's commit email until someone edits its Git identity: `<handle>@bots.<account host>` (Q-B7). */
export function defaultBotEmail(handle: string, host: string): string {
  return `${handle}@bots.${host}`;
}

/** How a bot's actions read: "Release bot (sponsored by Theo)"; its name alone while it has no sponsor. */
export function botActorLabel(name: string, sponsor: string | null): string {
  return sponsor === null ? name : `${name} (sponsored by ${sponsor})`;
}

/** A bot as its rules read it. `sponsor`: null while blocked. */
export interface BotSubject {
  readonly name: string;
  readonly sponsor: { readonly principalId: string; readonly name: string } | null;
}

/** Null when `viewer` may manage `bot` (its settings pages, profile, roles and sign-ins), else why not. Owners and Admins
 * manage every bot, so its sponsor, who is one, manages it too; a Member manages none (Q-B9). */
export function whyManageBot(viewer: { readonly accountRole: AccountRole | null }, bot: BotSubject): string | null {
  if (whyAccount(viewer.accountRole, 'account.bots') === null) return null;
  return `Only ${bot.sponsor === null ? 'its sponsor' : `${bot.sponsor.name} (its sponsor)`}, Owners and Admins manage ${bot.name}`;
}

/** Someone picked as a bot's sponsor. */
export interface SponsorCandidate {
  readonly name: string;
  readonly kind: 'person' | 'bot' | 'system';
  readonly accountRole: AccountRole;
  readonly status: 'active' | 'invited';
}
/** Why `candidate` can't sponsor a bot, or null: a sponsor is a person who has joined, with account role Admin or Owner. */
export function sponsorRefusal(candidate: SponsorCandidate): string | null {
  if (candidate.kind !== 'person') return `A bot’s sponsor is a person: ${candidate.name} isn’t one`;
  if (candidate.status !== 'active') return `${candidate.name} hasn’t joined yet, so can’t sponsor a bot`;
  if (candidate.accountRole === 'member') return `A bot’s sponsor must be an Admin or Owner: ${candidate.name} is a Member`;
  return null;
}

/** Why a bot can't have account role `role`, or null: a bot's account role is Member, fixed. */
export function botAccountRoleRefusal(role: AccountRole): string | null {
  return role === 'member' ? null : 'A bot’s account role is Member, never more';
}

/** Whoever gives a bot project roles: their account role and their project role there (Lead for an Owner). */
export interface BotRoleEditor {
  readonly accountRole: AccountRole;
  readonly projectRole: ProjectRole | null;
}
/** Why `editor` can't give a bot `role` in `project`, or null: they manage the project's members (`whyMembers`) and
 * `role` allows nothing their own role there doesn't. */
export function botRoleRefusal(editor: BotRoleEditor, project: string, role: ProjectRole): string | null {
  const members = whyMembers(editor, project);
  if (members !== null) return members;
  const own = editor.projectRole;
  if (own === null || [...role.allowed].some((action) => !own.allowed.has(action))) {
    return `${role.name} is above your own project role in ${project}${own === null ? '' : ` (${own.name})`}: you give a bot roles within your own`;
  }
  return null;
}
/** Each of `roles` with why `editor` can't give it to a bot in `project` (null when they can). */
export function botRoleChoices(editor: BotRoleEditor, project: string, roles: readonly ProjectRole[]): ReadonlyArray<{ readonly role: ProjectRole; readonly refused: string | null }> {
  return roles.map((role) => ({ role, refused: botRoleRefusal(editor, project, role) }));
}

/** Why a bot was blocked: its sponsor left the team, or lost Admin. */
export type BotBlockReason = 'left' | 'lost Admin';
/** Whether a sponsor's account-role change blocks the bots they sponsor: removed → `left`, to Member → `lost Admin`. */
export function sponsorLapse(next: AccountRole | 'removed'): BotBlockReason | null {
  if (next === 'removed') return 'left';
  return next === 'member' ? 'lost Admin' : null;
}

/** Where a bot's sign-ins stand: `active` with a sponsor; `blocked` (kept, refused); `expiring` from 23 days after it
 * was blocked, when Admins are warned; `expired` 30 days after, when they are gone. */
export type BotSignInStage = 'active' | 'blocked' | 'expiring' | 'expired';
export function botSignInStage(blockedAt: number | null, now: number): BotSignInStage {
  if (blockedAt === null) return 'active';
  if (now - blockedAt >= BLOCKED_SIGNIN_TTL_MS) return 'expired';
  return now - blockedAt >= BLOCKED_WARNING_MS ? 'expiring' : 'blocked';
}

/** Legacy API clients (`gsk_` keys a browser minted before bots replaced them) are revoked this long after the account
 * first ran the release that stopped minting them, the same 30 days as a blocked bot's sign-ins. */
export const API_CLIENT_CUTOVER_MS = BLOCKED_SIGNIN_TTL_MS;
/** Why a new API client is refused. */
export const API_CLIENTS_ENDED = 'API clients can no longer be created: make a bot in Settings › People & roles and give it a client secret';
/** Where the legacy API clients stand, `cutoverAt` being the account's first run of that release: `working`;
 * `expiring` from 23 days, when Owners and Admins are warned; `revoked` from 30 days. */
export function apiClientCutoverStage(cutoverAt: number, now: number): 'working' | 'expiring' | 'revoked' {
  const stage = botSignInStage(cutoverAt, now);
  return stage === 'expired' ? 'revoked' : stage === 'expiring' ? 'expiring' : 'working';
}

/** The notice over a blocked bot's pages and in Admins' Needs you. `expires`: the date its sign-ins expire, in words. */
export function botBlockedSentence(bot: { readonly name: string; readonly formerSponsor: string; readonly reason: BotBlockReason; readonly expires: string }): string {
  return `${bot.name} is blocked: its sponsor ${bot.formerSponsor} ${bot.reason === 'left' ? 'left the team' : 'lost Admin'}. Its sign-ins are kept and refused; they expire ${bot.expires}, 30 days after it was blocked, unless an Admin or Owner takes it over.`;
}

/** Why a bot's sign-in is refused, or null: a blocked bot's sign-ins are refused until it is taken over. */
export function botSignInRefusal(bot: BotSubject): string | null {
  return bot.sponsor === null ? `${bot.name}’s sign-ins are blocked until an Admin or Owner takes it over` : null;
}

/** Why a bot can't use `device`, or null: a bot acts only over MCP, as an MCP client or with a client secret (Q-B1). */
export function botDeviceRefusal(device: 'browser' | 'client' | 'machine'): string | null {
  return device === 'client' ? null : 'A bot acts only over MCP: it has no passkey, so no browser, and no machine signs in as it';
}

/** Why a bot can't sign in to a provider subscription (Q-P9): a subscription is a person's, signed in as a human. */
export const BOT_SUBSCRIPTION_REFUSAL = 'A bot can’t use a subscription: give it its own API key';

/** A change to a bot's client secret. */
export type ClientSecretChange = 'create' | 'widen' | 'rotate' | 'narrow' | 'revoke';
/** Creating, widening or rotating a client secret takes the Admin's passkey; narrowing and revoking don't (Q-B8). */
export function clientSecretNeedsStepUp(change: ClientSecretChange): boolean {
  return change === 'create' || change === 'widen' || change === 'rotate';
}
/** Why someone with account role `role` can't create a client secret for a bot, or null: only Owners and Admins do. */
export function clientSecretRefusal(role: AccountRole | null): string | null {
  return whyAccount(role, 'account.bots') === null ? null : 'Only Owners and Admins create client secrets';
}

/** A bot's request that its sponsor approve one use of its own secret, for one lifecycle run (Q-B10). */
export interface SponsorRequest {
  readonly ownerPrincipal: string;
  readonly name: string;
  readonly runKey: string;
  readonly state: 'open' | 'approved' | 'denied' | 'expired';
  readonly requestedAt: number;
}
export type SponsorRequestState = SponsorRequest['state'];
/** A request's state at `now`: an open one is expired an hour after it was made. */
export function sponsorRequestState(request: SponsorRequest, now: number): SponsorRequestState {
  return request.state === 'open' && now - request.requestedAt >= SPONSOR_REQUEST_TTL_MS ? 'expired' : request.state;
}
/** Why the bot's secret `name` doesn't reach run `runKey`, or null when `request` approved this use: an approval covers
 * that one run only. `sponsor`: the sponsor's name. */
export function sponsorApprovalRefusal(input: {
  readonly request: SponsorRequest | null;
  readonly use: { readonly ownerPrincipal: string; readonly name: string; readonly runKey: string };
  readonly sponsor: string;
  readonly now: number;
}): string | null {
  const { request, use, sponsor } = input;
  if (request === null || request.ownerPrincipal !== use.ownerPrincipal || request.name !== use.name || request.runKey !== use.runKey) {
    return `${use.name} reaches this run only once ${sponsor} approves it with a passkey`;
  }
  const state = sponsorRequestState(request, input.now);
  if (state === 'open') return `${use.name} is waiting for ${sponsor}’s approval`;
  if (state === 'denied') return `${sponsor} denied ${use.name} for this run`;
  if (state === 'expired') return `${sponsor} didn’t approve ${use.name} within an hour, so this run goes without it`;
  return null;
}

/** Who an agent question in a workspace only bots hold goes to, `askedAt` to `now`: the bots' MCP sessions and their
 * sponsors at once, and the project's Leads after 30 minutes (Q-B5). */
export function botQuestionAudience(askedAt: number, now: number): ReadonlyArray<'session' | 'sponsor' | 'leads'> {
  return now - askedAt >= BOT_QUESTION_ESCALATION_MS ? ['session', 'sponsor', 'leads'] : ['session', 'sponsor'];
}

/** Who answers a request for a workspace's handle (Q11): its holders, with a bot holder's sponsor in the bot's place (a
 * bot acts only over MCP and answers no one). `sponsors`: each bot on the account to its sponsor, null while blocked;
 * a blocked bot has no one in its place. */
export function handleDeciders(holders: readonly string[], sponsors: ReadonlyMap<string, string | null>): string[] {
  return [...new Set(holders.flatMap((holder) => {
    if (!sponsors.has(holder)) return [holder];
    const sponsor = sponsors.get(holder);
    return sponsor ? [sponsor] : [];
  }))];
}
