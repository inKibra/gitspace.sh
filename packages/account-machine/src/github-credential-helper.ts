import { z } from 'zod';
import { createServer } from 'node:http';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitHubAttemptTokenSchema, GitHubRepositoryTokenSchema, MachineOriginAccessSchema, type MachineOriginAccess } from '@gitspace/protocol/github';
import { RuntimeOriginAccessInputSchema, type RuntimeAttachment } from '@gitspace/protocol-runtime';
import { RuntimeGitHubTokenInputSchema } from '@gitspace/protocol-runtime/machine-controls';
import { checkpointRepositories, extraRepoId, type LocalAttachment } from '@gitspace/runtime-machine';
import type { CloudRuntimeClient } from './cloud-runtime-client.js';

/** The checkout identity the account authorizes origin access by: this machine's attachment at its generation. */
export type CheckoutLease = Pick<RuntimeAttachment, 'projectId' | 'workspaceId' | 'machineId' | 'attachmentId' | 'generation'>;

/** How checkouts reach a project origin through a github.com credential helper: an origin an installation of the
 * account's GitHub App covers, or, on a team machine, a GitHub origin it does not cover, which pushes as the workspace's
 * holder. `repoId` names the checkout's repository whose origin is meant; absent, its first. */
export interface GitHubCheckoutAccess {
  /** The account's decision for the repository's project origin, asked every time: coverage and holders change. */
  access(attachment: CheckoutLease, repoId?: string): Promise<MachineOriginAccess>;
  /** The credential helper command for `https://github.com`; it carries only the checkout's attachment, generation and
   * repository. */
  helper(attachment: CheckoutLease, repoId?: string): string;
}

/** A command's GitHub (`github` on its dispatch): the credential helper command that asks for a token by the dispatch's
 * attempt, and the token the account answered for the checkout's first repository, for `GH_TOKEN`: its person's own,
 * else the App's installation token; null when it answered none. */
export interface PersonGitHub { helper: string; token: string | null }
export interface GitHubAttemptAccess {
  /** `token` is null when the account answered no token (nothing of the person's reaches the repository and no
   * installation covers it, or it was unreachable); git still asks only the attempt's helper, so a command never falls
   * back to its checkout's credentials. */
  attempt(attachment: CheckoutLease, attemptId: string): Promise<PersonGitHub>;
}

/** The grant a repository's helper command carries; the bridge answers only while that attachment generation is held,
 * and only for that repository's origin. The first repository's grant names no repository. */
function grantOf(attachment: CheckoutLease, repoId?: string): string {
  return Buffer.from([attachment.attachmentId, attachment.generation, ...repoId === undefined ? [] : [repoId]].join(':')).toString('base64url');
}
/** A command's grant (`a.` and its attachment, generation and attempt): the bridge answers while that attachment
 * generation is held, and the account only for a dispatch it sent that attachment with `github`. */
const ATTEMPT_GRANT = 'a.';
const AttemptGrantSchema = z.tuple([z.string().min(1), z.number().int().nonnegative(), z.string().min(1)]);

/** The person git runs for, in the environment of a process a person started: a terminal names the device that opened
 * it (`device:<id>`), a lifecycle run or approved script run who asked for it (`principal:<id>`). The checkout's helper
 * passes it on, so a team machine's push to an origin the App does not cover goes as that person when they hold the
 * workspace (`runtime.repository.githubToken`). A process nobody's request started carries none. */
export const GIT_PERSON_ENV = 'GITSPACE_GIT_PERSON';
export function gitPersonEnvironment(person: { deviceId: string } | { principalId: string }): Record<string, string> {
  return { [GIT_PERSON_ENV]: 'deviceId' in person ? `device:${person.deviceId}` : `principal:${person.principalId}` };
}
const GitPersonSchema = z.string().regex(/^(device|principal):.{1,256}$/u);

// Git runs `<helper> <grant> get|store|erase`. Only `get` answers; nothing is stored, so `store` and `erase` do nothing.
// The checkout's `useHttpPath` makes git name the repository path, which a command's grant asks for. A refusal's
// reason goes to git's stderr and `quit` stops git there, before it tries a prompt.
const SCRIPT = `#!/bin/sh
[ "$2" = get ] || exit 0
path=
while IFS= read -r line; do [ -n "$line" ] || break; case $line in path=*) path=\${line#path=};; esac; done
answer=$(curl --silent --show-error --get --data-urlencode "path=$path" --data-urlencode "person=\${${GIT_PERSON_ENV}:-}" --unix-socket "\${0%/*}/github.sock" --write-out ' %{http_code}' "http://localhost/$1") || exit 1
status=\${answer##* }
answer=\${answer% *}
if [ "$status" != 200 ]; then
  [ -z "$answer" ] || printf '%s\\n' "$answer" >&2
  printf 'quit=1\\n\\n'
  exit 0
fi
printf "username=x-access-token\\npassword=%s\\n\\n" "$answer"
`;

