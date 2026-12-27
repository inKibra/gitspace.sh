// The rule on every secret (TEAMS-DESIGN §7, step 7): who may use it (account roles, and project roles per project;
// Owners count as Admins), whether only while holding the workspace, and how it reaches work. Approved scripts get it
// under every delivery; a cleared shell or browser autofill add to that; `sponsor` (a bot's own, step 10) gives it to
// scripts and bindings only once the bot's sponsor approves each use, which the account checks per use
// (`sponsorApprovalRefusal`, bots.ts); this rule answers the rest. MCP header bindings reach it through the implicit `connection`
// channel, never shown as a delivery. Pure data and functions: the cloud resolves and refuses with them and the web
// renders the same sentences.
import { z } from 'zod';
import { accountRoleName, type AccountRole } from './teams.js';

export const SECRET_SCOPES = ['team', 'project', 'personal'] as const;
/** `team`: scope id ''. `project`: the project id. `personal`: the owner's principal id. */
export type SecretScope = typeof SECRET_SCOPES[number];
/** A `value` is plain env, not secret: its rule names only who (Q-S7). A `login` seals a username and a password. */
export const SECRET_KINDS = ['value', 'secret', 'token', 'login'] as const;
export type SecretKind = typeof SECRET_KINDS[number];
/** Where a value goes: a script (lifecycle and approved scripts), an MCP header binding, the browser filling a sign-in
 * form, or a cleared shell. */
export const SECRET_CHANNELS = ['script', 'connection', 'autofill', 'shell'] as const;
export type SecretChannel = typeof SECRET_CHANNELS[number];

/** The longest cleared shell, in minutes: 12 hours. */
export const SHELL_MAX_MINUTES = 720;

/** `minutes` as people say it: “45 min”, “8 h”, “1 h 30 min”. */
export function lengthText(minutes: number): string {
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return [...hours > 0 ? [`${hours} h`] : [], ...rest > 0 ? [`${rest} min`] : []].join(' ');
}

const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/;
/** The longest a release before 12 hours reads: a longer `minutes` makes it refuse the whole rule. */
const SHELL_FORMER_MAX_MINUTES = 60;
/** `shell`: `minutes` is at most what a former release reads, and `longer` the whole time when it is more
 * (`shellDelivery` writes the two, `shellMinutes` reads them). A former release drops `longer`. */
export const DeliverySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scripts') }),
  z.object({ kind: z.literal('shell'), minutes: z.number().int().min(1).max(SHELL_FORMER_MAX_MINUTES), longer: z.number().int().min(SHELL_FORMER_MAX_MINUTES + 1).max(SHELL_MAX_MINUTES).optional() }),
  z.object({ kind: z.literal('autofill'), origins: z.array(z.string().regex(HOST)).min(1) }),
  z.object({ kind: z.literal('sponsor') }),
]);
export type Delivery = z.infer<typeof DeliverySchema>;
type ShellDelivery = Extract<Delivery, { kind: 'shell' }>;
/** The delivery of a cleared shell of at most `minutes`. */
export function shellDelivery(minutes: number): ShellDelivery {
  return minutes > SHELL_FORMER_MAX_MINUTES ? { kind: 'shell', minutes: SHELL_FORMER_MAX_MINUTES, longer: minutes } : { kind: 'shell', minutes };
}
/** The longest cleared shell `delivery` allows, in minutes. */
export const shellMinutes = (delivery: ShellDelivery): number => delivery.longer ?? delivery.minutes;
export type DeliveryKind = Delivery['kind'];
export const DELIVERY_KINDS: readonly DeliveryKind[] = ['scripts', 'shell', 'autofill', 'sponsor'];

export const SecretRuleSchema = z.object({
  /** Account roles that may use it anywhere it reaches. */
  accountRoles: z.array(z.enum(['owner', 'admin', 'member'])),
  /** Project roles per project. `applies`: kept from a legacy grant that turned off its project space or its workspaces
   * (Q-S3); absent means both. */
  projectRoles: z.array(z.object({
    projectId: z.string().min(1),
    roles: z.array(z.string().min(1)),
    applies: z.object({ base: z.boolean(), workspaces: z.boolean() }).optional(),
  })),
  /** Only while the user holds the workspace's handle: dropped on Let go, never a co-holder's turns (Q-S9). */
  whileHolding: z.boolean(),
  delivery: DeliverySchema,
  /** An Owner or Admin forbade the cleared shell for this secret. */
  shellForbidden: z.boolean(),
});
export type SecretRule = z.infer<typeof SecretRuleSchema>;

