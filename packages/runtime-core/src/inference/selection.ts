import type { AnyModel } from '@earendil-works/pi-ai';
import type { CreditSettleRequest } from '@gitspace/protocol/credits';
import { MODEL_PROVIDER_NAMES, companyProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';
import { z } from 'zod';

const usageWindowSchema = z.object({ usedFraction: z.number().min(0).max(1), resetsAt: z.number().optional() });

const familyLimitSchema = z.object({ until: z.number(), label: z.string() });
export const credentialAccountSchema = z.object({
  id: z.string().min(1), provider: z.string().min(1), type: z.enum(['api_key', 'oauth']),
  revision: z.number().int().nonnegative(), expiresAt: z.number().nullable(),
  identity: z.string().nullable(), cooldownUntil: z.number().optional(),
  usage: usageWindowSchema.extend({ observedAt: z.number(), primary: usageWindowSchema.optional(), secondary: usageWindowSchema.optional(), scoped: z.record(z.string(), familyLimitSchema).optional() }).optional(),
  /** The models this account's provider lists for it; absent when the provider lists none, so it serves every model. */
  models: z.array(z.string()).optional(),
  /** How its owner knows the account: its email, else its identity. */
  label: z.string().optional(),
  /** How the provider refused this account's sign-in (`HTTP 401, authentication_error`): inference skips it until it is
   * signed in again or a token refresh succeeds. */
  signIn: z.string().optional(),
  /** The person whose own account this is (TEAMS-DESIGN §7), kept under `personal:<owner>`; absent for the profile's. */
  owner: z.string().optional(),
  /** What the owner's own accounts spent today (UTC), in USD, and their tokens: a subscription's requests cost nothing,
   * so tokens tell its owners apart. Only an owned account carries them. */
  spentToday: z.number().optional(),
  tokensToday: z.number().optional(),
});
export type CredentialAccount = z.infer<typeof credentialAccountSchema>;
export type ResolvedCredential = {
  id: string; provider: string; revision: number;
  credential: { type: 'api_key'; key: string } | { type: 'oauth'; access: string; expires: number; accountId?: string; email?: string; orgId?: string; baseUrl?: string; headers?: Record<string, string> };
};
/** A request the account could not serve: `until` is the provider's reset when its answer named one. `signIn`: the
 * provider refused the account's sign-in, `reason` says how; it stays out until it is signed in again. */
export type AccountFailure = { profileId: string; credentialId: string; kind: Exclude<AuthFailure, 'none'> | 'signIn'; until?: number; reason: string };
/** Who and where a request ran for (TEAMS-DESIGN §7): `principalId` started its turn (`system` for a turn no one
 * started), in `projectId`'s `workspaceId`. */
export type SpendAttribution = { principalId: string; projectId: string; workspaceId: string };
/** One request's spending on an account (a successful one's, or a GitSpace attempt's settled charge, marked up):
 * `profileId` is the profile it served, `input` counts cached prompt tokens too; `attribution` is absent for a request
 * outside a workspace turn. */
export type CredentialSpend = { profileId: string; credentialId: string; model: string; input: number; output: number; costUsd: number; attribution?: SpendAttribution };
export type VaultAccess = {
  /** The profile's accounts, `provider`'s only when named (a company's two may be named together), then the own accounts
   * of `people` that the profile lets pay (`providers.personal`). */
  list(profileId: string, provider?: string | readonly string[], people?: readonly string[]): Promise<readonly CredentialAccount[]>;
  /** A refused token refresh takes the account out until it is signed in again (`CredentialAccount.signIn`) and throws.
   * An owned account (`profileId` `personal:<owner>`) resolves only while its owner is one of `people`. */
  resolve(input: { profileId: string; credentialId: string; forceRefresh?: boolean; signal?: AbortSignal; people?: readonly string[] }): Promise<ResolvedCredential>;
  /** Takes the account out until `until` or a short backoff, or until it is signed in again (`until` Infinity); answers
   * its label and when it is usable again. */
  recordFailure(input: AccountFailure): Promise<{ label: string; until: number }>;
  /** Adds a request's spending to its account's day (`credential_spend`): a successful one's, and every GitSpace
   * attempt's charge as it was settled. */
  recordSpend(input: CredentialSpend): Promise<void>;
  /** The profile's source models (`ProfileCatalog`); `refresh` reads providers past their cache. */
  catalog(profileId: string, refresh?: boolean): Promise<Readonly<Record<string, readonly AnyModel[]>>>;
  /** The platform's credit ledger, for GitSpace attempts; a catalog without one runs no GitSpace model. */
  meter?: CreditMeter;
};
/** A GitSpace attempt's hold and charge on the platform's credit ledger (`@gitspace/protocol/credits`), under its ledger
 * id. `reserve` throws the refusal sentence when the attempt may not spend. `settle` keeps a settle the platform did not
 * take and sends it again until it does; it throws only when it could not keep it. */
export type CreditMeter = {
  reserve(hold: { id: string; model: string; amountMicros: number }): Promise<void>;
  settle(charge: CreditSettleRequest): Promise<void>;
};
/** Who may pay a request with their own accounts (TEAMS-DESIGN §7): `actor`, the person it runs as (null: the system);
 * `people`, the actor and the workspace's handle holders, none for the system; `sticky`, the owned account that last
 * paid for this workspace and model role. */
export type Payers = { actor: string | null; people: readonly string[]; sticky: string | null };
export function accountName(account: CredentialAccount): string {
  return account.label ?? `account ${account.id}`;
}
/** What a request says of `refused`, accounts whose sign-in the provider refused: it moved on to `next`. A person's own
 * account is named, not explained: only its owner is told how to sign it in again. */
export function refusedSignInNote(providerName: string, refused: readonly CredentialAccount[], next: CredentialAccount): string {
  return `${refused.map(account => account.owner === undefined ? `${providerName} account ${accountName(account)} was refused (${account.signIn}): sign it in again in Inference → Connections.` : `${providerName} account ${accountName(account)} is out: its owner was asked to sign it in again.`).join(' ')} GitSpace moved to ${accountName(next)}.`;
}
/** Why a request has no account left: each of `refused` had its sign-in refused. */
export function noAccountLeft(providerName: string, refused: readonly CredentialAccount[]): string {
  return `No ${providerName} account could be used: ${refused.map(account => `${accountName(account)} was refused (${account.signIn})`).join('; ')}. Sign ${refused.length === 1 ? 'it' : 'them'} in again in Inference → Connections.`;
}
/** The account that served a conversation's latest request, so a deferred response is fetched with it; `owner` names
 * a person's own account. */
export type CredentialPin = { credentialId: string; owner?: string };
export type CredentialPins = {
  read(provider: string): Promise<CredentialPin | null>;
  write(provider: string, pin: CredentialPin): Promise<void>;
};
export type AuthFailure = 'refresh' | 'rotate' | 'none';
/** Concurrency throttles are not evidence that another identity is usable. */
export function classifyAuthFailure(message: string, status?: number): AuthFailure {
  if (/concurren(?:t|cy)|too many (?:simultaneous|active) requests/iu.test(message)) return 'none';
  if (status === 429 || /usage.?limit|quota.?exceed|insufficient.?quota|credit.?balance|billing|account.{0,20}(?:disabled|suspended|deactivated)/iu.test(message)) return 'rotate';
  if (status === 403) return 'rotate';
  if (status === 401 || /invalid.{0,12}(?:token|api.?key)|unauthenticated|authentication.?error|token.{0,12}expir/iu.test(message)) return 'refresh';
  return 'none';
}

/** When the provider says a rejected account serves again: Anthropic's subscription reset when that limit rejected the
 * request, else Retry-After. Headers are lower-case, as pi and `fetch` report them. */
export function providerResetAt(headers: Readonly<Record<string, string>>, now: number): number | undefined {
  const unified = Number(headers['anthropic-ratelimit-unified-reset']);
  if (headers['anthropic-ratelimit-unified-status'] === 'rejected' && Number.isFinite(unified) && unified > 0) return unified * 1000;
  const milliseconds = Number(headers['retry-after-ms']);
  if (headers['retry-after-ms'] !== undefined && Number.isFinite(milliseconds)) return now + milliseconds;
  const after = headers['retry-after'];
  if (after === undefined) return undefined;
  const seconds = Number(after);
  const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(after);
  return Number.isFinite(at) ? at : undefined;
}

/** Mythos draws on Fable's usage allowance (Anthropic's plan limits). */
const SHARED_ALLOWANCE: Readonly<Record<string, string>> = { mythos: 'fable' };
/** When `account` can serve `modelId` again, and why it cannot now; null when it can. An account that does not list the
 * model never serves it (`until` Infinity). A used-up family limit counts when it names the model, its line
 * (`claude-<line>-…`) or the allowance the line shares. */
export function accountOut(account: CredentialAccount, modelId: string, now: number): { until: number; reason: string } | null {
  if (account.models && !account.models.includes(modelId)) return { until: Number.POSITIVE_INFINITY, reason: 'not offered to this account' };
  const id = modelId.toLowerCase();
  const line = /^claude-([a-z]+)-/u.exec(id)?.[1];
  const scopes = [id, ...(line ? [line, SHARED_ALLOWANCE[line] ?? line] : [])];
  let out: { until: number; reason: string } | null = (account.cooldownUntil ?? 0) > now ? { until: account.cooldownUntil ?? 0, reason: 'account out' } : null;
  for (const scope of scopes) {
    const limit = account.usage?.scoped?.[scope];
    if (limit && limit.until > now && limit.until > (out?.until ?? 0)) out = { until: limit.until, reason: `${limit.label} limit used up` };
  }
  return out;
}

/** Whether a profile's accounts can serve `modelId` now: `listed` false when none of them lists it; otherwise `out` is
 * null when one can, else the soonest any of them serves it again. An account whose sign-in the provider refused names
 * no such time: when only those are left, `out` is null and the request names the refusals. */
export function modelAvailability(accounts: readonly CredentialAccount[], provider: string, modelId: string, now: number): { listed: boolean; out: { until: number; reason: string } | null } {
  const outs = accounts.filter(account => account.provider === provider).map(account => ({ account, out: accountOut(account, modelId, now) }));
  if (!outs.some(({ out }) => out?.until !== Number.POSITIVE_INFINITY)) return { listed: false, out: null };
  const timed = outs.filter(({ account, out }) => !account.signIn && out?.until !== Number.POSITIVE_INFINITY).map(({ out }) => out);
  if (!timed.length || timed.some(out => out === null)) return { listed: true, out: null };
  return { listed: true, out: timed.reduce((soonest, out) => out && (!soonest || out.until < soonest.until) ? out : soonest, null) };
}

/** Usable accounts in the order to try them. People's own accounts come first (TEAMS-DESIGN §7, `payers`): the actor's
 * while one is usable, else the one that paid last (`sticky`), else the person who spent least today, then used fewest
 * tokens; an owner who is not one of `payers.people` (a holder who let go) never pays. Then the profile's accounts:
 * every conversation of a workspace starts on the same one (its prompt cache stays warm) and workspaces spread across
 * them; cooldowns and fresh usage still decide first. With `model`, only accounts that serve it now count
 * (`accountOut`). An account whose sign-in the provider refused never counts; `providerName` names the provider when
 * only those are left. `at`: the providers of `provider`'s company the request may use, in the order to use them, as one
 * pool: people's own accounts of any of them come first, then the profile's by provider. */
export async function orderedAccounts(options: { profileId: string; provider: string; at?: readonly string[]; providerName?: string; workspaceId: string; vault: VaultAccess; model?: string; now?: number; payers?: Payers }): Promise<readonly CredentialAccount[]> {
  const now = options.now ?? Date.now();
  const people = options.payers?.people ?? [], at = options.at ?? [options.provider], company = companyProvider(options.provider);
  const listed = (await options.vault.list(options.profileId, at.length === 1 ? at[0] : at, options.payers?.people))
    .filter(account => at.includes(account.provider) && (account.owner === undefined || people.includes(account.owner)));
  if (!listed.length) throw new Error(`Inference profile has no usable account for ${options.provider}`);
  const model = options.model;
  const all = model === undefined ? listed : listed.filter(account => accountOut(account, model, now)?.until !== Number.POSITIVE_INFINITY);
  if (!all.length) throw new Error(`No ${options.provider} account in this inference profile offers ${model}`);
  const signedIn = all.filter(account => !account.signIn);
  if (!signedIn.length) throw new Error(noAccountLeft(options.providerName ?? options.provider, all));
  const out = (account: CredentialAccount) => model !== undefined ? accountOut(account, model, now)?.until ?? null : (account.cooldownUntil ?? 0) > now ? account.cooldownUntil ?? 0 : null;
  const actor = options.payers?.actor ?? null, sticky = options.payers?.sticky ?? null;
  const place = (account: CredentialAccount) => at.indexOf(account.provider);
  const owned = all.filter(account => account.owner !== undefined && !account.signIn && out(account) === null).sort((left, right) =>
    Number(left.owner !== actor) - Number(right.owner !== actor) || Number(left.id !== sticky) - Number(right.id !== sticky) || (left.owner === right.owner ? place(left) - place(right) : 0)
    || (left.spentToday ?? 0) - (right.spentToday ?? 0) || (left.tokensToday ?? 0) - (right.tokensToday ?? 0));
  // The workspace's place is taken among all the profile's accounts, so another account's cooldown does not move it, and
  // by the company's name, as before its two providers were told apart, so a workspace stays on the account it was on.
  const team = all.filter(account => account.owner === undefined);
  let hash = 2166136261;
  for (const char of `${options.workspaceId}\0${company}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  const offset = team.length ? (hash >>> 0) % team.length : 0;
  const rotated = [...team.slice(offset), ...team.slice(0, offset)].filter(account => !account.signIn && out(account) === null);
  if (!rotated.length && !owned.length) {
    const note = model === undefined ? '' : await notUsedNote({ ...options, at, model, now });
    throw new Error(`Every ${note === '' ? company : options.provider} account in this inference profile${model === undefined ? '' : ` that offers ${model}`} is out until ${new Date(Math.min(...signedIn.map(account => out(account) ?? 0))).toUTCString()}${note && `.${note}`}`);
  }
  const window = (value: z.infer<typeof usageWindowSchema> | undefined) => value && (value.resetsAt === undefined || value.resetsAt > now) ? value : undefined;
  const drain = (value: z.infer<typeof usageWindowSchema> | undefined, duration: number) =>
    (1 - (value?.usedFraction ?? 0)) / (Math.max(60_000, Math.min(duration, value?.resetsAt === undefined ? duration : value.resetsAt - now)) / 3_600_000);
  const metric = (left: number, right: number) => {
    const difference = left - right;
    return Math.abs(difference) <= Math.max(1e-9, Math.max(Math.abs(left), Math.abs(right)) * 0.000001) ? 0 : difference;
  };
  // Preserve each reset window: long-window utilization must not trigger the
  // short-window hot guard, and secondary drain urgency precedes primary drain.
  const ranked = rotated.map(account => {
    const usage = account.usage && now - account.usage.observedAt < 5 * 60_000 ? account.usage : undefined;
    const primary = window(usage?.primary ?? (usage?.secondary ? undefined : usage));
    const secondary = window(usage?.secondary);
    return { account, measured: primary !== undefined || secondary !== undefined,
      primaryUsed: primary?.usedFraction ?? 0, secondaryUsed: secondary?.usedFraction ?? 0,
      primaryDrain: drain(primary, 5 * 3_600_000), secondaryDrain: drain(secondary, 7 * 24 * 3_600_000) };
  });
  ranked.sort((left, right) => {
    if (left.account.provider !== right.account.provider) return place(left.account) - place(right.account);
    const leftHot = left.primaryUsed >= 0.85, rightHot = right.primaryUsed >= 0.85;
    if (leftHot !== rightHot) return leftHot ? 1 : -1;
    // Missing usage never invalidates an account; measured cool accounts rank first.
    if (left.measured !== right.measured) return left.measured ? -1 : 1;
    return metric(right.secondaryDrain, left.secondaryDrain)
      || metric(left.secondaryUsed, right.secondaryUsed)
      || metric(right.primaryDrain, left.primaryDrain)
      || metric(left.primaryUsed, right.primaryUsed);
  });
  return [...owned, ...ranked.map(candidate => candidate.account)];
}
/** Why a request stopped although its company's other provider has an account that would serve it: nothing lets the
 * request use that one. Empty when there is none. */
export async function notUsedNote(options: { profileId: string; vault: VaultAccess; at: readonly string[]; model: string; now?: number; payers?: Payers }): Promise<string> {
  const now = options.now ?? Date.now(), [used] = options.at, other = used === undefined ? undefined : providersNamed(companyProvider(used)).find(provider => !options.at.includes(provider));
  if (used === undefined || other === undefined) return '';
  const people = options.payers?.people ?? [];
  const accounts = await options.vault.list(options.profileId, other, options.payers?.people).catch((): readonly CredentialAccount[] => []);
  if (!accounts.some(account => account.provider === other && (account.owner === undefined || people.includes(account.owner)) && !account.signIn && accountOut(account, options.model, now) === null)) return '';
  const name = (provider: string) => MODEL_PROVIDER_NAMES[provider] ?? provider;
  return ` The ${name(other)} is connected too, but only the ${name(used)} was chosen for this. To go on with both, choose the model on the ${name(other)} as what the role falls back to, in Settings › Inference.`;
}
