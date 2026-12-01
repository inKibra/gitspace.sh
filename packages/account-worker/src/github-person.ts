// The GitHub token an agent command uses for one repository (TEAMS-DESIGN §11): its person's App user token where the
// App covers the repository, then their fine-grained token, each only when it reaches the repository, then the App's
// installation token, the team's, which is also the only one for a command no person started. A person who connected
// GitHub is refused a write the installation token would make where their own login can't write, so the App never
// pushes for someone GitHub would refuse.
import type { GitHubAttemptToken, GitHubRepositoryAccess, GitHubRepositoryToken } from '@gitspace/protocol/github';
import type { GitHubPersonToken } from './application.js';

/** A token GitHub names no expiry for is answered as valid this long, so a machine asks again within it. */
const UNDATED_TOKEN_MS = 60 * 60_000;

/** What the order reads, for one person and one repository. */
export interface PersonTokenSources {
  repository: string;
  access: GitHubRepositoryAccess;
  /** The person's usable tokens, App user token first. */
  tokens(): Promise<GitHubPersonToken[]>;
  /** An installation of the account's App covers the repository. */
  covered: boolean;
  /** GitHub serves the repository to `token`. */
  reaches(token: GitHubPersonToken): Promise<boolean>;
  /** `login` may push to the repository, read through the installation. */
  canWrite(login: string): Promise<boolean>;
  installation(access: GitHubRepositoryAccess): Promise<GitHubRepositoryToken>;
}

export async function personRepositoryToken(sources: PersonTokenSources): Promise<GitHubAttemptToken> {
  const tokens = await sources.tokens();
  for (const token of tokens) {
    if (token.kind === 'app-user' && !sources.covered) continue;
    if (!await sources.reaches(token)) continue;
    return { token: token.token, expiresAt: new Date(token.expiresAt ?? Date.now() + UNDATED_TOKEN_MS).toISOString(), source: token.kind };
  }
  const login = tokens[0]?.login;
  if (sources.access === 'write' && login !== undefined && sources.covered && !await sources.canWrite(login)) {
    throw new Error(`@${login} can't push to ${sources.repository} on GitHub, so GitSpace's App does not push for them`);
  }
  return { ...await sources.installation(sources.access), source: 'installation' };
}
