import { describe, expect, it } from 'vitest';
import type { GitHubRepositoryAccess } from '@gitspace/protocol/github';
import type { GitHubPersonToken } from '../src/application.js';
import { personRepositoryToken } from '../src/github-person.js';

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
