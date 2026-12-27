// Rule-checked delivery of team and project secrets (TEAMS-DESIGN §7, step 7): to a script's env (`script`), to an
// MCP connection's header or env bindings (`connection`), to the browser filling a form (`autofill`) and to a command
// in a cleared shell (`shell`). Each value is checked against its secret's rule as it reads at delivery
// (`ProjectSecretsDO.materialize`, `shellValues`), and each one delivered writes a `secret.use` row naming its channel,
// never its value. A bot's own `sponsor`-delivered secret reaches a use only once its sponsor approved that use
// (TEAMS-DESIGN §10): the use asks (`askSponsor`), the sponsor gets a `bot-secret` Needs-you row, and the use is
// refused saying so until they decide. A person's own computer can read whatever reaches it and names whom it acts for
// itself, so its owner must pass each secret's rule too (`machineOwner`).
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import type { RuntimeScriptUnlocked } from '@gitspace/protocol-runtime/machine-controls';
import { SPONSOR_REQUEST_TTL_MS } from '@gitspace/protocol/bots';
import { HANDLE_ENFORCED_PEOPLE } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { DeliveredSecret, DeliveryUse, SecretUser, SponsoredUse } from './project-secrets.js';
import { onEitherRelease } from './release-worker.js';
import { oneOf, whoMay } from './whom-to-ask.js';

/** Who `principalId` is to the secrets of the account `accountId` in `projectId`'s `workspaceId` (null: its project
 * space): an active person's or bot's account role (a bot's is Member), their project role there and whether they hold
 * it. Anyone else has neither role, so every rule refuses them. The handle binds only while the account has
 * `HANDLE_ENFORCED_PEOPLE` active people (bots don't count), so a solo account's person counts as holding
 * (TEAMS-DESIGN §6). */
export async function secretUser(env: Env, accountId: string, input: { principalId: string; projectId: string; workspaceId: string | null }): Promise<SecretUser> {
  return secretUserAmong(env, accountId, await accountObject(env.CREDENTIALS, accountId).teamPeople(), input);
}

/** `secretUser` with the account's people already read, for checking several principals at once. */
export async function secretUserAmong(env: Env, accountId: string, people: readonly PersonView[], input: { principalId: string; projectId: string; workspaceId: string | null }): Promise<SecretUser> {
  const user = people.find((candidate) => candidate.principalId === input.principalId && candidate.status === 'active');
  const accountRole = user?.accountRole ?? null;
  const reach = await accountObject(env.USER_PROJECTS, accountId).secretReach({ ...input, accountRole });
  const solo = user?.kind === 'person' && people.filter((candidate) => candidate.kind === 'person' && candidate.status === 'active').length < HANDLE_ENFORCED_PEOPLE;
  return {
    actor: { principalId: input.principalId, kind: user?.kind ?? 'person', accountRole, projectRole: reach.projectRole, holding: reach.holding || solo, device: 'machine' },
    name: user?.displayName ?? user?.email ?? input.principalId,
    roleIds: reach.roleIds, projectName: reach.projectName, roleNames: reach.roleNames,
  };
}

/** One delivery: the person it is for (`principalId`, whose roles the rules check), who caused it for the audit row
 * (`actor`, with the client and device it came through), the principal whose own computer receives the values
 * (`machineOwner`; null for a team machine and for the cloud), where it goes, and what it is for (`script`: the
 * lifecycle phase or script; `connection`: the connection's label; `autofill`: the origin the tab shows). */
export type SecretDeliveryInput = {
  readonly principalId: string;
  readonly actor: { readonly principalId: string; readonly via: string | null; readonly deviceId: string | null };
  readonly machineOwner: string | null;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly names: readonly string[];
  readonly purpose: string;
} & Exclude<DeliveryUse, { readonly channel: 'shell' }>;

/** The values of `input.names` that reach the place, once every one passes its rule for `input.principalId`, and for
 * `input.machineOwner` when that is someone else; a refusal throws naming why. No names deliver nothing. A `secret.use`
 * row is written per value delivered, best effort (Q-A6): a row that cannot be written is logged and the delivery
 * stands. */