/** The secret a rule is on. `ownerKind`: whose own a personal secret is. */
export interface SecretSubject {
  readonly scope: SecretScope;
  readonly scopeId: string;
  readonly name: string;
  readonly kind: SecretKind;
  readonly ownerKind?: 'person' | 'bot';
}

/** Names for ids, as the caller resolves them. */
export interface SecretNames {
  person(principalId: string): string;
  project(projectId: string): string;
  projectRole(roleId: string): string;
}

/** A team or project secret, as the rule procedures name it. */
export type SecretRuleTarget =
  | { readonly scope: 'team'; readonly name: string }
  | { readonly scope: 'project'; readonly projectId: string; readonly name: string };
/** The secret `target` names. Team and project secrets are stored without a kind, so each is a `secret`. */
export function secretRuleSubject(target: SecretRuleTarget): SecretSubject {
  return { scope: target.scope, scopeId: target.scope === 'team' ? '' : target.projectId, name: target.name, kind: 'secret' };
}

/** A bot's own secret `name` (TEAMS-DESIGN §10): personal to `bot`, a token its turns' scripts get. */
export function botSecretSubject(bot: string, name: string): SecretSubject {
  return { scope: 'personal', scopeId: bot, name, kind: 'token', ownerKind: 'bot' };
}

/** `rule` with its cleared shell forbidden or allowed again: forbidding a secret delivered in a shell moves it to
 * approved scripts only; allowing it changes no delivery. */
export function withShellForbidden(rule: SecretRule, forbidden: boolean): SecretRule {
  if (!forbidden) return { ...rule, shellForbidden: false };
  return { ...rule, shellForbidden: true, delivery: rule.delivery.kind === 'shell' ? { kind: 'scripts' } : rule.delivery };
}

/** The rule a bot's own secret starts with: only while holding, only to approved scripts. */
export function botSecretRule(): SecretRule {
  return { accountRoles: [], projectRoles: [], whileHolding: true, delivery: { kind: 'scripts' }, shellForbidden: false };
}

/** The rule a value `projectId` asks each holder for starts with: for `holderRoles`, the project roles that may hold a
 * workspace, only while holding, in a 15-minute cleared shell. */
export function askRule(projectId: string, holderRoles: readonly string[]): SecretRule {
  return { accountRoles: [], projectRoles: [{ projectId, roles: [...holderRoles] }], whileHolding: true, delivery: shellDelivery(15), shellForbidden: false };
}

type RuleProject = SecretRule['projectRoles'][number];
/** Whether a rule's project entry reaches the project agent or the workspaces. One that reaches neither is a project the
 * secret is off in: it keeps who may use it there, for when it is turned on again. */
export function entryReaches({ applies }: RuleProject): boolean {
  return applies === undefined || applies.base || applies.workspaces;
}
/** Whether a team secret's rule names no role at all: nobody has limited who may use it, and it is on in no project. */
export function namesNoRole(rule: SecretRule): boolean {
  return rule.accountRoles.length === 0 && rule.projectRoles.every(({ roles }) => roles.length === 0);
}
/** `rule` with its team secret on in a project for the agents `place` says, or off there with neither. One nobody has
 * limited (`namesNoRole`) is for every role (`roleIds`) there. Any other lets nobody new use it: a project the rule has
 * roles for keeps them, and one it doesn't name gets the roles that may use it in every project it is on in. */
export function turnedOn(rule: SecretRule, projectId: string, place: { readonly base: boolean; readonly workspaces: boolean }, roleIds: readonly string[]): SecretRule {
  const current = rule.projectRoles.find((entry) => entry.projectId === projectId);
  if (current === undefined && !place.base && !place.workspaces) return rule;
  const reaching = rule.projectRoles.filter(entryReaches);
  const [first, ...others] = reaching.length > 0 ? reaching : rule.projectRoles;
  const roles = namesNoRole(rule) ? [...roleIds] : current?.roles ?? first?.roles.filter((role) => others.every((entry) => entry.roles.includes(role))) ?? [];
  const entry: RuleProject = place.base && place.workspaces ? { projectId, roles } : { projectId, roles, applies: { base: place.base, workspaces: place.workspaces } };
  return { ...rule, projectRoles: current === undefined ? [...rule.projectRoles, entry] : rule.projectRoles.map((candidate) => candidate === current ? entry : candidate) };
}

/** The rule of a secret with none stored, which nobody has limited: every role of each project it reaches (a team
 * secret's granted projects with their base/workspace flags, a project secret's own project), whoever holds, only to
 * scripts (and the implicit connection channel). A new secret has none. Computed; a grant stores a team secret's. */
