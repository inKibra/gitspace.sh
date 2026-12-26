import { describe, expect, it } from 'vitest';
import type { GitHubRepositoryAccess } from '@gitspace/protocol/github';
import type { GitHubPersonToken } from '../src/application.js';
import { githubPrivateEmail, holderRepositoryToken, personRepositoryToken } from '../src/github-person.js';

const installation = { token: 'ghs_installation', expiresAt: '2099-01-01T00:00:00.000Z' };
const appUser: GitHubPersonToken = { kind: 'app-user', login: 'ada-lane', token: 'ghu_ada', expiresAt: Date.parse('2099-01-02T00:00:00.000Z') };
const fineGrained: GitHubPersonToken = { kind: 'fine-grained', login: 'ada-lane', token: 'github_pat_ada', expiresAt: Date.parse('2099-01-03T00:00:00.000Z') };

/** The order for one person on `acme-labs/widgets`: `reaching` are the tokens GitHub serves it to; `asked` records what
 * GitHub was asked. */
async function resolve(input: { tokens: GitHubPersonToken[]; covered?: boolean; reaching?: string[]; writer?: boolean; access?: GitHubRepositoryAccess }) {
  const asked: string[] = [];
  const answer = personRepositoryToken({
    repository: 'acme-labs/widgets', access: input.access ?? 'read', covered: input.covered ?? true,
    tokens: async () => input.tokens,
    reaches: async (token) => { asked.push(`reaches ${token.kind}`); return (input.reaching ?? []).includes(token.kind); },
    canWrite: async (login) => { asked.push(`canWrite ${login}`); return input.writer ?? true; },
    installation: async (access) => { asked.push(`installation ${access}`); return installation; },
  });
  return { answer: await answer.then(token => token, (error: unknown) => error instanceof Error ? error.message : String(error)), asked };
}

describe('the token a person\'s agent command uses', () => {
  it('takes the App user token, then the fine-grained token, then the installation token', async () => {
    expect(await resolve({ tokens: [appUser, fineGrained], reaching: ['app-user', 'fine-grained'] })).toEqual({
      answer: { token: 'ghu_ada', expiresAt: '2099-01-02T00:00:00.000Z', source: 'app-user' }, asked: ['reaches app-user'],
    });
    // The App user token does not reach the repository (no access, or revoked): the fine-grained one does.
    expect(await resolve({ tokens: [appUser, fineGrained], reaching: ['fine-grained'] })).toEqual({
      answer: { token: 'github_pat_ada', expiresAt: '2099-01-03T00:00:00.000Z', source: 'fine-grained' }, asked: ['reaches app-user', 'reaches fine-grained'],
    });
    // Where the App is not installed its user token reaches nothing, so GitHub is not asked about it.
    expect(await resolve({ tokens: [appUser, fineGrained], covered: false, reaching: ['app-user', 'fine-grained'] })).toEqual({
      answer: { token: 'github_pat_ada', expiresAt: '2099-01-03T00:00:00.000Z', source: 'fine-grained' }, asked: ['reaches fine-grained'],
    });
    // Neither names the repository: the installation token.
    expect(await resolve({ tokens: [appUser, fineGrained] })).toEqual({
      answer: { ...installation, source: 'installation' }, asked: ['reaches app-user', 'reaches fine-grained', 'installation read'],
    });
  });

  it('gives a person with no token of their own the installation token, as before, for a push too', async () => {
    expect(await resolve({ tokens: [], access: 'write', writer: false })).toEqual({ answer: { ...installation, source: 'installation' }, asked: ['installation write'] });
  });

  it('refuses the installation\'s push for a person whose own login can\'t push, and lets them fetch', async () => {
    expect(await resolve({ tokens: [fineGrained], access: 'write', writer: false })).toEqual({
      answer: '@ada-lane can\'t push to acme-labs/widgets on GitHub, so GitSpace\'s App does not push for them', asked: ['reaches fine-grained', 'canWrite ada-lane'],
    });
    expect((await resolve({ tokens: [fineGrained], access: 'read', writer: false })).answer).toEqual({ ...installation, source: 'installation' });
    expect((await resolve({ tokens: [fineGrained], access: 'write', writer: true })).answer).toEqual({ ...installation, source: 'installation' });
  });
});

