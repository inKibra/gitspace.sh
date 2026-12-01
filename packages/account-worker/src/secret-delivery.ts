// Rule-checked delivery of team and project secrets (TEAMS-DESIGN §7, step 7): to a script's env (`script`) and to an
// MCP connection's header or env bindings (`connection`). Each value is checked against its secret's rule as it reads
// at delivery (`ProjectSecretsDO.materialize`), and each one delivered writes a `secret.use` row naming its channel,
// never its value.
import { HANDLE_ENFORCED_PEOPLE } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import type { DeliveryChannel, SecretUser } from './project-secrets.js';

/** Who `principalId` is to the secrets of the account `accountId` in `projectId`'s `workspaceId` (null: its project
 * space): an active person's account role, their project role there and whether they hold it. Anyone else has
 * neither role, so every rule refuses them. The handle binds only while the account has `HANDLE_ENFORCED_PEOPLE`
 * active people, so a solo account's person counts as holding (TEAMS-DESIGN §6). */
export async function secretUser(env: Env, accountId: string, input: { principalId: string; projectId: string; workspaceId: string | null }): Promise<SecretUser> {
  const people = await accountObject(env.CREDENTIALS, accountId).teamPeople();
  const person = people.find((candidate) => candidate.principalId === input.principalId && candidate.status === 'active');
  const accountRole = person?.accountRole ?? null;
  const reach = await accountObject(env.USER_PROJECTS, accountId).secretReach({ ...input, accountRole });
  const holding = reach.holding || (person !== undefined && people.filter((candidate) => candidate.status === 'active').length < HANDLE_ENFORCED_PEOPLE);
  return {
    actor: { principalId: input.principalId, kind: 'person', accountRole, projectRole: reach.projectRole, holding, device: 'machine' },
    name: person?.displayName ?? person?.email ?? input.principalId,
    roleIds: reach.roleIds, projectName: reach.projectName, roleNames: reach.roleNames,
  };
}

/** One delivery: the person it is for (`principalId`, whose roles the rules check), who caused it for the audit row
 * (`actor`, with the client and device it came through), where it goes, and what it is for (`script`: the lifecycle
 * phase or script; `connection`: the connection's label). */
export interface SecretDeliveryInput {
  readonly principalId: string;
  readonly actor: { readonly principalId: string; readonly via: string | null; readonly deviceId: string | null };
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly names: readonly string[];
  readonly channel: DeliveryChannel;
  readonly purpose: string;
}

/** The values of `input.names` that reach the place, once every one passes its rule for `input.principalId`; a refusal
 * throws naming why. No names deliver nothing. A `secret.use` row is written per value delivered, best effort (Q-A6):
 * a row that cannot be written is logged and the delivery stands. */
export async function deliverSecrets(env: Env, accountId: string, input: SecretDeliveryInput): Promise<Record<string, string>> {
  if (input.names.length === 0) return {};
  const user = await secretUser(env, accountId, input);
  const delivered = await accountObject(env.PROJECT_SECRETS, accountId).materialize({ projectId: input.projectId, names: input.names, workspaceId: input.workspaceId, user, channel: input.channel });
  const vault = accountObject(env.CREDENTIALS, accountId);
  for (const secret of delivered) {
    try {
      await vault.appendAccountAudit({
        actor: input.actor.principalId, via: input.actor.via, viaDevice: input.actor.deviceId, action: 'secret.use', subject: null,
        projectId: input.projectId, workspaceId: input.workspaceId,
        detail: { name: secret.name, scope: secret.scope, channel: input.channel, [input.channel]: input.purpose },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit_append_failed', action: 'secret.use', name: secret.name, message: error instanceof Error ? error.message : String(error) }));
    }
  }
  return Object.fromEntries(delivered.map((secret) => [secret.name, secret.value]));
}
