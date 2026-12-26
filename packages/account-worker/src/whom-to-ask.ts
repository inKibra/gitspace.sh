// Whom an agent tells its person to ask when that person can't clear what it waits for (a script's secret, a browser
// site): the people who could, by name, as their roles read now. Bots never.
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { DEFAULT_PROJECT_ROLES, whyAccount, type AccountAction, type ProjectAction } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';

/** More than this and nobody in particular is asked. */
const NAMED = 3;

/** The people in `projectId` whose role there allows `project`, its Leads first, or (`account`) whose team role allows
 * that, without `except`; at most three, by name. */
export async function whoMay(env: Env, accountId: string, people: readonly PersonView[], input: { projectId: string; may: { readonly project: ProjectAction } | { readonly account: AccountAction }; except: string | null }): Promise<string[]> {
  const { may } = input;
  const index = accountObject(env.USER_PROJECTS, accountId);
  const found = await Promise.all(people.filter((person) => person.kind === 'person' && person.status === 'active' && person.principalId !== input.except).map(async (person) => {
    const name = person.displayName ?? person.email ?? person.principalId;
    if ('account' in may) return whyAccount(person.accountRole, may.account) === null ? [{ name, lead: false }] : [];
    const access = await index.projectAccess({ principalId: person.principalId, accountRole: person.accountRole }, input.projectId);
    return access.status === 'member' && access.role.allowed.includes(may.project) ? [{ name, lead: access.role.id === DEFAULT_PROJECT_ROLES.lead.id && person.accountRole !== 'owner' }] : [];
  }));
  return found.flat().sort((left, right) => Number(right.lead) - Number(left.lead)).slice(0, NAMED).map(({ name }) => name);
}

/** "Theo", "Theo or Maya", "Theo, Maya or Ines"; `nobody` when there is none. */
export function oneOf(names: readonly string[], nobody = 'an Owner of the team'): string {
  return names.length === 0 ? nobody : names.length === 1 ? names[0] ?? nobody : `${names.slice(0, -1).join(', ')} or ${names.at(-1) ?? ''}`;
}
