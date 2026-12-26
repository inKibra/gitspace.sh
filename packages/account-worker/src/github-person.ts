// The GitHub token an agent command uses for one repository (TEAMS-DESIGN §11): its person's App user token where the
// App covers the repository, then their fine-grained token, each only when it reaches the repository, then the App's
// installation token, the team's, which is also the only one for a command no person started. A person who connected
// GitHub is refused a write the installation token would make where their own login can't write, so the App never
// pushes for someone GitHub would refuse. On a team machine, whose SSH key only fetches, a push to a GitHub origin the
// App does not cover goes as the workspace's holder (`holderRepositoryToken`).
import type { GitHubAttemptToken, GitHubRepositoryAccess, GitHubRepositoryToken } from '@gitspace/protocol/github';
import type { GitHubPersonToken } from './application.js';

/** The address GitHub gives every account, `<number>+<login>@users.noreply.github.com`, for the first of a person's
 * `tokens` GitHub still answers (`account` null: it does not). GitHub links a commit to the account by the number. */
export async function githubPrivateEmail(tokens: readonly GitHubPersonToken[], account: (token: GitHubPersonToken) => Promise<{ id: number; login: string } | null>): Promise<string> {
  for (const token of tokens) {
    const found = await account(token);
    if (found) return `${found.id}+${found.login}@users.noreply.github.com`;
  }
  throw new Error('GitHub no longer accepts your connection. Connect GitHub again under Settings › Profile.');
}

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

/** What a team machine's push to an origin the App does not cover reads. `acting`: the person of the command that
 * pushes; null for a command no person started; undefined for a push no command sent (a terminal's, or a process's).
 * `holders`: the workspace's handle holders, oldest hold first. */
export interface HolderTokenSources {
  repository: string;
  acting: string | null | undefined;
  holders: readonly string[];
  /** `principalId`'s usable tokens, App user token first. */
  tokens(principalId: string): Promise<GitHubPersonToken[]>;
  /** GitHub serves the repository to `token`. */
  reaches(token: GitHubPersonToken): Promise<boolean>;
}

/** The token a team machine pushes to `repository` with, an origin no installation of the App covers, where the team's
 * SSH key only fetches: the token of the acting person when they hold the workspace, else of its first holder, that
 * reaches the repository. An App user token reaches only repositories the App is installed on, so only a fine-grained
 * one can. Refused, naming why, for a command no person started, a workspace nobody holds, or a holder none of whose
 * tokens reaches it. */
export async function holderRepositoryToken(sources: HolderTokenSources): Promise<GitHubAttemptToken> {
  const owner = sources.repository.slice(0, sources.repository.indexOf('/'));
  const refused = (why: string) => new Error(`Pushing to github.com/${sources.repository} needs a person's credentials: ${why} Team machines' SSH key only fetches, and GitSpace's App is not installed on ${owner}.`);
  if (sources.acting === null) throw refused('no person started this turn.');
  const person = sources.acting !== undefined && sources.holders.includes(sources.acting) ? sources.acting : sources.holders[0];
  if (person === undefined) throw refused('nobody holds this workspace. Hold it with your GitHub connected under Settings › Profile.');
  const tokens = await sources.tokens(person);
  for (const token of tokens) {
    if (token.kind === 'app-user') continue;
    if (!await sources.reaches(token)) continue;
    return { token: token.token, expiresAt: new Date(token.expiresAt ?? Date.now() + UNDATED_TOKEN_MS).toISOString(), source: token.kind };
  }
  const who = tokens[0] === undefined ? 'The workspace\'s holder' : `@${tokens[0].login}, the workspace's holder,`;
  throw refused(`${who} has no fine-grained token that reaches it. Add one under Settings › Profile.`);
}