export function legacyRule(secret: SecretSubject, reach: {
  readonly roleIds: readonly string[];
  readonly grants: ReadonlyArray<{ readonly projectId: string; readonly base: boolean; readonly workspaces: boolean }>;
}): SecretRule {
  const projectRoles = secret.scope === 'project' ? [{ projectId: secret.scopeId, roles: [...reach.roleIds] }]
    : secret.scope === 'team' ? reach.grants.map((grant) => grant.base && grant.workspaces
      ? { projectId: grant.projectId, roles: [...reach.roleIds] }
      : { projectId: grant.projectId, roles: [...reach.roleIds], applies: { base: grant.base, workspaces: grant.workspaces } })
    : [];
  return { accountRoles: [], projectRoles, whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false };
}

/** The deliveries a secret's rule may pick: a bot has no passkey, so never a shell, and only a bot's own waits for its
 * sponsor; only a login or a secret is filled by the browser. A value has no delivery. */
export function offeredDeliveries(secret: SecretSubject): readonly DeliveryKind[] {
  if (secret.kind === 'value') return [];
  const bot = secret.ownerKind === 'bot';
  return DELIVERY_KINDS.filter((kind) => kind === 'scripts'
    || (kind === 'sponsor' && bot)
    || (kind === 'shell' && !bot)
    || (kind === 'autofill' && (secret.kind === 'login' || secret.kind === 'secret')));
}

function deliveryNoun(kind: DeliveryKind): string {
  if (kind === 'scripts') return 'only to approved scripts';
  if (kind === 'shell') return 'once unlocked with a passkey';
  if (kind === 'autofill') return 'by browser autofill';
  return 'to scripts once its sponsor approves';
}

/** Why `rule` can't be set on `secret`, or null. */
export function ruleRefusal(secret: SecretSubject, rule: SecretRule): string | null {
  if (secret.scope !== 'personal' && rule.accountRoles.length === 0 && rule.projectRoles.every((entry) => entry.roles.length === 0)) {
    return `Pick at least one role: with none, nobody could use ${secret.name}`;
  }
  if (secret.kind === 'value') return null;
  const kind = rule.delivery.kind;
  if (offeredDeliveries(secret).includes(kind)) {
    return kind === 'shell' && rule.shellForbidden ? `Unlocking is forbidden for ${secret.name}: pick approved scripts, or allow unlocking again` : null;
  }
  if (kind === 'shell') return `A bot has no passkey, so it never unlocks ${secret.name}`;
  if (kind === 'sponsor') return `Only a bot’s own secret waits for its sponsor’s approval`;
  return `${secret.name} isn’t a login or a secret: the browser fills only a sign-in form`;
}

/** Why `next` widens `bound`, the project's rule for a value it asks each holder for, or null: a holder narrows the
 * rule for their own value and never widens it (fewer roles, holding once it's required, a shorter shell, fewer sites,
 * or only approved scripts; a forbidden shell stays forbidden). */
export function narrowRule(bound: SecretRule, next: SecretRule, projectId: string, names: SecretNames): string | null {
  const widened = `${names.project(projectId)}’s rule`;
  const extraAccount = next.accountRoles.find((role) => !bound.accountRoles.includes(role));
  if (extraAccount) return `${widened} doesn’t let ${plural(accountRoleName(extraAccount))} use it: you can narrow it, not widen it`;
  for (const entry of next.projectRoles) {
    const allowed = bound.projectRoles.find((candidate) => candidate.projectId === entry.projectId);
    const extra = entry.roles.find((role) => !(allowed?.roles.includes(role) ?? false));
    if (extra) return `${widened} doesn’t let ${plural(names.projectRole(extra))} in ${names.project(entry.projectId)} use it: you can narrow it, not widen it`;
    const reach = entry.applies ?? { base: true, workspaces: true };
    const most = allowed?.applies ?? { base: true, workspaces: true };
    if ((reach.base && !most.base) || (reach.workspaces && !most.workspaces)) return `${widened} doesn’t reach there: you can narrow it, not widen it`;
  }
  if (bound.whileHolding && !next.whileHolding) return `${widened} already requires holding the workspace`;
  if (bound.shellForbidden && !next.shellForbidden) return 'An Admin forbade unlocking it';
  const before = bound.delivery;
  const after = next.delivery;
  if (after.kind === 'scripts') return before.kind === 'sponsor' ? `${widened} gives it to scripts only once its sponsor approves each use` : null;
  if (after.kind === 'shell') {
    if (before.kind !== 'shell') return `${widened} doesn’t let it be unlocked: you can narrow it, not widen it`;
    return shellMinutes(after) > shellMinutes(before) ? `${widened} allows ${lengthText(shellMinutes(before))} at most: you can narrow it, not widen it` : null;
  }
  if (after.kind === 'autofill') {
    if (before.kind !== 'autofill') return `${widened} doesn’t have the browser fill it: you can narrow it, not widen it`;
    const outside = after.origins.find((origin) => !before.origins.includes(origin));
    return outside ? `${outside}: ${widened} fills it only on ${before.origins.join(', ')}. You can narrow it, not widen it` : null;
  }
  return before.kind === 'sponsor' ? null : `${widened} doesn’t wait for a sponsor: you can narrow it, not widen it`;
}

