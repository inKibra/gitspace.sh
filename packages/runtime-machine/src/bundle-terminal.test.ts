import { afterEach, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema } from '@gitspace/protocol-runtime';
import { runBashCommand, type MachineToolOptions } from './tools.js';
import { checkoutTerminalEnvironment, prepareWorkspaceTempDir, workspaceCommandEnvironment, workspaceTempDir, workspaceTempRoot } from './command-environment.js';

const roots: string[] = [];
/** What the cloud answers `project.environment.revision` with; null: the project has no saved revision. */
let revision: EnvironmentRevisionTerminal | null = null;
let variables: Record<string, string> = {};
const asked: string[] = [];
/** The environment of the last command the tool ran. */
let ran: Record<string, string> | undefined;
// Like the supervisor launch (inheritEnv: false), the child sees exactly the environment the tool supplies.
const options: MachineToolOptions = {
  runCommand: command => {
    ran = command.env;
    const { promise, resolve } = Promise.withResolvers<{ exitCode: number; output: string }>();
    execFile(command.application, command.args, { cwd: command.cwd, env: command.env ?? {} }, (error, stdout, stderr) => {
      resolve({ exitCode: typeof error?.code === 'number' ? error.code : 0, output: stdout + stderr });
    });
    return promise;
  },
  environmentRevision: async projectId => { asked.push(projectId); return { revision, variables }; },
};

async function checkout(bundle: string | null) {
  const rootPath = await mkdtemp(join(tmpdir(), 'runtime-bundle-terminal-'));
  roots.push(rootPath);
  await mkdir(join(rootPath, 'node_modules', '.bin'), { recursive: true });
  await writeFile(join(rootPath, 'node_modules', '.bin', 'bundle-tool'), '#!/bin/sh\necho bundle-tool ran\n', { mode: 0o755 });
  if (bundle !== null) {
    await mkdir(join(rootPath, '.gitspace'));
    await writeFile(join(rootPath, '.gitspace', 'bundle.json'), bundle);
  }
  return rootPath;
}

async function bash(rootPath: string, command: string) {
  const attachment = RuntimeAttachmentSchema.parse({ attachmentId: 'attachment', projectId: 'project', workspaceId: 'workspace', machineId: 'machine', generation: 1, role: 'cache', checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: ['bash'], updatedAt: new Date().toISOString() });
  const dispatch = RuntimeToolDispatchSchema.parse({ conversationKind: 'main', version: 1, conversationId: 'conversation', taskId: 'task', attachmentId: 'attachment', projectId: 'project', workspaceId: 'workspace', machineId: 'machine', generation: 1, requestId: 'request', attemptId: 'attempt', tool: 'bash', args: { command }, deadlineAt: new Date(Date.now() + 60_000).toISOString(), replay: 'unsafe' });
  const content = await runBashCommand(dispatch, { attachment, rootPath, executionSecret: 'unused', prerequisitesComplete: true }, new AbortController().signal, options);
  return content.flatMap(item => item.type === 'text' ? [item.text] : []).join('');
}

const bundle = (terminal: unknown) => JSON.stringify({ version: 1, profiles: { base: {} }, terminal });

afterEach(async () => {
  revision = null;
  asked.length = 0;
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

test('bash resolves checkout tools listed in bundle terminal.path and receives terminal.env', async () => {
  const output = await bash(await checkout(bundle({ path: ['node_modules/.bin'], env: { BUNDLE_MODE: 'dev' } })), 'bundle-tool && echo "mode=$BUNDLE_MODE" && command -v ls');
  expect(output).toStartWith('Exit code: 0\n');
  expect(output).toContain('bundle-tool ran');
  expect(output).toContain('mode=dev');
});

test('bash does not see checkout tools without a terminal section, and an invalid bundle adds nothing', async () => {
  for (const source of [null, bundle(undefined), bundle({ path: ['/abs'] }), '{not json']) {
    const output = await bash(await checkout(source), 'bundle-tool; echo after');
    expect(output).toStartWith('Exit code: 0\n');
    expect(output).toContain('bundle-tool: command not found');
    expect(output).toContain('after');
  }
});

test('a project with a saved Environment revision gets its terminal, and the checkout bundle is not read', async () => {
  const root = await checkout(bundle({ path: [], env: { BUNDLE_MODE: 'file' } }));
  revision = { n: 3, terminal: { path: ['node_modules/.bin'], env: { BUNDLE_MODE: 'revision' } } };
  const output = await bash(root, 'bundle-tool && echo "mode=$BUNDLE_MODE"');
  expect(output).toContain('bundle-tool ran');
  expect(output).toContain('mode=revision');
  expect(asked).toEqual(['project']);
  // A revision without a command environment adds nothing, whatever the checkout's bundle says.
  await writeFile(join(root, '.gitspace', 'bundle.json'), bundle({ path: ['node_modules/.bin'], env: { BUNDLE_MODE: 'file' } }));
  revision = { n: 4, terminal: null };
  const bare = await bash(root, 'bundle-tool; echo "mode=$BUNDLE_MODE"');
  expect(bare).toContain('bundle-tool: command not found');
  expect(bare).toContain('mode=\n');
});

test('a revision’s path entries are relative to the workspace root; the bundle’s to the first repository’s', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'runtime-bundle-workspace-')));
  roots.push(workspace);
  const first = join(workspace, 'app');
  await mkdir(join(first, 'node_modules', '.bin'), { recursive: true });
  await mkdir(join(first, '.gitspace'));
  await writeFile(join(first, '.gitspace', 'bundle.json'), bundle({ path: ['node_modules/.bin'] }));
  const inherited = { PATH: '/usr/bin:/bin', HOME: workspace };
  const checkoutRoots = { workspace, firstRepository: first };
  expect((await checkoutTerminalEnvironment(checkoutRoots, null, inherited)).PATH).toBe(`${first}/node_modules/.bin:/usr/bin:/bin`);
  expect((await checkoutTerminalEnvironment(checkoutRoots, { n: 1, terminal: { path: ['app/node_modules/.bin'] } }, inherited)).PATH).toBe(`${workspace}/app/node_modules/.bin:/usr/bin:/bin`);
  // The workspace root has no node_modules: an entry naming the first repository's own folder is dropped.
  expect((await checkoutTerminalEnvironment(checkoutRoots, { n: 2, terminal: { path: ['node_modules/.bin'] } }, inherited)).PATH).toBe('/usr/bin:/bin');
});

