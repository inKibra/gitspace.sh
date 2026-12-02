// Rule-checked delivery of team and project secrets (TEAMS-DESIGN §7, step 7): to a script's env (`script`), to an
// MCP connection's header or env bindings (`connection`), to the browser filling a form (`autofill`) and to a command
// in a cleared shell (`shell`). Each value is checked against its secret's rule as it reads at delivery
// (`ProjectSecretsDO.materialize`, `shellValues`), and each one delivered writes a `secret.use` row naming its channel,
// never its value.
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { HANDLE_ENFORCED_PEOPLE } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { DeliveredSecret, DeliveryUse, SecretUser } from './project-secrets.js';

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
 * (`actor`, with the client and device it came through), where it goes, and what it is for (`script`: the lifecycle
 * phase or script; `connection`: the connection's label; `autofill`: the origin the tab shows). */
export type SecretDeliveryInput = {
  readonly principalId: string;
  readonly actor: { readonly principalId: string; readonly via: string | null; readonly deviceId: string | null };
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly names: readonly string[];
  readonly purpose: string;
} & Exclude<DeliveryUse, { readonly channel: 'shell' }>;

/** The values of `input.names` that reach the place, once every one passes its rule for `input.principalId`; a refusal
 * throws naming why. No names deliver nothing. A `secret.use` row is written per value delivered, best effort (Q-A6):
 * a row that cannot be written is logged and the delivery stands. */
export async function deliverSecrets(env: Env, accountId: string, input: SecretDeliveryInput): Promise<Record<string, string>> {
  if (input.names.length === 0) return {};
  const user = await secretUser(env, accountId, input);
  const use: DeliveryUse = input.channel === 'autofill' ? { channel: 'autofill', site: input.site } : input.channel === 'connection' ? { channel: 'connection', team: input.team } : { channel: 'script' };
  const delivered = await accountObject(env.PROJECT_SECRETS, accountId).materialize({ projectId: input.projectId, names: input.names, workspaceId: input.workspaceId, user, ...use });
  await recordUses(env, accountId, input, delivered);
  return Object.fromEntries(delivered.map((secret) => [secret.name, secret.value]));
}

/** The values of a command's cleared shells `ids` (`ProjectSecretsDO.shellValues`), for `principalId`, whose shells
 * they are, in `projectId`'s workspace `workspaceId` (the project's id: its project space), pulled by machine
 * `machineId` for the command it was sent as `attemptId`. A `secret.use` row per value names the shell channel. */
export async function deliverShellSecrets(env: Env, accountId: string, input: { principalId: string; machineId: string; projectId: string; workspaceId: string; ids: readonly string[]; attemptId: string }): Promise<Record<string, string>> {
  const place = input.workspaceId === input.projectId ? null : input.workspaceId;
  const user = await secretUser(env, accountId, { principalId: input.principalId, projectId: input.projectId, workspaceId: place });
  const delivered = await accountObject(env.PROJECT_SECRETS, accountId).shellValues({ projectId: input.projectId, workspaceId: input.workspaceId, ids: input.ids, user });
  await recordUses(env, accountId, { actor: { principalId: input.principalId, via: null, deviceId: input.machineId }, projectId: input.projectId, workspaceId: place, channel: 'shell', purpose: input.attemptId }, delivered);
  return Object.fromEntries(delivered.map((secret) => [secret.name, secret.value]));
}

/** The values of approved script run `runId`'s secrets (`ProjectSecretsDO.scriptRunValues`), for its person
 * `principalId` (null: no person's), in `projectId`'s workspace `workspaceId` (the project's id: its project space),
 * pulled by machine `machineId` for the dispatch it was sent as `attemptId`. A `secret.use` row per value names the
 * script channel and the script's name. */
export async function deliverScriptRunSecrets(env: Env, accountId: string, input: { runId: string; principalId: string | null; machineId: string; projectId: string; workspaceId: string; attemptId: string }): Promise<Record<string, string>> {
  const place = input.workspaceId === input.projectId ? null : input.workspaceId;
  const user = input.principalId === null ? null : await secretUser(env, accountId, { principalId: input.principalId, projectId: input.projectId, workspaceId: place });
  const run = await accountObject(env.PROJECT_SECRETS, accountId).scriptRunValues({ runId: input.runId, attemptId: input.attemptId, projectId: input.projectId, workspaceId: input.workspaceId, user });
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