/** Who uses a secret: the person who started the turn (or the run, or bound the connection), as the cloud resolved
 * them. `projectRole`: their role id in the project of use, `lead` for an Owner, null when not a member. `device`:
 * what asked; only a browser opens a shell. */
export interface SecretActor {
  readonly principalId: string;
  readonly kind: 'person' | 'bot';
  readonly accountRole: AccountRole | null;
  readonly projectRole: string | null;
  readonly holding: boolean;
  readonly device: 'browser' | 'client' | 'machine';
}
/** One use: its channel, the project and place it is used in, the tab's host for autofill, the minutes asked for a
 * shell, and whether a connection is the team's (it has no holder). */
export type SecretUse =
  | { readonly channel: 'script'; readonly projectId: string; readonly place: 'base' | 'workspace' }
  | { readonly channel: 'connection'; readonly projectId: string; readonly place: 'base' | 'workspace'; readonly team: boolean }
  | { readonly channel: 'autofill'; readonly projectId: string; readonly place: 'base' | 'workspace'; readonly origin: string }
  | { readonly channel: 'shell'; readonly projectId: string; readonly place: 'base' | 'workspace'; readonly minutes: number };
/** Why a team server never takes a secret given only while holding (TEAMS-DESIGN §13). */
export const TEAM_SERVER_HOLDER = 'a team server has no holder: it runs for every project that turns it on';

/** The account roles an actor counts as: an Owner counts as an Admin. */
function countsAs(role: AccountRole | null): readonly AccountRole[] {
  if (role === null) return [];
  return role === 'owner' ? ['owner', 'admin'] : [role];
}
/** Whether a rule on a team's or a project's secret lets someone with these roles use it in `projectId`, wherever it
 * reaches there: one matching role is enough. */
export function ruleAdmits(rule: SecretRule, projectId: string, who: Pick<SecretActor, 'accountRole' | 'projectRole'>): boolean {
  const { projectRole } = who;
  return countsAs(who.accountRole).some((role) => rule.accountRoles.includes(role))
    || (projectRole !== null && rule.projectRoles.some((entry) => entry.projectId === projectId && entry.roles.includes(projectRole)));
}

function plural(name: string): string {
  return name.endsWith('s') ? name : `${name}s`;
}
function andList(names: readonly string[]): string {
  return names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
}

/** "Leads and Engineers in Crumb", "Owners and Admins", "Everyone on the team", "Only Maya", "Nobody". */
export function rolesLine(secret: SecretSubject, rule: SecretRule, names: SecretNames): string {
  if (secret.scope === 'personal') return `Only ${names.person(secret.scopeId)}`;
  const account = rule.accountRoles.filter((role) => role !== 'owner' || !rule.accountRoles.includes('admin'));
  const parts: string[] = [];
  if (account.includes('admin') && account.includes('member')) parts.push('Everyone on the team');
  else if (account.length) parts.push(andList(account.map((role) => role === 'admin' ? 'Owners and Admins' : plural(accountRoleName(role)))));
  for (const entry of rule.projectRoles) {
    if (entry.roles.length && entryReaches(entry)) parts.push(`${andList(entry.roles.map((role) => plural(names.projectRole(role))))} in ${names.project(entry.projectId)}`);
  }
  if (parts.length > 0) return parts.join(', ');
  return secret.scope === 'team' && namesNoRole(rule) ? 'Everyone in each project it is turned on in' : 'Nobody';
}
/** How it's delivered, in a few words. */
export function deliveryLine(delivery: Delivery): string {
  if (delivery.kind === 'scripts') return 'only to approved scripts';
  if (delivery.kind === 'shell') return `unlocked with a passkey for up to ${lengthText(shellMinutes(delivery))}`;
  if (delivery.kind === 'autofill') return `browser autofill on ${delivery.origins.join(', ')} (and approved scripts) · the agent never sees it`;
  return 'to approved scripts once its sponsor approves each use with a passkey';
}
/** The rule in one line: "Leads and Engineers in Crumb · only while holding · only to approved scripts". */
export function ruleLine(secret: SecretSubject, rule: SecretRule, names: SecretNames): string {
  return [
    rolesLine(secret, rule, names),
    rule.whileHolding ? 'only while holding' : 'whoever holds',
    secret.kind === 'value' ? 'plain env, not secret' : deliveryLine(rule.delivery),
  ].join(' · ');
}

