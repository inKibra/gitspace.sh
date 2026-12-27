// What GitHub lets people do, as joining with GitHub reads it: who is in an organization, and what each person can do in
// a repository. People, organizations and repositories are matched by GitHub's numbers. An answer that is missing, cut
// short or about someone else throws, so nobody gets in and nobody is taken out on it.
import { GitHubLoginSchema } from '@gitspace/protocol/github';
import type { RepositoryUse } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { GitHubApiError } from './github-api.js';

/** One GitHub REST read, or a GraphQL query, with a token already chosen. */
export interface GitHubRead {
  get<T>(path: string, schema: z.ZodType<T>): Promise<T>;
  query<T>(query: string, variables: Readonly<Record<string, unknown>>, schema: z.ZodType<T>): Promise<T>;
}
export interface GitHubPerson { id: number; login: string }

/** A login on GitHub as somebody typed it, with or without the @. */
export function typedLogin(typed: string): string {
  const login = typed.trim().replace(/^@/u, '');
  if (!GitHubLoginSchema.safeParse(login).success) throw new Error('A GitHub login has letters, digits and hyphens, at most 39');
  return login;
}

const PAGE_SIZE = 100;
/** 10,000 people. A longer list is refused, never cut. */
const PAGES = 100;
/** Names are looked up for this many people at most; the rest are shown by login. */
const NAME_PAGES = 5;

async function everyPage<T>(read: GitHubRead, path: string, schema: z.ZodType<T>): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= PAGES; page++) {
    const items = await read.get(`${path}${path.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`, z.array(schema));
    all.push(...items);
    if (items.length < PAGE_SIZE) return all;
  }
  throw new Error(`GitHub lists more than ${PAGE_SIZE * PAGES} people at ${path}`);
}

/** Everyone in `organization`, by number. An organization has an owner, so an empty list means GitSpace may not see it. */
export async function organizationMembers(read: GitHubRead, organization: string): Promise<Map<number, GitHubPerson>> {
  const members = await everyPage(read, `/orgs/${encodeURIComponent(organization)}/members`, z.object({ id: z.number().int().positive(), login: z.string().min(1) }));
  if (members.length === 0) throw new Error(`GitHub showed nobody in ${organization}`);
  return new Map(members.map((member) => [member.id, { id: member.id, login: member.login }]));
}

/** Everyone GitHub lists on the repository numbered `repository` and what each can do there. Somebody who can only read it
 * because it is public is not listed. */
export async function repositoryUses(read: GitHubRead, repository: number): Promise<Map<number, RepositoryUse>> {
  const people = await everyPage(read, `/repositories/${repository}/collaborators?affiliation=all`, z.object({
    id: z.number().int().positive(), permissions: z.object({ pull: z.boolean(), push: z.boolean(), maintain: z.boolean().optional(), admin: z.boolean() }),
  }));
  return new Map(people.map(({ id, permissions }) => [id, permissions.push || permissions.maintain === true || permissions.admin ? 'write' : permissions.pull ? 'read' : null]));
}

/** Who has the number `id` on GitHub now; null once the account is gone. */
export async function personNumbered(read: GitHubRead, id: number): Promise<GitHubPerson | null> {
  const person = await read.get(`/user/${id}`, z.object({ id: z.number().int().positive(), login: z.string().min(1) })).catch((error: unknown) => {
    if (error instanceof GitHubApiError && error.status === 404) return null;
    throw error;
  });
  if (person !== null && person.id !== id) throw new Error('GitHub answered for another account');
  return person;
}

/** Whether `person` is in the organization numbered `organization.id`; an invitation they have not taken up does not count. */
export async function isMember(read: GitHubRead, organization: { id: number; login: string }, person: GitHubPerson): Promise<boolean> {
  const membership = await read.get(`/orgs/${encodeURIComponent(organization.login)}/memberships/${encodeURIComponent(person.login)}`, z.object({
    state: z.string(), organization: z.object({ id: z.number() }), user: z.object({ id: z.number() }).nullable(),
  })).catch((error: unknown) => {
    if (error instanceof GitHubApiError && error.status === 404) return null;
    throw error;
  });
  if (membership === null) return false;
  // Either name changed hands between two answers.
  if (membership.organization.id !== organization.id || membership.user?.id !== person.id) throw new Error('GitHub answered for another account');
  return membership.state === 'active';
}

const SINGLE_SIGN_ON_QUERY = 'query($login: String!) { organization(login: $login) { samlIdentityProvider { id } } }';
/** Whether `organization` has its own sign-in (SAML), as far as GitHub tells: it names one to an App that may read who is
 * in the organization, and does not tell of an enterprise's. */
export async function hasSingleSignOn(read: GitHubRead, organization: string): Promise<boolean> {
  const answer = await read.query(SINGLE_SIGN_ON_QUERY, { login: organization }, z.object({ data: z.object({ organization: z.object({ samlIdentityProvider: z.object({ id: z.string() }).nullish() }).nullable() }) }));
  return Boolean(answer.data.organization?.samlIdentityProvider);
}

/** What `person` can do in the repository numbered `repository`. Anyone reads a public one, so only somebody GitHub lists on
 * it reads it here. One that is gone, or that GitSpace can't see any more, says nothing about anyone. */
export async function repositoryUse(read: GitHubRead, repository: number, person: GitHubPerson): Promise<RepositoryUse> {
  const login = encodeURIComponent(person.login);
  const missing = (error: unknown) => {
    if (error instanceof GitHubApiError && error.status === 404) return null;
    throw error;
  };
  const access = await read.get(`/repositories/${repository}/collaborators/${login}/permission`, z.object({ permission: z.string(), user: z.object({ id: z.number() }).nullable() })).catch(missing);
  if (access === null) await read.get(`/repositories/${repository}`, z.object({ id: z.literal(repository) }));
  if (access === null || access.permission === 'none') return null;
  if (access.user?.id !== person.id) throw new Error('GitHub answered for another account');
  if (access.permission === 'admin' || access.permission === 'write') return 'write';
  const listed = await read.get(`/repositories/${repository}/collaborators/${login}`, z.null()).then(() => true, (error: unknown) => missing(error) !== null);
  return listed ? 'read' : null;
}

const NAMES_QUERY = 'query($login: String!, $after: String) { organization(login: $login) { membersWithRole(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { databaseId name } } } }';
const NamesSchema = z.object({ data: z.object({ organization: z.object({ membersWithRole: z.object({
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(z.object({ databaseId: z.number().nullable(), name: z.string().nullable() }).nullable()),
}) }).nullable() }) });
/** The names people in `organization` show on GitHub, by number, as far as GitHub gives them: names only help to
 * recognize someone, so a failure leaves them out. */
export async function memberNames(read: GitHubRead, organization: string): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  try {
    let after: string | null = null;
    for (let page = 0; page < NAME_PAGES; page++) {
      const answer: z.infer<typeof NamesSchema> = await read.query(NAMES_QUERY, { login: organization, after }, NamesSchema);
      const people: NonNullable<z.infer<typeof NamesSchema>['data']['organization']>['membersWithRole'] | undefined = answer.data.organization?.membersWithRole;
      for (const person of people?.nodes ?? []) if (person?.databaseId && person.name?.trim()) names.set(person.databaseId, person.name.trim());
      if (!people?.pageInfo.hasNextPage) break;
      after = people.pageInfo.endCursor;
    }
  } catch (error) { console.error(JSON.stringify({ event: 'github_names_unread', organization, message: error instanceof Error ? error.message : String(error) })); }
  return names;
}
