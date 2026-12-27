import { accountObject } from './account-objects.js';
import { githubRepositoryOf, type GitHubRepositoryAccess } from '@gitspace/protocol/github';
import type { GitHttpAuth, OriginCredentials } from '@gitspace/runtime-workspace-do';

/** The remotes the cloud reads itself: HTTP(S). Only a machine reads any other, such as an SSH remote off GitHub
 * (`git@host:path`, `ssh://`): with the team's SSH key on a team machine, its owner's on someone's own computer. */
export const CLOUD_READ_REMOTE = /^https?:\/\//iu;

/** How the cloud reaches a project's origin. A repository an installation of the account's GitHub App covers is
 * reached only with an installation token for that repository; any other origin is read without credentials (a
 * private one then needs a machine whose SSH key reads it). Never one path, then the other. `remote` is the
 * address the cloud reads: the HTTPS root for any GitHub form, by the name GitHub has now for a renamed one, otherwise the
 * reference as stored (an SSH remote on another host stays SSH, which only a machine can read, `cloudRemote`).
 * `projectId`: the project whose origin it is, null for one no project has yet; its token is refused while the
 * repository's name is another's (`github-repositories.ts`). */
export type OriginAccess =
  | { kind: 'github-app'; repository: string; remote: string; auth(access: GitHubRepositoryAccess): Promise<GitHttpAuth> }
  | { kind: 'public'; remote: string };

export async function originAccess(env: Env, reference: string, projectId: string | null): Promise<OriginAccess> {
  const repository = githubRepositoryOf(reference);
  if (repository === null) return { kind: 'public', remote: reference.trim() };
  const github = accountObject(env.GITHUB_APP, env.ACCOUNT_ID);
  const name = await github.coveredName(repository, projectId);
  if (name === null) return { kind: 'public', remote: `https://github.com/${repository}.git` };
  return {
    kind: 'github-app', repository, remote: `https://github.com/${name}.git`,
    async auth(access) {
      const issued = await github.repositoryToken(repository, access, projectId);
      return { kind: 'basic', username: 'x-access-token', password: issued.token };
    },
  };
}

/** Read credentials for an origin, issued only once it is contacted; a public origin is read without any. */
export function originReadCredentials(access: OriginAccess): OriginCredentials {
  return access.kind === 'github-app' ? () => access.auth('read') : null;
}

/** The cloud cannot read this origin: a private repository no installation covers, or an SSH origin off GitHub. Only a
 * machine whose SSH key reads it does. */
export class OriginNeedsMachineError extends Error {
  constructor(reference: string) {
    super(`GitSpace reads ${reference} only through a machine, with that machine's SSH key: Check origin and Update base on the project page go through the machine attached to its base workspace.${githubRepositoryOf(reference) === null ? '' : " Install the team's GitHub App on it to read it from the cloud."}`);
    this.name = 'OriginNeedsMachineError';
  }
}

/** The address the cloud reads an origin at. One only a machine reads is refused (`OriginNeedsMachineError`). */
export function cloudRemote(access: OriginAccess, reference: string): string {
  if (!CLOUD_READ_REMOTE.test(access.remote)) throw new OriginNeedsMachineError(reference);
  return access.remote;
}