test('terminal.path keeps only existing directories whose real path stays inside the checkout or home', async () => {
  const root = await realpath(await checkout(bundle({ path: ['bin', 'node_modules/.bin', 'missing', 'inner', '~/tools', '~/linked'] })));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'runtime-bundle-outside-')));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'runtime-bundle-home-')));
  roots.push(outside, home);
  await writeFile(join(outside, 'escape-tool'), '#!/bin/sh\necho escaped\n', { mode: 0o755 });
  await symlink(outside, join(root, 'bin'));
  await symlink(join(root, 'node_modules'), join(root, 'inner'));
  await mkdir(join(home, 'tools'));
  await symlink(outside, join(home, 'linked'));
  const environment = await checkoutTerminalEnvironment({ workspace: root, firstRepository: root }, null, { PATH: '/usr/bin:/bin', HOME: home });
  expect(environment.PATH).toBe(`${root}/node_modules/.bin:${root}/inner:${home}/tools:/usr/bin:/bin`);
  const output = await bash(root, 'escape-tool; bundle-tool');
  expect(output).toContain('escape-tool: command not found');
  expect(output).toContain('bundle-tool ran');
});

test('bash runs with the workspace command environment: the machine variables it may inherit, the workspace ids and the machine platform, never GITSPACE_MACHINE_TOOLS', async () => {
  const root = await checkout(null);
  revision = { n: 2, terminal: { path: ['node_modules/.bin'], env: { BUNDLE_MODE: 'revision' } } };
  // Lifecycle scripts get the legacy tools directory; an agent command never does, even from the machine's own environment.
  process.env.GITSPACE_MACHINE_TOOLS = join(root, 'machine-tools');
  try {
    const output = await bash(root, 'echo "platform=$GITSPACE_PLATFORM arch=$GITSPACE_ARCH machine=$GITSPACE_MACHINE_PLATFORM ids=$GITSPACE_PROJECT_ID/$GITSPACE_WORKSPACE_ID tools=${GITSPACE_MACHINE_TOOLS-unset}"');
    expect(output).toBe(`Exit code: 0\nplatform=${process.platform} arch=${process.arch} machine=${process.platform}-${process.arch} ids=project/workspace tools=unset\n`);
    expect(ran).toEqual(await workspaceCommandEnvironment({ roots: { workspace: root, firstRepository: root }, revision, projectId: 'project', workspaceId: 'workspace' }));
    expect(ran).toMatchObject({ BUNDLE_MODE: 'revision', GITSPACE_MACHINE_PLATFORM: `${process.platform}-${process.arch}` });
  } finally { delete process.env.GITSPACE_MACHINE_TOOLS; }
});

test('commands get the variables the account gives the workspace, and the project\'s own terminal goes over them', async () => {
  const root = await checkout(null);
  variables = { GOOGLE_CLIENT_ID: 'workspace.pretend', GOOGLE_ISSUER: 'https://crumb.example/pretend/workspace/google' };
  try {
    expect(await bash(root, 'echo "$GOOGLE_CLIENT_ID $GOOGLE_ISSUER"')).toBe('Exit code: 0\nworkspace.pretend https://crumb.example/pretend/workspace/google\n');
    revision = { n: 5, terminal: { env: { GOOGLE_ISSUER: 'https://accounts.google.com' } } };
    expect(await bash(root, 'echo "$GOOGLE_CLIENT_ID $GOOGLE_ISSUER"')).toBe('Exit code: 0\nworkspace.pretend https://accounts.google.com\n');
  } finally { variables = {}; }
});