/** Why `actor` may not use `secret` under `rule` for `use`, or null. Refusals name the actor's role and its level (account
 * or project). `subject`: the actor's name when they are not the reader ("Rina’s project role …"). */
export function secretRefusal(input: {
  readonly secret: SecretSubject;
  readonly rule: SecretRule;
  readonly actor: SecretActor;
  readonly use: SecretUse;
  readonly names: SecretNames;
  readonly subject?: string;
}): string | null {
  const { secret, rule, actor, use, names } = input;
  const your = input.subject === undefined ? 'Your' : `${input.subject}’s`;
  const who = input.subject ?? 'You';
  const project = names.project(use.projectId);
  if (secret.scope === 'personal') {
    if (actor.principalId !== secret.scopeId) return `Only ${names.person(secret.scopeId)} uses their own ${secret.name}`;
  } else {
    const byAccount = countsAs(actor.accountRole).some((role) => rule.accountRoles.includes(role));
    const entry = rule.projectRoles.find((candidate) => candidate.projectId === use.projectId);
    const byProject = entry !== undefined && actor.projectRole !== null && entry.roles.includes(actor.projectRole);
    if (!byAccount && !byProject) {
      const allows = `its rule allows ${rolesLine(secret, rule, names)}`;
      if (entry !== undefined) {
        return actor.projectRole === null ? `${who} ${input.subject === undefined ? 'aren’t' : 'isn’t'} a member of ${project}, so can’t use ${secret.name}: ${allows}`
          : `${your} project role in ${project} (${names.projectRole(actor.projectRole)}) can’t use ${secret.name}: ${allows}`;
      }
      return actor.accountRole === null ? `Not on this team, so can’t use ${secret.name}`
        : `${your} team role (${accountRoleName(actor.accountRole)}) can’t use ${secret.name}: ${allows}`;
    }
    if (!byAccount && entry?.applies && !(use.place === 'base' ? entry.applies.base : entry.applies.workspaces)) {
      return `${secret.name} doesn’t reach ${use.place === 'base' ? `${project}’s project space` : `${project}’s workspaces`}`;
    }
  }
  if (rule.whileHolding && use.channel === 'connection' && use.team) return `${secret.name}’s rule allows it only while holding the workspace, and ${TEAM_SERVER_HOLDER}`;
  if (rule.whileHolding && !actor.holding) return `${secret.name}’s rule allows it only while holding the workspace, and ${who === 'You' ? 'you don’t' : `${who} doesn’t`} hold it`;
  if (use.channel === 'connection' || use.channel === 'script') return null;
  if (secret.kind === 'value') return `${secret.name} is plain env, not a secret: it isn’t ${use.channel === 'shell' ? 'unlocked' : 'filled by the browser'}`;
  if (actor.kind === 'bot') return use.channel === 'shell' ? `A bot has no passkey, so it never unlocks ${secret.name}` : `A bot’s turns never have the browser fill ${secret.name}`;
  if (use.channel === 'autofill') {
    if (rule.delivery.kind !== 'autofill') return `${secret.name}’s rule delivers it ${deliveryNoun(rule.delivery.kind)}, not by browser autofill`;
    return rule.delivery.origins.includes(use.origin) ? null : `${secret.name}’s rule fills it only on ${rule.delivery.origins.join(', ')}, not ${use.origin}`;
  }
  if (rule.shellForbidden) return `An Admin forbade unlocking ${secret.name}`;
  if (rule.delivery.kind !== 'shell') return `${secret.name}’s rule delivers it ${deliveryNoun(rule.delivery.kind)}; it isn’t one to unlock`;
  if (actor.device !== 'browser') return `${secret.name} is unlocked only in the browser, with a passkey`;
  const most = shellMinutes(rule.delivery);
  if (use.minutes < 1 || use.minutes > most) return `${secret.name}’s rule lets it be unlocked for ${lengthText(most)} at most`;
  return null;
}