/** Private machine-local credential bridge for GitHub origins. Every authentication asks the account for a fresh token
 * for the origin of the grant's repository: an installation token narrowed to it where the App covers it, else, on a
 * team machine, its holder's own (`runtime.repository.githubToken`). The token exists only in this response and git's
 * memory; a refusal answers its reason, which the helper writes to git's stderr. Git's credential protocol does not say
 * whether it fetches or pushes, so a ready checkout asks for `write`. */
export async function createGitHubCredentialHelper(root: string, cloud: Pick<CloudRuntimeClient, 'call'>, checkouts: () => readonly LocalAttachment[]): Promise<GitHubCheckoutAccess & GitHubAttemptAccess & { close(): Promise<void> }> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const socket = join(root, 'github.sock');
  const helper = join(root, 'git-credential-github');
  await rm(socket, { force: true });
  await writeFile(helper, SCRIPT, { mode: 0o700 });
  await chmod(helper, 0o700);
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const grant = url.pathname.slice(1);
      if (request.method === 'GET' && grant.startsWith(ATTEMPT_GRANT)) {
        const [attachmentId, generation, attemptId] = AttemptGrantSchema.parse(JSON.parse(Buffer.from(grant.slice(ATTEMPT_GRANT.length), 'base64url').toString()));
        const checkout = checkouts().find(local => local.attachment.attachmentId === attachmentId && local.attachment.generation === generation);
        if (!checkout) { response.writeHead(403).end(); return; }
        // `owner/name` from git's `owner/name.git`; absent, the checkout's first repository's origin.
        const repository = (url.searchParams.get('path') ?? '').replace(/^\/+/u, '').replace(/\/+$/u, '').replace(/\.git$/u, '');
        const issued = await cloud.call('runtime.repository.githubToken', RuntimeGitHubTokenInputSchema.parse({
          ...checkout.attachment, attemptId, access: checkout.attachment.state === 'ready' ? 'write' : 'read', ...repository === '' ? {} : { repository },
        }), GitHubAttemptTokenSchema);
        if (Date.parse(issued.expiresAt) <= Date.now() + 60_000 || /[\r\n]/u.test(issued.token)) throw new Error('Invalid GitHub token');
        response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(issued.token);
        return;
      }
      const granted = request.method === 'GET' ? checkouts().flatMap(local => checkpointRepositories(local).map(target => ({ local, repoId: extraRepoId(local, target) })))
        .find(({ local, repoId }) => grantOf(local.attachment, repoId) === grant) : undefined;
      if (!granted) { response.writeHead(403).end(); return; }
      const { local: checkout, repoId } = granted;
      const access = checkout.attachment.state === 'ready' ? 'write' : 'read';
      // Whom git runs for, when a person's process started it; anything else names no one.
      const named = GitPersonSchema.safeParse(url.searchParams.get('person'));
      const person = !named.success ? {} : named.data.startsWith('device:') ? { deviceId: named.data.slice('device:'.length) } : { principalId: named.data.slice('principal:'.length) };
      const issued = await cloud.call('runtime.repository.githubToken', { ...RuntimeOriginAccessInputSchema.parse({ ...checkout.attachment, repoId }), access, ...person }, GitHubRepositoryTokenSchema);
      if (Date.parse(issued.expiresAt) <= Date.now() + 60_000 || /[\r\n]/u.test(issued.token)) throw new Error('Invalid installation token');
      response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(issued.token);
    })().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: 'github_credentials_failed', message }));
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain' });
      response.end(message.replace(/[\r\n]+/gu, ' '));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, () => { server.off('error', reject); resolve(); }); });
  await chmod(socket, 0o600);
  return {
    access: (attachment, repoId) => cloud.call('runtime.repository.originAccess', RuntimeOriginAccessInputSchema.parse({ ...attachment, repoId }), MachineOriginAccessSchema),
    helper: (attachment, repoId) => `!"${helper.replaceAll('"', '\\"')}" ${grantOf(attachment, repoId)}`,
    async attempt(attachment, attemptId) {
      const grant = `${ATTEMPT_GRANT}${Buffer.from(JSON.stringify([attachment.attachmentId, attachment.generation, attemptId])).toString('base64url')}`;
      const issued = await cloud.call('runtime.repository.githubToken', RuntimeGitHubTokenInputSchema.parse({ ...attachment, attemptId, access: 'read' }), GitHubAttemptTokenSchema).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'github_attempt_token_failed', attemptId, message: error instanceof Error ? error.message : String(error) }));
        return null;
      });
      return { helper: `!"${helper.replaceAll('"', '\\"')}" ${grant}`, token: issued === null || /[\r\n]/u.test(issued.token) ? null : issued.token };
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(socket, { force: true });
    },
  };
}
