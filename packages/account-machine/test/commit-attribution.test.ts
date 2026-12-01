import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { daemonClientForProject } from '@gitspace/supervisor';
import { commitAttributionEnvironment, installCommitHooks } from '../src/commit-attribution.js';
import { machineOperationalTools } from '../src/runtime-operations.js';

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd, env });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** A repository whose checkout identity is the account's, with its own `pre-commit` hook in `own-hooks` that the
 * command's environment names (as a bundle's Git config would), writing `hooked` when it runs. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'commit-attribution-'));
  const repo = join(root, 'repo'), ownHooks = join(root, 'own-hooks');
  mkdirSync(ownHooks);
  writeFileSync(join(ownHooks, 'pre-commit'), `#!/bin/sh\ntouch "${join(root, 'hooked')}"\n`, { mode: 0o755 });
  const base = { PATH: Bun.env.PATH ?? '', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: ownHooks };
  git(root, base, 'init', '-q', '-b', 'main', repo);
  git(repo, base, 'config', 'user.name', 'Account Owner');
  git(repo, base, 'config', 'user.email', 'owner@example.invalid');
  const hooks = await installCommitHooks(join(root, 'commit-hooks'));
  let file = 0;
  const commit = (env: Record<string, string>, ...flags: string[]) => {
    writeFileSync(join(repo, `${file++}.txt`), 'change');
    git(repo, env, 'add', '.');
    git(repo, env, 'commit', '-q', ...flags, '-m', 'Hold the slot');
    return { header: git(repo, env, 'log', '-1', '--format=%an <%ae>|%cn <%ce>'), message: git(repo, env, 'log', '-1', '--format=%B') };
  };
  return { root, base, hooks, commit, hooked: () => existsSync(join(root, 'hooked')), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const turn = {
  conversationId: 'conversation-7',
  principal: { principalId: 'ada', git: { name: 'Ada Lane', email: 'ada@example.invalid' } },
  coAuthors: [
    { principalId: 'bo', git: { name: 'Bo Ruiz', email: 'bo@example.invalid' } },
    { principalId: 'cy', git: null },
  ],
};

test('a two-prompter turn commits as its starter, GitSpace commits, and the other prompter and conversation are trailers', async () => {
  const { base, hooks, commit, hooked, cleanup } = await fixture();
  try {
    const env = commitAttributionEnvironment(turn, base, hooks);
    expect(commit(env)).toEqual({
      header: 'Ada Lane <ada@example.invalid>|GitSpace <agent@gitspace.sh>',
      message: 'Hold the slot\n\nCo-authored-by: Bo Ruiz <bo@example.invalid>\nGitSpace-Conversation: conversation-7',
    });
    // The repository's own hook still ran.
    expect(hooked()).toBe(true);
    // `--no-verify` skips the repository's hooks, not the trailers.
    expect(commit(env, '--no-verify').message).toBe('Hold the slot\n\nCo-authored-by: Bo Ruiz <bo@example.invalid>\nGitSpace-Conversation: conversation-7');
  } finally { cleanup(); }
});

test('a starter with no Git identity keeps the checkout author; GitSpace still commits with the trailers', async () => {
  const { base, hooks, commit, cleanup } = await fixture();
  try {
    expect(commit(commitAttributionEnvironment({ ...turn, principal: { principalId: 'cy', git: null } }, base, hooks))).toEqual({
      header: 'Account Owner <owner@example.invalid>|GitSpace <agent@gitspace.sh>',
      message: 'Hold the slot\n\nCo-authored-by: Bo Ruiz <bo@example.invalid>\nGitSpace-Conversation: conversation-7',
    });
  } finally { cleanup(); }
});

test('a dispatch without a principal commits as before: the checkout identity, no trailers', async () => {
  const { base, hooks, commit, hooked, cleanup } = await fixture();
  try {
    const env = commitAttributionEnvironment({ conversationId: 'conversation-7' }, base, hooks);
    expect(env).toEqual(base);
    expect(commit(env)).toEqual({ header: 'Account Owner <owner@example.invalid>|Account Owner <owner@example.invalid>', message: 'Hold the slot' });
    expect(hooked()).toBe(true);
  } finally { cleanup(); }
});

test('an agent\'s bash command commits as its turn\'s people on the checkout, running the repository\'s own hooks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'commit-attribution-bash-'));
  const repo = join(root, 'repo');
  const env = { PATH: Bun.env.PATH ?? '', HOME: root };
  git(root, env, 'init', '-q', '-b', 'main', repo);
  for (const [key, value] of [['user.name', 'Account Owner'], ['user.email', 'owner@example.invalid'], ['commit.gpgsign', 'false'], ['core.hooksPath', '.hooks']]) git(repo, env, 'config', key, value);
  // The repository's own hooks, as a hook manager installs them.
  mkdirSync(join(repo, '.hooks'));
  writeFileSync(join(repo, '.hooks', 'pre-commit'), '#!/bin/sh\ntouch .git/hooked\n', { mode: 0o755 });
  const unexpected = (): never => { throw new Error('Unexpected dependency access'); };
  const operations = machineOperationalTools({
    get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); },
    get mcp() { return unexpected(); }, get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); },
    commitHooks: await installCommitHooks(join(root, 'commit-hooks')),
  });
  const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() });
  const local = { attachment, rootPath: repo, executionSecret: 'secret', prerequisitesComplete: true };
  const run = async (attemptId: string, credits: object) => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation-7', conversationKind: 'main',
      taskId: 't', requestId: attemptId, attemptId, ...credits, tool: 'bash', args: { command: `echo ${attemptId} > ${attemptId}.txt && git add ${attemptId}.txt && git commit -qm 'Hold the slot'` }, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    expect(await operations.bash!(dispatch, local, new AbortController().signal)).toEqual([{ type: 'text', text: expect.stringContaining('"exitCode":0') }]);
    return { header: git(repo, env, 'log', '-1', '--format=%an <%ae>|%cn <%ce>'), message: git(repo, env, 'log', '-1', '--format=%B') };
  };
  try {
    expect(await run('turn', { principal: turn.principal, coAuthors: turn.coAuthors })).toEqual({
      header: 'Ada Lane <ada@example.invalid>|GitSpace <agent@gitspace.sh>',
      message: 'Hold the slot\n\nCo-authored-by: Bo Ruiz <bo@example.invalid>\nGitSpace-Conversation: conversation-7',
    });
    expect(existsSync(join(repo, '.git', 'hooked'))).toBe(true);
    // A cloud older than attribution sends no fields: the checkout's identity, no trailers.
    expect(await run('older-cloud', {})).toEqual({ header: 'Account Owner <owner@example.invalid>|Account Owner <owner@example.invalid>', message: 'Hold the slot' });
  } finally {
    await (await daemonClientForProject(repo)).request({ op: 'shutdown' }).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
