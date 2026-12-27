import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAttachmentSchema } from '@gitspace/protocol-runtime';
import type { ControlOperation } from '@gitspace/protocol';
import { z } from 'zod';
import { createArtifactsCredentialHelper } from '../src/artifacts-credential-helper.js';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { sshRequest, sshServes } from '../src/ssh-relay.js';
import { WorkspaceGateway } from '../src/workspace-gateway.js';

const roots: string[] = [];
const gateways: WorkspaceGateway[] = [];
afterEach(async () => {
  for (const gateway of gateways.splice(0)) await gateway.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function open(root: string): Promise<WorkspaceGateway> {
  const gateway = await WorkspaceGateway.open(join(root, 'key'), async workspaceId => { const folder = join(root, workspaceId); await mkdir(folder, { recursive: true }); return folder; });
  gateway.serve('who', async ({ workspaceId, response }) => { response.end(workspaceId); });
  gateways.push(gateway);
  return gateway;
}
async function ask(socketOf: string, secretOf: string | null, service = 'who'): Promise<{ status: number; text: string }> {
  const authorization = secretOf === null ? null : (await readFile(join(secretOf, 'authorization'), 'utf8')).trim().slice('authorization: '.length);
  const response = await fetch(`http://localhost/${service}`, { unix: join(socketOf, 'gateway.sock'), headers: authorization === null ? {} : { authorization } });
  return { status: response.status, text: await response.text() };
}

test('a workspace’s gateway answers its own secret alone, and only about itself', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gitspace-gateway-'));
  roots.push(root);
  const gateway = await open(root);
  const [storefront, ledger] = await Promise.all([gateway.directory('storefront'), gateway.directory('ledger')]);
  expect(await ask(storefront, storefront)).toEqual({ status: 200, text: 'storefront' });
  expect(await ask(ledger, ledger)).toEqual({ status: 200, text: 'ledger' });
  expect((await ask(ledger, storefront)).status).toBe(401);
  expect((await ask(ledger, null)).status).toBe(401);
  expect((await ask(storefront, storefront, 'other')).status).toBe(404);
  expect((await stat(join(storefront, 'authorization'))).mode & 0o777).toBe(0o600);
});

test('Artifacts credentials are its own repository’s, whatever grant a command names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gitspace-gateway-'));
  roots.push(root);
  const gateway = await open(root);
  class LeasingCloud extends CloudRuntimeClient {
    override async call<S extends z.ZodType>(_operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
      return schema.parse({ remote: `https://artifacts.invalid/${String(payload.workspaceId)}.git`, plaintext: `lease-of-${String(payload.workspaceId)}`, expiresAt: new Date(Date.now() + 900_000).toISOString() });
    }
  }
  const helper = createArtifactsCredentialHelper(gateway, new LeasingCloud({ baseUrl: 'https://proof.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }));
  const grant = async (workspaceId: string) => {
    const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId, machineId: 'machine', attachmentId: `of-${workspaceId}`, generation: 0, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() });
    const environment = await helper.environment({ attachment, rootPath: root, executionSecret: 'secret', prerequisitesComplete: true }, `https://artifacts.invalid/${workspaceId}.git`);
    return `artifacts/${environment.GITSPACE_ARTIFACTS_GRANT}`;
  };
  const [own, theirs] = [await grant('storefront'), await grant('ledger')];
  const storefront = await gateway.directory('storefront');
  expect(await ask(storefront, storefront, own)).toEqual({ status: 200, text: 'lease-of-storefront' });
  expect((await ask(storefront, storefront, theirs)).status).toBe(403);
});

test('the secrets stay across a restart, and another machine’s differ', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gitspace-gateway-'));
  const other = await mkdtemp(join(tmpdir(), 'gitspace-gateway-'));
  roots.push(root, other);
  const secret = (await open(root)).secret('storefront', 'gateway');
  expect((await open(root)).secret('storefront', 'gateway')).toBe(secret);
  expect((await open(root)).secret('ledger', 'gateway')).not.toBe(secret);
  expect((await open(other)).secret('storefront', 'gateway')).not.toBe(secret);
});