export async function deliverSecrets(env: Env, accountId: string, input: SecretDeliveryInput): Promise<Record<string, string>> {
  if (input.names.length === 0) return {};
  const people = await accountObject(env.CREDENTIALS, accountId).teamPeople();
  const [user, keeper] = await Promise.all([secretUserAmong(env, accountId, people, input), keeperAmong(env, accountId, people, input)]);
  const use: DeliveryUse = input.channel === 'autofill' ? { channel: 'autofill', site: input.site } : input.channel === 'connection' ? { channel: 'connection', team: input.team } : { channel: 'script' };
  // A command's or a binding's use is keyed by its place and purpose: the next such use reads the sponsor's approval.
  const sponsored: SponsoredUse = {
    runKey: `${input.channel}:${input.workspaceId ?? input.projectId}:${input.purpose}`,
    use: { kind: input.channel === 'connection' ? 'connection' : 'command', label: input.purpose || input.channel },
    sponsor: sponsorOf(people, input.principalId),
  };
  // A bot's own secret never reaches a computer that isn't the bot's, so its sponsor is not asked for one.
  if (user.actor.kind === 'bot' && keeper === null) {
    const waiting = await askSponsor(env, accountId, { projectId: input.projectId, workspaceId: input.workspaceId, names: input.names, user, sponsored, use });
    if (waiting !== null) throw new Error(waiting);
  }
  const delivered = await accountObject(env.PROJECT_SECRETS, accountId).materialize({ projectId: input.projectId, names: input.names, workspaceId: input.workspaceId, user, ...(keeper === null ? {} : { keeper }), sponsored, ...use });
  await recordUses(env, accountId, input, delivered);
  return Object.fromEntries(delivered.map((secret) => [secret.name, secret.value]));
}

/** Who must pass a secret's rule beside `principalId` because the values go to their own computer (`machineOwner`); null
 * on a team machine, in the cloud, and when the computer is `principalId`'s. */
async function keeperAmong(env: Env, accountId: string, people: readonly PersonView[], input: { principalId: string | null; machineOwner: string | null; projectId: string; workspaceId: string | null }): Promise<SecretUser | null> {
  const { machineOwner, projectId, workspaceId } = input;
  return machineOwner === null || machineOwner === input.principalId ? null : secretUserAmong(env, accountId, people, { principalId: machineOwner, projectId, workspaceId });
}

/** Bot `principalId`'s sponsor among `people`, null while it is blocked (and for a person, who has none). */
export function sponsorOf(people: readonly PersonView[], principalId: string): SponsoredUse['sponsor'] {
  return people.find((candidate) => candidate.principalId === principalId)?.bot?.sponsor ?? null;
}

/** Asks bot `user`'s sponsor to approve `sponsored`, a use of its own secrets among `names` (`ProjectSecretsDO.askSponsor`),
 * and raises a `bot-secret` Needs-you row for the sponsor for each request this opened. Null once every one is approved;
 * else the sentence the use is refused with. Throws when the bot is blocked, or the sponsor denied this use or let it
 * expire. */
export async function askSponsor(env: Env, accountId: string, input: { projectId: string; workspaceId: string | null; names: readonly string[]; user: SecretUser; sponsored: SponsoredUse; use: DeliveryUse }): Promise<string | null> {
  const wait = await accountObject(env.PROJECT_SECRETS, accountId).askSponsor({ projectId: input.projectId, names: input.names, workspaceId: input.workspaceId, user: input.user, sponsored: input.sponsored, ...input.use });
  if (wait === null) return null;
  const { sponsor } = input.sponsored;
  const raised = wait.requests.filter((entry) => entry.raised);
  if (sponsor !== null && raised.length > 0) {
    const workspace = input.workspaceId === null ? input.user.projectName
      : (await accountObject(env.PROJECT_AUTHORITY, `${accountId}:${input.projectId}`).getWorkspace(input.workspaceId))?.name ?? input.workspaceId;
    const vault = accountObject(env.CREDENTIALS, accountId);
    for (const { request } of raised) {
      await vault.raiseBotSecret({
        projectId: request.projectId, sponsor: sponsor.principalId,
        botSecret: { requestId: request.id, bot: request.ownerPrincipal, name: request.name, workspaceId: request.workspaceId, workspace, use: request.use, expiresAt: request.requestedAt + SPONSOR_REQUEST_TTL_MS },
      });
    }
  }
  return wait.refusal;
}