test('workspaceCommandEnvironment injects Space API and OIDC URLs (preferring loopback broker when configured)', async () => {
  const root = await checkout(null);
  process.env.GITSPACE_CONTROL_URL = 'https://studio.crumbco.example/';
  delete process.env.GITSPACE_OIDC_BROKER_URL;
  delete process.env.GITSPACE_OIDC_REQUEST_TOKEN;
  try {
    const env = await workspaceCommandEnvironment({ roots: { workspace: root, firstRepository: root }, revision: null, projectId: 'proj-1', workspaceId: 'ws-orders-1' });
    expect(env.GITSPACE_SPACE_API_URL).toBe('https://studio.crumbco.example/api/spaces/ws-orders-1/api');
    expect(env.GITSPACE_OIDC_DISCOVERY_URL).toBe('https://studio.crumbco.example/api/spaces/ws-orders-1/.well-known/openid-configuration');
    expect(env.GITSPACE_OIDC_TOKEN_URL).toBe('https://studio.crumbco.example/api/spaces/ws-orders-1/oidc/token');
    expect(env.GITSPACE_OIDC_REQUEST_TOKEN).toBeUndefined();

    process.env.GITSPACE_OIDC_BROKER_URL = 'http://127.0.0.1:43210/';
    process.env.GITSPACE_OIDC_REQUEST_TOKEN = 'gsoidc_test_secret';
    const brokerEnv = await workspaceCommandEnvironment({ roots: { workspace: root, firstRepository: root }, revision: null, projectId: 'proj-1', workspaceId: 'ws-orders-1' });
    expect(brokerEnv.GITSPACE_OIDC_TOKEN_URL).toBe('http://127.0.0.1:43210/oidc/token/ws-orders-1');
    expect(brokerEnv.GITSPACE_OIDC_REQUEST_TOKEN).toBe('gsoidc_test_secret');
  } finally {
    delete process.env.GITSPACE_CONTROL_URL;
    delete process.env.GITSPACE_OIDC_BROKER_URL;
    delete process.env.GITSPACE_OIDC_REQUEST_TOKEN;
  }
});

test('workspaceCommandEnvironment isolates TMPDIR, TMP, and TEMP per workspace', async () => {
  const root = await checkout(null);
  const envA = await workspaceCommandEnvironment({ roots: { workspace: root, firstRepository: root }, revision: null, projectId: 'proj-1', workspaceId: 'ws-alpha' });
  const envB = await workspaceCommandEnvironment({ roots: { workspace: root, firstRepository: root }, revision: null, projectId: 'proj-1', workspaceId: 'ws-beta' });
  expect(envA.TMPDIR).toBe(workspaceTempDir('ws-alpha'));
  expect(envA.TMP).toBe(envA.TMPDIR);
  expect(envA.TEMP).toBe(envA.TMPDIR);
  expect(envB.TMPDIR).toBe(workspaceTempDir('ws-beta'));
  expect(envA.TMPDIR).not.toBe(envB.TMPDIR);
});

test('a workspace\'s temp folder is this user\'s alone, inside the temp folder the machine has, and leaves room for a socket\'s name', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'temp-root-')));
  roots.push(base);
  const root = workspaceTempRoot(base), folder = workspaceTempDir('ws-alpha', root);
  // Made too open, by an earlier umask or by hand.
  await mkdir(root, { mode: 0o755 });
  await chmod(root, 0o755);
  expect(await prepareWorkspaceTempDir('ws-alpha', root)).toBe(folder);
  expect([root, folder].map(path => path.startsWith(`${base}/`))).toEqual([true, true]);
  expect((await lstat(root)).mode & 0o777).toBe(0o700);
  expect((await lstat(folder)).mode & 0o777).toBe(0o700);
  const mac = workspaceTempDir('a-workspace-with-a-long-name-that-says-what-it-is-for-1a2b3c4d', workspaceTempRoot('/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T'));
  expect(mac.length).toBeLessThanOrEqual(90);
});

test('a temp folder that is not this user\'s is not used: commands keep the machine\'s own', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'temp-taken-')));
  roots.push(base);
  await mkdir(join(base, 'elsewhere'));
  await symlink(join(base, 'elsewhere'), workspaceTempRoot(base));
  expect(await prepareWorkspaceTempDir('ws-alpha', workspaceTempRoot(base))).toBeNull();
  // A folder of another user, root's here.
  if (process.getuid?.() !== 0) expect(await prepareWorkspaceTempDir('ws-alpha', '/usr')).toBeNull();
  const root = await checkout(null), before = process.env.TMPDIR;
  process.env.TMPDIR = base;
  try {
    const env = await workspaceCommandEnvironment({ roots: { workspace: root, firstRepository: root }, revision: null, projectId: 'proj-1', workspaceId: 'ws-alpha' });
    expect(env.TMPDIR).toBe(base);
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
});