test('SSH takes git’s own requests and nothing else', () => {
  expect(sshRequest(['-o', 'SendEnv=GIT_PROTOCOL', 'git@git.crumbco.example', "git-upload-pack 'shop/menu.git'"])).toMatchObject({ path: 'shop/menu.git', port: null, lfs: false });
  expect(sshRequest(['-p', '2222', 'git@git.crumbco.example', "git-receive-pack '/shop/menu.git'"])).toMatchObject({ path: '/shop/menu.git', port: '2222' });
  expect(sshRequest(['git@git.crumbco.example', 'git-lfs-authenticate', 'shop/menu.git', 'download'])).toMatchObject({ path: 'shop/menu.git', lfs: true });
  expect(sshRequest(['-o', 'BatchMode=yes', '--', 'git@git.crumbco.example', 'git-lfs-authenticate', 'shop/menu.git', 'download'])).toMatchObject({ host: 'git@git.crumbco.example', lfs: true });
  const refused = [
    ['-o', 'ProxyCommand=id', 'git@git.crumbco.example', "git-upload-pack 'shop/menu.git'"],
    ['git@git.crumbco.example', 'id'],
    ['git@git.crumbco.example'],
    ['git@git.crumbco.example', "git-upload-pack 'shop/menu.git'; id"],
    ['git@git.crumbco.example', "git-upload-pack 'shop/menu.git' 'ledger.git'"],
    ['git@git.crumbco.example', "git-upload-pack 'shop/menu.git\nid'"],
    ['git@git.crumbco.example', 'git-upload-pack "shop/$(id).git"'],
    ['-oProxyCommand=id', "git-upload-pack 'shop/menu.git'"],
  ];
  expect(refused.map(args => sshRequest(args))).toEqual(refused.map(() => null));
});

test('SSH serves a workspace’s own address as it is written: the user, host, port and path', () => {
  const serves = (address: string, host: string, command: string, port: string[] = []) => { const asked = sshRequest([...port, host, command]); return asked !== null && sshServes(address, asked); };
  const own = 'ssh://git@git.crumbco.example:2222/shop/menu.git', port = ['-p', '2222'];
  expect(serves(own, 'git@GIT.crumbco.example', "git-upload-pack '/shop/menu.git'", port)).toBe(true);
  expect(serves(own, 'git@git.crumbco.example', 'git-lfs-authenticate shop/menu.git download', port)).toBe(true);
  const others: [string, string, string[]?][] = [
    ['root@git.crumbco.example', "git-upload-pack '/shop/menu.git'", port], ['git.crumbco.example', "git-upload-pack '/shop/menu.git'", port],
    ['git@git.crumbco.example', "git-upload-pack 'shop/menu.git'", port], ['git@git.crumbco.example', "git-upload-pack '/shop/menu'", port],
    ['git@git.crumbco.example', "git-upload-pack '/ledger/../shop/menu.git'", port], ['git@git.crumbco.example', "git-upload-pack '/shop/menu.git'"],
    ['git@git.crumbco.example', 'git-lfs-authenticate ledger/../shop/menu.git download', port],
  ];
  expect(others.map(([host, command, at]) => serves(own, host, command, at))).toEqual(others.map(() => false));
  expect(serves('mina@git.crumbco.example:menu.git', 'mina@git.crumbco.example', "git-upload-pack 'menu.git'")).toBe(true);
  expect(serves('mina@git.crumbco.example:menu.git', 'mina@git.crumbco.example', "git-upload-pack '/menu.git'")).toBe(false);
  expect(serves('ssh://git@git.crumbco.example/~mina/menu.git', 'git@git.crumbco.example', "git-upload-pack '~mina/menu.git'")).toBe(true);
  // A hosting service has one repository however its path is written.
  expect(serves('https://git.crumbco.example/shop/menu', 'git@git.crumbco.example', "git-upload-pack 'shop/menu.git'")).toBe(true);
  expect(serves('git@github.com:crumbco/menu.git', 'git@github.com', "git-upload-pack '/CrumbCo/menu'")).toBe(true);
  expect(serves('git@github.com:crumbco/menu.git', 'git@github.com', "git-upload-pack 'crumbco/ledger.git'")).toBe(false);
  expect(serves('/srv/menu.git', 'git@git.crumbco.example', "git-upload-pack 'srv/menu.git'")).toBe(false);
  // What a shell would run is a name inside git's quotes, and no repository of this workspace's.
  expect(serves('git@git.crumbco.example:shop/menu.git', 'git@git.crumbco.example', "git-upload-pack 'shop/$(id).git'")).toBe(false);
});