/** Unlocks login `name` with the values approved script run `runId` piped into `gitspace unlock` on machine `machineId`,
 * for the person it runs as (`ProjectSecretsDO.unlockFromRun`): one who holds the workspace and did something in that run
 * themselves, there or on a page its sign-in opened. A bot and a run nobody started unlock nothing, and neither does a run
 * on somebody else's own computer. The audit row names the script, never a value. */
export async function unlockFromScript(env: Env, accountId: string, input: { runId: string; principalId: string | null; machineId: string; machineOwner: string | null; projectId: string; workspaceId: string; attemptId: string; name: string; values: Readonly<Record<string, string>>; expiresAt: string }): Promise<RuntimeScriptUnlocked> {
  const { principalId, name } = input, place = input.workspaceId === input.projectId ? null : input.workspaceId;
  if (principalId === null) throw new Error(`Nobody started this run, so there is nobody to unlock ${name} for`);
  const vault = accountObject(env.CREDENTIALS, accountId);
  const people = await vault.teamPeople(), at = { principalId, projectId: input.projectId, workspaceId: place };
  const [user, keeper, signedIn] = await Promise.all([
    secretUserAmong(env, accountId, people, at), keeperAmong(env, accountId, people, { ...at, machineOwner: input.machineOwner }),
    vault.signedInBy({ machineId: input.machineId, workspaceId: input.workspaceId, source: { kind: 'command', attemptId: input.attemptId } }, principalId),
  ]);
  if (keeper !== null) throw new Error(`${name} would be ${user.name}’s own, so it isn’t unlocked from ${keeper.name}’s computer`);
  const { script, expiresAt, minutes } = await accountObject(env.PROJECT_SECRETS, accountId).unlockFromRun({
    runId: input.runId, attemptId: input.attemptId, projectId: input.projectId, workspaceId: input.workspaceId, name, values: input.values, expiresAt: input.expiresAt, user, signedIn,
  });
  await vault.appendAccountAudit({
    actor: principalId, via: null, viaDevice: input.machineId, action: 'secret.shell.open', subject: null, projectId: input.projectId, workspaceId: place,
    detail: { name, scope: 'script', minutes: String(minutes), script },
  });
  return { person: user.name, expiresAt };
}

/** The values of a command's cleared shells `ids` (`ProjectSecretsDO.shellValues`), for `principalId`, whose shells
 * they are, in `projectId`'s workspace `workspaceId` (the project's id: its project space), pulled by machine
 * `machineId` for the command it was sent as `attemptId`. On someone else's own computer its owner must pass each
 * secret's rule too (`machineOwner`). A `secret.use` row per value names the shell channel. */
export async function deliverShellSecrets(env: Env, accountId: string, input: { principalId: string; machineId: string; machineOwner: string | null; projectId: string; workspaceId: string; ids: readonly string[]; attemptId: string }): Promise<Record<string, string>> {
  const place = input.workspaceId === input.projectId ? null : input.workspaceId;
  const people = await accountObject(env.CREDENTIALS, accountId).teamPeople();
  const at = { ...input, workspaceId: place };
  const [user, keeper] = await Promise.all([secretUserAmong(env, accountId, people, at), keeperAmong(env, accountId, people, at)]);
  const delivered = await accountObject(env.PROJECT_SECRETS, accountId).shellValues({ projectId: input.projectId, workspaceId: input.workspaceId, ids: input.ids, user, ...(keeper === null ? {} : { keeper }) });
  // A login's variables are one use of it.
  const uses = [...new Map(delivered.map((secret) => [secret.login ?? secret.name, { ...secret, name: secret.login ?? secret.name }])).values()];
  await recordUses(env, accountId, { actor: { principalId: input.principalId, via: null, deviceId: input.machineId }, projectId: input.projectId, workspaceId: place, channel: 'shell', purpose: input.attemptId }, uses);
  return Object.fromEntries(delivered.map((secret) => [secret.name, secret.value]));
}

/** Whether each cleared shell `principalId` has open in `projectId` reaches their commands on machine `machineId` (null:
 * no machine yet) in its workspace `workspaceId` (`ProjectSecretsDO.shellsReach`); none when they have none open. */