/** A team machine's push to `someone/widgets`, which the App does not cover: each person's tokens by id, `reaching` the
 * tokens GitHub serves it to; `asked` records whose tokens were read and what GitHub was asked. */
async function holderPush(input: { acting: string | null | undefined; holders: string[]; tokens?: Record<string, GitHubPersonToken[]>; reaching?: string[] }) {
  const asked: string[] = [];
  const answer = holderRepositoryToken({
    repository: 'someone/widgets', acting: input.acting, holders: input.holders,
    tokens: async (principalId) => { asked.push(`tokens ${principalId}`); return input.tokens?.[principalId] ?? []; },
    reaches: async (token) => { asked.push(`reaches ${token.token}`); return (input.reaching ?? []).includes(token.token); },
  });
  return { answer: await answer.then(token => token, (error: unknown) => error instanceof Error ? error.message : String(error)), asked };
}

describe('the token a team machine pushes to an origin the App does not cover with', () => {
  const boToken: GitHubPersonToken = { kind: 'fine-grained', login: 'bo-ruiz', token: 'github_pat_bo', expiresAt: Date.parse('2099-01-04T00:00:00.000Z') };
  const tokens = { ada: [appUser, fineGrained], bo: [boToken] };

  it('takes the acting person\'s fine-grained token when they hold the workspace, else its first holder\'s', async () => {
    expect(await holderPush({ acting: 'bo', holders: ['ada', 'bo'], tokens, reaching: ['github_pat_ada', 'github_pat_bo'] })).toEqual({
      answer: { token: 'github_pat_bo', expiresAt: '2099-01-04T00:00:00.000Z', source: 'fine-grained' }, asked: ['tokens bo', 'reaches github_pat_bo'],
    });
    // Cy prompts a workspace Ada holds: Ada's credentials push. Her App user token reaches only where the App is.
    expect(await holderPush({ acting: 'cy', holders: ['ada', 'bo'], tokens, reaching: ['ghu_ada', 'github_pat_ada'] })).toEqual({
      answer: { token: 'github_pat_ada', expiresAt: '2099-01-03T00:00:00.000Z', source: 'fine-grained' }, asked: ['tokens ada', 'reaches github_pat_ada'],
    });
    // A push no command sent (a terminal's): the first holder's.
    expect((await holderPush({ acting: undefined, holders: ['bo', 'ada'], tokens, reaching: ['github_pat_bo'] })).answer).toMatchObject({ token: 'github_pat_bo' });
  });

  it('refuses a turn no person started, a workspace nobody holds, and a holder whose tokens don\'t reach it, naming why', async () => {
    const trailer = ' Team machines\' SSH key only fetches, and GitSpace\'s App is not installed on someone.';
    expect(await holderPush({ acting: null, holders: ['ada'], tokens, reaching: ['github_pat_ada'] })).toEqual({
      answer: `Pushing to github.com/someone/widgets needs a person's credentials: no person started this turn.${trailer}`, asked: [],
    });
    expect(await holderPush({ acting: 'ada', holders: [], tokens, reaching: ['github_pat_ada'] })).toEqual({
      answer: `Pushing to github.com/someone/widgets needs a person's credentials: nobody holds this workspace. Hold it with your GitHub connected under Settings › Profile.${trailer}`, asked: [],
    });
    expect(await holderPush({ acting: 'ada', holders: ['ada'], tokens, reaching: [] })).toEqual({
      answer: `Pushing to github.com/someone/widgets needs a person's credentials: @ada-lane, the workspace's holder, has no fine-grained token that reaches it. Add one under Settings › Profile.${trailer}`,
      asked: ['tokens ada', 'reaches github_pat_ada'],
    });
    expect((await holderPush({ acting: 'cy', holders: ['cy'] })).answer).toContain('credentials: The workspace\'s holder has no fine-grained token that reaches it.');
  });
});

it('makes the private address of the account of the first token GitHub still accepts, and refuses when it accepts none', async () => {
  const accounts: Record<string, { id: number; login: string } | null> = { ghu_ada: null, github_pat_ada: { id: 4195271, login: 'ada-renamed' } };
  // The login is GitHub's now, not the one the token was connected as.
  expect(await githubPrivateEmail([appUser, fineGrained], async token => accounts[token.token] ?? null)).toBe('4195271+ada-renamed@users.noreply.github.com');
  await expect(githubPrivateEmail([appUser], async () => null)).rejects.toThrow('Connect GitHub again');
});