// Asked of git itself: what it tells `ssh` for each kind of address people write.
test.each([
  'git@git.crumbco.example:shop/menu.git', 'git.crumbco.example:menu.git', 'mina@git.crumbco.example:/srv/menu.git', 'git@git.crumbco.example:v3/Crumb Co/menu', 'git@git.crumbco.example:shop/menu.git/',
  'git@git.crumbco.example:brød/menü.git', 'git@git.crumbco.example:パン/menu.git', "git@git.crumbco.example:mina's/menu.git", 'git@git.crumbco.example:new!/menu.git', 'git@git.crumbco.example:a,b(c)=d&e/menu.git', 'git@git.crumbco.example:100%/menu.git',
  'ssh://git@git.crumbco.example/shop/menu.git', 'ssh://git@git.crumbco.example:2222/shop/menu.git', 'ssh://git@git.crumbco.example:22/shop/menu.git', 'ssh://git@GIT.CrumbCo.example/shop/menu.git', 'ssh://mina@git.crumbco.example/~mina/menu.git', 'ssh://git@git.crumbco.example//srv/menu.git',
  'ssh://git@git.crumbco.example/v3/Crumb%20Co/Shop%20Front/menu', 'ssh://git@git.crumbco.example/br%C3%B8d/men%C3%BC.git', 'ssh://git@git.crumbco.example/brød/menü.git', 'ssh://git@git.crumbco.example/a%2Bb/[x]/menu.git', 'ssh://mina%40crumbco.example@git.crumbco.example/shop/menu.git',
  'git+ssh://git@git.crumbco.example/shop/menu.git', 'ssh+git://git@git.crumbco.example/shop/menu.git', 'ssh://git@[fd00::1]:2222/shop/menu.git', 'git@[fd00::1]:shop/menu.git', '[git@git.crumbco.example:2222]:shop/menu.git',
])('git reads and pushes %s with the machine’s SSH, and nobody else’s address does', async address => {
  const root = await mkdtemp(join(tmpdir(), 'gitspace-gateway-'));
  roots.push(root);
  const ssh = join(root, 'ssh'), asked = join(root, 'asked');
  await writeFile(ssh, `#!/bin/sh\nprintf '%s\\0' "$@" > '${asked}'\nexit 1\n`, { mode: 0o755 });
  const env = { ...Bun.env, GIT_SSH: ssh, GIT_SSH_VARIANT: 'ssh', GIT_AUTHOR_NAME: 'Maya', GIT_AUTHOR_EMAIL: 'maya@crumbco.example', GIT_COMMITTER_NAME: 'Maya', GIT_COMMITTER_EMAIL: 'maya@crumbco.example' };
  const git = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: root, env, stdout: 'ignore', stderr: 'ignore' });
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'Menu');
  for (const use of [['ls-remote', address], ['push', address, 'HEAD:refs/heads/menu']]) {
    git(...use);
    const request = sshRequest((await readFile(asked, 'utf8')).split('\0').slice(0, -1));
    expect(request && sshServes(address, request)).toBe(true);
    expect(request && sshServes(address.replace(/menu|menü|men%C3%BC/u, 'ledger'), request)).toBe(false);
    await rm(asked);
  }
});