export async function shellsReaching(env: Env, input: { principalId: string; projectId: string; workspaceId: string; machineId: string | null }): Promise<{ id: string; name: string; refused: string | null }[]> {
  const library = accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID);
  if ((await library.liveShells(input.projectId, input.principalId)).length === 0) return [];
  const at = { principalId: input.principalId, projectId: input.projectId, workspaceId: input.workspaceId === input.projectId ? null : input.workspaceId };
  const [people, machine] = await Promise.all([accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople(), input.machineId === null ? null : accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).machineEntry(input.machineId)]);
  const [user, keeper] = await Promise.all([secretUserAmong(env, env.ACCOUNT_ID, people, at), keeperAmong(env, env.ACCOUNT_ID, people, { ...at, machineOwner: machine?.owner ?? null })]);
  return onEitherRelease<{ id: string; name: string; refused: string | null }[]>(async () => library.shellsReach({ projectId: input.projectId, workspaceId: input.workspaceId, user, ...(keeper === null ? {} : { keeper }) }), () => []);
}

/** The values of approved script run `runId`'s secrets (`ProjectSecretsDO.scriptRunValues`), for its person
 * `principalId` (null: no person's), in `projectId`'s workspace `workspaceId` (the project's id: its project space),
 * pulled by machine `machineId` for the dispatch it was sent as `attemptId`. On someone else's own computer its owner
 * must pass each secret's rule too (`machineOwner`). A `secret.use` row per value names the script channel and the
 * script's name. */
export async function deliverScriptRunSecrets(env: Env, accountId: string, input: { runId: string; principalId: string | null; machineId: string; machineOwner: string | null; projectId: string; workspaceId: string; attemptId: string }): Promise<Record<string, string>> {
  const place = input.workspaceId === input.projectId ? null : input.workspaceId;
  const people = await accountObject(env.CREDENTIALS, accountId).teamPeople();
  const [user, keeper] = await Promise.all([
    input.principalId === null ? null : secretUserAmong(env, accountId, people, { principalId: input.principalId, projectId: input.projectId, workspaceId: place }),
    keeperAmong(env, accountId, people, { ...input, workspaceId: place }),
  ]);
  const library = accountObject(env.PROJECT_SECRETS, accountId);
  const at = { runId: input.runId, projectId: input.projectId, workspaceId: input.workspaceId };
  const run = await library.scriptRunValues({
    ...at, attemptId: input.attemptId, user, ...(keeper === null ? {} : { keeper }), sponsor: input.principalId === null ? null : sponsorOf(people, input.principalId),
  }).catch(async (error: unknown) => {
    // The agent reads the refusal: it says whom its person can ask to let them use the secret.
    const refused = user === null ? null : await onEitherRelease(async () => library.scriptRunRefusal({ ...at, user }), () => null);
    if (refused === null || !(error instanceof Error)) throw error;
    const names = await whoMay(env, accountId, people, { projectId: input.projectId, may: refused.scope === 'team' ? { account: 'account.credentials' } : { project: 'secrets.rules' }, except: input.principalId });
    throw new Error(`${error.message}. Tell them to ask ${oneOf(names)} to change who can use ${refused.name}`);
  });
  if (input.principalId !== null) {
    await recordUses(env, accountId, { actor: { principalId: input.principalId, via: null, deviceId: input.machineId }, projectId: input.projectId, workspaceId: place, channel: 'script', purpose: run.name }, run.delivered);
  }
  return Object.fromEntries(run.delivered.map((secret) => [secret.name, secret.value]));
}

/** A `secret.use` row per value delivered, its detail naming the channel and, under the channel's name, what it was for;
 * best effort (Q-A6): a row that cannot be written is logged and the delivery stands. Browser autofill records its use
 * only once the browser filled it (`autofillSecret`). */
export async function recordUses(env: Env, accountId: string, use: Pick<SecretDeliveryInput, 'actor' | 'projectId' | 'workspaceId' | 'purpose'> & { readonly channel: DeliveryUse['channel'] }, delivered: readonly DeliveredSecret[]): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, accountId);
  for (const secret of delivered) {
    try {
      await vault.appendAccountAudit({
        actor: use.actor.principalId, via: use.actor.via, viaDevice: use.actor.deviceId, action: 'secret.use', subject: null,
        projectId: use.projectId, workspaceId: use.workspaceId,
        detail: { name: secret.name, scope: secret.scope, channel: use.channel, [use.channel]: use.purpose },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit_append_failed', action: 'secret.use', name: secret.name, message: error instanceof Error ? error.message : String(error) }));
    }
  }
}
